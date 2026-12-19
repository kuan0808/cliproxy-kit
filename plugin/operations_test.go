package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// Every account, figure and key here is made up.

// operation sends one request to the plugin as the host forwards it and answers the status and the
// body.
func operation(t *testing.T, method, path, body string, h http.Header) (int, gjson.Result) {
	t.Helper()
	request, _ := json.Marshal(pluginapi.ManagementRequest{Method: method, Path: path, Headers: h, Body: []byte(body)})
	out, errHandle := handleMethod(pluginabi.MethodManagementHandle, request)
	if errHandle != nil {
		t.Fatal(errHandle)
	}
	var reply struct{ Result pluginapi.ManagementResponse }
	if errDecode := json.Unmarshal(out, &reply); errDecode != nil {
		t.Fatal(errDecode)
	}
	return reply.Result.StatusCode, gjson.ParseBytes(reply.Result.Body)
}

const (
	schemaPath   = "/v0/management/quota-pilot/schema"
	validatePath = "/v0/management/quota-pilot/validate"
	previewPath  = "/v0/management/quota-pilot/preview"
	// The digests TestPolicyDefaults and TestPolicyAdoption load from a settings file.
	defaultDigest = "af019a3d32314160a5e1d3cc0d44c0556f85a9849a728c6cd907783083277fa2"
	pollDigest    = "a170bb5674837b03b8e51fe27d8cbb0e935bd22da102b974544561e26163e560"
	opusRequest   = `{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude","purpose":"main"}`
)

func validate(t *testing.T, draft string) (int, gjson.Result) {
	t.Helper()
	return operation(t, http.MethodPost, validatePath, `{"schema_version":1,"policy":`+draft+`}`, nil)
}

func previewDraft(t *testing.T, draft, request string) (int, gjson.Result) {
	t.Helper()
	return operation(t, http.MethodPost, previewPath, `{"schema_version":1,"policy":`+draft+`,"request":`+request+`}`, nil)
}

// The three operations are management routes alone: a client key on the resource paths reaches
// none of them, and each answers only its own method.
func TestPolicyOperationsAreManagementOnly(t *testing.T) {
	var registered struct {
		Result struct {
			Routes    []map[string]string
			Resources []map[string]string
		}
	}
	out, _ := handleMethod(pluginabi.MethodManagementRegister, nil)
	if json.Unmarshal(out, &registered) != nil {
		t.Fatal(string(out))
	}
	for _, want := range []map[string]string{{"Method": "GET", "Path": "/quota-pilot/schema"}, {"Method": "POST", "Path": "/quota-pilot/validate"}, {"Method": "POST", "Path": "/quota-pilot/preview"}} {
		if !slices.ContainsFunc(registered.Result.Routes, func(r map[string]string) bool { return reflect.DeepEqual(r, want) }) {
			t.Fatalf("route %v not registered: %s", want, out)
		}
	}
	for _, r := range registered.Result.Resources {
		if !slices.Contains([]string{"/band", "/pool", "/pool-v2", "/session", "/ui"}, r["Path"]) {
			t.Fatalf("resource %v", r)
		}
	}
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		acceptKey("sk-made-up")
		key := http.Header{"Authorization": {"Bearer sk-made-up"}}
		for _, name := range []string{"schema", "validate", "preview"} {
			for _, method := range []string{http.MethodGet, http.MethodPost} {
				for _, prefix := range []string{"/v0/resource/plugins/quota-pilot/", "/v0/resource/plugins/quota-pilot/band/", "/v0/management/quota-pilot/x/"} {
					if status, body := operation(t, method, prefix+name, `{"schema_version":1,"policy":{"version":1},"request":`+opusRequest+`}`, key); status != http.StatusNotFound {
						t.Fatalf("%s %s%s = %d %s", method, prefix, name, status, body.Raw)
					}
				}
			}
		}
		for path, wrong := range map[string]string{schemaPath: http.MethodPost, validatePath: http.MethodGet, previewPath: http.MethodGet} {
			if status, _ := operation(t, wrong, path, "", nil); status != http.StatusMethodNotAllowed {
				t.Fatalf("%s %s = %d", wrong, path, status)
			}
		}
	})
}

