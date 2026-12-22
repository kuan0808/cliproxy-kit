package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// Gemini stays at observation (ticket 38): no Google control is verified, so none runs, and the
// manual route cannot open a new crossing to a Google product. Every key, session and
// model here is made up.

// geminiRouteState is a Claude session the owner's key ran, with a used-up Claude account, a
// Codex account and a Gemini API key the proxy holds, under settings (plugin YAML, "" for none).
func geminiRouteState(t *testing.T, now time.Time, settings string) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	saved := state
	t.Cleanup(func() { state = saved })
	state = core.New("boot", func() time.Time { return now })
	raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte(settings)})
	if err := configure(raw); err != nil || state.Config().Policy.Rejection != nil {
		t.Fatalf("the settings were not adopted: %v %+v", err, state.Config().Policy.Rejection)
	}
	state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "codex"},
		{ID: "gemini-key-1", Index: "g1", Provider: "gemini", ProjectID: "made-up-project"}})
	state.UpdateRegistry([]core.Registered{{ID: "b", Models: []string{"gpt-6.1-sol"}},
		{ID: "gemini-key-1", Provider: "gemini", Models: []string{"gemini-pro"}}})
	manualWeek(t, now, "a", "claude", 0)
	manualWeek(t, now, "b", "codex", 0.7)
	acceptKey("owner")
	state.Observe(core.Usage{SessionID: "claude:s1", AuthID: "a", Provider: "claude", Model: "claude-opus-5-5", ClientKey: "owner", RequestedAt: now})
}

// geminiRequest is the next main turn of the session: the model the router sends it to.
func geminiRequest(t *testing.T) string {
	t.Helper()
	route := manualCall[pluginapi.ModelRouteResponse](t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{
		RequestedModel: "claude-opus-5-5", Headers: http.Header{"X-Claude-Code-Session-Id": {"s1"}},
		Body: []byte(`{"tools":[{"name":"Read"}]}`), AvailableProviders: []string{"claude", "codex", "gemini"},
	})
	if route.Handled {
		return route.Target + ":" + route.TargetModel
	}
	return "claude:claude-opus-5-5"
}

// The band's route command, the action both manual entry points send, takes no Google
// product as a destination, under any policy: it is refused in words and the
// session's next turn stays where it was. The same command to Codex still runs, when allowed.
// The compiler takes a Gemini model's name on a Codex step: the band passes over it, as no Codex
// account serves it, and offers the step after it.
func TestAManualRouteCannotOpenAGeminiCrossing(t *testing.T) {
	for name, settings := range map[string]string{
		"policy": `policy:
  transfer: {mode: suggest}
  context_lengths: {gemini-pro: 1000000}
  fallback_map:
    claude:claude-opus-5-5:
      - {provider: codex, model: gemini-pro, mode: ask}
      - {provider: codex, model: gpt-6.1-sol, mode: ask}
`,
	} {
		t.Run(name, func(t *testing.T) {
			now := newTransferFixture(t, settings).now
			state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "codex"},
				{ID: "gemini-key-1", Index: "g1", Provider: "gemini", ProjectID: "made-up-project"}})
			manualRegistry(t, []core.Registered{{ID: "a", Provider: "claude", Models: []string{transferSource}},
				{ID: "b", Provider: "codex", Models: []string{transferMenu}},
				{ID: "gemini-key-1", Provider: "gemini", Models: []string{"gemini-pro"}}})
			if cfg := state.Config(); cfg.Transfer != core.TransferSuggest || len(cfg.ReplacementOrder["claude:claude-opus-5-5"]) != 2 {
				t.Fatalf("the policy is not in force: %+v", cfg)
			}
			if got := geminiRequest(t); got != "claude:claude-opus-5-5" {
				t.Fatalf("the settings alone routed the session to %s", got)
			}
			var snap core.Snapshot
			if err := json.Unmarshal(manualRead(t, "owner", nil, 200), &snap); err != nil || snap.Sessions["s1"] == nil {
				t.Fatalf("no session: %v", err)
			}
			if f := snap.Sessions["s1"].Fallback; f == nil || f.Provider != "codex" || f.Model != "gpt-6.1-sol" {
				t.Fatalf("the band does not offer the Codex step alone: %+v", f)
			}
			cmd := map[string]string{"command_id": "to-gemini", "session": "s1", "boot_id": "boot",
				"created_at": now.Format("2006-01-02T15:04:05.000Z"), "action": "route", "provider": "gemini", "model": "gemini-pro"}
			if err := json.Unmarshal(manualRead(t, "owner", cmd, 200), &snap); err != nil {
				t.Fatal(err)
			}
			ack := snap.Acks[len(snap.Acks)-1]
			if ack.CommandID != "to-gemini" || ack.Status != "rejected" || ack.Reason != "a route to gemini is not verified" {
				t.Fatalf("route to Gemini: %+v", ack)
			}
			if r := snap.Sessions["s1"].Route; r != nil {
				t.Fatalf("a Gemini route started: %+v", r)
			}
			if got := geminiRequest(t); got != "claude:claude-opus-5-5" {
				t.Fatalf("the next turn went to %s", got)
			}
			cmd["command_id"], cmd["provider"], cmd["model"] = "to-codex", "codex", "gpt-6.1-sol"
			if err := json.Unmarshal(manualRead(t, "owner", cmd, 200), &snap); err != nil {
				t.Fatal(err)
			}
			if ack := snap.Acks[len(snap.Acks)-1]; ack.Status != "applied" {
				t.Fatalf("route to Codex: %+v", ack)
			}
			if got := geminiRequest(t); got != "codex:gpt-6.1-sol" {
				t.Fatalf("the Codex route sent the turn to %s", got)
			}
		})
	}
}

