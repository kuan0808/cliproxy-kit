package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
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
	if snap.Get("policy.digest").Str != "7521a448333072559cdeac0f25b43df9140c4809eb5d8ab9d75f93f4490435dc" || len(p.fields) != 0 || snap.Get("boot_id").Str == "" {
		t.Fatal(snap)
	}
}

func TestPolicyRejection(t *testing.T) {
	p := newPanel(t)
	prefix := "policy: "
	bad := p.load(prefix+"null", true)
	if bad.Get("policy.digest").Exists() || bad.Get("policy.rejection.path").Str != "policy" || bad.Get("config.idle_poll_minutes").Int() != 10 || len(p.fields) != 0 {
		t.Fatal(bad)
	}
	if bad.Get("last_error").Str != "settings rejected: policy: expected_object" || !bad.Get("last_error_at").Exists() {
		t.Fatal(bad)
	}
	good := p.load(prefix+"{idle_poll_minutes: 22}", false)
	for _, badPolicy := range []string{"null", "{secret_name: secret_value}", "{recovery: {first_rest_minutes: 40, max_rest_minutes: 20}}", "{idle_poll_minutes: 31, transfer: {mode: off, remind_below_percent: 5}}"} {
		hot := p.load(prefix+badPolicy, false)
		if hot.Get("policy.digest").Str != good.Get("policy.digest").Str || hot.Get("config.idle_poll_minutes").Int() != 22 || !hot.Get("policy.rejection.code").Exists() || strings.Contains(hot.Raw, "secret") || len(p.fields) != 0 {
			t.Fatal(hot)
		}
		if !strings.HasPrefix(hot.Get("last_error").Str, "settings rejected: ") {
			t.Fatal(hot)
		}
	}
	restored := p.load("policy: {}", false)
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
	good := p.load("policy: {idle_poll_minutes: 22}\n", false)
	bad := p.load("policy: {idle_poll_minutes: 0}\n", false)
	if good.Get("policy.load").Int() != 2 || bad.Get("policy.load").Int() != 3 || schemaLoad() != 3 ||
		!bad.Get("policy.rejection").Exists() || bad.Get("policy.digest").Str != good.Get("policy.digest").Str {
		t.Fatal(good.Get("policy"), bad.Get("policy"))
	}
	again := p.load("policy: {idle_poll_minutes: 22}\n", false)
	if again.Get("policy.load").Int() != 4 || again.Get("policy.rejection").Exists() {
		t.Fatal(again.Get("policy"))
	}
	if restarted := p.load("enabled: true\n", true); restarted.Get("policy.load").Int() != 1 || restarted.Get("boot_id").Str == first.Get("boot_id").Str {
		t.Fatal(restarted.Get("policy"))
	}
}

func TestPolicyRevisionIsManagementOnly(t *testing.T) {
	p := newPanel(t)
	snap := p.load("policy: {context_lengths: {gpt: 12000}}", true)
	acceptKey("synthetic")
	status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", http.Header{"Authorization": {"Bearer synthetic"}}, nil)
	if status != 200 || gjson.GetBytes(body, "policy").Exists() || gjson.GetBytes(body, "context_lengths.gpt").Int() != 12000 || snap.Get("policy.digest").Str == "" {
		t.Fatalf("%d %s", status, body)
	}
}
