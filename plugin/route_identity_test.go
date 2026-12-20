package main

// SDK evidence for ADR-0017. The host authenticates synthetic callers and runs its
// own handlers and executors. Only the upstream and plugin callbacks are stand-ins.
// See docs/route-identity.md for what these observations cannot establish.

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
	"golang.org/x/net/websocket"
)

const (
	messages   = "/v1/messages"
	responses  = "/v1/responses"
	mainClaude = `{"model":"` + contractModel + `","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"demo","input_schema":{"type":"object"}}]}`
	mainCodex  = `{"model":"` + contractCodexModel + `","input":[{"role":"user","content":"hi"}],"tools":[{"type":"function","name":"demo"}],"prompt_cache_key":"same","stream":true}`
)

// Only project the fields under test. Never log the header map, scope, body or usage record.
type nativeSignals struct {
	format, path, id, parent                         string
	claude, metadata, sid, thread, cache, turnThread string
	sidAlt, threadAlt                                string
	tools, child, fork, socket                       bool
}

type identityStage struct {
	nativeSignals
	scope, model, canonical, request, trace string
	// identity is what the plugin itself reads of the request (identityOf).
	identity core.RouteIdentity
}

func metadataText(m map[string]any, k string) string {
	v, _ := m[k].(string)
	return v
}

func identityAt(format, model string, h http.Header, body []byte, m map[string]any) identityStage {
	info, _ := session.ExtractSessionInfo(h, body, m)
	return identityStage{
		nativeSignals: nativeSignals{
			format: format, path: metadataText(m, "request_path"), id: info.SessionID, parent: info.ParentSessionID,
			claude: h.Get("X-Claude-Code-Session-Id"), metadata: session.ClaudeMetadataSessionID(body),
			sid: h.Get("Session-Id"), thread: h.Get("Thread-Id"), cache: gjson.GetBytes(body, "prompt_cache_key").String(),
			sidAlt: h.Get("Session_id"), threadAlt: h.Get("Thread_id"),
			turnThread: gjson.Get(h.Get("X-Codex-Turn-Metadata"), "thread_id").String(),
			tools:      len(gjson.GetBytes(body, "tools").Array()) > 0, child: info.IsSubagent, fork: info.IsFork,
			socket: strings.EqualFold(h.Get("Upgrade"), "websocket"),
		},
		scope: metadataText(m, "caller_scope"), model: model, canonical: metadataText(m, "canonical_session_id"),
		request: metadataText(m, "request_id"), trace: metadataText(m, "trace_id"),
	}
}

type identityHooks struct {
	stubHooks
	routes, before, after []identityStage
}

func (h *identityHooks) HasModelRouters() bool { return true }

func (h *identityHooks) RouteModel(ctx context.Context, r pluginapi.ModelRouteRequest) (pluginapi.ModelRouteResponse, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	at := identityAt(r.SourceFormat, r.RequestedModel, r.Headers, r.Body, r.Metadata)
	at.identity = identityOf(r.SourceFormat, callerScope(r.Metadata), r.Headers, r.Body, r.Metadata)
	h.routes = append(h.routes, at)
	return h.stubHooks.RouteModel(ctx, r)
}

func intercepted(r pluginapi.RequestInterceptRequest) identityStage {
	at := identityAt(r.SourceFormat, r.Model, r.Headers, r.Body, r.Metadata)
	at.scope, at.request, at.trace = r.CallerScope, r.RequestID, r.TraceID
	at.identity = identityOf(r.SourceFormat, r.CallerScope, r.Headers, r.Body, r.Metadata)
	return at
}

func (h *identityHooks) InterceptRequestBeforeAuth(_ context.Context, r pluginapi.RequestInterceptRequest) pluginapi.RequestInterceptResponse {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.before = append(h.before, intercepted(r))
	return pluginapi.RequestInterceptResponse{}
}

func (h *identityHooks) InterceptRequestAfterAuth(_ context.Context, r pluginapi.RequestInterceptRequest) pluginapi.RequestInterceptResponse {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.after = append(h.after, intercepted(r))
	return pluginapi.RequestInterceptResponse{}
}

func traceIdentity(t *testing.T, target *pluginapi.ModelRouteResponse) *identityHooks {
	base := sharedProxy.handlers
	oldRouter, oldHooks := base.ModelRouterHostSnapshot(), base.PluginHost
	h := &identityHooks{stubHooks: stubHooks{route: target}}
	base.SetModelRouterHost(h)
	base.SetPluginHost(h)
	t.Cleanup(func() { base.SetPluginHost(oldHooks); base.SetModelRouterHost(oldRouter) })
	return h
}

