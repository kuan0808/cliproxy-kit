package core

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// mainTurn is a Claude Code main turn of session s1 from the caller with this scope ("" for none).
func mainTurn(scope string) RouteIdentity {
	id := RouteIdentity{Scope: scope, Protocol: "claude", Root: "claude:s1", Purpose: PurposeMain}
	if scope == "" {
		id.Reason = ReasonNoScope
	}
	return id
}

// served reports a turn intercepted under trace and answered by claude-a with the key whose
// accepted principal has scope.
func servedAs(s *State, trace, key, scope, model string, failed bool) {
	s.Observe(Usage{RequestID: fmt.Sprint(trace, key, failed), TraceID: trace, Provider: "claude", Model: model, SessionID: "claude:s1",
		AuthID: "claude-a", ClientKey: key, Scope: scope, Failed: failed, RequestedAt: s.now()})
}

func interceptedAs(s *State, trace string, id RouteIdentity, model string) InterceptDecision {
	return s.Intercept(InterceptInput{Session: "s1", TraceID: trace, Format: "claude", RequestedModel: fable, Model: model,
		Tools: 1, Tier: "auto", Identity: id})
}

// fableOrder is a policy's replacement order of Fable: Opus, by itself.
var fableOrder = map[string][]policy.Target{"claude:claude-fable*": {{Provider: "claude", Model: opus, Mode: "auto"}}}

func policyFable(t *testing.T) (*State, *clock, RouteInput) {
	t.Helper()
	s, c, in := fableSetup(t, Config{Policy: policy.Status{Present: true, Mode: "policy"}, ReplacementOrder: fableOrder})
	s.UpdateRegistry(registered(fable, opus))
	fableLeft(s, c, "claude-a", 0)
	fableLeft(s, c, "claude-b", 0)
	return s, c, in
}

// Under policy v1 a local automatic replacement is chosen for one caller's main turn, with no
// earlier success, and becomes the session's route only when that turn succeeds for that caller.
func TestAPolicyReplacementWaitsForItsCallersSuccess(t *testing.T) {
	s, _, in := policyFable(t)
	in.Identity = mainTurn("")
	if d := s.Route(in); d.Handled || s.Build().Sessions["s1"].RouteNote != unverifiedCaller {
		t.Fatalf("a header-only first turn was replaced under policy v1: %+v", d)
	}
	in.Identity = mainTurn("scope-a")
	if d := s.Route(in); !d.Handled || d.Model != opus || routeOf(s) != nil {
		t.Fatalf("a verified first turn: %+v, route %+v", d, routeOf(s))
	}
	if d := interceptedAs(s, "t1", mainTurn("scope-a"), opus); d.Terminate {
		t.Fatalf("the replaced turn was stopped: %+v", d)
	}
	servedAs(s, "t1", "key-a", "scope-a", opus, true)
	if routeOf(s) != nil {
		t.Fatal("a failed attempt committed the replacement")
	}
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	if r := routeOf(s); r == nil || !r.Auto || r.Model != opus || r.From != modelKey(fable) {
		t.Fatalf("the verified success did not commit the route: %+v", r)
	}
	in.Identity = mainTurn("scope-a")
	if d := s.Route(in); !d.Handled || d.Model != opus {
		t.Fatalf("the committed route was suspended: %+v", d)
	}
	if d := interceptedAs(s, "t2", mainTurn("scope-a"), opus); d.Terminate {
		t.Fatalf("the committed route was stopped: %+v", d)
	}
	in.Identity = mainTurn("scope-b")
	if d := s.Route(in); d.Handled || d.Reason != ReasonMismatch {
		t.Fatalf("another caller sending the same session id got its route: %+v", d)
	}
}

