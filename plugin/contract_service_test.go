package main

// The proxy contract, through the whole proxy: CLIProxyAPI's service runs in-process on a loopback
// port with its real Claude and Codex executors, three Claude API-key accounts (A, B, C) and one
// Codex account (X) pointing at a stub upstream on another loopback port, no plugins, and a temporary
// config and auth folder. Stub hooks stand where quota-pilot's scheduler and usage plugin plug in.
// Waits are scaled down from the spec's (a 45 s stream is 1.5 s here): what is pinned is which
// timings a record carries, not how long they are.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/kuan0808/cliproxy-kit/plugin/internal/hosttest"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	cliusage "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"gopkg.in/yaml.v3"
)

const contractKey = "contract-client-key"
const secondContractKey = "other-contract-client"

// upstreamReply answers one attempt on an account at the stub upstream.
type upstreamReply func(w http.ResponseWriter, r *http.Request)

// stubUpstream serves each account at its own path prefix, from a script per account, and answers
// once the script is spent.
type stubUpstream struct {
	mu     sync.Mutex
	script map[string][]upstreamReply
}

func (u *stubUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	account := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")[0]
	u.mu.Lock()
	var reply upstreamReply = answer
	if left := u.script[account]; len(left) > 0 {
		reply, u.script[account] = left[0], left[1:]
	}
	u.mu.Unlock()
	reply(w, r)
}

func sse(w http.ResponseWriter, events ...string) {
	for _, e := range events {
		_, _ = fmt.Fprint(w, e)
	}
	w.(http.Flusher).Flush()
}

func streamHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	w.(http.Flusher).Flush()
}

const (
	claudeStart = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"" + contractModel + "\",\"content\":[],\"usage\":{\"input_tokens\":1200,\"cache_read_input_tokens\":800,\"cache_creation_input_tokens\":300,\"output_tokens\":1}}}\n\n"
	claudeText  = "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n"
	claudeEnd   = "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\nevent: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	codexText   = "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"status\":\"in_progress\"}}\n\nevent: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg_1\",\"output_index\":0,\"content_index\":0,\"delta\":\"hi\"}\n\n"
	codexEnd    = "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"total_tokens\":15}}}\n\n"
)

// answer is a whole, quick answer in the request's own format.
func answer(w http.ResponseWriter, r *http.Request) {
	streamHeaders(w)
	if strings.HasSuffix(r.URL.Path, "/responses") {
		sse(w, codexText, codexEnd)
		return
	}
	sse(w, claudeStart, claudeText, claudeEnd)
}

// dropped ends the connection with no further byte, as a lost upstream connection does.
func dropped(after time.Duration) upstreamReply {
	return func(http.ResponseWriter, *http.Request) {
		time.Sleep(after)
		panic(http.ErrAbortHandler)
	}
}

func silentThen504(after time.Duration) upstreamReply {
	return func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(after)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusGatewayTimeout)
		_, _ = fmt.Fprint(w, `{"type":"error","error":{"type":"api_error","message":"upstream timed out"}}`)
	}
}

// firstByte is how long an upstream takes to begin: more than one step of a coarse clock (Windows),
// on which a sooner first byte would be of no time at all.
const firstByte = 20 * time.Millisecond

// brokenStream opens the stream with `events` at once, text from `text`, and drops it at `drop`.
func brokenStream(start string, text time.Duration, more string, drop time.Duration) upstreamReply {
	return func(w http.ResponseWriter, _ *http.Request) {
		begun := time.Now()
		time.Sleep(firstByte)
		streamHeaders(w)
		if start != "" {
			sse(w, start)
		}
		time.Sleep(text)
		sse(w, more)
		time.Sleep(drop - time.Since(begun))
		panic(http.ErrAbortHandler)
	}
}

// heldUntilGone answers nothing (or opens the stream first) until the client goes away. It closes
// `reached` when the attempt gets here.
func heldUntilGone(start string, reached chan<- struct{}) upstreamReply {
	return func(w http.ResponseWriter, r *http.Request) {
		close(reached)
		if start != "" {
			time.Sleep(firstByte)
			streamHeaders(w)
			sse(w, start)
		}
		<-r.Context().Done()
	}
}

