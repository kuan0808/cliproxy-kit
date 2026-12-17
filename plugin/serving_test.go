package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

func TestManagementModelSnapshotAndClientIsolation(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[1:]
		login := `{"type":"codex","account_id":"Workspace-X","access_token":"made-up-2"}`
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: "2", JSON: json.RawMessage(login)})
			}
			return h.call(method, payload)
		}
		acceptKey("sk-made-up")
		q := url.Values{"provider": {"codex"}, "model": {"gpt-6-sol"}}
		const path = "/v0/management/quota-pilot/snapshot"
		check := func(want string) {
			t.Helper()
			status, body := resourceGet(t, path, nil, q)
			var snap core.Snapshot
			if status != 200 || json.Unmarshal(body, &snap) != nil || snap.Serving == nil || len(snap.Serving.Rows) != 1 || snap.Serving.Rows[0].Reference != want || snap.Serving.Health != "healthy" {
				t.Fatalf("management: %d %s", status, body)
			}
		}
		if status, _ := poolGet(t, "sk-made-up", q); status != 200 {
			t.Fatalf("initial read: %d", status)
		}
		check("acc_QNIj01BRbbwYcbPCQ7VlG_Dfo0foQnfTgOsdyWMYGpA")
		for _, query := range []url.Values{nil, q} {
			if status, _ := resourceGet(t, "/v8/management/quota-pilot/snapshot", nil, query); status != http.StatusNotFound {
				t.Errorf("unregistered snapshot path returned %d", status)
			}
		}
		for _, r := range []string{"pool", "band", "snapshot"} {
			status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/"+r, http.Header{"Authorization": {"Bearer sk-made-up"}}, q)
			if r == "snapshot" && status != 404 || r != "snapshot" && status != 200 || strings.Contains(string(body), "acc_") || strings.Contains(string(body), "Workspace-X") {
				t.Errorf("%s: %d %s", r, status, body)
			}
		}
		login = `{"type":"codex","access_token":"made-up-2","email":"xia@example.com"}`
		pollOnce(t.Context(), 0, false)
		check("")
	})
}

func TestModelReadFailsClosedWhenHostEvidenceDisappears(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[1:]
		const path = "/v0/management/quota-pilot/snapshot"
		q := url.Values{"provider": {"codex"}, "model": {"gpt-6-sol"}}
		for _, bad := range []url.Values{{"provider": {"codex"}}, {"model": {"gpt-sol"}}, {"model": {"a", "b"}, "provider": {"codex"}}} {
			if code, _ := resourceGet(t, path, nil, bad); code != 400 {
				t.Errorf("ambiguous query accepted: %v", bad)
			}
		}
		var unavailable string
		login := `{"type":"codex","account_id":"Workspace-X","access_token":"made-up-2"}`
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == unavailable {
				return nil, errors.New("synthetic missing evidence")
			}
			if method == pluginabi.MethodHostAuthGet {
				return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: "2", JSON: json.RawMessage(login)})
			}
			return h.call(method, payload)
		}
		check := func() *core.ServingView {
			_, raw := resourceGet(t, path, nil, q)
			var snap core.Snapshot
			if json.Unmarshal(raw, &snap) != nil || snap.Serving == nil {
				t.Fatalf("snapshot: %s", raw)
			}
			return snap.Serving
		}
		refresh := func() { time.Sleep(time.Second); pollOnce(t.Context(), 0, false); readServed() }
		refresh()
		if check().Rows[0].Reference == "" {
			t.Fatal("no verified login")
		}
		unavailable = pluginabi.MethodHostAuthGet
		refresh()
		if check().Rows[0].Reference != "" {
			t.Error("failed login retained a reference")
		}
		unavailable = ""
		login = `{"type":"codex","account_id":"X","account_id":"Y","access_token":"made-up-2"}`
		refresh()
		if check().Rows[0].Reference != "" {
			t.Error("duplicate provider field minted a reference")
		}
		for _, method := range []string{pluginabi.MethodHostAuthList, pluginabi.MethodHostAuthModels} {
			unavailable = method
			refresh()
			if v := check(); v.Status != "unchecked" || v.Health != "unknown" {
				t.Errorf("%s: %+v", method, v)
			}
			unavailable = ""
			refresh()
		}
	})
}
