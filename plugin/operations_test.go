package main

import (
	"encoding/json"
	"fmt"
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
	// The same digest as loading the settings file.
	defaultDigest = "7521a448333072559cdeac0f25b43df9140c4809eb5d8ab9d75f93f4490435dc"
	pollDigest    = "3df525125fea0d0ab6f34badfd1b2dd781ac1c173232849ac9896721801bb5ea"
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
					if status, body := operation(t, method, prefix+name, `{"schema_version":1,"policy":{},"request":`+opusRequest+`}`, key); status != http.StatusNotFound {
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
	snap := p.load("policy: {idle_poll_minutes: 17}\n", true)
	status, doc := operation(t, http.MethodGet, schemaPath, "", nil)
	if status != http.StatusOK || doc.Get("schema_version").Int() != 1 || doc.Get("defaults.digest").Str != defaultDigest ||
		doc.Get("defaults.policy.recovery.max_rest_minutes").Int() != 60 || doc.Get("locales").Raw != `["en","ru","zh-CN","zh-TW"]` {
		t.Fatalf("%d %s", status, doc.Raw)
	}
	if doc.Get("schema.$defs.policy.properties.idle_poll_minutes.x-unit").Str != "minutes" || doc.Get("schema.properties.policy.x-owner").Str != "plugins.configs.quota-pilot.policy" {
		t.Fatalf("field metadata %s", doc.Get("schema").Raw)
	}
	caps := doc.Get("capabilities")
	if caps.Get("validate").Bool() != true || caps.Get("preview").Bool() != true ||
		caps.Get("options").Raw != `{"account_order":true,"accounts_in_use":true,"claude_extra_usage":true,"context_lengths":true,"fallback_map":true,"idle_poll_minutes":true,"min_five_hour_left_percent":true,"recovery":true,"switching":true,"transfer":true,"transfer.remind_below_percent":true}` {
		t.Fatalf("capabilities %s", caps.Raw)
	}
	if doc.Get("server.boot_id").Str != snap.Get("boot_id").Str || doc.Get("server.version").Str != version ||
		doc.Get("active.digest").Str != pollDigest {
		t.Fatalf("server and active %s", doc.Raw)
	}
	// The running policy in full, defaults filled in, for an editor's draft to start from.
	if doc.Get("active.effective.idle_poll_minutes").Int() != 17 ||
		doc.Get("active.effective.recovery.max_rest_minutes").Int() != 60 || doc.Get("active.effective.account_order").Raw != `{}` {
		t.Fatalf("active effective %s", doc.Get("active").Raw)
	}
	p.load("policy: {recovery: {first_rest_minutes: 40, max_rest_minutes: 20}}\n", false)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.digest").Str != pollDigest ||
		doc.Get("active.rejection").Raw != `{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}` ||
		doc.Get("active.effective.idle_poll_minutes").Int() != 17 {
		t.Fatalf("a rejected reload %s", doc.Get("active").Raw)
	}
	// A rejected reload suspends the payer rules, which the last good policy still lists for the
	// editor, beside the file's policy with its rejected value.
	sel, _ := madeUpPrincipal(t)
	withRule := "policy: {idle_poll_minutes: 12, claude_extra_usage: [" + payerRuleYAML(sel, ", automatic: true") + "]}\n"
	p.load(withRule, true)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.effective.claude_extra_usage.#").Int() != 1 || doc.Get("active.file").Exists() {
		t.Fatalf("a payer rule %s", doc.Get("active").Raw)
	}
	p.load(strings.Replace(withRule, sel, "team-laptop", 1), false)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.rejection.path").Str != "policy.claude_extra_usage[0].payer_scope" ||
		activeRules() != nil || doc.Get("active.effective.claude_extra_usage.0.payer_scope").Str != sel ||
		doc.Get("active.effective.idle_poll_minutes").Int() != 12 || doc.Get("active.file.claude_extra_usage.0.payer_scope").Str != "team-laptop" {
		t.Fatalf("rules after a rejected reload %s", doc.Get("active").Raw)
	}
	// No settings run the shipped defaults, which is the policy shown.
	p.load("enabled: true\n", true)
	if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.effective.idle_poll_minutes").Int() != 10 || doc.Get("active.digest").Str != defaultDigest {
		t.Fatalf("unconfigured %s", doc.Get("active").Raw)
	}

}

