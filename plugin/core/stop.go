package core

import (
	"strconv"
	"strings"
	"time"
)

// The C3 stop reason (docs/adr/0014, docs/adr/0017): why a request for a model cannot be served
// as asked now, said once, from the decision its pick takes. The page, the band and the terminal
// each word this one code, so the three never disagree (docs/adr/0007).

// Stop reason codes (StopReason.Code), each beside its sentence (StopReason.Reason).
const (
	// Every otherwise usable account rests. The original order still gives one of them (no client path
	// qualifies for a stop: docs/stop-proof.md). retry_at includes concurrent limits.
	StopAllResting = "all_resting"
	// The accounts are held for two or more of the causes StopCounts counts. Counts says how many
	// each; retry_at is the earliest over all of them when every one is known.
	StopMixed = "mixed"
	// Every account is used up, and when any can serve again is not known.
	StopRetryUnknown = "retry_unknown"
	// The proxy holds back every account offered after a rate limit (429 without proof of exhaustion): its
	// cooldown's end is retry_at, when the proxy says it.
	StopRateLimited = "rate_limited"
	// No enabled account serves the model, and no credential of another provider does.
	StopNoAccount = "unserved"
	// The proxy holds back every account offered on its own cooldown, with no recent rate limit on
	// any of them; retry_at as above.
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
	// Counts is how many accounts each cause holds, given with StopMixed only.
	Counts StopCounts `json:"counts,omitzero"`
}

// StopCounts is how many accounts each cause holds, in the order a mixed stop names them.
type StopCounts struct {
	Resting      int `json:"resting,omitempty"`
	Cooling      int `json:"cooling,omitempty"`
	RateLimited  int `json:"rate_limited,omitempty"`
	UsedUp       int `json:"used_up,omitempty"`
	ResetUnknown int `json:"reset_unknown,omitempty"`
}

// causes is the number of causes that hold at least one account.
func (n StopCounts) causes() int {
	count := 0
	for _, v := range []int{n.Resting, n.Cooling, n.RateLimited, n.UsedUp, n.ResetUnknown} {
		if v > 0 {
			count++
		}
	}
	return count
}

// words is "1 resting, 1 on proxy cooldown, 1 used up": each cause present, in the fixed order.
func (n StopCounts) words() string {
	var parts []string
	for _, c := range []struct {
		n    int
		what string
	}{{n.Resting, "resting"}, {n.Cooling, "on proxy cooldown"}, {n.RateLimited, "rate limited"}, {n.UsedUp, "used up"}, {n.ResetUnknown, "reset unknown"}} {
		if c.n > 0 {
			parts = append(parts, strconv.Itoa(c.n)+" "+c.what)
		}
	}
	return strings.Join(parts, ", ")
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
	var n StopCounts
	unknown, disabled := false, false
	for _, r := range d.Rows {
		if r.ReasonCode == DecisionDisabled {
			disabled = true
			continue
		}
		if !r.Offered && r.ReasonCode != StopCooling {
			continue
		}
		at := r.BackAt
		c := s.creds[r.AuthID]
		cooling := r.ReasonCode == StopCooling && !r.blocked
		switch {
		case r.blocked && !at.After(now):
			n.ResetUnknown++
			unknown = true
		case r.blocked:
			n.UsedUp++
		case r.resting:
			n.Resting++
		case !cooling:
			return nil
		case c != nil && s.ratedLocked(c, d.Model, now):
			n.RateLimited++
		default:
			n.Cooling++
		}
		if c != nil {
			if c.health.resting(now) && c.health.until.After(at) {
				at = c.health.until
			}
			if cooling && c.NextRetryAfter.After(at) {
				at = c.NextRetryAfter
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
	onlyCooling := n.Cooling+n.RateLimited > 0 && n.Resting+n.UsedUp+n.ResetUnknown == 0
	if serving == StopUnchecked && !onlyCooling {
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
		retry = "Earliest retry " + retryMinute(d.RetryAt).Format("Jan 2, 15:04") + " UTC."
	}
	switch {
	case n.causes() > 1:
		said := "No account free now: " + n.words() + ". " + retry
		if n.Resting > 0 {
			said += " Starting now may still use a resting account."
		}
		mixed := stop(StopMixed, said)
		mixed.Counts = n
		return mixed
	case n.Resting > 0:
		return stop(StopAllResting, "All accounts resting. "+retry+" Starting now may still use a resting account.")
	case n.RateLimited > 0:
		return stop(StopRateLimited, "Rate limited. "+retry)
	case n.Cooling > 0:
		return stop(StopCooling, "Proxy cooldown. "+retry)
	case n.ResetUnknown > 0:
		return stop(StopRetryUnknown, "Quota used up. Reset time unknown. Check again later.")
	case n.UsedUp > 0:
		return stop(RankUsedUp, "Quota used up. "+retry)
	case disabled:
		return stop(DecisionDisabled, "Accounts disabled. Check account settings.")
	case serving == StopUnserved && !s.servedAnywhereLocked(d.Model):
		return stop(StopNoAccount, "Model unavailable. Choose another model.")
	case d.Params["why"] == "no_candidates":
		return stop(StopNoOffer, "No account offer available. Check again later.")
	}
	return nil
}

// servedAnywhereLocked says the registry names model for a credential of any provider, one of the
// proxy's config included, that is not a disabled account.
func (s *State) servedAnywhereLocked(model string) bool {
	key := modelKey(model)
	for id, r := range s.registry {
		if !s.inventory[id].Disabled && registers(r.Models, key) {
			return true
		}
	}
	return false
}

// retryMinute is at rounded up to the next whole minute unless it is already on one, the minute a
// retry time is said in: never one before an account can serve, and the same minute the page, the
// band and the terminal command show for the same retry_at.
func retryMinute(at time.Time) time.Time {
	if m := at.Truncate(time.Minute); m.Before(at) {
		return m.Add(time.Minute)
	}
	return at
}

// ratedLocked says c's last refusal was a rate limit for model within the lookback, so the proxy's
// cooldown on it follows a rate limit.
func (s *State) ratedLocked(c *Cred, model string, now time.Time) bool {
	f := s.refusals[c.ID]
	return f.kind == FailRate && modelKey(f.model) == modelKey(model) && now.Sub(f.at) <= refusalLookback
}
