package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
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
			snap := state.BuildForModel("codex", "gpt-6-sol", "")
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
			if snap.Policy == nil || snap.Policy.Digest != state.Build().Policy.Digest {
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

// claudeLogin is a Claude sign-in of the given seat in one made-up organization.
func claudeLogin(index, seat string) (json.RawMessage, error) {
	return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: json.RawMessage(`{"access_token":"made-up-` + index +
		`","account_uuid":"` + seat + `","organization_uuid":"00000000-0000-4000-8000-0000000000f0"}`)})
}

// usedUp is a Claude usage answer with both included windows used up and resetting later. extra,
// when given, is the body's extra usage object; the names and types are those one real answer
// showed (proof P1's shape file), every value is made up.
func usedUp(extra string) func() (int, string) {
	return func() (int, string) {
		return usedUpAt(extra, time.Now().UTC())
	}
}

func usedUpAt(extra string, now time.Time) (int, string) {
	body := fmt.Sprintf(`{"five_hour":{"utilization":100,"resets_at":%q},"seven_day":{"utilization":100,"resets_at":%q}`,
		now.Add(time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))
	if extra != "" {
		body += `,"extra_usage":` + extra
	}
	return http.StatusOK, body + "}"
}

const scoutExtra = `{"is_enabled":true,"monthly_limit":5000,"used_credits":0.0,"utilization":0.0,"currency":"USD","decimal_places":2,` +
	`"disabled_reason":null,"user_disabled":false,"spend_limit_reached":false,"credits_can_pay":"made-up","credits_ever_enabled":true,"daily":null,"weekly":null}`

// spentExtra is scoutExtra with the flag, use and ratio given: a reading with some of its limit
// spent, so the tie between use, cap and ratio is tested on numbers other than zero.
func spentExtra(enabled, used, ratio string) string {
	return strings.NewReplacer(`"is_enabled":true`, `"is_enabled":`+enabled, `"used_credits":0.0`, `"used_credits":`+used,
		`"utilization":0.0`, `"utilization":`+ratio).Replace(scoutExtra)
}

// The reported situation: three Claude accounts with their included quota used up, one with extra
// usage on. A Refresh reads extra usage from the same usage answer, once per verified seat, and the
// model's serving view shows it beside the used-up quota as evidence, with its age: on with some of
// its limit left, on and used up, or off. It neither revives the week nor stands for the others.
func TestClaudeExtraUsageIsEvidenceBesideUsedUpQuota(t *testing.T) {
	const (
		seatA = "00000000-0000-4000-8000-00000000000a"
		seatB = "00000000-0000-4000-8000-00000000000b"
		seatC = "00000000-0000-4000-8000-00000000000c"
	)
	for _, reading := range []struct {
		name, extra, enabled, left, code string
	}{
		{"some left", spentExtra("true", "1250.0", "25.0"), "on", "some", "extra_usage_some_left"},
		{"use at the cap", spentExtra("true", "5000.0", "100.0"), "on", "none", "extra_usage_used_up"},
		{"off", spentExtra("false", "1250.0", "25.0"), "off", "unknown", "extra_usage_off"},
	} {
		for _, tc := range []struct {
			name, carrier, seatC, sharedWith string
		}{
			{"C carries it", "claude-c.json", seatC, ""},
			{"B carries it and C is B's seat again", "claude-b.json", seatB, "claude-b.json"},
		} {
			t.Run(reading.name+", "+tc.name, func(t *testing.T) {
				t.Setenv("HOME", t.TempDir())
				withPoolHost(t, func(t *testing.T, h *poolHost) {
					h.files = []pluginapi.HostAuthFileEntry{
						{ID: "claude-a.json", AuthIndex: "1", Provider: "claude"},
						{ID: "claude-b.json", AuthIndex: "2", Provider: "claude"},
						{ID: "claude-c.json", AuthIndex: "3", Provider: "claude"},
					}
					seats := map[string]string{"1": seatA, "2": seatB, "3": tc.seatC}
					for _, f := range h.files {
						h.usage[f.ID] = usedUp("")
					}
					h.usage[tc.carrier] = usedUp(reading.extra)
					if tc.sharedWith != "" {
						h.usage["claude-c.json"] = h.usage[tc.carrier]
					}
					callHost = func(method string, payload any) (json.RawMessage, error) {
						if method == pluginabi.MethodHostAuthGet {
							index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
							return claudeLogin(index, seats[index])
						}
						return h.call(method, payload)
					}
					readAt := time.Now().UTC()
					if got := postRefresh(t); !got.Complete || len(got.Failed) > 0 {
						t.Fatalf("refresh: %+v", got)
					}
					seatReads := 2
					if tc.sharedWith != "" {
						seatReads = 1
					}
					if h.reads["claude-a.json"] != 1 || h.reads["claude-b.json"]+h.reads["claude-c.json"] != seatReads {
						t.Fatalf("one read per verified seat: %v", h.reads)
					}
					status, raw := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {"claude-opus-5-5"}})
					var snap core.Snapshot
					if status != http.StatusOK || json.Unmarshal(raw, &snap) != nil || snap.Serving == nil {
						t.Fatalf("snapshot: %d %s", status, raw)
					}
					t.Logf("serving: %s", mustJSON(t, snap.Serving))
					v := snap.Serving
					if v.Status != "checked" || v.Health != "exhausted" || len(v.Rows) != 3 {
						t.Fatalf("the included quota stays used up: %+v", v)
					}
					for _, row := range v.Rows {
						extra := row.ExtraUsage
						switch {
						case row.Status == "same_account":
							if row.CountedUnder != tc.sharedWith || extra != nil {
								t.Errorf("%s: a duplicate counts once: %+v", row.ID, row)
							}
							continue
						case row.Health != "exhausted" || extra == nil:
							t.Fatalf("%s: %+v", row.ID, row)
						case extra.Stale || extra.ReadAt == nil || !extra.ReadAt.Equal(readAt):
							t.Errorf("%s: the reading's age: %+v", row.ID, extra)
						case row.ID == tc.carrier && (extra.ReasonCode != reading.code || extra.Enabled != reading.enabled || extra.Left != reading.left):
							t.Errorf("%s: carried extra usage: %+v", row.ID, extra)
						case row.ID != tc.carrier && (extra.ReasonCode != "extra_usage_absent" || extra.Enabled != "unknown" || extra.Left != "unknown"):
							t.Errorf("%s: carried none: %+v", row.ID, extra)
						}
					}
				})
			})
		}
	}
}

