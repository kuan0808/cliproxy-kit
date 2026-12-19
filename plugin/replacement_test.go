package main

// Ticket 21 through the whole proxy: the host authenticates synthetic callers and runs its own
// router, handlers and executors, and the plugin decides through handleMethod. Only the upstream is
// a stand-in, and it records the account and model of every request it receives.

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

const fableModel = "claude-fable-5-2"

// sent records what the stub upstream received: "account model" per request, in order.
type sent struct {
	mu   sync.Mutex
	seen []string
}

// replies is n scripted answers for account, each recording the request first; failed answers
// with a 400, which ends the turn at once, instead of the answer.
func (u *sent) replies(account string, n int, failed bool) []upstreamReply {
	var out []upstreamReply
	for range n {
		out = append(out, func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			u.mu.Lock()
			u.seen = append(u.seen, account+" "+gjson.GetBytes(body, "model").String())
			u.mu.Unlock()
			if failed {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprint(w, `{"type":"error","error":{"type":"invalid_request_error","message":"made-up refusal"}}`)
				return
			}
			answer(w, r)
		})
	}
	return out
}

func (u *sent) list() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return strings.Join(u.seen, ", ")
}

// policyYAML is a plugin settings mapping with Fable's own order, Opus by itself, and Astra's,
// Sol by itself; Opus's own order would run Sonnet, which a Fable request must never follow.
const policyYAML = `policy:
  version: 1
  fallback_map:
    'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]
    'claude:claude-opus*': [{provider: claude, model: claude-sonnet-5-5, mode: auto}]
    'codex:gpt-6.3-astra': [{provider: codex, model: gpt-6.1-sol, mode: auto}]
`

const legacyYAML = "fallback_map: {claude-fable: claude-opus-5-5}\n"

func load(t *testing.T, settings string) {
	t.Helper()
	raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte(settings)})
	if err := configure(raw); err != nil {
		t.Fatal(err)
	}
	if problem := state.Config().Policy.Rejection; problem != nil {
		t.Fatalf("settings rejected: %v", problem)
	}
}

