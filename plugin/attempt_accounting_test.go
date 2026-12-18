package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// Attempt accounting, through the plugin's own entry points: the host's interceptions and usage
// records in, the usage report and the files on disk out. Accounts, keys, sessions and records are
// all synthetic.

const (
	attemptKey    = "attempt-owner-key"
	attemptPrompt = "synthetic-prompt-text"
	attemptError  = "synthetic-upstream-error-text: unexpected EOF"
	attemptHeader = "synthetic-response-header-value"
	attemptTarget = "gpt-6.1-sol"
)

type attemptTokens struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cache_read"`
	CacheWrite int64 `json:"cache_write"`
	Reasoning  int64 `json:"reasoning"`
	Tool       int64 `json:"tool"`
}

// attemptPath is one line of the report's attempts: who asked for what, and what served it.
type attemptPath struct {
	Client            string        `json:"client"`
	RequestedProvider string        `json:"requested_provider"`
	RequestedModel    string        `json:"requested_model"`
	Provider          string        `json:"provider"`
	Model             string        `json:"model"`
	Route             string        `json:"route"`
	Attempts          int           `json:"attempts"`
	Failed            int           `json:"failed"`
	Tokens            attemptTokens `json:"tokens"`
}

type attemptReport struct {
	Composition struct {
		Requests int           `json:"requests"`
		Tokens   attemptTokens `json:"tokens"`
	} `json:"composition"`
	Attempts struct {
		Total   int            `json:"total"`
		Failed  int            `json:"failed"`
		Reasons map[string]int `json:"reasons"`
		Paths   []attemptPath  `json:"paths"`
	} `json:"attempts"`
	Projects []struct {
		Tokens attemptTokens `json:"tokens"`
	} `json:"projects"`
}

// attemptHost is the plugin on an empty home, holding two synthetic accounts whose last reading
// reports the weekly window it returns the reset of.
func attemptHost(t *testing.T) time.Time {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	resetNamed()
	saved := state
	state = core.New("boot", nil)
	t.Cleanup(func() {
		state = saved
		resetLogIndex()
		resetNamed()
	})
	state.UpdateInventory([]core.CredInfo{{ID: "claude-a", Provider: "claude"}, {ID: "codex-b", Provider: "codex"}})
	now := time.Now()
	manualWeek(t, now, "claude-a", "claude", 0.5)
	manualWeek(t, now, "codex-b", "codex", 0.7)
	state.UpdateRegistry([]core.Registered{{ID: "codex-b", Models: []string{attemptTarget}}})
	return now.Add(time.Hour)
}

// attemptLines are the lines of the usage log as its files hold them, with their text.
func attemptLines(t *testing.T) ([]map[string]any, string) {
	t.Helper()
	files, _ := filepath.Glob(filepath.Join(usageDir(), "*.jsonl"))
	var lines []map[string]any
	text := ""
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		text += string(raw)
		for _, row := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			var line map[string]any
			if err := json.Unmarshal([]byte(row), &line); err != nil {
				t.Fatalf("unreadable line %q", row)
			}
			lines = append(lines, line)
		}
	}
	if len(lines) == 0 {
		t.Fatal("no usage log was written")
	}
	return lines, text
}

// arrive is a request of session s1 reaching the proxy: the host routes it, then names its trace.
func arrive(t *testing.T, trace, requested, wantModel string) {
	t.Helper()
	h := http.Header{"X-Claude-Code-Session-Id": {"s1"}}
	body := []byte(`{"tools":[{"name":"Read"}],"messages":[{"role":"user","content":"` + attemptPrompt + `"}]}`)
	route := manualCall[pluginapi.ModelRouteResponse](t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{
		RequestedModel: requested, Headers: h, Body: body, AvailableProviders: []string{"claude", "codex"},
	})
	model := requested
	if route.Handled {
		model = route.TargetModel
	}
	if model != wantModel {
		t.Fatalf("request for %s runs %s, want %s", requested, model, wantModel)
	}
	stop := manualCall[pluginapi.RequestInterceptResponse](t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{
		TraceID: trace, SourceFormat: "claude", Model: model, RequestedModel: requested, Headers: h, Body: body,
	})
	if stop.Terminate {
		t.Fatalf("request for %s was stopped: %s", requested, stop.ResponseBody)
	}
}

