package core

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"
)

// A provisional replacement served a first turn that has not succeeded: the turn's caller may not
// read the session until a turn succeeds for it, and a failure gives nothing either.
func TestAProvisionalFirstTurnGrantsNoRead(t *testing.T) {
	s, _, in := policyFable(t)
	in.Identity = mainTurn("scope-a")
	if d := s.Route(in); !d.Handled || d.Model != opus {
		t.Fatalf("no provisional choice: %+v", d)
	}
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	if doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session != nil || doc.Reason != OwnedNotOwned {
		t.Fatalf("a provisional choice gave a read: %+v", doc)
	}
	servedAs(s, "t1", "key-a", "scope-a", opus, true)
	if doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session != nil {
		t.Fatalf("a failed provisional turn gave a read: %+v", doc)
	}
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil)
	if doc.Session == nil || doc.Session.ID != "claude:s1" || doc.Reason != "" {
		t.Fatalf("the verified success gave no read: %+v", doc)
	}
	if doc := s.Owned("claude:s1", clientID("key-a"), "scope-b", nil); doc.Session != nil || doc.Reason != OwnedNotOwned {
		t.Fatalf("another scope under the same key hash read it: %+v", doc)
	}
}

// The principal lives in memory: after a restart the session is the key's but unverified until
// its next correlated main success, and a command is refused meanwhile.
func TestARestartForgetsTheOwnedRead(t *testing.T) {
	s, c, in := policyFable(t)
	in.Identity = mainTurn("scope-a")
	s.Route(in)
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	r := New("boot-2", c.now)
	r.UpdateInventory(inventory)
	saved, _ := json.Marshal(s.Export())
	var p Persisted
	if err := json.Unmarshal(saved, &p); err != nil {
		t.Fatal(err)
	}
	r.Import(p)
	g := uint64(0)
	doc := r.Owned("claude:s1", clientID("key-a"), "scope-a", &OwnedCommand{CommandID: "c", Action: "switch", Account: opaqueID("claude-b"), Generation: &g})
	if doc.Session != nil || doc.Reason != OwnedUnverified || doc.Ack == nil || doc.Ack.Status != "rejected" || doc.Ack.Reason != OwnedUnverified {
		t.Fatalf("after a restart: %+v %+v", doc, doc.Ack)
	}
	if b := r.bindings["claude|claude:s1"]; b != nil && b.AuthID == "claude-b" {
		t.Fatal("an unverified command moved the session")
	}
}

// A success under no caller scope, or another one, after the principal's makes the session
// nobody's to read.
func TestAnUnscopedSuccessMakesTheSessionAmbiguous(t *testing.T) {
	s, _, in := policyFable(t)
	in.Identity = mainTurn("scope-a")
	s.Route(in)
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	if doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session == nil {
		t.Fatalf("the owner: %+v", doc)
	}
	servedAs(s, "t2", "key-a", "", opus, false)
	if doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session != nil || doc.Reason != OwnedAmbiguous {
		t.Fatalf("after an unscoped success: %+v", doc)
	}
}

func TestCanonicalRoot(t *testing.T) {
	for id, want := range map[string]bool{"claude:s1": true, "codex:t": true, "s1": false, "claude:": false, "pck:x": false,
		"lcp:x": false, "claude:s1:agent:a": false, " claude:s1": false, "claude:s1 ": false} {
		if canonicalRoot(id) != want {
			t.Errorf("canonicalRoot(%q) = %v", id, !want)
		}
	}
}

// restarted restores the state a proxy saved.
func restarted(t *testing.T, s *State, c *clock) *State {
	t.Helper()
	r := New("boot-2", c.now)
	r.UpdateInventory(inventory)
	r.UpdateRegistry(registered(fable, opus))
	r.SetConfig(s.cfg)
	saved, err := json.Marshal(s.Export())
	if err != nil {
		t.Fatal(err)
	}
	var p Persisted
	if err := json.Unmarshal(saved, &p); err != nil {
		t.Fatal(err)
	}
	r.Import(p)
	return r
}

