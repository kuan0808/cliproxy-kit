package core

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

const (
	sonnet = "claude-sonnet-5-5"
	sol    = "gpt-6.1-sol"
)

// claudes are the two Claude accounts of the shared inventory.
var claudes = []string{inventory[0].ID, inventory[1].ID}

func auto(model string) policy.Target {
	return policy.Target{Provider: ProviderOfModel(model), Model: model, Mode: "auto"}
}

func ask(model string) policy.Target {
	return policy.Target{Provider: ProviderOfModel(model), Model: model, Mode: "ask"}
}

// policyOrder is Fable used up on both Claude accounts, with the supplied replacement order.
// Both accounts serve Fable, Opus and Sonnet. The Codex account serves Astra and Sol. The
// route input is a verified main turn of session s1.
func policyOrder(t *testing.T, order map[string][]policy.Target) (*State, *clock, RouteInput) {
	t.Helper()
	s, c, in := fableSetup(t, Config{ReplacementOrder: order})
	s.UpdateRegistry(registered(fable, opus, sonnet))
	fableLeft(s, c, claudes[0], 0)
	fableLeft(s, c, claudes[1], 0)
	in.Identity = mainTurn("scope-a")
	return s, c, in
}

// registered is both Claude accounts serving these models, and the Codex account Astra and Sol.
func registered(claude ...string) []Registered {
	return []Registered{{ID: claudes[0], Provider: "claude", Models: claude}, {ID: claudes[1], Provider: "claude", Models: claude},
		{ID: "codex-a", Provider: "codex", Models: []string{astra, sol}}}
}

// walk is what the draft preview says of a main turn for model under the running settings.
func walk(s *State, model string, input int) Replacement {
	_, w, _ := s.PreviewDraft(s.Config(), DraftRequest{Provider: ProviderOfModel(model), Model: model, Main: true, InputTokens: input})
	return w
}

// outcomes is each step's outcome and reason code, in order.
func outcomes(w Replacement) string {
	var out []string
	for _, step := range w.Steps {
		out = append(out, step.Model+" "+step.Outcome+" "+step.ReasonCode)
	}
	return strings.Join(out, ", ")
}

// P2-3: each requested model reads the order of the one source it matches, once: exact before the
// longest prefix before the provider's star, an empty order rules out a broader one, and a step on
// another provider that can be offered or a missing safety check ends the walk, while
// one known not to serve or used up is passed over. The preview and the route agree on every case.
func TestEachRequestedModelWalksItsOwnOrderOnce(t *testing.T) {
	for _, tc := range []struct {
		name   string
		order  map[string][]policy.Target
		adjust func(*State, *clock, *RouteInput)
		source string
		code   string
		steps  string
		model  string // the replacement the route sends the turn to, "" for none
		note   string // the band's route note: "" while Fable may serve or a replacement runs
	}{
		{name: "exact before prefix before provider",
			order:  map[string][]policy.Target{"claude:*": {auto(sonnet)}, "claude:claude-fable*": {auto(sonnet)}, "claude:claude-fable-5-2": {auto(opus)}},
			source: "claude:claude-fable-5-2", code: ReplaceChosen, steps: opus + " chosen replacement_chosen", model: opus},
		{name: "longest prefix before provider",
			order:  map[string][]policy.Target{"claude:*": {auto(sonnet)}, "claude:claude-fable*": {auto(opus)}, "claude:claude*": {auto(sonnet)}},
			source: "claude:claude-fable*", code: ReplaceChosen, steps: opus + " chosen replacement_chosen", model: opus},
		{name: "provider star",
			order:  map[string][]policy.Target{"claude:*": {auto(opus)}, "claude:claude-opus-5-5": {}},
			source: "claude:*", code: ReplaceChosen, steps: opus + " chosen replacement_chosen", model: opus},
		{name: "an empty order rules out the broader one",
			order:  map[string][]policy.Target{"claude:*": {auto(opus)}, "claude:claude-fable-5-2": {}},
			source: "claude:claude-fable-5-2", code: ReplaceRuleEmpty},
		{name: "no source matches",
			order: map[string][]policy.Target{"claude:claude-opus*": {auto(sonnet)}},
			code:  ReplaceNoRule},
		{name: "an actionable question stops the walk",
			adjust: func(s *State, c *clock, _ *RouteInput) { codexWeek(s, c, "codex-a", 50) },
			order:  map[string][]policy.Target{"claude:claude-fable*": {ask(sol), auto(opus)}},
			source: "claude:claude-fable*", code: ReplaceStepStopped,
			steps: sol + " stopped mapped_alert, " + opus + " not_reached not_reached"},
		{name: "a model no account serves is passed over",
			order:  map[string][]policy.Target{"claude:claude-fable*": {auto("claude-haiku-4-5"), auto(opus)}},
			source: "claude:claude-fable*", code: ReplaceChosen,
			steps: "claude-haiku-4-5 skipped target_unserved, " + opus + " chosen replacement_chosen", model: opus},
		{name: "Haiku 5.5 is a step like any other",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-haiku-5-5")}},
			adjust: func(s *State, _ *clock, _ *RouteInput) {
				s.UpdateRegistry(registered(fable, "claude-haiku-5-5"))
			},
			source: "claude:claude-fable*", code: ReplaceChosen,
			steps: "claude-haiku-5-5 chosen replacement_chosen", model: "claude-haiku-5-5"},
		{name: "a used-up destination is passed over, its own order never read",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}, "claude:claude-opus*": {auto(sonnet)}},
			adjust: func(s *State, c *clock, _ *RouteInput) {
				for _, id := range claudes {
					s.MergeWindows(id, "claude", []Window{{Kind: "7d_opus", Remaining: 0, ResetAt: c.t.Add(48 * time.Hour), ObservedAt: c.t}})
				}
			},
			source: "claude:claude-fable*", code: ReplaceOrderSpent, steps: opus + " skipped target_used_up",
			note: "claude-fable-5-2 is used up; no replacement is available"},
		{name: "a shared week spent leaves every step used up",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto(opus), auto(sonnet)}},
			adjust: func(s *State, c *clock, _ *RouteInput) {
				for _, id := range claudes {
					weeklyOnly(s, c, id, 0, 3*24*time.Hour)
					fableLeft(s, c, id, 0)
				}
			},
			source: "claude:claude-fable*", code: ReplaceOrderSpent,
			steps: opus + " skipped target_used_up, " + sonnet + " skipped target_used_up",
			note:  "claude-fable-5-2 is used up; no replacement is available"},
		{name: "a destination of unknown membership stops the walk",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto(opus), auto(sonnet)}},
			adjust: func(s *State, _ *clock, _ *RouteInput) {
				s.UpdateRegistry(append(registered(fable, opus, sonnet), Registered{ID: "claude-c", Provider: "claude", Models: []string{opus}}))
			},
			source: "claude:claude-fable*", code: ReplaceStepStopped,
			steps: opus + " stopped target_unchecked, " + sonnet + " not_reached not_reached",
			note:  "claude-fable-5-2 is used up; its replacement claude-opus-5-5 cannot run: the accounts serving this model are not all known"},
		{name: "a destination of unknown context size stops the walk",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-team-9"), auto(opus)}},
			adjust: func(s *State, _ *clock, _ *RouteInput) {
				s.UpdateRegistry(registered(fable, "claude-team-9", opus))
			},
			source: "claude:claude-fable*", code: ReplaceStepStopped,
			steps: "claude-team-9 stopped context_unknown, " + opus + " not_reached not_reached",
			note:  "claude-fable-5-2 is used up; its replacement claude-team-9 cannot run: its context size is not known"},
		{name: "a conversation too long for the destination stops the walk",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}},
			adjust: func(_ *State, _ *clock, in *RouteInput) {
				in.BodyBytes = 3 * 1000000
			},
			source: "claude:claude-fable*", code: ReplaceStepStopped, steps: opus + " stopped target_unfit",
			note: "claude-fable-5-2 is used up; its replacement claude-opus-5-5 cannot run: the conversation is too long for it"},
		{name: "a model that can still serve keeps its turn",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}},
			adjust: func(s *State, c *clock, _ *RouteInput) {
				c.add(4 * 24 * time.Hour) // past Fable's reset
				for _, id := range claudes {
					weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
					fableLeft(s, c, id, 0.4)
				}
			},
			source: "claude:claude-fable*", code: ReplaceSourceAvailable, steps: opus + " not_reached not_reached"},
		{name: "a stale reading of a serving account keeps its turn",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}},
			adjust: func(s *State, c *clock, _ *RouteInput) {
				c.add(time.Hour)
				weeklyOnly(s, c, claudes[0], 0.5, 3*24*time.Hour)
				fableLeft(s, c, claudes[0], 0)
			},
			source: "claude:claude-fable*", code: ReplaceSourceUnread, steps: opus + " not_reached not_reached"},
		{name: "unknown membership of the model keeps its turn",
			order: map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}},
			adjust: func(s *State, _ *clock, _ *RouteInput) {
				s.UpdateRegistry(nil)
			},
			source: "claude:claude-fable*", code: ReplaceSourceUnchecked, steps: opus + " not_reached target_unchecked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c, in := policyOrder(t, tc.order)
			if tc.adjust != nil {
				tc.adjust(s, c, &in)
			}
			s.UpdateInventory(inventory) // read just now
			w := walk(s, fable, needOf(&session{}, in)-outputReserveTokens)
			if w.Source != tc.source || w.ReasonCode != tc.code || outcomes(w) != tc.steps || (w.Outcome == ReplaceTarget) != (tc.model != "") {
				t.Fatalf("walk: source %q, %s %s, steps %q", w.Source, w.Outcome, w.ReasonCode, outcomes(w))
			}
			d := s.Route(in)
			if d.Handled != (tc.model != "") || d.Model != tc.model {
				t.Fatalf("route %+v, walk %s", d, w.ReasonCode)
			}
			if note := s.Build().Sessions["s1"].RouteNote; note != tc.note {
				t.Fatalf("route note %q, want %q", note, tc.note)
			}
		})
	}
}

