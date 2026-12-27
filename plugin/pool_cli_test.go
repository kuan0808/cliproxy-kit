package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// quota-pool, the agents' command, against this plugin's resources over loopback, as an agent
// runs it: the weekly call of schema 1 as before, and schema 2's window. Every figure and key is
// made up, and nothing leaves this machine.

// weekPlentyMonthLow is a Codex usage answer with 80 left of the week and 10 of a 30-day limit.
func weekPlentyMonthLow() (int, string) {
	return http.StatusOK, `{"plan_type":"plus","rate_limit":{"primary_window":{"used_percent":20,"limit_window_seconds":604800,"reset_after_seconds":86400},"secondary_window":{"used_percent":90,"limit_window_seconds":2592000,"reset_after_seconds":864000}}}`
}

// cliProxy serves the plugin's resources at a loopback address, as the proxy's host hands them
// on, except the paths drop answers itself as an older proxy would; it notes each path asked.
type cliProxy struct {
	mu    sync.Mutex
	paths []string
	drop  func(path string) (int, []byte, bool)
}

func (p *cliProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	p.paths = append(p.paths, r.URL.Path)
	drop := p.drop
	p.mu.Unlock()
	if drop != nil {
		if status, body, ok := drop(r.URL.Path); ok {
			w.WriteHeader(status)
			_, _ = w.Write(body)
			return
		}
	}
	request, _ := json.Marshal(pluginapi.ManagementRequest{Method: r.Method, Path: r.URL.Path, Headers: r.Header, Query: r.URL.Query()})
	out, err := handleMethod(pluginabi.MethodManagementHandle, request)
	var reply struct {
		Result struct {
			StatusCode int
			Body       []byte
		}
	}
	if err != nil || json.Unmarshal(out, &reply) != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.WriteHeader(reply.Result.StatusCode)
	_, _ = w.Write(reply.Result.Body)
}

// quotaPool runs the command with the address and key given, and answers its exit, stdout and stderr.
func quotaPool(t *testing.T, url, key string, args ...string) (int, string, string) {
	t.Helper()
	cmd := exec.Command("bash", append([]string{filepath.Join("..", "scripts", "quota-pool.sh")}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir(), "QUOTA_POOL_URL=" + url, "QUOTA_POOL_KEY=" + key}
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		t.Fatal(err)
	}
	return cmd.ProcessState.ExitCode(), out.String(), errOut.String()
}

// With the account that has quota left switched off, both schemas give the verdict of the other one, and
// the command takes the answer; with nobody in use they say short, which the stop explains.
func TestQuotaPoolCommandCountsOnlyAccountsInUse(t *testing.T) {
	for _, tool := range []string{"bash", "curl", "python3"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " is not installed")
		}
	}
	savedState, savedHost, savedReads := state, callHost, quotaPolls
	defer func() { state, callHost, quotaPolls = savedState, savedHost, savedReads }()
	state, quotaPolls = core.New("pool-cli-choice-test", nil), newQuotaReads()
	h := &poolHost{usage: map[string]func() (int, string){}, reads: map[string]int{}}
	references := map[string]string{}
	var list []core.CredInfo
	for id, used := range map[string]string{"full": "20", "low": "95"} {
		file := "codex-" + id + "@example.com.json"
		h.files = append(h.files, pluginapi.HostAuthFileEntry{ID: file, AuthIndex: id, Provider: "codex", Email: id + "@example.com"})
		h.usage[file] = func() (int, string) {
			return http.StatusOK, `{"rate_limit":{"primary_window":{"used_percent":` + used + `,"limit_window_seconds":604800,"reset_after_seconds":86400},"secondary_window":null}}`
		}
		list = append(list, core.CredInfo{ID: file, Index: id, Provider: "codex", Email: id + "@example.com"})
	}
	state.UpdateInventory(list)
	for _, info := range list {
		references[info.Index], _ = state.SetLoginIdentity(info, "codex:workspace-"+info.Index, "member", true)
	}
	callHost = h.call
	acceptKey("sk-made-up-cli")
	server := httptest.NewServer(&cliProxy{})
	defer server.Close()
	for _, tc := range []struct {
		name     string
		on       []string
		verdict  string
		accounts int
		stop     string
	}{
		{"every account in use", []string{"full", "low"}, "enough", 2, ""},
		{"the one with quota left is off", []string{"low"}, "short", 1, ""},
		{"nobody is in use", nil, "short", 0, core.StopAccountsOff},
	} {
		accounts := map[string]policy.AccountUse{references["full"]: {}, references["low"]: {}}
		for _, id := range tc.on {
			accounts[references[id]] = policy.AccountUse{InUse: true}
		}
		state.SetConfig(core.Config{AccountsInUse: map[string]policy.AccountsInUse{"codex": {Accounts: accounts, WhenUsedUp: "stop"}}})
		for schema, extra := range map[string][]string{"1": nil, "2": {"--window", "7d"}} {
			exit, out, errOut := quotaPool(t, server.URL, "sk-made-up-cli", append([]string{"--schema-version", schema, "--model", "gpt-6-sol", "--floor", "15"}, extra...)...)
			var doc struct {
				Models []struct {
					Verdict  string
					Accounts int
					Stop     *core.StopReason
				}
			}
			if exit != 0 || json.Unmarshal([]byte(out), &doc) != nil || len(doc.Models) != 1 {
				t.Fatalf("%s, schema %s = %d %s %s", tc.name, schema, exit, out, errOut)
			}
			m := doc.Models[0]
			if m.Verdict != tc.verdict || m.Accounts != tc.accounts || (m.Stop == nil) != (tc.stop == "") || m.Stop != nil && m.Stop.Code != tc.stop {
				t.Errorf("%s, schema %s: %s over %d, stop %+v", tc.name, schema, m.Verdict, m.Accounts, m.Stop)
			}
			for _, reference := range references {
				if reference == "" || strings.Contains(out, reference) || strings.Contains(out, "@example.com") {
					t.Errorf("%s, schema %s names an account: %s", tc.name, schema, out)
				}
			}
		}
	}
}

