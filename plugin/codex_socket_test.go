package main

// The captured Codex requests through the whole proxy: the host authenticates the caller and runs
// its own handlers, HTTP and WebSocket, and hands every step to the plugin through its ABI. Only
// the upstream is a stand-in.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	"github.com/tidwall/gjson"
)

// codexSocket is one Codex WebSocket connection to the proxy.
type codexSocket struct {
	conn *websocket.Conn
	last string // the id of the last response, which the next frame continues
}

func dialCodex(t *testing.T, s *contractService, h http.Header, key string) *codexSocket {
	t.Helper()
	h = h.Clone()
	h.Del("Upgrade") // the dialer writes it
	h.Set("Authorization", "Bearer "+key)
	conn, _, err := websocket.DefaultDialer.DialContext(t.Context(), "ws"+strings.TrimPrefix(s.url, "http")+responses, h)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return &codexSocket{conn: conn}
}

// try writes one frame, continuing the last response where the frame continues one, and returns the
// event that ends its turn, or why the socket ended first.
func (c *codexSocket) try(frame []byte) (gjson.Result, error) {
	if prev := gjson.GetBytes(frame, "previous_response_id").Str; prev != "" {
		frame = []byte(strings.Replace(string(frame), `"previous_response_id":"`+prev+`"`, `"previous_response_id":"`+c.last+`"`, 1))
	}
	_ = c.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	if err := c.conn.WriteMessage(websocket.TextMessage, frame); err != nil {
		return gjson.Result{}, err
	}
	for {
		_, msg, err := c.conn.ReadMessage()
		if err != nil {
			return gjson.Result{}, err
		}
		switch event := gjson.ParseBytes(msg); event.Get("type").Str {
		case "response.completed":
			c.last = event.Get("response.id").Str
			return event, nil
		case "error", "response.failed":
			return event, nil
		}
	}
}

func (c *codexSocket) send(t *testing.T, frame []byte) gjson.Result {
	t.Helper()
	end, err := c.try(frame)
	if err != nil {
		t.Fatal(err)
	}
	return end
}

// prewarmOf is the frame Codex opens a socket with before the request r: the same, with nothing to
// answer.
func prewarmOf(t *testing.T, r codexRequest) []byte {
	t.Helper()
	_, body := r.saying(t, map[string]string{}, map[string]string{"request_kind": "prewarm"})
	var b map[string]any
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	delete(b, "previous_response_id")
	b["generate"], b["input"] = false, []any{}
	out, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// serveCodexModels registers what a Codex account serves.
func serveCodexModels(s *contractService, account string, models ...string) {
	var infos []*cliproxy.ModelInfo
	for _, model := range models {
		infos = append(infos, &cliproxy.ModelInfo{ID: model})
	}
	cliproxy.GlobalModelRegistry().RegisterClient(s.id(account), "codex", infos)
	s.manager.RefreshSchedulerEntry(s.id(account))
}

// Every captured request, over its own transport and answered: the plugin reads through the host
// what Codex said, and the thread it names has an owner after a main turn and after nothing else.
func TestOnlyAMainTurnGivesACodexThreadItsOwner(t *testing.T) {
	for _, r := range capturedRequests(t) {
		t.Run(r.title(), func(t *testing.T) {
			s, hooks := pluginServiceHooks(t, 0, nil)
			serveCodexModels(s, "X", "gpt-6-astra", "gpt-6.1-sol", "gpt-5.5", "gpt-6.3-astra")
			acceptKey(contractKey)
			purpose, reason := r.purposeOf(t)
			if r.Transport == "http" {
				h := r.header()
				h.Set("Authorization", "Bearer "+contractKey)
				sendIdentity(t, s, responses, string(r.Body), h, false)
			} else {
				c := dialCodex(t, s, r.header(), contractKey)
				if gjson.GetBytes(r.Body, "previous_response_id").Exists() {
					c.send(t, prewarmOf(t, r))
				}
				if end := c.send(t, r.Body); end.Get("type").Str != "response.completed" {
					t.Fatalf("not answered: %s", end.Raw)
				}
			}
			if strings.HasPrefix(r.Name, "prewarm") {
				if len(hooks.executions) != 0 {
					t.Fatal("the host sent a prewarm upstream over HTTP")
				}
			} else {
				s.servedBy(t, 1)
				if n := len(hooks.executions); n != 1 || hooks.executions[0].identity.Purpose != purpose || hooks.executions[0].identity.Reason != reason {
					t.Fatalf("read through the host as %+v, want %q %q", hooks.executions, purpose, reason)
				}
			}
			thread := r.header().Get("Thread-Id")
			_, doc := ownedGet(t, s, contractKey, "codex:"+thread, nil)
			if owned := doc.Get("session.id").Str == "codex:"+thread; owned != (purpose == core.PurposeMain) {
				t.Errorf("owner after the reply = %t: %s", owned, doc.Get("reason").Str)
			}
		})
	}
}

// codexUpstream answers Codex accounts over HTTP and WebSocket, each account under its own path,
// and keeps which account was asked for which model.
type codexUpstream struct {
	*httptest.Server
	mu   sync.Mutex
	seen []string
	size int // the tokens of the conversation each answer reports, its own 5 included
}

// reports has every later answer report a conversation of size tokens.
func (u *codexUpstream) reports(size int) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.size = size
}

