package core

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"reflect"
	"slices"
	"strings"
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

// chosen is the made-up Claude accounts a, b, c and d and the Codex accounts x and y, each signed in,
// registered and half full; b's week resets first, then c's, d's and a's, so a pick without a choice
// takes b.
type chosen struct {
	*State
	t    *testing.T
	c    *clock
	list []CredInfo
	reg  []Registered
	// fiveReset is when every 5-hour window resets, three hours after the first reading.
	fiveReset, start time.Time
	presses          int
}

var fourOffered = []Candidate{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "c", Provider: "claude"}, {ID: "d", Provider: "claude"}}

func newChosen(t *testing.T) *chosen {
	t.Helper()
	s, c := newTestState()
	f := &chosen{State: s, t: t, c: c, start: c.t}
	for i, id := range []string{"a", "b", "c", "d", "x", "y"} {
		provider, models := "claude", []string{opus, fable, sonnet}
		if i > 3 {
			provider, models = "codex", []string{astra, sol}
		}
		f.list = append(f.list, CredInfo{ID: id, Index: id, Provider: provider, Email: id + "@example.com"})
		f.reg = append(f.reg, Registered{ID: id, Provider: provider, Models: models})
	}
	s.UpdateInventory(f.list)
	s.UpdateRegistry(f.reg)
	for i, info := range f.list {
		if info.Provider == "claude" {
			s.SetIdentity(info.ID, madeUpSeat(i+1))
		} else {
			s.SetLoginIdentity(info, "codex:Workspace-"+info.ID, "member", true)
			codexWeek(s, c, info.ID, 50)
		}
		f.left(info.ID, .5)
	}
	return f
}

// weekResets is when each account's week resets, from the fixture's first moment.
var weekResets = map[string]time.Duration{"a": 100 * time.Hour, "b": 20 * time.Hour, "c": 40 * time.Hour, "d": 60 * time.Hour}

// left reads a Claude account's 5-hour window now, half its week being left.
func (f *chosen) left(id string, five float64) { f.leftOf(id, five, .5) }

func (f *chosen) leftOf(id string, five, week float64) {
	if weekResets[id] == 0 {
		return
	}
	if !f.fiveReset.After(f.c.t) {
		f.fiveReset = f.c.t.Add(3 * time.Hour)
	}
	f.MergeWindows(id, "claude", []Window{{Kind: KindFiveHour, Remaining: five, ResetAt: f.fiveReset, ObservedAt: f.c.t},
		{Kind: KindWeekly, Remaining: week, ResetAt: f.start.Add(weekResets[id]), ObservedAt: f.c.t}})
}

func (f *chosen) reference(id string) string { return f.identities[id].Reference }

// use sets a provider's choice by account id; the ones it leaves out are not named.
func (f *chosen) use(provider, whenUsedUp string, entries map[string]policy.AccountUse) {
	named := map[string]policy.AccountUse{}
	for id, entry := range entries {
		reference := f.reference(id)
		if reference == "" {
			f.t.Fatalf("%s has no reference", id)
		}
		named[reference] = entry
	}
	cfg := f.Config()
	cfg.AccountsInUse = maps.Clone(cfg.AccountsInUse)
	if cfg.AccountsInUse == nil {
		cfg.AccountsInUse = map[string]policy.AccountsInUse{}
	}
	cfg.AccountsInUse[provider] = policy.AccountsInUse{Accounts: named, WhenUsedUp: whenUsedUp}
	f.SetConfig(cfg)
}

// only uses the accounts on, and switches the other Claude accounts off but d, which stays new.
func (f *chosen) only(whenUsedUp string, on ...string) {
	entries := map[string]policy.AccountUse{}
	for _, id := range []string{"a", "b", "c"} {
		entries[id] = policy.AccountUse{InUse: slices.Contains(on, id)}
	}
	f.use("claude", whenUsedUp, entries)
}