// A route a verified turn committed under policy v1 is not saved: after a restart the owner's next
// main turn makes a fresh provisional choice, rather than finding a route it cannot verify stopped.
func TestACommittedPolicyRouteIsDecidedAfreshAfterARestart(t *testing.T) {
	s, c, in := policyFable(t)
	in.Identity = mainTurn("scope-a")
	s.Route(in)
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	if routeOf(s) == nil {
		t.Fatal("the verified success did not commit the route")
	}
	r := New("boot-2", c.now)
	r.UpdateInventory(inventory)
	r.UpdateRegistry(registered(fable, opus))
	r.SetConfig(s.cfg)
	saved, _ := json.Marshal(s.Export())
	var p Persisted
	if err := json.Unmarshal(saved, &p); err != nil {
		t.Fatal(err)
	}
	r.Import(p)
	if got := routeOf(r); got != nil {
		t.Fatalf("a committed policy route came back from disk: %+v", got)
	}
	if d := r.Route(in); !d.Handled || d.Model != opus || routeOf(r) != nil {
		t.Fatalf("the owner's next main turn after a restart: %+v, route %+v", d, routeOf(r))
	}
	if d := interceptedAs(r, "t2", mainTurn("scope-a"), opus); d.Terminate {
		t.Fatalf("the owner's turn was stopped after a restart: %+v", d)
	}
	if note := r.Build().Sessions["s1"].RouteNote; note == suspendedFallback {
		t.Fatal("the band shows the restored session suspended")
	}
}

// Two callers sending one thread string before either succeeded keep their choices apart: the one
// that succeeds first owns the session, and the other's success commits nothing.
func TestTwoCallersOnOneThreadKeepTheirChoicesApart(t *testing.T) {
	s, _, in := policyFable(t)
	for _, scope := range []string{"scope-a", "scope-b"} {
		in.Identity = mainTurn(scope)
		if d := s.Route(in); !d.Handled {
			t.Fatalf("%s: %+v", scope, d)
		}
	}
	interceptedAs(s, "ta", mainTurn("scope-a"), opus)
	interceptedAs(s, "tb", mainTurn("scope-b"), opus)
	servedAs(s, "tb", "key-b", "scope-b", opus, false)
	if r := routeOf(s); r == nil || r.scope != "scope-b" || s.sessions["claude:s1"].Principal != "scope-b" {
		t.Fatal("the first success did not make its caller the principal")
	}
	servedAs(s, "ta", "key-a", "scope-a", opus, false)
	if s.sessions["claude:s1"].Principal != "scope-b" || routeOf(s).scope != "scope-b" {
		t.Fatal("a second caller's success took the session over")
	}
	in.Identity = mainTurn("scope-a")
	if d := s.Route(in); d.Handled {
		t.Fatalf("the second caller was routed by the first's route: %+v", d)
	}
}

// Only a correlated main success verifies the principal: never a side request, a child, a key the
// host did not vouch for, another key than the owner's, a request that differs from what Intercept
// saw, or a turn sent before the session went elsewhere.
func TestOnlyACorrelatedMainSuccessVerifiesThePrincipal(t *testing.T) {
	for _, tc := range []struct {
		name              string
		id                RouteIdentity
		key, scope, owner string
		session           string
		bumpGeneration    bool
	}{
		{name: "side request", id: RouteIdentity{Scope: "scope-a", Protocol: "claude", Root: "claude:s1", Purpose: PurposeSide, Reason: PurposeSide}},
		{name: "child", id: RouteIdentity{Scope: "scope-a", Protocol: "claude", Root: "claude:s1", Purpose: PurposeChild, Reason: PurposeChild}},
		{name: "unvouched key", id: mainTurn("scope-a"), scope: "-"},
		{name: "other scope", id: mainTurn("scope-a"), scope: "scope-b"},
		{name: "not the owner's key", id: mainTurn("scope-a"), owner: "key-b"},
		{name: "child record", id: mainTurn("scope-a"), session: "claude:s1:agent:x"},
		{name: "stale generation", id: mainTurn("scope-a"), bumpGeneration: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _ := newTestState()
			s.UpdateInventory(inventory)
			key, scope := "key-a", "scope-a"
			switch tc.scope {
			case "-":
				scope = ""
			case "":
			default:
				scope = tc.scope
			}
			if tc.owner != "" {
				s.Observe(Usage{RequestID: "first", Provider: "claude", Model: opus, SessionID: "claude:s1", AuthID: "claude-a", ClientKey: tc.owner})
			}
			interceptedAs(s, "t1", tc.id, opus)
			if tc.bumpGeneration {
				s.sessionLocked("claude:s1", s.now()).Generation++
			}
			session := "claude:s1"
			if tc.session != "" {
				session = tc.session
			}
			s.Observe(Usage{RequestID: "r1", TraceID: "t1", Provider: "claude", Model: opus, SessionID: session, AuthID: "claude-a",
				ClientKey: key, Scope: scope, RequestedAt: s.now()})
			if p := s.sessions["claude:s1"].Principal; p != "" {
				t.Fatalf("principal verified by %s", tc.name)
			}
		})
	}
	s, _ := newTestState()
	s.UpdateInventory(inventory)
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	if s.sessions["claude:s1"].Principal != "scope-a" {
		t.Fatal("a correlated main success did not verify the principal")
	}
}

