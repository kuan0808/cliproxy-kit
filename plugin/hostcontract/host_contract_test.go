package hostcontract

// The retry rule (docs/adr/0003) through the plugin itself: quota-pilot is built as the library the
// proxy loads and loaded by CLIProxyAPI's own plugin host, in front of the proxy's real Claude
// handler and executor; three Claude API-key accounts, A, B and C, point at a stub upstream on a
// loopback port. No account, key or proxy of anyone's is reached: the keys are made up, the
// accounts carry no login, so the plugin reads no quota, and its files go to a temporary HOME.
//
// QUOTA_PILOT_LIBRARY=<file> runs the same tests on a library built elsewhere, such as a release's.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/internal/hosttest"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
	"gopkg.in/yaml.v3"
)

const (
	clientKey = "host-contract-client-key"
	// managementKey turns on the proxy's management routes for this process, as
	// MANAGEMENT_PASSWORD does for a real one.
	managementKey = "host-contract-management-key"
	model         = "claude-opus-5-5"
)

// upstream serves each account at its own path prefix: the next reply scripted for it, else a
// whole, quick answer. It keeps the account of every attempt, in order, and what the attempts of each
// session used.
type upstream struct {
	mu       sync.Mutex
	script   map[string][]func(http.ResponseWriter)
	attempts []string
	session  string // whose request is under way: these tests send one at a time
	used     map[string]used
}

// used is what a session's attempts used: the tokens of the whole answers, and how many failed.
type used struct{ input, output, failed int64 }

// What a whole answer says it used.
const answerInput, answerOutput = 12, 2

func (u *upstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	account := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")[0]
	u.mu.Lock()
	u.attempts = append(u.attempts, account)
	spent := u.used[u.session]
	// Each answer's message id names the account and the attempt, as a thread continuation names
	// the message it continues.
	id := fmt.Sprintf("msg_%s_%d", account, len(u.attempts))
	reply := func(w http.ResponseWriter) { answer(w, id) }
	if left := u.script[account]; len(left) > 0 {
		reply, u.script[account] = left[0], left[1:]
		spent.failed++
	} else {
		spent.input, spent.output = spent.input+answerInput, spent.output+answerOutput
	}
	u.used[u.session] = spent
	u.mu.Unlock()
	reply(w)
}

// begin names the session whose request comes next.
func (u *upstream) begin(session string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.session = session
}

// fail scripts the account's next attempt.
func (u *upstream) fail(account string, reply func(http.ResponseWriter)) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.script[account] = append(u.script[account], reply)
}

// take returns the attempts since the last take.
func (u *upstream) take() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	out := u.attempts
	u.attempts = nil
	return out
}

// waitForUsage waits until quota-pilot has taken in every attempt of the session, a subagent's and a
// failed one too: its usage log, written each second, then holds what the upstream served the session.
func waitForUsage(t *testing.T, session string) {
	t.Helper()
	proxy.upstream.mu.Lock()
	want := proxy.upstream.used[session]
	proxy.upstream.mu.Unlock()
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		got := logged(t, session)
		if got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("usage not delivered: the log holds %+v, the upstream served %+v", got, want)
		}
	}
}

// logged is what quota-pilot's usage log holds of the session's attempts.
func logged(t *testing.T, session string) (sum used) {
	t.Helper()
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	months, err := filepath.Glob(filepath.Join(home, ".cache", "cliproxy-kit", "usage", "20*.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, month := range months {
		raw, err := os.ReadFile(month)
		if err != nil {
			t.Fatal(err)
		}
		for line := range strings.Lines(string(raw)) {
			var e core.LogEntry
			if json.Unmarshal([]byte(line), &e) != nil || e.Session != session || e.Ev != "" {
				continue // a line half written, another session's, or an event that is no attempt
			}
			sum.input, sum.output = sum.input+e.Input, sum.output+e.Output
			if e.F != "" {
				sum.failed++
			}
		}
	}
	return sum
}

func answer(w http.ResponseWriter, id string) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	for _, e := range []string{
		`{"type":"message_start","message":{"id":"` + id + `","type":"message","role":"assistant","model":"` + model + `","content":[],"usage":{"input_tokens":` + strconv.Itoa(answerInput) + `,"output_tokens":1}}}`,
		`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
		`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}`,
		`{"type":"content_block_stop","index":0}`,
		`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":` + strconv.Itoa(answerOutput) + `}}`,
		`{"type":"message_stop"}`,
	} {
		var kind struct{ Type string }
		_ = json.Unmarshal([]byte(e), &kind)
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind.Type, e)
	}
}

