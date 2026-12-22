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
}

func newCodexUpstream(t *testing.T) *codexUpstream {
	u := &codexUpstream{}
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
		answer(w, r)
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
		id, usage := fmt.Sprintf("resp_%s_%d", account, n), `{"input_tokens":10,"output_tokens":5,"total_tokens":15}`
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
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		var by []string
		sharedProxy.usage.mu.Lock()
		for _, r := range sharedProxy.usage.records {
			if name := c.s.names[r.AuthID]; name != "" && r.Detail.InputTokens > 0 {
				by = append(by, name)
			}
		}
		sharedProxy.usage.mu.Unlock()
		if len(by) == c.turns {
			return by[c.turns-1]
		}
	}
	t.Fatalf("no usage of turn %d", c.turns)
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
			// Neither the band's handoff nor a compact, which runs on the model the person chose, is a way
			// out here.
			if told := strings.HasSuffix(said, "but "+why+". Start a new session to leave the route."); told != (transport == "http") {
				t.Errorf("Codex reads %q", said)
			}
			if got := upstream.asked(); got != "Z "+contractCodexModel {
				t.Errorf("upstream saw %q: the stopped turn went on", got)
			}
			if got := c.session(t); !strings.Contains(got.Get("route_note").Str, why) {
				t.Errorf("the owner does not read the pause: %s", got)
			}
		})
	}
}