func (u *codexUpstream) usage() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return fmt.Sprintf(`{"input_tokens":%d,"output_tokens":5,"total_tokens":%d}`, u.size-5, u.size)
}

func newCodexUpstream(t *testing.T) *codexUpstream {
	u := &codexUpstream{size: 15}
	u.Server = httptest.NewServer(u)
	t.Cleanup(u.Close)
	return u
}

func (u *codexUpstream) asked() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return strings.Join(u.seen, ", ")
}

func (u *codexUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	account := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")[0]
	note := func(body []byte) {
		u.mu.Lock()
		defer u.mu.Unlock()
		u.seen = append(u.seen, account+" "+gjson.GetBytes(body, "model").Str)
	}
	if !websocket.IsWebSocketUpgrade(r) {
		body, _ := io.ReadAll(r.Body)
		note(body)
		if strings.HasSuffix(r.URL.Path, "/responses/compact") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"resp_1","object":"response.compaction","output":[],"usage":`+u.usage()+`}`)
			return
		}
		streamHeaders(w)
		sse(w, codexText, `event: response.completed
data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[],"usage":`+u.usage()+"}}\n\n")
		return
	}
	conn, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	for n := 1; ; n++ {
		_, body, err := conn.ReadMessage()
		if err != nil {
			return
		}
		id, usage := fmt.Sprintf("resp_%s_%d", account, n), u.usage()
		if gen := gjson.GetBytes(body, "generate"); gen.Exists() && !gen.Bool() {
			usage = `{"input_tokens":0,"output_tokens":0,"total_tokens":0}` // a prewarm
		} else {
			note(body)
		}
		for _, event := range []string{
			`{"type":"response.created","response":{"id":"` + id + `","status":"in_progress"}}`,
			`{"type":"response.completed","response":{"id":"` + id + `","status":"completed","output":[],"usage":` + usage + `}}`,
		} {
			if conn.WriteMessage(websocket.TextMessage, []byte(event)) != nil {
				return
			}
		}
	}
}

// codexAccounts signs in Codex accounts at upstream, in place of X, each serving its models, and
// has the plugin choose among them. sockets has the proxy reach them over WebSocket.
func codexAccounts(t *testing.T, s *contractService, upstream *codexUpstream, sockets bool, models map[string][]string) {
	t.Helper()
	cliproxy.GlobalModelRegistry().UnregisterClient(s.id("X"))
	var infos []core.CredInfo
	var registered []core.Registered
	for name, serves := range models {
		auth := &coreauth.Auth{ID: strings.Replace(s.id("X"), "-X", "-"+name, 1), Provider: "codex", Label: "codex-apikey", Status: coreauth.StatusActive,
			Attributes: map[string]string{"api_key": "sk-" + name, "auth_kind": "apikey", "base_url": upstream.URL + "/" + name, "websockets": fmt.Sprint(sockets)}}
		if _, err := s.manager.Register(t.Context(), auth); err != nil {
			t.Fatal(err)
		}
		s.names[auth.ID] = name
		serveCodexModels(s, name, serves...)
		t.Cleanup(func() {
			cliproxy.GlobalModelRegistry().UnregisterClient(auth.ID)
			s.manager.Remove(context.Background(), auth.ID)
		})
		infos = append(infos, core.CredInfo{ID: auth.ID, Provider: "codex"})
		registered = append(registered, core.Registered{ID: auth.ID, Provider: "codex", Models: serves})
	}
	state.UpdateInventory(infos)
	state.UpdateRegistry(registered)
	s.scheduler.answer = pluginPick
}

// codexWeek reads a Codex account's weekly use.
func codexWeek(s *contractService, name string, used int) {
	state.ReadUsage(s.id(name), "codex", []byte(fmt.Sprintf(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":%d,"reset_after_seconds":86400},"secondary_window":null}}`, used)), time.Now())
}