// Saving from Settings after a rejected reload never drops a payer rule the owner kept. The draft
// starts from the file's policy, its bad value included, so correcting that value and saving writes
// the rules back and the next load runs them. A file with no policy mapping to read leaves the last
// good policy to edit, its rules included, and saving that runs them again.
func TestARejectedReloadKeepsPayerRulesToEdit(t *testing.T) {
	p := newPanel(t)
	sel, _ := madeUpPrincipal(t)
	rule := payerRuleYAML(sel, ", automatic: true")
	p.load("policy: {idle_poll_minutes: 12, claude_extra_usage: ["+rule+"]}\n", true)
	want := activeRules()
	if len(want) != 1 {
		t.Fatalf("rules %v", want)
	}
	schema := func() gjson.Result {
		t.Helper()
		_, doc := operation(t, http.MethodGet, schemaPath, "", nil)
		return doc.Get("active")
	}

	p.load("policy: {idle_poll_minutes: 0, claude_extra_usage: ["+rule+"]}\n", false)
	active := schema()
	if activeRules() != nil || active.Get("rejection").Raw != `{"path":"policy.idle_poll_minutes","code":"out_of_range"}` ||
		active.Get("effective.claude_extra_usage.#").Int() != 1 || active.Get("file.idle_poll_minutes").Raw != "0" ||
		active.Get("file.claude_extra_usage.0.payer_scope").Str != sel || active.Get("file.claude_extra_usage.0.automatic").Raw != "true" ||
		active.Get("file.recovery.max_rest_minutes").Int() != 60 {
		t.Fatalf("rejected %s, rules %v", active.Raw, activeRules())
	}
	if status, doc := validate(t, active.Get("file").Raw); status != http.StatusUnprocessableEntity ||
		doc.Get("errors.0").Raw != active.Get("rejection").Raw {
		t.Fatalf("the file's draft checks as %d %s", status, doc.Raw)
	}
	corrected := strings.Replace(active.Get("file").Raw, `"idle_poll_minutes":0`, `"idle_poll_minutes":30`, 1)
	if status, doc := validate(t, corrected); status != http.StatusOK {
		t.Fatalf("corrected draft %d %s", status, doc.Raw)
	}
	p.load(`{"policy":`+corrected+"}\n", false)
	if !reflect.DeepEqual(activeRules(), want) || state.Config().IdlePollMinutes != 30 || schema().Get("file").Exists() {
		t.Fatalf("after the save, rules %v, %s", activeRules(), schema().Raw)
	}

	p.load("policy: [1]\n", false)
	active = schema()
	if activeRules() != nil || active.Get("rejection").Raw != `{"path":"policy","code":"expected_object"}` || active.Get("file").Exists() ||
		active.Get("effective.claude_extra_usage.0.payer_scope").Str != sel || active.Get("effective.idle_poll_minutes").Int() != 30 {
		t.Fatalf("unreadable %s, rules %v", active.Raw, activeRules())
	}
	p.load(`{"policy":`+active.Get("effective").Raw+"}\n", false)
	if !reflect.DeepEqual(activeRules(), want) {
		t.Fatalf("after saving the last good policy, rules %v", activeRules())
	}
}

// A hand-edited file with a floor of 0, the rejection, and a listed Claude order repeating a
// reference: the draft holds the order as written, so correcting the floor alone still fails the
// check at the order and no save drops it. Correcting both loads both.
func TestARejectedDraftKeepsAnInvalidAccountOrder(t *testing.T) {
	p := newPanel(t)
	p.load("policy: {}\n", true)
	p.load("policy: {min_five_hour_left_percent: 0, account_order: {claude: {by: listed, accounts: [acc_a1, acc_b2, acc_b2]}}}\n", false)
	_, doc := operation(t, http.MethodGet, schemaPath, "", nil)
	active := doc.Get("active")
	if active.Get("rejection").Raw != `{"path":"policy.min_five_hour_left_percent","code":"out_of_range"}` ||
		active.Get("file.account_order.claude").Raw != `{"by":"listed","accounts":["acc_a1","acc_b2","acc_b2"]}` {
		t.Fatalf("rejected %s", active.Raw)
	}
	floor := strings.Replace(active.Get("file").Raw, `"min_five_hour_left_percent":0`, `"min_five_hour_left_percent":25`, 1)
	if status, verdict := validate(t, floor); status != http.StatusUnprocessableEntity ||
		verdict.Get("errors").Raw != `[{"path":"policy.account_order[0].accounts","code":"duplicate_item"}]` {
		t.Fatalf("floor corrected: %d %s", status, verdict.Raw)
	}
	both := strings.Replace(floor, `["acc_a1","acc_b2","acc_b2"]`, `["acc_a1","acc_b2"]`, 1)
	if status, verdict := validate(t, both); status != http.StatusOK {
		t.Fatalf("both corrected: %d %s", status, verdict.Raw)
	}
	p.load(`{"policy":`+both+"}\n", false)
	if order := state.Config().AccountOrder["claude"]; order.By != "listed" || !reflect.DeepEqual(order.Accounts, []string{"acc_a1", "acc_b2"}) {
		t.Fatalf("loaded order %+v", order)
	}
}