// Only the live ledger may receive the monthly amounts.
func TestClaudeAmountsStayInMemoryAndTheLedger(t *testing.T) {
	const seat = "00000000-0000-4000-8000-00000000000a"
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{{ID: "claude-a.json", AuthIndex: "1", Provider: "claude"}}
		h.usage["claude-a.json"] = usedUp(strings.NewReplacer(`"monthly_limit":5000`, `"monthly_limit":8641`,
			`"used_credits":0.0`, `"used_credits":2160.3`, `"utilization":0.0`, `"utilization":25.0`).Replace(scoutExtra))
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				return claudeLogin(payload.(pluginapi.HostAuthGetRequest).AuthIndex, seat)
			}
			return h.call(method, payload)
		}
		acceptKey("sk-made-up")
		if got := postRefresh(t); !got.Complete || len(got.Failed) > 0 {
			t.Fatalf("refresh: %+v", got)
		}
		var outputs []string
		_, page := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, nil)
		_, ledger := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"ledger": {"1"}})
		var shown struct {
			Providers map[string]struct {
				Credentials []struct {
					Extra *core.ExtraUsage `json:"extra_usage"`
				}
			}
		}
		if json.Unmarshal(ledger, &shown) != nil || len(shown.Providers["claude"].Credentials) != 1 {
			t.Fatal("missing account")
		}
		e := shown.Providers["claude"].Credentials[0].Extra
		if e == nil || e.Amounts == nil || e.Amounts.Remaining != 6480.7 || e.Amounts.Currency != "USD" || e.ReadAt == nil {
			t.Fatal("Ledger needs this seat's monthly reading before choosing a model")
		}
		_, model := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {"claude-opus-5-5"}})
		_, band := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", http.Header{"Authorization": {"Bearer sk-made-up"}}, url.Values{"model": {"claude-opus-5-5"}})
		_, pool := poolGet(t, "sk-made-up", url.Values{"model": {"claude-opus-5-5"}})
		outputs = append(outputs, string(page), string(band), string(pool), string(mustJSON(t, state.Export())))
		saveState(false)
		appendLog(state.TakeLog())
		files := 0
		if err := filepath.WalkDir(kitDir(), func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			body, err := os.ReadFile(path)
			files++
			outputs = append(outputs, string(body))
			return err
		}); err != nil || files < 2 {
			t.Fatalf("%d files written: %v", files, err)
		}
		var snap core.Snapshot
		if json.Unmarshal(model, &snap) != nil || snap.Serving == nil || len(snap.Serving.Rows) != 1 ||
			snap.Serving.Rows[0].ExtraUsage == nil || snap.Serving.Rows[0].ExtraUsage.ReasonCode != "extra_usage_some_left" {
			t.Fatalf("the reading: %s", model)
		}
		a := snap.Serving.Rows[0].ExtraUsage.Amounts
		if a == nil || a.Currency != "USD" || a.MonthlyLimit != 8641 || a.UsedCredits != 2160.3 || a.Remaining != 6480.7 {
			t.Fatal("wrong ledger amounts")
		}
		outputs = append(outputs, string(mustJSON(t, state.BuildForModel("claude", "claude-opus-5-5", ""))), string(mustJSON(t, snap.Preview)))
		for i, out := range outputs {
			for _, digits := range []string{"monthly_limit", "used_credits", "6480.7", "2160.3"} {
				if strings.Contains(out, digits) {
					t.Errorf("output %d holds %s: %s", i, digits, out)
				}
			}
		}
	})
}

