package core

import "time"

// The C3 stop reason (docs/adr/0014, docs/adr/0017): why a request for a model cannot be served
// as asked now, said once, from the decision its pick takes. The page, the band and the terminal
// each word this one code, so the three never disagree (docs/adr/0007).

// Stop reason codes (StopReason.Code), each beside its sentence (StopReason.Reason).
const (
	// Every otherwise usable account rests. The original order still gives one of them (no client path
	// qualifies for a stop: docs/stop-proof.md). retry_at includes concurrent limits.
	StopAllResting = "all_resting"
	// At least one account rests and the others are used up. The original order still gives one of
	// them; retry_at as for all_resting.
	StopRestingOrUsedUp = "resting_or_used_up"
	// The account given cannot serve or rests, and when any can again is not known.
	StopRetryUnknown = "retry_unknown"
	// The proxy holds back every account offered after a rate limit (429 without proof of exhaustion): its
	// cooldown's end is retry_at, when the proxy says it.
	StopRateLimited = "rate_limited"
	// No account the proxy holds serves the model.
	StopNoAccount = "unserved"
	// The proxy holds back every account offered on its own cooldown; retry_at as above.
	StopCooling = "cooling"
	StopNoOffer = "no_offer"
	// The session's held route cannot run its next turn, which Intercept stops: the transfer setting
	// suspends it (route_suspended), or its provider has no account or the conversation does not fit
	// its model (route_unfit). Provider and Model name the route's target.
	StopRouteSuspended = "route_suspended"
	StopRouteUnfit     = "route_unfit"
)

// StopReason is the C3 reason a request for Model meets now.
type StopReason struct {
	Code     string `json:"code"`
	Reason   string `json:"reason"` // the English sentence, for a reader that knows no code
	Provider string `json:"provider,omitempty"`
	Model    string `json:"model"`
	// RetryAt is when an account can serve the model again, when that is known; zero otherwise,
	// and a reader then says what can change it instead of a time.
	RetryAt time.Time `json:"retry_at,omitzero"`
	// Qualified says the request would stop before anything is sent, on a client path qualified
	// for that stop (ADR-0014). No path is, so it is false: the request still goes where the
	// original order sends it, and no reader may say that nothing was sent.
	Qualified bool `json:"qualified"`
}

// stopLocked reads the same rows as the decision. Use the last constraint
// on each sign-in and the earliest reliable opportunity across sign-ins.
// A held retry and a stopped route already have their own explanations.
func (s *State) stopLocked(d *Decision, serving string, now time.Time) *StopReason {
	if d.Outcome != OutcomePick && d.Outcome != OutcomeKeep && d.Outcome != OutcomeHost {
		return nil
	}
	d.RetryAt = time.Time{}
	stop := func(code, reason string) *StopReason {
		return &StopReason{Code: code, Reason: reason, Provider: d.Provider, Model: d.Model, RetryAt: d.RetryAt}
	}
	var earliest time.Time
	unknown, resting, disabled, blocked, cooling, rated := false, false, false, false, false, true
	for _, r := range d.Rows {
		if r.ReasonCode == DecisionDisabled {
			disabled = true
			continue
		}
		if !r.Offered && r.ReasonCode != StopCooling {
			continue
		}
		at := r.BackAt
		if r.blocked {
			blocked = true
			if !at.After(now) {
				unknown = true
			}
		} else if r.resting {
			resting = true
		} else if r.ReasonCode != StopCooling {
			return nil
		}
		if c := s.creds[r.AuthID]; c != nil {
			if c.health.resting(now) && c.health.until.After(at) {
				at = c.health.until
			}
			if r.ReasonCode == StopCooling && !r.blocked {
				cooling = true
				if c.NextRetryAfter.After(at) {
					at = c.NextRetryAfter
				}
				f := s.refusals[c.ID]
				rated = rated && f.kind == FailRate && modelKey(f.model) == modelKey(d.Model) && now.Sub(f.at) <= refusalLookback
			}
		}
		if !at.After(now) {
			unknown = true
		}
		if earliest.IsZero() || at.Before(earliest) {
			earliest = at
		}
	}
	// An account-wide hold applies even if the model registry is unread.
	// A partial registry cannot establish exhaustion or rest for this model.
	if serving == StopUnchecked && !(cooling && !blocked && !resting) {
		if d.Params["why"] == "no_candidates" {
			return stop(StopNoOffer, "No account offer available. Check again later.")
		}
		return nil
	}
	if !unknown {
		d.RetryAt = earliest.UTC()
	}
	retry := "Check again before starting."
	if !d.RetryAt.IsZero() {
		retry = "Earliest retry " + d.RetryAt.Format("Jan 2, 15:04") + " UTC."
	}
	switch {
	case resting && blocked:
		return stop(StopRestingOrUsedUp, "No account is available now: some are resting and the rest are used up. "+retry+" Starting now may still use a resting account.")
	case resting:
		return stop(StopAllResting, "All accounts resting. "+retry+" Starting now may still use a resting account.")
	case cooling && rated:
		return stop(StopRateLimited, "Rate limited. "+retry)
	case cooling:
		return stop(StopCooling, "Proxy cooldown. "+retry)
	case blocked && unknown:
		return stop(StopRetryUnknown, "Quota used up. Reset time unknown. Check again later.")
	case blocked:
		return stop(RankUsedUp, "Quota used up. "+retry)
	case disabled:
		return stop(DecisionDisabled, "Accounts disabled. Check account settings.")
	case serving == StopUnserved:
		return stop(StopNoAccount, "Model unavailable. Choose another model.")
	case d.Params["why"] == "no_candidates":
		return stop(StopNoOffer, "No account offer available. Check again later.")
	}
	return nil
}