func sendIdentity(t *testing.T, s *contractService, path, body string, h http.Header, ws bool) {
	t.Helper()
	if !gjson.Valid(body) {
		t.Fatal("invalid request fixture")
	}
	if ws {
		cfg, err := websocket.NewConfig("ws"+strings.TrimPrefix(s.url, "http")+path, s.url)
		if err != nil {
			t.Fatal(err)
		}
		cfg.Header = h
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		conn, err := cfg.DialContext(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		for range 2 {
			if err := websocket.Message.Send(conn, `{"type":"response.create",`+body[1:]); err != nil {
				t.Fatal(err)
			}
		read:
			for {
				var msg string
				if err := websocket.Message.Receive(conn, &msg); err != nil {
					t.Fatal(err)
				}
				switch gjson.Get(msg, "type").String() {
				case "response.completed":
					break read
				case "error", "response.failed":
					t.Fatal("WebSocket execution failed")
				}
			}
		}
		return
	}
	if err := postIdentity(t.Context(), s.url+path, body, h); err != nil {
		t.Fatal(err)
	}
}

func postIdentity(ctx context.Context, url, body string, h http.Header) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		return err
	}
	req.Header = h
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, err = io.Copy(io.Discard, resp.Body)
	if err != nil || resp.StatusCode != 200 {
		return fmt.Errorf("HTTP %d, read error %v", resp.StatusCode, err)
	}
	return nil
}

// A single execution in a controlled script. Position pairs observations only for
// inspection here. A running plugin cannot correlate by order, time or pick IDs.
type identityTrace struct {
	route, before, after                     identityStage
	pickScope, pickID, pickParent, pickModel string
	usage                                    recordedUsage
}

func (h *identityHooks) observed(t *testing.T, s *contractService, n int) []identityTrace {
	t.Helper()
	records, picks := s.records(t, n), s.scheduler.requests()
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.routes) != n || len(h.before) != n || len(picks) != n || len(h.after) != n {
		t.Fatalf("route/before/pick/after = %d/%d/%d/%d, want %d each", len(h.routes), len(h.before), len(picks), len(h.after), n)
	}
	out := make([]identityTrace, n)
	for i, p := range picks {
		m := p.Options.Metadata
		// HTTP completions can arrive out of order. A socket trace spans frames,
		// so its records are only a scripted comparison, never an association.
		u := records[i]
		if !h.routes[i].socket {
			matches := 0
			for _, candidate := range records {
				if candidate.TraceID == h.before[i].trace {
					u = candidate
					matches++
				}
			}
			if matches != 1 {
				t.Fatalf("HTTP trace has %d usage matches", matches)
			}
		}
		out[i] = identityTrace{h.routes[i], h.before[i], h.after[i], metadataText(m, "caller_scope"),
			metadataText(m, "canonical_session_id"), metadataText(m, "parent_session_id"), p.Model, u}
	}
	return out
}

func (x identityTrace) check(t *testing.T, key, path, id, parent, source, target string) {
	t.Helper()
	r, b, a, u := x.route, x.before, x.after, x.usage
	scope := session.CallerScope(key)
	if u.Failed || !u.IsNativeKey || u.AuthID == "" || scope == "" || u.scope != scope ||
		r.scope != scope || b.scope != scope || x.pickScope != scope || a.scope != scope {
		t.Fatal("caller scope disagrees with the accepted principal or service failed")
	}
	format := "openai-response"
	if path == messages {
		format = "claude"
	}
	if r.format != format || r.path != path || r.model != source || b.model != target || x.pickModel != target ||
		a.model != target || u.Model != target || u.Alias != source || u.Provider != core.ProviderOfModel(source) {
		t.Fatalf("format/path %s %s, route/before/pick/after/usage %s/%s/%s/%s/%s, alias %s", r.format, r.path, r.model, b.model, x.pickModel, a.model, u.Model, u.Alias)
	}
	if r.id != id || r.parent != parent || b.nativeSignals != r.nativeSignals || a.format != format ||
		r.canonical != "" || b.canonical != "" || x.pickID != id || x.pickParent != parent ||
		a.canonical != id || a.parent != parent || u.SessionID != id || u.ParentSessionID != parent {
		t.Fatalf("route %v, before %v, pick %s/%s, after %s, usage %s/%s", r.nativeSignals, b.nativeSignals, x.pickID, x.pickParent, a.canonical, u.SessionID, u.ParentSessionID)
	}
	if r.trace != "" || r.request != "" || b.request == "" || b.request != a.request || b.trace == "" ||
		b.trace != a.trace || b.trace != u.TraceID || u.RequestID == "" || u.RequestID == b.request {
		t.Fatal("expected no route IDs, one intercept ID, a shared trace and a separate usage ID")
	}
	t.Logf("%s %s, %s served as %s, session %s, parent %q, root %s, scope matched", format, path, source, target, id, parent, core.RootSession(id, parent))
}

