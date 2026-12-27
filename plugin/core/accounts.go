package core

import (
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
)

// Standing is one of the uses above, and the time the entry sets for it: the back_at of one that is
// off, the used_until of one that is lent.
type Standing struct {
	Use   string
	Until time.Time
}

// InUse says whether the account may be used.
func (s Standing) InUse() bool { return s.Use == UseOn || s.Use == UseLent }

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