// Requests other than a verified main turn never start a replacement under policy v1, and a turn
// sent before the session's next turn went elsewhere commits nothing.
func TestOnlyAVerifiedMainTurnIsReplacedUnderPolicy(t *testing.T) {
	for _, purpose := range []string{PurposeChild, PurposeFork, PurposeReview, PurposeSide, PurposeCompact, PurposeUnknown} {
		s, _, in := policyFable(t)
		in.Identity = RouteIdentity{Scope: "scope-a", Protocol: "claude", Root: "claude:s1", Purpose: purpose, Reason: purpose}
		if d := s.Route(in); d.Handled || len(s.provisional) != 0 {
			t.Fatalf("%s was replaced: %+v", purpose, d)
		}
	}
	s, _, in := policyFable(t)
	in.Identity = mainTurn("scope-a")
	s.Route(in)
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	s.sessionLocked("claude:s1", s.now()).Generation++
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	if routeOf(s) != nil {
		t.Fatal("a stale turn committed its replacement")
	}
	if d := interceptedAs(s, "t2", mainTurn("scope-a"), fable); d.Terminate {
		t.Fatalf("a turn the router left alone was stopped: %+v", d)
	}
	in.Identity = mainTurn("scope-a")
	s.Route(in)
	if d := s.Intercept(InterceptInput{Session: "s1", TraceID: "t3", Format: "claude", RequestedModel: fable, Model: opus,
		Thread: "continue", Identity: mainTurn("scope-a")}); !d.Terminate || d.ErrorCode != threadUnsupported {
		t.Fatalf("a thread continuation sent to the replacement was not replayed: %+v", d)
	}
}

// S4: legacy settings keep the header-only first turn's replacement, durable at once; policy v1
// needs an accepted caller; restoring legacy brings the old behaviour back. A legacy route keeps
// its own caller apart from another sending the same header.
func TestLegacyKeepsTheHeaderOnlyFirstTurnAcrossActivation(t *testing.T) {
	legacy := Config{FallbackMap: map[string]string{"claude-fable": opus}}
	active := Config{Policy: policy.Status{Present: true, Mode: "policy"}, ReplacementOrder: fableOrder}
	for _, step := range []struct {
		name  string
		cfg   Config
		route bool
	}{{"upgraded legacy", legacy, true}, {"active policy v1", active, false}, {"restored legacy", legacy, true}} {
		s, c, in := fableSetup(t, step.cfg)
		s.UpdateRegistry(registered(fable, opus))
		fableLeft(s, c, "claude-a", 0)
		fableLeft(s, c, "claude-b", 0)
		in.Identity = mainTurn("")
		if d := s.Route(in); d.Handled != step.route || (routeOf(s) != nil) != step.route {
			t.Fatalf("%s: header-only first turn %+v", step.name, d)
		}
	}
	s, c, in := fableSetup(t, legacy)
	fableLeft(s, c, "claude-a", 0)
	fableLeft(s, c, "claude-b", 0)
	in.Identity = mainTurn("scope-a")
	if d := s.Route(in); !d.Handled {
		t.Fatalf("legacy first turn with a caller: %+v", d)
	}
	in.Identity = mainTurn("scope-b")
	if d := s.Route(in); d.Handled || d.Reason != ReasonMismatch {
		t.Fatalf("another caller got the legacy route: %+v", d)
	}
	if d := interceptedAs(s, "t1", mainTurn("scope-b"), fable); d.Terminate {
		t.Fatalf("another caller was stopped by the route: %+v", d)
	}
	in.Identity = mainTurn("")
	if d := s.Route(in); !d.Handled {
		t.Fatalf("a header-only request lost the legacy route: %+v", d)
	}
}

