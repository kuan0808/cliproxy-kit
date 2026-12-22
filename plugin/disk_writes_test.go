package main

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// diskMeter counts the bytes that reach each file of the data folder, as the folder itself shows
// them: a file another took the place of was written whole, one that grew was appended to.
type diskMeter struct {
	seen  map[string]os.FileInfo
	wrote map[string]int64
	times map[string]int
}

func (m *diskMeter) read(t *testing.T) {
	t.Helper()
	now := map[string]os.FileInfo{}
	err := filepath.WalkDir(kitDir(), func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		info, err := d.Info()
		now[path] = info
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if m.seen != nil {
		for path, info := range now {
			was, had := m.seen[path]
			n := info.Size()
			switch {
			case had && os.SameFile(was, info) && was.ModTime().Equal(info.ModTime()) && was.Size() == n:
				continue
			case had && os.SameFile(was, info) && n > was.Size():
				n -= was.Size()
			}
			name, _ := filepath.Rel(kitDir(), path)
			m.wrote[name] += n
			m.times[name]++
		}
	}
	m.seen = now
}

// storedHistory leaves the data folder as a busy proxy does: sessions of the last day in the
// state with the client keys ever used, and of the last months in the session records. Everything
// in it is made up.
func storedHistory(t *testing.T, daySessions, records, keys int) {
	t.Helper()
	now := time.Now()
	p := core.Persisted{SchemaVersion: core.SchemaVersion, Bindings: map[string]core.Binding{}, Sessions: map[string]core.SavedSession{},
		Accounts: map[string]core.SavedAccount{}, Clients: map[string]time.Time{strings.Repeat("a", 64): now}, KeyedAt: now}
	for i := range daySessions {
		id, at, owned := fmt.Sprintf("claude:10000000-0000-4000-8000-%012d", i), now.Add(-time.Duration(i)*30*time.Second), false
		p.Bindings["claude|"+id] = core.Binding{AuthID: fmt.Sprintf("claude-%d@example.com.json", i%4), Reason: "weekly quota resets soonest",
			LastUsed: at, At: at, ThreadAuth: fmt.Sprintf("claude-%d@example.com.json", i%4)}
		p.Sessions[id] = core.SavedSession{Provider: "claude", Model: "claude-opus-5-5", RoutedModel: "claude-opus-5-5", RequestedModel: "claude-opus-5-5",
			ServedAuth: fmt.Sprintf("claude-%d@example.com.json", i%4), LastMainAt: at, LastSeen: at, Client: strings.Repeat("a", 64), Owned: true,
			Ambiguous: &owned, Last: core.Tokens{Input: 1200, Output: 900, CacheRead: 88000, CacheCreation: 2100, At: at}}
	}
	if keys > 0 {
		p.Selectors = &core.SavedSelectors{}
	}
	for i := range keys {
		at := now.Add(-time.Duration(i+1) * time.Hour)
		p.Clients[fmt.Sprintf("%064x", i+1)] = at
		p.Selectors.Entries = append(p.Selectors.Entries, core.SavedSelector{Selector: fmt.Sprintf("sel-%024x", i+1),
			ScopeHash: fmt.Sprintf("%064x", i+1), Last: at})
	}
	named = map[string]namedSession{}
	for i := range records {
		at := now.Add(-time.Duration(i) * 10 * time.Minute)
		if i >= 12000 {
			at = now.Add(-80 * 24 * time.Hour)
		}
		named[fmt.Sprintf("claude:20000000-0000-4000-8000-%012d", i)] = namedSession{Title: fmt.Sprintf("Synthetic session title number %d", i),
			Asked: "A synthetic first request, as long as a title may be kept here", Cwd: fmt.Sprintf("/home/example/projects/made-up-project-%d", i%40),
			Root: fmt.Sprintf("/home/example/projects/made-up-project-%d", i%40), Repo: fmt.Sprintf("github.com/example/made-up-project-%d", i%40),
			Placed: true, At: at.UnixMilli()}
	}
	usageDir()
	for path, v := range map[string]any{statePath(): p, namedPath(): named} {
		if err := os.WriteFile(path, mustJSON(t, v), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	named = nil
}

// serveOne is one request of a session under a client key through the plugin's own entry points:
// it arrives with the caller scope the host derives from the key, an account is picked, its usage is
// recorded, and its band reads the snapshot.
func serveOne(t *testing.T, i, session int, key string, at time.Time) {
	t.Helper()
	id, trace := fmt.Sprintf("30000000-0000-4000-8000-%012d", session), fmt.Sprintf("trace-%d", i)
	model, scope := "claude-opus-5-5", cliproxysession.CallerScope(key)
	h := http.Header{"X-Claude-Code-Session-Id": {id}, "User-Agent": {"claude-cli/2.1.346 (external, cli)"}}
	body := []byte(`{"tools":[{"name":"Read"}],"system":"Primary working directory: /home/example/projects/new","messages":[{"role":"user","content":"synthetic request"}]}`)
	manualCall[pluginapi.RequestInterceptResponse](t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{
		TraceID: trace, SourceFormat: "claude", Model: model, RequestedModel: model, Headers: h, Body: body,
		CallerScope: scope, Metadata: map[string]any{cliproxyexecutor.RequestPathMetadataKey: "/v1/messages", cliproxyexecutor.CallerScopeMetadataKey: scope}})
	pick := pluginapi.SchedulerPickRequest{Provider: "claude", Providers: []string{"claude"}, Model: model}
	for a := range 4 {
		pick.Candidates = append(pick.Candidates, pluginapi.SchedulerAuthCandidate{ID: fmt.Sprintf("claude-%d@example.com.json", a), Provider: "claude"})
	}
	pick.Options.Metadata = map[string]any{"canonical_session_id": "claude:" + id, cliproxyexecutor.CallerScopeMetadataKey: scope}
	got := manualCall[pluginapi.SchedulerPickResponse](t, pluginabi.MethodSchedulerPick, pick)
	r := pluginapi.UsageRecord{RequestID: fmt.Sprintf("exec-%d", i), TraceID: trace, Provider: "claude", Model: model, ResponseModel: model,
		SessionID: "claude:" + id, AuthID: got.AuthID, APIKey: key, IsNativeKey: true, RequestedAt: at, Latency: 4 * time.Second, TTFT: time.Second,
		ResponseHeaders: http.Header{
			"Anthropic-Ratelimit-Unified-5h-Utilization": {fmt.Sprint(0.1 + float64(i)/2000)}, "Anthropic-Ratelimit-Unified-5h-Reset": {fmt.Sprint(at.Add(3 * time.Hour).Truncate(5 * time.Hour).Add(5 * time.Hour).Unix())},
			"Anthropic-Ratelimit-Unified-7d-Utilization": {fmt.Sprint(0.2 + float64(i)/20000)}, "Anthropic-Ratelimit-Unified-7d-Reset": {fmt.Sprint(at.Truncate(24 * time.Hour).Add(72 * time.Hour).Unix())}}}
	r.Detail = pluginapi.UsageDetail{InputTokens: 1200, OutputTokens: 900, CacheReadTokens: 88000, CacheCreationTokens: 2100}
	if _, err := handleMethod(pluginabi.MethodUsageHandle, mustJSON(t, r)); err != nil {
		t.Fatal(err)
	}
	status, answer := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", http.Header{"Authorization": {"Bearer " + key},
		"X-Band-Session": {"claude:" + id}, "X-Band-Title": {fmt.Sprintf("Session%%20%d", session)}, "X-Band-Cwd": {"/home/example/projects/new"},
		"X-Band-Root": {"/home/example/projects/new"}, "X-Band-Repo": {"github.com/example/new"}}, nil)
	if status != http.StatusOK || !json.Valid(answer) {
		t.Fatalf("band = %d: %s", status, answer)
	}
}

// newProxy is the plugin as a proxy that starts on the data folder finds it: nothing in memory but
// what the folder holds.
func newProxy(t *testing.T) {
	t.Helper()
	resetNamed()
	resetLogIndex()
	state = core.New(newBootID(), nil)
	loadState()
}

// dataFolder is an empty data folder, and the plugin's memory put back as it was afterwards.
func dataFolder(t *testing.T) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	saved := state
	t.Cleanup(func() {
		state = saved
		resetNamed()
		resetLogIndex()
	})
}