// The schema operation hands the editor the schema with its field metadata, the shipped defaults
// with their digest, what this build accepts, and what is running on which server and boot.
func TestSchemaOperation(t *testing.T) {
	p := newPanel(t)
	snap := p.load("policy: {version: 1, idle_poll_minutes: 17}\n", true)
	status, doc := operation(t, http.MethodGet, schemaPath, "", nil)
	if status != http.StatusOK || doc.Get("schema_version").Int() != 1 || doc.Get("defaults.digest").Str != defaultDigest ||
		doc.Get("defaults.policy.recovery.max_rest_minutes").Int() != 60 || doc.Get("locales").Raw != `["en","ru","zh-CN","zh-TW"]` {
		t.Fatalf("%d %s", status, doc.Raw)
	}
	if doc.Get("schema.$defs.policy.properties.idle_poll_minutes.x-unit").Str != "minutes" || doc.Get("schema.properties.policy.x-owner").Str != "plugins.configs.quota-pilot.policy" {
		t.Fatalf("field metadata %s", doc.Get("schema").Raw)
	}
	caps := doc.Get("capabilities")
	if caps.Get("validate").Bool() != true || caps.Get("preview").Bool() != true || caps.Get("save").Bool() != false ||
		caps.Get("options").Raw != `{"account_order":true,"claude_extra_usage":true,"context_lengths":true,"fallback_map":true,"idle_poll_minutes":true,"min_five_hour_left_percent":true,"recovery":true,"switching":true,"transfer":true}` {
		t.Fatalf("capabilities %s", caps.Raw)
	}
	if doc.Get("server.boot_id").Str != snap.Get("boot_id").Str || doc.Get("server.version").Str != version ||
		doc.Get("active.mode").Str != "policy" || doc.Get("active.digest").Str != pollDigest {
		t.Fatalf("server and active %s", doc.Raw)
	}
	// The running policy in full, defaults filled in, for an editor's draft to start from.
	if doc.Get("active.effective.idle_poll_minutes").Int() != 17 || doc.Get("active.effective.version").Int() != 1 ||
		doc.Get("active.effective.recovery.max_rest_minutes").Int() != 60 || doc.Get("active.effective.account_order").Raw != `{}` {
		t.Fatalf("active effective %s", doc.Get("active").Raw)
	}
	p.load("policy: {version: 1, recovery: {first_rest_minutes: 40, max_rest_minutes: 20}}\n", false)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.digest").Str != pollDigest ||
		doc.Get("active.rejection").Raw != `{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}` ||
		doc.Get("active.effective.idle_poll_minutes").Int() != 17 {
		t.Fatalf("a rejected reload %s", doc.Get("active").Raw)
	}
	// A rejected reload suspends the payer rules, so the running policy no longer lists them.
	sel, _ := madeUpPrincipal(t)
	withRule := "policy: {version: 1, idle_poll_minutes: 12, claude_extra_usage: [" + payerRuleYAML(sel, ", automatic: true") + "]}\n"
	p.load(withRule, true)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.effective.claude_extra_usage.#").Int() != 1 {
		t.Fatalf("a payer rule %s", doc.Get("active").Raw)
	}
	p.load(strings.Replace(withRule, sel, "team-laptop", 1), false)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.rejection.path").Str != "policy.claude_extra_usage[0].payer_scope" ||
		doc.Get("active.effective.claude_extra_usage").Exists() || doc.Get("active.effective.idle_poll_minutes").Int() != 12 {
		t.Fatalf("rules after a rejected reload %s", doc.Get("active").Raw)
	}
	// No settings run the shipped defaults, which is the policy shown; the flat fields have none.
	p.load("enabled: true\n", true)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.mode").Str != "unconfigured" ||
		doc.Get("active.effective.idle_poll_minutes").Int() != 10 || doc.Get("active.digest").Str != defaultDigest {
		t.Fatalf("unconfigured %s", doc.Get("active").Raw)
	}
	p.load("idle_poll_minutes: 12\n", true)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.mode").Str != "legacy" || doc.Get("active.effective").Exists() {
		t.Fatalf("legacy %s", doc.Get("active").Raw)
	}
}