func nativeHeaders(path, key string) http.Header {
	h := http.Header{}
	h.Set("Authorization", "Bearer "+key)
	h.Set("X-Caller-Scope", "untrusted")
	if path == messages {
		h.Set("X-Claude-Code-Session-Id", "same")
	} else {
		h.Set("Thread-Id", "same")
		h.Set("Session-Id", "same")
	}
	return h
}

func TestNativeRouteIdentity(t *testing.T) {
	t.Logf("CLIProxyAPI %s", proxyVersion(t))
	for _, tc := range []struct {
		name, path, body, header, value, id, parent string
		local                                       bool
		purpose, reason                             string // what the plugin reads: identityOf
	}{
		{"Claude", messages, mainClaude, "", "", "claude:same", "", true, core.PurposeMain, ""},
		{"title", messages, `{"model":"` + contractModel + `","messages":[{"role":"user","content":"title"}],"max_tokens":8,"stream":true}`, "", "", "claude:same", "", false, core.PurposeSide, core.PurposeSide},
		{"agent", messages, mainClaude, "X-Claude-Code-Agent-Id", "child", "claude:same:agent:child", "claude:same", false, core.PurposeChild, core.PurposeChild},
		{"Claude conflict", messages, strings.Replace(mainClaude, "{", `{"metadata":{"user_id":"{\"session_id\":\"other\"}"},`, 1), "", "", "claude:same", "", false, core.PurposeUnknown, core.ReasonConflict},
		{"Codex", responses, mainCodex, "", "", "codex:same", "", true, core.PurposeMain, ""},
		{"underscore spelling", responses, mainCodex, "", "", "codex:same", "", true, core.PurposeMain, ""},
		{"both spellings", responses, mainCodex, "", "", "codex:same", "", true, core.PurposeMain, ""},
		{"session spellings differ", responses, mainCodex, "Session_id", "other", "codex:same", "", false, core.PurposeUnknown, core.ReasonConflict},
		{"thread spellings differ", responses, mainCodex, "Thread_id", "other", "codex:same", "", false, core.PurposeUnknown, core.ReasonConflict},
		{"review", responses, mainCodex, "X-Openai-Subagent", "review", "codex:same", "", false, core.PurposeReview, core.PurposeReview},
		{"fork", responses, mainCodex, "X-Codex-Turn-Metadata", `{"forked_from_thread_id":"old"}`, "codex:same", "codex:old", false, core.PurposeFork, core.PurposeFork},
		{"child one", responses, mainCodex, "Thread-Id", "one", "codex:one", "codex:same", false, core.PurposeChild, core.PurposeChild},
		{"child two", responses, mainCodex, "Thread-Id", "two", "codex:two", "codex:same", false, core.PurposeChild, core.PurposeChild},
		{"cache-derived session", responses, mainCodex, "Session-Id", "cache", "codex:same", "codex:cache", false, core.PurposeChild, core.PurposeChild},
		{"unknown purpose", responses, `{"model":"` + contractCodexModel + `","input":"hi","prompt_cache_key":"same","stream":true}`, "", "", "codex:same", "", false, core.PurposeUnknown, core.ReasonNoTools},
		{"cache only", responses, mainCodex, "", "", "pck:same", "", false, core.PurposeUnknown, core.ReasonConflict},
		{"cache override", responses, strings.Replace(mainCodex, "same", "cache", 1), "", "", "codex:same", "", false, core.PurposeUnknown, core.ReasonConflict},
		{"thread conflict", responses, mainCodex, "X-Codex-Turn-Metadata", `{"thread_id":"other"}`, "codex:same", "", false, core.PurposeUnknown, core.ReasonConflict},
		{"mixed protocols", responses, mainCodex, "X-Claude-Code-Session-Id", "wrong", "claude:wrong", "", false, core.PurposeUnknown, core.ReasonConflict},
		{"compact", responses + "/compact", `{"model":"` + contractCodexModel + `","input":[]}`, "", "", "codex:same", "", false, core.PurposeCompact, core.PurposeCompact},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := startContractService(t, 0, nil)
			hooks := traceIdentity(t, nil)
			h := nativeHeaders(tc.path, contractKey)
			if tc.header != "" {
				h.Set(tc.header, tc.value)
			}
			switch tc.name {
			case "cache only":
				h.Del("Session-Id")
				h.Del("Thread-Id")
			case "underscore spelling":
				h.Del("Session-Id")
				h.Del("Thread-Id")
				h.Set("Session_id", "same")
				h.Set("Thread_id", "same")
			case "both spellings":
				h.Set("Session_id", "same")
				h.Set("Thread_id", "same")
			}
			sendIdentity(t, s, tc.path, tc.body, h, false)
			x := hooks.observed(t, s, 1)[0]
			model := gjson.Get(tc.body, "model").String()
			x.check(t, contractKey, tc.path, tc.id, tc.parent, model, model)
			if x.route.mainHTTP() != tc.local || x.correlated() != tc.local {
				t.Fatalf("identity fixture expects main HTTP and correlated usage = %t, route %v", tc.local, x.route.nativeSignals)
			}
			// The plugin reads the same at routing and interception, and only a main turn qualifies.
			got := x.route.identity
			if got != x.before.identity || got.Main() != tc.local || got.Purpose != tc.purpose || got.Reason != tc.reason ||
				got.Scope != session.CallerScope(contractKey) || tc.reason != core.ReasonConflict && got.Root != core.RootSession(tc.id, tc.parent) {
				t.Fatalf("plugin read purpose %q reason %q root %q main %t at routing, intercept agrees %t", got.Purpose, got.Reason, got.Root, got.Main(), got == x.before.identity)
			}
		})
	}
}