func unifiedRejection(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Anthropic-Ratelimit-Unified-Status", "rejected")
	w.Header().Set("Anthropic-Ratelimit-Unified-5h-Status", "rejected")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusTooManyRequests)
	_, _ = fmt.Fprint(w, `{"type":"error","error":{"type":"rate_limit_error","message":"rate limited"}}`)
}

type recordedUsage struct {
	cliusage.Record
	scope string
}

// recorder is the usage plugin, registered once: the proxy's usage queue is global, and stopping
// a service stops it for good (service_lifecycle.go:369), so every test shares one proxy.
type recorder struct {
	mu      sync.Mutex
	records []recordedUsage
	busy    atomic.Int32
	overlap atomic.Bool
	// forward, when set, hands each record to the plugin as the host would, before the key is dropped.
	forward func(cliusage.Record)
}

func (r *recorder) HandleUsage(_ context.Context, record cliusage.Record) {
	if r.busy.Add(1) > 1 {
		r.overlap.Store(true)
	}
	defer r.busy.Add(-1)
	time.Sleep(5 * time.Millisecond) // a slow plugin, so two records at once would overlap
	r.mu.Lock()
	if r.forward != nil {
		r.forward(record)
	}
	scope := session.CallerScope(record.APIKey)
	record.APIKey, record.Source = "", ""
	r.records = append(r.records, recordedUsage{record, scope})
	r.mu.Unlock()
}

// harnessStreaming, when set before the shared proxy starts, is its `streaming` settings: the
// keep-alives before the first token, which only a run of TestARealClientAgainstTheHarness turns on.
var harnessStreaming map[string]any

// sharedProxy is the one proxy the tests share, started by the first test that needs it and
// stopped by TestMain.
var sharedProxy struct {
	once     sync.Once
	handlers *handlers.BaseAPIHandler
	url      string
	manager  *coreauth.Manager
	usage    *recorder
	stop     func()
	err      error
}

func TestMain(m *testing.M) {
	hosttest.Offline()
	// Forwarded addresses in the fixtures must never reach a real DNS server.
	lookupAddr = func(context.Context, string, string) ([]string, error) { return nil, nil }
	code := m.Run()
	if sharedProxy.stop != nil {
		sharedProxy.stop()
	}
	os.Exit(code)
}

// OnAfterStart means HTTP is listening. The host then sweeps its accounts under
// its runtime lock. A seed's registration says that sweep holds the lock.
type seedRegistrations map[string]chan struct{}

func (ready seedRegistrations) OnModelsRegistered(_ context.Context, provider, _ string, _ []*cliproxy.ModelInfo) {
	select {
	case ready[provider] <- struct{}{}:
	default:
	}
}

func (seedRegistrations) OnModelsUnregistered(context.Context, string, string) {}

