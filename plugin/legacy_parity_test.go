package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// The 0.4.1 baseline, run by scripts/test_legacy_parity.py: this file compiles unchanged in the
// tagged v0.4.1 plugin and in this one, drives each only through the methods and resources the
// proxy calls, on the same made-up accounts in the same bubble of time, and with QP_PARITY_OUT
// writes what each answered for the script to compare. With QP_PARITY_CLIS it also runs the
// quota-pool commands named there against each plugin over loopback, with QP_PARITY_SKILL the
// skills' commands as well. Every account, key and figure is made up; nothing leaves this machine.

const parityKey = "sk-made-up-parity"

// parityScope is the caller scope the host derives from parityKey (sdk/cliproxy/session/identity.go
// CallerScope) and puts in every execution's metadata: sdk/api/handlers/handlers.go:330 on 8.0.66
// and 8.0.69, :422 on 8.1.23.
var parityScope = cliproxysession.CallerScope(parityKey)

// parityRecord collects what a build answered, by name, in the order asked.
type parityRecord struct {
	names []string
	got   map[string]any
}

func (r *parityRecord) put(name string, v any) {
	if r.got == nil {
		r.got = map[string]any{}
	}
	if _, dup := r.got[name]; !dup {
		r.names = append(r.names, name)
	}
	r.got[name] = v
}

// parityReply is a resource or management answer: its status and its body, as JSON when it is.
func parityReply(status int, body []byte) map[string]any {
	var doc any
	if json.Unmarshal(body, &doc) != nil {
		doc = string(body)
	}
	return map[string]any{"status": status, "body": doc}
}

// parityCall runs a plugin method and answers its result.
func parityCall(t *testing.T, method string, req any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	out, err := handleMethod(method, raw)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result"`
	}
	if json.Unmarshal(out, &env) != nil || !env.OK {
		t.Fatalf("%s: %s", method, out)
	}
	return env.Result
}

// paritySettings applies the plugin settings as the panel saves them, the four flat fields.
func paritySettings(t *testing.T, yaml string) {
	t.Helper()
	raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte(yaml)})
	if err := configure(raw); err != nil {
		t.Fatal(err)
	}
}

// parityHost wraps the made-up host: it answers each account's registered models, can fail the
// account list as a proxy mid-restart does, and counts every outbound read by account and host.
type parityHost struct {
	mu        sync.Mutex
	models    map[string][]string // by account id
	listFails bool
	reads     map[string]int // "auth index host" to count
}

func (p *parityHost) wrap(inner func(string, any) (json.RawMessage, error)) func(string, any) (json.RawMessage, error) {
	return func(method string, payload any) (json.RawMessage, error) {
		p.mu.Lock()
		switch method {
		case pluginabi.MethodHostAuthList:
			if p.listFails {
				p.mu.Unlock()
				return nil, errors.New("auth list unavailable")
			}
		case pluginabi.MethodHostHTTPDo:
			do, _ := payload.(map[string]any)
			target, _ := do["url"].(string)
			auth := ""
			if headers, ok := do["headers"].(map[string][]string); ok && len(headers["Authorization"]) > 0 {
				auth = strings.TrimPrefix(headers["Authorization"][0], "Bearer made-up-")
			}
			host := target
			if u, err := url.Parse(target); err == nil {
				host = u.Host
			}
			p.reads[auth+" "+host]++
		}
		p.mu.Unlock()
		if method == pluginabi.MethodHostAuthModels {
			out, err := inner(method, payload)
			var answer pluginapi.HostAuthModelsResponse
			if err != nil || json.Unmarshal(out, &answer) != nil {
				return out, err
			}
			p.mu.Lock()
			for i, c := range answer.Credentials {
				answer.Credentials[i].Models = p.models[c.ID]
			}
			p.mu.Unlock()
			return json.Marshal(answer)
		}
		return inner(method, payload)
	}
}

func (p *parityHost) takeReads() map[string]int {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.reads
	p.reads = map[string]int{}
	return out
}