// dropped ends the connection with no byte, as a lost upstream connection does.
func dropped(http.ResponseWriter) { panic(http.ErrAbortHandler) }

// proxy is this package's one proxy: the service's usage queue is process-wide and a stopped
// service stops it for good, so every test shares it.
var proxy struct {
	url      string
	manager  *coreauth.Manager
	upstream *upstream
	names    map[string]string // auth id to account name
	// settings is the proxy's configuration as written; reload hands the proxy a new one as its
	// file watcher does after an edit of config.yaml.
	settings map[string]any
	reload   func(*sdkconfig.Config)
}

// hostDir names, in the test process that start begins, the folder holding the built plugin and
// that process's HOME.
const hostDir = "QUOTA_PILOT_HOST_CONTRACT_DIR"

func TestMain(m *testing.M) {
	var code int
	var err error
	if dir := os.Getenv(hostDir); dir != "" {
		code, err = run(m, dir)
	} else {
		code, err = start()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "host contract:", err)
		os.Exit(1)
	}
	os.Exit(code)
}

// start builds the plugin, then runs this test binary again with HOME in a temporary folder from
// the start. The plugin keeps its files under $HOME/.cache/cliproxy-kit, and its runtime reads the
// environment the process began with: a HOME set after that would leave its files in the real one.
func start() (int, error) {
	dir, err := os.MkdirTemp("", "quota-pilot-host-contract-")
	if err != nil {
		return 0, err
	}
	defer os.RemoveAll(dir)
	ext := "so"
	switch runtime.GOOS {
	case "darwin":
		ext = "dylib"
	case "windows":
		ext = "dll"
	}
	lib := filepath.Join(dir, "plugins", runtime.GOOS, runtime.GOARCH, "quota-pilot-v0.0.1."+ext)
	if err := os.MkdirAll(filepath.Dir(lib), 0o700); err != nil {
		return 0, err
	}
	if prebuilt := os.Getenv("QUOTA_PILOT_LIBRARY"); prebuilt != "" {
		raw, err := os.ReadFile(prebuilt)
		if err != nil {
			return 0, err
		}
		if err := os.WriteFile(lib, raw, 0o600); err != nil {
			return 0, err
		}
	} else {
		build := exec.Command("go", "build", "-buildmode=c-shared", "-o", lib, ".")
		build.Dir = ".."
		if out, err := build.CombinedOutput(); err != nil {
			return 0, fmt.Errorf("build the plugin: %v\n%s", err, out)
		}
	}
	// The host SDK is a test-only dependency in this package, so the test
	// binary's build info can omit it. Ask Go for the selected module before
	// replacing HOME, independently of the version used to build the plugin.
	version, err := exec.Command("go", "list", "-m", "-f", "{{if .Replace}}{{.Replace.Version}}{{else}}{{.Version}}{{end}}", "github.com/router-for-me/CLIProxyAPI/v8").Output()
	if err != nil || len(strings.TrimSpace(string(version))) == 0 {
		return 0, fmt.Errorf("identify host SDK: %v", err)
	}
	tests := exec.Command(os.Args[0], os.Args[1:]...)
	tests.Env = append(os.Environ(), hostDir+"="+dir, "QUOTA_PILOT_HOST_VERSION="+strings.TrimSpace(string(version)), "HOME="+filepath.Join(dir, "home"), "USERPROFILE="+filepath.Join(dir, "home"), "MANAGEMENT_PASSWORD="+managementKey)
	tests.Stdin, tests.Stdout, tests.Stderr = os.Stdin, os.Stdout, os.Stderr
	var exit *exec.ExitError
	if err := tests.Run(); !errors.As(err, &exit) {
		return 0, err
	}
	return exit.ExitCode(), nil
}