// A model's context size is the owner's own, exactly named or normalized, before its family's
// built-in one: Haiku 5.5 has a million tokens, Haiku 4.5 keeps 200,000, an unknown model has none.
func TestContextLimitOfHaiku(t *testing.T) {
	own := map[string]int{"claude-haiku-5-5": 300000}
	for _, tc := range []struct {
		model string
		own   map[string]int
		want  ContextLimit
	}{
		{"claude-haiku-5-5", nil, ContextLimit{1000000, "family", "claude-haiku-5"}},
		{"claude-haiku-5-5[1m]", nil, ContextLimit{1000000, "family", "claude-haiku-5"}},
		{"claude-haiku-4-5", nil, ContextLimit{200000, "family", "claude-haiku-4-5"}},
		{"claude-haiku-5-5", own, ContextLimit{300000, "exact", "claude-haiku-5-5"}},
		{"claude-haiku-5-5[1m]", own, ContextLimit{300000, "normalized", "claude-haiku-5-5"}},
		{"claude-team-9", nil, ContextLimit{Source: "unknown"}},
	} {
		if got := (Config{ContextLengths: tc.own}).ContextLimit(tc.model); got != tc.want {
			t.Errorf("%s with own sizes %v: %+v, want %+v", tc.model, tc.own, got, tc.want)
		}
	}
}

// A request that is not a qualified main turn walks nothing: its steps are listed, none reached.
func TestOnlyAMainTurnWalksTheOrder(t *testing.T) {
	s, _, _ := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}})
	_, w, _ := s.PreviewDraft(s.Config(), DraftRequest{Provider: "claude", Model: fable})
	if w.ReasonCode != ReplaceNotMain || w.Params["why"] != PurposeSide || outcomes(w) != opus+" not_reached not_reached" {
		t.Fatalf("side request: %+v", w)
	}
	_, w, _ = s.PreviewDraft(s.Config(), DraftRequest{Provider: "gemini", Model: "gemini-3-pro", Main: true})
	if w.ReasonCode != ReplaceObserved {
		t.Fatalf("Gemini request: %+v", w)
	}
	_, w, _ = s.PreviewDraft(s.Config(), DraftRequest{Provider: "kimi", Model: "kimi-k3", Main: true})
	if w.ReasonCode != ReplaceUnrouted {
		t.Fatalf("Kimi request: %+v", w)
	}
}

// A Google product is observed (ticket 38): a step there never runs, under any transfer mode, and
// says that changing to it is not verified; a rule for its own models walks nothing, saying the
// same of it. Even an invalid in-memory step cannot cross.
func TestAGoogleStepOrRuleIsNamedUnverified(t *testing.T) {
	gemini := policy.Target{Provider: "gemini", Model: "gemini-pro", Mode: "ask"}
	for _, mode := range []string{TransferSuggest, TransferManual, TransferOff} {
		s, _, _ := policyOrder(t, map[string][]policy.Target{
			"claude:claude-fable*": {gemini, auto(opus)},
			"gemini:*":             {ask(astra)},
		})
		cfg := s.Config()
		cfg.Transfer = mode
		s.SetConfig(cfg)
		w := walk(s, fable, 0)
		if w.ReasonCode != ReplaceChosen || outcomes(w) != "gemini-pro skipped crossing_unverified, "+opus+" chosen replacement_chosen" {
			t.Fatalf("%s: %s %s", mode, w.ReasonCode, outcomes(w))
		}
		_, w, _ = s.PreviewDraft(s.Config(), DraftRequest{Provider: "gemini", Model: "gemini-pro", Main: true})
		crossing := map[string]string{TransferSuggest: StepCrossing, TransferManual: StepTransferManual, TransferOff: StepTransferOff}[mode]
		if w.ReasonCode != ReplaceObserved || w.Source != "gemini:*" || outcomes(w) != astra+" not_reached "+crossing {
			t.Fatalf("%s: Gemini rule %s %s", mode, w.ReasonCode, outcomes(w))
		}
		if w.note() != "" || w.chosen != nil {
			t.Fatalf("%s: a Gemini rule chose %+v", mode, w.chosen)
		}
	}
}