// codexThread sends one captured thread's turns as Codex does: every turn continues the last on the
// open socket, and one whose socket the proxy closes first is sent whole on a new one.
type codexThread struct {
	s           *contractService
	first, next codexRequest
	socket      *codexSocket
	turns       int
	reopened    int
}

func openCodexThread(t *testing.T, s *contractService, model string) *codexThread {
	t.Helper()
	c := &codexThread{s: s, first: capturedRequest(t, "0.179.0", "ws", model, "first turn"), next: capturedRequest(t, "0.179.0", "ws", model, "second turn")}
	c.socket = dialCodex(t, s, c.first.header(), contractKey)
	c.socket.send(t, prewarmOf(t, c.first))
	return c
}

func (c *codexThread) id() string { return "codex:" + c.first.header().Get("Thread-Id") }

// turn has one more main turn of the thread answered, and returns the account that answered it once
// the plugin has the reply's usage.
func (c *codexThread) turn(t *testing.T) string {
	t.Helper()
	frame := c.next.Body
	if c.turns++; c.turns == 1 {
		frame = c.first.Body
	}
	end, err := c.socket.try(frame)
	if websocket.IsCloseError(err, websocket.CloseServiceRestart) {
		c.reopened++
		c.socket = dialCodex(t, c.s, c.first.header(), contractKey)
		end, err = c.socket.try(c.first.Body)
	}
	if err != nil || end.Get("type").Str != "response.completed" {
		t.Fatalf("turn %d: %v %s", c.turns, err, end.Raw)
	}
	return c.s.answeredBy(t, c.turns)
}

// answeredBy is the account that answered the n-th request with something to answer, once the plugin
// has its usage.
func (s *contractService) answeredBy(t *testing.T, n int) string {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		var by []string
		sharedProxy.usage.mu.Lock()
		for _, r := range sharedProxy.usage.records {
			if name := s.names[r.AuthID]; name != "" && r.Detail.InputTokens > 0 {
				by = append(by, name)
			}
		}
		sharedProxy.usage.mu.Unlock()
		if len(by) == n {
			return by[n-1]
		}
	}
	t.Fatalf("no usage of request %d", n)
	return ""
}

// session is the thread as its owner reads it.
func (c *codexThread) session(t *testing.T) gjson.Result {
	t.Helper()
	_, doc := ownedGet(t, c.s, contractKey, c.id(), nil)
	if doc.Get("session.id").Str != c.id() {
		t.Fatalf("the thread has no owner: %s", doc.Raw)
	}
	return doc.Get("session")
}

// An owned thread stays on its account turn after turn on one socket, and its owner's switch takes
// the next turn. Where the proxy reaches the account over WebSocket too, it holds a socket to the
// account of its last reply: the switch has it close the socket once, and Codex sends the turn
// again on a new one.
func TestASwitchTakesTheNextTurnOfAnOpenSocket(t *testing.T) {
	for _, sockets := range []bool{false, true} {
		t.Run(fmt.Sprintf("upstream sockets %t", sockets), func(t *testing.T) {
			s := pluginService(t, 0, nil)
			codexAccounts(t, s, newCodexUpstream(t), sockets, map[string][]string{"Y": {"gpt-6-astra"}, "Z": {"gpt-6-astra"}})
			acceptKey(contractKey)
			c := openCodexThread(t, s, "gpt-6-astra")
			on := c.turn(t)
			to := map[string]string{"Y": "Z", "Z": "Y"}[on]
			if got := c.turn(t); got != on || c.reopened != 0 {
				t.Fatalf("the second turn went to %s after %s, on %d new sockets", got, on, c.reopened)
			}
			_, doc := ownedGet(t, s, contractKey, c.id(), switchTo(s, "move", to, c.session(t).Get("generation").Uint()))
			if got := doc.Get("ack.status").Str; got != "applied" {
				t.Fatalf("switch: %s", doc.Raw)
			}
			for range 2 {
				if got := c.turn(t); got != to {
					t.Fatalf("a turn after the switch to %s went to %s: %s", to, got, c.session(t))
				}
			}
			if want := map[bool]int{true: 1}[sockets]; c.reopened != want {
				t.Errorf("the switch took %d new sockets, want %d", c.reopened, want)
			}
			if got := c.session(t); got.Get("auth_id").Str != opaqueOf(s.id(to)) || !got.Get("switched").Bool() {
				t.Errorf("the thread after the switch: %s", got)
			}
		})
	}
}

