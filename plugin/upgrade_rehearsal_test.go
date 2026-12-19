package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// One step of the upgrade and rollback rehearsal, run by scripts/test_upgrade_rollback.py: this
// file and legacy_parity_test.go compile unchanged in the tagged v0.4.1 plugin and in this one.
// Each step is one proxy run of one build on the same home, so each build starts from the state
// file, the session names and the usage log the build before it left: QP_REHEARSAL_HOME is that
// home, QP_REHEARSAL_SETTINGS the plugin settings the step loads, QP_REHEARSAL_HOURS how long
// after the first step it runs. Every step asks the same questions; QP_REHEARSAL_OUT receives the
// answers for the script to compare. Every account, key, session and figure is made up.

const (
	rehearsalOpus, rehearsalFable = "claude-opus-5-5", "claude-fable-5-2"
	rehearsalA, rehearsalC        = "made-up-ada.json", "made-up-bea.json"
)

func TestUpgradeRehearsalStep(t *testing.T) {
	home := os.Getenv("QP_REHEARSAL_HOME")
	if home == "" {
		t.Skip("run by scripts/test_upgrade_rollback.py")
	}
	hours, err := strconv.Atoi(os.Getenv("QP_REHEARSAL_HOURS"))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	resetNamed()
	rec := &parityRecord{}
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		// The proxy's run starts this long after the first: a reading the last run left is stale.
		time.Sleep(time.Duration(hours) * time.Hour)
		// After the first run c's week resets sooner than a's: a new session goes to c, while the
		// session bound to a on the first run, with nothing to leave a for, stays there.
		weekA := 2 * 24 * time.Hour
		if hours > 0 {
			weekA = 4 * 24 * time.Hour
		}
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: rehearsalA, AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: rehearsalC, AuthIndex: "3", Provider: "claude", Email: "bea@example.com"},
			{ID: "made-up-codex-w.json", AuthIndex: "5", Provider: "codex", Email: "xia@example.com"},
		}
		h.usage = map[string]func() (int, string){
			rehearsalA:             claudeParity(10, 30, 100, 3*time.Hour, weekA),
			rehearsalC:             claudeParity(10, 40, 100, 3*time.Hour, 3*24*time.Hour),
			"made-up-codex-w.json": codexParity(10, 30),
		}
		ph := &parityHost{reads: map[string]int{}, models: map[string][]string{
			rehearsalA: {rehearsalOpus, rehearsalFable}, rehearsalC: {rehearsalOpus, rehearsalFable},
			"made-up-codex-w.json": {"gpt-6-sol", "gpt-6.3-astra"},
		}}
		callHost = ph.wrap(h.call)

		// The host registers the plugin with the settings as the file holds them, then the plugin
		// reads what the run before it left.
		paritySettings(t, os.Getenv("QP_REHEARSAL_SETTINGS"))
		var names []string
		for _, f := range registration()["metadata"].(pluginapi.Metadata).ConfigFields {
			names = append(names, f.Name)
		}
		rec.put("panel fields", names)
		loadState()
		acceptKey(parityKey)
		pollOnce(t.Context(), 0, false)
		readServed()
		snapshot := rehearsalSnapshot(t)
		rec.put("load error", snapshot["last_error"])
		rec.put("policy", snapshot["policy"])
		// Whether Settings may save here: never before guarded writing and activation are proven on
		// the host (404 where the build has no Settings).
		status, schema := resourceGetQuiet("/v0/management/quota-pilot/schema", nil, nil)
		rec.put("schema", parityReply(status, schema))

		// The session bound on the first run keeps its account through every build; a new session
		// takes the account each build would give it now.
		bound := parityPick(t, rec, "bound pick", "claude", rehearsalOpus, "claude:bound", rehearsalA, rehearsalC)
		parityPick(t, rec, "new pick", "claude", rehearsalOpus, "claude:new-"+strconv.Itoa(hours), rehearsalA, rehearsalC)
		parityCall(t, pluginabi.MethodUsageHandle, pluginapi.UsageRecord{RequestID: "bound-" + strconv.Itoa(hours), Provider: "claude",
			Model: rehearsalOpus, APIKey: parityKey, IsNativeKey: true, SessionID: "claude:bound", AuthID: bound, RequestedAt: time.Now(),
			Detail: pluginapi.UsageDetail{InputTokens: 100, OutputTokens: 10}})

		// A first turn on Fable, used up on both accounts, named by its session header: with the
		// caller scope the host derives from an accepted key, and alone, as from a proxy that asks
		// for no key.
		turn := `{"model":"` + rehearsalFable + `","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"demo","input_schema":{"type":"object"}}]}`
		for name, meta := range map[string]map[string]any{
			"first turn":             {"request_path": "/v1/messages", "caller_scope": parityScope, "requested_model": rehearsalFable},
			"first turn header only": {"request_path": "/v1/messages", "requested_model": rehearsalFable},
		} {
			var routed pluginapi.ModelRouteResponse
			if err := json.Unmarshal(parityCall(t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{SourceFormat: "claude",
				RequestedModel: rehearsalFable, AvailableProviders: []string{"claude", "codex"},
				Headers: http.Header{"X-Claude-Code-Session-Id": {strings.ReplaceAll(name, " ", "-") + "-" + strconv.Itoa(hours)}}, Body: []byte(turn), Metadata: meta}), &routed); err != nil {
				t.Fatal(err)
			}
			rec.put(name, map[string]any{"handled": routed.Handled, "target": routed.Target, "model": routed.TargetModel})
		}

		parityBand(rec, "band", "bound", rehearsalOpus)
		parityBand(rec, "band fable", "bound", rehearsalFable)
		parityPool(rec, "pool", url.Values{"model": {rehearsalOpus}, "floor": {"25"}})

		// The session one key owns: asked before and after a turn of its own on this run.
		paritySession(t, rec, "owned before", parityKey, "")
		if os.Getenv("QP_REHEARSAL_OWN") != "" {
			headers := http.Header{"X-Claude-Code-Session-Id": {"legacy"}}
			ownTurn := `{"model":"` + rehearsalOpus + `","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"demo","input_schema":{"type":"object"}}]}`
			ownMeta := map[string]any{"request_path": "/v1/messages", "caller_scope": parityScope, "requested_model": rehearsalOpus}
			trace := "owned-" + strconv.Itoa(hours)
			parityCall(t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{SourceFormat: "claude", RequestedModel: rehearsalOpus,
				AvailableProviders: []string{"claude", "codex"}, Headers: headers, Body: []byte(ownTurn), Metadata: ownMeta})
			parityCall(t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{RequestID: trace, TraceID: trace,
				SourceFormat: "claude", Model: rehearsalOpus, RequestedModel: rehearsalOpus, Headers: headers, Body: []byte(ownTurn),
				CallerScope: parityScope, Metadata: ownMeta})
			served := parityPick(t, rec, "owned pick", "claude", rehearsalOpus, "claude:legacy", rehearsalA, rehearsalC)
			parityCall(t, pluginabi.MethodUsageHandle, pluginapi.UsageRecord{RequestID: trace, TraceID: trace, Provider: "claude",
				Model: rehearsalOpus, APIKey: parityKey, IsNativeKey: true, SessionID: "claude:legacy", AuthID: served, RequestedAt: time.Now()})
			paritySession(t, rec, "owned after", parityKey, "")
		}

		if raw := os.Getenv("QP_REHEARSAL_CLIENTS"); raw != "" {
			rehearsalClients(t, rec, raw)
		}

		// What the proxy writes as it stops: the log lines, the state file and the session names.
		appendLog(state.TakeLog())
		takeLines()
		saveState()
		saveNamed()
		status, body := resourceGetQuiet("/v0/management/quota-pilot/usage", nil, url.Values{"range": {"30d"}, "account": {"all"}, "tz": {"UTC"}})
		rec.put("usage", parityReply(status, body))
	})
	parityWrite(t, rec)
}

func rehearsalSnapshot(t *testing.T) map[string]any {
	t.Helper()
	status, body := resourceGetQuiet("/v0/management/quota-pilot/snapshot", nil, nil)
	var doc map[string]any
	if status != http.StatusOK || json.Unmarshal(body, &doc) != nil {
		t.Fatalf("snapshot: %d %s", status, body)
	}
	return doc
}

// rehearsalClients runs the client commands the script names against this run's plugin over
// loopback, each with only the environment given there and the proxy's address and key: the
// command line, what it is fed on stdin, and the exit, output and paths asked of each.
func rehearsalClients(t *testing.T, rec *parityRecord, raw string) {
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
