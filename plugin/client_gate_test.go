package main

// Ticket 40's client gate: gate 29's one fixture (TestOneFixtureEveryReaderAgrees) read through
// every client surface. Two Claude accounts with B listed first, a Codex account and a Gemini API
// key; a third Claude account whose usage read fails joins later; one session the key owns. The
// file holds the policy before the proxy loads it (an activation not run yet), then it is loaded,
// then gate 29's four stages run, then every Claude account rests. At each stage the band's /band,
// the session resource quota-session and Codex's footer read, and quota-pool's /pool and /pool-v2
// are asked as each client asks them: the band and the session read show the same accounts, order,
// reasons, account and stop; quota-pool's two schemas rank alike and put the real pick first; the
// unknown account reads unknown everywhere; no Google account is controlled; no stop is qualified.
// With QP_CLIENT_GATE_CLIENTS the real client commands also run against the plugin over loopback,
// and QP_PARITY_OUT receives every answer, for scripts/test_client_gate.py. Every account, seat,
// key and figure is made up.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// clientGateSession is the session the key owns, as the band names it (claude:bound to the rest).
const clientGateSession = "bound"

// clientGateOwnTurn is a main turn of the key's own session on model, carried as the host carries
// it: routed, intercepted with the key's caller scope, picked among offered and served.
func clientGateOwnTurn(t *testing.T, n int, model string, offered ...string) string {
	t.Helper()
	headers := http.Header{"X-Claude-Code-Session-Id": {clientGateSession}}
	turn := `{"model":"` + model + `","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"demo","input_schema":{"type":"object"}}]}`
	meta := map[string]any{"request_path": "/v1/messages", "caller_scope": parityScope, "requested_model": model}
	trace := fmt.Sprintf("gate-%d", n)
	parityCall(t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{SourceFormat: "claude", RequestedModel: model,
		AvailableProviders: []string{"claude", "codex"}, Headers: headers, Body: []byte(turn), Metadata: meta})
	parityCall(t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{RequestID: trace, TraceID: trace,
		SourceFormat: "claude", Model: model, RequestedModel: model, Headers: headers, Body: []byte(turn), CallerScope: parityScope, Metadata: meta})
	served := parityPick(t, &parityRecord{}, "own pick", "claude", model, "claude:"+clientGateSession, offered...)
	parityCall(t, pluginabi.MethodUsageHandle, pluginapi.UsageRecord{RequestID: trace, TraceID: trace, Provider: "claude",
		Model: model, APIKey: parityKey, IsNativeKey: true, SessionID: "claude:" + clientGateSession, AuthID: served, RequestedAt: time.Now()})
	return served
}

// clientGateRead asks a client resource as its client asks it, with the key.
func clientGateRead(t *testing.T, rec *parityRecord, name, path string, h http.Header, query url.Values) gjson.Result {
	t.Helper()
	h.Set("Authorization", "Bearer "+parityKey)
	status, body := resourceGetQuiet(path, h, query)
	rec.put(name, parityReply(status, body))
	if status != http.StatusOK {
		t.Fatalf("%s: %d %s", name, status, body)
	}
	return gjson.ParseBytes(body)
}

// clientGateRows is each account of a provider's list as label:reason, in the list's order.
func clientGateRows(list gjson.Result) []string {
	rows := list.Array()
	slices.SortStableFunc(rows, func(p, q gjson.Result) int { return int(p.Get("order").Int() - q.Get("order").Int()) })
	var out []string
	for _, r := range rows {
		out = append(out, r.Get("label").Str+":"+r.Get("reason").Str)
	}
	return out
}