// A compact sent first after the owner's switch goes to the new account too, by hand or by itself, and
// the turn after it stays there: the switch is not undone by the socket the proxy holds to the old one.
func TestASwitchTakesACompactOfAnOpenSocket(t *testing.T) {
	const model = "gpt-6.1-sol"
	for _, sockets := range []bool{false, true} {
		t.Run(fmt.Sprintf("upstream sockets %t", sockets), func(t *testing.T) {
			s := pluginService(t, 0, nil)
			codexAccounts(t, s, newCodexUpstream(t), sockets, map[string][]string{"Y": {model}, "Z": {model}})
			acceptKey(contractKey)
			codex := &codexSender{s: s, key: contractKey}
			turn, compact := capturedRequest(t, "0.179.0", "ws", model, "turn after a model change"), capturedRequest(t, "0.179.0", "ws", model, "compact")
			thread := "codex:" + turn.header().Get("Thread-Id")
			codex.send(t, turn)
			on := s.answeredBy(t, 1)
			to := map[string]string{"Y": "Z", "Z": "Y"}[on]
			_, doc := ownedGet(t, s, contractKey, thread, nil)
			_, doc = ownedGet(t, s, contractKey, thread, switchTo(s, "move", to, doc.Get("session.generation").Uint()))
			if got := doc.Get("ack.status").Str; got != "applied" {
				t.Fatalf("switch: %s", doc.Raw)
			}
			for n, r := range []codexRequest{compact, turn} {
				codex.send(t, r)
				if got := s.answeredBy(t, n+2); got != to {
					t.Errorf("%s after the switch to %s went to %s", r.Name, to, got)
				}
			}
			if _, doc := ownedGet(t, s, contractKey, thread, nil); doc.Get("session.auth_id").Str != opaqueOf(s.id(to)) || !doc.Get("session.switched").Bool() {
				t.Errorf("the thread after the switch: %s", doc.Get("session").Raw)
			}
		})
	}
}

// The owner's replacement takes the next turn of an open socket once the requested model is used
// up, and the turns after it, and the thread's owner reads it as running there.
func TestAReplacementTakesOverOnAnOpenSocket(t *testing.T) {
	for _, sockets := range []bool{false, true} {
		t.Run(fmt.Sprintf("upstream sockets %t", sockets), func(t *testing.T) {
			s := pluginService(t, 0, nil)
			upstream := newCodexUpstream(t)
			codexAccounts(t, s, upstream, sockets, map[string][]string{"Y": {"gpt-6-astra"}, "Z": {contractCodexModel}})
			codexWeek(s, "Y", 20)
			codexWeek(s, "Z", 30)
			load(t, strings.Replace(policyYAML, "gpt-6.3-astra", "gpt-6-astra", 1))
			acceptKey(contractKey)
			c := openCodexThread(t, s, "gpt-6-astra")
			c.turn(t)
			codexWeek(s, "Y", 100)
			c.turn(t)
			c.turn(t)
			if got, want := upstream.asked(), "Y gpt-6-astra, Z "+contractCodexModel+", Z "+contractCodexModel; got != want {
				t.Fatalf("upstream saw %q, want %q", got, want)
			}
			if got := c.session(t); got.Get("route.model").Str != contractCodexModel || got.Get("requested_model").Str != "gpt-6-astra" || got.Get("auth_id").Str != opaqueOf(s.id("Z")) {
				t.Errorf("the thread on its replacement: %s", got)
			}
		})
	}
}

