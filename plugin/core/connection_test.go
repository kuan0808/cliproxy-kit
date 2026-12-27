package core

import (
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// tiedState is Codex thread t1 on codex-a, with codex-b as ready, after a compact on its connection
// "socket".
func tiedState(t *testing.T) (*State, *clock) {
	t.Helper()
	s, c := newTestState()
	s.UpdateInventory(append([]CredInfo{{ID: "codex-b", Provider: "codex"}}, inventory...))
	turnOn(s, "turn", "codex-a", PurposeMain)
	turnOn(s, "compact", "codex-a", PurposeCompact)
	if s.sessions["codex:t1"].Principal != "scope-a" || s.bindings["codex|codex:t1"].AuthID != "codex-a" {
		t.Fatal("the thread is not owned on codex-a")
	}
	return s, c
}

// turnOn has a frame of the thread picked with both accounts offered and answered by account.
func turnOn(s *State, request, account, purpose string) {
	codexFrame(s, request, sol, purpose)
	s.Pick(PickInput{Provider: "codex", Model: sol, Canonical: "codex:t1",
		Candidates: []Candidate{{ID: "codex-a", Provider: "codex"}, {ID: "codex-b", Provider: "codex"}}})
	s.NoteSelection(request, "pick-"+request)
	frameAnswered(s, "r-"+request, "pick-"+request, account, sol)
}

func ownerSwitches(s *State, account string) {
	b := s.bindings["codex|codex:t1"]
	b.AuthID, b.Reason = account, switchedReason
}

// Only the verified owner's main turn on the connection that compacted is sent back, and once: the
// frame that was leaves no request behind, and a later compact does not have it said again.
func TestOnlyAnOwnedMainTurnIsSentBackAndOnce(t *testing.T) {
	s, _ := tiedState(t)
	send := func(request, scope, purpose, trace string, socket bool) InterceptDecision {
		id := RouteIdentity{Scope: scope, Protocol: "codex", Root: "codex:t1", Purpose: purpose}
		if purpose != PurposeMain {
			id.Reason = purpose
		}
		return s.Intercept(InterceptInput{Session: "codex:t1", TraceID: trace, RequestID: request, Socket: socket, Format: "openai-response",
			RequestedModel: sol, Model: sol, Identity: id})
	}
	if d := send("stay", "scope-a", PurposeMain, "socket", true); d.Terminate {
		t.Fatalf("a turn that stays on its account was stopped: %+v", d)
	}
	ownerSwitches(s, "codex-b")
	for _, purpose := range []string{PurposeCompact, PurposeSide, PurposeReview, PurposeChild, PurposeFork, PurposeUnknown} {
		if d := send(purpose, "scope-a", purpose, "socket", true); d.Terminate {
			t.Errorf("a %s request was stopped: %+v", purpose, d)
		}
	}
	for name, d := range map[string]InterceptDecision{
		"another caller's turn":        send("caller", "scope-b", PurposeMain, "socket", true),
		"a turn on another connection": send("other", "scope-a", PurposeMain, "other socket", true),
		"a turn over HTTP":             send("http", "scope-a", PurposeMain, "socket", false),
	} {
		if d.Terminate {
			t.Errorf("%s was stopped: %+v", name, d)
		}
	}
	if d := send("back", "scope-a", PurposeMain, "socket", true); !d.Terminate || !d.Reconnect {
		t.Fatalf("the owner's turn went on: %+v", d)
	}
	s.NoteSelection("back", "pick-back")
	if _, joined := s.selections["pick-back"]; joined || s.executions["back"] != nil {
		t.Error("a reply can still be joined to the turn sent back")
	}
	if d := send("again", "scope-a", PurposeMain, "socket", true); d.Terminate {
		t.Errorf("a second turn of the connection was sent back: %+v", d)
	}
	codexFrame(s, "compact 2", sol, PurposeCompact)
	s.NoteSelection("compact 2", "pick-c2")
	frameAnswered(s, "r-c2", "pick-c2", "codex-a", sol)
	if d := send("third", "scope-a", PurposeMain, "socket", true); d.Terminate {
		t.Errorf("a turn after another compact was sent back: %+v", d)
	}
}

// What sends a turn back is the account of the connection's last compact failing it, or the user's
// choice; never a mere cancel, nor a tie that another account's or model's reply has ended.
func TestWhenATurnLeavesTheAccountOfItsConnection(t *testing.T) {
	failed := func(session, model string, status int) func(*State, *clock) {
		return func(s *State, c *clock) {
			c.t = c.t.Add(time.Second)
			s.Observe(Usage{RequestID: "failed", Provider: "codex", Model: model, SessionID: session, AuthID: "codex-a",
				ClientKey: "key-a", Scope: "scope-a", Failed: true, StatusCode: status, RequestedAt: c.t})
		}
	}
	for name, c := range map[string]struct {
		then func(*State, *clock)
		want bool
	}{
		"nothing happened":                       {func(*State, *clock) {}, false},
		"the owner switched":                     {func(s *State, _ *clock) { ownerSwitches(s, "codex-b") }, true},
		"its account was disabled":               {func(s *State, _ *clock) { s.creds["codex-a"].Disabled = true }, true},
		"its account failed the thread":          {failed("codex:t1", sol, 429), true},
		"its account failed another thread":      {failed("codex:t2", sol, 429), true},
		"its account failed another model":       {failed("codex:t2", "gpt-6-luna", 429), false},
		"the person cancelled a turn":            {failed("codex:t1", sol, 499), false},
		"its account failed and no other can":    {func(s *State, c *clock) { s.creds["codex-b"].Disabled = true; failed("codex:t1", sol, 429)(s, c) }, false},
		"the owner's choice was disabled":        {func(s *State, _ *clock) { ownerSwitches(s, "codex-b"); s.creds["codex-b"].Disabled = true }, false},
		"the thread rested past a prompt cache":  {func(_ *State, c *clock) { c.t = c.t.Add(3 * time.Hour) }, false},
		"another account answered since, then a": {func(s *State, _ *clock) { turnOn(s, "b", "codex-b", PurposeSide); ownerSwitches(s, "codex-b") }, false},
		"a day of use, then the owner switched": {func(s *State, c *clock) {
			for i := range 30 {
				c.t = c.t.Add(time.Hour)
				turnOn(s, "hour "+string(rune('a'+i)), "codex-a", PurposeMain)
				s.Sweep()
			}
			ownerSwitches(s, "codex-b")
		}, true},
	} {
		t.Run(name, func(t *testing.T) {
			s, clock := tiedState(t)
			c.then(s, clock)
			d := codexFrame(s, "next", sol, PurposeMain)
			if d.Reconnect != c.want || d.Terminate != c.want {
				t.Fatalf("the next turn: %+v, sent back %t wanted", d, c.want)
			}
		})
	}
}

// Nothing tells that a connection closed: one no frame has come over for as long as a session is kept
// is dropped.
func TestAnUnusedConnectionIsForgotten(t *testing.T) {
	s, c := tiedState(t)
	c.t = c.t.Add(sessionTTL + time.Minute)
	s.Sweep()
	if len(s.connections) != 0 {
		t.Fatalf("%d connections kept", len(s.connections))
	}
}

// A connection that compacted on an account that is not in use any more is asked for anew, and a
// socket the proxy keeps on such an account is freed, once with a choice and never without one.
func TestATurnLeavesAConnectionWhoseAccountIsNotInUse(t *testing.T) {
	for _, tc := range []struct{ limited, want bool }{{false, false}, {true, true}} {
		s, _ := tiedState(t)
		for _, id := range []string{"codex-a", "codex-b"} {
			if ref, _ := s.SetLoginIdentity(CredInfo{ID: id, Provider: "codex"}, "codex:Workspace-"+id, "member", true); ref == "" {
				t.Fatalf("%s has no reference", id)
			}
		}
		if tc.limited {
			s.SetConfig(Config{AccountsInUse: map[string]policy.AccountsInUse{"codex": usedAccounts(map[string]policy.AccountUse{
				s.identities["codex-a"].Reference: {}, s.identities["codex-b"].Reference: {InUse: true}})}})
		}
		in := RouteInput{Session: "codex:t1", RequestedModel: sol, Socket: true, Identity: RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: PurposeMain}}
		if d := s.Route(in); d.Handled != tc.want || tc.want && (d.Provider != "codex" || d.Model != sol) {
			t.Errorf("limited %v: %+v", tc.limited, d)
		}
		if d := codexFrame(s, "next", sol, PurposeMain); d.Reconnect != tc.want || d.Terminate != tc.want {
			t.Errorf("limited %v: the next turn %+v", tc.limited, d)
		}
	}
}

