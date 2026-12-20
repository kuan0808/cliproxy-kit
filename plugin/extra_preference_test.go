package main

// Ticket 20b through the whole proxy: the host authenticates a synthetic caller and runs its own
// handlers, executors, retries and cooldowns, and every route, interception, pick and usage record
// reaches the plugin through handleMethod. The accounts' readings, sign-ins and registrations come
// from a fake host, the payer rule from settings YAML through the policy reader, the account
// reference and the selector from the plugin's management routes. Every account, amount, key and
// body is made up; only the upstream is a stand-in.

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers/claude"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// pluginPick hands a pick to the plugin as the host's scheduler adapter does.
func pluginPick(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
	req.Options.Metadata = abiMetadata(req.Options.Metadata)
	resp, _ := pluginCall[pluginapi.SchedulerPickResponse](pluginabi.MethodSchedulerPick, req)
	return resp
}

// extraSetup is one run: which of A, B and C carries `extra` as its extra usage object and alone
// accepts requests (the others answer a credential-scoped 429), and the payer rules, as YAML
// flow mappings in which REF and SEL stand for the carrier's account reference and the caller's
// selector.
type extraSetup struct {
	carrier, extra string
	rules          []string
	// unjoined strips the request id from every pick, as a host that carries none.
	unjoined bool
	first    string // optional first success on a different account, before its refusals
	replies  map[string][]upstreamReply
	readings map[string]func() (int, string)
	now      func() time.Time
	thread   bool
}

// extraRun is a service set up for the preference, with the reference and selector read back.
type extraRun struct {
	s                   *contractService
	reference, selector string
	seen                int // usage records taken so far
}

// startExtraRun signs in A, B and C with their included quota used up, reads them through a
// Refresh, mints the caller's selector with one authenticated request, reads the carrier's account
// reference and that selector through management, and loads the rules through the settings.
func startExtraRun(t *testing.T, setup extraSetup) *extraRun {
	t.Helper()
	script := map[string][]upstreamReply{}
	for _, name := range []string{"A", "B", "C"} {
		if name == setup.first {
			script[name] = append(script[name], answer)
		}
		if name != setup.carrier {
			for range 32 {
				script[name] = append(script[name], unifiedRejection)
			}
		}
	}
	for name, replies := range setup.replies {
		script[name] = replies
	}
	s := pluginService(t, 3, script)
	if setup.now != nil {
		state = core.New("manual-clock", setup.now)
	}
	savedHost, savedPolls := callHost, quotaPolls
	quotaPolls = newQuotaReads()
	t.Cleanup(func() { stopLoops(); loaded = sync.Once{}; callHost, quotaPolls = savedHost, savedPolls })
	h := &poolHost{usage: map[string]func() (int, string){}, reads: map[string]int{}}
	seats := map[string]string{}
	for i, name := range []string{"A", "B", "C"} {
		index := string(rune('1' + i))
		h.files = append(h.files, pluginapi.HostAuthFileEntry{ID: s.id(name), AuthIndex: index, Provider: "claude"})
		seats[index] = "00000000-0000-4000-8000-00000000000" + strings.ToLower(name)
		h.usage[s.id(name)] = usedUp("")
	}
	h.usage[s.id(setup.carrier)] = usedUp(setup.extra)
	for name, read := range setup.readings {
		h.usage[s.id(name)] = read
	}
	callHost = func(method string, payload any) (json.RawMessage, error) {
		switch method {
		case pluginabi.MethodHostAuthGet:
			index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
			return claudeLogin(index, seats[index])
		case pluginabi.MethodHostAuthModels:
			var answer pluginapi.HostAuthModelsResponse
			for _, f := range h.files {
				answer.Credentials = append(answer.Credentials, pluginapi.HostAuthModels{ID: f.ID, AuthIndex: f.AuthIndex, Provider: f.Provider,
					Models: []string{contractModel, contractOtherModel}})
			}
			return json.Marshal(answer)
		}
		return h.call(method, payload)
	}
	if got := postRefresh(t); !got.Complete || len(got.Failed) > 0 {
		t.Fatalf("refresh: %+v", got)
	}

	warmup := nativeHeaders(messages, contractKey)
	warmup.Set("X-Claude-Code-Session-Id", "warm-up")
	// Served by the carrier, so no account is refused and cooled before the turns under test.
	s.scheduler.answer = func(pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		return pluginapi.SchedulerPickResponse{AuthID: s.id(setup.carrier), Handled: true}
	}
	r := &extraRun{s: s}
	r.turn(t, "warm-up", mainClaude, warmup)
	_, raw := resourceGet(t, "/v0/management/quota-pilot/selectors", nil, nil)
	listed := gjson.GetBytes(raw, "selectors")
	if len(listed.Array()) != 1 || listed.Get("0.label").Exists() || listed.Get("0.last_request").Time().IsZero() {
		t.Fatalf("selectors: %s", raw)
	}
	r.selector = listed.Get("0.selector").Str
	_, raw = resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {contractModel}})
	for _, row := range gjson.GetBytes(raw, "serving.rows").Array() {
		if row.Get("id").Str == s.id(setup.carrier) {
			r.reference = row.Get("account_reference").Str
		}
	}
	if !strings.HasPrefix(r.reference, "acc_") || !strings.HasPrefix(r.selector, "sel-") {
		t.Fatalf("reference %q, selector %q", r.reference, r.selector)
	}

	settings := "policy:\n  version: 1\n  claude_extra_usage:\n"
	for _, rule := range setup.rules {
		settings += "    - " + strings.NewReplacer("REF", r.reference, "SEL", r.selector).Replace(rule) + "\n"
	}
	if len(setup.rules) == 0 {
		settings = "policy: {version: 1}\n"
	}
	if _, err := handleMethod(pluginabi.MethodPluginReconfigure, mustJSON(t, map[string]any{"config_yaml": []byte(settings)})); err != nil {
		t.Fatal(err)
	}
	if status := state.Build().Policy; status.Mode != "policy" || status.Rejection != nil {
		t.Fatalf("the settings were not adopted: %+v", status)
	}
	s.scheduler.answer = func(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		if setup.unjoined {
			delete(req.Options.Metadata, "request_id")
		}
		return pluginPick(req)
	}
	return r
}

