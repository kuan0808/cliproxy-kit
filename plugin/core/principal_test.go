package core

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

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
	s, c, in := fableSetup(t, Config{ReplacementOrder: fableOrder})
	s.UpdateRegistry(registered(fable, opus))
	fableLeft(s, c, "claude-a", 0)
	fableLeft(s, c, "claude-b", 0)
	return s, c, in
}

// A local automatic replacement is chosen for one caller's main turn, with no
// earlier success, and becomes the session's route only when that turn succeeds for that caller.
func TestAPolicyReplacementWaitsForItsCallersSuccess(t *testing.T) {
	s, _, in := policyFable(t)
	in.Identity = mainTurn("")
	if d := s.Route(in); d.Handled || s.Build().Sessions["s1"].RouteNote != unverifiedCaller {
		t.Fatalf("a header-only first turn was replaced: %+v", d)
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
	in.Identity = mainTurn("")
	if d := s.Route(in); d.Handled || d.Reason != ReasonMismatch {
		t.Fatalf("a request without a caller inherited an automatic route: %+v", d)
	}
	in.Identity = mainTurn("scope-b")
	if d := s.Route(in); d.Handled || d.Reason != ReasonMismatch {
		t.Fatalf("another caller sending the same session id got its route: %+v", d)
	}
}

// A route a verified turn committed is not saved: after a restart the owner's next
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
	if note := r.Build().Sessions["s1"].RouteNote; note != "" {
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

// Requests other than a verified main turn never start a replacement, and a turn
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

// Codex Responses names no Claude Code session: its identity alone carries the root through
// routing, interception and attribution.
func TestACodexTurnIsAttributedByItsIdentityAlone(t *testing.T) {
	s, _ := newTestState()
	s.UpdateInventory(inventory)
	s.SetConfig(Config{})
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

// A committed local replacement on a Codex session serves its main turns and its compacts. A review,
// a child thread or a request without tools, which the router never considers, keeps the model it
// asked for instead of being stopped with a Back that Codex has no band to press.
func TestACodexSessionsOtherRequestsKeepTheirModelBesideItsRoute(t *testing.T) {
	const asked, target = "gpt-6.1-sol", "gpt-6-sol"
	s, _ := newTestState()
	s.UpdateInventory(inventory)
	s.SetConfig(Config{ReplacementOrder: map[string][]policy.Target{"codex:" + asked: {auto(target)}}})
	s.sessionLocked("codex:t1", s.now()).Principal = "scope-a"
	s.startRouteLocked("codex:t1", Route{Provider: "codex", Model: target, Auto: true, From: modelKey(asked), At: s.now(),
		order: policy.AutomaticOrder(s.cfg.ReplacementOrder, "codex", asked, "codex", target),
		scope: "scope-a"}, "auto", modelKey(asked), s.now())
	for _, tc := range []struct {
		kind, purpose, reason, path string
		tools                       int
	}{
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

// A Codex compact runs on its thread's replacement only for the thread's verified owner and only while
// a main turn would keep that route and the compact fits it. Whatever keeps it off, it goes on to the model it asked for, and
// it never touches the route, the session or a provisional choice.
func TestACompactReadsItsThreadsRouteAndChangesNothing(t *testing.T) {
	const asked, target, root = "gpt-6.1-sol", "gpt-6-sol", "codex:t1"
	used := func(s *State, c *clock, account string, percent int) {
		s.ReadUsage(account, "codex", []byte(fmt.Sprintf(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":%d,"reset_after_seconds":86400},"secondary_window":null}}`, percent)), c.t)
	}
	for _, tc := range []struct {
		name    string
		change  func(s *State, c *clock, in *RouteInput)
		follows bool
	}{
		{"its owner", func(*State, *clock, *RouteInput) {}, true},
		{"another caller", func(_ *State, _ *clock, in *RouteInput) { in.Identity.Scope = "scope-b" }, false},
		{"no caller scope", func(_ *State, _ *clock, in *RouteInput) { in.Identity.Scope = "" }, false},
		{"no verified owner", func(s *State, _ *clock, _ *RouteInput) { s.sessions[root].Principal = "" }, false},
		{"another model", func(_ *State, _ *clock, in *RouteInput) { in.RequestedModel = "gpt-5.5" }, false},
		{"a policy without the replacement", func(s *State, _ *clock, _ *RouteInput) { s.SetConfig(Config{}) }, false},
		{"no account", func(_ *State, _ *clock, in *RouteInput) { in.Available = []string{"claude"} }, false},
		{"too long", func(_ *State, _ *clock, in *RouteInput) { in.BodyBytes = 3 * 300000 }, false},
		{"a long body and a known size that fits", func(s *State, _ *clock, in *RouteInput) {
			in.BodyBytes, s.sessions[root].Last = 3*300000, Tokens{Input: 200000, CacheRead: 44000, Output: 800}
		}, true},
		{"all Codex fills of the window", func(s *State, _ *clock, _ *RouteInput) { s.sessions[root].Last = Tokens{Input: 258400} }, true},
		{"longer than Codex fills", func(s *State, _ *clock, _ *RouteInput) { s.sessions[root].Last = Tokens{Input: 258401} }, false},
		{"a replacement used up", func(s *State, c *clock, _ *RouteInput) { used(s, c, "codex-b", 100) }, false},
		{"a choice not committed", func(s *State, c *clock, in *RouteInput) {
			delete(s.routes, root)
			turn := *in
			turn.Identity.Purpose, turn.Identity.Reason = PurposeMain, ""
			if d := s.Route(turn); d.Model != target || len(s.provisional) != 1 {
				t.Fatalf("no provisional choice: %+v", d)
			}
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			s.UpdateInventory(append([]CredInfo{{ID: "codex-b", Provider: "codex"}}, inventory...))
			s.UpdateRegistry([]Registered{{ID: "codex-a", Provider: "codex", Models: []string{asked}}, {ID: "codex-b", Provider: "codex", Models: []string{target}}})
			used(s, c, "codex-a", 100)
			used(s, c, "codex-b", 20)
			s.SetConfig(Config{ReplacementOrder: map[string][]policy.Target{"codex:" + asked: {auto(target)}}})
			sess := s.sessionLocked(root, c.t)
			sess.Principal, sess.RequestedModel, sess.RouteNote = "scope-a", asked, "kept"
			s.startRouteLocked(root, Route{Provider: "codex", Model: target, Auto: true, From: modelKey(asked), At: c.t,
				order: policy.AutomaticOrder(s.cfg.ReplacementOrder, "codex", asked, "codex", target), scope: "scope-a"}, "auto", modelKey(asked), c.t)
			in := RouteInput{RequestedModel: asked, Available: []string{"codex"},
				Identity: RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: root, Purpose: PurposeCompact, Reason: PurposeCompact}}
			tc.change(s, c, &in)
			c.add(time.Minute)
			route, provisional := s.routes[root], len(s.provisional)
			kept := *sess
			d := s.Route(in)
			if d.Handled != tc.follows || d.Recheck || d.Refresh || tc.follows && d.Model != target {
				t.Fatalf("routed as %+v, want followed %t", d, tc.follows)
			}
			model := in.RequestedModel
			if d.Handled {
				model = d.Model
			}
			crossing := InterceptInput{Session: root, TraceID: "c1", Format: "openai-response", RequestedModel: in.RequestedModel, Model: model,
				BodyBytes: in.BodyBytes, Path: "/v1/responses", Identity: in.Identity}
			if out := s.Intercept(crossing); out.Terminate {
				t.Fatalf("stopped: %+v", out)
			}
			if got := s.traces["c1"].Route == RouteAuto; got != tc.follows {
				t.Fatalf("its usage is told as routed: %t", got)
			}
			if s.routes[root] != route || len(s.provisional) != provisional || sess.RouteNote != kept.RouteNote ||
				sess.RequestedModel != kept.RequestedModel || sess.Generation != kept.Generation || sess.Principal != kept.Principal {
				t.Fatalf("the compact changed its thread: %+v, %+v", s.routes[root], sess)
			}
			if tc.follows {
				s.SetConfig(Config{})
				if out := s.Intercept(crossing); !out.Terminate {
					t.Fatal("a compact ran on a replacement the policy no longer allows")
				}
			}
		})
	}
}

// Why a held route cannot run is told in words the session can act on: Claude Code has the band to
// hand off from and to go back with. A Codex thread has neither, and is told to compact only where the
// replacement can run the compact.
func TestAHeldRoutesNoteFitsItsClient(t *testing.T) {
	s, c := newTestState()
	s.SetConfig(Config{Transfer: TransferOff})
	for root, requested := range map[string]string{"claude:s1": opus, "codex:t1": "gpt-6.1-sol", "codex:fits": "gpt-6.1-sol", "codex:over": "gpt-6.1-sol"} {
		s.sessionLocked(root, c.t).RequestedModel = requested
	}
	s.sessions["codex:fits"].Last = Tokens{Input: 244800}
	s.sessions["codex:over"].Last = Tokens{Input: 258401}
	for _, tc := range []struct {
		root  string
		route Route
		note  string
	}{
		{"claude:s1", Route{Provider: "claude", Model: opus}, "conversation too long for " + opus + "; compact or hand off first"},
		{"codex:t1", Route{Provider: "codex", Model: "gpt-6-sol"}, "conversation too long for gpt-6-sol"},
		{"codex:fits", Route{Provider: "codex", Model: "gpt-6-sol"}, "conversation too long for gpt-6-sol; compact first"},
		{"codex:over", Route{Provider: "codex", Model: "gpt-6-sol"}, "conversation too long for gpt-6-sol"},
		{"claude:s1", Route{Provider: "claude", Model: "unsized"}, "context size of unsized unknown; hand off first"},
		{"codex:fits", Route{Provider: "codex", Model: "unsized"}, "context size of unsized unknown"},
		{"claude:s1", Route{Provider: "codex", Model: "gpt-6-sol"}, "Routes to another provider are off in the policy. Press “Back to requested model” in the band to leave the route."},
		{"codex:t1", Route{Provider: "claude", Model: opus}, "Routes to another provider are off in the policy. Start a new session to leave the route."},
	} {
		if _, note := s.heldRouteLocked(tc.root, tc.route, true, 2000000); note != tc.note {
			t.Errorf("%s on %s reads %q, want %q", tc.root, tc.route.Model, note, tc.note)
		}
	}
	s.routes["codex:t1"] = Route{Provider: "claude", Model: opus}
	if note := s.sessionViewLocked("codex:t1", s.sessions["codex:t1"]).RouteNote; !strings.HasSuffix(note, leaveNewSessionNote) {
		t.Errorf("the suspended thread's owner reads %q", note)
	}
}
