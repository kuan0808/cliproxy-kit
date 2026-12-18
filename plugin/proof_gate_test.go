package main

// Proofs P2 and P3 of the Claude extra usage plan, recorded beside ticket 20's own behaviour. A
// fail is a valid result: these tests pin what each host version does, which the automatic extra
// usage preference rests on (core/extra.go joins a pick by the same rule as joinPick below). Run
// them against 8.1.23 as docs/route-identity.md runs its version loop.

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// claudeCode2321 is a main body shaped as Claude Code 2.1.321 sends it (the host's own capture,
// internal/runtime/executor/claude_executor_cli_2321_test.go), cut to the fields this ticket reads:
// tools with the advisor on Opus, a thread, metadata and no speed or service tier.
func claudeCode2321(model, extra string) string {
	return `{"model":"` + model + `","max_tokens":128000,` + extra +
		`"messages":[{"role":"user","content":[{"type":"text","text":"say ok"}]}],` +
		`"tools":[{"name":"Read","input_schema":{"type":"object"}},` +
		`{"name":"DeferredToolPlaceholder","input_schema":{"type":"object"},"defer_loading":true},` +
		`{"type":"advisor_20260301","name":"advisor","model":"claude-opus-5-5","defer_loading":true}],` +
		`"thinking":{"type":"adaptive","display":"updates"},"output_config":{"effort":"medium"},` +
		`"metadata":{"user_id":"user"},"stream":true}`
}

// joinPick is the P2 join: a pick joins the one intercepted execution whose request id its metadata
// carries, for the same root and model, while that execution has not ended. No timing, order,
// trace or session equality takes part. Nothing the plugin ships calls it.
func joinPick(pick pluginapi.SchedulerPickRequest, executions []execution, ended map[string]bool) (execution, bool) {
	m := pick.Options.Metadata
	id := metadataText(m, "request_id")
	if id == "" || ended[id] {
		return execution{}, false
	}
	var found []execution
	for _, x := range executions {
		if x.request == id {
			found = append(found, x)
		}
	}
	root := core.RootSession(metadataText(m, "canonical_session_id"), metadataText(m, "parent_session_id"))
	if len(found) != 1 || found[0].identity.Root != root || found[0].model != pick.Model {
		return execution{}, false
	}
	return found[0], true
}

func (h *pluginHooks) intercepts() []execution {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]execution(nil), h.executions...)
}

// pickIDs tells whether the host under test puts a request id on its picks: 8.0.66 to 8.0.69
// define none, 8.1.23 defines one as optional.
func pickIDs(t *testing.T) bool {
	t.Helper()
	switch v := proxyVersion(t); {
	case strings.HasPrefix(v, "v8.0."):
		return false
	case v == "v8.1.23":
		return true
	default:
		t.Skipf("P2 is recorded for 8.0.66 to 8.0.69 and 8.1.23 only, not %s", v)
		return false
	}
}

func overloaded(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(529)
	_, _ = fmt.Fprint(w, `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`)
}