// ownerSucceeds is a correlated main success of key-a's principal, as Route, Intercept and the
// usage record see it.
func ownerSucceeds(s *State, in RouteInput, trace string) {
	in.Identity = mainTurn("scope-a")
	s.Route(in)
	interceptedAs(s, trace, mainTurn("scope-a"), opus)
	servedAs(s, trace, "key-a", "scope-a", opus, false)
}

// A session another key was served under stays nobody's across a restart: the owner's next
// success after it reads nothing of the session.
func TestAnAmbiguousSessionStaysUnreadableAfterARestart(t *testing.T) {
	s, c, in := policyFable(t)
	ownerSucceeds(s, in, "t1")
	servedAs(s, "t2", "key-b", "scope-b", opus, false)
	client := clientID("key-a")
	if ack := s.Apply(Command{CommandID: "late", Client: client, Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "switch", AuthID: "claude-b"}); ack.Status != "rejected" {
		t.Fatal(ack)
	}
	for i := range 2 {
		for _, scope := range []string{"scope-a", ""} {
			snap := s.Band("s1", opus, client, scope, nil)
			if len(snap.Sessions) != 0 || len(snap.Acks) != 0 || snap.Providers["claude"] == nil {
				t.Fatalf("contested band: %+v %+v", snap.Sessions, snap.Acks)
			}
		}
		s = restarted(t, s, c)
		ownerSucceeds(s, in, fmt.Sprint("after", i))
		g := s.generationLocked("claude:s1")
		doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", &OwnedCommand{CommandID: "c", Action: "switch", Account: opaqueID("claude-b"), Generation: &g})
		if doc.Session != nil || doc.Reason != OwnedAmbiguous || doc.Ack == nil || doc.Ack.Status != "rejected" || doc.Pool == nil {
			t.Fatalf("restart %d: %+v %+v", i, doc, doc.Ack)
		}
	}
}

// One key's session is saved as not ambiguous, and after a restart it is read again only once
// that key's next main turn succeeds.
func TestAnOwnedSessionIsReadAgainAfterTheOwnersNextSuccess(t *testing.T) {
	s, c, in := policyFable(t)
	ownerSucceeds(s, in, "t1")
	if saved := s.Export().Sessions["claude:s1"]; !saved.Owned || saved.Ambiguous {
		t.Fatalf("the session's record: %+v", saved)
	}
	r := restarted(t, s, c)
	if doc := r.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session != nil || doc.Reason != OwnedUnverified {
		t.Fatalf("ownership came back from disk: %+v", doc)
	}
	ownerSucceeds(r, in, "t2")
	if doc := r.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session == nil || doc.Reason != "" {
		t.Fatalf("the owner's success after the restart: %+v", doc)
	}
}

// opened041 is a proxy that opens testdata/state-0.4.1.json, which 0.4.1's own code wrote (tag
// v0.4.1: Observe and Pick, then Export): key-a's answered session, one key-b was answered in too,
// one without a key, and two without an answer yet.
func opened041(t *testing.T) *State {
	t.Helper()
	saved, err := os.ReadFile("testdata/state-0.4.1.json")
	if err != nil {
		t.Fatal(err)
	}
	var p Persisted
	if err := json.Unmarshal(saved, &p); err != nil {
		t.Fatal(err)
	}
	s := New("boot-1", func() time.Time { return time.Date(2026, 12, 25, 12, 5, 0, 0, time.UTC) })
	s.UpdateInventory(inventory)
	s.Import(p)
	return s
}

func answeredBy(s *State, root, k string) {
	s.Observe(Usage{RequestID: root + k, Provider: "claude", Model: opus, SessionID: root, AuthID: "claude-a",
		ClientKey: "key-" + k, Scope: "scope-" + k, RequestedAt: s.now()})
}