// Each Google stand-in the proxy can serve, one missing fact at a time: a Gemini CLI sign-in with no
// email or project carrying one session over several turns, two API keys reporting one shared
// project that both answer 429, an Interactions key with no project and a Vertex sign-in the
// registry has not listed. Every one is counted in usage; none is rested, bound, routed, kept
// across a restart or sent anything, and the client key shows nowhere.
func TestGoogleStandInsAreCountedAndNeverControlled(t *testing.T) {
	attemptHost(t)
	var held []core.CredInfo
	for provider, view := range state.Build().Providers {
		for _, c := range view.Credentials {
			held = append(held, core.CredInfo{ID: c.ID, Index: c.Index, Provider: provider})
		}
	}
	google := map[string]bool{}
	for _, f := range googleFiles {
		google[f.ID] = true
		held = append(held, core.CredInfo{ID: f.ID, Index: f.AuthIndex, Provider: f.Provider, Email: f.Email, ProjectID: f.ProjectID})
	}
	state.UpdateInventory(held)
	var sent []string
	host := callHost
	t.Cleanup(func() { callHost = host })
	callHost = func(method string, payload any) (json.RawMessage, error) {
		raw, _ := json.Marshal(payload)
		sent = append(sent, method+" "+string(raw))
		return host(method, payload)
	}

	at := time.Now().Add(-time.Hour)
	n := 0
	record := func(provider, account, session string, status int) pluginapi.UsageRecord {
		n++
		r := pluginapi.UsageRecord{RequestID: fmt.Sprintf("exec-s%d", n), Provider: provider, Model: "gemini-pro", AuthID: account,
			SessionID: session, RequestedAt: at.Add(time.Duration(n) * time.Minute), Detail: pluginapi.UsageDetail{InputTokens: 10, OutputTokens: 5}}
		if status != 0 {
			r.Failed, r.Failure, r.Detail = true, pluginapi.UsageFailure{StatusCode: status}, pluginapi.UsageDetail{}
		}
		return r
	}
	for range 2 { // the same Gemini CLI session continues
		deliver(t, record("gemini-cli", "gemini-cli-1.json", "gemini:cli-1", 0))
	}
	deliver(t, record("gemini", "gemini-key-1", "gemini:s2", 429))
	deliver(t, record("gemini", "gemini-key-2", "gemini:s2", 429))
	deliver(t, record("gemini-interactions", "interactions-key-1", "gemini:s3", 0))
	deliver(t, record("vertex", "vertex-1.json", "", 0))
	appendLog(state.TakeLog())

	if doc := observedUsage(t, "all", "7d"); doc.Attempts.Total != n || doc.Attempts.Reasons[core.FailRate] != 2 {
		t.Fatalf("usage = %d attempts, failures %v; want %d with 2 rate limits", doc.Attempts.Total, doc.Attempts.Reasons, n)
	}
	// The shared project's 429s rest neither key: the proxy still picks among both.
	got := manualCall[pluginapi.SchedulerPickResponse](t, pluginabi.MethodSchedulerPick, pluginapi.SchedulerPickRequest{
		Provider: "gemini", Providers: []string{"gemini"}, Model: "gemini-pro",
		Candidates: []pluginapi.SchedulerAuthCandidate{{ID: "gemini-key-1", Provider: "gemini"}, {ID: "gemini-key-2", Provider: "gemini"}},
		Options:    pluginapi.SchedulerOptions{Metadata: map[string]any{"canonical_session_id": "gemini:s2"}},
	})
	if got.Handled || got.AuthID != "" {
		t.Fatalf("quota-pilot picked for the shared project: %+v", got)
	}

	// Its client key owns the Gemini CLI session, yet a band command moves it nowhere: Quota Pilot
	// does not know that its tools and conversation carry over.
	created := time.Now().Add(time.Minute).Format("2006-01-02T15:04:05.000Z")
	for i, cmd := range []map[string]string{
		{"action": "route", "provider": "codex", "model": attemptTarget},
		{"action": "switch", "auth_id": "codex-b"},
		{"action": "switch", "auth_id": "gemini-cli-1.json"},
	} {
		cmd["command_id"], cmd["session"], cmd["boot_id"], cmd["created_at"] = fmt.Sprintf("away-%d", i), "gemini:cli-1", "boot", created
		raw, _ := json.Marshal(cmd)
		h := http.Header{"X-Band-Session": {"gemini:cli-1"}, "Authorization": {"Bearer " + attemptKey},
			"X-Band-Command": {url.QueryEscape(string(raw))}}
		var answer core.Snapshot
		if code, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil); code != 200 || json.Unmarshal(body, &answer) != nil || len(answer.Acks) == 0 {
			t.Fatalf("band read = %d %s", code, body)
		}
		if ack := answer.Acks[len(answer.Acks)-1]; ack.CommandID != cmd["command_id"] || ack.Status != "rejected" {
			t.Fatalf("%v on a Gemini CLI session: %+v", cmd, ack)
		}
	}

	// The snapshot shows each Google session where the proxy served it, and nothing more.
	built := state.Build()
	for id, v := range built.Sessions {
		if strings.HasPrefix(id, "gemini:") && (v.AuthID != "" || v.BindingReason != "" || v.Route != nil || v.Fallback != nil) {
			t.Fatalf("%s is bound or routed: %+v", id, v)
		}
	}
	// What is saved for a restart keeps where each Google session was served, as the usage log
	// does, and no binding, route, rest or reading of a Google sign-in.
	saved := state.Export()
	for id, v := range saved.Sessions {
		if strings.HasPrefix(id, "gemini:") && v.LastSwitch != nil {
			t.Fatalf("%s was switched: %+v", id, v)
		}
	}
	again := core.New("boot-2", nil)
	again.Import(saved)
	ranked, _ := json.Marshal(built.Providers)
	kept, _ := json.Marshal([]any{saved.Bindings, saved.Routes, saved.Accounts, saved.Identities})
	restored, _ := json.Marshal(again.Build().Providers)
	for name, doc := range map[string]string{"ranked accounts": string(ranked), "saved controls": string(kept), "restored accounts": string(restored)} {
		for _, id := range []string{"gemini", "interactions-key-1", "vertex-1"} {
			if strings.Contains(doc, `"`+id) {
				t.Fatalf("the %s keep %s", name, id)
			}
		}
	}
	all, _ := json.Marshal([]any{built, saved})
	if strings.Contains(string(all), attemptKey) {
		t.Fatal("the snapshot or the saved state holds the client key")
	}
	for _, call := range sent {
		for id := range google {
			if strings.Contains(call, id) {
				t.Fatalf("quota-pilot sent something about %s: %s", id, call)
			}
		}
	}
}