// Validation checks a draft with the loader's compiler: a structurally valid but impossible draft
// fails with its path and gets no digest; equal meanings share the digest the loader applies.
func TestValidateOperation(t *testing.T) {
	p := newPanel(t)
	p.load("enabled: true\n", true)
	status, doc := validate(t, `{"version":1,"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}}`)
	if status != http.StatusUnprocessableEntity || doc.Get("valid").Bool() || doc.Get("digest").Exists() || doc.Get("effective").Exists() ||
		doc.Get("errors").Raw != `[{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}]` {
		t.Fatalf("first rest above the cap = %d %s", status, doc.Raw)
	}
	for _, draft := range []string{
		`{"version":1,"idle_poll_minutes":17}`,
		`{"switching":{},"idle_poll_minutes":17,"min_five_hour_left_percent":25.00,"context_lengths":{},"version":1}`,
		`{"recovery":{"max_rest_minutes":60,"first_rest_minutes":5},"idle_poll_minutes":17,"version":1}`,
	} {
		status, doc := validate(t, draft)
		if status != http.StatusOK || !doc.Get("valid").Bool() || doc.Get("digest").Str != pollDigest || doc.Get("effective.idle_poll_minutes").Int() != 17 ||
			doc.Get("effective.switching.refill_soon_minutes").Int() != 30 || doc.Get("errors").Raw != `[]` || doc.Get("warnings").Raw != `[]` {
			t.Fatalf("%s = %d %s", draft, status, doc.Raw)
		}
	}
	// A valid draft says what its polling interval sets, in the plugin's own terms.
	if _, doc := validate(t, `{"version":1,"idle_poll_minutes":17}`); doc.Get("timing").Raw != `{"stale_after_minutes":39,"idle_pause_minutes":15}` {
		t.Fatalf("timing %s", doc.Raw)
	}
	// Every bad field is named at once, each at its own path, and a cross-field check still runs.
	status, doc = validate(t, `{"version":1,"min_five_hour_left_percent":0,"idle_poll_minutes":61,"recovery":{"first_rest_minutes":40,"max_rest_minutes":20},"context_lengths":{"claude-opus-5-5":null}}`)
	if status != http.StatusUnprocessableEntity || doc.Get("timing").Exists() || doc.Get("errors").Raw != `[{"path":"policy.min_five_hour_left_percent","code":"out_of_range"},`+
		`{"path":"policy.idle_poll_minutes","code":"out_of_range"},{"path":"policy.context_lengths[0]","code":"expected_number"},`+
		`{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}]` {
		t.Fatalf("several problems = %d %s", status, doc.Raw)
	}
	// A draft and the same document loaded as the settings file go through one compiler: the file
	// names the first of validate's problems, and an emptied field is a missing number, never a zero.
	bad := `{"version":1,"min_five_hour_left_percent":0,"idle_poll_minutes":61,"switching":{"refill_soon_minutes":null},"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}}`
	_, doc = validate(t, bad)
	_, first := policy.Read([]byte(`{"policy":` + bad + `}`))
	if fromFile, _ := json.Marshal(first); doc.Get("errors.0").Raw != string(fromFile) ||
		!strings.Contains(doc.Get("errors").Raw, `{"path":"policy.switching.refill_soon_minutes","code":"expected_number"}`) {
		t.Fatalf("validate %s, file %s", doc.Get("errors").Raw, fromFile)
	}
	_, valid := validate(t, `{"version":1,"min_five_hour_left_percent":12.5,"context_lengths":{"Claude-Opus-5-5[1m]":900000}}`)
	snap := p.load("policy: {version: 1, min_five_hour_left_percent: 12.5, context_lengths: {\"Claude-Opus-5-5[1m]\": 900000}}\n", false)
	if d := valid.Get("digest").Str; d == "" || d == pollDigest || snap.Get("policy.digest").Str != d || snap.Get("policy.mode").Str != "policy" {
		t.Fatalf("validated %s, applied %s", valid.Raw, snap.Get("policy").Raw)
	}
	if _, doc := operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.digest").Str != valid.Get("digest").Str {
		t.Fatalf("schema reports %s", doc.Get("active").Raw)
	}
	// Every JSON escape reads as JSON defines it, including an escaped slash and a surrogate pair.
	status, doc = validate(t, `{"version":1,"context_lengths":{"vendor\/m1":5,"m\ud83d\ude00":6}}`)
	if status != http.StatusOK || doc.Get("effective.context_lengths").Raw != `{"m😀":6,"vendor/m1":5}` {
		t.Fatalf("escapes = %d %s", status, doc.Raw)
	}
	for _, tc := range []struct {
		draft, errors string
	}{
		{`{"version":1,"idle_poll_minutes":0}`, `[{"path":"policy.idle_poll_minutes","code":"out_of_range"}]`},
		{`{"version":1,"min_five_hour_left_percent":25.001}`, `[{"path":"policy.min_five_hour_left_percent","code":"precision"}]`},
		{`{"version":1,"switching":{"refill_soon_minutes":61}}`, `[{"path":"policy.switching.refill_soon_minutes","code":"out_of_range"}]`},
		{`{"version":1,"account_order":{"claude":{"by":"most_left"},"gemini":{"by":"listed","accounts":["acc_A1"]}}}`, `[{"path":"policy.account_order[1]","code":"unsupported_provider"}]`},
		{`{"version":1,"account_order":{"claude":{"by":"listed","accounts":[]}}}`, `[{"path":"policy.account_order[0]","code":"invalid_order"}]`},
		{`{"version":1,"fallback_map":{"claude:m-1":[{"provider":"claude","model":"n-2","mode":"auto"}],"claude:n*":[{"provider":"claude","model":"m-1","mode":"auto"}]}}`, `[{"path":"policy.fallback_map[*][0].model","code":"automatic_cycle"}]`},
		{`{"version":1,"transfer":{"mode":"manual","remind_below_percent":10}}`, `[{"path":"policy.transfer.remind_below_percent","code":"incompatible_mode"}]`},
		{`{"version":1,"recovery":{"retry_window_seconds":11}}`, `[{"path":"policy.recovery.retry_window_seconds","code":"out_of_range"}]`},
		{`{"version":1,"api_key":"sk-made-up"}`, `[{"path":"policy","code":"unknown_field"}]`},
		{`{"version":2}`, `[{"path":"policy.version","code":"unsupported_version"}]`},
		{`null`, `[{"path":"policy","code":"expected_object"}]`},
	} {
		status, doc := validate(t, tc.draft)
		if status != http.StatusUnprocessableEntity || doc.Get("digest").Exists() || doc.Get("errors").Raw != tc.errors || strings.Contains(doc.Raw, "sk-made-up") {
			t.Fatalf("%s = %d %s", tc.draft, status, doc.Raw)
		}
	}
}