// Codex Responses names no Claude Code session: its identity alone carries the root through
// routing, interception and attribution.
func TestACodexTurnIsAttributedByItsIdentityAlone(t *testing.T) {
	s, _ := newTestState()
	s.UpdateInventory(inventory)
	s.SetConfig(Config{Policy: policy.Status{Present: true, Mode: "policy"}})
	id := RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: PurposeMain}
	if d := s.Route(RouteInput{RequestedModel: "gpt-6.3-astra", Available: []string{"codex"}, Identity: id}); d.Handled {
		t.Fatalf("a Codex turn with nothing used up was routed: %+v", d)
	}
	s.Intercept(InterceptInput{TraceID: "t1", Format: "openai-response", RequestedModel: "gpt-6.3-astra", Model: "gpt-6.3-astra", Tools: 1, Identity: id})
	s.Observe(Usage{RequestID: "r1", TraceID: "t1", Provider: "codex", Model: "gpt-6.3-astra", SessionID: "codex:t1",
		AuthID: "codex-a", ClientKey: "key-a", Scope: "scope-a", RequestedAt: s.now()})
	if s.sessions["codex:t1"].Principal != "scope-a" || !s.mismatchLocked("codex:t1", "scope-b") || s.mismatchLocked("codex:t1", "scope-a") {
		t.Fatal("a Codex main success did not verify its principal")
	}
}

// A committed local replacement on a Codex session serves its main turns alone. A compact, a review,
// a child thread or a request without tools, which the router never considers, keeps the model it
// asked for instead of being stopped with a Back that Codex has no band to press.
func TestACodexSessionsOtherRequestsKeepTheirModelBesideItsRoute(t *testing.T) {
	const asked, target = "gpt-6.1-sol", "gpt-6-sol"
	s, _ := newTestState()
	s.UpdateInventory(inventory)
	s.SetConfig(Config{Policy: policy.Status{Present: true, Mode: "policy"}})
	s.sessionLocked("codex:t1", s.now()).Principal = "scope-a"
	s.startRouteLocked("codex:t1", Route{Provider: "codex", Model: target, Auto: true, From: modelKey(asked), At: s.now(),
		scope: "scope-a", qualified: true}, "auto", modelKey(asked), s.now())
	for _, tc := range []struct {
		kind, purpose, reason, path string
		tools                       int
	}{
		{"compact", PurposeCompact, PurposeCompact, "/v1/responses/compact", 1},
		{"review", PurposeReview, PurposeReview, "/v1/responses", 1},
		{"child thread", PurposeChild, PurposeChild, "/v1/responses", 1},
		{"no tools", PurposeUnknown, ReasonNoTools, "/v1/responses", 0},
	} {
		id := RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: tc.purpose, Reason: tc.reason}
		if d := s.Route(RouteInput{RequestedModel: asked, Available: []string{"codex"}, Identity: id}); d.Handled {
			t.Fatalf("%s was routed: %+v", tc.kind, d)
		}
		if d := s.Intercept(InterceptInput{Session: "codex:t1", TraceID: tc.kind, Format: "openai-response", RequestedModel: asked,
			Model: asked, Tools: tc.tools, Path: tc.path, Identity: id}); d.Terminate {
			t.Fatalf("%s was stopped by the session's route: %+v", tc.kind, d)
		}
	}
	main := RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: PurposeMain}
	if d := s.Intercept(InterceptInput{Session: "codex:t1", TraceID: "m1", Format: "openai-response", RequestedModel: asked,
		Model: asked, Tools: 1, Path: "/v1/responses", Identity: main}); !d.Terminate || !strings.Contains(d.Message, target) ||
		strings.Contains(d.Message, "band") || !strings.Contains(d.Message, "new session") {
		t.Fatalf("a main turn the route could not send: %+v", d)
	}
	if d := s.Intercept(InterceptInput{Session: "codex:t2", TraceID: "n1", Format: "openai-response", RequestedModel: asked,
		Model: asked, Tools: 1, Path: "/v1/responses", Identity: RouteIdentity{Scope: "scope-a", Protocol: "codex",
			Root: "codex:t2", Purpose: PurposeMain}}); d.Terminate {
		t.Fatalf("a new session was stopped: %+v", d)
	}
	if d := s.Intercept(InterceptInput{Session: "codex:t1", TraceID: "m2", Format: "openai-response", RequestedModel: asked,
		Model: target, Tools: 1, Path: "/v1/responses", Identity: main}); d.Terminate {
		t.Fatalf("a main turn sent to the route was stopped: %+v", d)
	}
}
