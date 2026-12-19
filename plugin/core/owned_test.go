package core

import (
	"encoding/json"
	"fmt"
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

// restarted is s after a proxy restart from the state file it saved, passed through rewrite as
// another plugin version would leave it.
func restarted(t *testing.T, s *State, c *clock, rewrite func([]byte) []byte) *State {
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
	if err := json.Unmarshal(rewrite(saved), &p); err != nil {
		t.Fatal(err)
	}
	r.Import(p)
	return r
}

func unchanged(saved []byte) []byte { return saved }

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
	for i := range 2 {
		s = restarted(t, s, c, unchanged)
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
	if saved := s.Export().Sessions["claude:s1"]; saved.Ambiguous == nil || *saved.Ambiguous {
		t.Fatalf("the session's record: %+v", saved)
	}
	r := restarted(t, s, c, unchanged)
	if doc := r.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session != nil || doc.Reason != OwnedUnverified {
		t.Fatalf("ownership came back from disk: %+v", doc)
	}
	ownerSucceeds(r, in, "t2")
	if doc := r.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session == nil || doc.Reason != "" {
		t.Fatalf("the owner's success after the restart: %+v", doc)
	}
}

// session041 is a session's record as quota-pilot 0.4.1 reads and writes it (plugin/core/state.go
// at 528c700).
type session041 struct {
	Provider       string    `json:"provider,omitempty"`
	Model          string    `json:"model,omitempty"`
	ServedAuth     string    `json:"served_auth,omitempty"`
	RequestedModel string    `json:"requested_model,omitempty"`
	LastMainAt     time.Time `json:"last_main_at"`
	LastSeen       time.Time `json:"last_seen"`
	LastSwitch     *Switch   `json:"last_switch,omitempty"`
	Client         string    `json:"client,omitempty"`
	Owned          bool      `json:"owned,omitempty"`
	Last           Tokens    `json:"last,omitzero"`
	RoutedModel    string    `json:"routed_model,omitempty"`
	Generation     uint64    `json:"generation,omitempty"`
}

// A state file 0.4.1 rewrote has sessions it read without error and saved without the mark: such
// a session cannot say whose its history is, so nobody reads it for its life.
func TestASessionRewrittenBy041IsUnattributed(t *testing.T) {
	s, c, in := policyFable(t)
	ownerSucceeds(s, in, "t1")
	through041 := func(saved []byte) []byte {
		var doc map[string]json.RawMessage
		var sessions map[string]session041
		if err := json.Unmarshal(saved, &doc); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(doc["sessions"], &sessions); err != nil || sessions["claude:s1"].Client != clientID("key-a") {
			t.Fatalf("0.4.1 reads %v %+v", err, sessions)
		}
		doc["sessions"], _ = json.Marshal(sessions)
		rewritten, _ := json.Marshal(doc)
		return rewritten
	}
	s = restarted(t, s, c, through041)
	for i := range 2 {
		ownerSucceeds(s, in, fmt.Sprint("after", i))
		if doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session != nil || doc.Reason != OwnedUnattributed || doc.Pool == nil {
			t.Fatalf("restart %d: %+v", i, doc)
		}
		s = restarted(t, s, c, unchanged)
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
