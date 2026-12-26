package core

import (
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// The rules of the choice of accounts (accounts.go), and which account a credential is for them.
// Every account and reference here is made up.

func usedAccounts(entries map[string]policy.AccountUse) policy.AccountsInUse {
	return policy.AccountsInUse{Accounts: entries, WhenUsedUp: "stop"}
}

// Each row is one moment: what the choice says of a named account, one it does not name and one
// without a reference, and whether the provider is limited then.
func TestWhichAccountsAreInUse(t *testing.T) {
	const back, until = "2026-12-25T08:00:00Z", "2026-12-23T14:30:00Z"
	at := func(text string) time.Time {
		t.Helper()
		v, err := time.Parse(time.RFC3339Nano, text)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	now := at("2026-12-20T00:00:00Z")
	beforeBack, beforeUntil := at(back).Add(-time.Nanosecond), at(until).Add(-time.Nanosecond)
	on := policy.AccountUse{InUse: true}
	for _, tc := range []struct {
		name    string
		entry   policy.AccountUse
		t       time.Time
		use     string
		ends    string // when the use ends by itself, "" for never
		limited bool
	}{
		{"on", on, now, UseOn, "", false},
		{"off", policy.AccountUse{}, now, UseOff, "", true},
		{"off until a time", policy.AccountUse{BackAt: back}, now, UseOff, back, true},
		{"the last moment before it is back", policy.AccountUse{BackAt: back}, beforeBack, UseOff, back, true},
		{"back at that very second", policy.AccountUse{BackAt: back}, at(back), UseOn, "", false},
		{"back for long", policy.AccountUse{BackAt: back}, at(back).AddDate(1, 0, 0), UseOn, "", false},
		{"back in another zone's words", policy.AccountUse{BackAt: "2026-12-25T16:00:00+08:00"}, at(back), UseOn, "", false},
		{"lent", policy.AccountUse{UsedUntil: until}, now, UseLent, until, false},
		{"the last moment it is lent", policy.AccountUse{UsedUntil: until}, beforeUntil, UseLent, until, false},
		{"off at that very second", policy.AccountUse{UsedUntil: until}, at(until), UseOff, "", true},
		{"lent, then off, then back: lent", policy.AccountUse{UsedUntil: until, BackAt: back}, now, UseLent, until, false},
		{"lent, then off, then back: off", policy.AccountUse{UsedUntil: until, BackAt: back}, at(until), UseOff, back, true},
		{"lent, then off, then back: on", policy.AccountUse{UsedUntil: until, BackAt: back}, at(back), UseOn, "", false},
		{"back before it was given up", policy.AccountUse{UsedUntil: back, BackAt: until}, now, UseLent, until, false},
		{"back while it was lent", policy.AccountUse{UsedUntil: back, BackAt: until}, at(until), UseOn, "", false},
	} {
		choice := usedAccounts(map[string]policy.AccountUse{"acc_on": on, "acc_x": tc.entry})
		want := Standing{Use: tc.use}
		if tc.ends != "" {
			want.Until = at(tc.ends)
		}
		got := standingAt(choice, "acc_x", tc.t)
		if got.Use != want.Use || !got.Until.Equal(want.Until) || got.InUse() == tc.limited {
			t.Errorf("%s: %+v, want %+v", tc.name, got, want)
		}
		if limitedAt(choice, tc.t) != tc.limited {
			t.Errorf("%s: limited %v", tc.name, !tc.limited)
		}
		if got := standingAt(choice, "acc_on", tc.t); got != (Standing{Use: UseOn}) {
			t.Errorf("%s: the account that is on is %+v", tc.name, got)
		}
		newcomer := Standing{Use: UseOn}
		if tc.limited {
			newcomer.Use = UseNew
		}
		for _, reference := range []string{"acc_unnamed", ""} {
			if got := standingAt(choice, reference, tc.t); got != newcomer || got.InUse() == tc.limited {
				t.Errorf("%s: an account the choice does not name (%q) is %+v, want %+v", tc.name, reference, got, newcomer)
			}
			choice.WhenUsedUp = "others" // which never brings a new account in
			if got := standingAt(choice, reference, tc.t); got != newcomer {
				t.Errorf("%s: with others, %q is %+v", tc.name, reference, got)
			}
		}
	}
}

// At the state: a provider without a choice uses everything, one provider's choice leaves the other
// alone, two sign-ins to one account share its entry, an account the proxy no longer holds still
// limits, and a time that passes changes the answer with nothing loaded or read again.
func TestTheChoiceOfAccountsAtTheState(t *testing.T) {
	s, c := orderedState(t, orderedAccount{"a", 1, .5, time.Hour, 0}, orderedAccount{"b", 2, .5, time.Hour, 0},
		orderedAccount{"b-again", 2, .5, time.Hour, 0}, orderedAccount{"unverified", 0, .5, time.Hour, 0})
	refA, refB := s.identities["a"].Reference, s.identities["b"].Reference
	check := func(step string, want map[string]bool) {
		t.Helper()
		for _, id := range []string{"a", "b", "b-again", "unverified", "never held"} {
			if got := s.AccountInUse("claude", id); got != want[id] {
				t.Errorf("%s: %s in use %v", step, id, got)
			}
			if !s.AccountInUse("codex", id) || !s.AccountInUse("gemini", id) {
				t.Errorf("%s: another provider lost %s", step, id)
			}
		}
	}
	all := map[string]bool{"a": true, "b": true, "b-again": true, "unverified": true, "never held": true}
	check("no choice", all)
	choose := func(entries map[string]policy.AccountUse) {
		s.SetConfig(Config{AccountsInUse: map[string]policy.AccountsInUse{"claude": usedAccounts(entries)}})
	}
	choose(map[string]policy.AccountUse{refA: {InUse: true}, refB: {InUse: true}})
	check("every named account in use", all)
	choose(map[string]policy.AccountUse{refA: {InUse: true}, refB: {BackAt: c.t.Add(time.Hour).Format(time.RFC3339)}})
	check("b off for an hour", map[string]bool{"a": true})
	if !s.limitedLocked("claude", c.t) || s.limitedLocked("codex", c.t) {
		t.Error("limited is not the provider's own")
	}
	c.add(time.Hour)
	check("the hour passed", all)
	choose(map[string]policy.AccountUse{refA: {InUse: true}, "acc_gone": {}})
	check("only a chosen, the other account gone", map[string]bool{"a": true})
}

// The choice knows an account by the reference last verified for its credential: through a restart
// before the first read, a read that fails, one that cannot prove the member, a disabled and a
// removed account. A read that shows another account replaces it, or clears it when that one cannot
// be proven.
func TestTheChoiceRemembersAnAccount(t *testing.T) {
	const workspace = "codex:Workspace-X"
	cred := CredInfo{ID: "x.json", Index: "1", Provider: "codex", Email: "ada@example.com"}
	other := CredInfo{ID: "y.json", Index: "2", Provider: "codex", Email: "bea@example.com"}
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{cred, other})
	if s.identities[cred.ID].Reference != "" {
		t.Fatal("a reference before any proof")
	}
	s.SetLoginIdentity(cred, workspace, "member-1", true)
	first := s.servingIDs[cred.ID].reference
	keeps := func(step string, s *State, want string) {
		t.Helper()
		if got := s.identities[cred.ID]; got.Reference != want || (want != "") != (got.Label == "a•••") {
			t.Errorf("%s: remembered %+v, want %q", step, got, want)
		}
		s.SetConfig(Config{AccountsInUse: map[string]policy.AccountsInUse{"codex": usedAccounts(map[string]policy.AccountUse{first: {}, "acc_other": {InUse: true}})}})
		use := UseNew
		if want == first {
			use = UseOff
		}
		if got := s.standingLocked("codex", cred.ID, s.now()); got.Use != use {
			t.Errorf("%s: %+v, want %s", step, got, use)
		}
	}
	keeps("verified", s, first)
	s.SetLoginIdentity(cred, "", "", false)
	keeps("a failed read", s, first)
	s.SetLoginIdentity(cred, workspace, "", true)
	keeps("a login that names no member", s, first)
	disabled := cred
	disabled.Disabled = true
	s.UpdateInventory([]CredInfo{disabled, other})
	s.SetLoginIdentity(disabled, workspace, "member-1", true)
	keeps("disabled on the proxy", s, first)
	s.UpdateInventory([]CredInfo{other})
	keeps("removed from the proxy", s, first)

	restarted := New("boot-2", c.now)
	restarted.Import(s.Export())
	keeps("a restart, before the proxy's list", restarted, first)
	restarted.UpdateInventory([]CredInfo{cred, other})
	keeps("a restart, before the first read", restarted, first)
	if restarted.referenceLocked(cred.ID) != "" {
		t.Error("a remembered account counts as verified")
	}

	restarted.SetLoginIdentity(cred, workspace, "member-2", true)
	second := restarted.servingIDs[cred.ID].reference
	if second == "" || second == first {
		t.Fatal(second)
	}
	keeps("another member of the workspace", restarted, second)
	restarted.SetLoginIdentity(cred, "codex:Workspace-Y", "", true)
	keeps("another workspace, its member unproven", restarted, "")
}
