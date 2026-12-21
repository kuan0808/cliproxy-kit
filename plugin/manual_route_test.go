package main

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// Drive the resource handler, including its real client check and session header check.
// Keep the wire reply for the mounted band in scripts/test_manual_routes.py.
func manualRead(t *testing.T, key string, cmd any, status int) json.RawMessage {
	t.Helper()
	h := http.Header{"X-Band-Session": {"s1"}, "X-Band-Model": {"claude-opus-5-5"}}
	h.Set("Authorization", "Bearer "+key)
	if cmd != nil {
		raw, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		h.Set("X-Band-Command", strings.ReplaceAll(url.QueryEscape(string(raw)), "+", "%20"))
	}
	code, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil)
	if code != status {
		t.Fatalf("band status %d, want %d: %s", code, status, body)
	}
	return body
}

func manualCall[T any](t *testing.T, method string, req any) T {
	t.Helper()
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	out, err := handleMethod(method, raw)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		OK     bool
		Result T
	}
	if err := json.Unmarshal(out, &env); err != nil || !env.OK {
		t.Fatalf("%s: %s", method, out)
	}
	return env.Result
}

// Check both decisions. The router can decline an oversized request, but only
// interception prevents it from reaching the original provider instead.
func manualRequest(t *testing.T, session, model, body, wantTarget, stop string) {
	t.Helper()
	h := http.Header{"X-Claude-Code-Session-Id": {session}}
	route := manualCall[pluginapi.ModelRouteResponse](t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{
		SourceFormat: "claude", Metadata: map[string]any{"request_path": "/v1/messages", "caller_scope": cliproxysession.CallerScope("owner")}, RequestedModel: model, Headers: h, Body: []byte(body), AvailableProviders: []string{"claude", "codex"},
	})
	actual := model
	if route.Handled {
		actual = route.TargetModel
	}
	if route.Handled != (wantTarget != "") || route.TargetModel != wantTarget || (route.Handled && route.Target != "codex") {
		t.Fatalf("request for %s: route %+v, want %q", model, route, wantTarget)
	}
	result := manualCall[pluginapi.RequestInterceptResponse](t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{
		CallerScope: cliproxysession.CallerScope("owner"), Metadata: map[string]any{"request_path": "/v1/messages"}, SourceFormat: "claude", Model: actual, RequestedModel: model, Headers: h, Body: []byte(body),
	})
	if result.Terminate != (stop != "") || (result.Terminate && (result.StatusCode != 400 || !strings.Contains(string(result.ResponseBody), stop))) {
		t.Fatalf("request for %s: termination %t, body %s, want %q", model, result.Terminate, result.ResponseBody, stop)
	}
}

func manualWeek(t *testing.T, now time.Time, id, provider string, remaining float64) {
	t.Helper()
	reset := now.Add(time.Hour)
	state.Import(core.Persisted{SchemaVersion: core.SchemaVersion, Accounts: map[string]core.SavedAccount{
		id: {
			Provider: provider,
			Windows: map[string]core.Window{
				core.KindWeekly: {Remaining: remaining, ResetAt: reset, ObservedAt: now, Source: "poll"},
			},
			Absent: []string{core.KindFiveHour},
		},
	}})
	week := state.Export().Accounts[id].Windows[core.KindWeekly]
	if _, present, absent := state.FiveHour(id); present || !absent || week.Remaining != remaining || !week.ResetAt.Equal(reset) {
		t.Fatalf("invalid %s weekly reading: %+v, 5h present=%t absent=%t", provider, week, present, absent)
	}
}

func TestManualRouteGuards(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	saved := state
	defer func() { state = saved }()
	state = core.New("boot", nil)
	now := time.Now()
	state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "codex"}})
	manualWeek(t, now, "a", "claude", 0)
	acceptKey("owner")
	const source = "claude-opus-5-5"
	const main = `{"tools":[{"name":"Read"}]}`
	manualRequest(t, "s1", source, main, "", "")
	cmd := map[string]string{
		"command_id": "no-owner", "session": "s1", "boot_id": "boot",
		"created_at": now.UTC().Format("2006-01-02T15:04:05.000Z"),
		"action":     "route", "provider": "codex", "model": "gpt-6.1-sol",
	}
	manualRead(t, "owner", cmd, 200)
	if got := state.Build(); len(got.Acks) != 1 || got.Acks[0].Status != "rejected" || got.Sessions["s1"].Route != nil {
		t.Fatalf("accepted without an owner: %+v", got)
	}
	state.Observe(core.Usage{SessionID: "claude:s1", AuthID: "a", Provider: "claude", Model: source, ClientKey: "owner", RequestedAt: time.Now()})
	cmd["command_id"], cmd["session"] = "wrong-header", "other"
	manualRead(t, "owner", cmd, 200)
	if len(state.Build().Acks) != 1 {
		t.Fatal("processed a command for another session")
	}
	cmd["command_id"], cmd["session"], cmd["action"] = "forged", "s1", "approve"
	manualRead(t, "owner", cmd, 200)
	if got := state.Build(); len(got.Acks) != 2 || got.Acks[1].Status != "rejected" {
		t.Fatalf("unexpected acknowledgement: %+v", got.Acks)
	}
	manualRequest(t, "s1", source, main, "", "")
}

