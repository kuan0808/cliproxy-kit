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
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// Drive the resource handler, including its real client check and session header check.
// Keep the wire reply for the mounted band in scripts/test_manual_routes.py.
func manualRead(t *testing.T, key string, cmd map[string]string, status int) json.RawMessage {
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
		RequestedModel: model, Headers: h, Body: []byte(body), AvailableProviders: []string{"claude", "codex"},
	})
	actual := model
	if route.Handled {
		actual = route.TargetModel
	}
	if route.Handled != (wantTarget != "") || route.TargetModel != wantTarget || (route.Handled && route.Target != "codex") {
		t.Fatalf("request for %s: route %+v, want %q", model, route, wantTarget)
	}
	result := manualCall[pluginapi.RequestInterceptResponse](t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{
		SourceFormat: "claude", Model: actual, RequestedModel: model, Headers: h, Body: []byte(body),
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
			// A policy-shaped addition has no authority, even for a model the menu lists.
			settings := `policy:
  version: 1
  transfer: {mode: suggest, remind_below_percent: 50}
  fallback_map:
    claude:claude-opus-5-5:
      - {provider: codex, model: gpt-9-forged, mode: auto}
      - {provider: codex, model: gpt-6.1-sol, mode: ask}
`
			if entry == "alert" {
				target, remaining = "gpt-5-sol", 0
			}
			// QUOTA_TEST_MANUAL_SETTINGS=legacy runs an unconverted installation instead: no policy, and
			// the flat map saved through the plugin's settings as the panel saves it.
			legacy := os.Getenv("QUOTA_TEST_MANUAL_SETTINGS") == "legacy"
			setRules := func(rules map[string]string) {
				if !legacy {
					state.SetConfig(core.Config{FallbackMap: rules})
					return
				}
				flat, _ := json.Marshal(rules)
				raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte("fallback_map: " + string(flat) + "\n")})
				if err := configure(raw); err != nil {
					t.Fatal(err)
				}
			}
			if legacy {
				settings = ""
			}
			raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte(settings)})
			if err := configure(raw); err != nil {
				t.Fatal(err)
			}
			state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "codex"}})
			manualWeek(t, now, "a", "claude", remaining)
			manualWeek(t, now, "b", "codex", 0.7)
			// The registry can check a mapped fallback. It cannot reconstruct the band's menu.
			state.UpdateRegistry([]core.Registered{{ID: "b", Models: []string{"gpt-5-sol", "gpt-9-forged"}}})
			state.Observe(core.Usage{SessionID: "claude:s1", AuthID: "a", Provider: "claude", Model: source, ClientKey: "owner", RequestedAt: now, Input: 119990, Output: 10})
			const history = `{"tools":[{"name":"Read"}],"messages":[{"role":"user","content":"first"},{"role":"assistant","content":"reply"},{"role":"user","content":"next"}]}`
			manualRequest(t, "s1", source, history, "", "")
			if v := state.Build().Sessions["s1"]; v.Fallback != nil || v.Route != nil {
				t.Fatalf("policy alone created a choice: %+v", v)
			}
			rules := map[string]string{}
			if entry == "alert" {
				rules["claude"] = "codex:gpt-5-sol"
			}
			setRules(rules)
			manualRequest(t, "s1", source, history, "", "")
			before := manualRead(t, "owner", nil, 200)
			editedRules := maps.Clone(rules)
			editedRules["claude-haiku"] = "codex:gpt-9-forged"
			setRules(editedRules)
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
			cmd := map[string]string{
				"command_id": "use", "session": "s1", "boot_id": "boot", "created_at": created,
				"action": "route", "provider": "codex", "model": target,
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
			if err := json.Unmarshal(after, &routed); err != nil || len(routed.Acks) != 2 || routed.Acks[1].CommandID != "use" || routed.Acks[1].Status != "applied" {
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
			if got := state.Build(); got.Sessions["s1"].Route != nil || len(got.Acks) != 3 || got.Acks[2].CommandID != "back" || got.Acks[2].Status != "applied" {
				t.Fatal("Back left the session routed")
			}
			manualRequest(t, "s1", source, history, "", "")
			state.Observe(core.Usage{ClientKey: "other", RequestedAt: now})
			var other core.Snapshot
			if json.Unmarshal(manualRead(t, "other", cmd, 200), &other) != nil || len(other.Sessions) != 0 || len(other.Acks) != 0 {
				t.Fatal("another key could read the session or its acknowledgements")
			}
			if got := state.Build(); len(got.Acks) != 4 || got.Acks[3].Status != "rejected" || got.Sessions["s1"].Route != nil {
				t.Fatal("another key replayed the route")
			}
			manualRequest(t, "s1", source, history, "", "")
			if os.Getenv("QUOTA_TEST_BAND_REPLIES") == "1" {
				t.Logf("manual %s [%s,%s,%s,%s,%s]", entry, before, edited, refusal, after, end)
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