// deliver hands the plugin one usage record, as the host does after an attempt.
func deliver(t *testing.T, r pluginapi.UsageRecord) {
	t.Helper()
	r.APIKey, r.IsNativeKey = attemptKey, true
	r.ResponseHeaders = http.Header{"X-Synthetic": {attemptHeader}}
	if r.Failed {
		r.Failure.Body = attemptError
	}
	if _, err := handleMethod(pluginabi.MethodUsageHandle, mustJSON(t, r)); err != nil {
		t.Fatal(err)
	}
}

func attemptUsage(t *testing.T, path string, query url.Values) (attemptReport, string) {
	t.Helper()
	query.Set("range", "7d")
	query.Set("account", "all")
	query.Set("tz", "UTC")
	status, body := resourceGet(t, "/v0/management/quota-pilot"+path, nil, query)
	var doc attemptReport
	if status != http.StatusOK || json.Unmarshal(body, &doc) != nil {
		t.Fatalf("%s = %d: %s", path, status, body)
	}
	return doc, string(body)
}

// The host hands over each attempt's record at least once, and a tool's own tokens as a record
// beside its attempt's. A session's requests may be routed to another provider, fail before they
// run a token, or break off after some. The report counts each attempt once, on the provider and
// model that served it with the request it came from alongside, and keeps how attempts ended apart
// from the tokens they ran. Input, output, cache reads and cache writes add up to every token;
// reasoning is the part of the output spent reasoning, and tool the part a tool's own model ran.
func TestEachAttemptIsCountedOnceOnWhatServedIt(t *testing.T) {
	week := attemptHost(t)
	const opus = "claude-opus-5-5"
	at := time.Now().Add(-30 * time.Minute)
	record := func(id, trace, provider, model, account string, second int) pluginapi.UsageRecord {
		return pluginapi.UsageRecord{RequestID: id, TraceID: trace, Provider: provider, Model: model, Alias: model,
			ResponseModel: model, AuthID: account, SessionID: "claude:s1", RequestedAt: at.Add(time.Duration(second) * time.Second)}
	}

	// The session's first turn, on Claude. The host delivers its record twice.
	arrive(t, "trace-1", opus, opus)
	first := record("exec-1", "trace-1", "claude", opus, "claude-a", 1)
	first.Detail = pluginapi.UsageDetail{InputTokens: 100, CacheReadTokens: 1000, CacheCreationTokens: 50, OutputTokens: 400, ReasoningTokens: 150}
	deliver(t, first)
	deliver(t, first)

	// A stream that broke off after it ran tokens.
	arrive(t, "trace-2", opus, opus)
	broken := record("exec-2", "trace-2", "claude", opus, "claude-a", 2)
	broken.Stream, broken.Failed = true, true
	broken.Detail = pluginapi.UsageDetail{InputTokens: 10, OutputTokens: 20}
	deliver(t, broken)

	// The owner routes the session to Codex: its next request for the Claude model runs there. The
	// first attempt fails before a token, the second answers, and its image tool reports its own
	// model's tokens in a record of its own.
	created := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	manualRead(t, attemptKey, map[string]string{"command_id": "use", "session": "s1", "boot_id": "boot", "created_at": created,
		"action": "route", "provider": "codex", "model": attemptTarget}, 200)
	arrive(t, "trace-3", opus, attemptTarget)
	refused := record("exec-3", "trace-3", "codex", attemptTarget, "codex-b", 3)
	refused.Alias, refused.ResponseModel, refused.Failed, refused.Failure.StatusCode = opus, "", true, 503
	deliver(t, refused)
	answered := record("exec-4", "trace-3", "codex", attemptTarget, "codex-b", 4)
	answered.Alias, answered.Stream = opus, true
	answered.Detail = pluginapi.UsageDetail{InputTokens: 5000, CachedTokens: 4000, CacheReadTokens: 4000, OutputTokens: 700, ReasoningTokens: 300}
	deliver(t, answered)
	tool := record("exec-5", "trace-3", "codex", "gpt-image-2", "codex-b", 4)
	tool.Alias, tool.ResponseModel, tool.Stream = opus, "", true
	tool.Detail = pluginapi.UsageDetail{InputTokens: 200, OutputTokens: 1000}
	deliver(t, tool)

	// Another client's requests to a provider the plugin does not route: no interception names
	// them. One fails before a token; one answers, its reasoning counted apart from its output.
	failed := pluginapi.UsageRecord{RequestID: "exec-6", TraceID: "trace-4", Provider: "gemini", Model: "gemini-3-pro",
		AuthID: "gemini-c", RequestedAt: at.Add(5 * time.Second), Failed: true}
	failed.Failure.StatusCode = 500
	deliver(t, failed)
	thought := pluginapi.UsageRecord{RequestID: "exec-7", TraceID: "trace-5", Provider: "gemini", Model: "gemini-3-pro",
		AuthID: "gemini-c", RequestedAt: at.Add(6 * time.Second)}
	thought.Detail = pluginapi.UsageDetail{InputTokens: 300, CachedTokens: 100, CacheReadTokens: 100, OutputTokens: 50, ReasoningTokens: 80}
	deliver(t, thought)

	// The host turned a request away itself: no account tried it, so it is no attempt.
	turned := pluginapi.UsageRecord{RequestID: "exec-8", TraceID: "trace-6", Provider: "claude", Model: opus,
		SessionID: "claude:s1", RequestedAt: at.Add(7 * time.Second), Failed: true}
	turned.Failure.StatusCode = 429
	deliver(t, turned)

	var pass time.Time
	storePass(&pass)

	check := func(name string, doc attemptReport, requests, attempts, failed int, reasons map[string]int, want attemptTokens) {
		t.Helper()
		if doc.Composition.Requests != requests || doc.Composition.Tokens != want {
			t.Errorf("%s: %d requests ran %+v, want %d and %+v", name, doc.Composition.Requests, doc.Composition.Tokens, requests, want)
		}
		if doc.Attempts.Total != attempts || doc.Attempts.Failed != failed || !equalCounts(doc.Attempts.Reasons, reasons) {
			t.Errorf("%s: attempts %d, failed %d, by %v; want %d, %d, %v", name, doc.Attempts.Total, doc.Attempts.Failed, doc.Attempts.Reasons, attempts, failed, reasons)
		}
		// What served an attempt and what its tokens were are told apart, and nothing is counted twice.
		sum, n, bad := attemptTokens{}, 0, 0
		for _, p := range doc.Attempts.Paths {
			n, bad = n+p.Attempts, bad+p.Failed
			sum.Input, sum.Output, sum.CacheRead = sum.Input+p.Tokens.Input, sum.Output+p.Tokens.Output, sum.CacheRead+p.Tokens.CacheRead
			sum.CacheWrite, sum.Reasoning, sum.Tool = sum.CacheWrite+p.Tokens.CacheWrite, sum.Reasoning+p.Tokens.Reasoning, sum.Tool+p.Tokens.Tool
		}
		if n != attempts || bad != failed || sum != want {
			t.Errorf("%s: the paths add up to %d attempts, %d failed, %+v", name, n, bad, sum)
		}
	}

	doc, body := attemptUsage(t, "/usage", url.Values{})
	rangeTokens := attemptTokens{Input: 1510, Output: 2250, CacheRead: 5100, CacheWrite: 50, Reasoning: 530, Tool: 1200}
	check("the range", doc, 4, 6, 3, map[string]int{"connection": 1, "server": 2}, rangeTokens)
	// Every request of the range falls in one project, which sums its sessions' tokens of every kind.
	if len(doc.Projects) != 1 || doc.Projects[0].Tokens != rangeTokens {
		t.Errorf("projects = %+v, want one that ran %+v", doc.Projects, rangeTokens)
	}
	wantPaths := []attemptPath{
		{Client: "claude", RequestedProvider: "claude", RequestedModel: opus, Provider: "claude", Model: opus, Route: "none",
			Attempts: 2, Failed: 1, Tokens: attemptTokens{Input: 110, Output: 420, CacheRead: 1000, CacheWrite: 50, Reasoning: 150}},
		{Client: "claude", RequestedProvider: "claude", RequestedModel: opus, Provider: "codex", Model: attemptTarget, Route: "user",
			Attempts: 2, Failed: 1, Tokens: attemptTokens{Input: 1200, Output: 1700, CacheRead: 4000, Reasoning: 300, Tool: 1200}},
		{Provider: "gemini", Model: "gemini-3-pro", Attempts: 2, Failed: 1,
			Tokens: attemptTokens{Input: 200, Output: 130, CacheRead: 100, Reasoning: 80}},
	}
	if len(doc.Attempts.Paths) != len(wantPaths) {
		t.Fatalf("paths = %+v", doc.Attempts.Paths)
	}
	for i, want := range wantPaths {
		if doc.Attempts.Paths[i] != want {
			t.Errorf("path %d = %+v, want %+v", i, doc.Attempts.Paths[i], want)
		}
	}

	session, sessionBody := attemptUsage(t, "/usage/session", url.Values{"id": {"s1"}})
	check("the session", session, 3, 4, 2, map[string]int{"connection": 1, "server": 1},
		attemptTokens{Input: 1310, Output: 2120, CacheRead: 5000, CacheWrite: 50, Reasoning: 450, Tool: 1200})

	// Neither the reports nor the log hold a key, a request's text, an error's text, a response
	// header or an id the host gave an execution or a request.
	lines, text := attemptLines(t)
	for _, secret := range []string{attemptKey, attemptPrompt, attemptError, attemptHeader, "exec-", "trace-"} {
		if strings.Contains(body+sessionBody+text, secret) {
			t.Errorf("the reports or the log hold %q", secret)
		}
	}
	// One line an attempt, one for the tool's tokens and one for the route's start: each but the
	// event under the method that wrote it, and in the weekly window its account's last reading
	// reports, where one does.
	if len(lines) != 8 {
		t.Fatalf("the log holds %d lines, want 8: %s", len(lines), text)
	}
	for _, line := range lines {
		if line["ev"] == core.EventRoute {
			continue
		}
		epoch, known := line["ep"].(float64)
		if line["v"] != float64(core.AccountingMethod) || known != (line["p"] != "gemini") || (known && int64(epoch) != week.UnixMilli()) {
			t.Errorf("line %v: method %v, window %v, want %d and %d where read", line, line["v"], line["ep"], core.AccountingMethod, week.UnixMilli())
		}
	}
}