// change edits what the proxy says of one account.
func (f *chosen) change(id string, edit func(*CredInfo)) {
	f.list = slices.Clone(f.list)
	for i := range f.list {
		if f.list[i].ID == id {
			edit(&f.list[i])
		}
	}
	f.UpdateInventory(f.list)
}

func (f *chosen) remove(id string) {
	f.list = slices.DeleteFunc(slices.Clone(f.list), func(c CredInfo) bool { return c.ID == id })
	f.reg = slices.DeleteFunc(slices.Clone(f.reg), func(r Registered) bool { return r.ID == id })
	f.UpdateInventory(f.list)
	f.UpdateRegistry(f.reg)
}

// refused is a request of another session that the account answers with status.
func (f *chosen) refused(id string, status int) { f.refusedIn("claude:other", id, status) }

func (f *chosen) refusedIn(session, id string, status int) {
	attemptEnds(f.State, f.c, session, id, status, "", time.Second, time.Second)
}

func (f *chosen) decide(session, model string, offer ...Candidate) Decision {
	f.t.Helper()
	in := PickInput{Provider: "claude", Model: model, Canonical: session, Parent: parentOf(session), Candidates: offer}
	d, _ := explainChanged(f.State, in)
	if got := checkedPick(f.State, in); got.AuthID != d.AuthID {
		f.t.Fatalf("explained %q, picked %q", d.AuthID, got.AuthID)
	}
	return d
}

