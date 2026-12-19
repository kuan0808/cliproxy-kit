package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
	"gopkg.in/yaml.v3"
)

type panel struct {
	t      *testing.T
	file   string
	fields []pluginapi.ConfigField
}

func newPanel(t *testing.T) *panel {
	t.Setenv("HOME", t.TempDir())
	previous, host := state, callHost
	callHost = func(string, any) (json.RawMessage, error) { return json.RawMessage(`{"files":[]}`), nil }
	t.Cleanup(func() { stopLoops(); loaded = sync.Once{}; state, callHost = previous, host })
	return &panel{t: t, file: filepath.Join(t.TempDir(), "settings.yaml")}
}

func (p *panel) call(method string, request, response any) {
	p.t.Helper()
	raw, err := json.Marshal(request)
	if err != nil {
		p.t.Fatal(err)
	}
	out, err := handleMethod(method, raw)
	if err != nil {
		p.t.Fatal(err)
	}
	var env envelope
	if err = json.Unmarshal(out, &env); err != nil || !env.OK {
		p.t.Fatalf("response %s", out)
	}
	if err = json.Unmarshal(env.Result, response); err != nil {
		p.t.Fatal(err)
	}
}

func (p *panel) load(settings string, restart bool) gjson.Result {
	p.t.Helper()
	if err := os.WriteFile(p.file, []byte(settings), 0600); err != nil {
		p.t.Fatal(err)
	}
	data, err := os.ReadFile(p.file)
	if err != nil {
		p.t.Fatal(err)
	}
	method := pluginabi.MethodPluginReconfigure
	if restart {
		stopLoops()
		loaded = sync.Once{}
		state = core.New(newBootID(), nil)
		method = pluginabi.MethodPluginRegister
	}
	var registered struct{ Metadata pluginapi.Metadata }
	p.call(method, map[string]any{"config_yaml": data}, &registered)
	p.fields = registered.Metadata.ConfigFields
	var resp pluginapi.ManagementResponse
	p.call(pluginabi.MethodManagementHandle, pluginapi.ManagementRequest{Path: "/v0/management/quota-pilot/snapshot", Method: "GET"}, &resp)
	if resp.StatusCode != 200 {
		p.t.Fatal(resp.StatusCode)
	}
	return gjson.ParseBytes(resp.Body)
}

func TestPolicyDefaults(t *testing.T) {
	p := newPanel(t)
	snap := p.load("enabled: true\n", true)
	if snap.Get("policy.mode").Str != "unconfigured" || snap.Get("policy.digest").Str != "af019a3d32314160a5e1d3cc0d44c0556f85a9849a728c6cd907783083277fa2" || len(p.fields) != 4 || snap.Get("boot_id").Str == "" {
		t.Fatal(snap)
	}
}

func TestPolicyAdoption(t *testing.T) {
	p := newPanel(t)
	old := p.load("idle_poll_minutes: 90", true)
	if old.Get("policy.mode").Str != "legacy" || old.Get("policy.digest").Exists() || old.Get("config.idle_poll_minutes").Int() != 90 {
		t.Fatal(old)
	}
	file := "policy: {version: 1, idle_poll_minutes: 17, switching: {}}\n"
	for _, extra := range []string{"", "idle_poll_minutes: 90\nmin_five_hour_left_percent: 32\nfallback_map: [bad]\n"} {
		snap := p.load(file+extra, false)
		if snap.Get("policy.mode").Str != "policy" || snap.Get("policy.digest").Str != "a170bb5674837b03b8e51fe27d8cbb0e935bd22da102b974544561e26163e560" || snap.Get("config.idle_poll_minutes").Int() != 17 || snap.Get("config.min_five_hour_left_percent").Int() != 25 || len(p.fields) != 0 || snap.Get("boot_id").Str != old.Get("boot_id").Str {
			t.Fatal(snap)
		}
		if extra != "" && snap.Get("policy.ignored_fields").Raw != `["fallback_map","idle_poll_minutes","min_five_hour_left_percent"]` {
			t.Fatal(snap)
		}
	}
}