// A session open during the update from 0.4.1 is shown to the keys 0.4.1 showed it to, then to its
// owner alone, with its account and the switch.
func TestASessionOf041IsShownAsItWas(t *testing.T) {
	s := opened041(t)
	keys := func(root string) string {
		seen := ""
		for _, k := range []string{"a", "b"} {
			if s.MayName(root, clientID("key-"+k)) {
				seen += k
			}
		}
		return seen
	}
	for _, c := range []struct{ root, opened, answered string }{
		{"claude:one-key", "a", "a"}, {"claude:two-keys", "a", "a"}, {"claude:no-key", "", ""},
		{"claude:first-turn-running", "ab", "a"}, {"claude:first-turn-failed", "ab", "a"},
	} {
		if s.sessions[c.root] == nil {
			t.Fatalf("%s is not in the file", c.root)
		}
		if got := keys(c.root); got != c.opened {
			t.Errorf("%s opened: keys %q read it, want %q", c.root, got, c.opened)
		}
		answeredBy(s, c.root, "a")
		if got := keys(c.root); got != c.answered {
			t.Errorf("%s after key-a's answer: keys %q read it, want %q", c.root, got, c.answered)
		}
	}

	s = opened041(t)
	client := clientID("key-a")
	if v := s.BuildForBand("one-key", opus, client).Sessions["one-key"]; v.ServedAuthID != opaqueID("claude-a") {
		t.Fatalf("the band's account: %+v", v)
	}
	ack := s.Apply(Command{CommandID: "c", BootID: "boot-1", Session: "claude:one-key", Client: client, Action: "switch",
		AuthID: "claude-b", CreatedAt: s.now()})
	if ack.Status != "applied" || s.bindings["claude|claude:one-key"].AuthID != "claude-b" {
		t.Fatalf("the band's switch: %+v", ack)
	}
}

// Another key answered in a session of 0.4.1 after the update makes it ambiguous, whether the
// owner has had a turn since or not, and it stays hidden: from both keys and across restarts.
func TestASessionOf041BecomesAmbiguous(t *testing.T) {
	for _, order := range []string{"ab", "b"} {
		for _, root := range []string{"claude:one-key", "claude:two-keys", "claude:first-turn-running", "claude:first-turn-failed"} {
			if order == "b" && root[7] == 'f' {
				continue // without an answer it has no owner: its first answer's key becomes it
			}
			s := opened041(t)
			for _, k := range order {
				answeredBy(s, root, string(k))
			}
			for range 2 {
				answeredBy(s, root, "a")
				for _, k := range []string{"a", "b"} {
					doc := s.Owned(root, clientID("key-"+k), "scope-"+k, nil)
					if s.MayName(root, clientID("key-"+k)) || doc.Session != nil || !s.sessions[root].ambiguous {
						t.Fatalf("%s after %s: key-%s reads it: %+v", root, order, k, doc)
					}
				}
				now := s.now
				saved, _ := json.Marshal(s.Export())
				var p Persisted
				if err := json.Unmarshal(saved, &p); err != nil {
					t.Fatal(err)
				}
				s = New("boot-2", now)
				s.UpdateInventory(inventory)
				s.Import(p)
			}
		}
	}
}

// "claude:codex:x" and "codex:x" are two sessions the band's raw ids name alike: each owner reads
// its own alone.
func TestEachOwnerReadsItsOwnRootAlone(t *testing.T) {
	s, _, _ := policyFable(t)
	roots := map[string]string{"claude:codex:x": "a", "codex:x": "b"}
	for root, k := range roots {
		interceptedAs(s, "t-"+k, RouteIdentity{Scope: "scope-" + k, Protocol: "claude", Root: root, Purpose: PurposeMain}, opus)
		s.Observe(Usage{RequestID: "r-" + k, TraceID: "t-" + k, Provider: "claude", Model: opus, SessionID: root,
			AuthID: "claude-" + k, ClientKey: "key-" + k, Scope: "scope-" + k, RequestedAt: s.now()})
	}
	for root, k := range roots {
		doc := s.Owned(root, clientID("key-"+k), "scope-"+k, nil)
		if doc.Session == nil || doc.Session.ID != root || doc.Session.ServedAuthID != opaqueID("claude-"+k) {
			t.Fatalf("%s read %+v %+v", root, doc, doc.Session)
		}
	}
}