// Validation checks a draft with the loader's compiler: a structurally valid but impossible draft
// fails with its path and gets no digest; equal meanings share the digest the loader applies.
func TestValidateOperation(t *testing.T) {
	p := newPanel(t)
	p.load("enabled: true\n", true)
	status, doc := validate(t, `{"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}}`)
	if status != http.StatusUnprocessableEntity || doc.Get("valid").Bool() || doc.Get("digest").Exists() || doc.Get("effective").Exists() ||
		doc.Get("errors").Raw != `[{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}]` {
		t.Fatalf("first rest above the cap = %d %s", status, doc.Raw)
	}
	for _, draft := range []string{
		`{"idle_poll_minutes":17}`,
		`{"switching":{},"idle_poll_minutes":17,"min_five_hour_left_percent":25.00,"context_lengths":{}}`,
		`{"recovery":{"max_rest_minutes":60,"first_rest_minutes":5},"idle_poll_minutes":17}`,
	} {
		status, doc := validate(t, draft)
		if status != http.StatusOK || !doc.Get("valid").Bool() || doc.Get("digest").Str != pollDigest || doc.Get("effective.idle_poll_minutes").Int() != 17 ||
			doc.Get("effective.switching.refill_soon_minutes").Int() != 30 || doc.Get("errors").Raw != `[]` || doc.Get("warnings").Raw != `[]` {
			t.Fatalf("%s = %d %s", draft, status, doc.Raw)
		}
	}
	// A valid draft says what its polling interval sets, in the plugin's own terms.
	if _, doc := validate(t, `{"idle_poll_minutes":17}`); doc.Get("timing").Raw != `{"stale_after_minutes":39,"idle_pause_minutes":15}` {
		t.Fatalf("timing %s", doc.Raw)
	}
	// Every bad field is named at once, each at its own path, and a cross-field check still runs.
	status, doc = validate(t, `{"min_five_hour_left_percent":0,"idle_poll_minutes":1441,"recovery":{"first_rest_minutes":40,"max_rest_minutes":20},"context_lengths":{"claude-opus-5-5":null}}`)
	if status != http.StatusUnprocessableEntity || doc.Get("timing").Exists() || doc.Get("errors").Raw != `[{"path":"policy.min_five_hour_left_percent","code":"out_of_range"},`+
		`{"path":"policy.idle_poll_minutes","code":"out_of_range"},{"path":"policy.context_lengths[0]","code":"expected_number"},`+
		`{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}]` {
		t.Fatalf("several problems = %d %s", status, doc.Raw)
	}
	// A draft and the same document loaded as the settings file go through one compiler: the file
	// names the first of validate's problems, and an emptied field is a missing number, never a zero.
	bad := `{"min_five_hour_left_percent":0,"idle_poll_minutes":1441,"switching":{"refill_soon_minutes":null},"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}}`
	_, doc = validate(t, bad)
	_, first := policy.Read([]byte(`{"policy":` + bad + `}`))
	if fromFile, _ := json.Marshal(first); doc.Get("errors.0").Raw != string(fromFile) ||
		!strings.Contains(doc.Get("errors").Raw, `{"path":"policy.switching.refill_soon_minutes","code":"expected_number"}`) {
		t.Fatalf("validate %s, file %s", doc.Get("errors").Raw, fromFile)
	}
	_, valid := validate(t, `{"min_five_hour_left_percent":12.5,"context_lengths":{"Claude-Opus-5-5[1m]":900000}}`)
	snap := p.load("policy: {min_five_hour_left_percent: 12.5, context_lengths: {\"Claude-Opus-5-5[1m]\": 900000}}\n", false)
	if d := valid.Get("digest").Str; d == "" || d == pollDigest || snap.Get("policy.digest").Str != d {
		t.Fatalf("validated %s, applied %s", valid.Raw, snap.Get("policy").Raw)
	}
	if _, doc := operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.digest").Str != valid.Get("digest").Str {
		t.Fatalf("schema reports %s", doc.Get("active").Raw)
	}
	// Every JSON escape reads as JSON defines it, including an escaped slash and a surrogate pair.
	status, doc = validate(t, `{"context_lengths":{"vendor\/m1":5,"m\ud83d\ude00":6}}`)
	if status != http.StatusOK || doc.Get("effective.context_lengths").Raw != `{"m😀":6,"vendor/m1":5}` {
		t.Fatalf("escapes = %d %s", status, doc.Raw)
	}
	for _, tc := range []struct {
		draft, errors string
	}{
		{`{"idle_poll_minutes":0}`, `[{"path":"policy.idle_poll_minutes","code":"out_of_range"}]`},
		{`{"switching":{"refill_soon_minutes":61}}`, `[{"path":"policy.switching.refill_soon_minutes","code":"out_of_range"}]`},
		{`{"account_order":{"claude":{"by":"most_left"},"gemini":{"by":"listed","accounts":["acc_A1"]}}}`, `[{"path":"policy.account_order[1]","code":"unsupported_provider"}]`},
		{`{"account_order":{"claude":{"by":"listed","accounts":[]}}}`, `[{"path":"policy.account_order[0].accounts","code":"array_size"}]`},
		{`{"account_order":{"claude":{"by":"listed","accounts":["acc_a1","acc_x"]}}}`, `[{"path":"policy.account_order[0].accounts[1]","code":"invalid_name"}]`},
		{`{"account_order":{"claude":{"by":"most_left","accounts":["acc_a1"]}}}`, `[{"path":"policy.account_order[0]","code":"invalid_order"}]`},
		{`{"fallback_map":{"claude:m-1":[{"provider":"claude","model":"n-2","mode":"auto"}],"claude:n*":[{"provider":"claude","model":"m-1","mode":"auto"}]}}`, `[{"path":"policy.fallback_map[0][0].model","code":"automatic_cycle"}]`},
		{`{"transfer":{"mode":"manual","remind_below_percent":10}}`, `[{"path":"policy.transfer.remind_below_percent","code":"incompatible_mode"}]`},
		{`{"recovery":{"retry_window_seconds":11}}`, `[{"path":"policy.recovery.retry_window_seconds","code":"out_of_range"}]`},
		{`{"api_key":"sk-made-up"}`, `[{"path":"policy","code":"unknown_field"}]`},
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
	draft := `"schema_version":1,"policy":{}`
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
		{previewPath, `{` + draft + `,"request":{"provider":"claude","client":"claude","format":"claude","purpose":"main"}}`, 400, `[{"path":"request.model","code":"required"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"[1m]","client":"claude","format":"claude","purpose":"main"}}`, 400, `[{"path":"request.model","code":"invalid_name"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude opus","client":"claude","format":"claude","purpose":"main"}}`, 400, `[{"path":"request.model","code":"invalid_name"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude","purpose":"main","input_tokens":2147483648}}`, 400, `[{"path":"request.input_tokens","code":"out_of_range"}]`},
		{previewPath, `{` + draft + `,"request":{"provider":"claude","model":"claude-opus-5-5","client":"claude","format":"claude","purpose":"main","body_bytes":3000}}`, 400, `[{"path":"request","code":"unknown_field"}]`},
		{previewPath, `{` + draft + `,"request":{"max_output":0}}`, 400, `[{"path":"request.max_output","code":"out_of_range"}]`},
		{previewPath, `{` + draft + `}`, 400, `[{"path":"request","code":"required"}]`},
		{previewPath, `{"schema_version":1,"policy":{"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}},"request":` + opusRequest + `}`, 422, `[{"path":"policy.recovery.first_rest_minutes","code":"above_max_rest"}]`},
		{validatePath, `{"schema_version":2,"policy":{}}`, 400, `[{"path":"schema_version","code":"unsupported_version"}]`},
		{validatePath, `{"policy":{}}`, 400, `[{"path":"schema_version","code":"required"}]`},
		{validatePath, `{"schema_version":1,"schema_version":1,"policy":{}}`, 400, `[{"path":"body","code":"duplicate_key"}]`},
		{validatePath, `{"schema_version":1,"policy":{"switching":{},"switching":{}}}`, 422, `[{"path":"policy.switching","code":"duplicate_key"}]`},
		{validatePath, `schema_version: 1`, 400, `[{"path":"body","code":"invalid_json"}]`},
		{validatePath, `[]`, 400, `[{"path":"body","code":"expected_object"}]`},
		{validatePath, `{"schema_version":1,"policy":{"context_lengths":{"m":1}},"pad":"` + strings.Repeat("x", 1<<20) + `"}`, 413, `[{"path":"body","code":"too_large"}]`},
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

		doc := preview(`{}`, opusRequest)
		d := doc.Get("preview.decision")
		if doc.Get("digest").Str != defaultDigest || d.Get("outcome").Str != core.OutcomePick || d.Get("auth_id").Str != "claude-c.json" ||
			d.Get("label").Str == "" || d.Get("offer").Str != "assumed" || d.Get("rows.#").Int() != 3 || d.Get("rows.2.reason_code").Str != core.RankUsedUp {
			t.Fatalf("default draft %s", doc.Raw)
		}
		if doc.Get("preview.stop").Type != gjson.Null || doc.Get("preview.effects").Raw != `["bind_session"]` ||
			!strings.HasPrefix(doc.Get("preview.snapshot_id").Str, "pool-test:") || doc.Get("preview.request").Raw != opusRequest {
			t.Fatalf("stop, effects, snapshot or request %s", doc.Get("preview").Raw)
		}
		// The Ledger preview on the same snapshot agrees.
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
			{`{}`, opusRequest, `{"tokens":1000000,"source":"family","key":"claude-opus-5"}`},
			{`{"context_lengths":{"claude-opus-5-5":200000}}`, strings.Replace(opusRequest, `"main"`, `"main","input_tokens":248000`, 1),
				`{"tokens":200000,"source":"exact","key":"claude-opus-5-5","need_tokens":280000}`},
			{`{"context_lengths":{"claude-opus-5-5":200000}}`, strings.Replace(opusRequest, `claude-opus-5-5`, `Claude-Opus-5-5[1m]`, 1),
				`{"tokens":200000,"source":"normalized","key":"claude-opus-5-5"}`},
			{`{"context_lengths":{"claude-opus-5-5":3000}}`, strings.Replace(opusRequest, `"main"`, `"main","input_tokens":2600,"max_output":400`, 1),
				`{"tokens":3000,"source":"exact","key":"claude-opus-5-5","need_tokens":3000}`},
			{`{}`, strings.Replace(opusRequest, `claude-opus-5-5`, `claude-mystery`, 1), `{"tokens":0,"source":"unknown"}`},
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
		low := preview(`{"min_five_hour_left_percent":95}`, opusRequest).Get("preview.decision")
		if low.Get("rows.#.reason_code").Raw != `["five_hour_low","five_hour_low","used_up"]` || low.Get("rows.0.reason_params.floor_percent").Str != "95" {
			t.Fatalf("floor 95 %s", low.Raw)
		}
		if again := preview(`{}`, opusRequest).Get("preview.decision"); again.Get("rows.0.reason_code").Str != core.RankReady {
			t.Fatalf("the draft floor stayed: %s", again.Raw)
		}

		// A provider with no account is left to the proxy.
		codex := preview(`{}`, `{"provider":"codex","model":"gpt-6-sol","client":"codex","format":"openai-response","purpose":"side","input_tokens":1200}`)
		if codex.Get("preview.stop").Raw != `{"code":"no_offer"}` || codex.Get("preview.decision.reason_code").Str != "host_selects" || codex.Get("preview.effects").Raw != `[]` ||
			codex.Get("preview.request.input_tokens").Int() != 1200 || strings.Contains(codex.Get("preview.decision").Raw, "offer_assumed") {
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
		status, doc := previewDraft(t, `{}`, opusRequest)
		stop := doc.Get("preview.stop")
		if status != http.StatusOK || stop.Get("code").Str != core.RankUsedUp || stop.Get("code").Str != doc.Get("preview.decision.stop.code").Str ||
			stop.Get("retry_at").Str != doc.Get("preview.decision.retry_at").Str || stop.Get("retry_at").Str == "" || !reflect.DeepEqual(state.Export(), before) {
			t.Fatalf("%d %s", status, doc.Raw)
		}
		if got := pickOf(t, "s-new", "claude-a.json", "claude-b.json"); got != doc.Get("preview.decision.auth_id").Str {
			t.Fatalf("the pick took %s where the preview said %s", got, doc.Get("preview.decision.auth_id").Str)
		}
	})
}