// A main turn its replacement cannot run is stopped, never served by the model it left. Over HTTP
// Codex reads why; over a WebSocket the proxy passes on the status alone, so the thread's owner reads
// the pause in the footer and in quota-session.
func TestAStoppedCodexTurnSaysWhyOverHTTPAlone(t *testing.T) {
	const why = "conversation too long for " + contractCodexModel
	for _, transport := range []string{"http", "ws"} {
		t.Run(transport, func(t *testing.T) {
			s := pluginService(t, 0, nil)
			upstream := newCodexUpstream(t)
			codexAccounts(t, s, upstream, false, map[string][]string{"Y": {"gpt-6-astra"}, "Z": {contractCodexModel}})
			codexWeek(s, "Y", 100)
			codexWeek(s, "Z", 30)
			settings := strings.Replace(policyYAML, "gpt-6.3-astra", "gpt-6-astra", 1)
			load(t, settings)
			acceptKey(contractKey)
			c := openCodexThread(t, s, "gpt-6-astra")
			c.turn(t)
			load(t, settings+"  context_lengths: {"+contractCodexModel+": 1000}\n")
			r := capturedRequest(t, "0.179.0", transport, "gpt-6-astra", "second turn")
			said := ""
			if transport == "ws" {
				end := c.socket.send(t, r.Body)
				if end.Get("type").Str != "error" || end.Get("status").Int() != http.StatusBadRequest {
					t.Fatalf("the turn was not stopped: %s", end.Raw)
				}
				said = end.Get("error.message").Str
			} else {
				req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, s.url+responses, bytes.NewReader(r.Body))
				req.Header = r.header()
				req.Header.Set("Authorization", "Bearer "+contractKey)
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				body, _ := io.ReadAll(resp.Body)
				if resp.StatusCode != http.StatusBadRequest {
					t.Fatalf("the turn was not stopped: %d %s", resp.StatusCode, body)
				}
				said = gjson.GetBytes(body, "error.message").Str
			}
			// Neither the band's handoff nor a compact, too long for 1000 tokens as well, is a way out here.
			if told := strings.HasSuffix(said, "but "+why+". Start a new session to leave the route."); told != (transport == "http") {
				t.Errorf("Codex reads %q", said)
			}
			if got := upstream.asked(); got != "Z "+contractCodexModel {
				t.Errorf("upstream saw %q: the stopped turn went on", got)
			}
			if got := c.session(t).Get("route_note").Str; got != why {
				t.Errorf("the owner reads %q, want %q", got, why)
			}
		})
	}
}

// codexSender sends captured requests of one thread as Codex does over their transport: over HTTP
// each by itself, over WebSocket on one socket, and whole on a new one when the proxy closes it.
type codexSender struct {
	s      *contractService
	key    string
	path   string // where a compact goes over HTTP
	socket *codexSocket
}

func (c *codexSender) send(t *testing.T, r codexRequest) {
	t.Helper()
	h, body := r.header(), r.Body
	if r.Transport == "http" {
		path := responses
		if r.Name == "compact" && c.path != responses {
			// A request to the compact path says by it alone what it is.
			path = c.path
			h.Del(codexMetadata)
			body = without(t, body, "stream", "client_metadata", "prompt_cache_key")
		}
		h.Set("Authorization", "Bearer "+c.key)
		sendIdentity(t, c.s, path, string(body), h, false)
		return
	}
	if c.socket == nil {
		c.socket = dialCodex(t, c.s, h, c.key)
		c.socket.send(t, prewarmOf(t, r))
	}
	end, err := c.socket.try(body)
	if websocket.IsCloseError(err, websocket.CloseServiceRestart) {
		c.socket = dialCodex(t, c.s, h, c.key)
		end, err = c.socket.try(without(t, body, "previous_response_id"))
	}
	if err != nil || end.Get("type").Str != "response.completed" {
		t.Fatalf("%s: %v %s", r.title(), err, end.Raw)
	}
}

func without(t *testing.T, body []byte, keys ...string) []byte {
	t.Helper()
	var b map[string]any
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatal(err)
	}
	for _, key := range keys {
		delete(b, key)
	}
	out, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// A compact goes where its thread's turns go: to the replacement the thread runs on, and to its own
