package core

import "time"

// The C3 stop reason (docs/adr/0014, docs/adr/0017): why a request for a model cannot be served
// as asked now, said once, from the decision its pick takes. The page, the band and the terminal
// each word this one code, so the three never disagree (docs/adr/0007).

// Stop reason codes (StopReason.Code), each beside its sentence (StopReason.Reason).
const (
	// Every account offered rests; the original order still gives one of them (no client path
	// qualifies for a stop: docs/stop-proof.md). retry_at is the earliest rest's end.
	StopAllResting = "all_resting"
	// The account given cannot serve or rests, and when any can again is not known.
	StopRetryUnknown = "retry_unknown"
	// The proxy holds back every account offered after a rate limit (429 with quota left): its
	// cooldown's end is retry_at, when the proxy says it.
	StopRateLimited = "rate_limited"
	// No account the proxy holds serves the model.
	StopNoAccount = "unserved"
	// The proxy holds back every account offered on its own cooldown; retry_at as above.
	StopCooling = "cooling"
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

// stopLocked is the stop reason d meets, the decision a request for its model would meet now;
// serving is the model's serving status (ServingView.Status, "" when not read). Nil when none
// applies. It reads the decision and the proxy's own cooldowns and changes nothing.
func (s *State) stopLocked(d *Decision, serving string, now time.Time) *StopReason {
	stop := func(code, reason string, at time.Time) *StopReason {
		return &StopReason{Code: code, Reason: reason, Provider: d.Provider, Model: d.Model, RetryAt: at.UTC()}
	}
	if d.Outcome == OutcomeHost {
		if d.Params["why"] == "no_candidates" && serving == StopUnserved {
			return stop(StopNoAccount, "no account serves the model", time.Time{})
		}
		return nil
	}
	if d.Outcome != OutcomePick && d.Outcome != OutcomeKeep {
		return nil
	}
	var offered []DecisionRow
	var chosen *DecisionRow
	for i, r := range d.Rows {
		if r.Offered {
			offered = append(offered, r)
			if r.Chosen {
				chosen = &d.Rows[i]
			}
		}
	}
	if len(offered) == 0 || chosen == nil {
		return nil
	}
	// The proxy's cooldown leaves out every account it holds back (Cred.Unavailable: all of its
	// models cooling), with its end as the proxy gives it.
	var back time.Time
	rated := true
	for _, r := range offered {
		c := s.creds[r.AuthID]
		if c == nil || !c.Unavailable || !now.Before(c.NextRetryAfter) {
			back = time.Time{}
			break
		}
		if back.IsZero() || c.NextRetryAfter.Before(back) {
			back = c.NextRetryAfter
		}
		if f, ok := s.refusals[c.ID]; !ok || f.kind != FailRate || now.Sub(f.at) > refusalLookback {
			rated = false
		}
	}
	switch {
	case !back.IsZero() && rated:
		return stop(StopRateLimited, "too many requests; the quota is not used up", back)
	case !back.IsZero():
		return stop(StopCooling, "the proxy holds back every account for the model", back)
	case d.Outcome != OutcomePick:
		return nil
	}
	resting := true
	for _, r := range offered {
		resting = resting && r.ReasonCode == RankResting
	}
	if resting {
		return stop(StopAllResting, "every account offered is resting; the original order still gives one", d.RetryAt)
	}
	if (chosen.blocked || chosen.resting) && d.RetryAt.IsZero() && (chosen.BackAt.IsZero() || !chosen.BackAt.After(now)) {
		return stop(StopRetryUnknown, "no account offered can serve now, and when one can is not known", time.Time{})
	}
	return nil
}
