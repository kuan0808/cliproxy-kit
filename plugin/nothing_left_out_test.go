package main

// With no account switched off the plugin does what 0.6.0 did. The stand-in's invented log and a
// script of turns, failures and moves run through the plugin at a fixed time, once per policy, and
// every decision and every document a reader gets is compared with what 0.6.0's own code answered:
// testdata/nothing-left-out-0.6.0.json.gz, written by this file and standin_lab_test.go in the plugin/
// folder of 0.6.0 with QP_WRITE_060=<file> set. A field may be new only where newFields allows it, or
// while it is empty in an answer of the proxy's own types (hostAnswers).

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

const answers060 = "testdata/nothing-left-out-0.6.0.json.gz"

// newFields are the fields added since 0.6.0 while every account is in use: the documents and the place in them
// that may have each (docs/architecture.md, Serving accounts), and whether it says there what it should.
// names are the references 0.6.0 gave the accounts, by credential.
var newFields = map[string]struct {
	at    *regexp.Regexp
	holds func(value any, in map[string]any, names map[string]string) bool
}{
	// The scripted clock passes the five-hour reset of accounts that have
	// not supplied a new reading. The panel now distinguishes these from an
	// old reading that has merely gone stale.
	"rolled": {regexp.MustCompile(`(one used up: (snapshot[^.]*|band)\.body\.providers|one used up: session\.body\.pool|switched by hand\.body\.providers)\.claude\.credentials\[\d+\]\.windows\[\d+\]$`),
		func(value any, in map[string]any, _ map[string]string) bool {
			return value == true && in["kind"] == "5h" && in["remaining"] == json.Number("1") &&
				in["reset_at"] == nil && in["stale"] == true && in["coverage"] == "stale"
		}},
	"use": {regexp.MustCompile(`((: snapshot[^.]*|: band|switched by hand)\.body\.providers\.\w+\.credentials|: session\.body\.pool\.\w+\.credentials|: pool(-v2)?\.body\.accounts)\[\d+\]$`),
		func(value any, _ map[string]any, _ map[string]string) bool { return value == "on" }},
	"use_until": {regexp.MustCompile(`: pool(-v2)?\.body\.accounts\[\d+\]$`),
		func(value any, _ map[string]any, _ map[string]string) bool { return value == nil }},
	"reference": {regexp.MustCompile(`: snapshot[^.]*\.body\.providers\.\w+\.credentials\[\d+\]$`),
		func(value any, in map[string]any, names map[string]string) bool {
			id, _ := in["id"].(string)
			said, _ := value.(string)
			if name, ok := names[id]; ok {
				return said == name
			}
			// 0.6.0 named none of the Codex accounts in these documents.
			return strings.HasPrefix(id, "codex-") && regexp.MustCompile(`^acc_[\w-]{43}$`).MatchString(said)
		}},
	"context_built_in": {regexp.MustCompile(`: snapshot[^.]*\.body\.providers\.\w+$`),
		func(value any, in map[string]any, _ map[string]string) bool {
			sizes, _ := value.(map[string]any)
			models, _ := in["models"].([]any)
			for _, model := range models {
				want := json.Number("1000000")
				if strings.HasPrefix(model.(string), "gpt-") {
					want = "272000"
				}
				if sizes[model.(string)] != want {
					return false
				}
			}
			return len(sizes) > 0 && len(sizes) == len(models)
		}},
	// Each account has one reading there, so none has used anything yet.
	"model_use_per_hour": {regexp.MustCompile(`the forecast\.providers\[\d+\]\.views\[\d+\]\.paces\[\d+\]$`),
		func(value any, in map[string]any, names map[string]string) bool {
			use, _ := value.(map[string]any)
			for id, perHour := range use {
				if _, ok := names[id]; !ok || perHour != json.Number("0") {
					return false
				}
			}
			return len(use) == len(names) && in["burn"] == json.Number("0")
		}},
}