// The accounts a request may go to: all without a choice, the ones in use with one, and the ones that
// are off beside them only while none in use can take the request and they are to take over.
func TestTheAccountsARequestMayGoTo(t *testing.T) {
	hold := func(edit func(*chosen, *CredInfo)) func(*chosen) {
		return func(f *chosen) { f.change("a", func(c *CredInfo) { edit(f, c) }) }
	}
	empty := func(f *chosen) { f.left("a", 0) }
	for _, tc := range []struct {
		name   string
		choice string // when_used_up; "" for no choice
		on     string // the accounts switched on, "a" for ""
		model  string // opus for ""
		adjust func(*chosen)
		want   string
	}{
		{name: "no choice", want: "abcd"},
		{name: "no choice and a is used up", adjust: empty, want: "abcd"},
		{name: "stop", choice: "stop", want: "a"},
		{name: "stop, used up", choice: "stop", adjust: empty, want: "a"},
		{name: "others, able", choice: "others", want: "a"},
		{name: "others, used up: the new one stays out", choice: "others", adjust: empty, want: "abc"},
		{name: "others, one of two used up", choice: "others", on: "ab", adjust: empty, want: "ab"},
		{name: "others, both used up", choice: "others", on: "ab", adjust: func(f *chosen) { f.left("a", 0); f.left("b", 0) }, want: "abc"},
		{name: "low is able", choice: "others", adjust: func(f *chosen) { f.left("a", .01) }, want: "a"},
		{name: "unknown is able", choice: "others", adjust: func(f *chosen) { f.creds["a"].Windows = nil }, want: "a"},
		{name: "read too long ago is able", choice: "others", want: "a", adjust: func(f *chosen) {
			f.MergeWindows("a", "claude", []Window{{Kind: KindFiveHour, ResetAt: f.c.t.Add(3 * time.Hour), ObservedAt: f.c.t}})
			f.c.add(f.cfg.staleAfter() + time.Minute)
		}},
		{name: "a reset that passed is able", choice: "others", want: "a", adjust: func(f *chosen) { empty(f); f.c.add(3 * time.Hour) }},
		{name: "a server error a moment ago", choice: "others", adjust: func(f *chosen) { f.refused("a", 503) }, want: "abc"},
		{name: "resting is able", choice: "others", adjust: func(f *chosen) { restOn(f.State, f.c, "a"); f.c.add(time.Minute) }, want: "a"},
		{name: "empty for Fable alone", choice: "others", model: fable, adjust: func(f *chosen) { fableLeft(f.State, f.c, "a", 0) }, want: "abc"},
		{name: "able for the other models", choice: "others", adjust: func(f *chosen) { fableLeft(f.State, f.c, "a", 0) }, want: "a"},
		{name: "disabled on the proxy", choice: "others", want: "abc", adjust: hold(func(_ *chosen, c *CredInfo) { c.Disabled = true })},
		{name: "the proxy's cooldown", choice: "others", want: "abc", adjust: hold(func(f *chosen, c *CredInfo) {
			c.Unavailable, c.NextRetryAfter = true, f.c.t.Add(time.Minute)
		})},
		{name: "a cooldown that ended", choice: "others", want: "a", adjust: func(f *chosen) {
			f.change("a", func(c *CredInfo) { c.Unavailable, c.NextRetryAfter = true, f.c.t.Add(time.Minute) })
			f.c.add(time.Minute)
		}},
		{name: "a refusal by rate since it was last offered", choice: "others", adjust: func(f *chosen) { f.refused("a", 429) }, want: "abc"},
		{name: "signed out", choice: "others", adjust: func(f *chosen) { f.refused("a", 401) }, want: "abc"},
		{name: "not registered for the model", choice: "others", want: "abc", adjust: func(f *chosen) {
			f.reg[0].Models = []string{sonnet}
			f.UpdateRegistry(f.reg)
		}},
		{name: "removed from the proxy", choice: "others", adjust: func(f *chosen) { f.remove("a") }, want: "bc"},
		{name: "all off, others", choice: "others", on: "-", want: "abc"},
		{name: "all off, stop", choice: "stop", on: "-", want: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newChosen(t)
			if tc.choice != "" {
				on := tc.on
				if on == "" {
					on = "a"
				}
				f.only(tc.choice, strings.Split(on, "")...)
			}
			if tc.adjust != nil {
				tc.adjust(f)
			}
			model := tc.model
			if model == "" {
				model = opus
			}
			got := ""
			pool := f.usableLocked("claude", model, f.c.t, nil)
			for _, id := range []string{"a", "b", "c", "d"} {
				if f.creds[id] != nil && pool.has(id) {
					got += id
				}
			}
			if got != tc.want {
				t.Fatalf("may go to %q, want %q", got, tc.want)
			}
			if other := f.usableLocked("codex", astra, f.c.t, nil); other.limited || !other.has("x") || !other.has("y") {
				t.Fatal("the choice for Claude reached Codex")
			}
		})
	}
	t.Run("an account the proxy offers can take the request unless it is used up", func(t *testing.T) {
		f := newChosen(t)
		f.only("others", "a")
		f.refused("a", 401)
		if f.usableLocked("claude", opus, f.c.t, fourOffered[:1]).has("b") {
			t.Fatal("b takes over from an account that is offered")
		}
		f.left("a", 0)
		if !f.usableLocked("claude", opus, f.c.t, fourOffered[:1]).has("b") {
			t.Fatal("nobody takes over from a used-up account")
		}
	})
	t.Run("lent until a time", func(t *testing.T) {
		f := newChosen(t)
		f.use("claude", "stop", map[string]policy.AccountUse{"a": {InUse: true}, "b": {UsedUntil: f.c.t.Add(time.Hour).Format(time.RFC3339)}, "c": {}})
		for _, want := range []string{"ab", "a"} {
			got := ""
			for _, id := range []string{"a", "b", "c", "d"} {
				if f.usableLocked("claude", opus, f.c.t, nil).has(id) {
					got += id
				}
			}
			if got != want {
				t.Fatalf("%s: may go to %q, want %q", fmt.Sprint(f.c.t), got, want)
			}
			f.c.add(time.Hour)
		}
	})
}

// press moves a session by hand.
func (f *chosen) press(session, id string) Ack {
	f.presses++
	return f.Apply(Command{CommandID: fmt.Sprint("press-", f.presses), Session: session, BootID: "boot-1", CreatedAt: f.c.t, Action: "switch", AuthID: id})
}

