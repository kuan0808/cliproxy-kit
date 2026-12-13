package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

func TestStopSocketAndHTTPFallbackShareATurn(t *testing.T) {
	h := newStopHost(t, "intercept", 0)
	url := h.listen(t)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(url, "http")+"/v1/responses", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(4 * time.Second))
	body := fmt.Sprintf(`{"type":"response.create","model":%q,"input":[{"role":"user","content":"fixture"}]}`, contractCodexModel)
	if err := conn.WriteMessage(websocket.TextMessage, []byte(body)); err != nil {
		t.Fatal(err)
	}
	_, msg, err := conn.ReadMessage()
	if err != nil || gjson.GetBytes(msg, "status").Int() != 400 || len(h.hooks.requests()) != 1 {
		t.Fatalf("socket: %s %v", msg, err)
	}
	t.Logf("socket status 400, C3 preserved: %t", strings.Contains(string(msg), stopReason))
	resp, err := http.Post(url+"/v1/responses", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 400 || !strings.Contains(string(b), stopReason) {
		t.Fatalf("fallback: %d %s", resp.StatusCode, b)
	}
	if got := h.trace.counts()["submit"]; got != 2 {
		t.Fatalf("%d submissions, missed fallback", got)
	}
}

// One fresh endpoint per intent. All its traffic belongs to the turn, even across
// reconnects, new model names and transport changes. Never record headers or prompts.
type stopEvent struct {
	Turn                string
	Parent              int
	At                  time.Time
	ID                  int
	Kind, Detail, Model string
}

func newStopTrace() *stopTrace { return &stopTrace{turn: rand.Text()} }

type stopTrace struct {
	turn   string
	mu     sync.Mutex
	events []stopEvent
}

func (tr *stopTrace) add(kind, detail, model string) int {
	return tr.record(0, kind, detail, model)
}
func (tr *stopTrace) record(parent int, kind, detail, model string) int {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	id := len(tr.events) + 1
	tr.events = append(tr.events, stopEvent{tr.turn, parent, time.Now(), id, kind, detail, model})
	return id
}
func (tr *stopTrace) counts() map[string]int {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	n := map[string]int{}
	for _, e := range tr.events {
		n[e.Kind]++
	}
	return n
}
func (tr *stopTrace) traffic() map[string]int {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	result := map[string]int{}
	for _, e := range tr.events {
		if e.Kind == "attempt" {
			result[e.Detail]++
		}
	}
	return result
}

func (tr *stopTrace) frame(path string, body []byte) {
	kind := "submit"
	switch {
	case path == "/fixture/title":
		kind = "title"
	case strings.HasSuffix(path, "count_tokens"):
		kind = "token-count"
	case strings.HasSuffix(path, "compact"):
		kind = "compact"
	case path == "ws" && gjson.GetBytes(body, "generate").Raw == "false":
		kind = "prewarm"
	case path == "ws" && gjson.GetBytes(body, "type").Str != "response.create":
		kind = "unknown"
	case path != "ws" && path != "/v1/messages" && path != "/v1/responses":
		kind = "unknown"
	}
	tr.add(kind, path, gjson.GetBytes(body, "model").Str)
}