// A body is the version, the draft and, for a preview, the named request: it never carries a
// secret or conversation data, and what is turned away is never repeated back.
func TestOperationsRejectSecretsAndConversations(t *testing.T) {
	p := newPanel(t)
	p.load("enabled: true\n", true)
	draft := `"schema_version":1,"policy":{"version":1}`
	for _, tc := range []struct {
		path, body string
		status     int
		errors     string
	}{
		{validatePath, `{` + draft + `,"api_key":"sk-made-up"}`, 400, `[{"path":"body","code":"secret_data"}]`},
		{validatePath, `{` + draft + `,"Authorization":"Bearer sk-made-up"}`, 400, `[{"path":"body","code":"secret_data"}]`},
		{validatePath, `{` + draft + `,"messages":[{"role":"user","content":"made-up words"}]}`, 400, `[{"path":"body","code":"conversation_data"}]`},
		{validatePath, `{` + draft + `,"request":{}}`, 400, `[{"path":"body","code":"unknown_field"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude","purpose":"main","messages":["made-up words"]}}`, 400, `[{"path":"request","code":"conversation_data"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude","purpose":"main","token":"sk-made-up"}}`, 400, `[{"path":"request","code":"secret_data"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude","purpose":"main","tools":[]}}`, 400, `[{"path":"request","code":"conversation_data"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"codex","format":"claude","purpose":"main"}}`, 400, `[{"path":"request.client","code":"format_mismatch"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude"}}`, 400, `[{"path":"request.purpose","code":"required"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude opus","client":"claude","format":"claude","purpose":"main"}}`, 400, `[{"path":"request.model","code":"invalid_name"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude","purpose":"main","input_tokens":2147483648}}`, 400, `[{"path":"request.input_tokens","code":"out_of_range"}]`},
		{previewPath, `{` + draft + `}`, 400, `[{"path":"request","code":"required"}]`},
		{previewPath, `{"schema_version":1,"policy":{"version":1,"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}},"request":` + opusRequest + `}`, 422, `[{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}]`},
		{validatePath, `{"schema_version":2,"policy":{"version":1}}`, 400, `[{"path":"schema_version","code":"unsupported_version"}]`},
		{validatePath, `{"policy":{"version":1}}`, 400, `[{"path":"schema_version","code":"required"}]`},
		{validatePath, `{"schema_version":1,"schema_version":1,"policy":{"version":1}}`, 400, `[{"path":"body","code":"duplicate_key"}]`},
		{validatePath, `{"schema_version":1,"policy":{"version":1,"version":1}}`, 422, `[{"path":"policy.version","code":"duplicate_key"}]`},
		{validatePath, `schema_version: 1`, 400, `[{"path":"body","code":"invalid_json"}]`},
		{validatePath, `[]`, 400, `[{"path":"body","code":"expected_object"}]`},
		{validatePath, `{"schema_version":1,"policy":{"version":1,"context_lengths":{"m":1}},"pad":"` + strings.Repeat("x", 1<<20) + `"}`, 413, `[{"path":"body","code":"too_large"}]`},
	} {
		status, doc := operation(t, http.MethodPost, tc.path, tc.body, nil)
		if status != tc.status || doc.Get("valid").Bool() || doc.Get("digest").Exists() || doc.Get("errors").Raw != tc.errors ||
			strings.Contains(doc.Raw, "sk-made-up") || strings.Contains(doc.Raw, "made-up words") {
			t.Fatalf("%s %.120s = %d %s", tc.path, tc.body, status, doc.Raw)
		}
	}
}