// heldAs is why an account cannot take a request for model, "" when it can or is gone.
func (f *chosen) heldAs(id, model string) string {
	if c := f.creds[id]; c != nil {
		return f.heldLocked(c, model, f.c.t, false).code
	}
	return ""
}

// shown is each account's use in a document, with how long from the fixture's start until it ends, in
// the order the document lists them.
func (f *chosen) shown(pv *ProviderView) string {
	var out []string
	for _, v := range pv.Credentials {
		said := v.ID + ":" + v.Use
		if !v.UseUntil.IsZero() {
			said += "@" + v.UseUntil.Sub(f.start).String()
		}
		out = append(out, said)
	}
	return strings.Join(out, " ")
}

// heldBackFixture is the page's test fixture: the Claude credentials of the management snapshot while
// the proxy holds back the only account in use.
const heldBackFixture = "../../ui/tests/fixtures/heldBack.json"

// An account the proxy holds back says until when, in a field of its own and to the page alone, as
// long as the hold is what limits it. QUOTA_UPDATE_FIXTURES=1 writes the page's fixture anew.
func TestTheSnapshotSaysUntilWhenTheProxyHoldsAnAccount(t *testing.T) {
	f := newChosen(t)
	f.remove("d")
	// The moment the page's tests stand at, with readings of that moment.
	f.c.t = time.Date(2026, 12, 23, 20, 5, 0, 0, time.UTC)
	f.start = f.c.t
	for _, id := range []string{"a", "b", "c"} {
		f.left(id, .5)
	}
	f.only("stop", "a")
	until := f.c.t.Add(30 * time.Minute)
	f.change("a", func(c *CredInfo) { c.Unavailable, c.NextRetryAfter = true, until })
	check := func(step string, held, back time.Time) {
		t.Helper()
		for _, v := range f.Build().Providers["claude"].Credentials {
			wantHeld, wantBack := held, back
			if v.ID != "a" {
				wantHeld, wantBack = time.Time{}, time.Time{}
			}
			if !v.HeldUntil.Equal(wantHeld) || !v.BackAt.Equal(wantBack) {
				t.Errorf("%s: %s is held until %v, back at %v (%s)", step, v.ID, v.HeldUntil, v.BackAt, v.Reason)
			}
		}
	}
	check("held back", until, time.Time{})
	fixture, _ := json.MarshalIndent(f.Build().Providers["claude"].Credentials, "", "  ")
	fixture = append(fixture, '\n')
	if os.Getenv("QUOTA_UPDATE_FIXTURES") == "1" {
		if err := os.WriteFile(heldBackFixture, fixture, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if have, _ := os.ReadFile(heldBackFixture); !bytes.Equal(have, fixture) {
		t.Errorf("%s is not what the snapshot says now; write it anew with QUOTA_UPDATE_FIXTURES=1:\n%s", heldBackFixture, fixture)
	}
	band, _ := json.Marshal(f.BuildForBand("s", opus, "").Providers)
	if !bytes.Contains(band, []byte(`"credentials":[{`)) || bytes.Contains(band, []byte("held_until")) {
		t.Errorf("the band is told of the hold: %s", band)
	}

	f.c.add(30 * time.Minute)
	check("the hold ended", time.Time{}, time.Time{})
	f.change("a", func(c *CredInfo) { c.NextRetryAfter = f.c.t.Add(time.Minute) })
	f.left("a", 0)
	check("used up as well", time.Time{}, f.fiveReset)
}

// What a reader is told of each account: its use, when that ends, its place, and how many are in use.
// The fixture ranks b, c, d and a; its 5-hour windows reset after three hours.
func TestTheSnapshotSaysWhichAccountsAreInUse(t *testing.T) {
	at := func(f *chosen, d time.Duration) string { return f.start.Add(d).Format(time.RFC3339) }
	on := policy.AccountUse{InUse: true}
	for _, tc := range []struct {
		name   string
		adjust func(*chosen)
		want   string
		choice *ChoiceView // its Removed apart
	}{
		{"no choice", func(*chosen) {}, "b:on c:on d:on a:on", nil},
		{"every one named and in use", func(f *chosen) {
			f.use("claude", "others", map[string]policy.AccountUse{"a": on, "b": on, "c": on})
		}, "b:on c:on d:on a:on", nil},
		{"off, off until a time, lent, and a new one", func(f *chosen) {
			f.use("claude", "stop", map[string]policy.AccountUse{"a": {UsedUntil: at(f, 2*time.Hour)}, "b": {}, "c": {BackAt: at(f, 5*time.Hour)}})
		}, "a:lent@2h0m0s b:off c:off@5h0m0s d:new", &ChoiceView{Limited: true, WhenUsedUp: "stop", InUse: 1, Total: 4}},
		{"a back_at that has passed", func(f *chosen) {
			f.use("claude", "stop", map[string]policy.AccountUse{"a": on, "b": {BackAt: at(f, 0)}, "c": {}})
		}, "b:on a:on c:off d:new", &ChoiceView{Limited: true, WhenUsedUp: "stop", InUse: 2, Total: 4}},
		{"a sign-in that was never verified waits", func(f *chosen) {
			f.list = append(f.list, CredInfo{ID: "e", Index: "e", Provider: "claude", Email: "e@example.com"})
			f.UpdateInventory(f.list)
			f.only("stop", "a")
		}, "a:on b:off c:off d:new e:new", &ChoiceView{Limited: true, WhenUsedUp: "stop", InUse: 1, Total: 5}},
		{"others take over until the first in use is back", func(f *chosen) {
			f.only("others", "a")
			f.left("a", 0)
		}, "b:filling@3h0m0s c:filling@3h0m0s a:on d:new", &ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 3, Total: 4}},
		{"one that is off is in use again before that", func(f *chosen) {
			f.use("claude", "others", map[string]policy.AccountUse{"a": on, "b": {BackAt: at(f, time.Hour)}, "c": {}})
			f.left("a", 0)
		}, "b:filling@1h0m0s c:filling@1h0m0s a:on d:new", &ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 3, Total: 4}},
		{"but is used up itself then", func(f *chosen) {
			f.use("claude", "others", map[string]policy.AccountUse{"a": on, "b": {BackAt: at(f, time.Hour)}, "c": {}})
			f.left("a", 0)
			f.leftOf("b", .5, 0) // until its week resets, 20 hours in
		}, "c:filling@3h0m0s a:on b:filling@3h0m0s d:new", &ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 3, Total: 4}},
		{"one that is lent only until then never comes back", func(f *chosen) {
			f.use("claude", "others", map[string]policy.AccountUse{"a": {UsedUntil: at(f, 2*time.Hour)}, "b": {}, "c": {}})
			f.left("a", 0)
		}, "b:filling c:filling a:lent@2h0m0s d:new", &ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 3, Total: 4}},
		{"nobody is in use", func(f *chosen) { f.only("others") },
			"b:filling c:filling a:filling d:new", &ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 3, Total: 4}},
		{"nobody takes over when requests are to stop", func(f *chosen) {
			f.only("stop", "a")
			f.left("a", 0)
		}, "a:on b:off c:off d:new", &ChoiceView{Limited: true, WhenUsedUp: "stop", InUse: 1, Total: 4}},
		{"the used-up week of one model lets nobody take over here", func(f *chosen) {
			f.only("others", "a")
			f.MergeWindows("a", "claude", []Window{{Kind: "7d_fable", ResetAt: f.start.Add(9 * time.Hour), ObservedAt: f.c.t}})
		}, "a:on b:off c:off d:new", &ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 1, Total: 4}},
		{"one switched off on the proxy is no account here and takes nothing over", func(f *chosen) {
			f.only("others", "a")
			f.left("a", 0)
			f.change("b", func(c *CredInfo) { c.Disabled = true })
		}, "c:filling@3h0m0s a:on d:new b:off", &ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 2, Total: 3}},
		{"an account signed in twice", func(f *chosen) {
			f.list = append(f.list, CredInfo{ID: "a2", Index: "a2", Provider: "claude", Email: "a@example.com"})
			f.UpdateInventory(f.list)
			f.SetIdentity("a2", madeUpSeat(1))
			f.only("stop", "a")
		}, "a:on a2:on b:off c:off d:new", &ChoiceView{Limited: true, WhenUsedUp: "stop", InUse: 1, Total: 4}},
		{"an account that is on and gone", func(f *chosen) {
			f.use("claude", "stop", map[string]policy.AccountUse{"a": on, "b": on})
			f.remove("b")
		}, "c:on d:on a:on", &ChoiceView{WhenUsedUp: "stop", InUse: 3, Total: 3}},
		{"an account that is off and gone", func(f *chosen) {
			f.use("claude", "stop", map[string]policy.AccountUse{"a": on, "b": {}, "c": on, "d": on})
			f.remove("b")
		}, "c:on d:on a:on", &ChoiceView{Limited: true, WhenUsedUp: "stop", InUse: 3, Total: 3}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newChosen(t)
			gone := RemovedAccount{Reference: f.reference("b"), Label: "b•••"}
			tc.adjust(f)
			snap := f.Build()
			pv := snap.Providers["claude"]
			if got := f.shown(pv); got != tc.want {
				t.Errorf("%s\nwant %s", got, tc.want)
			}
			var removed []RemovedAccount
			if pv.Choice != nil {
				removed, pv.Choice.Removed = pv.Choice.Removed, nil
			}
			if !reflect.DeepEqual(pv.Choice, tc.choice) {
				t.Errorf("choice %+v, want %+v", pv.Choice, tc.choice)
			}
			if f.creds["b"] == nil != (len(removed) == 1 && removed[0] == gone) || len(removed) > 1 {
				t.Errorf("removed %+v", removed)
			}
			for _, v := range pv.Credentials {
				if v.Reference != f.reference(v.ID) {
					t.Errorf("%s goes by %q", v.ID, v.Reference)
				}
			}
			if got := f.shown(snap.Providers["codex"]); got != "x:on y:on" || snap.Providers["codex"].Choice != nil {
				t.Errorf("the other provider: %s, %+v", got, snap.Providers["codex"].Choice)
			}
		})
	}
}