func (h *stopHost) listen(t *testing.T) string {
	gin.SetMode(gin.TestMode)
	backend := gin.New()
	backend.GET("/v1/responses", h.responses.ResponsesWebsocket)
	ws := httptest.NewServer(backend)
	t.Cleanup(ws.Close)
	api := gin.New()
	api.Use(func(c *gin.Context) {
		c.Next()
		kind := "http"
		if strings.HasPrefix(c.Writer.Header().Get("Content-Type"), "text/event-stream") {
			kind = "sse"
		}
		h.trace.add(kind, fmt.Sprint(c.Writer.Status()), "")
	})
	api.POST("/v1/messages", h.messages.ClaudeMessages)
	api.POST("/v1/responses", h.responses.Responses)
	api.POST("/v1/responses/compact", h.responses.Compact)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if websocket.IsWebSocketUpgrade(r) {
			h.trace.add("upgrade", r.URL.Path, "")
			if h.which == "fallback" {
				http.Error(w, "use HTTP", 426)
				return
			}
			h.socket(w, r, "ws"+strings.TrimPrefix(ws.URL, "http")+"/v1/responses")
			return
		}
		b, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
		if err != nil || len(b) == 8<<20 {
			h.trace.add("unknown", "read", "")
			http.Error(w, "read", 400)
			return
		}
		if enc := r.Header.Get("Content-Encoding"); enc != "" {
			h.trace.add("encoded", enc, "")
		}
		h.trace.frame(r.URL.Path, b)
		r.Body = io.NopCloser(bytes.NewReader(b))
		api.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

// Observe application messages before the SDK can consume prewarm or reject
// duplicates. Pump both directions so an outstanding create cannot hide a second.
func (h *stopHost) socket(w http.ResponseWriter, r *http.Request, url string) {
	up := websocket.Upgrader{EnableCompression: true}
	client, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer client.Close()
	client.SetReadLimit(8 << 20)
	if h.which == "disconnect" || h.which == "event" {
		_, b, err := client.ReadMessage()
		if err == nil {
			h.trace.frame("ws", b)
			if h.which == "event" {
				_ = client.WriteMessage(websocket.TextMessage, []byte(`{"type":"error","status":503,"error":{"type":"server_error","code":"server_error","message":"retry fixture"}}`))
			}
		}
		return
	}
	host, _, err := (&websocket.Dialer{HandshakeTimeout: 3 * time.Second}).Dial(url, socketHeaders(r))
	if err != nil {
		h.trace.add("unknown", "host socket", "")
		return
	}
	defer host.Close()
	go func() {
		defer client.Close()
		for {
			typ, b, err := host.ReadMessage()
			if err != nil {
				return
			}
			h.trace.add("event", gjson.GetBytes(b, "type").Str, "")
			if client.WriteMessage(typ, b) != nil {
				return
			}
		}
	}()
	for {
		typ, b, err := client.ReadMessage()
		if err != nil {
			return
		}
		h.trace.frame("ws", b)
		if host.WriteMessage(typ, b) != nil {
			return
		}
	}
}
func socketHeaders(r *http.Request) http.Header {
	out := r.Header.Clone()
	for k := range out {
		if k == "Connection" || k == "Upgrade" || strings.HasPrefix(k, "Sec-Websocket-") {
			delete(out, k)
		}
	}
	return out
}

func runStopClient(t *testing.T, dir, which string) {
	switch which {
	case "all", "alone", "ready", "intercept", "pick", "503", "keepalive", "event", "disconnect", "fallback", "replay":
	default:
		t.Fatal("unknown stop fixture")
	}
	h := newStopHost(t, which, 3)
	url := h.listen(t)
	if err := os.WriteFile(filepath.Join(dir, "url"), []byte(url), 0600); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(15 * time.Minute); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(dir, "stop")); err == nil {
			h.trace.mu.Lock()
			defer h.trace.mu.Unlock()
			b, err := json.MarshalIndent(h.trace.events, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "trace.json"), b, 0600); err != nil {
				t.Fatal(err)
			}
			return
		}
	}
	t.Fatal("unobserved client termination")
}

// cleanWindow checks only the observed turn. It cannot establish eligibility,
// runtime provenance, guard coverage or that all retry deadlines are known.
// clock is the fixture wall clock at intent. The SDK response is never a visible event.
func (tr *stopTrace) cleanWindow(deadline, expiry, clock, now time.Time) bool {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if len(tr.events) == 0 || tr.events[0].Kind != "intent" || deadline.IsZero() || !now.After(deadline) || !now.After(expiry) {
		return false
	}
	start := tr.events[0].At
	if now.Sub(start) < 180*time.Second {
		return false
	}
	expected := stopReason
	if !expiry.IsZero() {
		delay := expiry.Sub(start)
		if delay <= 0 {
			return false
		}
		expected = fmt.Sprintf("Quota Pilot 所有 Claude 帳號都暫停。%s 再試，約 %.0f 分鐘後。", clock.Add(delay).Format("15:04"), delay.Minutes())
	}
	submitted, visible, terminal := false, false, false
	for _, e := range tr.events[1:] {
		if e.At.After(now) || e.Turn != tr.turn {
			return false
		}
		switch e.Kind {
		case "submit":
			if submitted || e.Model == "" {
				return false
			}
			submitted = true
		case "visible":
			if !submitted || terminal || e.Detail != expected || e.At.Sub(start) > 2*time.Second {
				return false
			}
			visible = true
		case "terminal":
			if !visible || terminal || e.Detail != "error" {
				return false
			}
			terminal = true
		case "intercept", "pick", "upgrade", "event", "prewarm", "http", "sse":
			// Local observation only. Every outbound operation is counted separately.
		default:
			return false
		}
	}
	return terminal
}