// geminiTurn is the session's next main turn through the router and the request check: where it
// goes, and the stop the check answers with ("" when it lets the request through).
func geminiTurn(t *testing.T, available ...string) (string, string) {
	t.Helper()
	h := http.Header{"X-Claude-Code-Session-Id": {"s1"}}
	body := []byte(`{"tools":[{"name":"Read"}]}`)
	route := manualCall[pluginapi.ModelRouteResponse](t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{
		RequestedModel: "claude-opus-5-5", Headers: h, Body: body, AvailableProviders: available,
	})
	target, model := "claude", "claude-opus-5-5"
	if route.Handled {
		target, model = route.Target, route.TargetModel
	}
	check := manualCall[pluginapi.RequestInterceptResponse](t, pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{
		SourceFormat: "claude", Model: model, RequestedModel: "claude-opus-5-5", Headers: h, Body: body,
	})
	stop := ""
	if check.Terminate {
		stop = string(check.ResponseBody)
	}
	return target + ":" + model, stop
}

// A saved route to a Google product is dropped when the state is read: the turn goes to the model
// the session asks for, as with no route, and nothing stops it, with defaults or a policy that
// turns routes to another provider off. A saved route to Codex still runs.
func TestASavedGeminiRouteIsDropped(t *testing.T) {
	for name, settings := range map[string]string{"defaults": "", "transfer off": modeSettings("off")} {
		t.Run(name, func(t *testing.T) {
			now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
			geminiRouteState(t, now, settings)
			state.Import(core.Persisted{SchemaVersion: core.SchemaVersion, Routes: map[string]core.Route{
				"claude:s1": {Provider: "gemini", Model: "gemini-pro", At: now.Add(-24 * time.Hour)},
			}})
			if got, stop := geminiTurn(t, "claude", "codex", "gemini"); got != "claude:claude-opus-5-5" || stop != "" {
				t.Fatalf("the saved Gemini route sent the turn to %s, stop %q", got, stop)
			}
			var snap core.Snapshot
			if err := json.Unmarshal(manualRead(t, "owner", nil, 200), &snap); err != nil || snap.Sessions["s1"] == nil {
				t.Fatalf("no session: %v", err)
			}
			if v := snap.Sessions["s1"]; v.Route != nil || v.Model != "claude-opus-5-5" || v.RouteNote != "" {
				t.Fatalf("the band shows route %+v on %s, note %q", v.Route, v.Model, v.RouteNote)
			}
			if _, kept := state.Export().Routes["claude:s1"]; kept {
				t.Fatal("the Gemini route was saved again")
			}
		})
	}
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	geminiRouteState(t, now, "")
	state.Import(core.Persisted{SchemaVersion: core.SchemaVersion, Routes: map[string]core.Route{
		"claude:s1": {Provider: "codex", Model: "gpt-6.1-sol", At: now.Add(-24 * time.Hour)},
	}})
	if got, stop := geminiTurn(t, "claude", "codex", "gemini"); got != "codex:gpt-6.1-sol" || stop != "" {
		t.Fatalf("the saved Codex route sent the turn to %s, stop %q", got, stop)
	}
	if v := state.Build().Sessions["s1"]; v == nil || v.RouteNote != "" {
		t.Fatalf("the saved Codex route is named: %+v", v)
	}
}

// A route command to a provider that is neither Google's nor Claude or Codex runs when allowed.
func TestARouteToAnotherProviderStillRuns(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	geminiRouteState(t, now, "policy: {context_lengths: {kimi-k3: 256000}}\n")
	cmd := map[string]string{"command_id": "to-kimi", "session": "s1", "boot_id": "boot",
		"created_at": now.Format("2006-01-02T15:04:05.000Z"), "action": "route", "provider": "kimi", "model": "kimi-k3"}
	var snap core.Snapshot
	if err := json.Unmarshal(manualRead(t, "owner", cmd, 200), &snap); err != nil {
		t.Fatal(err)
	}
	if ack := snap.Acks[len(snap.Acks)-1]; ack.Status != "applied" {
		t.Fatalf("route to Kimi: %+v", ack)
	}
	if got, stop := geminiTurn(t, "claude", "codex", "kimi"); got != "kimi:kimi-k3" || stop != "" {
		t.Fatalf("the Kimi route sent the turn to %s, stop %q", got, stop)
	}
}
