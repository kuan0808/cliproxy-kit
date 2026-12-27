package core

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// The rules of the choice of accounts (accounts.go), and which account a credential is for them.
// Every account and reference here is made up.

func usedAccounts(entries map[string]policy.AccountUse) policy.AccountsInUse {
	return policy.AccountsInUse{Accounts: entries, WhenUsedUp: "stop"}
}

// Each row of the shared table is one moment: what the choice says of a named account, one it does not
// name and one without a reference, and whether a named one is not in use then. Settings holds its own
// answer, for the moment between a press and the plugin's, to the same table
// (ui/tests/accountChoice.test.ts).
func TestWhichAccountsAreInUse(t *testing.T) {
	data, err := os.ReadFile("testdata/accounts-in-use.json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []struct {
		Name    string
		Entry   policy.AccountUse
		At      time.Time
		Use     string
		Until   time.Time // the zero time for none
		Limited bool
	}
	if err := json.Unmarshal(data, &rows); err != nil || len(rows) == 0 {
		t.Fatalf("%d rows: %v", len(rows), err)
	}
	on := policy.AccountUse{InUse: true}
	for _, tc := range rows {
		choice := usedAccounts(map[string]policy.AccountUse{"acc_on": on, "acc_x": tc.Entry})
		got := standingAt(choice, "acc_x", tc.At)
		if got.Use != tc.Use || !got.Until.Equal(tc.Until) || got.InUse() == tc.Limited {
			t.Errorf("%s: %+v, want %s until %v", tc.Name, got, tc.Use, tc.Until)
		}
		if limitedAt(choice, tc.At) != tc.Limited {
			t.Errorf("%s: limited %v", tc.Name, !tc.Limited)
		}
		if got := standingAt(choice, "acc_on", tc.At); got != (Standing{Use: UseOn}) {
			t.Errorf("%s: the account that is on is %+v", tc.Name, got)
		}
		newcomer := Standing{Use: UseOn}
		if !tc.Entry.InUse { // also after its time has come
			newcomer.Use = UseNew
		}
		for _, reference := range []string{"acc_unnamed", ""} {
			if got := standingAt(choice, reference, tc.At); got != newcomer {
				t.Errorf("%s: an account the choice does not name (%q) is %+v, want %+v", tc.Name, reference, got, newcomer)
			}
			choice.WhenUsedUp = "others" // which never brings a new account in
			if got := standingAt(choice, reference, tc.At); got != newcomer {
				t.Errorf("%s: with others, %q is %+v", tc.Name, reference, got)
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
	check("the hour passed: the new one still waits", map[string]bool{"a": true, "b": true, "b-again": true})
	if !s.limitedLocked("claude", c.t) {
		t.Error("a waiting account does not limit the provider")
	}
	delete(s.creds, "unverified")
	if s.limitedLocked("claude", c.t) {
		t.Error("limited with every account in use")
	}
	choose(map[string]policy.AccountUse{refA: {InUse: true}, "acc_gone": {}})
	check("only a chosen, the other account gone", map[string]bool{"a": true})
}

// A time that comes brings back only the account it names. One signed in meanwhile waits until the
// owner turns it on, and the next new one waits again; "use all" ends the waiting.
func TestANewAccountWaitsUntilItIsTurnedOn(t *testing.T) {
	const friday = "2026-12-25T08:00:00Z"
	c := &clock{t: time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)}
	s := New("boot", c.now)
	ids := map[string]string{"a": "acc_a", "b": "acc_b", "new": "acc_new", "newer": "acc_newer"}
	for id, ref := range ids {
		s.credLocked(id, "claude")
		s.identities[id] = Identity{Reference: ref}
	}
	check := func(step string, want map[string]string) {
		t.Helper()
		for id := range ids {
			if got := s.standingLocked("claude", id, c.t).Use; got != want[id] {
				t.Errorf("%s: %s is %s, want %s", step, id, got, want[id])
			}
		}
	}
	entries := map[string]policy.AccountUse{"acc_a": {InUse: true}, "acc_b": {BackAt: friday}}
	choose := func() {
		s.SetConfig(Config{AccountsInUse: map[string]policy.AccountsInUse{"claude": usedAccounts(entries)}})
	}
	choose()
	check("off until Friday", map[string]string{"a": UseOn, "b": UseOff, "new": UseNew, "newer": UseNew})
	c.add(48 * time.Hour)
	check("Friday passed", map[string]string{"a": UseOn, "b": UseOn, "new": UseNew, "newer": UseNew})
	entries["acc_new"] = policy.AccountUse{InUse: true}
	choose()
	check("turned on", map[string]string{"a": UseOn, "b": UseOn, "new": UseOn, "newer": UseNew})
	s.SetConfig(Config{})
	check("use all", map[string]string{"a": UseOn, "b": UseOn, "new": UseOn, "newer": UseOn})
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