func TestBandSelectionAndFirstBinding(t *testing.T) {
	s, c, in := policyFable(t)
	ownerSucceeds(s, in, "first")
	s.UpdateRegistry(registered(fable, opus, sonnet))
	client := clientID("key-a")
	for _, id := range claudes {
		s.MergeWindows(id, "claude", []Window{
			{Kind: "7d_opus", Remaining: 0, ObservedAt: c.t},
			{Kind: "7d_sonnet", Remaining: .3, ObservedAt: c.t},
		})
	}
	for _, selected := range []string{sonnet, "sonnet[1m]"} {
		snap := s.BuildForBand("s1", selected, client)
		v := snap.Sessions["s1"]
		if snap.Stop != nil || v.Route != nil || v.ServedModel != opus || len(v.Blocked) != 0 || v.SwitchImminent ||
			snap.Providers["claude"].Credentials[0].LimitingWindow != "7d_sonnet" {
			t.Fatalf("after selecting %s: %+v", selected, v)
		}
	}
	if got := s.BuildForBand("s1", "fable(high)", client).Sessions["s1"]; got.Route == nil || len(got.Blocked) != 2 {
		t.Fatalf("back on Fable: %+v", got)
	}
	codexWeek(s, c, "codex-a", 50)
	route := Command{Action: "route", CommandID: "route", Session: "s1", Provider: "codex", Model: sol, BootID: s.bootID, Client: client, CreatedAt: c.t}
	if ack := s.Apply(route); ack.Status != "applied" {
		t.Fatal(ack)
	}
	if v := s.BuildForBand("s1", sonnet, client).Sessions["s1"]; v.Model != sol || v.AuthID != "" {
		t.Fatalf("manual route: %+v", v)
	}
	before := s.Owned("claude:s1", client, "scope-a", nil).Session
	cmd := OwnedCommand{Action: "switch", CommandID: "first", BootID: "boot-1", Session: "claude:s1", Account: opaqueID("codex-a"), Generation: &before.Generation, Model: sol}
	for range 2 {
		doc := s.Owned("claude:s1", client, "scope-a", &cmd)
		if doc.Ack.Status != "applied" || doc.Ack.Generation != before.Generation+1 || doc.Session.Generation != doc.Ack.Generation ||
			doc.Session.AuthID != cmd.Account || doc.Session.LastSwitch != nil {
			t.Fatalf("first selection: %+v %+v", doc.Ack, doc.Session)
		}
	}
}

func TestSwitchRespectsKnownModelExclusions(t *testing.T) {
	s, c, in := policyFable(t)
	ownerSucceeds(s, in, "first")
	client, target := clientID("key-a"), opaqueID("claude-b")
	reg := registered(opus)
	reg[1].Models = []string{sonnet}
	s.UpdateRegistry(reg)
	band := s.BuildForBand("s1", opus, client)
	doc := s.Owned("claude:s1", client, "scope-a", nil)
	for _, v := range []*SessionView{band.Sessions["s1"], doc.Session.SessionView} {
		if len(v.Blocked) != 1 || v.Blocked[0] != target || v.NextAuthID == target || v.Takeover == target {
			t.Fatalf("Sonnet-only account offered for Opus: %+v", v)
		}
	}
	if band.Expected["claude"] != opaqueID("claude-a") {
		t.Fatal(band.Expected)
	}
	cmd := OwnedCommand{Action: "switch", CommandID: "excluded", Session: "claude:s1", BootID: "boot-1", Generation: &doc.Session.Generation, Model: opus, Account: target}
	if ack := s.Owned(cmd.Session, client, "scope-a", &cmd).Ack; ack.Reason != OwnedUnavailable {
		t.Fatal(ack)
	}
	move := Command{Action: "switch", CommandID: "band", Client: client, Session: "s1", BootID: "boot-1", CreatedAt: c.t, Model: opus, AuthID: "claude-b"}
	if ack := s.Apply(move); ack.Status != "rejected" {
		t.Fatal(ack)
	}
	s.RegistryUnanswered()
	move.CommandID = "unknown"
	if ack := s.Apply(move); ack.Status != "applied" {
		t.Fatal(ack)
	}
}

