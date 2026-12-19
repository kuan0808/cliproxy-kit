package core

import (
	"encoding/json"
	"testing"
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