// An account signed in again counts its old sign-in's lines as its own. A failure on the old
// sign-in that ran no token and read nothing is still one of its attempts, whatever the range or
// scope asked.
func TestAFailureOnAnOldSignInIsCountedOnItsAccount(t *testing.T) {
	attemptHost(t)
	state.SetIdentity("claude-a", "seat-1")
	state.SetIdentity("claude-old", "seat-1")
	failed := pluginapi.UsageRecord{RequestID: "exec-old", TraceID: "trace-old", Provider: "claude", Model: "claude-opus-5-5",
		AuthID: "claude-old", RequestedAt: time.Now().Add(-10 * time.Minute), Failed: true}
	failed.Failure.StatusCode = 503
	deliver(t, failed)
	var pass time.Time
	storePass(&pass)
	for _, q := range []url.Values{
		{"range": {"week"}, "account": {"all"}},
		{"range": {"7d"}, "account": {"all"}},
		{"range": {"week"}, "account": {"claude-a"}},
	} {
		status, body := resourceGet(t, "/v0/management/quota-pilot/usage", nil, q)
		var doc attemptReport
		if status != http.StatusOK || json.Unmarshal(body, &doc) != nil {
			t.Fatalf("%v = %d: %s", q, status, body)
		}
		if doc.Attempts.Total != 1 || doc.Attempts.Failed != 1 || len(doc.Attempts.Paths) != 1 || doc.Attempts.Paths[0].Provider != "claude" {
			t.Errorf("%v: attempts %d, failed %d, paths %+v; want the one failure", q, doc.Attempts.Total, doc.Attempts.Failed, doc.Attempts.Paths)
		}
	}
}