// A request the choice of accounts would stop has the same form of stop, with the time the account in use
// is back and none of the fields of a held route, and no effect.
func TestPreviewGivesTheTimeOfAStopOfTheChoice(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "claude-a.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "claude-b.json", AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
		}
		back := time.Now().Add(24 * time.Hour).UTC().Truncate(time.Second)
		h.usage = map[string]func() (int, string){
			"claude-a.json": func() (int, string) {
				return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":10,"resets_at":%q},"seven_day":{"utilization":100,"resets_at":%q}}`,
					time.Now().Add(time.Hour).UTC().Format(time.RFC3339), back.Format(time.RFC3339))
			},
			"claude-b.json": usageWithOpus(3*24*time.Hour, 20, ""),
		}
		pollOnce(t.Context(), 0, false)
		readServed()
		var entries []string
		for i, file := range h.files {
			info := core.CredInfo{ID: file.ID, Index: file.AuthIndex, Provider: file.Provider, Email: file.Email}
			reference, _ := state.SetLoginIdentity(info, fmt.Sprintf("claude:0000000%d-0000-4000-8000-000000000000/12345678-1234-4123-8123-abcdef012345", i), "", true)
			if reference == "" {
				t.Fatal("no reference")
			}
			entries = append(entries, fmt.Sprintf(`%q:{"in_use":%t}`, reference, i == 0))
		}
		status, doc := previewDraft(t, `{"accounts_in_use":{"claude":{"when_used_up":"stop","accounts":{`+strings.Join(entries, ",")+`}}}}`, opusRequest)
		if want := fmt.Sprintf(`{"code":"used_up","retry_at":%q}`, back.Format(time.RFC3339)); status != http.StatusOK ||
			doc.Get("preview.stop").Raw != want || doc.Get("preview.decision.outcome").Str != core.OutcomeStop || doc.Get("preview.effects").Raw != `[]` {
			t.Fatalf("%d, want the stop %s: %s", status, want, doc.Raw)
		}
	})
}