func TestACommittedReplacementIsCarriedAndDecidedAgain(t *testing.T) {
	s, c, in := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus), auto(sonnet)}})
	// ledger is the route lines written since it was last read: event, note, model and the model the
	// route stands in for.
	ledger := func() string {
		var out []string
		for _, e := range s.TakeLog() {
			if e.Ev == EventRoute || e.Ev == EventRouteEnd {
				from := ""
				if e.Cause != nil {
					from = " for " + e.Cause.Model
				}
				out = append(out, e.Ev+" "+e.Note+" "+e.Model+from)
			}
		}
		return strings.Join(out, ", ")
	}
	commit := func(trace, model string) {
		t.Helper()
		if d := s.Route(in); !d.Handled || d.Model != model {
			t.Fatalf("%s: %+v", trace, d)
		}
		if lines := ledger(); !strings.HasPrefix(lines, EventRouteEnd) && lines != "" {
			t.Fatalf("%s: a route line before the turn succeeded: %s", trace, lines)
		}
		interceptedAs(s, trace, mainTurn("scope-a"), model)
		servedAs(s, trace, "key-a", "scope-a", model, false)
		if r := routeOf(s); r == nil || r.Model != model || r.From != fable || !r.Auto {
			t.Fatalf("%s: route %+v", trace, r)
		}
	}
	commit("t1", opus)
	if got := ledger(); got != EventRoute+" auto "+opus+" for "+fable {
		t.Fatalf("Ledger lines %q", got)
	}
	c.add(time.Minute)
	if d := s.Route(in); !d.Handled || d.Model != opus {
		t.Fatalf("the next main turn left the route: %+v", d)
	}
	// Opus runs out: the next main turn walks Fable's order again and takes Sonnet.
	for _, id := range claudes {
		s.MergeWindows(id, "claude", []Window{{Kind: "7d_opus", Remaining: 0, ResetAt: c.t.Add(48 * time.Hour), ObservedAt: c.t}})
	}
	s.UpdateInventory(inventory)
	commit("t2", sonnet)
	if got := ledger(); got != EventRoute+" auto "+sonnet+" for "+fable {
		t.Fatalf("Ledger lines %q", got)
	}
	// Fable serves again and the session rests past its cache: the route ends on the next main turn.
	c.add(2 * time.Hour)
	for _, id := range claudes {
		weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
		fableLeft(s, c, id, 0.6)
		s.MergeWindows(id, "claude", []Window{{Kind: "7d_opus", Remaining: 0.5, ResetAt: c.t.Add(48 * time.Hour), ObservedAt: c.t}})
	}
	s.UpdateInventory(inventory)
	if d := s.Route(in); d.Handled || routeOf(s) != nil {
		t.Fatalf("the route outlived Fable's return: %+v, %+v", d, routeOf(s))
	}
	if got := ledger(); got != EventRouteEnd+" auto "+sonnet {
		t.Fatalf("Ledger lines %q", got)
	}
}