func run(m *testing.M, dir string) (int, error) {
	hosttest.Offline()
	u := &upstream{script: map[string][]func(http.ResponseWriter){}, used: map[string]used{}}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	server := &http.Server{Handler: u}
	go server.Serve(listener)
	defer server.Close()

	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	none := filepath.Join(dir, "none.json")
	settings := map[string]any{
		"host":     "127.0.0.1",
		"port":     port,
		"auth-dir": filepath.Join(dir, "auths"),
		"api-keys": []string{clientKey},
		// The proxy's defaults, written out.
		"request-retry":         3,
		"max-retry-credentials": 0,
		"max-retry-interval":    30,
		"plugins": map[string]any{"enabled": true, "dir": filepath.Join(dir, "plugins"),
			"configs": map[string]any{"quota-pilot": map[string]any{"enabled": true,
				"store": map[string]any{"id": "quota-pilot", "version": "0.0.1"}}}},
		// The model catalogs from a file that does not exist: the proxy keeps its built-in ones and
		// never fetches them over the network.
		"models": map[string]string{"catalog": none, "codex-catalog": none, "devin-catalog": none},
		// One account makes the proxy bind its Claude executor; it never serves.
		"claude-api-key": []map[string]any{{"api-key": "sk-seed", "base-url": "http://127.0.0.1:9/seed"}},
	}
	raw, err := yaml.Marshal(settings)
	if err != nil {
		return 0, err
	}
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return 0, err
	}
	var cfg sdkconfig.Config
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return 0, err
	}
	manager := coreauth.NewManager(nil, nil, nil)
	started := make(chan struct{})
	svc, err := cliproxy.NewBuilder().WithConfig(&cfg).WithConfigPath(path).WithCoreAuthManager(manager).
		WithHooks(cliproxy.Hooks{OnAfterStart: func(*cliproxy.Service) { close(started) }}).
		WithWatcherFactory(func(_ string, _ string, reload func(*sdkconfig.Config)) (*cliproxy.WatcherWrapper, error) {
			proxy.reload = reload
			return &cliproxy.WatcherWrapper{}, nil
		}).Build()
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = svc.Run(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()
	select {
	case <-started:
	case <-time.After(30 * time.Second):
		return 0, errors.New("the proxy did not start")
	}
	for _, auth := range manager.List() {
		auth.Disabled = true
		if _, err := manager.Update(ctx, auth); err != nil {
			return 0, err
		}
	}
	proxy.settings = settings
	proxy.url, proxy.manager, proxy.upstream, proxy.names = fmt.Sprintf("http://127.0.0.1:%d", port), manager, u, map[string]string{}
	registry := cliproxy.GlobalModelRegistry()
	for _, name := range []string{"A", "B", "C"} {
		// An API-key account as the proxy builds one from its config (synthesizer: api_key,
		// base_url), listed to plugins as a file is, so quota-pilot holds it.
		auth := &coreauth.Auth{ID: "claude:apikey:host-contract-" + name, Provider: "claude", Label: "claude-apikey",
			Status: coreauth.StatusActive, Attributes: map[string]string{"api_key": "sk-made-up-" + name, "auth_kind": "apikey",
				"base_url": "http://" + listener.Addr().String() + "/" + name, "runtime_only": "true"}}
		if _, err := manager.Register(ctx, auth); err != nil {
			return 0, err
		}
		registry.RegisterClient(auth.ID, "claude", []*cliproxy.ModelInfo{{ID: model}})
		proxy.names[auth.ID] = name
	}
	if err := waitForPlugin(); err != nil {
		return 0, err
	}
	return m.Run(), nil
}

// waitForPlugin waits until quota-pilot answers its band resource, which it does for a client key
// the proxy accepted: a request with the key comes first.
func waitForPlugin() error {
	defer proxy.upstream.take()
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		body := fmt.Sprintf(`{"model":%q,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`, model)
		req, _ := http.NewRequest(http.MethodPost, proxy.url+"/v1/messages", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+clientKey)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Claude-Code-Session-Id", "00000000-0000-4000-8000-000000000000")
		if resp, err := http.DefaultClient.Do(req); err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
		if snap, err := band("probe"); err == nil && snap.Providers["claude"] != nil {
			listed := 0
			for _, cred := range snap.Providers["claude"].Credentials {
				if cred.Index != "" {
					listed++
				}
			}
			if listed == len(proxy.names) {
				return nil
			}
		}
	}
	return errors.New("quota-pilot did not publish the host inventory")
}

