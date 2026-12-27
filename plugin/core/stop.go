package core

import (
	"cmp"
	"fmt"
	"regexp"
	"slices"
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
	// While an account of the provider is not in use (accounts.go), a request that no account in use
	// can take is stopped before it is sent.
	StopSignedOut   = "signed_out"   // every account in use that could serve is signed out
	StopAccountsOff = "accounts_off" // no account of the provider is in use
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
	// Account is the account the time belongs to, or the only one in use; "" when none is.
	Account string `json:"account,omitempty"`
	// Qualified says the request stops before anything is sent. That is so only while an account of
	// the provider is not in use and none that is in use can take the request (docs/adr/0021). Every
	// other request still goes where the order sends it, a resting account included (ADR-0014), so
	// no reader may say then that nothing was sent.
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
	if d.Stop != nil {
		return d.Stop // the choice of accounts stopped it
	}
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

// offeredOthers refuses a pick whose offer holds no account in use although one could serve.
const offeredOthers = "quota-pilot: The proxy offered only accounts that are not in use. Send the message again."

// chosenStop is a stop because of the choice of accounts, and how a request that meets it is answered.
type chosenStop struct {
	StopReason
	// passing says the proxy holds the account back for a while, which the client's own waiting
	// outlasts: 503, where a cause that stays answers 400 and is shown at once.
	passing bool
	proof   map[string]time.Time // when what proves it was read, by account; none for the setting alone
}

// stale names the accounts whose readings are too old to stop a request on.
func (c *chosenStop) stale(now time.Time) []string {
	var ids []string
	for id, at := range c.proof {
		if !at.IsZero() && now.Sub(at) >= stopEvidenceAge {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	return ids
}

func (c *chosenStop) status() int {
	if c.passing {
		return 503
	}
	return 400
}

// chosenAccount is an account the choice lets serve, by the best of its sign-ins.
type chosenAccount struct {
	id, label string
	hold
	otherwise bool // it is held for this model and could serve another
}

// chosenStopLocked is why no account in use can take a request for model, with the ones that are off
// counted where they take over; nil while one can, or when the proxy's list is not known. offered are
// the accounts the proxy offers now, nil where it has offered none yet.
func (s *State) chosenStopLocked(provider, model string, offered map[string]bool, now time.Time) *chosenStop {
	choice := s.cfg.AccountsInUse[provider]
	labels := s.labelsLocked()
	var used, off []chosenAccount
	var back chosenAccount // the first that comes back by itself
	gone := hold{code: DecisionDisabled, asOf: s.inventoryAt, gone: true}
	for reference, entry := range choice.Accounts {
		standing := entryAt(entry, now)
		counts := standing.InUse() || choice.WhenUsedUp == fillIn
		var best *chosenAccount
		for id, identity := range s.identities {
			if identity.Reference != reference {
				continue
			}
			a := chosenAccount{id: id, label: identity.Label, hold: gone}
			if c := s.creds[id]; c != nil && c.Provider == provider {
				a.label, a.hold = cmp.Or(labels[id], a.label), s.heldLocked(c, model, now, offered[id])
				a.otherwise = (a.code == RankUsedUp || a.code == StopNoAccount) && !s.quotaRank(c.withFalls(), "", now, true).Blocked
			}
			if best == nil || a.before(*best, now) {
				best = &a
			}
		}
		if best == nil {
			best = &chosenAccount{hold: gone}
		}
		if best.gone && !s.inventoryLoaded {
			return nil
		}
		if counts {
			if best.able() {
				return nil
			}
			used = append(used, *best)
			continue
		}
		off = append(off, *best)
		if !best.gone && !standing.Until.IsZero() && (back.until.IsZero() || standing.Until.Before(back.until)) {
			back = *best
			back.until = standing.Until
		}
	}
	if len(used) == 0 && !slices.ContainsFunc(off, func(a chosenAccount) bool { return !a.gone }) {
		used = off // that they were switched off says nothing: the proxy holds none of them
	}
	subject := strings.ToUpper(provider[:1]) + provider[1:]
	stop := &chosenStop{StopReason: StopReason{Provider: provider, Model: modelKey(model), Qualified: true}}
	say := func(code string, a chosenAccount, words string) *chosenStop {
		stop.Code, stop.Account, stop.RetryAt = code, a.id, a.until.UTC()
		stop.Reason = "quota-pilot: " + subject + " has stopped. " + words + " Change it on the Quota Pilot page, Settings."
		return stop
	}
	if len(used) == 0 {
		words := "All its accounts are off."
		if !back.until.IsZero() {
			words += " " + back.name() + " is back " + stopTime(back.until) + "."
		}
		return say(StopAccountsOff, back, words)
	}
	slices.SortFunc(used, func(a, b chosenAccount) int {
		switch {
		case a.before(b, now):
			return -1
		case b.before(a, now):
			return 1
		}
		return cmp.Compare(a.id, b.id)
	})
	first := used[0]
	allUsedUp := true
	stop.proof = map[string]time.Time{}
	for _, a := range used {
		allUsedUp = allUsedUp && a.code == RankUsedUp
		if a.otherwise {
			subject = modelTitle(model)
		}
		stop.proof[a.id] = a.asOf
	}
	switch first.code {
	case RankUsedUp:
		until := ""
		if !first.until.IsZero() {
			until = " until " + stopTime(first.until)
		}
		words := "Only " + first.name() + " is used, and its " + s.quotaWords(first) + " is used up" + until + "."
		if len(used) > 1 {
			words = fmt.Sprintf("The %d accounts in use are used up.", len(used))
			if !allUsedUp {
				words = fmt.Sprintf("None of the %d accounts in use can serve now.", len(used))
			}
			if until != "" {
				words += " " + first.name() + " is back first, " + stopTime(first.until) + "."
			}
		}
		if until == "" {
			words += " Check again later."
		}
		return say(first.code, first, words)
	case StopCooling, StopRateLimited:
		stop.passing = true
		if first.until.IsZero() {
			return say(first.code, first, "The proxy holds "+first.name()+" back for a short time. Send the message again later.")
		}
		return say(first.code, first, "The proxy holds "+first.name()+" back until "+stopTime(first.until)+".")
	case StopSignedOut:
		return say(first.code, first, first.name()+" is signed out. Sign it in again on the proxy.")
	case StopNoAccount:
		return say(first.code, first, first.name()+" does not serve this model.")
	}
	if first.gone {
		return say(first.code, first, first.name()+" is no longer on the proxy.")
	}
	return say(first.code, first, first.name()+" is off on the proxy.")
}

func (a chosenAccount) name() string { return cmp.Or(a.label, "An account") }

// before orders accounts by which can serve first: one that can, then the earliest time, then the
// causes without one, an account the proxy no longer holds last. The proxy's own hold with no time
// given ends within minutes, so it counts as ending now.
func (a chosenAccount) before(b chosenAccount, now time.Time) bool {
	order := []string{"", RankUsedUp, StopSignedOut, DecisionDisabled, StopNoAccount}
	key := func(x chosenAccount) (int, time.Time) {
		switch {
		case !x.until.IsZero():
			return 1, x.until
		case x.passes():
			return 1, now
		case x.code == "":
			return 0, now
		case x.gone:
			return 1 + len(order), now
		}
		return 1 + slices.Index(order, x.code), now
	}
	ra, ta := key(a)
	rb, tb := key(b)
	return ra < rb || ra == rb && ta.Before(tb)
}

// quotaWords names the window that is used up as a sentence has it: "5-hour quota".
func (s *State) quotaWords(a chosenAccount) string {
	if weeklyViewKind(a.window) {
		label := windowLabel(a.window)
		return strings.ToLower(label[:1]) + label[1:] + " quota"
	}
	if c := s.creds[a.id]; c != nil {
		if days := c.Windows[a.window].DurationSeconds / 86400; days > 0 {
			return fmt.Sprintf("%d-day quota", days)
		}
	}
	return "quota"
}

func stopTime(at time.Time) string { return retryMinute(at.UTC()).Format("Jan 2, 15:04") + " UTC" }

var claudeModel = regexp.MustCompile(`^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$`)

// modelTitle is a model as the page names it: "Fable 5.2", or its id where it has no such name.
func modelTitle(model string) string {
	m := claudeModel.FindStringSubmatch(modelKey(model))
	if m == nil {
		return modelKey(model)
	}
	version := m[2]
	if m[3] != "" {
		version += "." + m[3]
	}
	return titleCase(m[1]) + " " + version
}