// A request writes what it adds, however much is stored: on 2026-12-22 macOS reported a proxy that
// wrote 650 KB a second, whole files of history rewritten for each request.
func TestARequestWritesWhatItAddsHoweverMuchIsStored(t *testing.T) {
	const requests, sessions, inUse, bound = 100, 20, 5, 4096
	for _, stored := range []struct {
		name               string
		day, records, keys int
		log                int64
	}{
		{"nothing stored", 0, 0, 0, 0},
		{"a busy proxy", 1700, 9500, 50, 99 << 20},
		{"twice that", 3400, 19000, 100, 198 << 20},
	} {
		t.Run(stored.name, func(t *testing.T) {
			dataFolder(t)
			storedHistory(t, stored.day, stored.records, stored.keys)
			// The month's log at its size, without its blocks: it is only ever added to.
			month := filepath.Join(usageDir(), time.Now().Format("2006-01")+".jsonl")
			if err := os.WriteFile(month, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Truncate(month, stored.log); err != nil {
				t.Fatal(err)
			}
			newProxy(t)
			pass := time.Now()
			storePass(&pass)
			meter := &diskMeter{wrote: map[string]int64{}, times: map[string]int{}}
			meter.read(t)
			start := time.Now().Add(-requests * time.Second)
			for i := range requests {
				serveOne(t, i, i%sessions, fmt.Sprintf("synthetic-key-%d", i%inUse), start.Add(time.Duration(i)*time.Second))
				storePass(&pass) // the store loop's next second
				meter.read(t)
			}
			if n := len(state.Selectors()); n != stored.keys+inUse {
				t.Fatalf("%d selectors, want one for each of %d keys", n, stored.keys+inUse)
			}
			total := int64(0)
			for name, n := range meter.wrote {
				t.Logf("%-28s %6d bytes a request in %d writes", name, n/requests, meter.times[name])
				total += n
			}
			if total/requests > bound {
				t.Errorf("a request wrote %d bytes, want at most %d", total/requests, bound)
			}
		})
	}
}