// The proxy counts reasoning inside the output for anything its OpenAI-compatible executor
// answered, and for an openai-compatibility entry whatever it is named; Gemini's own executors
// report it beside (CLIProxyAPI sdk/cliproxy/usage/accounting.go, tokenAccountingSemanticsFor).
// Reasoning is added to the output only where it sits beside it.
func TestReasoningIsAddedOnlyWhereItSitsBesideTheOutput(t *testing.T) {
	attemptHost(t)
	at := time.Now().Add(-10 * time.Minute)
	for i, r := range []pluginapi.UsageRecord{
		{Provider: "openai-compatible-gemini", Model: "compat-model"},
		{Provider: "vertex", ExecutorType: "OpenAICompatExecutor", Model: "vertex-openapi"},
		{Provider: "gemini", ExecutorType: "GeminiExecutor", Model: "gemini-3-pro"},
	} {
		r.RequestID, r.TraceID, r.AuthID = fmt.Sprintf("exec-%d", i), fmt.Sprintf("trace-%d", i), "other-account"
		r.RequestedAt = at.Add(time.Duration(i) * time.Second)
		r.Detail = pluginapi.UsageDetail{InputTokens: 100, OutputTokens: 500, ReasoningTokens: 300}
		deliver(t, r)
	}
	var pass time.Time
	storePass(&pass)
	doc, _ := attemptUsage(t, "/usage", url.Values{})
	want := map[string]attemptTokens{
		"compat-model":   {Input: 100, Output: 500, Reasoning: 300},
		"vertex-openapi": {Input: 100, Output: 500, Reasoning: 300},
		"gemini-3-pro":   {Input: 100, Output: 800, Reasoning: 300},
	}
	if len(doc.Attempts.Paths) != len(want) {
		t.Fatalf("paths = %+v", doc.Attempts.Paths)
	}
	for _, p := range doc.Attempts.Paths {
		if p.Tokens != want[p.Model] {
			t.Errorf("%s ran %+v, want %+v", p.Model, p.Tokens, want[p.Model])
		}
	}
}