// Before the proxy's list is read, no account is said to be gone; and a choice that cannot be read is
// said wherever the accounts are.
func TestWhatIsNotKnownOfTheChoiceIsSaid(t *testing.T) {
	f := newChosen(t)
	f.use("claude", "stop", map[string]policy.AccountUse{"a": {InUse: true}, "b": {}})
	f.remove("b")
	f.inventoryLoaded = false
	if c := f.Build().Providers["claude"].Choice; c == nil || c.Removed != nil {
		t.Errorf("before the list is read: %+v", c)
	}
	for _, unread := range []bool{false, true} {
		f.SetConfig(Config{AccountsUnread: unread})
		if f.Build().AccountsUnread != unread || f.BuildForBand("", "", "").AccountsUnread != unread || f.Owned("", "", "", nil).AccountsUnread != unread {
			t.Errorf("unread %v is not said everywhere", unread)
		}
	}
}

// An account is said to be gone only when no sign-in the proxy holds can be it. One that is disabled is
// not read, so its identity is forgotten in time while the proxy still holds it.
func TestAnAccountIsRemovedOnlyWhenThatIsCertain(t *testing.T) {
	f := newChosen(t)
	f.use("claude", "stop", map[string]policy.AccountUse{"a": {InUse: true}, "b": {}, "c": {InUse: true}, "d": {InUse: true}})
	gone := f.reference("b")
	f.change("b", func(c *CredInfo) { c.Disabled = true })
	f.c.add(101 * 24 * time.Hour)
	for i, id := range []string{"a", "b", "c", "d"} {
		if id != "b" {
			f.SetIdentity(id, madeUpSeat(i+1))
		}
	}
	cfg, saved := f.Config(), f.Export()
	f.State = New("boot-2", f.c.now)
	f.Import(saved)
	f.SetConfig(cfg)
	f.UpdateInventory(f.list)
	if f.reference("b") != "" {
		t.Fatal("the identity of b is still known")
	}
	if c := f.Build().Providers["claude"].Choice; c == nil || !c.Limited || c.Removed != nil {
		t.Errorf("b is held and not identified: %+v", c)
	}
	// The Codex accounts were not read since either, which says nothing about a Claude account.
	f.remove("b")
	if c := f.Build().Providers["claude"].Choice; c == nil || !slices.Equal(c.Removed, []RemovedAccount{{Reference: gone}}) {
		t.Errorf("b is gone and the others are identified: %+v", c)
	}
}

