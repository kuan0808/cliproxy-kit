package main

// The choice of accounts through the whole proxy: the host authenticates the caller, runs its own
// handlers and hands every step to the plugin through its ABI. What counts is which account the
// stand-in upstream is asked with, whatever the kind of request.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// choiceRun is the proxy with the Claude accounts A, B and C read and signed in. B's week resets
// first, then C's, so a pick without a choice takes B.
type choiceRun struct {
	*extraRun
	mu      sync.Mutex
	asked   string // the accounts the upstream was asked with, in order
	spent   map[string]bool
	reads   int           // of A's usage
	fails   bool          // they fail
	ahead   time.Duration // how far the plugin's clock is ahead
	refusal map[string]upstreamReply
}

func startChoiceRun(t *testing.T) *choiceRun {
	t.Helper()
	c := &choiceRun{spent: map[string]bool{}, refusal: map[string]upstreamReply{}}
	replies := map[string][]upstreamReply{}
	readings := map[string]func() (int, string){}
	start := time.Now().UTC()
	for i, name := range []string{"B", "C", "A"} {
		for range 64 {
			replies[name] = append(replies[name], func(w http.ResponseWriter, r *http.Request) {
				c.mu.Lock()
				c.asked += name
				refuse := c.refusal[name]
				c.mu.Unlock()
				switch {
				case refuse != nil:
					refuse(w, r)
				case strings.HasSuffix(r.URL.Path, "/count_tokens"):
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"input_tokens":5}`)
				default:
					answer(w, r)
				}
			})
		}
		readings[name] = func() (int, string) {
			c.mu.Lock()
			defer c.mu.Unlock()
			if name == "A" {
				c.reads++
				if c.fails {
					return http.StatusInternalServerError, "{}"
				}
			}
			used := 40
			if c.spent[name] {
				used = 100
			}
			return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":%d,"resets_at":%q},"seven_day":{"utilization":50,"resets_at":%q}}`,
				used, start.Add(2*time.Hour).Format(time.RFC3339), start.Add(time.Duration(i+1)*24*time.Hour).Format(time.RFC3339))
		}
	}
	c.extraRun = startExtraRun(t, extraSetup{carrier: "A", replies: replies, readings: readings, now: func() time.Time {
		c.mu.Lock()
		defer c.mu.Unlock()
		return time.Now().Add(c.ahead)
	}})
	c.took()
	return c
}

// took is the accounts asked since it was last read.
func (c *choiceRun) took() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	asked := c.asked
	c.asked = ""
	return asked
}

// uses switches A on and the other Claude accounts off.
func (c *choiceRun) uses(t *testing.T, whenUsedUp string) {
	t.Helper()
	_, raw := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {contractModel}})
	var entries []string
	for _, row := range gjson.GetBytes(raw, "serving.rows").Array() {
		reference := row.Get("account_reference").Str
		if reference == "" {
			t.Fatalf("no reference: %s", row.Raw)
		}
		entries = append(entries, fmt.Sprintf("%s: {in_use: %t}", reference, row.Get("id").Str == c.s.id("A")))
	}
	if len(entries) != 3 {
		t.Fatalf("accounts: %s", raw)
	}
	load(t, "policy: {accounts_in_use: {claude: {when_used_up: "+whenUsedUp+", accounts: {"+strings.Join(entries, ", ")+"}}}}\n")
}

// usesUp has A's 5-hour window read as used up, or read as reset at the next occasion.
func (c *choiceRun) usesUp(t *testing.T, used bool) {
	t.Helper()
	c.mu.Lock()
	c.spent["A"] = used
	c.mu.Unlock()
	stopLoops()
	loaded = sync.Once{}
	quotaPolls = newQuotaReads() // which may read at once
	if used {
		if got := postRefresh(t); !got.Complete {
			t.Fatalf("refresh: %+v", got)
		}
	}
}

// ask sends one request and returns its status and body.
func (c *choiceRun) ask(t *testing.T, path, body string, h http.Header) (int, string) {
	t.Helper()
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, c.s.url+path, strings.NewReader(body))
	req.Header = h
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	got, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(got)
}