// band reads quota-pilot's snapshot for the session, as the band does.
func band(session string) (core.Snapshot, error) {
	req, _ := http.NewRequest(http.MethodGet, proxy.url+"/v0/resource/plugins/quota-pilot/band", nil)
	req.Header.Set("Authorization", "Bearer "+clientKey)
	req.Header.Set("X-Band-Session", session)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return core.Snapshot{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return core.Snapshot{}, fmt.Errorf("band: HTTP %d", resp.StatusCode)
	}
	var snap core.Snapshot
	err = json.NewDecoder(resp.Body).Decode(&snap)
	return snap, err
}

// post sends one streaming main turn of the Claude Code session (a main turn carries tools) and
// returns what the client got.
func post(t *testing.T, session string) (int, string) {
	t.Helper()
	body := fmt.Sprintf(`{"model":%q,"max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}],`+
		`"tools":[{"name":"Read","description":"Reads a file","input_schema":{"type":"object"}}]}`, model)
	req, _ := http.NewRequest(http.MethodPost, proxy.url+"/v1/messages", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+clientKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Claude-Code-Session-Id", session)
	proxy.upstream.begin(session)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	waitForUsage(t, session)
	return resp.StatusCode, string(out)
}

// boundIndex is the proxy's index of the account quota-pilot's band snapshot names for the session:
// the band names accounts by an opaque id, and lists each with the proxy's index.
func boundIndex(t *testing.T, session string) string {
	t.Helper()
	snap, err := band(session)
	if err != nil {
		t.Fatal(err)
	}
	v := snap.Sessions[session]
	if v == nil {
		return ""
	}
	for _, c := range snap.Providers["claude"].Credentials {
		if id := v.AuthID; id != "" && c.ID == id {
			return c.Index
		}
	}
	return ""
}

// proxyIndex is the proxy's index of the account.
func proxyIndex(name string) string {
	for id, n := range proxy.names {
		if n == name {
			auth, _ := proxy.manager.GetByID(id)
			return auth.Index
		}
	}
	return ""
}

var sessions atomic.Int64

// A dropped connection on the account quota-pilot bound the session to is retried there, inside
// the same request, with the proxy's default settings and with max-retry-credentials 1: in the
// first the plugin declines the round's pick of another account and the proxy's next round offers
// the bound one again; in the second no pick follows the failure in its round.
func TestTheBuiltPluginKeepsADroppedConnectionsRetryOnTheBoundAccount(t *testing.T) {
	for _, c := range []struct {
		name           string
		maxCredentials int
	}{
		{"with the proxy's default settings", 0},
		{"with max-retry-credentials 1", 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			proxy.manager.SetRetryConfig(3, 30*time.Second, c.maxCredentials)
			session := fmt.Sprintf("host-contract-%d", sessions.Add(1))
			if status, body := post(t, session); status != http.StatusOK || !strings.Contains(body, "message_stop") {
				t.Fatalf("first request: %d %s", status, body)
			}
			first := proxy.upstream.take()
			if len(first) != 1 {
				t.Fatalf("first request's attempts %v", first)
			}
			bound := first[0]
			if got, want := boundIndex(t, session), proxyIndex(bound); got != want {
				t.Fatalf("quota-pilot bound the session to the account of index %q; %s (index %q) served it", got, bound, want)
			}
			proxy.upstream.fail(bound, dropped)
			status, body := post(t, session)
			if attempts := proxy.upstream.take(); !slices.Equal(attempts, []string{bound, bound}) {
				t.Fatalf("attempts %v, want two on %s", attempts, bound)
			}
			if status != http.StatusOK || !strings.Contains(body, "message_stop") {
				t.Fatalf("the client got %d %s", status, body)
			}
		})
	}
}
