package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// usageLeft is a Claude usage answer with five percent of the 5-hour window left, resetting in an
// hour, and the week 30% used, resetting in weekly.
func usageLeft(five int, weekly time.Duration) func() (int, string) {
	return func() (int, string) {
		now := time.Now().UTC()
		return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":%d,"resets_at":%q},"seven_day":{"utilization":30,"resets_at":%q}}`,
			100-five, now.Add(time.Hour).Format(time.RFC3339), now.Add(weekly).Format(time.RFC3339))
	}
}

// madeUpLogin answers a login read with a made-up verified Claude seat for each auth index.
func madeUpLogin(h *poolHost) func(string, any) (json.RawMessage, error) {
	return func(method string, payload any) (json.RawMessage, error) {
		if method == pluginabi.MethodHostAuthGet {
			index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
			return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: json.RawMessage(`{"access_token":"made-up-` + index +
				`","account_uuid":"00000000-0000-4000-8000-00000000000` + index + `","organization_uuid":"00000000-0000-4000-8000-0000000000f0"}`)})
		}
		return h.call(method, payload)
	}
}

// The account order end to end, as each reader meets it: the host loads a policy listing B before
// A, though A's week resets first, then B runs low. At each step the real pick, the preview
// operation, the Ledger's model snapshot and quota-pool schema 2 rank the accounts alike, the
// forecast runs the same accounts, and no client reader sees an account reference. Every account,
// seat and figure is made up.
func TestTheAccountOrderReachesEveryReaderAlike(t *testing.T) {
	for _, tool := range []string{"bash", "curl", "python3"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " is not installed")
		}
	}
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "claude-one.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "claude-two.json", AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
		}
		h.usage = map[string]func() (int, string){
			"claude-one.json": usageLeft(60, 24*time.Hour),
			"claude-two.json": usageLeft(60, 3*24*time.Hour),
		}
		callHost = madeUpLogin(h)
		read := func() {
			time.Sleep(2 * time.Minute)
			pollOnce(t.Context(), 0, false)
			readServed()
			appendLines(state.TakeLog())
		}
		read()
		refs := map[string]string{}
		for _, r := range state.BuildForModel("claude", "claude-opus-5-5", "").Serving.Rows {
			refs[r.ID] = r.Reference
		}
		order := fmt.Sprintf(`{"claude":{"by":"listed","accounts":[%q,%q]}}`, refs["claude-two.json"], refs["claude-one.json"])
		draft := `{"version":1,"account_order":` + order + `}`
		settings, _ := json.Marshal(map[string]any{"config_yaml": []byte("policy: " + draft + "\n")})
		if err := configure(settings); err != nil || state.Config().Policy.Mode != "policy" || len(state.Config().AccountOrder) != 1 {
			t.Fatalf("the host's policy did not load: %v %+v", err, state.Config().Policy)
		}
		acceptKey("sk-made-up-order")

		// labels are the accounts of a decision's rows, in its order, by the label every reader shows.
		labels := func(rows []core.DecisionRow) []string {
			var out []string
			for _, r := range rows {
				out = append(out, r.Label+":"+r.ReasonCode)
			}
			return out
		}
		var forecast []string
		for _, step := range []struct {
			name, want string
			order      []string
		}{
			{"B listed before A", "claude-two.json", []string{"b•••:ready", "a•••:ready"}},
			{"B low", "claude-one.json", []string{"a•••:ready", "b•••:five_hour_low"}},
		} {
			if step.name == "B low" {
				h.usage["claude-two.json"] = usageLeft(10, 3*24*time.Hour)
				read()
			}
			picked := pickOf(t, "s-"+step.name, "claude-one.json", "claude-two.json")

			status, doc := previewDraft(t, draft, opusRequest)
			var preview core.Decision
			if status != http.StatusOK || json.Unmarshal([]byte(doc.Get("preview.decision").Raw), &preview) != nil || doc.Get("warnings").Raw != `[]` {
				t.Fatalf("%s: preview %d %s", step.name, status, doc.Raw)
			}
			status, body := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {"claude-opus-5-5"}})
			var snap core.Snapshot
			if status != http.StatusOK || json.Unmarshal(body, &snap) != nil || snap.Preview == nil {
				t.Fatalf("%s: Ledger %d %s", step.name, status, body)
			}

			// The bubble's clock stands still while a server waits on the network: one per step, after
			// the step's reads.
			server := httptest.NewServer(&cliProxy{})
			exit, out, errOut := quotaPool(t, server.URL, "sk-made-up-order", "--schema-version", "2", "--model", "claude-opus-5-5", "--window", "7d", "--floor", "25")
			server.Close()
			var pool core.PoolV2
			if exit != 0 || json.Unmarshal([]byte(out), &pool) != nil || len(pool.Models) != 1 {
				t.Fatalf("%s: quota-pool %d %s %s", step.name, exit, out, errOut)
			}
			byID := map[string]string{}
			for _, a := range pool.Accounts {
				byID[a.ID] = *a.Label
			}
			rows := slices.Clone(pool.Models[0].Rows)
			slices.SortFunc(rows, func(x, y core.PoolV2Row) int { return *x.Order - *y.Order })
			var poolOrder []string
			for _, r := range rows {
				poolOrder = append(poolOrder, byID[r.Account]+":"+*r.ReasonCode)
			}

			if picked != step.want || preview.AuthID != step.want || snap.Preview.AuthID != step.want {
				t.Errorf("%s: picked %s, preview %s, Ledger %s; want %s", step.name, picked, preview.AuthID, snap.Preview.AuthID, step.want)
			}
			for reader, got := range map[string][]string{"preview": labels(preview.Rows), "Ledger": labels(snap.Preview.Rows), "quota-pool": poolOrder} {
				if !slices.Equal(got, step.order) {
					t.Errorf("%s: %s ranks %v, want %v", step.name, reader, got, step.order)
				}
			}
			if strings.Contains(out, "acc_") {
				t.Errorf("%s: quota-pool shows %s", step.name, out)
			}
			for _, r := range []string{"pool", "pool-v2", "band"} {
				status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/"+r, http.Header{"Authorization": {"Bearer sk-made-up-order"}},
					url.Values{"model": {"claude-opus-5-5"}, "window": {"7d"}})
				if status != http.StatusOK || strings.Contains(string(body), "acc_") {
					t.Errorf("%s: %s %d leaks a reference", step.name, r, status)
				}
			}

			// The host offering A alone: the pick takes the first of the preview's order it is offered;
			// what differs from the preview is the account left out, not the order.
			if step.name == "B listed before A" {
				if got := pickOf(t, "s-offer-a", "claude-one.json"); got != "claude-one.json" || preview.Rows[1].AuthID != got {
					t.Errorf("offered A alone: picked %s, preview order %v", got, labels(preview.Rows))
				}
				t.Logf("offered A alone, the pick differs from the preview by the account left out: %s", preview.Rows[0].Label)
			}

			doc2 := buildTimeline(time.Now().UnixMilli(), "7d")
			// Which accounts the forecast runs; it lists them as the provider's accounts rank.
			got := slices.Sorted(slices.Values(viewOf(t, doc2, core.KindWeekly).Forecast))
			if forecast == nil {
				forecast = got
			}
			if len(got) != 2 || !slices.Equal(got, forecast) {
				t.Errorf("%s: the forecast runs %v, before %v", step.name, got, forecast)
			}
		}
	})
}