func TestReplacementProblemNamesTheSubmittedSourceAndRow(t *testing.T) {
	newPanel(t)
	for _, tc := range []struct{ source, step, field, code string }{
		{"claude:m-1", `{"provider":"claude","model":"n-2","mode":"ask"}`, "mode", "local_ask"},
		{"codex:m-1", `{"provider":"claude","model":"n-2","mode":"ask"}`, "mode", "unsupported_ask"},
		{"claude:m-1", `{"provider":"gemini","model":"gemini-3","mode":"ask"}`, "mode", "unsupported_ask"},
		{"claude:m-1", `{"provider":"claude","mode":"auto"}`, "model", "required"},
		{"claude:m-1", `{"provider":"claude","model":"first-1","mode":"auto"}`, "model", "duplicate_target"},
		{"claude:m*", `{"provider":"claude","model":"M-2(high)","mode":"auto"}`, "model", "automatic_cycle"},
	} {
		src, _, _ := strings.Cut(tc.source, ":")
		status, doc := validate(t, fmt.Sprintf(`{"fallback_map":{"claude:z-9":[],"%s":[{"provider":"%s","model":"first-1","mode":"auto"},%s]}}`, tc.source, src, tc.step))
		if status != 422 || doc.Get("errors.0.path").Str != "policy.fallback_map[1][1]."+tc.field || doc.Get("errors.0.code").Str != tc.code {
			t.Errorf("%s: %d %s", tc.code, status, doc.Get("errors").Raw)
		}
	}
}