func startSharedProxy() error {
	dir, err := os.MkdirTemp("", "quota-pilot-contract-")
	if err != nil {
		return err
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	// One account per provider makes the proxy bind its Claude and Codex executors; each test then
	// adds its own accounts and these never serve.
	seed := func(name string) []map[string]any {
		return []map[string]any{{"api-key": "sk-seed", "base-url": "http://127.0.0.1:9/" + name}}
	}
	// The proxy registers a Codex API key only with the models its config names.
	codexSeed := seed("seed-codex")
	codexSeed[0]["models"] = []map[string]string{{"name": contractCodexModel}}
	config := map[string]any{
		"host":               "127.0.0.1",
		"port":               port,
		"auth-dir":           filepath.Join(dir, "auths"),
		"api-keys":           []string{contractKey, secondContractKey},
		"max-retry-interval": 30,
		"plugins":            map[string]any{"enabled": false, "dir": filepath.Join(dir, "plugins")},
		// The model catalogs from a file that does not exist: the proxy keeps its built-in ones and
		// never fetches them over the network.
		"models": map[string]string{"catalog": filepath.Join(dir, "none.json"), "codex-catalog": filepath.Join(dir, "none.json"),
			"devin-catalog": filepath.Join(dir, "none.json")},
		"claude-api-key": seed("seed-claude"),
		"codex-api-key":  codexSeed,
	}
	if harnessStreaming != nil {
		config["streaming"] = harnessStreaming
	}
	raw, err := yaml.Marshal(config)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return err
	}
	var cfg sdkconfig.Config
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return err
	}
	manager := coreauth.NewManager(nil, nil, nil)
	ready := seedRegistrations{"claude": make(chan struct{}, 1), "codex": make(chan struct{}, 1)}
	defer cliproxy.SetGlobalModelRegistryHook(nil)
	var reload func(*sdkconfig.Config)
	svc, err := cliproxy.NewBuilder().WithConfig(&cfg).WithConfigPath(path).WithCoreAuthManager(manager).
		WithServerOptions(api.WithRouterConfigurator(func(_ *gin.Engine, base *handlers.BaseAPIHandler, _ *sdkconfig.Config) {
			sharedProxy.handlers = base
		})).
		WithHooks(cliproxy.Hooks{OnAfterStart: func(*cliproxy.Service) { cliproxy.SetGlobalModelRegistryHook(ready) }}).
		// No file watcher: its reloads would put the proxy's own plugin host back as the scheduler.
		WithWatcherFactory(func(_, _ string, apply func(*sdkconfig.Config)) (*cliproxy.WatcherWrapper, error) {
			reload = apply
			return &cliproxy.WatcherWrapper{}, nil
		}).Build()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = svc.Run(ctx)
	}()
	sharedProxy.stop = func() {
		cancel()
		<-done
		os.RemoveAll(dir)
	}
	deadline := time.After(20 * time.Second)
	for _, registered := range ready {
		select {
		case <-registered:
		case <-deadline:
			return errors.New("the proxy did not register its seed models")
		}
	}
	for _, auth := range manager.List() {
		auth.Disabled = true
		if _, err := manager.Update(ctx, auth); err != nil {
			return err
		}
	}
	// The startup sweep passes over the accounts twice, and withdraws the models of any it finds the
	// second time that the config does not name: a test's own, were one added by then. A reload takes
	// the same lock, so it returns with that sweep over, and its own leaves the seeds no models.
	reload(&cfg)
	sharedProxy.url, sharedProxy.manager, sharedProxy.usage = fmt.Sprintf("http://127.0.0.1:%d", port), manager, &recorder{}
	cliusage.RegisterPlugin(sharedProxy.usage)
	return nil
}

// contractService is the shared proxy with this test's accounts, upstream and scheduler.
type contractService struct {
	url       string
	manager   *coreauth.Manager
	scheduler *stubScheduler
	names     map[string]string // auth id to account name
}

var accountSerial atomic.Int64

// startContractService gives the shared proxy fresh accounts A, B and C (Claude) and X (Codex)
// at a new stub upstream, with `retry` request-retry rounds.
func startContractService(t *testing.T, retry int, script map[string][]upstreamReply) *contractService {
	t.Helper()
	upstream := &stubUpstream{script: script}
	server := &http.Server{Handler: upstream}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	base := "http://" + listener.Addr().String()

	sharedProxy.once.Do(func() { sharedProxy.err = startSharedProxy() })
	if sharedProxy.err != nil {
		t.Fatal(sharedProxy.err)
	}
	s := &contractService{url: sharedProxy.url, manager: sharedProxy.manager, names: map[string]string{}}
	s.manager.SetRetryConfig(retry, 30*time.Second, 0)
	registry := cliproxy.GlobalModelRegistry()
	serial := accountSerial.Add(1)
	for _, a := range []struct {
		name, provider string
		models         []string
	}{
		{"A", "claude", []string{contractModel, contractOtherModel}},
		{"B", "claude", []string{contractModel, contractOtherModel}},
		{"C", "claude", []string{contractModel, contractOtherModel}},
		{"X", "codex", []string{contractCodexModel}},
	} {
		// As the proxy builds an API-key account from its config (synthesizer: api_key, base_url).
		auth := &coreauth.Auth{ID: fmt.Sprintf("%s:apikey:contract-%d-%s", a.provider, serial, a.name), Provider: a.provider,
			Label: a.provider + "-apikey", Status: coreauth.StatusActive,
			Attributes: map[string]string{"api_key": "sk-" + a.name, "auth_kind": "apikey", "base_url": base + "/" + a.name}}
		if _, err := s.manager.Register(context.Background(), auth); err != nil {
			t.Fatal(err)
		}
		var infos []*cliproxy.ModelInfo
		for _, model := range a.models {
			infos = append(infos, &cliproxy.ModelInfo{ID: model})
		}
		registry.RegisterClient(auth.ID, a.provider, infos)
		s.manager.RefreshSchedulerEntry(auth.ID)
		s.names[auth.ID] = a.name
		t.Cleanup(func() {
			registry.UnregisterClient(auth.ID)
			s.manager.Remove(context.Background(), auth.ID)
		})
	}
	s.scheduler = &stubScheduler{answer: s.pickA}
	s.manager.SetPluginScheduler(s.scheduler)
	return s
}