// F3, F12: a Codex Responses main turn, named by its identity alone, takes Sol when Astra is used up
// on every account serving it and the account serving Sol has its own quota left; the route starts
// only on that turn's success.
func TestACodexMainTurnTakesSolWhenAstraIsUsedUp(t *testing.T) {
	s, c, _ := policyOrder(t, map[string][]policy.Target{"codex:gpt-6.3-astra": {auto(sol)}})
	codex := append(slices.Clone(inventory), CredInfo{ID: "codex-b", Provider: "codex"})
	s.UpdateInventory(codex)
	s.UpdateRegistry(append(registered(fable, opus)[:2], Registered{ID: "codex-a", Provider: "codex", Models: []string{astra}},
		Registered{ID: "codex-b", Provider: "codex", Models: []string{sol}}))
	poll := func(id, used string) {
		s.ReadUsage(id, "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":`+used+
			`,"reset_after_seconds":86400},"secondary_window":null}}`), c.t)
	}
	poll("codex-a", "100")
	poll("codex-b", "20")
	id := RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: PurposeMain}
	in := RouteInput{RequestedModel: astra, Available: []string{"claude", "codex"}, Identity: id}
	if w := walk(s, astra, 0); w.ReasonCode != ReplaceChosen || outcomes(w) != sol+" chosen replacement_chosen" {
		t.Fatalf("walk: %s %s", w.ReasonCode, outcomes(w))
	}
	if d := s.Route(in); !d.Handled || d.Provider != "codex" || d.Model != sol || s.routes["codex:t1"].Model != "" {
		t.Fatalf("a Codex main turn: %+v", d)
	}
	s.Intercept(InterceptInput{TraceID: "c1", Format: "openai-response", RequestedModel: astra, Model: sol, Tools: 1, Identity: id})
	s.Observe(Usage{RequestID: "r1", TraceID: "c1", Provider: "codex", Model: sol, SessionID: "codex:t1", AuthID: "codex-b",
		ClientKey: "key-a", Scope: "scope-a", RequestedAt: s.now()})
	if r := s.routes["codex:t1"]; r.Model != sol || r.From != astra || !r.Auto || r.scope == "" {
		t.Fatalf("the Codex success did not start the route: %+v", r)
	}
	// Sol's account used up too: a new Codex session keeps Astra.
	poll("codex-b", "100")
	other := RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t2", Purpose: PurposeMain}
	if d := s.Route(RouteInput{RequestedModel: astra, Available: []string{"codex"}, Identity: other}); d.Handled {
		t.Fatalf("Astra was replaced by a used-up Sol: %+v", d)
	}
}

// Same-model service first (ticket 20b): a turn an automatic payer rule may serve on Claude extra
// usage keeps its own model, but unknown extra usage lets the walk go on.
func TestExtraUsageOnTheSameModelComesBeforeAReplacement(t *testing.T) {
	f := newExtraFix(t)
	f.s.SetConfig(Config{ClaudeExtraUsage: []policy.PayerRule{f.rule("c", xOpus)},
		ReplacementOrder: map[string][]policy.Target{"claude:claude-opus*": {auto(xSonnet)}}})
	f.s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "c", Provider: "claude"}})
	id := RouteIdentity{Scope: xScope, Protocol: "claude", Root: "claude:s1", Purpose: PurposeMain}
	in := RouteInput{Session: "s1", RequestedModel: xOpus, Available: []string{"claude"}, Identity: id, Facts: RequestFacts{Mode: ModeStandard}}
	note := func() string { return f.s.Build().Sessions["s1"].RouteNote }
	// The payer rule serving Opus on extra usage is the configured path: the band gets no warning.
	if d := f.s.Route(in); d.Handled || note() != "" {
		t.Fatalf("extra usage with some left: %+v, %q", d, note())
	}
	// A Fast turn gets nothing from the payer rule: the walk goes on (the shared week leaves Sonnet
	// used up too).
	fast := in
	fast.Facts.Mode = ModeFast
	if d := f.s.Route(fast); d.Handled || !strings.Contains(note(), "no replacement is available") {
		t.Fatalf("a Fast turn: %+v, %q", d, note())
	}
	if d := f.s.Route(in); d.Handled || note() != "" {
		t.Fatalf("a standard turn after the Fast one: %+v, %q", d, note())
	}
	f.set("c", 100, `{"is_enabled":true}`)
	if d := f.s.Route(in); d.Handled || !strings.Contains(note(), "no replacement is available") {
		t.Fatalf("extra usage left unknown: %+v, %q", d, note())
	}
	f.set("c", 100, `{"is_enabled":false}`)
	if d := f.s.Route(in); d.Handled || !strings.Contains(note(), "no replacement is available") {
		t.Fatalf("extra usage off: %+v, %q", d, note())
	}
}

// The band's route note is a live warning: a turn the requested model's accounts may still serve
// gets none, though the walk stops short of a replacement; once every account known to serve the
// model is used up, the note says why nothing took over.
func TestTheRouteNoteWarnsOnlyWhenTheModelIsUsedUp(t *testing.T) {
	order := map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}}
	cfg := Config{ReplacementOrder: order}
	// unlisted adds an enabled Claude account whose registration lists no models.
	unlisted := func(s *State) {
		s.UpdateInventory(append(slices.Clone(inventory), CredInfo{ID: "claude-c", Provider: "claude"}))
		s.UpdateRegistry(append(registered(fable, opus), Registered{ID: "claude-c", Provider: "claude"}))
	}
	for _, tc := range []struct {
		name  string
		state func(t *testing.T) (*State, RouteInput)
		code  string
		note  string
	}{
		{name: "an account lists no models while the others have Fable left", code: ReplaceSourceUnchecked,
			state: func(t *testing.T) (*State, RouteInput) {
				s, c, in := fableSetup(t, cfg)
				unlisted(s)
				fableLeft(s, c, claudes[0], 0.4)
				fableLeft(s, c, claudes[1], 0.4)
				in.Identity = mainTurn("scope-a")
				return s, in
			}},
		{name: "right after boot, before the first quota poll", code: ReplaceSourceUnread,
			state: func(t *testing.T) (*State, RouteInput) {
				s, _ := newTestState()
				s.UpdateInventory(inventory)
				s.SetConfig(cfg)
				s.UpdateRegistry(registered(fable, opus))
				return s, RouteInput{Session: "s1", RequestedModel: fable, BodyBytes: 30000, Available: []string{"claude", "codex"},
					Identity: mainTurn("scope-a")}
			}},
		{name: "every known account is used up and membership is unknown", code: ReplaceSourceUnchecked,
			note: "no automatic replacement for claude-fable-5-2: the accounts serving this model are not all known",
			state: func(t *testing.T) (*State, RouteInput) {
				s, _, in := policyOrder(t, order)
				unlisted(s)
				return s, in
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, in := tc.state(t)
			if w := walk(s, fable, 0); w.ReasonCode != tc.code || w.Outcome != ReplaceRequested {
				t.Fatalf("walk: %s %s", w.Outcome, w.ReasonCode)
			}
			if d := s.Route(in); d.Handled {
				t.Fatalf("route %+v", d)
			}
			if note := s.Build().Sessions["s1"].RouteNote; note != tc.note {
				t.Fatalf("route note %q, want %q", note, tc.note)
			}
		})
	}
}

// codexRoute is Astra used up on codex-a, the only account serving it, with this order active:
// codex-b serves Sol alone and codex-c Nova alone, each with quota left. The first main turn of
// thread codex:t1 takes Sol and succeeds, so the route is committed.
func codexRoute(t *testing.T, order map[string][]policy.Target) (s *State, c *clock, poll func(id, used string), in RouteInput) {
	t.Helper()
	s, c, _ = policyOrder(t, order)
	codex := append(slices.Clone(inventory), CredInfo{ID: "codex-b", Provider: "codex"}, CredInfo{ID: "codex-c", Provider: "codex"})
	s.UpdateInventory(codex)
	s.UpdateRegistry(append(registered(fable, opus)[:2], Registered{ID: "codex-a", Provider: "codex", Models: []string{astra}},
		Registered{ID: "codex-b", Provider: "codex", Models: []string{sol}}, Registered{ID: "codex-c", Provider: "codex", Models: []string{nova}}))
	poll = func(id, used string) {
		s.ReadUsage(id, "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":`+used+
			`,"reset_after_seconds":86400},"secondary_window":null}}`), c.t)
	}
	poll("codex-a", "100")
	poll("codex-b", "20")
	poll("codex-c", "20")
	id := RouteIdentity{Scope: "scope-a", Protocol: "codex", Root: "codex:t1", Purpose: PurposeMain}
	in = RouteInput{RequestedModel: astra, Available: []string{"codex"}, Identity: id}
	if d := s.Route(in); !d.Handled || d.Model != sol {
		t.Fatalf("first turn: %+v", d)
	}
	s.Intercept(InterceptInput{TraceID: "c1", Format: "openai-response", RequestedModel: astra, Model: sol, Tools: 1, Identity: id})
	s.Observe(Usage{RequestID: "r1", TraceID: "c1", Provider: "codex", Model: sol, SessionID: "codex:t1", AuthID: "codex-b",
		ClientKey: "key-a", Scope: "scope-a", RequestedAt: s.now()})
	if r := s.routes["codex:t1"]; r.Model != sol || !r.Auto || r.scope == "" {
		t.Fatalf("the route was not committed: %+v", r)
	}
	s.TakeLog()
	return s, c, poll, in
}

const nova = "gpt-6.2-nova"

// F6: a committed route reads its destination on the accounts serving it, as the walk does. When
// Sol's only account runs out, an account serving Nova alone with quota left does not keep the
// route on Sol: the next main turn takes Nova, the next step of Astra's order.
func TestAUsedUpReplacementMovesOnToTheNextStep(t *testing.T) {
	s, _, poll, in := codexRoute(t, map[string][]policy.Target{"codex:gpt-6.3-astra": {auto(sol), auto(nova)}})
	poll("codex-b", "100")
	if d := s.Route(in); !d.Handled || d.Model != nova {
		t.Fatalf("the turn after Sol ran out: %+v", d)
	}
}

// A committed route whose destination no enabled account serves any longer is decided again as
// the walk decides it: with Sol's only account disabled, the next main turn takes Nova.
func TestAReplacementNoAccountServesMovesOnToTheNextStep(t *testing.T) {
	s, _, _, in := codexRoute(t, map[string][]policy.Target{"codex:gpt-6.3-astra": {auto(sol), auto(nova)}})
	s.UpdateInventory(append(slices.Clone(inventory), CredInfo{ID: "codex-b", Provider: "codex", Disabled: true},
		CredInfo{ID: "codex-c", Provider: "codex"}))
	if d := s.Route(in); !d.Handled || d.Model != nova {
		t.Fatalf("the turn after Sol's account was disabled: %+v", d)
	}
}