// P2, the live part: every pick of a standard main turn, its retry after a failed first attempt
// included, joins the one record its execution left at interception, and that record is the mode
// the turn asked for. Racing turns on one root never take each other's record.
func TestP2EveryPickJoinsItsOwnInterceptRecord(t *testing.T) {
	ids := pickIDs(t)
	t.Logf("CLIProxyAPI %s, picks carry a request id: %t", proxyVersion(t), ids)
	s, hooks := pluginServiceHooks(t, 1, map[string][]upstreamReply{"A": {overloaded}})
	sendIdentity(t, s, messages, claudeCode2321(contractModel, ""), nativeHeaders(messages, contractKey), false)
	picks, records := s.scheduler.requests(), hooks.intercepts()
	if len(records) != 1 || len(picks) != 2 || s.servedBy(t, 2) == "A" {
		t.Fatalf("expected one execution, a failed first attempt on A and a retry pick: %d records, %d picks", len(records), len(picks))
	}
	x := records[0]
	if !x.identity.Main() || x.mode.Mode != core.ModeStandard || x.mode.Variant ||
		len(x.mode.Advisors) != 1 || x.mode.Advisors[0] != "claude-opus-5-5" || len(x.mode.Fallbacks) != 0 {
		t.Fatalf("a Claude Code 2.1.321 main turn read as %+v, main %t", x.mode, x.identity.Main())
	}
	for i, p := range picks {
		got, ok := joinPick(p, records, nil)
		if ok != ids || ok && got.request != x.request {
			t.Fatalf("pick %d joined %t", i+1, ok)
		}
	}

	// Race a standard turn, a Fast turn, a title and a second principal on one root.
	s, hooks = pluginServiceHooks(t, 0, nil)
	turns := []struct {
		key, body, mode string
		main            bool
	}{
		{contractKey, mainClaude, core.ModeStandard, true},
		{contractKey, strings.Replace(mainClaude, "{", `{"speed":"fast",`, 1), core.ModeFast, true},
		{contractKey, `{"model":"` + contractModel + `","messages":[{"role":"user","content":"title"}],"max_tokens":8,"stream":true}`, core.ModeStandard, false},
		{secondContractKey, mainClaude, core.ModeStandard, true},
	}
	var wg sync.WaitGroup
	errs := make(chan error, len(turns))
	for _, turn := range turns {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- postIdentity(t.Context(), s.url+messages, turn.body, nativeHeaders(messages, turn.key))
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	picks, records = s.scheduler.requests(), hooks.intercepts()
	if len(records) != len(turns) || len(picks) != len(turns) {
		t.Fatalf("%d records and %d picks for %d turns", len(records), len(picks), len(turns))
	}
	seen := map[string]bool{}
	for _, x := range records {
		if seen[x.request] {
			t.Fatal("two executions share a request id")
		}
		seen[x.request] = true
	}
	joined := map[string]int{}
	for _, p := range picks {
		if x, ok := joinPick(p, records, nil); ok {
			joined[x.request]++
		} else if ids {
			t.Fatal("a racing pick did not join")
		}
	}
	for _, n := range joined {
		if n != 1 {
			t.Fatal("one record was joined by two racing picks")
		}
	}
	modes := map[string]int{}
	for _, x := range records {
		modes[fmt.Sprint(x.mode.Mode, x.identity.Main())]++
	}
	for _, turn := range turns {
		modes[fmt.Sprint(turn.mode, turn.main)]--
	}
	for k, n := range modes {
		if n != 0 {
			t.Fatalf("modes and purposes differ from the turns sent: %s", k)
		}
	}
	if !ids && len(joined) != 0 {
		t.Fatal("a pick joined on a host whose picks carry no id")
	}
}

// P2, the negative controls of the join itself: a pick with no id, an id reused after its
// execution ended and an id two intercepts share each give no join.
func TestP2NoJoinWithoutOneLiveRecord(t *testing.T) {
	x := execution{request: "r1", trace: "t1", model: contractModel, identity: core.RouteIdentity{Root: "claude:same"}}
	pick := func(id string) pluginapi.SchedulerPickRequest {
		p := pluginapi.SchedulerPickRequest{Model: contractModel}
		p.Options.Metadata = map[string]any{"canonical_session_id": "claude:same"}
		if id != "" {
			p.Options.Metadata["request_id"] = id
		}
		return p
	}
	if _, ok := joinPick(pick("r1"), []execution{x}, nil); !ok {
		t.Fatal("control: a live record with its id did not join")
	}
	for name, c := range map[string]struct {
		pick       pluginapi.SchedulerPickRequest
		executions []execution
		ended      map[string]bool
	}{
		"no id":           {pick(""), []execution{x}, nil},
		"reused id":       {pick("r1"), []execution{x}, map[string]bool{"r1": true}},
		"shared id":       {pick("r1"), []execution{x, x}, nil},
		"another root":    {pick("r1"), []execution{{request: "r1", model: contractModel, identity: core.RouteIdentity{Root: "claude:other"}}}, nil},
		"another model":   {pick("r1"), []execution{{request: "r1", model: contractOtherModel, identity: x.identity}}, nil},
		"no record of it": {pick("r2"), []execution{x}, nil},
	} {
		if _, ok := joinPick(c.pick, c.executions, c.ended); ok {
			t.Fatalf("%s joined", name)
		}
	}
}

// What a standard main turn's request facts make of its mode: a variant, a second model, or
// unknown, never a plain standard request on one model. Read at interception through the host.
func TestRequestFactsBeyondTheLiteral(t *testing.T) {
	s, hooks := pluginServiceHooks(t, 0, nil)
	main := claudeCode2321(contractModel, "")
	beta := nativeHeaders(messages, contractKey)
	beta.Set("Anthropic-Beta", "interleaved-thinking-2025-05-14,context-1m-2025-08-07")
	for _, c := range []struct {
		name, body string
		h          http.Header
		check      func(core.RequestFacts) bool
	}{
		{"1M beta in the header", main, beta, func(m core.RequestFacts) bool { return m.Variant && m.Mode == core.ModeStandard }},
		{"1M beta in the body", claudeCode2321(contractModel, `"betas":["context-1m-2025-08-07"],`), nil, func(m core.RequestFacts) bool { return m.Variant }},
		{"advisor on another model", main, nil, func(m core.RequestFacts) bool {
			return !m.Variant && len(m.Advisors) == 1 && m.Advisors[0] == "claude-opus-5-5"
		}},
		{"fallback naming a model", claudeCode2321(contractModel, `"fallbacks":[{"model":"claude-sonnet-5-5"}],`), nil, func(m core.RequestFacts) bool {
			return len(m.Fallbacks) == 1 && m.Fallbacks[0] == "claude-sonnet-5-5"
		}},
		{"a fallback that is not a plain literal", claudeCode2321(contractModel, `"fallbacks":[{"model":["claude-sonnet-5-5"]}],`), nil, func(m core.RequestFacts) bool {
			return m.Mode == core.ModeUnknown
		}},
		{"Fast", claudeCode2321(contractModel, `"speed":"fast",`), nil, func(m core.RequestFacts) bool { return m.Mode == core.ModeFast }},
		{"an unknown speed", claudeCode2321(contractModel, `"speed":"turbo",`), nil, func(m core.RequestFacts) bool { return m.Mode == core.ModeUnknown }},
		{"a generic auto tier", claudeCode2321(contractModel, `"service_tier":"auto",`), nil, func(m core.RequestFacts) bool { return m.Mode == core.ModeUnknown }},
	} {
		h := c.h
		if h == nil {
			h = nativeHeaders(messages, contractKey)
		}
		before := len(hooks.intercepts())
		sendIdentity(t, s, messages, c.body, h, false)
		records := hooks.intercepts()
		if len(records) != before+1 {
			t.Fatalf("%s: %d records", c.name, len(records)-before)
		}
		if m := records[before].mode; !c.check(m) {
			t.Fatalf("%s read as %+v", c.name, m)
		}
	}
}

// P3 on the host under test. One: authenticated service gives one key the same caller scope on
// every request, and a second key another; the scope is the host's versioned hash of the key alone
// (session.CallerScope), so a restart gives the same. Two and three: the association logic, fed only
// by what the host authenticated at interception, mints one selector per scope, and each session's
// lookup returns its own principal's, none once a second principal used it. Four: neither scope nor
// key reaches any surface or file the plugin writes, with the scope as the canary.
func TestP3ASelectorFollowsOneVerifiedPrincipal(t *testing.T) {
	t.Logf("CLIProxyAPI %s", proxyVersion(t))
	s, hooks := pluginServiceHooks(t, 0, nil)
	own, other := nativeHeaders(messages, contractKey), nativeHeaders(messages, secondContractKey)
	other.Set("X-Claude-Code-Session-Id", "other")
	sendIdentity(t, s, messages, mainClaude, own, false)
	sendIdentity(t, s, messages, mainClaude, other, false)
	sendIdentity(t, s, messages, mainClaude, own, false)
	records := hooks.intercepts()
	a, b := session.CallerScope(contractKey), session.CallerScope(secondContractKey)
	if len(records) != 3 || records[0].identity.Scope != a || records[2].identity.Scope != a || records[1].identity.Scope != b || a == b {
		t.Fatal("authenticated service did not give each key one scope of its own")
	}
	selectors := newSessionSelectors()
	feed := func(from int) {
		for _, x := range hooks.intercepts()[from:] {
			selectors.Seen(x.identity.Scope, x.identity.Root, time.Now())
		}
	}
	feed(0)
	own1, other1 := selectors.Session("claude:same"), selectors.Session("claude:other")
	if own1 == "" || other1 == "" || own1 == other1 || len(selectors.List()) != 2 {
		t.Fatal("each session's lookup did not give its own principal's selector")
	}
	if ok, _ := selectors.Match(own1, a); !ok {
		t.Fatal("a selector did not match its principal's next request")
	}
	if ok, _ := selectors.Match(own1, b); ok {
		t.Fatal("a selector matched another principal")
	}
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, secondContractKey), false)
	feed(3)
	if got := selectors.Session("claude:same"); got != "" {
		t.Fatal("a session two principals used still shows a selector")
	}

	// The canary: the scope, and the keys, appear nowhere the plugin serves or writes.
	storePass(&time.Time{})
	var surfaces []string
	for _, path := range []string{"/v0/management/quota-pilot/snapshot", "/v0/management/quota-pilot/usage",
		"/v0/management/quota-pilot/usage/session", "/v0/management/quota-pilot/timeline"} {
		_, body := resourceGet(t, path, nil, nil)
		surfaces = append(surfaces, string(body))
	}
	_, band := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", http.Header{"Authorization": {"Bearer " + contractKey}, "X-Band-Session": {"same"}}, nil)
	_, pool := resourceGet(t, "/v0/resource/plugins/quota-pilot/pool", http.Header{"Authorization": {"Bearer " + contractKey}}, nil)
	export, _ := json.Marshal(state.Export())
	listing, _ := json.Marshal(selectors.List())
	surfaces = append(surfaces, string(band), string(pool), string(export), string(listing), state.Build().LastError)
	home, _ := os.UserHomeDir()
	files := 0
	filepath.WalkDir(home, func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			raw, _ := os.ReadFile(path)
			surfaces = append(surfaces, string(raw))
			files++
		}
		return nil
	})
	if files == 0 {
		t.Fatal("the plugin wrote no file to check")
	}
	for _, surface := range surfaces {
		for _, canary := range []string{a, b, contractKey, secondContractKey} {
			if strings.Contains(surface, canary) {
				t.Fatal("a caller scope or a key reached a surface or a file")
			}
		}
	}
}
