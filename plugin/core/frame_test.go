package core

import "testing"

// codexFrame is one frame of Codex thread t1 on a WebSocket: every frame carries trace "socket".
func codexFrame(s *State, request, model string, purpose string) InterceptDecision {
	id := RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: purpose}
	if purpose != PurposeMain {
		id.Reason = purpose
	}
	return s.Intercept(InterceptInput{Session: "codex:t1", TraceID: "socket", RequestID: request, Socket: true, Format: "openai-response",
		RequestedModel: model, Model: model, Identity: id})
}

func frameAnswered(s *State, record, selection, account, model string) {
	s.Observe(Usage{RequestID: record, SelectionID: selection, TraceID: "socket", Provider: "codex", Model: model, SessionID: "codex:t1",
		AuthID: account, ClientKey: "key-a", Scope: "scope-a", Input: 1000, RequestedAt: s.now()})
}

func codexState(t *testing.T) (*State, *session) {
	t.Helper()
	s, c := newTestState()
	s.UpdateInventory(append([]CredInfo{{ID: "codex-b", Provider: "codex"}}, inventory...))
	return s, s.sessionLocked("codex:t1", c.now())
}

// The frames of a WebSocket share one trace, so a frame's reply is known by the pick it ran on: the
// host names that pick beside the frame's own request id and again in the usage record.
func TestAFramesReplyIsJoinedByItsPickAlone(t *testing.T) {
	s, sess := codexState(t)
	codexFrame(s, "compact", sol, PurposeCompact)
	s.NoteSelection("compact", "pick-1")
	codexFrame(s, "turn", sol, PurposeMain)
	s.NoteSelection("turn", "pick-2")

	frameAnswered(s, "r1", "pick-1", "codex-a", sol) // late: the next turn has begun
	if sess.Principal != "" {
		t.Fatal("a compact request's reply was taken for the turn after it")
	}
	frameAnswered(s, "r2", "", "codex-a", sol)
	frameAnswered(s, "r3", "pick-9", "codex-a", sol)
	if sess.Principal != "" {
		t.Fatal("a reply that names no pick, or one no frame ran on, verified a turn")
	}
	frameAnswered(s, "r4", "pick-2", "codex-a", sol)
	if sess.Principal != "scope-a" {
		t.Fatal("the turn's own reply did not verify it")
	}
}

// With response steering the host runs later turns of a socket under the first one's request id and
// pick, so neither tells them apart: such an id proves nothing, whichever reply arrives first.
func TestARequestIDTwoFramesCarryProvesNeither(t *testing.T) {
	s, sess := codexState(t)
	codexFrame(s, "stream", sol, PurposeMain)
	s.NoteSelection("stream", "pick-1")
	codexFrame(s, "stream", sol, PurposeMain)
	frameAnswered(s, "r1", "pick-1", "codex-a", sol)
	frameAnswered(s, "r2", "pick-1", "codex-a", sol)
	if sess.Principal != "" {
		t.Fatal("a shared request id verified a turn")
	}
	codexFrame(s, "", sol, PurposeMain)
	if _, kept := s.traces["socket"]; kept {
		t.Fatal("a frame without a request id was kept under its connection's trace")
	}
}

// A request Codex sends beside the conversation under the thread's own id, as its memory extraction
// is, changes neither the model the thread is shown on nor the account it stays on.
func TestACodexSideRequestLeavesTheThreadWhereItIs(t *testing.T) {
	s, sess := codexState(t)
	codexFrame(s, "turn", sol, PurposeMain)
	s.NoteSelection("turn", "pick-1")
	frameAnswered(s, "r1", "pick-1", "codex-a", sol)
	last := sess.Last
	codexFrame(s, "memory", "gpt-6-luna", PurposeSide)
	s.NoteSelection("memory", "pick-2")
	frameAnswered(s, "r2", "pick-2", "codex-b", "gpt-6-luna")
	if sess.Model != sol || sess.ServedAuth != "codex-a" || sess.Last != last {
		t.Fatalf("the thread is shown on %s of %s", sess.Model, sess.ServedAuth)
	}
	if b := s.bindings["codex|codex:t1"]; b == nil || b.AuthID != "codex-a" {
		t.Fatalf("the thread's account = %+v", b)
	}
}

// The host keeps an open socket on the account of its last reply unless the router names a provider:
// it does so for a main turn or a compact whose thread's owner chose another account, and only until
// that account has answered one.
func TestOnlyASwitchNotYetServedNamesTheProvider(t *testing.T) {
	s, sess := codexState(t)
	codexFrame(s, "turn", sol, PurposeMain)
	s.NoteSelection("turn", "pick-1")
	frameAnswered(s, "r1", "pick-1", "codex-a", sol)
	from := func(scope, purpose string, socket bool) bool {
		id := RouteIdentity{Scope: scope, Protocol: "codex", Root: "codex:t1", Purpose: purpose}
		if purpose != PurposeMain {
			id.Reason = purpose
		}
		d := s.Route(RouteInput{RequestedModel: sol, Available: []string{"codex"}, Identity: id, Socket: socket})
		if d.Handled && (d.Provider != "codex" || d.Model != sol) {
			t.Fatalf("the turn was sent elsewhere: %+v", d)
		}
		return d.Handled
	}
	named := func(purpose string, socket bool) bool { return from("scope-a", purpose, socket) }
	if named(PurposeMain, true) || named(PurposeCompact, true) {
		t.Fatal("a request on the account that serves its thread was routed")
	}
	b := s.bindings["codex|codex:t1"]
	b.AuthID, b.Reason = "codex-b", switchedReason
	for _, purpose := range []string{PurposeMain, PurposeCompact} {
		if !named(purpose, true) || named(purpose, false) || from("scope-b", purpose, true) {
			t.Fatalf("%s: only the owner's request on a socket is routed", purpose)
		}
	}
	if named(PurposeSide, true) {
		t.Fatal("a request beside the conversation was routed")
	}
	sess.Principal = ""
	if named(PurposeCompact, true) {
		t.Fatal("a compact of a thread with no verified owner was routed")
	}
	sess.Principal = "scope-a"
	codexFrame(s, "after", sol, PurposeMain)
	s.NoteSelection("after", "pick-2")
	frameAnswered(s, "r2", "pick-2", "codex-b", sol)
	if named(PurposeMain, true) || named(PurposeCompact, true) {
		t.Fatal("the switch was served, and the next request was routed again")
	}
}