// claudeParity is a Claude usage answer as the provider gives it: the 5-hour and weekly percents
// used, null for the model weeks the account lacks, and the scoped list with Fable's own week when
// fable is not negative.
func claudeParity(fiveUsed, weekUsed, fable int, five, week time.Duration) func() (int, string) {
	return func() (int, string) {
		now := time.Now().UTC()
		body := fmt.Sprintf(`{"five_hour":{"utilization":%d,"resets_at":%q},"seven_day":{"utilization":%d,"resets_at":%q},"seven_day_opus":null,"seven_day_sonnet":null`,
			fiveUsed, now.Add(five).Format(time.RFC3339), weekUsed, now.Add(week).Format(time.RFC3339))
		limits := ""
		if fable >= 0 {
			limits = fmt.Sprintf(`{"kind":"weekly_scoped","percent":%d,"resets_at":%q,"scope":{"model":{"display_name":"Fable"}}}`,
				fable, now.Add(week).Format(time.RFC3339))
		}
		return http.StatusOK, body + `,"limits":[` + limits + "]}"
	}
}

// claudeKeysLeftOut is a Claude usage answer that names only the 5-hour and weekly windows: 0.4.1
// took every window it leaves out as one the account lacks; since 5546b1c only a null key or the
// scoped list says so (README, "A missing window is unknown unless absent names it").
func claudeKeysLeftOut() (int, string) {
	now := time.Now().UTC()
	return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":20,"resets_at":%q},"seven_day":{"utilization":20,"resets_at":%q}}`,
		now.Add(time.Hour).Format(time.RFC3339), now.Add(6*24*time.Hour).Format(time.RFC3339))
}

// codexParity is a Codex usage answer with a 5-hour and a weekly window and a credit balance.
func codexParity(fiveUsed, weekUsed int) func() (int, string) {
	return func() (int, string) {
		now := time.Now()
		return http.StatusOK, fmt.Sprintf(`{"plan_type":"plus","rate_limit":{"primary_window":{"used_percent":%d,"limit_window_seconds":18000,"reset_at":%d},"secondary_window":{"used_percent":%d,"limit_window_seconds":604800,"reset_at":%d}},"credits":{"balance":"12.5","unlimited":false}}`,
			fiveUsed, now.Add(2*time.Hour).Unix(), weekUsed, now.Add(4*24*time.Hour).Unix())
	}
}

// parityPool asks /pool as an agent with the accepted key does; key=none in the query asks with
// no key at all.
func parityPool(rec *parityRecord, name string, query url.Values) {
	h := http.Header{"Authorization": {"Bearer " + parityKey}}
	if query.Get("key") == "none" {
		h, query = http.Header{}, url.Values{}
	}
	status, body := resourceGetQuiet("/v0/resource/plugins/quota-pilot/pool", h, query)
	rec.put(name, parityReply(status, body))
}

func parityBand(rec *parityRecord, name, session, model string) {
	h := http.Header{"Authorization": {"Bearer " + parityKey}, "X-Band-Session": {session}, "X-Band-Model": {model}}
	status, body := resourceGetQuiet("/v0/resource/plugins/quota-pilot/band", h, nil)
	rec.put(name, parityReply(status, body))
}

// resourceGetQuiet is resourceGet without a test to fail: the record says what came back.
func resourceGetQuiet(path string, h http.Header, query url.Values) (int, []byte) {
	request, _ := json.Marshal(map[string]any{"Method": http.MethodGet, "Path": path, "Headers": h, "Query": query})
	out, err := handleMethod(pluginabi.MethodManagementHandle, request)
	var reply struct {
		Result struct {
			StatusCode int
			Body       []byte
		}
	}
	if err != nil || json.Unmarshal(out, &reply) != nil {
		return 0, []byte(fmt.Sprint(err))
	}
	return reply.Result.StatusCode, reply.Result.Body
}

// paritySessionDoc is the part of a /session answer S4 holds a build to.
type paritySessionDoc struct {
	Reason  string `json:"reason"`
	Session *struct {
		ID         string `json:"id"`
		Generation uint64 `json:"generation"`
		AuthID     string `json:"auth_id"`
		Takeover   string `json:"takeover"`
	} `json:"session"`
	Ack *struct {
		Status string `json:"status"`
	} `json:"ack"`
}