func TestReplacementWarningsFollowTheDraftOrder(t *testing.T) {
	newPanel(t)
	state = core.New("replacement-check", nil)
	state.UpdateInventory([]core.CredInfo{{ID: "one", Provider: "claude"}})
	manualWeek(t, time.Now(), "one", "claude", 0.5)
	// Only the registry names the second: a key of the proxy's config, which leaves its provider unchecked.
	state.UpdateRegistry([]core.Registered{{ID: "one", Provider: "claude", Models: []string{contractModel, "studio"}}, {ID: "key", Provider: "codex", Models: []string{"gpt-6.1-sol"}}})
	status, doc := validate(t, `{"context_lengths":{"studio":100000},"fallback_map":{"claude:claude-opus-5-5":[{"provider":"claude","model":"studio","mode":"auto"},{"provider":"claude","model":"missing-1","mode":"auto"}],"claude:claude-opus*":[{"provider":"codex","model":"gpt-6.1-sol","mode":"ask"}]}}`)
	if status != 200 || doc.Get("warnings.0.path").Str != "policy.fallback_map[0][1].model" || doc.Get("warnings.0.code").Str != "target_unserved" ||
		doc.Get("warnings.1.path").Str != "policy.fallback_map[1]" || doc.Get("warnings.1.code").Str != "source_shadowed" ||
		doc.Get("warnings.2.code").Str != "target_unchecked" {
		t.Fatalf("status %d warnings %s", status, doc.Get("warnings").Raw)
	}
}