// model and account while it runs on none. It leaves the route and the session as they were. One that
// does not fit the replacement, one from another caller and one of a thread nobody is known to own go
// to the model they ask for, and none of them is stopped or gives a thread its owner.
func TestACompactFollowsTheRouteItsThreadHas(t *testing.T) {
	const target = "gpt-6-astra"
	for _, c := range []struct {
		name, transport, model, turn, path string
		sockets                            bool
	}{
		{"HTTP", "http", "gpt-6.1-sol", "turn after a model change", responses, false},
		{"HTTP, a model with tools", "http", "gpt-5.5", "first turn", responses, false},
		{"HTTP, the compact path", "http", "gpt-6.1-sol", "turn after a model change", responses + "/compact", false},
		{"WebSocket", "ws", "gpt-6.1-sol", "turn after a model change", "", false},
		{"WebSocket on both sides", "ws", "gpt-6.1-sol", "turn after a model change", "", true},
	} {
		turn, compact := capturedRequest(t, "0.179.0", c.transport, c.model, c.turn), capturedRequest(t, "0.179.0", c.transport, c.model, "compact")
		thread := "codex:" + turn.header().Get("Thread-Id")
		settings := "policy:\n  fallback_map:\n    'codex:" + c.model + "': [{provider: codex, model: " + target + ", mode: auto}]\n"
		setup := func(t *testing.T, used int) (*contractService, *codexUpstream, *codexSender) {
			s := pluginService(t, 0, nil)
			upstream := newCodexUpstream(t)
			codexAccounts(t, s, upstream, c.sockets, map[string][]string{"Y": {c.model}, "Z": {target}})
			codexWeek(s, "Y", used)
			codexWeek(s, "Z", 30)
			load(t, settings)
			acceptKey(contractKey)
			return s, upstream, &codexSender{s: s, key: contractKey, path: c.path}
		}
		held := func(t *testing.T, s *contractService) string {
			_, doc := ownedGet(t, s, contractKey, thread, nil)
			if doc.Get("session.id").Str != thread {
				t.Fatalf("the thread has no owner: %s", doc.Raw)
			}
			return doc.Get("session.{generation,requested_model,route,route_note}").Raw
		}
		asked, routed := "Y "+c.model, "Z "+target

		t.Run(c.name+", on a replacement", func(t *testing.T) {
			s, upstream, codex := setup(t, 100)
			codex.send(t, turn)
			s.answeredBy(t, 1)
			before := held(t, s)
			if gjson.Get(before, "route.model").Str != target {
				t.Fatalf("the thread took no replacement: %s", before)
			}
			codex.send(t, compact)
			s.answeredBy(t, 2)
			if got, want := upstream.asked(), routed+", "+routed; got != want {
				t.Fatalf("upstream saw %q, want %q", got, want)
			}
			if after := held(t, s); after != before {
				t.Errorf("the compact changed the thread from %s to %s", before, after)
			}
			load(t, settings+"  context_lengths: {"+target+": 1000}\n")
			codex.send(t, compact)
			s.answeredBy(t, 3)
			// It ran on another account, which moves the thread's account and leaves its route.
			if after := held(t, s); gjson.Get(after, "route").Raw != gjson.Get(before, "route").Raw || gjson.Get(after, "route_note").Exists() {
				t.Errorf("a compact too long for the replacement changed the route from %s to %s", before, after)
			}
			load(t, settings)
			(&codexSender{s: s, key: secondContractKey, path: c.path}).send(t, compact)
			s.answeredBy(t, 4)
			if got, want := upstream.asked(), strings.Join([]string{routed, routed, asked, asked}, ", "); got != want {
				t.Errorf("upstream saw %q, want %q", got, want)
			}
		})
		t.Run(c.name+", on its own model", func(t *testing.T) {
			s, upstream, codex := setup(t, 20)
			codex.send(t, turn)
			s.answeredBy(t, 1)
			before := held(t, s)
			codex.send(t, compact)
			s.answeredBy(t, 2)
			if got, want := upstream.asked(), asked+", "+asked; got != want {
				t.Fatalf("upstream saw %q, want %q", got, want)
			}
			if after := held(t, s); after != before {
				t.Errorf("the compact changed the thread from %s to %s", before, after)
			}
		})
		t.Run(c.name+", of an unknown thread", func(t *testing.T) {
			s, upstream, codex := setup(t, 100)
			codex.send(t, compact)
			s.answeredBy(t, 1)
			if got := upstream.asked(); got != asked {
				t.Fatalf("upstream saw %q, want %q", got, asked)
			}
			if _, doc := ownedGet(t, s, contractKey, thread, nil); doc.Get("session").Type != gjson.Null || doc.Get("reason").Str != core.OwnedUnverified {
				t.Errorf("a compact alone gave the thread an owner: %s", doc.Raw)
			}
		})
	}
}