// A preview runs the pick's own evaluator on the readings and accounts held now, under the draft
// and never the running settings, and changes nothing: no host call, reading, binding or setting.
// The real pick on the same clock and offer then does what it said.
func TestPreviewOperation(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "claude-a.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "claude-b.json", AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
			{ID: "claude-c.json", AuthIndex: "3", Provider: "claude", Email: "cy@example.com"},
		}
		h.usage = map[string]func() (int, string){
			"claude-a.json": usageWithOpus(24*time.Hour, 100, ""), // its week resets first, but Opus's is used up
			"claude-b.json": usageWithOpus(3*24*time.Hour, 20, ""),
			"claude-c.json": usageWithOpus(2*24*time.Hour, 20, ""),
		}
		pollOnce(t.Context(), 0, false)
		readServed()
		calls, host := 0, callHost
		callHost = func(method string, payload any) (json.RawMessage, error) {
			calls++
			return host(method, payload)
		}
		running := state.Config()
		preview := func(draft, request string) gjson.Result {
			t.Helper()
			before, made := state.Export(), calls
			status, doc := previewDraft(t, draft, request)
			if status != http.StatusOK || !doc.Get("valid").Bool() || doc.Get("preview.decision").Raw == "" {
				t.Fatalf("preview %d %s", status, doc.Raw)
			}
			if calls != made || !reflect.DeepEqual(state.Export(), before) || !reflect.DeepEqual(state.Config(), running) {
				t.Fatalf("the preview called the host %d times or changed the state or settings", calls-made)
			}
			return doc
		}

		doc := preview(`{"version":1}`, opusRequest)
		d := doc.Get("preview.decision")
		if doc.Get("digest").Str != defaultDigest || d.Get("outcome").Str != core.OutcomePick || d.Get("auth_id").Str != "claude-c.json" ||
			d.Get("label").Str == "" || d.Get("offer").Str != "assumed" || d.Get("rows.#").Int() != 3 || d.Get("rows.2.reason_code").Str != core.RankUsedUp {
			t.Fatalf("default draft %s", doc.Raw)
		}
		if doc.Get("preview.stop").Type != gjson.Null || doc.Get("preview.effects").Raw != `["bind_session"]` ||
			!strings.HasPrefix(doc.Get("preview.snapshot_id").Str, "pool-test:") || doc.Get("preview.request").Raw != opusRequest {
			t.Fatalf("stop, effects, snapshot or request %s", doc.Get("preview").Raw)
		}
		// The 0.4.1-style Ledger preview on the same snapshot agrees.
		status, body := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {"claude-opus-5-5"}})
		if ledger := gjson.GetBytes(body, "preview"); status != http.StatusOK || ledger.Get("auth_id").Str != d.Get("auth_id").Str ||
			ledger.Get("rows.#.auth_id").Raw != d.Get("rows.#.auth_id").Raw || ledger.Get("rows.#.reason_code").Raw != d.Get("rows.#.reason_code").Raw {
			t.Fatalf("Ledger %s, preview %s", ledger.Raw, d.Raw)
		}
		// The model's context window under the draft and where it comes from: an override of the
		// exact name, of the name without suffix or case, else the family's built-in size, beside
		// what a fit check counts for a request that names its size. The model view says the same of
		// what runs.
		for _, tc := range []struct{ draft, request, want string }{
			{`{"version":1}`, opusRequest, `{"tokens":1000000,"source":"family","key":"claude-opus-5"}`},
			{`{"version":1,"context_lengths":{"claude-opus-5-5":200000}}`, strings.Replace(opusRequest, `"main"`, `"main","input_tokens":248000`, 1),
				`{"tokens":200000,"source":"exact","key":"claude-opus-5-5","need_tokens":280000}`},
			{`{"version":1,"context_lengths":{"claude-opus-5-5":200000}}`, strings.Replace(opusRequest, `claude-opus-5-5`, `Claude-Opus-5-5[1m]`, 1),
				`{"tokens":200000,"source":"normalized","key":"claude-opus-5-5"}`},
			{`{"version":1}`, strings.Replace(opusRequest, `claude-opus-5-5`, `claude-mystery`, 1), `{"tokens":0,"source":"unknown"}`},
		} {
			if got := preview(tc.draft, tc.request).Get("preview.context").Raw; got != tc.want {
				t.Fatalf("%s %s: context %s, want %s", tc.draft, tc.request, got, tc.want)
			}
		}
		if got := gjson.GetBytes(body, "serving.context").Raw; got != `{"tokens":1000000,"source":"family","key":"claude-opus-5"}` {
			t.Fatalf("model view context %s", got)
		}
		calls = 0

		// A floor above what is left makes B and C low under the draft alone.
		low := preview(`{"version":1,"min_five_hour_left_percent":95}`, opusRequest).Get("preview.decision")
		if low.Get("rows.#.reason_code").Raw != `["five_hour_low","five_hour_low","used_up"]` || low.Get("rows.0.reason_params.floor_percent").Str != "95" {
			t.Fatalf("floor 95 %s", low.Raw)
		}
		if again := preview(`{"version":1}`, opusRequest).Get("preview.decision"); again.Get("rows.0.reason_code").Str != core.RankReady {
			t.Fatalf("the draft floor stayed: %s", again.Raw)
		}

		// A provider with no account is left to the proxy.
		codex := preview(`{"version":1}`, `{"provider":"codex","model":"gpt-6-sol","client":"codex","format":"openai-response","purpose":"side","input_tokens":1200}`)
		if codex.Get("preview.stop").Raw != `{"code":"host_selects","params":{"why":"no_candidates"}}` || codex.Get("preview.effects").Raw != `[]` ||
			codex.Get("preview.request.input_tokens").Int() != 1200 {
			t.Fatalf("no account %s", codex.Get("preview").Raw)
		}

		if got := pickOf(t, "s-new", "claude-a.json", "claude-b.json", "claude-c.json"); got != d.Get("auth_id").Str {
			t.Fatalf("the pick took %s where the preview said %s", got, d.Get("auth_id").Str)
		}
	})
}