func TestPolicyRejection(t *testing.T) {
	p := newPanel(t)
	mixed := "idle_poll_minutes: 90\npolicy: "
	bad := p.load(mixed+"null", true)
	if bad.Get("policy.mode").Str != "safe" || bad.Get("policy.digest").Exists() || bad.Get("policy.rejection.path").Str != "policy" || bad.Get("config.idle_poll_minutes").Int() != 10 || len(p.fields) != 0 {
		t.Fatal(bad)
	}
	if bad.Get("last_error").Str != "settings rejected: policy: expected_object" || !bad.Get("last_error_at").Exists() {
		t.Fatal(bad)
	}
	good := p.load(mixed+"{version: 1, idle_poll_minutes: 22}", false)
	for _, badPolicy := range []string{"null", "{}", "{version: 9}", "{version: 1, secret_name: secret_value}", "{version: 1, recovery: {first_rest_minutes: 40, max_rest_minutes: 20}}", "{version: 1, idle_poll_minutes: 31, transfer: {mode: off, remind_below_percent: 5}}"} {
		hot := p.load(mixed+badPolicy, false)
		if hot.Get("policy.mode").Str != "policy" || hot.Get("policy.digest").Str != good.Get("policy.digest").Str || hot.Get("config.idle_poll_minutes").Int() != 22 || !hot.Get("policy.rejection.code").Exists() || strings.Contains(hot.Raw, "secret") || len(p.fields) != 0 {
			t.Fatal(hot)
		}
		if !strings.HasPrefix(hot.Get("last_error").Str, "settings rejected: ") {
			t.Fatal(hot)
		}
	}
	restored := p.load("policy: {version: 1}", false)
	if restored.Get("policy.rejection").Exists() || restored.Get("last_error").Exists() || restored.Get("last_error_at").Exists() ||
		restored.Get("config.idle_poll_minutes").Int() != 10 || restored.Get("policy.digest").Str == good.Get("policy.digest").Str {
		t.Fatal(restored)
	}
}

// Settings ties a rejection to the load that delivered a file it saved by `policy.load`: how many
// times this boot the host delivered the settings, each counted whether the plugin ran them or
// turned them away, in the snapshot and in schema's `active` alike.
func TestPolicyLoadCounts(t *testing.T) {
	p := newPanel(t)
	schemaLoad := func() int64 {
		t.Helper()
		var resp pluginapi.ManagementResponse
		p.call(pluginabi.MethodManagementHandle, pluginapi.ManagementRequest{Path: "/v0/management/quota-pilot/schema", Method: "GET"}, &resp)
		return gjson.GetBytes(resp.Body, "active.load").Int()
	}
	first := p.load("enabled: true\n", true)
	if first.Get("policy.load").Int() != 1 || schemaLoad() != 1 {
		t.Fatal(first.Get("policy"))
	}
	good := p.load("policy: {version: 1, idle_poll_minutes: 22}\n", false)
	bad := p.load("policy: {version: 9}\n", false)
	if good.Get("policy.load").Int() != 2 || bad.Get("policy.load").Int() != 3 || schemaLoad() != 3 ||
		!bad.Get("policy.rejection").Exists() || bad.Get("policy.digest").Str != good.Get("policy.digest").Str {
		t.Fatal(good.Get("policy"), bad.Get("policy"))
	}
	again := p.load("policy: {version: 1, idle_poll_minutes: 22}\n", false)
	if again.Get("policy.load").Int() != 4 || again.Get("policy.rejection").Exists() {
		t.Fatal(again.Get("policy"))
	}
	if restarted := p.load("enabled: true\n", true); restarted.Get("policy.load").Int() != 1 || restarted.Get("boot_id").Str == first.Get("boot_id").Str {
		t.Fatal(restarted.Get("policy"))
	}
}

func (p *panel) firstTurn(session string, want bool) {
	p.t.Helper()
	state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}})
	now := time.Now()
	reset := now.Add(24 * time.Hour).UTC().Format(time.RFC3339Nano)
	body := fmt.Sprintf(`{"five_hour":null,"seven_day":{"utilization":50,"resets_at":%q},
  "limits":[{"kind":"weekly_scoped","scope":{"model":{"display_name":"Fable"}},"percent":100,"resets_at":%q}]}`, reset, reset)
	if !state.ReadUsage("a", "claude", []byte(body), now) {
		p.t.Fatal("incomplete synthetic Claude reading")
	}
	var reply pluginapi.ModelRouteResponse
	p.call(pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{
		RequestedModel: "claude-fable-5-2", AvailableProviders: []string{"claude"},
		Headers: http.Header{"X-Claude-Code-Session-Id": {session}}, Body: []byte(`{"tools":[{"name":"Bash"}]}`),
	}, &reply)
	if reply.Handled != want || want && (reply.Target != "claude" || reply.TargetModel != "claude-opus-5-5") {
		p.t.Fatalf("%s: %+v", session, reply)
	}
}