func TestNativeRouteIdentityWebSocket(t *testing.T) {
	s := startContractService(t, 0, nil)
	hooks := traceIdentity(t, nil)
	sendIdentity(t, s, responses, mainCodex, nativeHeaders(responses, contractKey), true)
	frames := hooks.observed(t, s, 2)
	for _, x := range frames {
		x.check(t, contractKey, responses, "codex:same", "", contractCodexModel, contractCodexModel)
		if !x.route.socket || x.correlated() || x.route.identity.Main() || x.before.identity.Reason != core.ReasonSocket {
			t.Fatal("socket must be distinguishable and unqualified")
		}
	}
	a, b := frames[0], frames[1]
	if a.before.trace != b.before.trace || a.before.request == b.before.request || a.usage.RequestID == b.usage.RequestID {
		t.Fatal("expected one connection trace for two executions with distinct IDs")
	}
}

// ADR-0017 fixture expectations only. The inputs below are scripted main and
// side requests, not a general-purpose detector for other clients or bodies.
func (r identityStage) mainHTTP() bool {
	if r.scope == "" || !r.tools || r.socket || r.child || r.fork || r.parent != "" {
		return false
	}
	switch r.format {
	case "claude":
		return r.path == messages && r.claude != "" && r.id == "claude:"+r.claude &&
			(r.metadata == "" || r.metadata == r.claude) && r.sid+r.thread+r.sidAlt+r.threadAlt == ""
	case "openai-response":
		// Either spelling of the session and thread headers may name the thread, never two threads.
		sid, thread := cmp.Or(r.sid, r.sidAlt), cmp.Or(r.thread, r.threadAlt)
		return r.path == responses && r.claude == "" && sid != "" && thread == sid &&
			(r.sidAlt == "" || r.sidAlt == sid) && (r.threadAlt == "" || r.threadAlt == thread) &&
			r.id == "codex:"+thread && r.cache == thread && (r.turnThread == "" || r.turnThread == thread)
	}
	return false
}