// The fake host answers live registry checks as well as the initial read.
func manualRegistry(t *testing.T, rows []core.Registered) {
	t.Helper()
	prev := callHost
	t.Cleanup(func() { callHost = prev })
	callHost = func(method string, payload any) (json.RawMessage, error) {
		if method != pluginabi.MethodHostAuthModels {
			return prev(method, payload)
		}
		var result pluginapi.HostAuthModelsResponse
		for _, r := range rows {
			result.Credentials = append(result.Credentials, pluginapi.HostAuthModels{ID: r.ID, Provider: r.Provider, Models: r.Models})
		}
		return json.Marshal(result)
	}
	readServed()
}

func manualOwner(now time.Time, model string) {
	scope := cliproxysession.CallerScope("owner")
	state.Intercept(core.InterceptInput{Session: "s1", TraceID: "success", Format: "claude", Model: model, RequestedModel: model, Tools: 1, Identity: core.RouteIdentity{Scope: scope, Root: "claude:s1", Protocol: "claude", Purpose: core.PurposeMain}})
	state.Observe(core.Usage{SessionID: "claude:s1", TraceID: "success", Scope: scope, AuthID: "a", Provider: "claude", Model: model, ClientKey: "owner", RequestedAt: now, Input: 119990, Output: 10})
}