func TestPolicyFirstTurnAndRollback(t *testing.T) {
	p := newPanel(t)
	backup := "fallback_map: {claude-fable: claude-opus-5-5}\n"
	p.load(backup, true)
	original := p.fields
	p.firstTurn("old", true)
	rejected := p.load("policy: null\n"+backup, false)
	if rejected.Get("policy.mode").Str != "legacy" || !rejected.Get("policy.rejection").Exists() || len(p.fields) != 0 {
		t.Fatal(rejected)
	}
	p.firstTurn("failed-adoption", true)
	checkRoutes := func(model string, count int, suspended bool) {
		t.Helper()
		snap := state.Build()
		fallbacks := snap.Providers["claude"].Fallbacks
		if count == 0 && len(fallbacks) != 0 || count > 0 && (len(fallbacks) != 1 || fallbacks[0].Sessions != count) {
			t.Fatalf("expected %d active fallbacks, got %+v", count, fallbacks)
		}
		for _, view := range []core.Snapshot{snap, state.BuildForBand("old", "claude-fable-5-2", "")} {
			v := view.Sessions["old"]
			if v == nil || v.Model != model || v.Route == nil || !v.Route.Auto || v.Route.Model != "claude-opus-5-5" ||
				strings.Contains(v.RouteNote, "caller scope") != suspended {
				t.Fatalf("expected next model %s, suspended %t, got %+v", model, suspended, v)
			}
		}
	}
	checkRoutes("claude-opus-5-5", 2, false)
	const file = "policy: {version: 1}\n"
	p.load(file+backup, false)
	checkRoutes("claude-fable-5-2", 0, true)
	p.firstTurn("new", false)
	p.firstTurn("old", false)
	for _, model := range []string{"claude-fable-5-2", "claude-opus-5-5"} {
		var response pluginapi.RequestInterceptResponse
		p.call(pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{
			Model: model, RequestedModel: "claude-fable-5-2", SourceFormat: "claude",
			Headers: http.Header{"X-Claude-Code-Session-Id": {"old"}},
		}, &response)
		if !response.Terminate || response.StatusCode != 400 || !strings.Contains(string(response.ResponseBody), "suspended") {
			t.Fatal(response)
		}
	}
	p.load("policy: {version: 2}\n"+backup, false)
	p.firstTurn("rejected-edit", false)
	checkRoutes("claude-fable-5-2", 0, true)
	for _, invalid := range []string{"policy: null\n" + backup, "idle_poll_minutes: invalid\n" + backup} {
		p.load(invalid, true)
		p.firstTurn("cold", false)
		p.firstTurn("old", false)
		for _, body := range []string{`{}`, `{"thread":{"type":"continue"}}`} {
			var response pluginapi.RequestInterceptResponse
			p.call(pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{
				Model: "claude-fable-5-2", RequestedModel: "claude-fable-5-2", SourceFormat: "claude",
				Headers: http.Header{"X-Claude-Code-Session-Id": {"old"}}, Body: []byte(body),
			}, &response)
			if response.Terminate {
				t.Fatalf("safe mode blocked the requested model: %s", response.ResponseBody)
			}
		}
		if status := state.Build().Policy; status.Mode != "safe" || status.Rejection == nil {
			t.Fatal(status)
		}
		checkRoutes("claude-fable-5-2", 0, false)
	}
	restored := p.load(backup, false)
	if restored.Get("policy.mode").Str != "legacy" || restored.Get("policy.rejection").Exists() || !reflect.DeepEqual(original, p.fields) {
		t.Fatal(restored)
	}
	checkRoutes("claude-opus-5-5", 2, false)
	p.firstTurn("old", true)
	p.firstTurn("rollback", true)
}

// A cached panel form merges just its own fields into the latest subtree.
// It has no conditional write or Quota Pilot management operations.
func (p *panel) patch(form []pluginapi.ConfigField, key string, value any) gjson.Result {
	p.t.Helper()
	if !slices.ContainsFunc(form, func(f pluginapi.ConfigField) bool { return f.Name == key }) {
		p.t.Fatalf("no control for %s", key)
	}
	data, err := os.ReadFile(p.file)
	if err != nil {
		p.t.Fatal(err)
	}
	var settings map[string]any
	if err = yaml.Unmarshal(data, &settings); err != nil {
		p.t.Fatal(err)
	}
	settings[key] = value
	next, err := yaml.Marshal(settings)
	if err != nil {
		p.t.Fatal(err)
	}
	return p.load(string(next), false)
}