// fableUsedUp reads every Claude account of the service with Fable's own week used up and half the
// shared week left, and registers Fable, Opus and Sonnet on them: Opus is served with quota left.
// The Codex account serves Sol, with quota left; a second Codex account the plugin alone holds
// serves Astra, used up.
func fableUsedUp(t *testing.T, s *contractService) {
	t.Helper()
	now := time.Now()
	reset := now.Add(24 * time.Hour).UTC().Format(time.RFC3339Nano)
	var reg []core.Registered
	infos := []core.CredInfo{{ID: "codex-astra", Provider: "codex"}}
	for _, name := range []string{"A", "B", "C"} {
		reg = append(reg, core.Registered{ID: s.id(name), Provider: "claude", Models: []string{fableModel, contractModel, contractOtherModel}})
		infos = append(infos, core.CredInfo{ID: s.id(name), Provider: "claude"})
	}
	infos = append(infos, core.CredInfo{ID: s.id("X"), Provider: "codex"})
	reg = append(reg, core.Registered{ID: s.id("X"), Provider: "codex", Models: []string{contractCodexModel}},
		core.Registered{ID: "codex-astra", Provider: "codex", Models: []string{"gpt-6.3-astra"}})
	state.UpdateInventory(infos)
	state.UpdateRegistry(reg)
	for _, name := range []string{"A", "B", "C"} {
		state.ReadUsage(s.id(name), "claude", []byte(fmt.Sprintf(`{"five_hour":null,"seven_day":{"utilization":50,"resets_at":%q},
			"limits":[{"kind":"weekly_scoped","scope":{"model":{"display_name":"Fable"}},"percent":100,"resets_at":%q}]}`, reset, reset)), now)
	}
	state.ReadUsage(s.id("X"), "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20,"reset_after_seconds":86400}}}`), now)
	state.ReadUsage("codex-astra", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":100,"reset_after_seconds":86400}}}`), now)
}

func fableTurn() string { return strings.Replace(mainClaude, contractModel, fableModel, 1) }

// sessionRoute is session s1's standing route as the band sees it, nil for none.
func sessionRoute(root string) *core.Route {
	if sess := state.Build().Sessions[root]; sess != nil {
		return sess.Route
	}
	return nil
}

// N3: with no history and no successful owner, the first main turn for Fable under policy v1 runs
// on Opus alone: no Fable request reaches the upstream, nothing is bound or routed before the
// turn succeeds, and only that success makes the route the caller's. A failed attempt on Opus
// commits nothing; the next main turn walks Fable's order again, never Opus's own.
func TestAFirstMainTurnUnderPolicyRunsOnItsReplacementAlone(t *testing.T) {
	up := &sent{}
	script := map[string][]upstreamReply{"A": append(up.replies("A", 1, true), up.replies("A", 8, false)...)}
	s := pluginService(t, 0, script)
	load(t, policyYAML)
	fableUsedUp(t, s)
	h := nativeHeaders(messages, contractKey)
	if err := postIdentity(t.Context(), s.url+messages, fableTurn(), h); err == nil || !s.records(t, 1)[0].Failed {
		t.Fatal("the scripted refusal did not fail the turn")
	}
	if got := up.list(); got != "A "+contractModel {
		t.Fatalf("upstream saw %q, want only Opus", got)
	}
	if sess := state.Build().Sessions["same"]; sess != nil && (sess.Route != nil || sess.AuthID != "") {
		t.Fatalf("a failed replacement turn left a route or a binding: %+v", *sess)
	}
	sendIdentity(t, s, messages, fableTurn(), h, false)
	s.records(t, 2)
	if got := up.list(); got != "A "+contractModel+", A "+contractModel {
		t.Fatalf("upstream saw %q", got)
	}
	r := sessionRoute("same")
	if r == nil || r.Model != contractModel || r.From != fableModel || !r.Auto {
		t.Fatalf("the success did not start the route: %+v", r)
	}
	// The next main turn and a title on Sonnet: the route carries the main turn, the title keeps its
	// model. No Fable turn ran on Sonnet, which Opus's own order names.
	sendIdentity(t, s, messages, fableTurn(), h, false)
	title := `{"model":"` + contractOtherModel + `","messages":[{"role":"user","content":"title"}],"max_tokens":8,"stream":true}`
	sendIdentity(t, s, messages, title, h, false)
	s.records(t, 4)
	if got := up.list(); got != strings.Repeat("A "+contractModel+", ", 3)+"A "+contractOtherModel {
		t.Fatalf("upstream saw %q", got)
	}
}

// A policy edit that leaves Fable with no replacement ends the session's running Fable-to-Opus
// route: the next Fable main turn is not sent to Opus, and the route is gone.
func TestAnEmptyOrderEndsTheRunningReplacement(t *testing.T) {
	up := &sent{}
	s := pluginService(t, 0, map[string][]upstreamReply{"A": up.replies("A", 8, false)})
	load(t, policyYAML)
	fableUsedUp(t, s)
	h := nativeHeaders(messages, contractKey)
	sendIdentity(t, s, messages, fableTurn(), h, false)
	s.records(t, 1)
	if r := sessionRoute("same"); r == nil || r.Model != contractModel {
		t.Fatalf("the success did not start the route: %+v", r)
	}
	load(t, strings.Replace(policyYAML, "'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]",
		"'claude:claude-fable*': []", 1))
	_ = postIdentity(t.Context(), s.url+messages, fableTurn(), h)
	if got := up.list(); strings.Count(got, contractModel) != 1 {
		t.Fatalf("upstream saw %q: the edited order still sent Fable to Opus", got)
	}
	if r := sessionRoute("same"); r != nil {
		t.Fatalf("the route outlived the edit: %+v", r)
	}
}

// F3, F6: a native Codex main turn without a Claude header, named by its identity alone, takes Sol
// when Astra is used up on every account serving it and Sol's account has quota of its own.
func TestACodexFirstMainTurnUnderPolicyRunsOnSol(t *testing.T) {
	up := &sent{}
	s := pluginService(t, 0, map[string][]upstreamReply{"X": up.replies("X", 4, false)})
	load(t, policyYAML)
	fableUsedUp(t, s)
	body := strings.Replace(mainCodex, contractCodexModel, "gpt-6.3-astra", 1)
	sendIdentity(t, s, responses, body, nativeHeaders(responses, contractKey), false)
	s.records(t, 1)
	if got := up.list(); got != "X "+contractCodexModel {
		t.Fatalf("upstream saw %q, want only Sol", got)
	}
	if r := sessionRoute("codex:same"); r == nil || r.Model != contractCodexModel || r.From != "gpt-6.3-astra" {
		t.Fatalf("the Codex success did not start the route: %+v", r)
	}
}

// R3a, S4: a Claude first turn naming its session by the header alone keeps the 0.4.1 replacement
// under legacy settings, before and after a draft is previewed, loses it once policy v1 is active
// (where a scoped main turn takes it), and gets it back when the legacy settings are restored.
func TestAHeaderOnlyFirstTurnAcrossActivation(t *testing.T) {
	up := &sent{}
	s := pluginService(t, 0, map[string][]upstreamReply{"A": up.replies("A", 8, false)})
	headerOnly := func(session string) string {
		t.Helper()
		raw, _ := json.Marshal(pluginapi.ModelRouteRequest{SourceFormat: "claude", RequestedModel: fableModel, AvailableProviders: []string{"claude", "codex"},
			Headers: http.Header{"X-Claude-Code-Session-Id": {session}}, Body: []byte(fableTurn())})
		out, err := route(raw)
		var env struct{ Result pluginapi.ModelRouteResponse }
		if err != nil || json.Unmarshal(out, &env) != nil {
			t.Fatal(err)
		}
		return env.Result.TargetModel
	}
	load(t, legacyYAML)
	fableUsedUp(t, s)
	if got := headerOnly("legacy"); got != contractModel {
		t.Fatalf("upgraded legacy: %q", got)
	}
	status, doc := operation(t, http.MethodPost, previewPath, `{"schema_version":1,"policy":{"version":1,"fallback_map":{"claude:claude-fable*":[{"provider":"claude","model":"claude-opus-5-5","mode":"auto"}]}},
		"request":{"provider":"claude","model":"claude-fable-5-2","client":"claude","format":"claude","purpose":"main"}}`, nil)
	if status != http.StatusOK || doc.Get("preview.replacement.outcome").String() != core.ReplaceTarget ||
		doc.Get("preview.decision.model").String() != contractModel || !strings.Contains(doc.Get("preview.effects").Raw, "replace_model") {
		t.Fatalf("draft preview: %d %s", status, doc.Raw)
	}
	if got := headerOnly("draft"); got != contractModel {
		t.Fatalf("legacy after a draft preview: %q", got)
	}
	load(t, policyYAML)
	if got := headerOnly("policy"); got != "" {
		t.Fatalf("active policy v1 replaced a header-only turn with %q", got)
	}
	sendIdentity(t, s, messages, fableTurn(), nativeHeaders(messages, contractKey), false)
	if got := up.list(); got != "A "+contractModel {
		t.Fatalf("a scoped main turn under policy: upstream saw %q", got)
	}
	load(t, legacyYAML)
	if got := headerOnly("restored"); got != contractModel {
		t.Fatalf("restored legacy: %q", got)
	}
}

// A route to Gemini an earlier version saved leaves the session's own replacement as it is with
// no route: a used-up Fable turn runs on Opus under legacy settings and under a policy, where the
// success makes Opus the session's route in place of the Gemini one.
func TestASavedGeminiRouteLeavesTheSameProviderFallback(t *testing.T) {
	up := &sent{}
	s := pluginService(t, 0, map[string][]upstreamReply{"A": up.replies("A", 8, false)})
	gemini := func(root string) {
		state.Import(core.Persisted{SchemaVersion: core.SchemaVersion, Routes: map[string]core.Route{
			root: {Provider: "gemini", Model: "gemini-pro", At: time.Now().Add(-time.Hour)},
		}})
	}
	load(t, legacyYAML)
	fableUsedUp(t, s)
	gemini("claude:legacy")
	raw, _ := json.Marshal(pluginapi.ModelRouteRequest{SourceFormat: "claude", RequestedModel: fableModel, AvailableProviders: []string{"claude", "codex", "gemini"},
		Headers: http.Header{"X-Claude-Code-Session-Id": {"legacy"}}, Body: []byte(fableTurn())})
	out, err := route(raw)
	var env struct{ Result pluginapi.ModelRouteResponse }
	if err != nil || json.Unmarshal(out, &env) != nil || env.Result.TargetModel != contractModel {
		t.Fatalf("legacy turn with a saved Gemini route: %+v %v", env.Result, err)
	}
	if r := sessionRoute("legacy"); r == nil || r.Model != contractModel || !r.Auto {
		t.Fatalf("legacy route: %+v", r)
	}
	load(t, policyYAML)
	gemini("claude:same")
	sendIdentity(t, s, messages, fableTurn(), nativeHeaders(messages, contractKey), false)
	s.records(t, 1)
	if got := up.list(); got != "A "+contractModel {
		t.Fatalf("policy turn with a saved Gemini route: upstream saw %q", got)
	}
	if r := sessionRoute("same"); r == nil || r.Model != contractModel || r.From != fableModel || !r.Auto {
		t.Fatalf("the success did not start the route: %+v", r)
	}
}

// usageFable is a Claude usage answer with the shared week weekUsed percent used and Fable's own
// week fableUsed, both resetting in weekly.
func usageFable(weekUsed, fableUsed int, weekly time.Duration) func() (int, string) {
	return func() (int, string) {
		now := time.Now().UTC()
		reset := now.Add(weekly).Format(time.RFC3339)
		return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":10,"resets_at":%q},"seven_day":{"utilization":%d,"resets_at":%q},`+
			`"limits":[{"kind":"weekly_scoped","percent":%d,"resets_at":%q,"scope":{"model":{"display_name":"Fable"}}}]}`,
			now.Add(time.Hour).Format(time.RFC3339), weekUsed, reset, fableUsed, reset)
	}
}

// One evaluator for every reader: with Fable's own week used up on both accounts, whose weeks reset
// on different days, the preview of a draft naming Fable's order replaces Fable with Opus and picks
// the account the Ledger's Opus preview and the real Opus pick take; quota-pool schema 2 counts both
// on Opus, and the forecast runs both, as it does without an order. With the shared week spent, the order is spent: the preview
// skips Opus as used up, quota-pool says so too, and nothing is replaced. No preview calls the
// host or changes the state.
func TestTheReplacementReachesEveryReaderAlike(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.models = []string{fableModel, contractModel}
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "claude-one.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "claude-two.json", AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
		}
		acceptKey("sk-made-up-replace")
		draft := `{"version":1,"fallback_map":{"claude:claude-fable*":[{"provider":"claude","model":"claude-opus-5-5","mode":"auto"}]}}`
		fable := `{"provider":"claude","model":"claude-fable-5-2","client":"claude","format":"claude","purpose":"main","input_tokens":1000}`
		for _, step := range []struct {
			name                          string
			week                          int
			outcome, reason, stepOutcome  string
			stepCode, effects, poolReason string
		}{
			{"Fable used up", 30, core.ReplaceTarget, "replaced", "chosen", "replacement_chosen", `["replace_model","bind_session"]`, core.RankReady},
			{"shared week spent", 100, core.ReplaceRequested, "order_spent", "skipped", "target_used_up", "", core.RankUsedUp},
		} {
			h.usage = map[string]func() (int, string){
				"claude-one.json": usageFable(step.week, 100, 2*24*time.Hour),
				"claude-two.json": usageFable(step.week, 100, 3*24*time.Hour),
			}
			time.Sleep(2 * time.Minute)
			pollOnce(t.Context(), 0, false)
			readServed()
			appendLines(state.TakeLog())

			calls, host := 0, callHost
			callHost = func(method string, payload any) (json.RawMessage, error) {
				calls++
				return host(method, payload)
			}
			before := state.Export()
			status, doc := previewDraft(t, draft, fable)
			callHost = host
			if status != http.StatusOK || calls != 0 || !reflect.DeepEqual(state.Export(), before) {
				t.Fatalf("%s: preview %d with %d host calls or a changed state: %s", step.name, status, calls, doc.Raw)
			}
			w, d := doc.Get("preview.replacement"), doc.Get("preview.decision")
			if w.Get("outcome").Str != step.outcome || w.Get("reason_code").Str != step.reason || w.Get("source").Str != "claude:claude-fable*" ||
				w.Get("steps.0.outcome").Str != step.stepOutcome || w.Get("steps.0.reason_code").Str != step.stepCode || w.Get("reason").Str == "" {
				t.Fatalf("%s: replacement %s", step.name, w.Raw)
			}
			status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/pool-v2", http.Header{"Authorization": {"Bearer sk-made-up-replace"}},
				url.Values{"model": {contractModel}, "window": {"7d"}, "floor": {"25"}})
			pool := gjson.GetBytes(body, "models.0.rows.#.reason_code").Raw
			if status != http.StatusOK || pool != `["`+step.poolReason+`","`+step.poolReason+`"]` {
				t.Fatalf("%s: quota-pool schema 2 %d %s", step.name, status, body)
			}
			if got := viewOf(t, buildTimeline(time.Now().UnixMilli(), "7d"), core.KindWeekly).Forecast; len(got) != 2 {
				t.Errorf("%s: the forecast runs %v", step.name, got)
			}
			if step.outcome != core.ReplaceTarget {
				if d.Get("model").Str == contractModel || strings.Contains(doc.Get("preview.effects").Raw, "replace_model") {
					t.Fatalf("%s: a spent order still replaced: %s", step.name, doc.Get("preview").Raw)
				}
				continue
			}
			if d.Get("model").Str != contractModel || doc.Get("preview.effects").Raw != step.effects {
				t.Fatalf("%s: decision or effects %s", step.name, doc.Get("preview").Raw)
			}
			status, body = resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {contractModel}})
			if ledger := gjson.GetBytes(body, "preview"); status != http.StatusOK || ledger.Get("auth_id").Str != d.Get("auth_id").Str ||
				ledger.Get("rows.#.reason_code").Raw != d.Get("rows.#.reason_code").Raw {
				t.Fatalf("%s: Ledger %s, preview %s", step.name, ledger.Raw, d.Raw)
			}
			if got := pickOf(t, "s-"+step.name, "claude-one.json", "claude-two.json"); got != d.Get("auth_id").Str {
				t.Fatalf("%s: the Opus pick took %s where the preview said %s", step.name, got, d.Get("auth_id").Str)
			}
		}
	})
}