func TestQuotaPoolCommandReadsBothSchemas(t *testing.T) {
	for _, tool := range []string{"bash", "curl", "python3"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " is not installed")
		}
	}
	savedState, savedHost, savedReads := state, callHost, quotaPolls
	defer func() { state, callHost, quotaPolls = savedState, savedHost, savedReads }()
	state, quotaPolls = core.New("pool-cli-test", nil), newQuotaReads()
	h := &poolHost{files: []pluginapi.HostAuthFileEntry{{ID: "codex-made-up-cli.json", AuthIndex: "2", Provider: "codex", Email: "xia@example.com"}},
		usage: map[string]func() (int, string){"codex-made-up-cli.json": weekPlentyMonthLow}, reads: map[string]int{}}
	callHost = h.call
	acceptKey("sk-made-up-cli")
	proxy := &cliProxy{}
	server := httptest.NewServer(proxy)
	defer server.Close()
	asked := []string{"--model", "gpt-6-sol"}

	// Schema 1, the call agents make today: the weekly verdict, as before.
	exit, out, errOut := quotaPool(t, server.URL, "sk-made-up-cli", append(asked, "--floor", "25")...)
	var v1 core.Pool
	if exit != 0 || json.Unmarshal([]byte(out), &v1) != nil || v1.SchemaVersion != 1 || *v1.Models[0].Verdict != "enough" || *v1.Models[0].BestWeeklyLeft != 80 {
		t.Fatalf("schema 1 = %d %s %s", exit, out, errOut)
	}

	// Schema 2 judges the month the agent asks about, on its own resource.
	exit, out, errOut = quotaPool(t, server.URL, "sk-made-up-cli", append([]string{"--schema-version", "2", "--window", "30d", "--floor", "25"}, asked...)...)
	var v2 core.PoolV2
	if exit != 0 || json.Unmarshal([]byte(out), &v2) != nil || v2.SchemaVersion != 2 || *v2.Models[0].Verdict != "short" || *v2.Models[0].BestLeft != 10 {
		t.Fatalf("schema 2 = %d %s %s", exit, out, errOut)
	}
	if strings.Join(v2.Models[0].Windows, ",") != "30d,7d" {
		t.Fatalf("windows = %v", v2.Models[0].Windows)
	}
	for _, window := range []string{"30d@unknown", "7d@fable", "5h", "day@pacific"} {
		exit, out, errOut = quotaPool(t, server.URL, "sk-made-up-cli", append([]string{"--schema-version", "2", "--window", window, "--floor", "25"}, asked...)...)
		if exit != 0 || json.Unmarshal([]byte(out), &v2) != nil || *v2.Models[0].WindowStatus != core.WindowUnknownTo || v2.Models[0].Verdict != nil {
			t.Fatalf("%s = %d %s %s", window, exit, out, errOut)
		}
	}
	for _, window := range []string{"168h", "secondary"} {
		if exit, out, errOut = quotaPool(t, server.URL, "sk-made-up-cli", append([]string{"--schema-version", "2", "--window", window}, asked...)...); exit != 2 || out != "" {
			t.Fatalf("%s = %d %s %s", window, exit, out, errOut)
		}
	}
	if exit, out, _ = quotaPool(t, server.URL, "sk-made-up-other", append([]string{"--schema-version", "2", "--window", "30d"}, asked...)...); exit != 3 || !strings.Contains(out, "KEY_NOT_ACCEPTED") {
		t.Fatalf("a key the proxy did not accept = %d %s", exit, out)
	}

	// An older proxy has no /pool-v2; one that answers it with the weekly document is refused too,
	// and the command never asks /pool instead.
	for name, drop := range map[string]func(string) (int, []byte, bool){
		"no resource": func(path string) (int, []byte, bool) {
			return http.StatusNotFound, []byte(`{"error":"not found"}`), strings.HasSuffix(path, "/pool-v2")
		},
		"weekly answer": func(path string) (int, []byte, bool) {
			if !strings.HasSuffix(path, "/pool-v2") {
				return 0, nil, false
			}
			body, _ := json.Marshal(state.Pool(core.PoolInput{Models: []string{"gpt-6-sol"}, Floor: &[]float64{25}[0], ListRead: true, List: []core.CredInfo{{ID: "codex-made-up-cli.json", Index: "2", Provider: "codex"}}}))
			return http.StatusOK, body, true
		},
	} {
		proxy.mu.Lock()
		proxy.drop, proxy.paths = drop, nil
		proxy.mu.Unlock()
		exit, out, errOut = quotaPool(t, server.URL, "sk-made-up-cli", append([]string{"--schema-version", "2", "--window", "30d", "--floor", "25"}, asked...)...)
		if exit != 3 || !strings.Contains(out, `"POOL_SCHEMA_UNSUPPORTED"`) || strings.Contains(out, "enough") || strings.Contains(out, "short") {
			t.Fatalf("%s = %d %s %s", name, exit, out, errOut)
		}
		if strings.Join(proxy.paths, ",") != "/v0/resource/plugins/quota-pilot/pool-v2" {
			t.Fatalf("%s asked %v", name, proxy.paths)
		}
	}
	if h.reads["codex-made-up-cli.json"] != 1 {
		t.Fatalf("the calls read the account %d times within a minute", h.reads["codex-made-up-cli.json"])
	}
}