// Idle return reads the requested model on the accounts serving it: an account serving Nova alone
// with quota left does not make Astra look free, so a rested route on Sol is kept without ending
// and starting again.
func TestIdleReturnReadsOnlyTheAccountsServingTheModel(t *testing.T) {
	s, c, poll, in := codexRoute(t, map[string][]policy.Target{"codex:gpt-6.3-astra": {auto(sol)}})
	c.add(2 * time.Hour)
	poll("codex-a", "100")
	poll("codex-b", "20")
	poll("codex-c", "20")
	s.UpdateInventory(append(slices.Clone(inventory), CredInfo{ID: "codex-b", Provider: "codex"}, CredInfo{ID: "codex-c", Provider: "codex"}))
	if d := s.Route(in); !d.Handled || d.Model != sol {
		t.Fatalf("the rested turn: %+v", d)
	}
	for _, e := range s.TakeLog() {
		if e.Ev == EventRoute || e.Ev == EventRouteEnd {
			t.Fatalf("the route was ended and started again: %+v", e)
		}
	}
	if r := s.routes["codex:t1"]; r.Model != sol || !r.Auto || r.scope == "" {
		t.Fatalf("the route after the rest: %+v", r)
	}
}

// routeLedger is the route lines written since the log was last taken: event, note and model.
func routeLedger(s *State) string {
	var out []string
	for _, e := range s.TakeLog() {
		if e.Ev == EventRoute || e.Ev == EventRouteEnd {
			out = append(out, e.Ev+" "+e.Note+" "+e.Model)
		}
	}
	return strings.Join(out, ", ")
}

// fableOnOpus is policyOrder with a committed Fable-to-Opus route, Sonnet also served with quota
// left, and the log taken.
func fableOnOpus(t *testing.T) (*State, RouteInput) {
	t.Helper()
	s, _, in := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}})
	if d := s.Route(in); !d.Handled || d.Model != opus {
		t.Fatalf("t1: %+v", d)
	}
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	if r := routeOf(s); r == nil || r.Model != opus || !r.Auto {
		t.Fatalf("t1 did not commit the route: %+v", r)
	}
	s.TakeLog()
	return s, in
}

func setOrder(s *State, order map[string][]policy.Target) {
	cfg := s.Config()
	cfg.ReplacementOrder = order
	s.SetConfig(cfg)
}

// A policy edit after which Fable's order no longer runs Opus automatically ends the committed
// Fable-to-Opus route before the next request is sent, and that turn walks the new order; an edit
// that keeps the order through Opus leaves the route as it was. The oracle is the order as edited:
// a route runs only to an auto step of the requested model's own rule (docs/architecture.md,
// "Replacement orders").
func TestAPolicyEditThatDropsTheStepEndsTheRoute(t *testing.T) {
	for _, tc := range []struct {
		name  string
		order map[string][]policy.Target
		sent  string // the model the next main turn is sent to
		route string // the session's route after it, "" for none
		lines string
	}{
		{"explicit empty list", map[string][]policy.Target{"claude:claude-fable*": {}}, fable, "", "route-end policy " + opus},
		{"step removed", map[string][]policy.Target{"claude:claude-fable*": {ask(sonnet)}}, fable, "", "route-end policy " + opus},
		{"step set to ask", map[string][]policy.Target{"claude:claude-fable*": {ask(opus)}}, fable, "", "route-end policy " + opus},
		{"key removed", map[string][]policy.Target{"claude:claude-opus*": {auto(sonnet)}}, fable, "", "route-end policy " + opus},
		{"key removed, a broader key lists Opus", map[string][]policy.Target{"claude:claude-f*": {auto(opus)}}, opus, opus, ""},
		{"key removed, a broader key lists Sonnet", map[string][]policy.Target{"claude:claude-f*": {auto(sonnet)}}, sonnet, "", "route-end policy " + opus},
		{"reordered, Opus still automatic", map[string][]policy.Target{"claude:claude-fable*": {auto(sonnet), auto(opus)}}, sonnet, "", "route-end policy " + opus},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, in := fableOnOpus(t)
			draft := s.Config()
			draft.ReplacementOrder = tc.order
			preview, _, _ := s.CompareDraft(draft, DraftRequest{Provider: "claude", Model: fable, Session: "s1", Main: true})
			if (preview.RoutesEnding == 1) != (tc.route == "") || preview.Decision.Model != tc.sent {
				t.Fatalf("preview ending %d model %s", preview.RoutesEnding, preview.Decision.Model)
			}
			setOrder(s, tc.order)
			d := s.Route(in)
			sent := fable
			if d.Handled {
				sent = d.Model
			}
			route := ""
			if r := routeOf(s); r != nil {
				route = r.Model
			}
			if sent != tc.sent || route != tc.route {
				t.Fatalf("next main turn sent to %s with route %q, want %s with route %q (%+v)", sent, route, tc.sent, tc.route, d)
			}
			if got := routeLedger(s); got != tc.lines {
				t.Fatalf("Ledger lines %q, want %q", got, tc.lines)
			}
		})
	}
}

// A new order with another automatic step starts a new route by the usual rule: the turn is sent
// to Sonnet at once, and the route is Sonnet's only once a turn it served succeeds.
func TestAnEditedOrderStartsItsNewRouteOnlyOnSuccess(t *testing.T) {
	s, in := fableOnOpus(t)
	setOrder(s, map[string][]policy.Target{"claude:claude-fable*": {auto(sonnet)}})
	for _, tc := range []struct {
		trace  string
		failed bool
		route  string
	}{{"t2", true, ""}, {"t3", false, sonnet}} {
		if d := s.Route(in); !d.Handled || d.Model != sonnet {
			t.Fatalf("%s: %+v", tc.trace, d)
		}
		interceptedAs(s, tc.trace, mainTurn("scope-a"), sonnet)
		servedAs(s, tc.trace, "key-a", "scope-a", sonnet, tc.failed)
		route := ""
		if r := routeOf(s); r != nil {
			route = r.Model
		}
		if route != tc.route {
			t.Fatalf("%s: route %q, want %q", tc.trace, route, tc.route)
		}
	}
}

// A request still at interception has not gone upstream yet.
func TestAnEditBeforeInterceptStopsAnObsoleteRoute(t *testing.T) {
	s, in := fableOnOpus(t)
	if d := s.Route(in); !d.Handled || d.Model != opus {
		t.Fatalf("t2: %+v", d)
	}
	setOrder(s, map[string][]policy.Target{"claude:claude-fable*": {}})
	if d := interceptedAs(s, "t2", mainTurn("scope-a"), opus); !d.Terminate || d.ErrorCode != "" {
		t.Fatalf("obsolete dispatch: %+v", d)
	}
	if d := s.Route(in); d.Handled || routeOf(s) != nil {
		t.Fatalf("the next main turn kept Opus: %+v, %+v", d, routeOf(s))
	}
}