// Extra usage changes nothing but the management serving view: the same accounts read with and
// without it, whatever the reading says, give the same state file, log, pool verdicts at every floor, band, page snapshot,
// pick, reads and cooldown clears after a reset in place.
func TestExtraUsageLeavesEveryOtherReaderUnchanged(t *testing.T) {
	const seatA, seatB, seatC = "00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b", "00000000-0000-4000-8000-00000000000c"
	run := func(extra string) (out []string) {
		t.Setenv("HOME", t.TempDir())
		withPoolHost(t, func(t *testing.T, h *poolHost) {
			h.files = []pluginapi.HostAuthFileEntry{
				{ID: "claude-a.json", AuthIndex: "1", Provider: "claude"},
				{ID: "claude-b.json", AuthIndex: "2", Provider: "claude"},
				{ID: "claude-c.json", AuthIndex: "3", Provider: "claude"},
			}
			seats := map[string]string{"1": seatA, "2": seatB, "3": seatC}
			five, week := time.Now().Add(time.Hour).UTC().Format(time.RFC3339), time.Now().Add(24*time.Hour).UTC().Format(time.RFC3339)
			used := 100
			window := func(key string) string {
				return fmt.Sprintf(`%q:{"utilization":%d,"resets_at":%q}`, key, used, map[string]string{"five_hour": five, "seven_day": week}[key])
			}
			h.usage["claude-a.json"] = func() (int, string) { return 200, "{" + window("five_hour") + "," + window("seven_day") + "}" }
			h.usage["claude-b.json"] = func() (int, string) { return 200, "{" + window("five_hour") + "}" } // no week
			h.usage["claude-c.json"] = func() (int, string) {
				return 200, "{" + window("five_hour") + "," + window("seven_day") + extra + "}"
			}
			callHost = func(method string, payload any) (json.RawMessage, error) {
				if method == pluginabi.MethodHostAuthGet {
					index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
					return claudeLogin(index, seats[index])
				}
				return h.call(method, payload)
			}
			acceptKey("sk-made-up")
			record := func(v any) { out = append(out, string(mustJSON(t, v))) }
			for round := range 3 {
				if round > 0 {
					time.Sleep(time.Minute)
					used = 0 // a reset in place on every account, confirmed by the next read
				}
				record(postRefresh(t))
				for _, floor := range []string{"", "0", "50"} {
					q := url.Values{"model": {"claude-opus-5-5"}}
					if floor != "" {
						q.Set("floor", floor)
					}
					_, body := poolGet(t, "sk-made-up", q)
					out = append(out, string(body))
				}
				_, page := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, nil)
				out = append(out, string(page))
				serving := *state.BuildForModel("claude", "claude-opus-5-5", "").Serving
				serving.Rows = append([]core.ServingRow(nil), serving.Rows...)
				for i := range serving.Rows {
					serving.Rows[i].ExtraUsage = nil
				}
				record(serving)
				record(state.BuildForBand("claude:s1", "claude-opus-5-5", ""))
				record(pickOf(t, "s1", "claude-a.json", "claude-b.json", "claude-c.json"))
				record(state.Export())
				record(state.TakeLog())
				record(h.reads)
				record(slices.Sorted(slices.Values(h.cleared))) // each read clears as it ends
			}
		})
		return out
	}
	plain := run("")
	for name, object := range map[string]string{
		"on, some left": spentExtra("true", "1250.0", "25.0"),
		"on, used up":   spentExtra("true", "5000.0", "100.0"),
		"off":           spentExtra("false", "1250.0", "25.0"),
		"unverified":    strings.Replace(scoutExtra, `"user_disabled":false`, `"user_disabled":true`, 1),
	} {
		extra := run(`,"extra_usage":` + object)
		if len(plain) != len(extra) {
			t.Fatalf("%s: %d outputs against %d", name, len(plain), len(extra))
		}
		for i := range plain {
			if plain[i] != extra[i] {
				t.Errorf("%s: output %d changed:\n%s\n%s", name, i, plain[i], extra[i])
			}
		}
	}
	if plain[len(plain)-1] != `["1","2","3"]` {
		t.Errorf("the reset in place was not cleared once per sign-in: %s", plain[len(plain)-1])
	}
}