// observed() requires exactly one matching usage record per HTTP trace.
// correlated() compares the recorded fields without tracking generations.
func (x identityTrace) correlated() bool {
	r, b, a, u := x.route, x.before, x.after, x.usage
	return r.mainHTTP() && b.nativeSignals == r.nativeSignals && b.scope == r.scope &&
		x.pickScope == r.scope && x.pickID == r.id && x.pickParent == "" &&
		a.scope == r.scope && a.canonical == r.id && a.parent == "" && a.format == r.format &&
		b.request != "" && b.request == a.request && b.trace != "" && b.trace == a.trace && b.trace == u.TraceID &&
		!u.Failed && u.AuthID != "" && u.IsNativeKey && u.scope == r.scope && u.SessionID == r.id && u.ParentSessionID == "" &&
		u.Alias == r.model && u.Provider == core.ProviderOfModel(r.model) && u.Model == b.model && u.Model == x.pickModel && u.Model == a.model
}

// Script the replacement, without enabling a resolver. Exercise the first turn,
// a second caller replaying its thread, and another device sharing the first key.
func TestNativeRouteIdentityOnLocalReplacement(t *testing.T) {
	for _, tc := range []struct{ provider, path, body, source, target, account string }{
		{"claude", messages, mainClaude, "claude-fable-5-2", contractModel, "A"},
		{"codex", responses, mainCodex, "gpt-6.3-astra", contractCodexModel, "X"},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			// Hold the first answer until the other principal has been served.
			started, release := make(chan struct{}), make(chan struct{})
			hold := func(w http.ResponseWriter, r *http.Request) {
				close(started)
				select {
				case <-release:
					answer(w, r)
				case <-r.Context().Done():
				}
			}
			s := startContractService(t, 0, map[string][]upstreamReply{tc.account: {hold}})
			hooks := traceIdentity(t, &pluginapi.ModelRouteResponse{Handled: true, TargetKind: pluginapi.ModelRouteTargetProvider, Target: tc.provider, TargetModel: tc.target})
			keys := []string{contractKey, secondContractKey, contractKey}
			body := strings.Replace(tc.body, tc.target, tc.source, 1)
			done := make(chan error, 1)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			go func() { done <- postIdentity(ctx, s.url+tc.path, body, nativeHeaders(tc.path, contractKey)) }()
			select {
			case <-started:
			case err := <-done:
				t.Fatalf("first request ended before the upstream hold: %v", err)
			}
			sendIdentity(t, s, tc.path, body, nativeHeaders(tc.path, secondContractKey), false)
			if s.records(t, 1)[0].scope != session.CallerScope(secondContractKey) {
				t.Fatal("unanswered request took another caller's success")
			}
			close(release)
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			sendIdentity(t, s, tc.path, body, nativeHeaders(tc.path, contractKey), false)
			turns := hooks.observed(t, s, len(keys))
			for i, x := range turns {
				x.check(t, keys[i], tc.path, tc.provider+":same", "", tc.source, tc.target)
				if !x.correlated() {
					t.Fatal("missing attribution on a scripted main turn")
				}
			}
			first, other, shared := turns[0], turns[1], turns[2]
			if first.route.scope == other.route.scope || first.route.scope != shared.route.scope || first.before.trace == shared.before.trace {
				t.Fatal("wrong scope separation or reused HTTP trace")
			}
		})
	}
}

// Deliberately omit the access middleware, even with the same raw headers.
func TestNativeRouteIdentityMissingScope(t *testing.T) {
	for _, tc := range []struct{ path, body, session string }{
		{messages, mainClaude, "claude:same"},
		{responses, mainCodex, "codex:same"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			p := newContractProxy(t, contractSetup{})
			hooks := new(identityHooks)
			p.messages.SetModelRouterHost(hooks)
			p.messages.SetPluginHost(hooks)
			w := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(w)
			c.Request = httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
			c.Request.Header = nativeHeaders(tc.path, contractKey)
			if tc.path == messages {
				p.messages.ClaudeMessages(c)
			} else {
				p.responses.Responses(c)
			}
			picks := p.scheduler.requests()
			hooks.mu.Lock()
			defer hooks.mu.Unlock()
			if w.Code != http.StatusOK || len(hooks.routes) != 1 || len(hooks.before) != 1 || len(picks) != 1 ||
				hooks.routes[0].id != tc.session || hooks.routes[0].scope != "" || hooks.before[0].scope != "" ||
				metadataText(picks[0].Options.Metadata, "caller_scope") != "" || hooks.routes[0].mainHTTP() ||
				hooks.routes[0].identity.Main() || hooks.before[0].identity.Reason != core.ReasonNoScope {
				t.Fatal("expected a native session without accepted scope or automatic replacement eligibility")
			}
		})
	}
}