func codexWeek(s *State, c *clock, id string, used int) {
	s.ReadUsage(id, "codex", []byte(fmt.Sprintf(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":%d,"reset_after_seconds":86400},"secondary_window":null}}`, used)), c.t)
}

func TestAnExhaustedManualTargetLeavesTheNextChoice(t *testing.T) {
	s, c, in := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {ask(astra), ask(sol), auto(opus)}})
	s.UpdateInventory(append(slices.Clone(inventory), CredInfo{ID: "codex-b", Provider: "codex"}))
	s.UpdateRegistry(append(registered(fable, opus)[:2], Registered{ID: "codex-a", Provider: "codex", Models: []string{astra}},
		Registered{ID: "codex-b", Provider: "codex", Models: []string{sol}}))
	codexWeek(s, c, "codex-a", 100)
	codexWeek(s, c, "codex-b", 50)
	w := walk(s, fable, 0)
	if outcomes(w) != astra+" skipped target_used_up, "+sol+" stopped mapped_alert, "+opus+" not_reached not_reached" {
		t.Fatalf("walk %s", outcomes(w))
	}
	if d := s.Route(in); d.Handled {
		t.Fatalf("continued past a manual crossing: %+v", d)
	}
	if offer := s.Build().Sessions["s1"].Fallback; offer == nil || offer.Model != sol {
		t.Fatalf("offer %+v", offer)
	}
}

// The snapshot distinguishes eligible offers from suspended or unavailable steps: only a Claude to
// Codex ask in suggest mode, to a model a Codex account serves, is offered (docs/configuration.md,
// "Replacement models"). A same-provider ask, a Codex source, manual and off, and a Google product
// are never offered; an automatic step is never an offer.
func TestTheSnapshotSaysWhichAskStepTheBandOffers(t *testing.T) {
	order := map[string][]policy.Target{
		"claude:claude-fable*": {auto(opus), ask(sol)},
		"claude:claude-opus*":  {ask(sonnet)},
		"codex:gpt-6.1-sol":    {ask(opus)},
		"claude:claude-haiku*": {{Provider: "gemini", Model: "gemini-pro", Mode: "ask"}},
	}
	for mode, offer := range map[string]string{TransferSuggest: OfferShown, TransferManual: "", TransferOff: ""} {
		s, c, _ := policyOrder(t, order)
		codexWeek(s, c, "codex-a", 50)
		cfg := s.Config()
		cfg.Transfer = mode
		s.SetConfig(cfg)
		want := map[string][]string{
			"claude:claude-fable*": {"", offer},
			"claude:claude-opus*":  {""},
			"codex:gpt-6.1-sol":    {""},
			"claude:claude-haiku*": {""},
		}
		if got := offers(s); !maps.EqualFunc(got, want, slices.Equal) {
			t.Errorf("%s: offers %v, want %v", mode, got, want)
		}
	}
}

// While every Codex account serving the offered target is used up the band shows no choice, and the
// snapshot says so; a reading with quota left brings the offer back.
func TestAnOfferedStepIsUsedUpWhileItsTargetIs(t *testing.T) {
	s, c, _ := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {ask(sol)}})
	for _, tc := range []struct {
		used  int
		offer string
	}{{40, OfferShown}, {100, OfferUsedUp}} {
		codexWeek(s, c, "codex-a", tc.used)
		if got := offers(s)["claude:claude-fable*"]; !slices.Equal(got, []string{tc.offer}) {
			t.Errorf("Codex %d%% used: %v, want %s", tc.used, got, tc.offer)
		}
		if alert := walk(s, fable, 0).Steps[0].ReasonCode == StepMappedAlert; alert != (tc.offer == OfferShown) {
			t.Errorf("Codex %d%% used: band alert %v", tc.used, alert)
		}
		c.add(time.Minute)
	}
}

// The snapshot and the preview mark every step after the one that stops the walk with that step's
// number, so no surface shows it as one that runs. A step the walk would choose leaves the rest as
// backups: its target can run out and leave the next row eligible.
func TestTheSnapshotMarksStepsAfterTheWalkStops(t *testing.T) {
	for _, tc := range []struct {
		order []policy.Target
		after []int
	}{
		{[]policy.Target{auto(opus), ask(sol), auto(sonnet)}, []int{0, 0, 2}},
		{[]policy.Target{ask(sol), auto(opus), auto(sonnet)}, []int{0, 1, 1}},
		{[]policy.Target{ask(opus), auto(sonnet), auto(opus)}, []int{0, 0, 0}},
	} {
		s, c, _ := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": tc.order})
		codexWeek(s, c, "codex-a", 40)
		var shown, walked []int
		for _, step := range s.Build().Config.FallbackMap["claude:claude-fable*"] {
			shown = append(shown, step.After)
		}
		for _, step := range walk(s, fable, 0).Steps {
			walked = append(walked, step.After)
		}
		if !slices.Equal(shown, tc.after) || !slices.Equal(walked, tc.after) {
			t.Errorf("%v: snapshot after %v, preview after %v, want %v", tc.order, shown, walked, tc.after)
		}
	}
}

// A walk that ends before its steps, its source still serving, still names the step that would stop
// it and why, as the snapshot does, so a surface showing the rows after it as not running shows
// their cause too.
func TestAnUnreachedStopSaysWhyAsTheSnapshotDoes(t *testing.T) {
	s, c, _ := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus), auto(sonnet)}})
	for _, id := range claudes {
		fableLeft(s, c, id, 0.4)
	}
	c.add(time.Hour)
	w := walk(s, fable, 0)
	if w.ReasonCode != ReplaceSourceUnread && w.ReasonCode != ReplaceSourceAvailable {
		t.Fatalf("the walk reached its steps: %s", w.ReasonCode)
	}
	shown := s.Build().Config.FallbackMap["claude:claude-fable*"]
	if shown[0].Stop != StepUnread || shown[1].After != 1 {
		t.Fatalf("snapshot %+v", shown)
	}
	first, second := w.Steps[0], w.Steps[1]
	if first.Outcome != StepNotReached || first.ReasonCode != StepUnread || first.After != 0 || second.After != 1 {
		t.Fatalf("preview steps %+v", w.Steps)
	}
	problems := s.ReplacementWarnings(s.Config(), []string{"claude:claude-fable*"})
	var unreachable []string
	for _, p := range problems {
		if p.Code == "step_unreachable" {
			unreachable = append(unreachable, p.Path)
		}
	}
	if !slices.Equal(unreachable, []string{"policy.fallback_map[0][1].model"}) {
		t.Fatalf("unreachable %v", unreachable)
	}
}

// offers is each order's steps by what the band does with them.
func offers(s *State) map[string][]string {
	got := map[string][]string{}
	for source, steps := range s.Build().Config.FallbackMap {
		for _, step := range steps {
			got[source] = append(got[source], step.Offer)
		}
	}
	return got
}