// A record is a tool's own only when everything about it says so. Under the id of a request an
// attempt already answered, a record that names a response model, another account or a failure is
// an attempt of its own, as is every record of a request the plugin never saw arrive or saw
// arrive again: what is not known stays apart, and is counted as the host reported it.
func TestARecordNotKnownToBeAToolsIsAnAttemptOfItsOwn(t *testing.T) {
	attemptHost(t)
	const opus = "claude-opus-5-5"
	at := time.Now().Add(-30 * time.Minute)
	n := 0
	record := func(trace, model, responseModel, account string) pluginapi.UsageRecord {
		n++
		return pluginapi.UsageRecord{RequestID: "exec-" + strings.Repeat("i", n), TraceID: trace, Provider: "claude", Model: model, Alias: opus,
			ResponseModel: responseModel, AuthID: account, SessionID: "claude:s1", RequestedAt: at.Add(time.Duration(n) * time.Second),
			Detail: pluginapi.UsageDetail{InputTokens: 10, OutputTokens: 10}}
	}
	arrive(t, "trace-1", opus, opus)
	deliver(t, record("trace-1", opus, opus, "claude-a"))
	// It names the model that answered it: a request of its own, as on a connection that keeps
	// one id for every request it carries.
	deliver(t, record("trace-1", "claude-sonnet-5-5", "claude-sonnet-5-5", "claude-a"))
	// Nothing is told by the id after that, though this one looks like a tool's.
	deliver(t, record("trace-1", "claude-image-1", "", "claude-a"))
	// The same id arrives again: no attempt has answered the new request yet.
	arrive(t, "trace-1", opus, opus)
	deliver(t, record("trace-1", "claude-image-1", "", "claude-a"))
	// A request the plugin never saw arrive.
	deliver(t, record("trace-2", opus, opus, "claude-a"))
	deliver(t, record("trace-2", "claude-image-1", "", "claude-a"))
	// Answered on one account; another account's record, and a failure, are attempts.
	arrive(t, "trace-3", opus, opus)
	deliver(t, record("trace-3", opus, opus, "claude-a"))
	other := record("trace-3", "claude-image-1", "", "claude-other")
	deliver(t, other)
	arrive(t, "trace-4", opus, opus)
	deliver(t, record("trace-4", opus, opus, "claude-a"))
	late := record("trace-4", "claude-image-1", "", "claude-a")
	late.Failed, late.Failure.StatusCode = true, 500
	deliver(t, late)

	var pass time.Time
	storePass(&pass)
	doc, _ := attemptUsage(t, "/usage", url.Values{})
	if doc.Attempts.Total != n || doc.Composition.Requests != n || doc.Composition.Tokens.Tool != 0 {
		t.Fatalf("%d records made %d attempts, %d requests and %d tool tokens: %+v", n, doc.Attempts.Total, doc.Composition.Requests, doc.Composition.Tokens.Tool, doc.Attempts.Paths)
	}
}

func equalCounts(a, b map[string]int) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}