func claudeKinds() map[string]struct {
	path, body string
	header     func(http.Header)
} {
	plain := func(text string) string {
		return `{"model":"` + contractModel + `","messages":[{"role":"user","content":"` + text + `"}],"max_tokens":8,"stream":true}`
	}
	return map[string]struct {
		path, body string
		header     func(http.Header)
	}{
		"main turn":   {messages, mainClaude, nil},
		"sub-agent":   {messages, mainClaude, func(h http.Header) { h.Set("X-Claude-Code-Agent-Id", "child") }},
		"title":       {messages, plain("title"), nil},
		"compact":     {messages, plain("Your task is to create a detailed summary of the conversation so far"), nil},
		"token count": {messages + "/count_tokens", mainClaude, nil},
		"no session":  {messages, mainClaude, func(h http.Header) { h.Del("X-Claude-Code-Session-Id") }},
	}
}

func TestNoKindOfClaudeRequestReachesAnAccountThatIsNotInUse(t *testing.T) {
	refusals := map[string]upstreamReply{"429": unifiedRejection, "529": overloaded, "401": func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"authentication_error","message":"made up"}}`)
	}}
	for _, limited := range []bool{false, true} {
		t.Run(fmt.Sprintf("limited %t", limited), func(t *testing.T) {
			c := startChoiceRun(t)
			c.s.manager.SetRetryConfig(1, 100*time.Millisecond, 0)
			if limited {
				c.uses(t, "stop")
			}
			for name, kind := range claudeKinds() {
				h := nativeHeaders(messages, contractKey)
				h.Set("X-Claude-Code-Session-Id", "kind-"+strings.ReplaceAll(name, " ", "-"))
				if kind.header != nil {
					kind.header(h)
				}
				status, body := c.ask(t, kind.path, kind.body, h)
				got := c.took()
				if name == "token count" && got == "" && status == http.StatusOK {
					continue // the proxy counts for an account with an API key itself
				}
				if status != http.StatusOK || limited && got != "A" || !limited && len(got) != 1 || !limited && name != "no session" && got != "B" {
					t.Errorf("%s: %d on %q: %s", name, status, got, body)
				}
			}
			// The turn that continues a thread on an account that is not in use comes back whole.
			h := nativeHeaders(messages, contractKey)
			h.Set("X-Claude-Code-Session-Id", "kind-main-turn")
			thread := strings.Replace(mainClaude, "{", `{"thread":{"type":"continue"},`, 1)
			if limited {
				h.Set("X-Claude-Code-Session-Id", "a-thread-nobody-knows")
			}
			status, body := c.ask(t, messages, thread, h)
			if got := c.took(); limited && (status != 400 || got != "" || gjson.Get(body, "error.details.error_code").Str != "thread_unsupported_request") ||
				!limited && (status != 200 || got != "B") {
				t.Errorf("thread: %d on %q: %s", status, got, body)
			}
			// The 401 last: the account it signs out stays so until it is read again, at most once a minute.
			for _, name := range []string{"429", "529", "401"} {
				refusal := refusals[name]
				first := map[bool]string{false: "B", true: "A"}[limited]
				c.mu.Lock()
				c.refusal[first] = refusal
				c.mu.Unlock()
				h := nativeHeaders(messages, contractKey)
				h.Set("X-Claude-Code-Session-Id", "refused-"+name)
				status, body := c.ask(t, messages, mainClaude, h)
				got := c.took()
				if limited && (strings.Trim(got, "A") != "" || got == "" || status == http.StatusOK) ||
					!limited && (status != http.StatusOK || !strings.HasPrefix(got, "B") || !strings.ContainsAny(got, "AC")) {
					t.Errorf("refused with %s: %d on %q: %s", name, status, got, body)
				}
				c.mu.Lock()
				delete(c.refusal, first)
				c.mu.Unlock()
				if _, _, err := c.s.manager.ResetQuota(coreauth.WithSkipPersist(context.Background()), c.s.id(first)); err != nil {
					t.Fatal(err)
				}
				time.Sleep(20 * time.Millisecond) // past the refusal's own tick of the clock, which is coarse on Windows
			}
		})
	}
}

// With A used up nothing is sent. The front door answers 400 on every proxy, with the reason in the
// client's own form and after no pick; a model whose provider its name does not say is stopped at the
// pick, where only a proxy from 8.1 can answer 400.
func TestAStopOfTheChoiceThroughTheProxy(t *testing.T) {
	c := startChoiceRun(t)
	c.uses(t, "stop")
	c.usesUp(t, true)
	const reason = "quota-pilot: Claude has stopped. Only ••• is used, and its 5-hour quota is used up until "
	for name, kind := range claudeKinds() {
		h := nativeHeaders(messages, contractKey)
		h.Set("X-Claude-Code-Session-Id", "stopped")
		if kind.header != nil {
			kind.header(h)
		}
		picks := len(c.s.scheduler.requests())
		status, body := c.ask(t, kind.path, kind.body, h)
		if got := c.took(); status != http.StatusBadRequest || got != "" || len(c.s.scheduler.requests()) != picks ||
			gjson.Get(body, "type").Str != "error" || gjson.Get(body, "error.type").Str != "invalid_request_error" ||
			!strings.HasPrefix(gjson.Get(body, "error.message").Str, reason) || !strings.HasSuffix(gjson.Get(body, "error.message").Str, " UTC. Change it on the Quota Pilot page, Settings.") {
			t.Errorf("%s at the front door: %d on %q: %s", name, status, got, body)
		}
	}
	for _, name := range []string{"A", "B", "C"} {
		cliproxy.GlobalModelRegistry().RegisterClient(c.s.id(name), "claude", []*cliproxy.ModelInfo{{ID: contractModel}, {ID: contractOtherModel}, {ID: "team-opus"}})
		c.s.manager.RefreshSchedulerEntry(c.s.id(name))
	}
	readServed()
	want := http.StatusBadRequest
	if proxyVersion(t) < "v8.1" {
		want = http.StatusServiceUnavailable
	}
	picks := len(c.s.scheduler.requests())
	status, body := c.ask(t, messages, strings.Replace(mainClaude, contractModel, "team-opus", 1), nativeHeaders(messages, contractKey))
	if got := c.took(); status != want || got != "" || len(c.s.scheduler.requests()) != picks+1 || !strings.Contains(body, reason) {
		t.Errorf("at the pick: %d on %q: %s", status, got, body)
	}
	// "others" lets the ones that are off take over.
	c.uses(t, "others")
	if status, body := c.ask(t, messages, mainClaude, nativeHeaders(messages, contractKey)); status != http.StatusOK || c.took() != "B" {
		t.Errorf("others: %d %s", status, body)
	}
}

// A reset that comes early ends a stop with the next message once what proved it is a minute old. Until
// then nothing is read again.
func TestAnEarlyResetEndsAStopOfTheChoice(t *testing.T) {
	c := startChoiceRun(t)
	c.uses(t, "stop")
	c.usesUp(t, true)
	ask := func() int {
		status, _ := c.ask(t, messages, mainClaude, nativeHeaders(messages, contractKey))
		return status
	}
	if status := ask(); status != http.StatusBadRequest {
		t.Fatalf("used up: %d", status)
	}
	c.usesUp(t, false)
	if status := ask(); status != http.StatusBadRequest {
		t.Fatalf("read again within a minute: %d", status)
	}
	c.mu.Lock()
	c.ahead = time.Minute
	c.mu.Unlock()
	if status := ask(); status != http.StatusOK || c.took() != "A" {
		t.Fatalf("a minute later: %d", status)
	}
}

// passes moves the plugin's clock on by d, and what the quota reads remember back by as much.
func (c *choiceRun) passes(d time.Duration) {
	c.mu.Lock()
	c.ahead += d
	c.mu.Unlock()
	p := quotaPolls
	p.mu.Lock()
	defer p.mu.Unlock()
	for key, at := range p.polledAt {
		p.polledAt[key] = at.Add(-d)
	}
	for id, try := range p.tried {
		p.tried[id] = pollTry{try.at.Add(-d), try.by}
	}
	for _, batch := range []*pollBatch{p.pick, p.stopped} {
		if batch != nil {
			batch.at = batch.at.Add(-d)
		}
	}
}

// A blind pick's read half a minute ago, for which A was too recent, does not put off the read that ends
// a stop. An account whose read fails is still asked for only once a minute by picks and stops together.
func TestAStopIsReadAgainBesideTheReadOfABlindPick(t *testing.T) {
	blind := core.PickInput{Provider: "claude", Model: contractModel, Canonical: "claude:blind"}
	for _, fails := range []bool{false, true} {
		t.Run(fmt.Sprintf("the read fails %t", fails), func(t *testing.T) {
			c := startChoiceRun(t)
			c.uses(t, "stop")
			c.usesUp(t, true)
			ask := func(want int, step string) {
				t.Helper()
				if status, body := c.ask(t, messages, mainClaude, nativeHeaders(messages, contractKey)); status != want {
					t.Fatalf("%s: %d %s", step, status, body)
				}
			}
			read := func(want int, step string) {
				t.Helper()
				c.mu.Lock()
				defer c.mu.Unlock()
				if c.reads != want {
					t.Fatalf("%s: A was read %d times, want %d", step, c.reads, want)
				}
				c.reads = 0
			}
			c.mu.Lock()
			c.reads, c.spent["A"], c.fails = 0, false, fails
			c.mu.Unlock()
			c.passes(30 * time.Second)
			readForPick(blind, nil)
			ask(http.StatusBadRequest, "half a minute after the reading")
			read(0, "half a minute after the reading")
			c.passes(30 * time.Second)
			if !fails {
				ask(http.StatusOK, "a minute after the reading")
				read(1, "a minute after the reading")
				return
			}
			ask(http.StatusBadRequest, "a minute after the reading")
			ask(http.StatusBadRequest, "at once again")
			read(1, "a minute after the reading")
			c.passes(40 * time.Second)
			readForPick(blind, nil)
			ask(http.StatusBadRequest, "40 seconds later")
			read(0, "40 seconds later")
			c.passes(20 * time.Second)
			ask(http.StatusBadRequest, "a minute later")
			read(1, "a minute later")
			c.passes(time.Minute)
			readForPick(blind, nil)
			ask(http.StatusBadRequest, "right after a blind pick's read")
			read(1, "right after a blind pick's read")
		})
	}
}

// The proxy holding A back for a moment is decided at the pick, with 503: the client's own waiting
// outlasts it.
func TestAPassingHoldOfTheChoiceAnswers503(t *testing.T) {
	c := startChoiceRun(t)
	c.s.manager.SetRetryConfig(0, 0, 0)
	c.uses(t, "stop")
	c.mu.Lock()
	c.refusal["A"] = unifiedRejection
	c.mu.Unlock()
	h := nativeHeaders(messages, contractKey)
	status, body := c.ask(t, messages, mainClaude, h)
	if got := c.took(); got != "A" || status == http.StatusOK {
		t.Fatalf("the refused turn: %d on %q: %s", status, got, body)
	}
	c.s.records(t, 2) // the warm-up's and the refusal's
	c.mu.Lock()
	delete(c.refusal, "A")
	c.mu.Unlock()
	status, body = c.ask(t, messages, mainClaude, h)
	if got := c.took(); status != http.StatusServiceUnavailable || got != "" || !strings.Contains(body, "quota-pilot: Claude has stopped. ") {
		t.Fatalf("the next turn: %d on %q: %s", status, got, body)
	}
}

// codexChoice reads the Codex accounts Y and Z with quota left, and switches one of them on alone at
// each call of what it returns.
func codexChoice(t *testing.T, s *contractService, whenUsedUp string) func(on string) {
	t.Helper()
	references := map[string]string{}
	for _, name := range []string{"Y", "Z"} {
		codexWeek(s, name, 30)
		reference, _ := state.SetLoginIdentity(core.CredInfo{ID: s.id(name), Provider: "codex"}, "codex:Workspace-"+name, "member", true)
		if reference == "" {
			t.Fatal("no reference")
		}
		references[name] = reference
	}
	return func(on string) {
		t.Helper()
		load(t, fmt.Sprintf("policy: {accounts_in_use: {codex: {when_used_up: %s, accounts: {%s: {in_use: %t}, %s: {in_use: %t}}}}}\n",
			whenUsedUp, references["Y"], on == "Y", references["Z"], on == "Z"))
	}
}

// A thread leaves an account that is switched off with its next turn on the open socket, also where the
// proxy holds a socket of its own to that account and offers no other by itself.
func TestAnOpenCodexSocketLeavesAnAccountSwitchedOff(t *testing.T) {
	const model = "gpt-6-astra"
	for _, sockets := range []bool{false, true} {
		t.Run(fmt.Sprintf("upstream sockets %t", sockets), func(t *testing.T) {
			s := pluginService(t, 0, nil)
			codexAccounts(t, s, newCodexUpstream(t), sockets, map[string][]string{"Y": {model}, "Z": {model}})
			acceptKey(contractKey)
			use := codexChoice(t, s, "stop")
			c := openCodexThread(t, s, model)
			from := c.turn(t)
			to := map[string]string{"Y": "Z", "Z": "Y"}[from]
			use(to)
			for range 2 {
				if got := c.turn(t); got != to {
					t.Fatalf("a turn after %s was switched off went to %s", from, got)
				}
			}
			if got := c.session(t); got.Get("last_switch.kind").Str != core.MoveChoice {
				t.Errorf("the owner reads the move as %s", got.Get("last_switch"))
			}
		})
	}
}

// While others take over, a thread leaves a used-up account on its open socket too, before that account
// turns a request away.
func TestAnOpenCodexSocketLeavesAUsedUpAccountWhileOthersTakeOver(t *testing.T) {
	const model = "gpt-6-astra"
	for _, sockets := range []bool{false, true} {
		t.Run(fmt.Sprintf("upstream sockets %t", sockets), func(t *testing.T) {
			s := pluginService(t, 0, nil)
			codexAccounts(t, s, newCodexUpstream(t), sockets, map[string][]string{"Y": {model}, "Z": {model}})
			acceptKey(contractKey)
			use := codexChoice(t, s, "others")
			c := openCodexThread(t, s, model)
			from := c.turn(t)
			use(from)
			if got := c.turn(t); got != from {
				t.Fatalf("a turn left %s, which can serve, for %s", from, got)
			}
			codexWeek(s, from, 100)
			for range 2 {
				if got := c.turn(t); got == from {
					t.Fatalf("a turn stayed on %s, which is used up", from)
				}
			}
		})
	}
}

// Every captured kind of Codex request, over HTTP and over WebSocket, on two accounts of which one is
// in use, and with that one used up.
func TestNoKindOfCodexRequestReachesAnAccountThatIsNotInUse(t *testing.T) {
	seen := map[string]bool{}
	for _, r := range capturedRequests(t) {
		purpose, _ := r.purposeOf(t)
		model := gjson.GetBytes(r.Body, "model").Str
		if kind := r.Transport + " " + purpose; r.Codex != "0.179.0" || r.Name == "prewarm" || r.Name == "prewarm of a review" || seen[kind] {
			continue
		} else {
			seen[kind] = true
		}
		t.Run(r.Transport+" "+purpose+" "+r.Name, func(t *testing.T) {
			for _, on := range []string{"Y", "Z"} {
				s := pluginService(t, 0, nil)
				upstream := newCodexUpstream(t)
				codexAccounts(t, s, upstream, false, map[string][]string{"Y": {model}, "Z": {model}})
				acceptKey(contractKey)
				codexChoice(t, s, "stop")(on)
				codex := &codexSender{s: s, key: contractKey, path: responses}
				codex.send(t, r)
				if got := upstream.asked(); got != on+" "+model {
					t.Errorf("only %s is in use, asked %q", on, got)
				}
				codexWeek(s, on, 100)
				said := ""
				if r.Transport == "ws" {
					end := codex.socket.send(t, r.Body)
					if end.Get("type").Str != "error" || end.Get("status").Int() != http.StatusBadRequest {
						t.Errorf("used up: %s", end.Raw)
					}
				} else {
					h := r.header()
					h.Set("Authorization", "Bearer "+contractKey)
					req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, s.url+responses, strings.NewReader(string(r.Body)))
					req.Header = h
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatal(err)
					}
					body, _ := io.ReadAll(resp.Body)
					resp.Body.Close()
					said = gjson.GetBytes(body, "error.message").Str
					if resp.StatusCode != http.StatusBadRequest || gjson.GetBytes(body, "error.code").Str != core.RankUsedUp ||
						!strings.HasPrefix(said, "quota-pilot: Codex has stopped. ") {
						t.Errorf("used up: %d %s", resp.StatusCode, body)
					}
				}
				if got := upstream.asked(); got != on+" "+model {
					t.Errorf("the stopped request went on: %q", got)
				}
			}
		})
	}
	if len(seen) < 8 {
		t.Fatalf("too few kinds: %v", seen)
	}
}

// A pick that panics answers by the setting alone, and an offer of nothing is left to the proxy.
func TestAPanickedPickThroughTheHandler(t *testing.T) {
	saved := state
	t.Cleanup(func() { state = saved })
	panics := false
	state = core.New("panic", func() time.Time {
		if panics {
			panics = false
			panic("made up")
		}
		return time.Now()
	})
	infos := []core.CredInfo{{ID: "A", Provider: "claude"}, {ID: "B", Provider: "claude"}, {ID: "C", Provider: "claude"}}
	state.UpdateInventory(infos)
	entries := []string{}
	for i, info := range infos {
		reference, _ := state.SetLoginIdentity(info, fmt.Sprintf("claude:0000000%d-0000-4000-8000-000000000000/12345678-1234-4123-8123-abcdef012345", i), "", true)
		if reference == "" {
			t.Fatal("no reference")
		}
		entries = append(entries, fmt.Sprintf("%s: {in_use: %t}", reference, info.ID == "C"))
	}
	picked := func(session string, ids ...string) string {
		req := pluginapi.SchedulerPickRequest{Provider: "claude", Model: contractModel}
		if session != "" {
			req.Options.Metadata = map[string]any{"canonical_session_id": session}
		}
		for _, id := range ids {
			req.Candidates = append(req.Candidates, pluginapi.SchedulerAuthCandidate{ID: id, Provider: "claude"})
		}
		raw, _ := json.Marshal(req)
		panics = true
		out, err := pick(raw)
		if err != nil {
			t.Fatal(err)
		}
		got := gjson.GetBytes(out, "result")
		switch {
		case !got.Get("Handled").Bool():
			return "proxy"
		case got.Get("Reject").Bool():
			return fmt.Sprint("refused ", got.Get("RejectHTTPStatus").Int(), " ", got.Get("RejectBody.error.type").Str)
		}
		return got.Get("AuthID").Str
	}
	for _, tc := range []struct{ session, offer, without, with string }{
		{"claude:s1", "B,C", "B", "C"},
		{"", "B,C", "proxy", "C"},
		{"claude:s1", "A,B", "A", "refused 503 api_error"},
		{"", "A,B", "proxy", "refused 503 api_error"},
	} {
		if got := picked(tc.session, strings.Split(tc.offer, ",")...); got != tc.without {
			t.Errorf("no choice, session %q, offered %s: %s", tc.session, tc.offer, got)
		}
		load(t, "policy: {accounts_in_use: {claude: {when_used_up: stop, accounts: {"+strings.Join(entries, ", ")+"}}}}\n")
		if got := picked(tc.session, strings.Split(tc.offer, ",")...); got != tc.with {
			t.Errorf("only C, session %q, offered %s: %s", tc.session, tc.offer, got)
		}
		load(t, "policy: {}\n")
	}
}