// A real request counts its body bytes over three and 1,600 tokens per attachment, plus the room
// it asks for its answer: 3,000 bytes, one image and 400 tokens of answer need 1,000 + 1,600 + 400
// = 3,000 tokens (docs/architecture.md). It fits a 3,000-token replacement and not a 2,999-token
// one, and a preview naming the same 2,600 input tokens and answer room agrees with the real pick.
func TestContextEstimateAtTheRouteBoundary(t *testing.T) {
	for _, limit := range []int{3000, 2999} {
		s, _, in := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}})
		cfg := s.Config()
		cfg.ContextLengths = map[string]int{opus: limit}
		s.SetConfig(cfg)
		in.BodyBytes, in.Attachments, in.MaxOutput = 3000, 1, 400
		sim, _, _ := s.CompareDraft(cfg, DraftRequest{Provider: "claude", Model: fable, Main: true, InputTokens: 2600, MaxOutput: 400})
		route := s.Route(in)
		if route.Handled != (limit == 3000) || route.Handled && route.Model != opus {
			t.Fatalf("limit %d: route %+v", limit, route)
		}
		if sim.Need != 3000 || (sim.Decision.Model == opus) != route.Handled {
			t.Fatalf("limit %d: preview %+v, route %+v", limit, sim, route)
		}
	}
}

// A session's held route decides its next turn as the real turn does: Route, then Intercept on
// the model Route sent it to, is the oracle. A turn Intercept stops (a route to another provider
// that transfer off suspends, a route whose provider has no account, a route whose target no
// longer fits the conversation) is previewed as that stop, with no model and no account, by the
// draft preview, the running comparison and the Ledger's session view alike; a route that can
// still run is previewed on its target with the account the pick gives there.
func TestAHeldRoutePreviewsWhatTheRealTurnDoes(t *testing.T) {
	routed := func(t *testing.T) (*State, RouteInput) {
		t.Helper()
		s, c, in := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}})
		s.Observe(Usage{Provider: "claude", Model: fable, SessionID: "claude:s1", AuthID: claudes[0], RequestedAt: c.t})
		if ack := s.Apply(Command{CommandID: "r1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "route", Provider: "codex", Model: sol}); ack.Status != "applied" {
			t.Fatalf("route ack = %+v", ack)
		}
		return s, in
	}
	// realTurn is Intercept's message when it stops the session's next turn, "" when it runs.
	realTurn := func(s *State, in RouteInput, format string) string {
		sent := in.RequestedModel
		if d := s.Route(in); d.Handled {
			sent = d.Model
		}
		out := s.Intercept(InterceptInput{Session: in.Session, Format: format, Model: sent, RequestedModel: in.RequestedModel, Identity: in.Identity})
		if !out.Terminate {
			return ""
		}
		return out.Message
	}
	// Intercept tells a Claude Code session to use “Back to requested model”, and a Codex session, which has
	// no band, to start a new one; the preview names the same way out.
	leaves := map[string]string{LeaveBack: "Press “Back to requested model” in the band to leave the route.", LeaveNewSession: "Start a new session to leave the route."}
	ask := DraftRequest{Provider: "claude", Model: fable, Session: "s1", Main: true}
	// says is what a decision previews: the stop and its cause, or the model and account.
	says := func(d Decision) string {
		if d.Stop != nil && d.Outcome == OutcomeStop {
			return fmt.Sprintf("stop %s %s %s %q %q", d.Stop.Code, d.ReasonCode, d.Params["leave"], d.Model, d.AuthID)
		}
		return d.Model + " " + d.AuthID
	}
	runs := sol + " codex-a"

	t.Run("transfer off", func(t *testing.T) {
		s, in := routed(t)
		cfg := s.Config()
		before := cfg
		cfg.Transfer = TransferOff
		if d, _, _ := s.CompareDraft(cfg, ask); d.RoutesSuspended != 1 || d.RoutesEnding != 0 {
			t.Fatal("missing suspension warning")
		}
		s.SetConfig(cfg)
		if d, _, _ := s.CompareDraft(before, ask); d.RoutesResuming != 1 || d.RoutesEnding != 0 {
			t.Fatal("missing resumption warning")
		}
		draft, running, _ := s.CompareDraft(cfg, ask)
		want := `stop route_suspended route_suspended back "" ""`
		for name, d := range map[string]Decision{"draft": draft.Decision, "running": running.Decision, "ledger": *s.LiveLedger("claude", fable, "s1").Preview} {
			if got := says(d); got != want {
				t.Fatalf("%s previews %s, want %s", name, got, want)
			}
		}
		if msg := realTurn(s, in, "claude"); !strings.Contains(msg, leaves[LeaveBack]) {
			t.Fatal("the real turn on a suspended route went through")
		}
	})

	t.Run("no account", func(t *testing.T) {
		s, in := routed(t)
		s.UpdateInventory(inventory[:2])
		in.Available = []string{"claude"}
		draft, running, _ := s.CompareDraft(s.Config(), ask)
		want := `stop route_unfit route_no_account back "" ""`
		for name, d := range map[string]Decision{"draft": draft.Decision, "running": running.Decision, "ledger": *s.LiveLedger("claude", fable, "s1").Preview} {
			if got := says(d); got != want {
				t.Fatalf("%s previews %s, want %s", name, got, want)
			}
		}
		if msg := realTurn(s, in, "claude"); !strings.Contains(msg, leaves[LeaveBack]) {
			t.Fatal("the real turn on a route without an account went through")
		}
	})

	t.Run("draft context below the last turn", func(t *testing.T) {
		s, in := routed(t)
		s.sessions["claude:s1"].Last = Tokens{Input: 200000}
		cfg := s.Config()
		cfg.ContextLengths = map[string]int{sol: 100000}
		draft, running, _ := s.CompareDraft(cfg, ask)
		if got, want := says(draft.Decision), `stop route_unfit route_too_long back "" ""`; got != want {
			t.Fatalf("draft previews %s, want %s", got, want)
		}
		if got, want := draft.Decision.Reason, "conversation too long for "+sol+"; compact or hand off first"; got != want || draft.Decision.Stop.Reason != want {
			t.Fatalf("draft says %q, want %q", got, want)
		}
		for name, d := range map[string]Decision{"running": running.Decision, "ledger": *s.LiveLedger("claude", fable, "s1").Preview} {
			if got := says(d); got != runs {
				t.Fatalf("%s previews %s, want %s", name, got, runs)
			}
		}
		if msg := realTurn(s, in, "claude"); msg != "" {
			t.Fatal("the running policy's turn was stopped")
		}
		s.SetConfig(cfg)
		if got := says(*s.LiveLedger("claude", fable, "s1").Preview); got != says(draft.Decision) {
			t.Fatalf("saved draft: ledger previews %s, the draft preview said %s", got, says(draft.Decision))
		}
		if msg := realTurn(s, in, "claude"); !strings.Contains(msg, leaves[LeaveBack]) {
			t.Fatal("the saved draft's turn went through on a route it no longer fits")
		}
	})

	t.Run("runnable", func(t *testing.T) {
		s, in := routed(t)
		draft, running, _ := s.CompareDraft(s.Config(), ask)
		for name, d := range map[string]Decision{"draft": draft.Decision, "running": running.Decision, "ledger": *s.LiveLedger("claude", fable, "s1").Preview} {
			if got := says(d); got != runs || d.Stop != nil {
				t.Fatalf("%s previews %s (stop %+v), want %s", name, got, d.Stop, runs)
			}
		}
		if msg := realTurn(s, in, "claude"); msg != "" {
			t.Fatal("the real turn on a runnable route was stopped")
		}
	})
	t.Run("codex session", func(t *testing.T) {
		s, c, _ := policyOrder(t, map[string][]policy.Target{"codex:gpt-6.1-sol": {auto(astra)}})
		id := RouteIdentity{Scope: "scope-c", Protocol: "codex", Root: "codex:t1", Purpose: PurposeMain}
		s.sessions["codex:t1"] = &session{RequestedModel: sol, Provider: "codex", LastSeen: c.t, Last: Tokens{Input: 200000}}
		s.routes["codex:t1"] = Route{Provider: "codex", Model: astra, From: modelKey(sol), At: c.t, Auto: true, scope: "scope-c",
			order: policy.AutomaticOrder(s.cfg.ReplacementOrder, "codex", sol, "codex", astra)}
		in := RouteInput{Session: "codex:t1", RequestedModel: sol, Available: []string{"claude", "codex"}, Identity: id}
		cfg := s.Config()
		cfg.ContextLengths = map[string]int{astra: 100000}
		codexAsk := DraftRequest{Provider: "codex", Model: sol, Session: "codex:t1", Main: true}
		draft, _, _ := s.CompareDraft(cfg, codexAsk)
		want := `stop route_unfit route_too_long new_session "" ""`
		if got := says(draft.Decision); got != want {
			t.Fatalf("draft previews %s, want %s", got, want)
		}
		if got, want := draft.Decision.Reason, "conversation too long for "+astra; got != want || draft.Decision.Stop.Reason != want {
			t.Fatalf("draft says %q, want %q", got, want)
		}
		roomier := s.Config()
		roomier.ContextLengths = map[string]int{astra: 220000}
		if d, _, _ := s.CompareDraft(roomier, codexAsk); d.Decision.Reason != "conversation too long for "+astra+"; compact first" || d.Decision.Stop.Reason != d.Decision.Reason {
			t.Fatalf("draft of a thread that can compact says %q", d.Decision.Reason)
		}
		s.SetConfig(cfg)
		if got := says(*s.LiveLedger("codex", sol, "codex:t1").Preview); got != want {
			t.Fatalf("saved draft: ledger previews %s, want %s", got, want)
		}
		if msg := realTurn(s, in, "openai-response"); !strings.Contains(msg, leaves[LeaveNewSession]) || strings.Contains(msg, leaves[LeaveBack]) {
			t.Fatalf("the Codex turn's stop says %q, want %q", msg, leaves[LeaveNewSession])
		}
	})
}