// hostAnswers are the places that hold an answer in the proxy's own types. A newer proxy adds fields to
// them, which are empty as long as the plugin does not know them.
var hostAnswers = regexp.MustCompile(`\.(route|before|picks\[\d+\])$`)

func empty(value any) bool {
	return value == nil || value == "" || value == false || value == json.Number("0")
}

var policies060 = map[string]string{
	"defaults": "policy: {}\n",
	"replacements and an own order": `policy:
  account_order: { claude: { by: listed, accounts: [acc_cy, acc_ada, acc_bo] } }
  fallback_map:
    "claude:claude-fable*":
      - { provider: claude, model: claude-opus-5-5, mode: auto }
      - { provider: codex, model: gpt-6.2-sol, mode: ask }
  transfer: { mode: suggest, remind_below_percent: 40 }
`,
	"extra usage": `policy:
  claude_extra_usage:
    - { account_reference: acc_ada, model: claude-fable-5-2, mode: standard, payer_scope: SELECTOR, manual: true, automatic: true }
`,
}

func TestNothingLeftOutActsLikeBefore(t *testing.T) {
	savedState, savedHost, savedReads, zone := state, callHost, quotaPolls, time.Local
	time.Local = time.UTC // the stored answers name their times in it
	t.Cleanup(func() {
		state, callHost, quotaPolls, time.Local = savedState, savedHost, savedReads, zone
		resetLogIndex()
		resetNamed()
	})
	got := map[string]map[string]json.RawMessage{}
	for _, name := range slices.Sorted(maps.Keys(policies060)) {
		tempHome(t)
		resetLogIndex()
		resetNamed()
		synctest.Test(t, func(t *testing.T) {
			state, quotaPolls = core.New("same-boot", nil), newQuotaReads()
			got[name] = runScript060(t, name)
		})
	}

	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if file := os.Getenv("QP_WRITE_060"); file != "" {
		var out bytes.Buffer
		zip := gzip.NewWriter(&out)
		_, _ = zip.Write(raw)
		_ = zip.Close()
		if err := os.WriteFile(file, out.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	stored, err := os.Open(answers060)
	if err != nil {
		t.Fatal(err)
	}
	defer stored.Close()
	unzip, err := gzip.NewReader(stored)
	if err != nil {
		t.Fatal(err)
	}
	before, err := io.ReadAll(unzip)
	if err != nil {
		t.Fatal(err)
	}
	added := map[string]int{}
	for _, d := range differences(t, before, raw, added) {
		t.Error(d)
	}
	for field := range newFields {
		if added[field] == 0 {
			t.Errorf("no document has the new field %s", field)
		}
	}
	t.Logf("new fields: %v", added)
}

// differences names every place where after is not before, but for the new fields, which it counts.
func differences(t *testing.T, before, after []byte, added map[string]int) (out []string) {
	t.Helper()
	parse := func(raw []byte) (v any) {
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		if err := d.Decode(&v); err != nil {
			t.Fatal(err)
		}
		return
	}
	names := map[string]string{}
	var name func(v any)
	name = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			id, _ := v["id"].(string)
			if reference, ok := v["account_reference"].(string); ok && id != "" {
				names[id] = reference
			}
			for _, one := range v {
				name(one)
			}
		case []any:
			for _, one := range v {
				name(one)
			}
		}
	}
	var walk func(at string, a, b any)
	walk = func(at string, a, b any) {
		if m, ok := a.(map[string]any); ok {
			n, ok := b.(map[string]any)
			if !ok {
				out = append(out, fmt.Sprintf("%s: %v is now %v", at, a, b))
				return
			}
			for _, k := range slices.Sorted(maps.Keys(m)) {
				if _, ok := n[k]; !ok {
					out = append(out, fmt.Sprintf("%s.%s is gone: %v", at, k, m[k]))
					continue
				}
				walk(at+"."+k, m[k], n[k])
			}
			for _, k := range slices.Sorted(maps.Keys(n)) {
				if _, ok := m[k]; ok || hostAnswers.MatchString(at) && empty(n[k]) {
					continue
				}
				if field, known := newFields[k]; !known || !field.at.MatchString(at) || !field.holds(n[k], n, names) {
					out = append(out, fmt.Sprintf("%s.%s is new: %v", at, k, n[k]))
					continue
				}
				added[k]++
			}
			return
		}
		if m, ok := a.([]any); ok {
			n, ok := b.([]any)
			if !ok || len(m) != len(n) {
				out = append(out, fmt.Sprintf("%s: %v is now %v", at, a, b))
				return
			}
			for i := range m {
				walk(fmt.Sprintf("%s[%d]", at, i), m[i], n[i])
			}
			return
		}
		if p, ok := a.(json.Number); ok { // whose last digits are the processor's
			q, ok := b.(json.Number)
			x, _ := p.Float64()
			y, _ := q.Float64()
			if ok && math.Abs(x-y) <= 1e-9*max(1, math.Abs(x)) {
				return
			}
		}
		if a != b {
			out = append(out, fmt.Sprintf("%s: %v is now %v", at, a, b))
		}
	}
	old := parse(before)
	name(old)
	walk("", old, parse(after))
	return
}