// The built-in size of each registered model, whatever the settings say of it.
func TestTheSnapshotNamesTheBuiltInContextSizes(t *testing.T) {
	f := newChosen(t)
	f.reg[0].Models = append(f.reg[0].Models, "claude-instant-9")
	f.UpdateRegistry(f.reg)
	f.SetConfig(Config{ContextLengths: map[string]int{opus: 5}})
	snap := f.Build()
	if got, want := snap.Providers["claude"].ContextBuiltIn, map[string]int{opus: 1000000, fable: 1000000, sonnet: 1000000}; !maps.Equal(got, want) {
		t.Errorf("claude %v", got)
	}
	if got, want := snap.Providers["codex"].ContextBuiltIn, map[string]int{astra: 272000, sol: 272000}; !maps.Equal(got, want) {
		t.Errorf("codex %v", got)
	}
}

// A client key reads who is in use and nothing that names an account in the settings: in the quota
// line's document, the session's and both pools.
func TestAClientKeyReadsNoReference(t *testing.T) {
	f := newChosen(t)
	served(f.State, f.c, "claude:s1", "a", false)
	f.only("others", "a")
	f.left("a", 0)
	f.remove("c")
	in := PoolInput{Models: []string{opus}, List: f.list, ListRead: true, Registry: f.reg, RegistryRead: true}
	documents := map[string]any{"band": f.BuildForBand("s1", opus, ""), "session": f.Owned("claude:s1", "", "", nil),
		"pool": f.Pool(in), "pool-v2": f.PoolV2(in, "5h")}
	management, _ := json.Marshal(f.Build())
	for _, private := range []string{"acc_", `"removed"`, `"context_built_in"`, "@example.com"} {
		if !strings.Contains(string(management), private) {
			t.Errorf("management does not read %s", private)
		}
		for name, doc := range documents {
			if raw, _ := json.Marshal(doc); strings.Contains(string(raw), private) {
				t.Errorf("%s holds %s: %s", name, private, raw)
			} else if !strings.Contains(string(raw), `"use":"filling"`) || !strings.Contains(string(raw), `"use_until":"`) {
				t.Errorf("%s does not say who is in use: %s", name, raw)
			}
		}
	}
	for name, pv := range map[string]*ProviderView{"band": f.BuildForBand("s1", opus, "").Providers["claude"], "session": f.Owned("claude:s1", "", "", nil).Pool["claude"]} {
		if want := (ChoiceView{Limited: true, WhenUsedUp: "others", InUse: 2, Total: 3}); pv.Choice == nil || !reflect.DeepEqual(*pv.Choice, want) {
			t.Errorf("%s: %+v, want %+v", name, pv.Choice, want)
		}
	}
	// One that is gone, with every other in use, is nothing a client key is told of.
	f.use("claude", "stop", map[string]policy.AccountUse{"a": {InUse: true}, "c": {InUse: true}})
	if f.Build().Providers["claude"].Choice == nil || f.BuildForBand("s1", opus, "").Providers["claude"].Choice != nil {
		t.Error("the band hints at a removed account")
	}
}