func TestNoReplacementWithoutTargetEvidence(t *testing.T) {
	s, _, in := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus), auto(sonnet)}})
	s.UpdateInventory(append(slices.Clone(inventory), CredInfo{ID: "new", Provider: "claude"}))
	s.UpdateRegistry(append(registered(fable, sonnet), Registered{ID: "new", Provider: "claude", Models: []string{opus}}))
	if w := walk(s, fable, 0); outcomes(w) != opus+" stopped target_unread, "+sonnet+" not_reached not_reached" {
		t.Fatalf("missing target evidence: %s", outcomes(w))
	}
	if d := s.Route(in); d.Handled {
		t.Fatalf("sent to %s", d.Model)
	}
}

func TestRecheckBeforeReplacementDispatch(t *testing.T) {
	s, _, in := policyOrder(t, map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}})
	if d := s.Route(in); d.Model != opus {
		t.Fatal(d)
	}
	s.UpdateRegistry(registered(fable))
	d := s.Intercept(InterceptInput{Identity: in.Identity, Session: in.Session, Format: "claude", RequestedModel: fable, Model: opus, Tools: 1})
	if !d.Terminate || d.ErrorCode != "" {
		t.Fatalf("target disappeared before dispatch: %+v", d)
	}
}

// A replacement step has the pool of its own provider: one whose accounts are all off is skipped, one
// with an account in use runs there, and the requested model goes on where another account takes over
// for it alone.
func TestAReplacementObeysTheChoice(t *testing.T) {
	order := map[string][]policy.Target{"claude:claude-fable*": {auto(opus), auto(sonnet)}}
	spent := func(whenUsedUp string) *chosen {
		f := newChosen(t)
		f.SetConfig(Config{ReplacementOrder: order})
		f.only(whenUsedUp, "a")
		fableLeft(f.State, f.c, "a", 0)
		return f
	}
	f := spent("stop")
	if w := walk(f.State, fable, 0); outcomes(w) != opus+" chosen replacement_chosen, "+sonnet+" not_reached not_reached" {
		t.Fatalf("%s %s", w.ReasonCode, outcomes(w))
	}
	in := RouteInput{Session: "s1", RequestedModel: fable, Identity: mainTurn("scope-a")}
	if d := f.Route(in); !d.Handled || d.Model != opus {
		t.Fatalf("%+v", d)
	}
	if d := f.Intercept(InterceptInput{Session: "s1", TraceID: "t1", Format: "claude", Model: opus, RequestedModel: fable, Tools: 1, Identity: mainTurn("scope-a")}); d.Terminate {
		t.Fatalf("stopped on the way to its replacement: %+v", d)
	}
	if d := f.decide("claude:s1", opus, fourOffered...); d.AuthID != "a" {
		t.Fatalf("%+v", d)
	}
	f = spent("others")
	if d := f.Route(in); d.Handled {
		t.Fatalf("replaced although another account takes over: %+v", d)
	}
	if d := f.decide("claude:s1", fable, fourOffered...); d.AuthID != "b" {
		t.Fatalf("%+v", d)
	}
	f = spent("stop")
	f.SetConfig(Config{AccountsInUse: f.Config().AccountsInUse, ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {ask(sol), auto(opus)}}})
	f.use("codex", "stop", map[string]policy.AccountUse{"x": {}, "y": {}})
	if w := walk(f.State, fable, 0); outcomes(w) != sol+" skipped target_unserved, "+opus+" chosen replacement_chosen" {
		t.Fatalf("%s %s", w.ReasonCode, outcomes(w))
	}
	f.use("codex", "stop", map[string]policy.AccountUse{"x": {}, "y": {InUse: true}})
	if w := walk(f.State, fable, 0); !strings.HasPrefix(outcomes(w), sol+" stopped mapped_alert") {
		t.Fatalf("%s %s", w.ReasonCode, outcomes(w))
	}
}
