package main

// A real client on the choice of accounts (docs/stop-proof.md, "What the clients did with a choice of
// accounts"): the shared in-process proxy with the plugin's own handlers, three made-up accounts a, b
// and c of one provider, and a stand-in upstream. It notes every request that arrives, every
// submission the plugin sees, and which account each of them reaches.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// choiceCase is who is in use, and what is the matter with a.
type choiceCase struct {
	on   string // the accounts in use; "all" leaves nobody out
	when string // when_used_up
	a    string // "", used-up, signed-out, held
	move bool   // while a's first answer runs, a is switched off and b on
}

var choiceCases = map[string]choiceCase{
	"all":            {on: "all"},
	"a-alone":        {on: "a", when: "stop"},
	"a-and-b":        {on: "ab", when: "stop"},
	"none":           {on: "", when: "stop"},
	"used-up-stop":   {on: "a", when: "stop", a: "used-up"},
	"used-up-others": {on: "a", when: "others", a: "used-up"},
	"signed-out":     {on: "a", when: "stop", a: "signed-out"},
	"held":           {on: "a", when: "stop", a: "held"},
	"switched-off":   {on: "a", when: "stop", move: true},
}

// choiceHold is how long the proxy holds a back in the case "held".
const choiceHold = 12 * time.Second

// choiceTrace is what one run leaves in trace.json.
type choiceTrace struct {
	mu       sync.Mutex
	Arrived  []choiceEvent `json:"arrived"`  // each request at the proxy
	Asked    []choiceEvent `json:"asked"`    // each request on an account
	Seen     int           `json:"seen"`     // submissions at the plugin, those on an open socket too
	Stops    []string      `json:"stops"`    // what the plugin answered instead of sending one on
	Switched *time.Time    `json:"switched"` // when a was switched off
	Held     *time.Time    `json:"held"`     // until when the proxy holds a back
}

type choiceEvent struct {
	At      time.Time `json:"at"`
	Account string    `json:"account,omitempty"`
	Path    string    `json:"path"`
	Model   string    `json:"model,omitempty"`
	Kind    string    `json:"kind,omitempty"`
	Status  int       `json:"status,omitempty"`
}

func (c *choiceTrace) asked(account, path string, body []byte, kind string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.Asked = append(c.Asked, choiceEvent{At: time.Now(), Account: account, Path: path, Model: gjson.GetBytes(body, "model").Str, Kind: kind})
}

type choiceKey struct{}

// claudeMore is a second piece of text, after a's answer has gone on without a in use.
const claudeMore = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\" to the end\"}}\n\n"

// delegateWord in a message has the upstream answer with a sub-agent to start.
const delegateWord = "Synthetic delegate"

var claudeDelegates = "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"Agent\",\"input\":{}}}\n\n" +
	"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":" +
	strconv.Quote(`{"description":"Say hi","prompt":"Say hi","subagent_type":"general-purpose"}`) + "}}\n\n" +
	strings.Replace(claudeEnd, "end_turn", "tool_use", 1)

// codexMessage ends an answer with its text as the message the client shows.
func codexMessage(text string) string {
	item := `{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"` + text + `","annotations":[]}]}`
	return "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":" + item + "}\n\n" +
		"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"output\":[" + item + "],\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"total_tokens\":15}}}\n\n"
}

// claudeKind is what Claude Code asks for, as far as the upstream can tell.
func claudeKind(r *http.Request, body []byte) string {
	switch text := string(body); {
	case strings.HasSuffix(r.URL.Path, "/count_tokens"):
		return "token count"
	case r.Header.Get("X-Claude-Code-Agent-Id") != "":
		return "sub-agent"
	case strings.Contains(text, "a <summary> block"):
		return "compact"
	case strings.Contains(text, "naming a coding session"):
		return "title"
	}
	return "message"
}