// When every account the request could use is used up, no stop is qualified: the preview says the
// pick still sends the request to the chosen account, and when the first one serves again.
func TestPreviewNamesAnUnqualifiedStop(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "claude-a.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "claude-b.json", AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
		}
		h.usage = map[string]func() (int, string){
			"claude-a.json": usageWithOpus(24*time.Hour, 100, ""),
			"claude-b.json": usageWithOpus(3*24*time.Hour, 100, ""),
		}
		pollOnce(t.Context(), 0, false)
		readServed()
		before := state.Export()
		status, doc := previewDraft(t, `{"version":1}`, opusRequest)
		stop := doc.Get("preview.stop")
		if status != http.StatusOK || stop.Get("code").Str != "unqualified_stop" || stop.Get("params.rank").Str != core.RankUsedUp ||
			stop.Get("retry_at").Str != doc.Get("preview.decision.retry_at").Str || stop.Get("retry_at").Str == "" || !reflect.DeepEqual(state.Export(), before) {
			t.Fatalf("%d %s", status, doc.Raw)
		}
		if got := pickOf(t, "s-new", "claude-a.json", "claude-b.json"); got != doc.Get("preview.decision.auth_id").Str {
			t.Fatalf("the pick took %s where the preview said %s", got, doc.Get("preview.decision.auth_id").Str)
		}
	})
}