func TestClientGate(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	resetNamed()
	rec := &parityRecord{}
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		const a, b, c, x, g = "claude-one.json", "claude-two.json", "claude-three.json", "codex-astra.json", "gemini-key.json"
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: a, AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: b, AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
			{ID: x, AuthIndex: "3", Provider: "codex", Email: "xia@example.com"},
			{ID: g, AuthIndex: "5", Provider: "gemini"},
		}
		unread := func() (int, string) { return http.StatusInternalServerError, `{"error":"made up"}` }
		h.usage = map[string]func() (int, string){x: usageOK("codex", ""), c: unread, g: unread}
		login := madeUpLogin(h)
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method != pluginabi.MethodHostAuthModels {
				return login(method, payload)
			}
			var answer pluginapi.HostAuthModelsResponse
			for _, f := range h.files {
				models := map[string][]string{"claude": {fableModel, contractModel}, "codex": {"gpt-6.3-astra"}, "gemini": {"gemini-pro"}}[f.Provider]
				answer.Credentials = append(answer.Credentials, pluginapi.HostAuthModels{ID: f.ID, AuthIndex: f.AuthIndex, Provider: f.Provider, Models: models})
			}
			return json.Marshal(answer)
		}
		read := func() {
			time.Sleep(2 * time.Minute)
			pollOnce(t.Context(), 0, false)
			readServed()
			appendLines(state.TakeLog())
		}
		state.Observe(core.Usage{Provider: "gemini", Model: "gemini-pro", AuthID: g, SessionID: "gemini:made-up", RequestedAt: time.Now()})

		// The four flat settings' fallback, as a 0.4.1 user runs it, with Fable used up on both.
		paritySettings(t, "fallback_map: {claude-fable: "+contractModel+"}\n")
		acceptKey(parityKey)
		h.usage[a], h.usage[b] = gateUsage(60, 30, 100, 24*time.Hour), gateUsage(60, 30, 100, 3*24*time.Hour)
		read()
		offered := []string{a, b}
		turns := 0
		refs := map[string]string{}
		for _, r := range state.BuildForModel("claude", contractModel, "").Serving.Rows {
			refs[r.ID] = r.Reference
		}
		draft := fmt.Sprintf(`{"version":1,"account_order":{"claude":{"by":"listed","accounts":[%q,%q]}},`+
			`"fallback_map":{"claude:claude-fable*":[{"provider":"claude","model":%q,"mode":"auto"},{"provider":"codex","model":"gpt-6.3-astra","mode":"ask"}]}}`,
			refs[b], refs[a], contractModel)

		clients := os.Getenv("QP_CLIENT_GATE_CLIENTS")
		// own is a main turn of the owned session, as a user at work sends one before each stage.
		var served string
		own := func() {
			turns++
			served = clientGateOwnTurn(t, turns, contractModel, offered...)
		}
		// stage asks every client resource for the stage's model (the band and the session read for
		// the owned session) and holds them to each other; pick is the real pick of a new session,
		// "" where none is asked.
		stage := func(name, model, pick string) {
			rec.put(name+" mode", state.Config().Policy.Mode)
			rec.put(name+" served", served)
			band := clientGateRead(t, rec, name+" band", "/v0/resource/plugins/quota-pilot/band",
				http.Header{"X-Band-Session": {clientGateSession}, "X-Band-Model": {model}}, nil)
			session := clientGateRead(t, rec, name+" session", "/v0/resource/plugins/quota-pilot/session",
				http.Header{"X-Quota-Session": {"claude:" + clientGateSession}}, nil)
			pool := clientGateRead(t, rec, name+" pool", "/v0/resource/plugins/quota-pilot/pool", http.Header{}, url.Values{"model": {model}, "floor": {"25"}})
			v2 := clientGateRead(t, rec, name+" pool-v2", "/v0/resource/plugins/quota-pilot/pool-v2", http.Header{},
				url.Values{"model": {model}, "window": {"7d"}, "floor": {"25"}})
			if clients != "" {
				got := &parityRecord{}
				rehearsalClients(t, got, strings.ReplaceAll(clients, "{model}", model))
				for _, n := range got.names {
					rec.put(name+" "+n, got.got[n])
				}
			}

			// The band and the session read: the same Claude accounts in the same order with the
			// same reasons, the same account for the session, the same stop.
			bandRows, sessionRows := clientGateRows(band.Get("providers.claude.credentials")), clientGateRows(session.Get("pool.claude.credentials"))
			bound := band.Get("sessions." + clientGateSession + ".auth_id").Str
			if len(bandRows) == 0 || !slices.Equal(bandRows, sessionRows) || bound == "" || session.Get("session.auth_id").Str != bound ||
				state.FromOpaque(bound) != served || band.Get("stop").Raw != session.Get("stop").Raw {
				t.Errorf("%s: band %v on %s stop %s; session read %v on %s stop %s; served %s", name, bandRows, bound, band.Get("stop").Raw,
					sessionRows, session.Get("session.auth_id").Str, session.Get("stop").Raw, served)
			}
			// quota-pool's two schemas rank the model's accounts alike and put the real pick first.
			var v1Order, v2Order []string
			for _, r := range pool.Get("models.0.rows").Array() {
				v1Order = append(v1Order, r.Get("account").Str)
			}
			rows := v2.Get("models.0.rows").Array()
			slices.SortStableFunc(rows, func(p, q gjson.Result) int { return int(p.Get("order").Int() - q.Get("order").Int()) })
			for _, r := range rows {
				v2Order = append(v2Order, r.Get("account").Str)
			}
			if len(v1Order) == 0 || !slices.Equal(v1Order, v2Order) || (pick != "" && state.FromOpaque(v1Order[0]) != pick) {
				t.Errorf("%s: quota-pool schema 1 ranks %v, schema 2 %v, the pick is %s", name, v1Order, v2Order, pick)
			}
			// The account whose read fails is unknown in every reader, never ready or counted.
			listed := 0
			for _, r := range pool.Get("models.0.rows").Array() {
				if state.FromOpaque(r.Get("account").Str) == c {
					listed++
					if r.Get("weekly_read").Bool() || r.Get("weekly_left").Type != gjson.Null {
						t.Errorf("%s: schema 1 reads the unknown account: %s", name, r.Raw)
					}
				}
			}
			for _, r := range rows {
				code := r.Get("reason_code").Str
				if state.FromOpaque(r.Get("account").Str) == c && (code != core.RankUnknown && code != core.RankResting || r.Get("reading.status").Str != "unknown") {
					t.Errorf("%s: schema 2 reads the unknown account: %s", name, r.Raw)
				}
			}
			for _, list := range [][]string{bandRows, sessionRows} {
				for _, r := range list {
					if strings.HasPrefix(r, "c•••:") && r != "c•••:quota unknown" && !strings.HasPrefix(r, "c•••:resting") {
						t.Errorf("%s: a client list reads the unknown account as %s", name, r)
					}
				}
			}
			if joined := slices.Contains(offered, c); joined != (listed == 1) {
				t.Errorf("%s: schema 1 lists the unknown account %d times", name, listed)
			}
			// No Google account is the band's or the session's to act on, and none is pooled.
			if band.Get("providers.gemini").Exists() || session.Get("pool.gemini").Exists() || v2.Get("models.0.providers").Raw != `["claude"]` ||
				pool.Get("models.0.providers").Raw != `["claude"]` {
				t.Errorf("%s: Google in the band %s, the session %s or the pool %s %s", name, band.Get("providers.gemini").Raw,
					session.Get("pool.gemini").Raw, pool.Get("models.0.providers").Raw, v2.Get("models.0.providers").Raw)
			}
			for _, doc := range []gjson.Result{band, session} {
				if doc.Get("stop.qualified").Bool() {
					t.Errorf("%s: a qualified stop: %s", name, doc.Get("stop").Raw)
				}
			}
		}

		// The file holds the policy, but the proxy has not loaded it yet: everything still runs the
		// flat fallback, a header-only first turn included, and the band reads no transfer mode.
		if got := gateRoute(t, "pending", false); got != contractModel {
			t.Errorf("before activation a header-only Fable turn routes to %q, want the flat map's %s", got, contractModel)
		}
		own()
		stage("pending", contractModel, "")
		if state.Config().Policy.Mode == "policy" {
			t.Errorf("the policy ran before the proxy loaded it")
		}

		settings, _ := json.Marshal(map[string]any{"config_yaml": []byte("policy: " + draft + "\n")})
		if err := configure(settings); err != nil || state.Config().Policy.Mode != "policy" {
			t.Fatalf("the policy did not load: %v %+v", err, state.Config().Policy)
		}
		if got := gateRoute(t, "activated", false); got != "" {
			t.Errorf("after activation a header-only Fable turn routes to %q", got)
		}
		if got := gateRoute(t, "activated-scoped", true); got != contractModel {
			t.Errorf("after activation a scoped Fable turn routes to %q, want %s", got, contractModel)
		}
		own()
		stage("activated", contractModel, "")

		// A third Claude account joins the proxy's list; its usage read fails, so its quota stays
		// unknown at every stage after.
		h.files = append(h.files, pluginapi.HostAuthFileEntry{ID: c, AuthIndex: "4", Provider: "claude", Email: "cid@example.com"})
		offered = []string{a, b, c}
		for _, step := range []struct {
			name           string
			usageA, usageB func() (int, string)
			model, pick    string
		}{
			// Fable read used up on both still is: a week read as used up counts as left again only
			// once a second read confirms it, so the unknown account comes first.
			{"B listed before A", gateUsage(60, 30, 20, 24*time.Hour), gateUsage(60, 30, 20, 3*24*time.Hour), fableModel, c},
			{"B low", gateUsage(60, 30, 20, 24*time.Hour), gateUsage(10, 30, 20, 3*24*time.Hour), fableModel, a},
			{"Fable used up on both", gateUsage(60, 30, 100, 24*time.Hour), gateUsage(10, 30, 100, 3*24*time.Hour), contractModel, a},
			{"both used up", gateUsage(60, 100, 100, 24*time.Hour), gateUsage(10, 100, 100, 3*24*time.Hour), fableModel, c},
		} {
			h.usage[a], h.usage[b] = step.usageA, step.usageB
			read()
			own()
			picked := gatePick(t, "new-"+step.name, step.model, offered...)
			rec.put(step.name+" pick", picked)
			if picked != step.pick {
				t.Errorf("%s: a new session gets %s, want %s", step.name, picked, step.pick)
			}
			stage(step.name, step.model, picked)
		}

		// Every Claude account rests after two server failures each, its quota read again first:
		// no path is qualified to stop a new session, so the original order still picks one and
		// every reader says so, and says it the same.
		h.usage[a], h.usage[b] = gateUsage(60, 30, 20, 24*time.Hour), gateUsage(60, 30, 20, 3*24*time.Hour)
		read()
		read()
		own()
		now := time.Now()
		for _, id := range offered {
			for _, ago := range []time.Duration{90 * time.Second, 60 * time.Second} {
				state.Observe(core.Usage{Provider: "claude", Model: contractModel, SessionID: "claude:other", AuthID: id,
					RequestedAt: now.Add(-ago), Failed: true, StatusCode: 529, Latency: time.Second})
			}
		}
		picked := gatePick(t, "new-resting", contractModel, offered...)
		rec.put("every account resting pick", picked)
		stage("every account resting", contractModel, picked)
		fresh := clientGateRead(t, rec, "every account resting band new session", "/v0/resource/plugins/quota-pilot/band",
			http.Header{"X-Band-Session": {"new-resting"}, "X-Band-Model": {contractModel}}, nil)
		if picked == "" || fresh.Get("stop.code").Str != core.StopAllResting || fresh.Get("stop.qualified").Bool() {
			t.Errorf("every account resting: a new session gets %q with stop %s", picked, fresh.Get("stop").Raw)
		}
	})
	parityWrite(t, rec)
}