func TestPolicyPanelEdits(t *testing.T) {
	p := newPanel(t)
	p.load("enabled: true", true)
	form := p.fields
	for _, edit := range []struct {
		name       string
		typ        pluginapi.ConfigFieldType
		value      any
		path, want string
	}{
		{"min_five_hour_left_percent", pluginapi.ConfigFieldTypeNumber, 31.125, "config.min_five_hour_left_percent", "31.125"},
		{"idle_poll_minutes", pluginapi.ConfigFieldTypeInteger, 90, "config.idle_poll_minutes", "90"},
		{"context_lengths", pluginapi.ConfigFieldTypeObject, map[string]int{"gpt": 272000}, "context_lengths.gpt", "272000"},
		{"fallback_map", pluginapi.ConfigFieldTypeObject, map[string]string{"claude-fable": "claude-opus-5-5"}, "config.fallback_map.claude-fable", "claude-opus-5-5"},
	} {
		if !slices.ContainsFunc(form, func(f pluginapi.ConfigField) bool {
			return f.Name == edit.name && f.Type == edit.typ && f.Description != ""
		}) {
			t.Fatal(edit.name)
		}
		snap := p.patch(p.fields, edit.name, edit.value)
		boot := snap.Get("boot_id").Str
		data, err := os.ReadFile(p.file)
		if err != nil {
			t.Fatal(err)
		}
		for _, current := range []gjson.Result{snap, p.load(string(data), true)} {
			if current.Get("policy.mode").Str != "legacy" || current.Get(edit.path).String() != edit.want || !reflect.DeepEqual(p.fields, form) {
				t.Fatal(current)
			}
		}
		if state.Build().BootID == boot {
			t.Fatal("restart kept boot identity")
		}
	}
	p.firstTurn("legacy", true)
	backup, err := os.ReadFile(p.file)
	if err != nil {
		t.Fatal(err)
	}
	active := p.load("policy: {version: 1, min_five_hour_left_percent: 18.51}", false)
	stale := p.patch(form, "min_five_hour_left_percent", 44)
	if stale.Get("config.min_five_hour_left_percent").Float() != 18.51 || stale.Get("policy.digest").Str != active.Get("policy.digest").Str || len(p.fields) != 0 || stale.Get("policy.ignored_fields.0").Str != "min_five_hour_left_percent" {
		t.Fatal(stale)
	}
	restored := p.load(string(backup), true)
	if !reflect.DeepEqual(p.fields, form) || restored.Get("config.min_five_hour_left_percent").Float() != 31.125 || restored.Get("config.idle_poll_minutes").Int() != 90 || restored.Get("context_lengths.gpt").Int() != 272000 {
		t.Fatal(restored)
	}
	p.firstTurn("restored", true)
}

func TestPolicyRemovedWithInvalidLegacyEdit(t *testing.T) {
	p := newPanel(t)
	active := p.load("policy: {version: 1, idle_poll_minutes: 12}", true)
	bad := p.load("idle_poll_minutes: invalid", false)
	if len(p.fields) != 4 || bad.Get("policy.present").Bool() || !bad.Get("policy.rejection").Exists() ||
		bad.Get("last_error").Str != "settings rejected: settings: invalid_legacy" ||
		bad.Get("policy.digest").Str != active.Get("policy.digest").Str || bad.Get("config.idle_poll_minutes").Int() != 12 {
		t.Fatal(bad)
	}
	state.NoteError("auth list: host busy")
	if good := p.load("idle_poll_minutes: 20", false); good.Get("policy.rejection").Exists() || good.Get("last_error").Str != "auth list: host busy" {
		t.Fatal(good)
	}
}

func TestPolicyRevisionIsManagementOnly(t *testing.T) {
	p := newPanel(t)
	snap := p.load("policy: {version: 1, context_lengths: {gpt: 12000}}", true)
	acceptKey("synthetic")
	status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", http.Header{"Authorization": {"Bearer synthetic"}}, nil)
	if status != 200 || gjson.GetBytes(body, "policy").Exists() || gjson.GetBytes(body, "context_lengths.gpt").Int() != 12000 || snap.Get("policy.digest").Str == "" {
		t.Fatalf("%d %s", status, body)
	}
}