// front notes each request on its way to the proxy. A stopped or refused one is noted with its status.
func (c *choiceTrace) front(t *testing.T, to string) string {
	target, err := url.Parse(to)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.FlushInterval = -1
	proxy.ModifyResponse = func(r *http.Response) error {
		c.mu.Lock()
		defer c.mu.Unlock()
		if i, ok := r.Request.Context().Value(choiceKey{}).(int); ok {
			c.Arrived[i].Status = r.StatusCode
		}
		return nil
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		event := choiceEvent{At: time.Now(), Path: r.URL.Path}
		if websocket.IsWebSocketUpgrade(r) {
			event.Kind = "socket"
		}
		c.mu.Lock()
		c.Arrived = append(c.Arrived, event)
		i := len(c.Arrived) - 1
		c.mu.Unlock()
		proxy.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), choiceKey{}, i)))
	}))
	t.Cleanup(server.Close)
	return server.URL
}

// runChoiceClient serves the case until the runner leaves a file named stop. A file named back makes a
// used-up account one that can serve again; back-done says it is.
func runChoiceClient(t *testing.T, dir, which string) {
	provider, name, _ := strings.Cut(which, "-")
	how, ok := choiceCases[name]
	if !ok || provider != "claude" && provider != "codex" {
		t.Fatalf("QUOTA_PILOT_HARNESS_CASE choice-%s: choice-, claude- or codex-, then one of %v", which, choiceCaseNames())
	}
	trace := &choiceTrace{}
	// reached: a's first answer runs. switched: a is off now.
	reached, switched := make(chan struct{}, 8), make(chan struct{})
	trouble := how.a
	var mu sync.Mutex
	// before says whether a's request was answered by the case itself.
	before := func(account string, w http.ResponseWriter) bool {
		mu.Lock()
		defer mu.Unlock()
		if account != "a" {
			return false
		}
		status := map[string]int{"signed-out": http.StatusUnauthorized, "held": http.StatusTooManyRequests}[trouble]
		if status == 0 {
			return false
		}
		trouble = ""
		w.Header().Set("Content-Type", "application/json")
		if status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", fmt.Sprint(int(choiceHold.Seconds())))
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"type":"error","error":{"type":"rate_limit_error","message":"Too many requests"}}`)
			return true
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"authentication_error","code":"invalid_api_key","message":"Invalid authentication credentials"}}`)
		return true
	}
	moving := how.move
	// running holds a's first answer open until a has been switched off, and a second more.
	running := func(account string) bool {
		mu.Lock()
		first := moving && account == "a"
		if first {
			moving = false
		}
		mu.Unlock()
		return first
	}
	waits := func() {
		reached <- struct{}{}
		<-switched
		time.Sleep(time.Second)
	}

	var s *contractService
	var spend, back func()
	references := map[string]string{}
	if provider == "claude" {
		run := startChoiceRun(t)
		s = run.s
		_, raw := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {contractModel}})
		for _, row := range gjson.GetBytes(raw, "serving.rows").Array() {
			references[strings.ToLower(s.names[row.Get("id").Str])] = row.Get("account_reference").Str
		}
		run.mu.Lock()
		for _, upper := range []string{"A", "B", "C"} {
			account := strings.ToLower(upper)
			run.refusal[upper] = func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				kind := claudeKind(r, body)
				trace.asked(account, strings.TrimPrefix(r.URL.Path, "/"+upper), body, kind)
				switch {
				case kind == "token count":
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"input_tokens":5}`)
				case before(account, w):
				case kind == "message" && strings.Contains(string(body), delegateWord) && !strings.Contains(string(body), `"tool_result"`):
					streamHeaders(w)
					sse(w, claudeStart, claudeDelegates)
				case kind == "message" && running(account):
					streamHeaders(w)
					sse(w, claudeStart, claudeText)
					waits()
					sse(w, claudeMore, claudeEnd)
				default:
					answer(w, r)
				}
			}
		}
		run.mu.Unlock()
		spend = func() { run.usesUp(t, true) }
		back = func() { run.passes(2*time.Hour + time.Minute) }
	} else {
		s = pluginService(t, 3, nil)
		upstream := newCodexUpstream(t)
		inner, _ := url.Parse(upstream.URL)
		forward := httputil.NewSingleHostReverseProxy(inner)
		forward.FlushInterval = -1
		names := map[string]string{"P": "a", "Q": "b", "R": "c"}
		between := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			first, path, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
			trace.asked(names[first], "/"+path, body, "")
			if before(names[first], w) {
				return
			}
			if codexOutput(body, r.URL.Path) != "[]" { // a compaction
				r.Body, r.ContentLength = io.NopCloser(strings.NewReader(string(body))), int64(len(body))
				forward.ServeHTTP(w, r)
				return
			}
			streamHeaders(w)
			sse(w, codexText)
			said := "hi"
			if running(names[first]) {
				waits()
				said = "hi to the end"
			}
			sse(w, codexMessage(said))
		}))
		t.Cleanup(between.Close)
		upstream.URL = between.URL
		models := map[string][]string{}
		for upper := range names {
			models[upper] = []string{contractCodexModel}
		}
		codexAccounts(t, s, upstream, false, models)
		acceptKey(contractKey)
		for upper, account := range names {
			codexWeek(s, upper, map[string]int{"a": 60, "b": 40, "c": 30}[account])
			references[account], _ = state.SetLoginIdentity(core.CredInfo{ID: s.id(upper), Provider: "codex"}, "codex:Workspace-"+upper, "member", true)
		}
		spend = func() { codexWeek(s, "P", 100) }
		back = func() { codexWeek(s, "P", 10) }
	}
	use := func(on, when string) {
		if on == "all" {
			load(t, "policy: {}\n")
			return
		}
		var entries []string
		for _, account := range []string{"a", "b", "c"} {
			if references[account] == "" {
				t.Fatalf("no reference: %v", references)
			}
			entries = append(entries, fmt.Sprintf("%s: {in_use: %t}", references[account], strings.Contains(on, account)))
		}
		load(t, fmt.Sprintf("policy: {accounts_in_use: {%s: {when_used_up: %s, accounts: {%s}}}}\n", provider, when, strings.Join(entries, ", ")))
	}
	use(how.on, how.when)
	switch how.a {
	case "used-up":
		spend()
	case "signed-out", "held":
		s.manager.SetRetryConfig(0, 0, 0)
		request := s.request(t.Context(), map[string]string{"claude": contractModel, "codex": contractCodexModel}[provider])
		resp, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		s.manager.SetRetryConfig(3, 30*time.Second, 0)
		auth, _ := s.manager.GetByID(s.id(map[string]string{"claude": "A", "codex": "P"}[provider]))
		until := auth.NextRetryAfter
		for _, model := range auth.ModelStates {
			if model.NextRetryAfter.After(until) {
				until = model.NextRetryAfter
			}
		}
		trace.Held = &until
	}
	picking := s.scheduler.answer
	s.scheduler.answer = func(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		resp := picking(req)
		if resp.Reject {
			trace.mu.Lock()
			trace.Stops = append(trace.Stops, "at the pick: "+resp.RejectReason)
			trace.mu.Unlock()
		}
		return resp
	}
	hooks := sharedProxy.handlers.PluginHost.(*pluginHooks)
	earlier := len(hooks.intercepts())
	trace.mu.Lock()
	trace.Asked = nil
	trace.mu.Unlock()
	there := func(name string) bool { _, err := os.Stat(filepath.Join(dir, name)); return err == nil }
	leave := func(name string, b []byte) {
		if err := os.WriteFile(filepath.Join(dir, name), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	leave("url", []byte(trace.front(t, s.url)))
	for deadline := time.Now().Add(15 * time.Minute); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		select {
		case <-reached:
			use("b", "stop")
			now := time.Now()
			trace.mu.Lock()
			trace.Switched = &now
			trace.mu.Unlock()
			close(switched)
		default:
		}
		if there("back") && !there("back-done") {
			back()
			leave("back-done", nil)
		}
		if !there("stop") {
			continue
		}
		trace.mu.Lock()
		defer trace.mu.Unlock()
		trace.Seen = len(hooks.intercepts()) - earlier
		hooks.mu.Lock()
		for _, stop := range hooks.stops {
			trace.Stops = append(trace.Stops, fmt.Sprintf("at the front door %d: %s", stop.StatusCode, stop.ResponseBody))
		}
		hooks.mu.Unlock()
		b, err := json.MarshalIndent(trace, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		leave("trace.json", b)
		return
	}
	t.Fatal("timed out waiting for the stop file")
}

func choiceCaseNames() []string {
	var names []string
	for name := range choiceCases {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}