// A connection that compacted on an account that is read as used up is asked for anew while others take
// over, also when no pick has listed the one that does.
func TestATurnLeavesAConnectionWhoseAccountIsUsedUpWhileOthersTakeOver(t *testing.T) {
	for _, limited := range []bool{false, true} {
		s, c := tiedState(t)
		for _, id := range []string{"codex-a", "codex-b"} {
			s.SetLoginIdentity(CredInfo{ID: id, Provider: "codex"}, "codex:Workspace-"+id, "member", true)
			codexWeek(s, c, id, map[string]int{"codex-a": 100, "codex-b": 50}[id])
		}
		if limited {
			s.SetConfig(Config{AccountsInUse: map[string]policy.AccountsInUse{"codex": {WhenUsedUp: "others", Accounts: map[string]policy.AccountUse{
				s.identities["codex-a"].Reference: {InUse: true}, s.identities["codex-b"].Reference: {}}}}})
		}
		delete(s.listed, "codex-b")
		in := RouteInput{Session: "codex:t1", RequestedModel: sol, Socket: true, Identity: RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: PurposeMain}}
		if d := s.Route(in); d.Handled != limited || limited && (d.Provider != "codex" || d.Model != sol) {
			t.Errorf("limited %v: %+v", limited, d)
		}
		if d := codexFrame(s, "next", sol, PurposeMain); d.Reconnect != limited || d.Terminate != limited {
			t.Errorf("limited %v: the next turn %+v", limited, d)
		}
	}
}