// runScript060 fills the plugin with the stand-in and drives it through what its host hands it.
func runScript060(t *testing.T, name string) map[string]json.RawMessage {
	const fable, opus, sonnet, sol = "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.2-sol"
	begun := time.Now()
	lab := fillStandIn(t, begun, labScene{})
	var claude, codex []string
	for _, c := range lab.held {
		if c.Provider == "claude" {
			claude = append(claude, c.ID)
		} else {
			codex = append(codex, c.ID)
		}
	}
	// The host names its accounts and the models they serve, and reads nothing, so the readings stay the
	// script's own.
	callHost = func(method string, _ any) (json.RawMessage, error) {
		var files []pluginapi.HostAuthFileEntry
		var models pluginapi.HostAuthModelsResponse
		for i, c := range lab.held {
			files = append(files, pluginapi.HostAuthFileEntry{ID: c.ID, AuthIndex: c.Index, Provider: c.Provider, Email: c.Email})
			models.Credentials = append(models.Credentials, pluginapi.HostAuthModels{ID: c.ID, AuthIndex: c.Index, Provider: c.Provider, Models: lab.served[i].Models})
		}
		switch method {
		case pluginabi.MethodHostAuthList:
			return json.Marshal(map[string]any{"files": files})
		case pluginabi.MethodHostAuthModels:
			return json.Marshal(models)
		}
		return nil, errors.New("no answer here")
	}
	got, step, selector := map[string]json.RawMessage{}, 0, ""
	put := func(name string, v any) {
		t.Helper()
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if selector != "" { // both are new with every run
			raw = []byte(strings.NewReplacer(selector, "the selector", state.Config().Policy.Digest, "the digest").Replace(string(raw)))
		}
		step++
		got[fmt.Sprintf("%02d %s", step, name)] = raw
	}
	answered := func(status int, body []byte) any {
		if !json.Valid(body) {
			t.Fatalf("%d %s", status, body)
		}
		return map[string]any{"status": status, "body": json.RawMessage(body)}
	}

	// turn is one request as the host carries it: routed, let through or stopped, and picked again after
	// each failure given, in the end served. It answers the account that served it.
	turn := func(name, session, model string, failures ...int) string {
		t.Helper()
		readServed() // which the plugin's own loop does each minute, as it proves the sign-ins
		for i, c := range lab.held {
			labLogin(c, i)
		}
		provider, offered, format, path := "claude", claude, "claude", "/v1/messages"
		if model == sol {
			provider, offered, format, path = "codex", codex, "codex", "/v1/responses"
		}
		h := http.Header{"X-Claude-Code-Session-Id": {session}}
		body := []byte(`{"model":"` + model + `","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"demo","input_schema":{"type":"object"}}]}`)
		meta := map[string]any{"request_path": path, "caller_scope": parityScope, "requested_model": model}
		trace := fmt.Sprintf("trace-%d", step)
		routed := parityCall(t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{SourceFormat: format, RequestedModel: model,
			AvailableProviders: []string{"claude", "codex"}, Headers: h, Body: body, Metadata: meta})
		if to := gjson.GetBytes(routed, "TargetModel").Str; to != "" {
			model = to
		}
		before := parityCall(t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{RequestID: trace, TraceID: trace,
			SourceFormat: format, Model: model, RequestedModel: model, Headers: h, Body: body, CallerScope: parityScope, Metadata: meta})
		picks := []any{}
		served := ""
		for _, failed := range append(failures, 0) {
			rec := &parityRecord{}
			served = parityPick(t, rec, "pick", provider, model, provider+":"+session, offered...)
			picks = append(picks, rec.got["pick"])
			if served == "" {
				break
			}
			sent, took := time.Now(), time.Second
			if failed != 0 { // long enough for two to outlast the retry window
				took = 6 * time.Second
			}
			time.Sleep(took)
			use := pluginapi.UsageRecord{RequestID: fmt.Sprintf("%s-%d", trace, len(picks)), TraceID: trace, Provider: provider, Model: model, APIKey: parityKey,
				IsNativeKey: true, SessionID: provider + ":" + session, AuthID: served, RequestedAt: sent, Latency: took}
			if failed != 0 {
				use.Failed, use.Failure = true, pluginapi.UsageFailure{StatusCode: failed}
			}
			parityCall(t, pluginabi.MethodUsageHandle, use)
			if failed == http.StatusTooManyRequests { // which the host holds back
				offered = slices.DeleteFunc(slices.Clone(offered), func(id string) bool { return id == served })
			}
		}
		put(name, map[string]any{"route": routed, "before": before, "picks": picks})
		return served
	}
	documents := func(at, session, model string) {
		t.Helper()
		management := func(name string, query url.Values) {
			put(at+": "+name, answered(resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, query)))
		}
		management("snapshot", url.Values{"ledger": {"1"}})
		management("snapshot for "+model, url.Values{"provider": {"claude"}, "model": {model}})
		management("snapshot for "+model+" in the session", url.Values{"provider": {"claude"}, "model": {model}, "session": {session}})
		client := func(name, path string, query url.Values, headers ...string) {
			h := http.Header{"Authorization": {"Bearer " + parityKey}}
			for i := 0; i+1 < len(headers); i += 2 {
				h.Set(headers[i], headers[i+1])
			}
			put(at+": "+name, answered(resourceGet(t, "/v0/resource/plugins/quota-pilot"+path, h, query)))
		}
		client("band", "/band", nil, "X-Band-Session", session, "X-Band-Model", model)
		client("session", "/session", nil, "X-Quota-Session", "claude:"+session)
		client("pool", "/pool", url.Values{"model": {model}, "floor": {"25"}})
		client("pool-v2", "/pool-v2", url.Values{"model": {model}, "window": {"7d"}, "floor": {"25"}})
	}

	acceptKey(parityKey)
	turn("a first turn", "one", opus)
	references := []string{"SELECTOR", state.Selectors()[0].Selector}
	for _, row := range state.BuildForModel("claude", opus, "").Serving.Rows {
		references = append(references, "acc_"+strings.TrimSuffix(strings.TrimPrefix(row.ID, "claude-"), "@example.com.json"), row.Reference)
	}
	load(t, strings.NewReplacer(references...).Replace(policies060[name]))
	selector = state.Selectors()[0].Selector

	for i, model := range []string{fable, opus, sonnet, sol} {
		for n := range 4 {
			time.Sleep(20 * time.Second)
			turn(fmt.Sprintf("new session %d on %s", n, model), fmt.Sprintf("new-%d-%d", i, n), model)
		}
	}
	turn("the session goes on", "one", fable)
	documents("quiet", "one", fable)

	time.Sleep(time.Minute)
	turn("the server fails once", "one", fable, 529)
	turn("the server fails until it moves", "one", fable, 529, 529, 529)
	turn("the turn after", "one", fable)
	turn("a refusal for the rate", "new-1-0", opus, 429)
	turn("the turn after the refusal", "new-1-0", opus)
	turn("a sign-in that is refused", "new-1-1", opus, 401)
	turn("Codex fails until it moves", "new-3-0", sol, 502, 502, 502)
	documents("after failures", "one", fable)

	// The first account runs out of its 5 hours, then every account does. Weeks only rise, to a reset
	// that stays, so no reading looks like a reset.
	reads := func(id string, five, fable int) {
		now := time.Now().UTC()
		i := slices.IndexFunc(lab.accounts, func(a labAccount) bool { return a.id == id })
		week := begun.Add(lab.accounts[i].next).UTC().Format(time.RFC3339)
		state.ReadUsage(id, "claude", []byte(fmt.Sprintf(`{"five_hour":{"utilization":%d,"resets_at":%q},"seven_day":{"utilization":85,"resets_at":%q},`+
			`"limits":[{"kind":"weekly_scoped","percent":%d,"resets_at":%q,"scope":{"model":{"display_name":"Fable"}}}],`+
			`"extra_usage":{"is_enabled":%t,"user_disabled":false,"disabled_reason":null,"currency":"USD","decimal_places":2,"monthly_limit":5000,"used_credits":1250,"utilization":25,"spend_limit_reached":false}}`,
			five, now.Truncate(time.Hour).Add(3*time.Hour).Format(time.RFC3339), week, fable, week, id == claude[0])), now)
	}
	usedUp := func(id string) { reads(id, 100, 90) }
	time.Sleep(20 * time.Minute)
	first := turn("a new session before", "early", opus)
	usedUp(first)
	turn("its account is used up", "early", opus)
	turn("and refuses", "early", opus, 429)
	turn("a new session while one is used up", "middle", opus)
	documents("one used up", "early", opus)
	for _, id := range claude {
		usedUp(id)
	}
	turn("every account is used up", "one", fable)
	turn("a new session then", "late", opus)
	documents("used up", "one", fable)

	time.Sleep(3 * time.Hour)
	turn("after the reset", "one", fable)

	band := func(command string) (int, []byte) {
		h := http.Header{"Authorization": {"Bearer " + parityKey}, "X-Band-Session": {"one"}, "X-Band-Model": {fable}}
		if command != "" {
			h.Set("X-Band-Command", command)
		}
		return resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil)
	}
	_, shown := band("")
	at := gjson.GetBytes(shown, "sessions.one.auth_id").Str
	var other string
	for _, c := range gjson.GetBytes(shown, "providers.claude.credentials").Array() {
		if id := c.Get("id").Str; id != at {
			other = id
		}
	}
	command, _ := json.Marshal(core.Command{CommandID: "press-1", Session: "one", BootID: gjson.GetBytes(shown, "boot_id").Str, Action: "switch", AuthID: other})
	status, answer := band(string(command))
	put("switched by hand", answered(status, answer))
	turn("after the switch", "one", fable)

	// Fable's own week runs out on every account, while the rest of the week stays: read twice, since one
	// reading alone does not say that the 5 hours are back.
	for range 2 {
		for _, id := range claude {
			time.Sleep(time.Minute)
			reads(id, 20, 100)
		}
	}
	turn("Fable is used up", "one", fable)
	turn("a new Fable session then", "fable", fable)
	documents("Fable used up", "one", fable)
	for _, id := range claude {
		for _, ago := range []time.Duration{time.Minute, 30 * time.Second} {
			state.Observe(core.Usage{Provider: "claude", Model: opus, SessionID: "claude:other", AuthID: id, RequestedAt: time.Now().Add(-ago),
				Failed: true, StatusCode: 529, Latency: time.Second})
		}
	}
	turn("every account rests", "resting", opus)
	documents("resting", "one", opus)

	if name == "defaults" {
		put("the forecast", buildTimeline(time.Now().UnixMilli(), "7d"))
	}
	return got
}
