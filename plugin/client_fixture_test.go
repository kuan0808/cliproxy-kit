package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"sync"
	"testing"

	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

const parityKey = "sk-made-up-parity"

// parityScope is the caller scope the host derives from parityKey (sdk/cliproxy/session/identity.go
// CallerScope) and puts in every execution's metadata: sdk/api/handlers/handlers.go:330 on 8.0.66
// and 8.0.69, :422 on 8.1.23.
var parityScope = cliproxysession.CallerScope(parityKey)

// parityRecord collects what a build answered, by name, in the order asked.
type parityRecord struct {
	names []string
	got   map[string]any
}

func (r *parityRecord) put(name string, v any) {
	if r.got == nil {
		r.got = map[string]any{}
	}
	if _, dup := r.got[name]; !dup {
		r.names = append(r.names, name)
	}
	r.got[name] = v
}

// parityReply is a resource or management answer: its status and its body, as JSON when it is.
func parityReply(status int, body []byte) map[string]any {
	var doc any
	if json.Unmarshal(body, &doc) != nil {
		doc = string(body)
	}
	return map[string]any{"status": status, "body": doc}
}

// parityCall runs a plugin method and answers its result.
func parityCall(t *testing.T, method string, req any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	out, err := handleMethod(method, raw)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result"`
	}
	if json.Unmarshal(out, &env) != nil || !env.OK {
		t.Fatalf("%s: %s", method, out)
	}
	return env.Result
}

func resourceGetQuiet(path string, h http.Header, query url.Values) (int, []byte) {
	request, _ := json.Marshal(map[string]any{"Method": http.MethodGet, "Path": path, "Headers": h, "Query": query})
	out, err := handleMethod(pluginabi.MethodManagementHandle, request)
	var reply struct {
		Result struct {
			StatusCode int
			Body       []byte
		}
	}
	if err != nil || json.Unmarshal(out, &reply) != nil {
		return 0, []byte(fmt.Sprint(err))
	}
	return reply.Result.StatusCode, reply.Result.Body
}

func parityPick(t *testing.T, rec *parityRecord, name, provider, model, session string, ids ...string) string {
	t.Helper()
	req := pluginapi.SchedulerPickRequest{Provider: provider, Providers: []string{provider}, Model: model}
	for _, id := range ids {
		req.Candidates = append(req.Candidates, pluginapi.SchedulerAuthCandidate{ID: id, Provider: provider})
	}
	// The pick carries the execution's metadata (sdk/cliproxy/auth/conductor_selection.go:1240).
	req.Options.Metadata = map[string]any{"canonical_session_id": session, "caller_scope": parityScope}
	var got pluginapi.SchedulerPickResponse
	if err := json.Unmarshal(parityCall(t, pluginabi.MethodSchedulerPick, req), &got); err != nil {
		t.Fatal(err)
	}
	rec.put(name, got)
	return got.AuthID
}

// parityProxy serves the plugin's resources over loopback as the proxy hands them on, noting each
// path a command asks.
type parityProxy struct {
	mu    sync.Mutex
	paths []string
}

func (p *parityProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	p.paths = append(p.paths, r.URL.Path)
	p.mu.Unlock()
	status, body := resourceGetQuiet(r.URL.Path, r.Header, r.URL.Query())
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func parityWrite(t *testing.T, rec *parityRecord) {
	t.Helper()
	path := os.Getenv("QP_PARITY_OUT")
	if path == "" {
		return
	}
	ordered := make([]map[string]any, 0, len(rec.names))
	for _, n := range rec.names {
		ordered = append(ordered, map[string]any{"name": n, "got": rec.got[n]})
	}
	raw, err := json.MarshalIndent(ordered, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
}

func runGateClients(t *testing.T, rec *parityRecord, raw string) {
	var clients struct {
		Env      []string `json:"env"`
		Commands map[string]struct {
			Args  []string `json:"args"`
			Stdin string   `json:"stdin"`
		} `json:"commands"`
	}
	if err := json.Unmarshal([]byte(raw), &clients); err != nil {
		t.Fatal(err)
	}
	proxy := &parityProxy{}
	server := httptest.NewServer(proxy)
	defer server.Close()
	for name, c := range clients.Commands {
		cmd := exec.Command(c.Args[0], c.Args[1:]...)
		cmd.Env = append(clients.Env, "QUOTA_POOL_URL="+server.URL, "QUOTA_POOL_KEY="+parityKey)
		cmd.Stdin = bytes.NewBufferString(c.Stdin)
		var out, errOut bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &errOut
		proxy.mu.Lock()
		proxy.paths = nil
		proxy.mu.Unlock()
		err := cmd.Run()
		var exit *exec.ExitError
		if err != nil && !errors.As(err, &exit) {
			t.Fatal(err)
		}
		proxy.mu.Lock()
		paths := proxy.paths
		proxy.mu.Unlock()
		rec.put("client "+name, map[string]any{"exit": cmd.ProcessState.ExitCode(), "stdout": out.String(), "stderr": errOut.String(), "paths": paths})
	}
}