func TestStopForcedKeepAlive(t *testing.T) {
	h := newStopHost(t, "keepalive", 3)
	url := h.listen(t)
	req := fmt.Sprintf(`{"model":%q,"max_tokens":16,"stream":true,"messages":[{"role":"user","content":"fixture"}]}`, contractModel)
	resp, err := http.Post(url+"/v1/messages", "application/json", strings.NewReader(req))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(b), ": keep-alive") || !strings.Contains(string(b), "event: error") || h.trace.counts()["sse"] != 1 {
		t.Fatalf("status %d %s, trace %v", resp.StatusCode, b, h.trace.counts())
	}
}

func TestStopDuplicateDuringTitle(t *testing.T) {
	h := newStopHost(t, "intercept", 0)
	// Hold the first answer until both messages have arrived. The SDK can
	// close the connection immediately after the first 400.
	release := make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	entered := make(chan struct{}, 1)
	answer := h.hooks.before
	h.hooks.before = func(req pluginapi.RequestInterceptRequest) pluginapi.RequestInterceptResponse {
		if req.Model == contractCodexModel {
			select {
			case entered <- struct{}{}:
			default:
			}
			<-release
		}
		return answer(req)
	}
	url := h.listen(t)
	conn, _, err := (&websocket.Dialer{EnableCompression: true}).Dial("ws"+strings.TrimPrefix(url, "http")+"/v1/responses", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	create := []byte(fmt.Sprintf(`{"type":"response.create","model":%q,"input":[{"role":"user","content":"fixture"}]}`, contractCodexModel))
	for i := range 2 {
		if err := conn.WriteMessage(websocket.TextMessage, create); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			// Side traffic between two creates must not start another logical turn.
			select {
			case <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("create did not reach interceptor")
			}
			resp, err := http.Post(url+"/fixture/title", "application/json", strings.NewReader("{}"))
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
		}
	}
	for end := time.Now().Add(2 * time.Second); h.trace.counts()["submit"] < 2 && time.Now().Before(end); {
		time.Sleep(time.Millisecond)
	}
	close(release)
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	for _, compressed := range []bool{true, false} {
		var b bytes.Buffer
		if compressed {
			z := gzip.NewWriter(&b)
			z.Write(create)
			z.Close()
		} else {
			b.Write(create)
		}
		req, _ := http.NewRequest(http.MethodPost, url+"/v1/responses", &b)
		if compressed {
			req.Header.Set("Content-Encoding", "gzip")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	got := h.trace.counts()
	if got["submit"] != 4 || got["encoded"] != 1 || got["title"] != 1 || got["attempt"] != 0 {
		t.Fatal(got)
	}
}

// Cancellation and a client watchdog can both leave a quiet connection.
// Neither is a rendered stop. A watchdog retry is another submission.
func TestStopCancellationAndWatchdog(t *testing.T) {
	for _, watchdog := range []bool{false, true} {
		h := newStopHost(t, "intercept", 0)
		entered, release := make(chan struct{}), make(chan struct{})
		answer := h.hooks.before
		var first sync.Once
		h.hooks.before = func(req pluginapi.RequestInterceptRequest) pluginapi.RequestInterceptResponse {
			first.Do(func() { close(entered); <-release })
			return answer(req)
		}
		url := h.listen(t) + "/v1/messages"
		body := fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"fixture"}]}`, contractModel)
		ctx, cancel := context.WithCancel(context.Background())
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(body))
		done := make(chan error, 1)
		go func() {
			resp, err := http.DefaultClient.Do(req)
			if resp != nil {
				resp.Body.Close()
			}
			done <- err
		}()
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			cancel()
			close(release)
			t.Fatal("intercept timeout")
		}
		cancel()
		err := <-done
		close(release)
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		want := 1
		if watchdog {
			want++
			resp, err := http.Post(url, "application/json", strings.NewReader(strings.Replace(body, contractModel, contractOtherModel, 1)))
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
		}
		if c := h.trace.counts(); c["submit"] != want || c["attempt"] != 0 || c["terminal"] != 0 {
			t.Fatal(c)
		}
	}
}
