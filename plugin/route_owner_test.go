package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// The original band sends the same command from the alert and the switch menu.
// Exercise its resource and the plugin's own route and usage entry points.
func sessionBand(t *testing.T, key, id, action string) core.Snapshot {
	t.Helper()
	return bandCommand(t, key, "s1", id, action)
}

// bandCommand reads the band as the original band does for one session, sending a command when
// action is set: a route goes to Codex.
func bandCommand(t *testing.T, key, session, id, action string) core.Snapshot {
	t.Helper()
	h := http.Header{}
	h.Set("Authorization", "Bearer "+key)
	h.Set("X-Band-Session", session)
	if action != "" {
		cmd := core.Command{BootID: state.Build().BootID, Session: session, CommandID: id, Action: action}
		if action == "route" {
			cmd.Provider, cmd.Model = "codex", contractCodexModel
		}
		raw, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		h.Set("X-Band-Command", url.PathEscape(string(raw)))
	}
	status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil)
	var snap core.Snapshot
	if status != http.StatusOK || json.Unmarshal(body, &snap) != nil || strings.Contains(string(body), key) {
		t.Fatalf("expected a redacted band snapshot, status %d", status)
	}
	return snap
}

func TestManualRouteAssociation(t *testing.T) {
	for _, path := range []string{"mapped alert", "menu without a map"} {
		t.Run(path, func(t *testing.T) {
			saved := state
			defer func() { state = saved }()
			t.Setenv("HOME", t.TempDir())
			resetNamed()
			t.Cleanup(resetNamed)
			state = fallbackState()
			state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "x", Provider: "codex"}})
			var cfg core.Config
			model := contractModel
			alert := path == "mapped alert"
			if alert {
				model = "claude-fable-5-2"
				manualWeek(t, time.Now(), "x", "codex", 0.5)
				cfg.ReplacementOrder = map[string][]policy.Target{"claude:claude-fable*": {{Provider: "codex", Model: contractCodexModel, Mode: "ask"}}}
				state.UpdateRegistry([]core.Registered{{ID: "a", Provider: "claude", Models: []string{model}}, {ID: "b", Provider: "claude", Models: []string{model}}, {ID: "x", Provider: "codex", Models: []string{contractCodexModel}}})
			}
			state.SetConfig(cfg)
			if alert && fableRoute(t, `{"tools":[{"name":"demo"}]}`).Handled {
				t.Fatal("alert crossed automatically")
			}
			acceptKey(secondContractKey)
			observe := func(failed bool) {
				raw, err := json.Marshal(pluginapi.UsageRecord{APIKey: contractKey, IsNativeKey: true, Provider: "claude", Model: model,
					SessionID: "claude:s1", AuthID: "a", RequestedAt: time.Now(), Failed: failed})
				if err != nil {
					t.Fatal(err)
				}
				if _, err := handleMethod(pluginabi.MethodUsageHandle, raw); err != nil {
					t.Fatal(err)
				}
			}
			observe(true)
			before := sessionBand(t, contractKey, "failed", "route")
			if len(before.Acks) != 1 || before.Acks[0].Status != "rejected" || before.Sessions["s1"] != nil && before.Sessions["s1"].Route != nil {
				t.Fatal("failed service authorized a command")
			}
			observe(false)
			current := sessionBand(t, contractKey, "", "").Sessions["s1"]
			// An uncorrelated success permits the independent menu only.
			if current == nil || current.Fallback != nil || current.TransferUnavailable != alert {
				t.Fatal("unverified session received an offer")
			}
			other := sessionBand(t, secondContractKey, "other", "route")
			if len(other.Sessions) != 0 || len(other.Acks) != 0 || sessionBand(t, contractKey, "", "").Sessions["s1"].Route != nil {
				t.Fatal("another accepted key could read or change this session")
			}
			selected := sessionBand(t, contractKey, "choose", "route")
			route := selected.Sessions["s1"].Route
			if route == nil || route.Model != contractCodexModel || route.Provider != "codex" || route.From != "" || route.Auto {
				t.Fatal("owner's deliberate choice did not route the whole session")
			}
			if d := fableRoute(t, `{"tools":[]}`); !d.Handled || d.Target != "codex" || d.TargetModel != contractCodexModel {
				t.Fatal("side request lost the manual route")
			}
			sessionBand(t, secondContractKey, "other-back", "unroute")
			if sessionBand(t, contractKey, "", "").Sessions["s1"].Route == nil {
				t.Fatal("wrong key ended the route")
			}
			back := sessionBand(t, contractKey, "back", "unroute")
			if back.Sessions["s1"].Route != nil {
				t.Fatal("Back did not end the route")
			}
			for _, id := range []string{"choose", "back"} {
				found := false
				for _, ack := range back.Acks {
					if ack.CommandID == id && ack.Status == "applied" {
						found = true
					}
				}
				if !found {
					t.Fatalf("no applied acknowledgement for %s", id)
				}
			}
		})
	}
}