// records returns the first n usage records of this test's accounts.
func (s *contractService) records(t *testing.T, n int) []recordedUsage {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var got []recordedUsage
		sharedProxy.usage.mu.Lock()
		for _, r := range sharedProxy.usage.records {
			if _, ours := s.names[r.AuthID]; ours {
				got = append(got, r)
			}
		}
		sharedProxy.usage.mu.Unlock()
		if len(got) >= n {
			return got[:n]
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("fewer than %d usage records", n)
	return nil
}

func (s *contractService) id(name string) string {
	for id, n := range s.names {
		if n == name {
			return id
		}
	}
	return ""
}

func (s *contractService) offered(req pluginapi.SchedulerPickRequest) string {
	var names []string
	for _, c := range req.Candidates {
		names = append(names, s.names[c.ID])
	}
	slices.Sort(names)
	return strings.Join(names, "")
}

func (s *contractService) pickA(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
	if strings.Contains(s.offered(req), "A") {
		return pluginapi.SchedulerPickResponse{AuthID: s.id("A"), Handled: true}
	}
	return pluginapi.SchedulerPickResponse{AuthID: req.Candidates[0].ID, Handled: true}
}

func (s *contractService) declineWithoutA(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
	if strings.Contains(s.offered(req), "A") {
		return pluginapi.SchedulerPickResponse{AuthID: s.id("A"), Handled: true}
	}
	return pluginapi.SchedulerPickResponse{Handled: true, Reject: true, RejectReason: declineReason}
}

// request is a streaming request as Claude Code (or Codex, for the Codex model) sends it.
func (s *contractService) request(ctx context.Context, model string) *http.Request {
	path, body := "/v1/messages", fmt.Sprintf(`{"model":%q,"max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, model)
	if model == contractCodexModel {
		path, body = "/v1/responses", fmt.Sprintf(`{"model":%q,"stream":true,"input":"hi"}`, model)
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, s.url+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+contractKey)
	req.Header.Set("X-Claude-Code-Session-Id", "s1")
	return req
}

// post sends a request and reads the whole response.
func (s *contractService) post(t *testing.T, model string) {
	t.Helper()
	resp, err := http.DefaultClient.Do(s.request(context.Background(), model))
	if err != nil {
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
}

func TestTheProxyServesAContractRequestThroughItsRealExecutor(t *testing.T) {
	s := startContractService(t, 3, nil)
	s.post(t, contractModel)
	r := s.records(t, 1)[0]
	if r.Failed || s.names[r.AuthID] != "A" || r.Detail.InputTokens != 1200 || r.TraceID == "" {
		t.Fatalf("record %+v", r)
	}
}

// Point 3: the records of one request reach the usage plugin in the order they were published, the
// failed attempt before the retry's success, one at a time.
func TestUsageRecordsReachThePluginInOrderOneAtATime(t *testing.T) {
	s := startContractService(t, 3, map[string][]upstreamReply{"A": {dropped(0)}})
	s.scheduler.answer = s.declineWithoutA
	s.post(t, contractModel)
	got := s.records(t, 2)
	if !got[0].Failed || got[1].Failed || s.names[got[0].AuthID] != "A" || s.names[got[1].AuthID] != "A" {
		t.Fatalf("records %+v", got)
	}
	if got[0].TraceID == "" || got[1].TraceID != got[0].TraceID {
		t.Fatalf("traces %q, %q", got[0].TraceID, got[1].TraceID)
	}
	t.Run("one at a time", func(t *testing.T) {
		id := s.id("B")
		for i := range 20 {
			cliusage.PublishRecord(context.Background(), cliusage.Record{AuthID: id, RequestID: fmt.Sprint(i)})
		}
		all := s.records(t, 22)
		for i, r := range all[2:] {
			if r.RequestID != fmt.Sprint(i) {
				t.Fatalf("record %d is %s", i, r.RequestID)
			}
		}
		if sharedProxy.usage.overlap.Load() {
			t.Fatal("the plugin handled two records at once")
		}
	})
}

// Point 6, through the real Claude executor: an Anthropic 429 with a unified rate-limit rejection
// on one model limits the whole credential, so A is absent from every model's picks.
func TestAUnifiedRateLimitRejectionLeavesTheAccountOutForEveryModel(t *testing.T) {
	s := startContractService(t, 0, map[string][]upstreamReply{"A": {unifiedRejection}})
	s.post(t, contractModel)
	before := len(s.scheduler.requests())
	s.post(t, contractOtherModel)
	if got := s.offered(s.scheduler.requests()[before]); got != "BC" {
		t.Fatalf("the next pick for %s offered %s", contractOtherModel, got)
	}
}

// What host.routing.reset_cooldown calls, the manager's ResetQuota, puts an account a unified
// rejection left out for every model back at once: quota-pilot relies on it after a reset in place.
func TestResettingTheCooldownPutsARejectedAccountBack(t *testing.T) {
	s := startContractService(t, 0, map[string][]upstreamReply{"A": {unifiedRejection}})
	s.post(t, contractModel)
	if _, _, err := s.manager.ResetQuota(coreauth.WithSkipPersist(context.Background()), s.id("A")); err != nil {
		t.Fatal(err)
	}
	before := len(s.scheduler.requests())
	s.post(t, contractOtherModel)
	if got := s.offered(s.scheduler.requests()[before]); got != "ABC" {
		t.Fatalf("the next pick for %s after the reset offered %s", contractOtherModel, got)
	}
}

// Point 8: what the failure record of a broken stream carries, and that its ttft tells a broken
// answer from a hang.
func TestABrokenStreamsRecordTellsABrokenAnswerFromAHang(t *testing.T) {
	const text, drop = 200 * time.Millisecond, 1500 * time.Millisecond
	cases := []struct {
		name   string
		model  string
		reply  upstreamReply
		status int           // the record's failure status
		tokens int64         // input tokens the record carries
		ttft   time.Duration // 0: absent; else the least it is
		under  time.Duration // the most it is, when present
	}{
		{"a Claude stream dropped after its text keeps the usage seen and an early ttft", contractModel,
			brokenStream(claudeStart, text, claudeText, drop), 0, 1200, 1, drop / 2},
		{"a Codex stream dropped after its text is a 408 with no tokens and an early ttft", contractCodexModel,
			brokenStream("", text, codexText, drop), 408, 0, 1, drop / 2},
		{"a Claude 504 after silence has its ttft at the 504", contractModel, silentThen504(drop), 504, 0, drop, 2 * drop},
		{"a Codex 504 after silence has its ttft at the 504", contractCodexModel, silentThen504(drop), 504, 0, drop, 2 * drop},
		{"a Claude connection dropped after silence has no ttft", contractModel, dropped(drop), 0, 0, 0, 0},
		{"a Codex connection dropped after silence has no ttft", contractCodexModel, dropped(drop), 0, 0, 0, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			account := "A"
			if c.model == contractCodexModel {
				account = "X"
			}
			s := startContractService(t, 0, map[string][]upstreamReply{account: {c.reply}})
			if account == "A" {
				s.scheduler.answer = s.declineWithoutA
			}
			s.post(t, c.model)
			r := s.records(t, 1)[0]
			if !r.Failed || s.names[r.AuthID] != account || r.Fail.StatusCode != c.status || r.Detail.InputTokens != c.tokens {
				t.Fatalf("record %+v", r)
			}
			if c.tokens > 0 && (r.Detail.CacheReadTokens != 800 || r.Detail.CacheCreationTokens != 300) {
				t.Fatalf("cache tokens %+v", r.Detail)
			}
			if c.ttft == 0 && r.TTFT != 0 || c.ttft > 0 && (r.TTFT < c.ttft || r.TTFT > c.under) {
				t.Fatalf("ttft %v, want %v to %v; latency %v", r.TTFT, c.ttft, c.under, r.Latency)
			}
		})
	}
}

// Point 10: a client cancel during an attempt publishes a failure record with status 499 and its
// wait, with no ttft when nothing came and one when the stream had started. The client cancels
// `wait` after the attempt reached the upstream, or after it read the start of the stream, so the
// time the request took to get there is never part of that wait.
func TestAClientCancelRecords499WithItsWait(t *testing.T) {
	const wait = 700 * time.Millisecond
	cases := []struct{ name, start string }{
		{"a cancel before any byte has no ttft", ""},
		{"a cancel after the stream started has a ttft", claudeStart},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			attempt, streaming := make(chan struct{}), make(chan struct{})
			s := startContractService(t, 3, map[string][]upstreamReply{"A": {heldUntilGone(c.start, attempt)}})
			s.scheduler.answer = s.declineWithoutA
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			begun := time.Now()
			go func() {
				<-attempt
				if c.start != "" {
					<-streaming
				}
				time.Sleep(wait)
				cancel()
			}()
			if resp, err := http.DefaultClient.Do(s.request(ctx, contractModel)); err == nil {
				if n, _ := resp.Body.Read(make([]byte, 1)); n > 0 {
					close(streaming)
				}
				_, _ = io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
			}
			r := s.records(t, 1)[0]
			took := time.Since(begun)
			if !r.Failed || r.Fail.StatusCode != 499 || r.Latency < wait || r.Latency > took {
				t.Fatalf("record failed %v, status %d, latency %v of %v", r.Failed, r.Fail.StatusCode, r.Latency, took)
			}
			if c.start == "" && r.TTFT != 0 || c.start != "" && (r.TTFT <= 0 || r.TTFT > r.Latency-wait) {
				t.Fatalf("ttft %v, latency %v", r.TTFT, r.Latency)
			}
		})
	}
}

// Fact 1 of the proxy contract, what a real Claude Code does with what the proxy answers: run by
// hand, never in CI. The shared proxy listens on a local port with a stub upstream behind it, and
// Claude Code is pointed at it from a throwaway config folder with contractKey, a made-up key, so
// no account and no other proxy is reached (docs/architecture.md, "Upstream behaviour it relies
// on"). One case per run, since a case may set the proxy's keep-alives before it starts:
//
//	QUOTA_PILOT_HARNESS=<dir> QUOTA_PILOT_HARNESS_CASE=<case> go test -run TestARealClientAgainstTheHarness -timeout 60m .
//
// decline: every pick is declined, so each request is answered 503 with the reason at once.
// status-529: A answers 529 at once and is never cooled, every other pick is declined.
// keepalive-529: keep-alives every second before the first token; A answers 529 after 2.5 s.
// keepalive-dropped: the same, but A's connection drops after 2.5 s, with no retry round.
// stop-* and choice-*: a listener of their own (docs/stop-proof.md, "Repeating the checks").
//
// It writes the proxy's URL to <dir>/url, appends each pick and upstream attempt to
// <dir>/requests.jsonl as it comes, and serves until <dir>/stop exists.
func TestARealClientAgainstTheHarness(t *testing.T) {
	dir, which := os.Getenv("QUOTA_PILOT_HARNESS"), os.Getenv("QUOTA_PILOT_HARNESS_CASE")
	if dir == "" {
		t.Skip("run by hand: QUOTA_PILOT_HARNESS=<dir> QUOTA_PILOT_HARNESS_CASE=<case>")
	}
	if strings.HasPrefix(which, "stop-") {
		runStopClient(t, dir, strings.TrimPrefix(which, "stop-"))
		return
	}
	if provider, ok := strings.CutPrefix(which, "choice-"); ok {
		runChoiceClient(t, dir, provider)
		return
	}
	type harnessCase struct {
		retry     int
		keepalive bool
		fail      upstreamReply // A's every attempt; nil answers
		decline   func(s *contractService) func(pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse
	}
	declineAll := func(*contractService) func(pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		return func(pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
			return pluginapi.SchedulerPickResponse{Handled: true, Reject: true, RejectReason: declineReason}
		}
	}
	keepA := func(s *contractService) func(pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		return s.declineWithoutA
	}
	overloaded := func(after time.Duration) upstreamReply {
		return func(w http.ResponseWriter, _ *http.Request) {
			time.Sleep(after)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(529)
			_, _ = fmt.Fprint(w, `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`)
		}
	}
	c, ok := map[string]harnessCase{
		"decline":           {retry: 3, decline: declineAll},
		"status-529":        {retry: 3, fail: overloaded(0), decline: keepA},
		"keepalive-529":     {retry: 3, keepalive: true, fail: overloaded(2500 * time.Millisecond), decline: keepA},
		"keepalive-dropped": {retry: 0, keepalive: true, fail: dropped(2500 * time.Millisecond), decline: keepA},
	}[which]
	if !ok {
		t.Fatalf("unknown case %q", which)
	}
	if c.keepalive {
		if sharedProxy.url != "" {
			t.Fatal("the shared proxy started before this case could set its keep-alives: run this test alone")
		}
		harnessStreaming = map[string]any{"keepalive-seconds": 1, "send-keepalive-before-ft": true}
	}
	var mu sync.Mutex
	log, err := os.OpenFile(filepath.Join(dir, "requests.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	note := func(fields map[string]any) {
		fields["at"] = time.Now().Format(time.RFC3339Nano)
		line, _ := json.Marshal(fields)
		mu.Lock()
		defer mu.Unlock()
		_, _ = log.Write(append(line, '\n'))
	}
	s := startContractService(t, c.retry, nil)
	// A is never cooled, so each new request offers it again, as for a failure the proxy does not
	// cool; the upstream answers as the case says, and counts tokens for whoever asks.
	a, _ := s.manager.GetByID(s.id("A"))
	a.Metadata = map[string]any{"disable_cooling": true}
	if _, err := s.manager.Update(context.Background(), a); err != nil {
		t.Fatal(err)
	}
	upstream := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		account := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")[0]
		note(map[string]any{"what": "upstream", "account": account, "path": r.URL.Path})
		switch {
		case strings.Contains(r.URL.Path, "count_tokens"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprint(w, `{"input_tokens":10}`)
		case account == "A" && c.fail != nil:
			c.fail(w, r)
		default:
			answer(w, r)
		}
	})}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go upstream.Serve(listener)
	defer upstream.Close()
	for _, name := range []string{"A", "B", "C"} {
		auth, _ := s.manager.GetByID(s.id(name))
		auth.Attributes["base_url"] = "http://" + listener.Addr().String() + "/" + name
		if _, err := s.manager.Update(context.Background(), auth); err != nil {
			t.Fatal(err)
		}
	}
	answerPick := c.decline(s)
	s.scheduler.answer = func(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		resp := answerPick(req)
		picked := s.names[resp.AuthID]
		if resp.Reject {
			picked = "declined"
		}
		note(map[string]any{"what": "pick", "model": req.Model, "offered": s.offered(req), "answer": picked})
		return resp
	}
	if err := os.WriteFile(filepath.Join(dir, "url"), []byte(s.url+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Logf("serving %s case %s at %s; touch %s to stop", dir, which, s.url, filepath.Join(dir, "stop"))
	for deadline := time.Now().Add(55 * time.Minute); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(dir, "stop")); err == nil {
			return
		}
	}
}