// A rule a more specific one hides is one problem of the rule, however many steps it lists.
func TestAShadowedSourceWarnsOnce(t *testing.T) {
	newPanel(t)
	state = core.New("replacement-check", nil)
	state.UpdateInventory([]core.CredInfo{{ID: "one", Provider: "claude"}})
	manualWeek(t, time.Now(), "one", "claude", 0.5)
	state.UpdateRegistry([]core.Registered{{ID: "one", Provider: "claude", Models: []string{contractModel, "studio", "atelier", "loft"}}})
	status, doc := validate(t, `{"context_lengths":{"studio":100000,"atelier":100000,"loft":100000},"fallback_map":{"claude:claude-opus-5-5":[{"provider":"claude","model":"studio","mode":"auto"}],"claude:claude-opus*":[{"provider":"claude","model":"studio","mode":"auto"},{"provider":"claude","model":"atelier","mode":"auto"},{"provider":"claude","model":"loft","mode":"auto"}]}}`)
	var shadowed []string
	for _, w := range doc.Get("warnings").Array() {
		if w.Get("code").Str == "source_shadowed" {
			shadowed = append(shadowed, w.Get("path").Str)
		}
	}
	if status != 200 || !reflect.DeepEqual(shadowed, []string{"policy.fallback_map[1]"}) {
		t.Fatalf("status %d warnings %s", status, doc.Get("warnings").Raw)
	}
}

func TestQuestionBlocksOnlyWhileAvailable(t *testing.T) {
	newPanel(t)
	state = core.New("replacement-check", nil)
	state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "x", Provider: "codex"}})
	state.UpdateRegistry([]core.Registered{{ID: "a", Provider: "claude", Models: []string{fableModel, contractModel}}, {ID: "x", Provider: "codex", Models: []string{contractCodexModel}}})
	manualWeek(t, time.Now(), "a", "claude", 0.5)
	manualWeek(t, time.Now(), "x", "codex", 0.5)
	for _, mode := range []string{"suggest", "manual", "off"} {
		status, doc := validate(t, fmt.Sprintf(`{"transfer":{"mode":%q},"fallback_map":{"claude:claude-fable*":[{"provider":"codex","model":"gpt-6.1-sol","mode":"ask"},{"provider":"claude","model":"claude-opus-5-5","mode":"auto"}]}}`, mode))
		blocked := doc.Get("warnings.0.path").Str == "policy.fallback_map[0][1].model" && doc.Get("warnings.0.code").Str == "step_unreachable"
		if status != 200 || blocked != (mode == "suggest") || doc.Get("effective.fallback_map.claude:claude-fable*.#").Int() != 2 {
			t.Fatalf("%s: %d %s", mode, status, doc.Get("warnings").Raw)
		}
	}
}