// paritySession asks /session for claude:legacy with key, sending command when set, and answers
// the document, nil where the build has no session resource.
func paritySession(t *testing.T, rec *parityRecord, name, key, command string) *paritySessionDoc {
	t.Helper()
	h := http.Header{"Authorization": {"Bearer " + key}, "X-Quota-Session": {"claude:legacy"}}
	if command != "" {
		h.Set("X-Quota-Session-Command", command)
	}
	status, body := resourceGetQuiet("/v0/resource/plugins/quota-pilot/session", h, nil)
	rec.put(name, parityReply(status, body))
	if status == http.StatusNotFound {
		return nil
	}
	var doc paritySessionDoc
	if status != http.StatusOK || json.Unmarshal(body, &doc) != nil {
		t.Errorf("%s: %d %s", name, status, body)
		return nil
	}
	return &doc
}

func parityPick(t *testing.T, rec *parityRecord, name, provider, model, session string, ids ...string) string {
	t.Helper()
	req := pluginapi.SchedulerPickRequest{Provider: provider, Providers: []string{provider}, Model: model}
	for _, id := range ids {
		req.Candidates = append(req.Candidates, pluginapi.SchedulerAuthCandidate{ID: id, Provider: provider})
	}
	// The pick carries the execution's metadata (sdk/cliproxy/auth/conductor_selection.go:1240).
	req.Options.Metadata = map[string]any{"canonical_session_id": session, "caller_scope": parityScope}
	var got pluginapi.SchedulerPickResponse
	if err := json.Unmarshal(parityCall(t, pluginabi.MethodSchedulerPick, req), &got); err != nil {
		t.Fatal(err)
	}
	rec.put(name, got)
	return got.AuthID
}

// parityProxy serves the plugin's resources over loopback as the proxy hands them on, noting each
// path a command asks.
type parityProxy struct {
	mu    sync.Mutex
	paths []string
}

func (p *parityProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	p.paths = append(p.paths, r.URL.Path)
	p.mu.Unlock()
	status, body := resourceGetQuiet(r.URL.Path, r.Header, r.URL.Query())
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// parityCommands are the quota-pool calls compared: the skill's weekly decision, as 0.4.1 and this
// build's skills give it, the schema 2 window and the session read this build adds, and usage
// errors. A trailing "--key x" is not passed on: that call sends the unaccepted key sk-made-up-x.
var parityCommands = map[string][]string{
	"weekly":          {"--model", "claude-opus-5-5", "--floor", "25"},
	"weekly-two":      {"--model", "gpt-6-sol", "--model", "gpt-6.3-astra", "--floor", "25"},
	"weekly-unknown":  {"--model", "claude-unknown-9", "--floor", "25"},
	"figures":         {},
	"floor-no-model":  {"--floor", "25"},
	"v2-month":        {"--schema-version", "2", "--model", "gpt-6-sol", "--window", "30d", "--floor", "25"},
	"v2-week":         {"--schema-version", "2", "--model", "claude-opus-5-5", "--window", "7d", "--floor", "25"},
	"v2-bad-window":   {"--schema-version", "2", "--model", "gpt-6-sol", "--window", "168h"},
	"session":         {"--session", "claude:s1"},
	"wrong-key-week":  {"--model", "claude-opus-5-5", "--floor", "25", "--key", "other"},
	"wrong-key-month": {"--schema-version", "2", "--model", "gpt-6-sol", "--window", "30d", "--key", "other"},
}

func parityCLI(t *testing.T, rec *parityRecord, clis map[string]string) {
	proxy := &parityProxy{}
	server := httptest.NewServer(proxy)
	defer server.Close()
	commands := maps.Clone(parityCommands)
	if raw := os.Getenv("QP_PARITY_SKILL"); raw != "" {
		var skill map[string][]string
		if err := json.Unmarshal([]byte(raw), &skill); err != nil {
			t.Fatal(err)
		}
		for span, args := range skill {
			commands["skill "+span] = args
		}
	}
	for _, cli := range slices.Sorted(maps.Keys(clis)) {
		script := clis[cli]
		for _, name := range slices.Sorted(maps.Keys(commands)) {
			args := commands[name]
			key := parityKey
			if len(args) >= 2 && args[len(args)-2] == "--key" {
				key, args = "sk-made-up-"+args[len(args)-1], args[:len(args)-2]
			}
			cmd := exec.Command("bash", append([]string{script}, args...)...)
			cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir(), "QUOTA_POOL_URL=" + server.URL, "QUOTA_POOL_KEY=" + key}
			var out, errOut bytes.Buffer
			cmd.Stdout, cmd.Stderr = &out, &errOut
			proxy.mu.Lock()
			proxy.paths = nil
			proxy.mu.Unlock()
			err := cmd.Run()
			var exit *exec.ExitError
			if err != nil && !errors.As(err, &exit) {
				t.Fatal(err)
			}
			proxy.mu.Lock()
			paths := proxy.paths
			proxy.mu.Unlock()
			rec.put("cli "+cli+" "+name, map[string]any{"exit": cmd.ProcessState.ExitCode(), "stdout": out.String(), "stderr": errOut.String(), "paths": paths})
		}
	}
}