func opusRule(flags string) string {
	return "{account_reference: REF, model: " + contractModel + ", mode: standard, payer_scope: SEL" + flags + "}"
}

// send posts one request and waits for the usage record that answered it.
func (r *extraRun) send(t *testing.T, session, body string, h http.Header) {
	t.Helper()
	if h == nil {
		h = nativeHeaders(messages, contractKey)
	}
	h.Set("X-Claude-Code-Session-Id", session)
	if err := postIdentity(t.Context(), r.s.url+messages, body, h); err != nil {
		t.Fatal(err)
	}
}

// turn sends a main turn of session and returns, in order, the accounts its attempts ran on and
// the accounts its first pick was offered.
func (r *extraRun) turn(t *testing.T, session, body string, h http.Header) (attempts, offered string) {
	t.Helper()
	picks := len(r.s.scheduler.requests())
	r.send(t, session, body, h)
	return r.answered(t, picks)
}

// answered waits for the attempt that answered the request whose first pick is the picks-th, and
// returns the accounts its attempts ran on and its first pick was offered.
func (r *extraRun) answered(t *testing.T, picks int) (attempts, offered string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		all, attempts := sharedRecords(r.s), ""
		for i := r.seen; i < len(all); i++ {
			attempts += r.s.names[all[i].AuthID]
			if !all[i].Failed {
				r.seen = i + 1
				return attempts, r.s.offered(r.s.scheduler.requests()[picks])
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("no attempt answered")
	return "", ""
}

// sharedRecords are this service's usage records so far.
func sharedRecords(s *contractService) []recordedUsage {
	sharedProxy.usage.mu.Lock()
	defer sharedProxy.usage.mu.Unlock()
	var out []recordedUsage
	for _, rec := range sharedProxy.usage.records {
		if _, ours := s.names[rec.AuthID]; ours {
			out = append(out, rec)
		}
	}
	return out
}

// sessionExtra is what the management snapshot says the session's last main pick made of the
// preference.
func sessionExtra(t *testing.T, session string) gjson.Result {
	t.Helper()
	_, raw := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, nil)
	return gjson.GetBytes(raw, "sessions."+gjson.Escape(session)+".extra_usage")
}

// joinable tells whether the host under test puts a request id on its picks, which the preference
// needs: 8.0.66 to 8.0.69 put none, 8.1.23 does.
func joinable(t *testing.T) bool {
	t.Helper()
	switch v := proxyVersion(t); {
	case strings.HasPrefix(v, "v8.0."):
		return false
	case v == "v8.1.23":
		return true
	default:
		t.Skipf("the join is recorded for 8.0.66 to 8.0.69 and 8.1.23 only, not %s", v)
		return false
	}
}

// The first positive acceptance: with every account's included quota used up, C's extra usage on
// with some of its limit left and an automatic payer rule for C, the caller and the model, a
// standard main turn of a new session is offered A, B and C and runs on C alone, at once; the next
// turn stays there. B for C, the other way round, gives B. A host whose picks carry no request id
// cannot join a pick to its request, so there the preference is off, with that reason, and the
// turn runs as it does today: A, B, then C.
func TestAnAutomaticPayerRuleServesAMainTurnOnExtraUsage(t *testing.T) {
	ids := joinable(t)
	t.Logf("CLIProxyAPI %s, picks carry a request id: %t", proxyVersion(t), ids)
	for _, carrier := range []string{"C", "B"} {
		for _, stream := range []bool{true, false} {
			t.Run(carrier+map[bool]string{true: " streaming", false: " whole"}[stream], func(t *testing.T) {
				r := startExtraRun(t, extraSetup{carrier: carrier, extra: spentExtra("true", "1250.0", "25.0"),
					rules: []string{opusRule(", automatic: true")}})
				body := strings.Replace(mainClaude, `"stream":true`, `"stream":`+map[bool]string{true: "true", false: "false"}[stream], 1)
				want := carrier
				if !ids {
					want = map[string]string{"C": "ABC", "B": "AB"}[carrier] // the baseline: A first, then whoever accepts
				}
				attempts, offered := r.turn(t, "fresh-root", body, nil)
				if offered != "ABC" || attempts != want {
					t.Fatalf("offered %s, attempts %s, want %s", offered, attempts, want)
				}
				extra := sessionExtra(t, "fresh-root")
				if ids && (extra.Get("permission").Str != core.ExtraUsageAutomatic || extra.Get("auth_id").Str != r.s.id(carrier) || extra.Get("reason_code").Exists()) {
					t.Fatalf("the session's last pick: %s", extra.Raw)
				}
				if !ids && (extra.Get("permission").Str != core.ExtraUsageUnavailable || extra.Get("reason_code").Str != core.ExtraUnjoined) {
					t.Fatalf("without a request id: %s", extra.Raw)
				}
				if again, _ := r.turn(t, "fresh-root", body, nil); again != carrier {
					t.Fatalf("the next turn ran on %s", again)
				}
			})
		}
	}
}

// Where the preference cannot act, the turn runs as it does today and the session says why:
// an extra usage reading in a form not proven, a pick with no request id, a 1M context beta, a
// Fast turn, and a Claude Code 2.1.321 main turn whose advisor names a model no rule covers. A
// rule for that advisor's model too makes it run on C. A manual rule alone gives a verdict and
// no preference. Without a rule nothing is said at all.
func TestWhereNoRuleCoversTheRequestTheTurnRunsAsBefore(t *testing.T) {
	ids := joinable(t)
	sonnet := "{account_reference: REF, model: " + contractOtherModel + ", mode: standard, payer_scope: SEL, automatic: true}"
	beta := nativeHeaders(messages, contractKey)
	beta.Set("Anthropic-Beta", "interleaved-thinking-2025-05-14,context-1m-2025-08-07")
	for _, c := range []struct {
		name, extra string
		rules       []string
		unjoined    bool
		body        string
		h           http.Header
		attempts    string
		permission  string
		code, param string
	}{
		{"unproven reading", `{"is_enabled":true,"monthly_limit":5000,"used_credits":0.0,"utilization":0.0}`, []string{opusRule(", automatic: true")},
			false, mainClaude, nil, "ABC", core.ExtraUsageUnavailable, "", ""},
		{"no request id", "", []string{opusRule(", automatic: true")}, true, mainClaude, nil, "ABC", core.ExtraUsageUnavailable, core.ExtraUnjoined, ""},
		{"1M beta", "", []string{opusRule(", automatic: true")}, false, mainClaude, beta, "ABC", core.ExtraUsageUnavailable, core.ExtraVariant, "variant"},
		{"Fast", "", []string{opusRule(", automatic: true")}, false, strings.Replace(mainClaude, "{", `{"speed":"fast",`, 1), nil, "ABC",
			core.ExtraUsageUnavailable, core.ExtraUnverified, "fast"},
		{"advisor uncovered", "", []string{sonnet}, false, claudeCode2321(contractOtherModel, ""), nil, "ABC", core.ExtraUsageUnavailable,
			core.ExtraUncovered, "advisor"},
		{"advisor covered", "", []string{sonnet, opusRule(", automatic: true")}, false, claudeCode2321(contractOtherModel, ""), nil, "C",
			core.ExtraUsageAutomatic, "", ""},
		{"manual only", "", []string{opusRule(", manual: true")}, false, mainClaude, nil, "ABC", core.ExtraUsageUnavailable, "", ""},
		{"no rule", "", nil, false, mainClaude, nil, "ABC", "", "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			extra := c.extra
			if extra == "" {
				extra = spentExtra("true", "1250.0", "25.0")
			}
			r := startExtraRun(t, extraSetup{carrier: "C", extra: extra, rules: c.rules, unjoined: c.unjoined})
			want, permission, code := c.attempts, c.permission, c.code
			manual, manualCode := core.ManualOneChoice, ""
			if !ids && permission != "" {
				want, permission, manual, manualCode = "ABC", core.ExtraUsageUnavailable, core.ManualNone, core.ExtraUnjoined
				if c.name != "manual only" { // with no automatic rule, only the manual verdict says why
					code = core.ExtraUnjoined
				}
			}
			if attempts, offered := r.turn(t, "fresh-root", c.body, c.h); offered != "ABC" || attempts != want {
				t.Fatalf("offered %s, attempts %s, want %s", offered, attempts, want)
			}
			got := sessionExtra(t, "fresh-root")
			if got.Get("permission").Str != permission || got.Get("reason_code").Str != code ||
				c.param != "" && ids && !slices.Contains([]string{got.Get("reason_params.kind").Str, got.Get("reason_params.why").Str, got.Get("reason_params.role").Str}, c.param) {
				t.Fatalf("the session's last pick: %s", got.Raw)
			}
			// A manual rule gets a verdict only: one matching choice, though the turn ran as before.
			if c.name == "manual only" && (got.Get("manual.verdict").Str != manual || got.Get("manual.reason_code").Str != manualCode) {
				t.Fatalf("the manual verdict: %s", got.Raw)
			}
		})
	}
}

// The negative scope control: the bare handler, with no authentication in front of it, gives the
// pick no caller scope, so nothing joins it to a rule's caller and the turn runs as before.
func TestAnUnauthenticatedTurnGetsNoPreference(t *testing.T) {
	joinable(t)
	r := startExtraRun(t, extraSetup{carrier: "C", extra: spentExtra("true", "1250.0", "25.0"), rules: []string{opusRule(", automatic: true")}})
	picks := len(r.s.scheduler.requests())
	if w := serve(claude.NewClaudeCodeAPIHandler(sharedProxy.handlers).ClaudeMessages, messages, mainClaude); w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body)
	}
	if attempts, offered := r.answered(t, picks); offered != "ABC" || attempts != "ABC" {
		t.Fatalf("offered %s, attempts %s", offered, attempts)
	}
	if got := sessionExtra(t, "s1"); got.Get("permission").Str != core.ExtraUsageUnavailable || got.Get("reason_code").Str != core.ExtraUnjoined {
		t.Fatalf("the session's last pick: %s", got.Raw)
	}
}
