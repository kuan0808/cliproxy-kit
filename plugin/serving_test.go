package main

import (
	"encoding/base64"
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

func syntheticIDToken(payload string) string {
	encode := base64.RawURLEncoding.EncodeToString
	return encode([]byte(`{"alg":"RS256"}`)) + "." + encode([]byte(payload)) + "." + encode([]byte("synthetic"))
}

func workspaceLogin(index, user string) string {
	token := syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_account_id":"Workspace-X","chatgpt_user_id":"` + user + `"}}`)
	return `{"type":"codex","account_id":"Workspace-X","access_token":"made-up-` + index + `","id_token":"` + token + `"}`
}

func TestCodexServingSeparatesWorkspaceMembers(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "a", AuthIndex: "1", Provider: "codex"},
			{ID: "b", AuthIndex: "2", Provider: "codex"},
			{ID: "c", AuthIndex: "3", Provider: "codex"},
		}
		h.usage["a"] = func() (int, string) {
			return 200, `{"rate_limit":{"primary_window":{"used_percent":100,"limit_window_seconds":604800},"secondary_window":null}}`
		}
		h.usage["b"] = usageOK("codex", "")
		h.usage["c"] = h.usage["a"]
		logins := map[string]string{
			"1": workspaceLogin("1", "private-alice"),
			"2": workspaceLogin("2", "private-bob"),
			"3": workspaceLogin("3", "private-alice"),
		}
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: json.RawMessage(logins[index])})
			}
			return h.call(method, payload)
		}
		refresh := func() *core.ServingView {
			t.Helper()
			time.Sleep(time.Second)
			pollOnce(t.Context(), 0, false)
			readServed()
			snap := state.BuildForModel("codex", "gpt-6-sol")
			saved := state.Export()
			if saved.Identities["a"].Account != "codex:Workspace-X" || len(state.Canonical()) != 2 {
				t.Fatal("serving identity changed workspace-based reporting")
			}
			body, err := json.Marshal([]any{snap, saved, state.TakeLog(), state.BuildForBand("", "gpt-6-sol", ""), state.Pool(core.PoolInput{})})
			header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + "."
			if err != nil || strings.Contains(string(body), "private-") || strings.Contains(string(body), header) || strings.Contains(string(body), "made-up-") {
				t.Fatal("login data escaped the host read")
			}
			return snap.Serving
		}
		v := refresh()
		if h.reads["a"] != 1 || h.reads["b"] != 1 || h.reads["c"] != 0 {
			t.Fatalf("expected one read per verified seat: %v", h.reads)
		}
		if v.Accounts != 2 || v.Scopes != 2 || v.Health != "healthy" || len(v.Rows) != 3 ||
			v.Rows[0].Health != "exhausted" || v.Rows[1].Health != "healthy" ||
			v.Rows[2].Status != "same_account" || v.Rows[2].CountedUnder != "a" ||
			v.Rows[0].Reference == "" || v.Rows[1].Reference == "" ||
			v.Rows[0].Reference == v.Rows[1].Reference || v.Rows[2].Reference != v.Rows[0].Reference {
			t.Fatalf("two members, one duplicate: %+v", v)
		}

		logins["1"] = `{"account_id":"Workspace-X","access_token":"made-up-1","chatgpt_user_id":"untrusted"}`
		noUser := syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_account_id":"Workspace-X"}}`)
		logins["3"] = `{"account_id":"Workspace-X","access_token":"made-up-3","id_token":"` + noUser + `"}`
		v = refresh()
		if v.Accounts != 2 || v.Scopes != 2 || v.Rows[2].CountedUnder != "a" || v.Rows[1].Reference == "" {
			t.Fatalf("workspace fallback merged a known user: %+v", v)
		}
		for _, i := range []int{0, 2} {
			if row := v.Rows[i]; row.Reference != "" || row.ReferenceReason != "identity_unverified" {
				t.Fatalf("workspace alone retained a reference: %+v", row)
			}
		}
		for _, token := range []string{
			"broken",
			syntheticIDToken(`{"https://api.openai.com/auth":null}`),
			syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_account_id":"Other","chatgpt_user_id":"private-bob"}}`),
			syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_user_id":"private-bob"}}`),
			syntheticIDToken(`{"https://api.openai.com/auth":{},"https://api.openai.com/auth":{}}`),
			syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_account_id":"Workspace-X","chatgpt_user_id":null}}`),
			syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_account_id":"Workspace-X","chatgpt_user_id":""}}`),
			syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_account_id":"Workspace-X","chatgpt_user_id":" "}}`),
			syntheticIDToken(`{"https://api.openai.com/auth":{"chatgpt_account_id":"Workspace-X","chatgpt_user_id":"a","chatgpt_user_id":"b"}}`),
		} {
			logins["2"] = `{"account_id":"Workspace-X","access_token":"made-up-2","id_token":"` + token + `"}`
			v = refresh()
			if v.Accounts != 2 || v.Scopes != 1 || v.Rows[1].Status != "serving" || v.Rows[1].Reference != "" || v.Rows[1].ReferenceReason != "identity_unverified" {
				t.Fatalf("invalid claims supplied a scope or reference: %+v", v)
			}
		}
	})
}

func TestManagementModelSnapshotAndClientIsolation(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[1:]
		login := workspaceLogin("2", "user-synthetic")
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
			if snap.Policy == nil || snap.Policy.Mode != state.Build().Policy.Mode {
				t.Fatalf("model snapshot lost management policy status: %+v", snap.Policy)
			}
		}
		if status, _ := poolGet(t, "sk-made-up", q); status != 200 {
			t.Fatalf("initial read: %d", status)
		}
		check("acc_I47L5mB9691nhsMtqbxxqaWhCcPJ-zsUF3mmKF_gvhk")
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
		login = strings.Replace(login, `"account_id":"Workspace-X"`, `"email":"xia@example.com"`, 1)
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
		login := workspaceLogin("2", "user-synthetic")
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
		login = strings.Replace(workspaceLogin("2", "user-synthetic"), `"account_id"`, `"account_id":"X","account_id"`, 1)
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