func TestManualRoutes(t *testing.T) {
	for _, entry := range []string{"alert", "menu"} {
		t.Run(entry, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			saved := state
			defer func() { state = saved }()
			now := time.Date(2026, 10, 4, 12, 0, 0, 0, time.UTC)
			state = core.New("boot", func() time.Time { return now })
			const source = "claude-opus-5-5"
			target, remaining := "gpt-6.1-sol", 0.5
			if entry == "alert" {
				target, remaining = "gpt-5-sol", 0
			}
			load(t, "policy: {}")
			state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "codex"}})
			manualWeek(t, now, "a", "claude", remaining)
			manualWeek(t, now, "b", "codex", 0.7)
			// The registry can check a mapped fallback. It cannot reconstruct the band's menu.
			manualRegistry(t, []core.Registered{{ID: "a", Provider: "claude", Models: []string{source}}, {ID: "b", Provider: "codex", Models: []string{"gpt-5-sol", "gpt-6.1-sol", "gpt-9-forged"}}})
			manualOwner(now, source)
			const history = `{"tools":[{"name":"Read"}],"messages":[{"role":"user","content":"first"},{"role":"assistant","content":"reply"},{"role":"user","content":"next"}]}`
			manualRequest(t, "s1", source, history, "", "")
			if v := state.Build().Sessions["s1"]; v.Fallback != nil || v.Route != nil {
				t.Fatalf("policy alone created a choice: %+v", v)
			}
			if entry == "alert" {
				load(t, keptYAML)
			}
			manualRequest(t, "s1", source, history, "", "")
			before := manualRead(t, "owner", nil, 200)
			settings := state.Config()
			settings.ReplacementOrder["claude:claude-haiku*"] = []policy.Target{{Provider: "codex", Model: "gpt-9-forged", Mode: "ask"}}
			state.SetConfig(settings)
			edited := manualRead(t, "owner", nil, 200)
			var snap core.Snapshot
			if err := json.Unmarshal(before, &snap); err != nil || snap.Sessions["s1"] == nil {
				t.Fatalf("missing session: %s", before)
			}
			v := snap.Sessions["s1"]
			if v.Route != nil || (entry == "menu" && v.Fallback != nil) ||
				(entry == "alert" && (v.Fallback == nil || v.Fallback.Provider != "codex" || v.Fallback.Model != target)) {
				t.Fatalf("before use: %+v", v)
			}
			created := now.Format("2006-01-02T15:04:05.000Z")
			cmd := map[string]any{
				"command_id": "use", "session": "s1", "boot_id": "boot", "created_at": created,
				"action": "route", "provider": "codex", "model": target,
			}
			if entry == "alert" {
				cmd["action"], cmd["episode"], cmd["source"], cmd["generation"] = "use", v.Fallback.Episode, source, v.Generation
			}
			manualRead(t, "unknown", cmd, 401)
			stale := maps.Clone(cmd)
			stale["boot_id"], stale["command_id"] = "previous", "stale"
			refusal := manualRead(t, "owner", stale, 200)
			var refused core.Snapshot
			if json.Unmarshal(refusal, &refused) != nil || len(refused.Acks) != 1 || refused.Acks[0].CommandID != "stale" || refused.Acks[0].Status != "rejected" || refused.Sessions["s1"].Route != nil {
				t.Fatalf("stale command: %s", refusal)
			}
			after := manualRead(t, "owner", cmd, 200)
			var routed core.Snapshot
			if err := json.Unmarshal(after, &routed); err != nil || len(routed.Acks) == 0 || routed.Acks[len(routed.Acks)-1].CommandID != "use" || routed.Acks[len(routed.Acks)-1].Status != "applied" {
				t.Fatalf("route: %s", after)
			}
			r := routed.Sessions["s1"].Route
			if r == nil || r.Auto || r.From != "" || r.Provider != "codex" || r.Model != target {
				t.Fatalf("expected a manual route for the entire session: %+v", r)
			}
			manualRequest(t, "s1", source, `{"thread":{"type":"continue"}}`, target, "thread_unsupported_request")
			manualRequest(t, "s1", source, history, target, "")
			manualRequest(t, "s1", "claude-haiku-4-5", `{"messages":[{"role":"user","content":"title"}]}`, target, "")
			manualRequest(t, "other", source, history, "", "")
			manualRequest(t, "", source, history, "", "")
			// Last turn was 120,000 tokens. With 152,000 reserved it fits exactly.
			manualRequest(t, "s1", source, `{"tools":[{}],"max_tokens":152000}`, target, "")
			manualRequest(t, "s1", source, `{"tools":[{}],"max_tokens":152001}`, "", "conversation too long")
			// Without max_tokens, 240,000 + 32,000 fits. One image counts
			// as 1,600, excluding the encoded data and its JSON quotes.
			const image = `{"tools":[{}],"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","data":"AAAA"}}]}]}`
			exact := image + strings.Repeat(" ", 715200+6-len(image))
			manualRequest(t, "s1", source, exact, target, "")
			manualRequest(t, "s1", source, exact+"   ", "", "conversation too long")
			manualRequest(t, "s1", source, history, target, "")
			end := manualRead(t, "owner", map[string]string{
				"command_id": "back", "session": "s1", "boot_id": "boot", "created_at": created,
				"action": "unroute",
			}, 200)
			if got := state.Build(); got.Sessions["s1"].Route != nil || len(got.Acks) == 0 || got.Acks[len(got.Acks)-1].CommandID != "back" || got.Acks[len(got.Acks)-1].Status != "applied" {
				t.Fatal("Back left the session routed")
			}
			manualRequest(t, "s1", source, history, "", "")
			state.Observe(core.Usage{ClientKey: "other", RequestedAt: now})
			var other core.Snapshot
			if json.Unmarshal(manualRead(t, "other", cmd, 200), &other) != nil || len(other.Sessions) != 0 || len(other.Acks) != 0 && (len(other.Acks) != 1 || other.Acks[0].Reason != core.OwnedNotOwned) {
				t.Fatal("another key could read the session or its acknowledgements")
			}
			if got := state.Build(); entry == "menu" && (len(got.Acks) != 4 || got.Acks[3].Status != "rejected") || got.Sessions["s1"].Route != nil {
				t.Fatal("another key replayed the route")
			}
			manualRequest(t, "s1", source, history, "", "")
			if os.Getenv("QUOTA_TEST_BAND_REPLIES") == "1" {
				t.Logf("manual %s [%s,%s,%s,%s,%s]", entry, before, edited, refusal, after, end)
			}
			if entry == "alert" {
				manualRead(t, "owner", cmd, 200)
				manualRequest(t, "s1", source, history, "", "")
				return
			}
			cmd["command_id"] = "another-use"
			manualRead(t, "owner", cmd, 200)
			now = now.Add(30 * 24 * time.Hour)
			state.Sweep()
			manualRequest(t, "s1", source, history, target, "")
			now = now.Add(30*24*time.Hour + time.Second)
			state.Sweep()
			manualRequest(t, "s1", source, history, "", "")
		})
	}
}