// Claude Code's own settings name no model: the band answers as when it sends none.
func TestASelectionThatNamesNoModelIsNone(t *testing.T) {
	for _, selected := range []string{"default", "opusplan", "best", "opusplan[1m]"} {
		s, c := newTestState()
		s.UpdateInventory(inventory)
		s.UpdateRegistry(registered(opus))
		setQuota(s, c, "claude-a", 0.9, 0.5, 24*time.Hour)
		setQuota(s, c, "claude-b", 0.9, 0.5, 4*24*time.Hour)
		served(s, c, "claude:s1", "claude-a", true)

		snap := s.BuildForBand("s1", selected, "")
		if v := snap.Sessions["s1"]; v.Provider != "claude" || v.Model != opus || v.AuthID != opaqueID("claude-a") ||
			len(v.Blocked) != 0 || v.SwitchImminent || snap.Stop != nil {
			t.Fatalf("%s in a working session: %+v, stop %+v", selected, v, snap.Stop)
		}
		if fresh := s.BuildForBand("new", selected, ""); fresh.Expected["claude"] != opaqueID("claude-a") || fresh.Stop != nil {
			t.Fatalf("%s in a new session: expected %v, stop %+v", selected, fresh.Expected, fresh.Stop)
		}

		move := Command{Action: "switch", CommandID: "move", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Model: selected, AuthID: "claude-b"}
		if ack := s.Apply(move); ack.Status != "applied" {
			t.Fatalf("%s switch: %+v", selected, ack)
		}
		for _, id := range claudes {
			setQuota(s, c, id, 0, 0.5, 24*time.Hour)
		}
		if stop := s.BuildForBand("s1", selected, "").Stop; stop == nil || stop.Model != opus || stop.Code == StopUnserved {
			t.Fatalf("%s with every account used up: %+v", selected, stop)
		}
	}
}

// A model the accounts' registries do not list stays excluded, whoever makes it.
func TestAConcreteUnlistedSelectionStaysExcluded(t *testing.T) {
	for _, selected := range []string{sonnet, "gemini-3-pro"} {
		s, c := newTestState()
		s.UpdateInventory(inventory)
		s.UpdateRegistry(registered(opus))
		served(s, c, "claude:s1", "claude-a", true)
		if got := s.BuildForBand("new", selected, "").Expected; len(got) != 0 {
			t.Fatalf("%s in a new session: %v", selected, got)
		}
		if v := s.BuildForBand("s1", selected, "").Sessions["s1"]; len(v.Blocked) != 2 || !v.SwitchImminent {
			t.Fatalf("%s in a session: %+v", selected, v)
		}
		move := Command{Action: "switch", CommandID: "move", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Model: selected, AuthID: "claude-b"}
		if ack := s.Apply(move); ack.Status != "rejected" {
			t.Fatalf("%s switch: %+v", selected, ack)
		}
	}
}

// A switch the owner check refuses is still answered as that switch.
func TestARefusedSwitchNamesItself(t *testing.T) {
	s, _, in := policyFable(t)
	ownerSucceeds(s, in, "first")
	servedAs(s, "other", "key-b", "scope-b", opus, false)
	g := uint64(0)
	cmd := OwnedCommand{Action: "switch", CommandID: "c", Session: "claude:s1", BootID: "boot-1", Generation: &g, Model: opus, Account: opaqueID("claude-b")}
	doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", &cmd)
	if a := doc.Ack; doc.Session != nil || a.Status != "rejected" || a.Reason != OwnedAmbiguous ||
		a.CommandID != "c" || a.Action != "switch" || a.Account != cmd.Account || a.Model != opus {
		t.Fatalf("refused switch: %+v", a)
	}
}

func TestBandScopedCoverage(t *testing.T) {
	p := newPool("alpha", "beta")
	common := []Window{win("5h", 90, poolNow.Add(time.Hour)), win("7d", 60, poolNow.Add(24*time.Hour))}
	p.header("alpha", common...)
	p.full("beta", append(common, win("7d_fable", 30, poolNow.Add(24*time.Hour)))...)
	check := func(model string, incomplete bool) {
		t.Helper()
		for _, c := range p.s.BuildForBand("", model, "").Providers["claude"].Credentials {
			if c.ID == opaqueID("alpha") {
				if c.Incomplete != incomplete || c.LimitingWindow != "7d" {
					t.Fatalf("%s: %+v", model, c)
				}
				return
			}
		}
		t.Fatal("missing alpha")
	}
	check(fable, true)
	check(opus, false)
	p.full("alpha", common...)
	check(fable, false)
}
