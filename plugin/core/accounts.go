package core

import (
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// Which accounts may be used now, by the policy's accounts_in_use (docs/adr/0021). Everything here
// answers for one moment from the setting and the clock alone: a time that passes changes the answer
// and is written nowhere. No other file reads the setting.

// How the choice of accounts sees one account.
const (
	UseOn   = "on"   // it is used
	UseLent = "lent" // it is used until its used_until, then it is off again
	UseOff  = "off"  // it is not used for now
	UseNew  = "new"  // the choice, which leaves one out, does not name it: it waits to be turned on
	// UseFilling is one that is off and takes over now, as no account in use can serve. The setting
	// alone never gives it (usesLocked).
	UseFilling = "filling"
)

// Standing is one of the uses above, and the time the entry sets for it: the back_at of one that is
// off, the used_until of one that is lent, the end of the taking over of one that fills in.
type Standing struct {
	Use   string
	Until time.Time
}

// InUse says whether the account may be used.
func (s Standing) InUse() bool {
	return s.Use == UseOn || s.Use == UseLent || s.Use == UseFilling
}

// entryAt is what an account's own entry says at t: on when it is switched on or its back_at has come,
// lent before its used_until, else off. Every spelling of an entry has an answer.
func entryAt(entry policy.AccountUse, t time.Time) Standing {
	back, hasBack := choiceTime(entry.BackAt)
	until, lent := choiceTime(entry.UsedUntil)
	switch {
	case entry.InUse || hasBack && !t.Before(back):
		return Standing{Use: UseOn}
	case lent && t.Before(until):
		return Standing{Use: UseLent, Until: until}
	}
	return Standing{Use: UseOff, Until: back}
}

// choiceTime reads a time the policy compiler accepted; false for one that is not set.
func choiceTime(text string) (time.Time, bool) {
	t, err := time.Parse(time.RFC3339, text)
	return t, err == nil
}

// limitedAt says whether an account the choice names is not in use at t. One the proxy no longer
// holds counts, as the owner chose without it.
func limitedAt(choice policy.AccountsInUse, t time.Time) bool {
	for _, entry := range choice.Accounts {
		if !entryAt(entry, t).InUse() {
			return true
		}
	}
	return false
}

// newcomersWait says whether an account the choice does not name waits: while an entry leaves one out,
// also after its back_at has come. That time brings back the account it names and no other.
func newcomersWait(choice policy.AccountsInUse) bool {
	for _, entry := range choice.Accounts {
		if !entry.InUse {
			return true
		}
	}
	return false
}

// standingAt is how a provider's choice sees the account with this reference at t. One it does
// not name, or that has no reference, is new while newcomers wait and is used at once otherwise.
func standingAt(choice policy.AccountsInUse, reference string, t time.Time) Standing {
	if entry, named := choice.Accounts[reference]; named {
		return entryAt(entry, t)
	}
	if newcomersWait(choice) {
		return Standing{Use: UseNew}
	}
	return Standing{Use: UseOn}
}

// limitedLocked says whether the provider is limited at t: an account its choice names, or one the
// proxy holds, is not in use then.
func (s *State) limitedLocked(provider string, t time.Time) bool {
	choice := s.cfg.AccountsInUse[provider]
	if limitedAt(choice, t) {
		return true
	}
	if !newcomersWait(choice) {
		return false
	}
	for id, c := range s.creds {
		if c.Provider == provider && !s.standingLocked(provider, id, t).InUse() {
			return true
		}
	}
	return false
}

// standingLocked is how the provider's choice sees a credential at t. It answers for any id: one the
// proxy never held has no reference.
func (s *State) standingLocked(provider, id string, t time.Time) Standing {
	return standingAt(s.cfg.AccountsInUse[provider], s.identities[id].Reference, t)
}

// AccountInUse says whether a provider's account may be used now.
func (s *State) AccountInUse(provider, id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.standingLocked(provider, id, s.now()).InUse()
}

// usable is the pool: the accounts of one provider that a request for one model may go to. Everything that ranks,
// prefers, replaces or pays asks it, so none of them repeats the rule.
type usable struct {
	s        *State
	provider string
	now      time.Time
	limited  bool // an account is not in use; else every account belongs
	filling  bool // none in use can take the request, and the ones that are off take over
}

// usableLocked is the pool of provider for model. An account in offer, what the proxy has just offered,
// can take the request unless it is used up; one that is not is judged by what is known of it.
func (s *State) usableLocked(provider, model string, now time.Time, offer []Candidate) usable {
	p := usable{s: s, provider: provider, now: now, limited: s.limitedLocked(provider, now)}
	mine := map[string]*Cred{}
	for id, c := range s.creds {
		if c.Provider == provider {
			mine[id] = c
		}
	}
	offered := map[string]bool{}
	for _, cand := range offer {
		if c := s.candidateLocked(cand); c.Provider == provider {
			mine[cand.ID], offered[cand.ID] = c, true
			p.limited = p.limited || !s.standingLocked(provider, cand.ID, now).InUse()
		}
	}
	if !p.limited || s.cfg.AccountsInUse[provider].WhenUsedUp != fillIn {
		return p
	}
	for id, c := range mine {
		if s.standingLocked(provider, id, now).InUse() && s.heldLocked(c, model, now, offered[id]).able() {
			return p
		}
	}
	p.filling = true
	return p
}

// fillIn is the when_used_up that lets the accounts that are off take over.
const fillIn = "others"

// has says whether a request may go to the account. One that takes over was named and switched off;
// a new one never joins.
func (p usable) has(id string) bool {
	if !p.limited {
		return true
	}
	standing := p.s.standingLocked(p.provider, id, p.now)
	return standing.InUse() || p.filling && standing.Use == UseOff
}

// sheds says whether a session leaves an account of the pool because it is read as used up. While the
// ones that are off take over, nothing waits for a refusal: the reading that would stop the request
// moves it, as an account with extra usage switched on would not refuse and would cost money.
func (p usable) sheds(c *Cred, model string) bool {
	return p.filling && p.spent(c, model)
}

// spent says whether an account of a limited provider is read as used up.
func (p usable) spent(c *Cred, model string) bool {
	return p.limited && c != nil && p.s.heldLocked(c, model, p.now, true).code == RankUsedUp
}

// leaves says whether a session on the account goes elsewhere with its next request, whatever else holds
// there: the account is outside the pool, or it sheds its sessions.
func (p usable) leaves(id, model string) bool {
	return !p.has(id) || p.sheds(p.s.creds[id], model)
}

// usesLocked is how every reader sees each account the proxy holds of a provider: as its choice does, and
// filling where it takes over. It is asked without a model, so only a limit of the whole account lets
// others take over here; the used-up week of one model shows in the decision for that model.
func (s *State) usesLocked(provider string, now time.Time) map[string]Standing {
	pool := s.usableLocked(provider, "", now, nil)
	uses := map[string]Standing{}
	for id, c := range s.creds {
		if c.Provider != provider {
			continue
		}
		standing := s.standingLocked(provider, id, now)
		if pool.filling && standing.Use == UseOff && !c.Disabled {
			standing = Standing{Use: UseFilling, Until: pool.over()}
		}
		uses[id] = standing
	}
	return uses
}

// over is when the taking over ends by itself: when the first account in use can serve again, or the
// first that is off is in use again and can. Zero when that is not known.
func (p usable) over() time.Time {
	var first time.Time
	for id, c := range p.s.creds {
		if c.Provider != p.provider {
			continue
		}
		standing, held := p.s.standingLocked(p.provider, id, p.now), p.s.heldLocked(c, "", p.now, false)
		at := held.until
		switch {
		case standing.Use == UseNew:
			continue
		case standing.Use == UseOff:
			if standing.Until.IsZero() || !held.able() && at.IsZero() {
				continue
			}
			at = latest(at, standing.Until)
		case held.passes() && at.IsZero():
			return time.Time{} // the proxy's own hold ends within minutes, and does not say when
		case at.IsZero() || standing.Use == UseLent && !at.Before(standing.Until):
			continue
		}
		if first.IsZero() || at.Before(first) {
			first = at
		}
	}
	return first
}

// ChoiceView is what a provider's choice of accounts comes to now.
type ChoiceView struct {
	Limited    bool   `json:"limited"`      // an account is not in use
	WhenUsedUp string `json:"when_used_up"` // stop or others
	// InUse and Total count provider accounts, each once however often it is signed in: the ones in
	// use, and all the proxy holds and has not disabled.
	InUse int `json:"in_use"`
	Total int `json:"total"`
	// Removed are the accounts the choice names and the proxy no longer holds; management only.
	Removed []RemovedAccount `json:"removed,omitempty"`
}

// RemovedAccount is an account the proxy no longer holds, by the masked label it last had, "" when
// none is remembered.
type RemovedAccount struct {
	Reference string `json:"reference"`
	Label     string `json:"label"`
}

// choiceLocked is the choice of a provider whose accounts have uses, same naming what a sign-in
// counts under (canonicalLocked). Nil while every account is in use and none it names is gone.
func (s *State) choiceLocked(provider string, uses map[string]Standing, same map[string]string, now time.Time) *ChoiceView {
	view := &ChoiceView{Limited: s.limitedLocked(provider, now), WhenUsedUp: s.cfg.AccountsInUse[provider].WhenUsedUp,
		Removed: s.removedLocked(provider)}
	if !view.Limited && len(view.Removed) == 0 {
		return nil
	}
	accounts := map[string]bool{}
	for id, use := range uses {
		if s.creds[id].Disabled {
			continue
		}
		if to := same[id]; s.creds[to] != nil {
			id = to
		}
		accounts[id] = accounts[id] || use.InUse()
	}
	view.Total = len(accounts)
	for _, inUse := range accounts {
		if inUse {
			view.InUse++
		}
	}
	return view
}

// removedLocked are the accounts a provider's choice names that the proxy no longer holds, by
// reference. None before the proxy's list was read, nor while it holds an account of the provider whose
// reference is not known, which can be any of them.
func (s *State) removedLocked(provider string) []RemovedAccount {
	if !s.inventoryLoaded {
		return nil
	}
	held, last := map[string]bool{}, map[string]Identity{}
	for id, c := range s.creds {
		if c.Provider != provider {
			continue
		}
		reference := s.identities[id].Reference
		if reference == "" {
			return nil
		}
		held[reference] = true
	}
	for _, id := range slices.Sorted(maps.Keys(s.identities)) {
		identity := s.identities[id]
		if identity.Seen.After(last[identity.Reference].Seen) {
			last[identity.Reference] = identity
		}
	}
	var removed []RemovedAccount
	for _, reference := range slices.Sorted(maps.Keys(s.cfg.AccountsInUse[provider].Accounts)) {
		if !held[reference] {
			removed = append(removed, RemovedAccount{Reference: reference, Label: last[reference].Label})
		}
	}
	return removed
}

// hold is why an account cannot take a request for a model now; the zero value is one that can.
type hold struct {
	code   string    // a stop reason code, "" for none
	until  time.Time // when that ends; zero when not known
	window string    // the window that is used up
	asOf   time.Time // when what proves it was read
	gone   bool      // the proxy no longer holds the account, under the code of one that is disabled
}

func (h hold) able() bool { return h.code == "" }

// passes says that the proxy holds the account back for a while, which ends by itself.
func (h hold) passes() bool { return h.code == StopCooling || h.code == StopRateLimited }

// heldLocked judges one account for the pool. One that is low, unread, stale or resting is able:
// nothing proves that it cannot serve. offered says the proxy offers it now, which only a used-up
// limit speaks against.
func (s *State) heldLocked(c *Cred, model string, now time.Time, offered bool) hold {
	if c.Disabled {
		return hold{code: DecisionDisabled, asOf: s.inventoryAt}
	}
	refused, wasRefused := s.refusals[c.ID]
	wasRefused = wasRefused && now.Sub(refused.at) <= refusalLookback
	// A 402 or 403 is no proof of a lost sign-in, and a reading since shows that it works.
	if !offered && wasRefused && refused.kind == FailSignIn && refused.status != 402 && refused.status != 403 && !c.pollAt.After(refused.at) {
		return hold{code: StopSignedOut, asOf: latest(refused.at, c.failedReadAt)}
	}
	if !offered && s.excludesLocked(c.ID, model) {
		return hold{code: StopNoAccount, asOf: now}
	}
	// A reading that shows a used-up window empty again waits to be confirmed (window.go). Until then
	// the account is tried, so an early reset ends a stop at once.
	if r := s.quotaRank(c.withFalls(), model, now, true); r.Blocked {
		return hold{code: RankUsedUp, until: r.BackAt, window: r.Window, asOf: latest(c.Windows[r.Window].ObservedAt, c.pollAt)}
	}
	if offered {
		return hold{}
	}
	cooling := hold{code: StopCooling, asOf: now}
	if s.ratedLocked(c, model, now) {
		cooling.code = StopRateLimited
	}
	if c.Unavailable && now.Before(c.NextRetryAfter) {
		cooling.until = c.NextRetryAfter
		return cooling
	}
	if wasRefused && s.refusedSinceLocked(c.ID, model) && (!refused.passes() || now.Sub(refused.at) < passingHold) {
		return cooling
	}
	return hold{}
}

// passingHold is how long the proxy leaves an account out after a failure that says nothing about its
// quota or its sign-in (a server error, a timeout), as it is set up by itself.
const passingHold = time.Minute

func (r refusal) passes() bool {
	switch r.kind {
	case FailHang, FailConnection, FailTimeout, FailOverloaded, FailServer:
		return true
	}
	return false
}

// withFalls is c with each fall that waits for its confirmation taken as it was read. It changes
// nothing in c.
func (c *Cred) withFalls() *Cred {
	out := c
	for kind := range c.tracks {
		fall, waits := c.waiting(kind)
		if !waits {
			continue
		}
		if out == c {
			copied := *c
			copied.Windows, copied.tracks = maps.Clone(c.Windows), maps.Clone(c.tracks)
			out = &copied
		}
		out.Windows[kind] = fall
		delete(out.tracks, kind)
	}
	return out
}

func latest(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

// PanicPick answers a pick whose decision panicked: the first account by id that may be used, by the
// setting alone. It reads no quota and nothing it needs can be missing. Without an account that is off
// it is the first one offered, and only for a session, as the proxy's own selector knows the rest.
func (s *State) PanicPick(in PickInput) PickResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	limited := false
	var on, off, unmanaged []Candidate
	for _, cand := range in.Candidates {
		provider := strings.ToLower(cand.Provider)
		if !Supported(provider) {
			unmanaged = append(unmanaged, cand)
			continue
		}
		standing := s.standingLocked(provider, cand.ID, now)
		limited = limited || !standing.InUse() || s.limitedLocked(provider, now)
		switch {
		case standing.InUse():
			on = append(on, cand)
		case standing.Use == UseOff && s.cfg.AccountsInUse[provider].WhenUsedUp == fillIn:
			off = append(off, cand)
		}
	}
	if !limited {
		if id := FallbackPick(in.Candidates); id != "" && in.Canonical != "" {
			return PickResult{Handled: true, AuthID: id}
		}
		return PickResult{}
	}
	for _, cands := range [][]Candidate{on, off, unmanaged} {
		if id := FallbackPick(cands); id != "" {
			return PickResult{Handled: true, AuthID: id}
		}
	}
	return PickResult{Handled: true, Reject: true, Reason: offeredOthers, Status: 503, Code: StopNoOffer}
}