// With the built-in window of 272,000 tokens a thread on its replacement compacts there at 244,800,
// where Codex compacts by itself, although a turn of that length is stopped and told to compact. One
// longer than Codex fills of that window goes to the model it asks for, and the stopped turn is not
// told to compact. Either way the next turn is measured anew and runs on the replacement.
func TestALongThreadCompactsOnItsReplacementAndGoesOn(t *testing.T) {
	const asked, target = "gpt-6.1-sol", "gpt-6-astra"
	for _, c := range []struct {
		name, transport, path string
		sockets               bool
	}{
		{"HTTP", "http", responses, false},
		{"HTTP, the compact path", "http", responses + "/compact", false},
		{"WebSocket", "ws", "", false},
		{"WebSocket on both sides", "ws", "", true},
	} {
		for _, long := range []struct {
			size              int
			compactOn, advice string
		}{
			{244800, "Z " + target, "; compact first"},
			{258401, "Y " + asked, ""},
		} {
			t.Run(fmt.Sprintf("%s, %d tokens", c.name, long.size), func(t *testing.T) {
				s := pluginService(t, 0, nil)
				upstream := newCodexUpstream(t)
				codexAccounts(t, s, upstream, c.sockets, map[string][]string{"Y": {asked}, "Z": {target}})
				codexWeek(s, "Y", 100)
				codexWeek(s, "Z", 30)
				load(t, "policy:\n  fallback_map:\n    'codex:"+asked+"': [{provider: codex, model: "+target+", mode: auto}]\n")
				acceptKey(contractKey)
				codex := &codexSender{s: s, key: contractKey, path: c.path}
				turn := capturedRequest(t, "0.179.0", c.transport, asked, "turn after a model change")
				compact := capturedRequest(t, "0.179.0", c.transport, asked, "compact")
				if c.transport == "http" {
					// Its text alone, at three bytes a token, is over the window.
					compact.Body = []byte(strings.Replace(string(compact.Body), `"input":[`,
						`"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"`+strings.Repeat("long ", 200000)+`"}]},`, 1))
				}

				upstream.reports(long.size)
				codex.send(t, turn)
				s.answeredBy(t, 1)
				codex.stopped(t, turn)
				thread := "codex:" + turn.header().Get("Thread-Id")
				_, doc := ownedGet(t, s, contractKey, thread, nil)
				if got, want := doc.Get("session.route_note").Str, "conversation too long for "+target+long.advice; got != want {
					t.Errorf("the owner of the stopped thread reads %q, want %q", got, want)
				}
				codex.send(t, compact)
				s.answeredBy(t, 2)
				upstream.reports(3000)
				codex.send(t, turn)
				s.answeredBy(t, 3)
				if got, want := upstream.asked(), "Z "+target+", "+long.compactOn+", Z "+target; got != want {
					t.Fatalf("upstream saw %q, want %q", got, want)
				}
				if _, doc := ownedGet(t, s, contractKey, thread, nil); doc.Get("session.route.model").Str != target || doc.Get("session.route_note").Exists() {
					t.Errorf("the thread after its compact: %s", doc.Get("session").Raw)
				}
			})
		}
	}
}

// stopped sends a request that the plugin must refuse. The proxy closes a socket after a refusal, so
// the next request opens another.
func (c *codexSender) stopped(t *testing.T, r codexRequest) {
	t.Helper()
	if r.Transport == "ws" {
		if end := c.socket.send(t, r.Body); end.Get("type").Str != "error" || end.Get("status").Int() != http.StatusBadRequest {
			t.Fatalf("the turn was not stopped: %s", end.Raw)
		}
		c.socket = nil
		return
	}
	h := r.header()
	h.Set("Authorization", "Bearer "+c.key)
	if err := postIdentity(t.Context(), c.s.url+responses, string(r.Body), h); err == nil || !strings.HasPrefix(err.Error(), "HTTP 400") {
		t.Fatalf("the turn was not stopped: %v", err)
	}
}