func parityWrite(t *testing.T, rec *parityRecord) {
	t.Helper()
	path := os.Getenv("QP_PARITY_OUT")
	if path == "" {
		return
	}
	ordered := make([]map[string]any, 0, len(rec.names))
	for _, n := range rec.names {
		ordered = append(ordered, map[string]any{"name": n, "got": rec.got[n]})
	}
	raw, err := json.MarshalIndent(ordered, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestLegacyParity drives an unconverted installation: the four flat settings, the pool and band
// resources, new-session picks, the first turn a session names by its header alone, a missing and
// changed account list, and the quota-pool commands. The checks here hold for 0.4.1 and for this
// build alike; the script compares everything else between the two.
func TestLegacyParity(t *testing.T) {
	rec := &parityRecord{}
	// The weekly projection: two Claude and two Codex accounts read three times six hours apart,
	// their weeks falling at different paces, as the panel's chart and forecast take them.
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "made-up-claude-0.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "made-up-claude-c.json", AuthIndex: "3", Provider: "claude", Email: "bea@example.com"},
			{ID: "made-up-codex-w.json", AuthIndex: "5", Provider: "codex", Email: "xia@example.com"},
			{ID: "made-up-codex-y.json", AuthIndex: "6", Provider: "codex", Email: "yan@example.com"},
		}
		ph := &parityHost{reads: map[string]int{}, models: map[string][]string{
			"made-up-claude-0.json": {"claude-opus-5-5"}, "made-up-claude-c.json": {"claude-opus-5-5"}, "made-up-codex-w.json": {"gpt-6-sol"}, "made-up-codex-y.json": {"gpt-6-sol"},
		}}
		callHost = ph.wrap(h.call)
		start := time.Now()
		for i, used := range []int{20, 35, 50} {
			left := time.Until(start.Add(4 * 24 * time.Hour))
			h.usage = map[string]func() (int, string){
				"made-up-claude-0.json": claudeParity(10, used, -1, 3*time.Hour, left),
				"made-up-claude-c.json": claudeParity(10, used/2, -1, 3*time.Hour, left+24*time.Hour),
				"made-up-codex-w.json":  codexParity(10, used),
				"made-up-codex-y.json":  codexParity(10, used+30),
			}
			pollOnce(t.Context(), 0, false)
			readServed()
			appendLines(state.TakeLog())
			if i < 2 {
				time.Sleep(6 * time.Hour)
			}
		}
		for _, r := range []string{"7d", "24h"} {
			status, body := resourceGetQuiet("/v0/management/quota-pilot/timeline", nil, url.Values{"range": {r}})
			rec.put("timeline "+r, parityReply(status, body))
		}
		rec.put("timeline reads", ph.takeReads())
	})

	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		const opus, fable = "claude-opus-5-5", "claude-fable-5-2"
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "made-up-claude-0.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			// The same sign-in twice, as two credential files.
			{ID: "made-up-claude-b.json", AuthIndex: "2", Provider: "claude", Email: "ada@example.com"},
			{ID: "made-up-claude-c.json", AuthIndex: "3", Provider: "claude", Email: "bea@example.com"},
			{ID: "made-up-claude-d.json", AuthIndex: "4", Provider: "claude", Email: "cy@example.com", Disabled: true},
			{ID: "made-up-codex-w.json", AuthIndex: "5", Provider: "codex", Email: "xia@example.com"},
			// Registered for Sol alone.
			{ID: "made-up-codex-y.json", AuthIndex: "6", Provider: "codex", Email: "yan@example.com"},
			// Google: observed, never read or picked.
			{ID: "made-up-gemini-g.json", AuthIndex: "7", Provider: "gemini", Email: "gem@example.com"},
			{ID: "made-up-claude-e.json", AuthIndex: "8", Provider: "claude", Email: "eve@example.com"},
		}
		gemini := func() (int, string) { return http.StatusOK, `{}` }
		h.usage = map[string]func() (int, string){
			"made-up-claude-0.json": claudeParity(10, 30, -1, 3*time.Hour, 5*24*time.Hour),
			"made-up-claude-b.json": claudeParity(10, 30, -1, 3*time.Hour, 5*24*time.Hour),
			"made-up-claude-c.json": claudeParity(90, 50, -1, 4*time.Hour, 2*24*time.Hour),
			"made-up-claude-d.json": claudeParity(0, 0, -1, 5*time.Hour, 6*24*time.Hour),
			"made-up-codex-w.json":  codexParity(10, 30),
			"made-up-codex-y.json":  codexParity(20, 60),
			"made-up-gemini-g.json": gemini,
			"made-up-claude-e.json": claudeKeysLeftOut,
		}
		ph := &parityHost{reads: map[string]int{}, models: map[string][]string{
			"made-up-claude-0.json": {opus, fable}, "made-up-claude-b.json": {opus, fable}, "made-up-claude-c.json": {opus, fable}, "made-up-claude-d.json": {opus, fable},
			"made-up-codex-w.json": {"gpt-6-sol", "gpt-6.3-astra"}, "made-up-codex-y.json": {"gpt-6-sol"}, "made-up-gemini-g.json": {"gemini-3-pro"},
			"made-up-claude-e.json": {opus, fable},
		}}
		callHost = ph.wrap(h.call)
		acceptKey(parityKey)

		// The panel's four controls, unconfigured, as the host registers them.
		paritySettings(t, "")
		rec.put("register", registration())

		// Every account read once, then the pool and the band as agents and the band ask.
		pollOnce(t.Context(), 0, false)
		readServed()
		rec.put("reads first poll", ph.takeReads())
		pools := map[string]url.Values{
			"pool figures":       {},
			"pool opus floor":    {"model": {opus}, "floor": {"25"}},
			"pool fable floor":   {"model": {fable}, "floor": {"25"}},
			"pool codex two":     {"model": {"gpt-6-sol", "gpt-6.3-astra"}, "floor": {"25"}},
			"pool unknown":       {"model": {"claude-unknown-9"}, "floor": {"25"}},
			"pool gemini":        {"model": {"gemini-3-pro"}, "floor": {"25"}},
			"pool no floor":      {"model": {opus}},
			"pool floor alone":   {"floor": {"25"}},
			"pool floor bad":     {"model": {opus}, "floor": {"101"}},
			"pool floor twice":   {"model": {opus}, "floor": {"25", "30"}},
			"pool unaccepted":    {"key": {"none"}},
			"pool floor 100":     {"model": {opus}, "floor": {"100"}},
			"pool floor decimal": {"model": {opus}, "floor": {"69.99"}},
		}
		for _, name := range slices.Sorted(maps.Keys(pools)) {
			parityPool(rec, name, pools[name])
		}
		rec.put("reads pools", ph.takeReads())
		parityBand(rec, "band opus", "s1", opus)
		parityPick(t, rec, "pick opus", "claude", opus, "p1", "made-up-claude-0.json", "made-up-claude-b.json", "made-up-claude-c.json", "made-up-claude-d.json")
		parityPick(t, rec, "pick sol", "codex", "gpt-6-sol", "p2", "made-up-codex-w.json", "made-up-codex-y.json")
		parityPick(t, rec, "pick astra", "codex", "gpt-6.3-astra", "p3", "made-up-codex-w.json", "made-up-codex-y.json")

		// Each of the four controls on its own, as the panel saves it.
		paritySettings(t, "min_five_hour_left_percent: 95\n")
		rec.put("register floor 95", registration())
		parityPick(t, rec, "pick opus floor 95", "claude", opus, "p4", "made-up-claude-0.json", "made-up-claude-b.json", "made-up-claude-c.json")
		paritySettings(t, "min_five_hour_left_percent: 5\n")
		parityPick(t, rec, "pick opus floor 5", "claude", opus, "p5", "made-up-claude-0.json", "made-up-claude-c.json")
		paritySettings(t, "context_lengths: {claude-opus-5-5: 400000}\n")
		parityBand(rec, "band context", "s1", opus)
		paritySettings(t, "fallback_map: {claude: codex:gpt-6-sol}\n")
		parityBand(rec, "band fallback", "s1", opus)
		// 25 minutes on, past twice the default interval and short of twice 60: a /pool call reads
		// what is due by the interval set, and nothing more within the minute after.
		paritySettings(t, "idle_poll_minutes: 60\n")
		time.Sleep(25 * time.Minute)
		parityPool(rec, "pool idle 60", url.Values{"model": {opus}, "floor": {"25"}})
		rec.put("reads idle 60", ph.takeReads())
		paritySettings(t, "")
		time.Sleep(2 * time.Minute)
		parityPool(rec, "pool idle default", url.Values{"model": {opus}, "floor": {"25"}})
		rec.put("reads idle default", ph.takeReads())

		// A proxy that cannot list its accounts, then one that lost an account.
		ph.mu.Lock()
		ph.listFails = true
		ph.mu.Unlock()
		parityPool(rec, "pool list fails", url.Values{"model": {opus}, "floor": {"25"}})
		ph.mu.Lock()
		ph.listFails = false
		ph.mu.Unlock()
		h.mu.Lock()
		h.files = append(h.files[:2], h.files[3:]...)
		h.mu.Unlock()
		time.Sleep(2 * time.Minute)
		parityPool(rec, "pool account removed", url.Values{"model": {opus}, "floor": {"25"}})
		parityPick(t, rec, "pick opus removed", "claude", opus, "p6", "made-up-claude-0.json", "made-up-claude-b.json")
		rec.put("reads list changes", ph.takeReads())

		// The quota-pool commands, each build's and 0.4.1's, against this plugin.
		if raw := os.Getenv("QP_PARITY_CLIS"); raw != "" {
			var clis map[string]string
			if err := json.Unmarshal([]byte(raw), &clis); err != nil {
				t.Fatal(err)
			}
			parityCLI(t, rec, clis)
		}

		for name, want := range map[string]string{"pool opus floor": "enough", "pool unknown": "unmeasured", "pool gemini": "not_pooled"} {
			body, _ := rec.got[name].(map[string]any)["body"].(map[string]any)
			models, _ := body["models"].([]any)
			if len(models) != 1 || models[0].(map[string]any)["verdict"] != want {
				t.Errorf("%s: %v, want %s", name, rec.got[name], want)
			}
		}
		if got := rec.got["pool floor alone"].(map[string]any); got["status"] != http.StatusBadRequest {
			t.Errorf("a floor without a model: %v", got)
		}
		for _, name := range []string{"reads first poll", "reads pools", "reads idle 60", "reads idle default", "reads list changes"} {
			for key, n := range rec.got[name].(map[string]int) {
				if strings.HasPrefix(key, "7 ") {
					t.Errorf("%s: the Google sign-in was read %d times at %s", name, n, key)
				}
			}
		}
	})

	// S4. An unconverted installation keeps the 0.4.1 replacement of a first turn named by its
	// session header alone: Fable used up on every account runs on Opus, by the flat map.
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		const opus, fable = "claude-opus-5-5", "claude-fable-5-2"
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "made-up-claude-0.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "made-up-claude-c.json", AuthIndex: "3", Provider: "claude", Email: "bea@example.com"},
		}
		h.usage = map[string]func() (int, string){
			"made-up-claude-0.json": claudeParity(10, 30, 100, 3*time.Hour, 2*24*time.Hour),
			"made-up-claude-c.json": claudeParity(10, 40, 100, 3*time.Hour, 3*24*time.Hour),
		}
		ph := &parityHost{reads: map[string]int{}, models: map[string][]string{"made-up-claude-0.json": {opus, fable}, "made-up-claude-c.json": {opus, fable}}}
		callHost = ph.wrap(h.call)
		acceptKey(parityKey)
		paritySettings(t, "fallback_map: {claude-fable: claude-opus-5-5}\n")
		pollOnce(t.Context(), 0, false)
		readServed()
		turn := `{"model":"` + fable + `","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"demo","input_schema":{"type":"object"}}]}`
		headers := http.Header{"X-Claude-Code-Session-Id": {"legacy"}}
		// What 8.0.66, 8.0.69 and 8.1.23 send for the turn: the route's metadata
		// (sdk/api/handlers/handlers_routing.go:372-380 on 8.0.x, :431-440 on 8.1.23) and the
		// intercept's caller scope, trace and metadata (handlers_interceptors.go:498-509 on 8.0.x,
		// :746-757 on 8.1.23), from requestExecutionMetadata (handlers.go:288-330 on 8.0.x).
		meta := map[string]any{"request_path": "/v1/messages", "caller_scope": parityScope, "requested_model": fable}
		var routed pluginapi.ModelRouteResponse
		if err := json.Unmarshal(parityCall(t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{SourceFormat: "claude",
			RequestedModel: fable, AvailableProviders: []string{"claude", "codex"}, Headers: headers, Body: []byte(turn), Metadata: meta}), &routed); err != nil {
			t.Fatal(err)
		}
		rec.put("s4 route", routed)
		if !routed.Handled || routed.Target != "claude" || routed.TargetModel != opus {
			t.Errorf("the header-only first turn is not replaced by the flat map on its own provider: %+v", routed)
		}
		var intercepted pluginapi.RequestInterceptResponse
		if err := json.Unmarshal(parityCall(t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{RequestID: "s4-turn",
			TraceID: "5e55104a", SourceFormat: "claude", Model: routed.TargetModel, RequestedModel: fable, Headers: headers, Body: []byte(turn),
			CallerScope: parityScope, Metadata: meta}), &intercepted); err != nil {
			t.Fatal(err)
		}
		rec.put("s4 intercept", intercepted)
		served := parityPick(t, rec, "s4 pick", "claude", opus, "claude:legacy", "made-up-claude-0.json", "made-up-claude-c.json")
		parityBand(rec, "s4 band", "legacy", fable)
		// The turn succeeds under the key that sent it, as the proxy reports it.
		parityCall(t, pluginabi.MethodUsageHandle, pluginapi.UsageRecord{RequestID: "s4-turn", TraceID: "5e55104a", Provider: "claude",
			Model: opus, APIKey: parityKey, IsNativeKey: true, SessionID: "claude:legacy", AuthID: served, RequestedAt: time.Now()})
		// The session resource, where there is one, gives the session to the caller scope that was
		// served (docs/route-identity.md, "Legacy mode"), and nothing to another accepted key that
		// sends the same session headers: no reading and no switch.
		const other = "sk-made-up-parity-other"
		acceptKey(other)
		owned := paritySession(t, rec, "s4 session", parityKey, "")
		switched := `{"command_id":"s4-other","action":"switch","account":"","generation":0}`
		if owned != nil {
			if owned.Session == nil || owned.Session.ID != "claude:legacy" || owned.Reason != "" || owned.Session.Takeover == "" ||
				owned.Session.Takeover == owned.Session.AuthID {
				t.Fatalf("the served caller scope does not own its session: %+v", owned)
			}
			switched = fmt.Sprintf(`{"command_id":"s4-other","action":"switch","account":%q,"generation":%d}`, owned.Session.Takeover, owned.Session.Generation)
		}
		refused := paritySession(t, rec, "s4 session other", other, switched)
		again := paritySession(t, rec, "s4 session after", parityKey, "")
		if owned != nil {
			if refused == nil || refused.Session != nil || refused.Reason != "not_owned" || refused.Ack == nil || refused.Ack.Status != "rejected" {
				t.Errorf("the session headers granted another key the session: %+v", refused)
			}
			if again == nil || again.Session == nil || *again.Session != *owned.Session {
				t.Errorf("another key's switch moved the session: %+v, was %+v", again, owned)
			}
		}
		rec.put("s4 reads", ph.takeReads())
	})
	parityWrite(t, rec)
}
