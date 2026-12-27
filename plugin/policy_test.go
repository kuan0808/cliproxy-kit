package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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

// Which accounts are used survives a file something else is wrong with. Each row loads a file over
// one that keeps b off, and again as the first file of a start: what the file itself says of the
// accounts counts at once, and one that does not tell leaves the last choice, or none and says so.
// An account is known by the state file alone here, as in the first seconds after a start.
func TestAccountsInUseSurviveARefusedFile(t *testing.T) {
	p := newPanel(t)
	bOff := "accounts_in_use: {claude: {accounts: {acc_aa: {in_use: true}, acc_bb: {in_use: false}}}}"
	aOff := "accounts_in_use: {claude: {accounts: {acc_aa: {in_use: false}, acc_bb: {in_use: true}}}}"
	p.load("policy: {"+bOff+"}", true)
	state.Import(core.Persisted{SchemaVersion: core.SchemaVersion, Identities: map[string]core.Identity{
		"a.json": {Account: "claude:made-up-a", Seen: time.Now(), Reference: "acc_aa"},
		"b.json": {Account: "claude:made-up-b", Seen: time.Now(), Reference: "acc_bb"},
	}})
	check := func(step, off string, unread bool) {
		t.Helper()
		for id, name := range map[string]string{"a.json": "a", "b.json": "b"} {
			if got := state.AccountInUse("claude", id); got != (off != name) {
				t.Errorf("%s: %s in use %v", step, name, got)
			}
		}
		if got := state.Config().AccountsUnread; got != unread {
			t.Errorf("%s: unread %v", step, got)
		}
	}
	// The policy an editor falls back to states the same choice, so saving it changes nothing. At a
	// start that accepted no file it is the shipped one, which runs then.
	editor := func(step, off string) {
		t.Helper()
		_, doc := operation(t, http.MethodGet, schemaPath, "", nil)
		if doc.Get("active.effective.idle_poll_minutes").Int() != 10 {
			t.Errorf("%s: the editor's policy is %s", step, doc.Get("active").Raw)
		}
		for _, name := range []string{"a", "b"} {
			entry := doc.Get("active.effective.accounts_in_use.claude.accounts.acc_" + name + name + ".in_use")
			if entry.Exists() != (off != "") || entry.Bool() != (entry.Exists() && off != name) {
				t.Errorf("%s: the editor's policy has %s", step, doc.Get("active.effective.accounts_in_use").Raw)
			}
		}
	}
	check("accepted", "b", false)
	for _, tc := range []struct {
		name, file     string
		running, start string // the account that is off after it
		unread         bool   // at a start
	}{
		{"refused, its choice readable", "policy: {idle_poll_minutes: 0, " + aOff + "}", "a", "a", false},
		{"refused by a name the editor cannot hold", "policy: {bogus: 1, " + aOff + "}", "a", "a", false},
		{"refused, without a choice", "policy: {idle_poll_minutes: 0}", "", "", false},
		{"its choice wrong", "policy: {" + strings.Replace(aOff, "acc_bb", "b@example.com", 1) + "}", "b", "", true},
		{"no YAML", "policy: {" + aOff, "b", "", true},
		{"accepted", "policy: {" + aOff + "}", "a", "a", false},
	} {
		p.load("policy: {"+bOff+"}", true)
		check(tc.name+", before", "b", false)
		p.load(tc.file, false)
		check(tc.name+", running", tc.running, false)
		editor(tc.name+", running", tc.running)
		p.load(tc.file, true)
		check(tc.name+", at a start", tc.start, tc.unread)
		editor(tc.name+", at a start", tc.start)
	}
	// Once every account is used for want of a choice, only one that reads ends that.
	p.load("policy: [", true)
	p.load("policy: null", false)
	check("still nothing read", "", true)
	p.load("policy: {idle_poll_minutes: 0, "+aOff+"}", false)
	check("a refused file tells it", "a", false)
	p.load("policy: [", false)
	check("and is kept", "a", false)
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