// A Claude message thread lives on one account. Once that is not in use the turn is sent back once, to
// be sent whole, also after a restart that forgot whose thread it is.
func TestAThreadLeavesAnAccountThatIsNotInUse(t *testing.T) {
	turn := func(f *chosen, thread string) InterceptDecision {
		return f.Intercept(InterceptInput{Session: "s1", TraceID: "t-" + thread, Format: "claude", Model: opus, RequestedModel: opus, Thread: thread, Tools: 20})
	}
	f := newChosen(t)
	served(f.State, f.c, "claude:s1", "b", true)
	if d := turn(f, "continue"); d.Terminate {
		t.Fatalf("without a choice: %+v", d)
	}
	f.only("stop", "a")
	if d := turn(f, "continue"); !d.Terminate || d.ErrorCode != "thread_unsupported_request" {
		t.Fatalf("%+v", d)
	}
	if d := turn(f, ""); d.Terminate {
		t.Fatalf("the whole turn: %+v", d)
	}
	if d := f.decide("claude:s1", opus, fourOffered...); d.AuthID != "a" {
		t.Fatalf("%+v", d)
	}
	served(f.State, f.c, "claude:s1", "a", true)
	if d := turn(f, "continue"); d.Terminate {
		t.Fatalf("the thread on a: %+v", d)
	}
	f = newChosen(t)
	if d := turn(f, "continue"); d.Terminate {
		t.Fatalf("a thread nobody knows, without a choice: %+v", d)
	}
	f.only("stop", "a")
	if d := turn(f, "continue"); !d.Terminate || d.ErrorCode != "thread_unsupported_request" {
		t.Fatalf("a thread nobody knows: %+v", d)
	}
}
