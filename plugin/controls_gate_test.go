package main

// Ticket 29's cross-surface check (spec section 8, "Cross-surface invariant"): one fixture, one
// policy, every reader. Two Claude accounts with B listed first, Fable's order a local automatic
// step to Opus and then an asking step to Codex, which this build never runs; a Codex account
// serves that step's model with quota left, so the crossing has capacity the readers must not
// count. Stage by stage the loaded digest, the schema, validate and preview operations and the
// Ledger agree; the preview, the Ledger, the real route and the real pick take the same account and
// model; quota-pool schema 2 ranks alike; and the forecast runs the same two Claude accounts.
// Every account, seat, key and figure is made up.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// gateUsage is a Claude usage answer: fiveLeft percent of the 5-hour window left, the shared week
// weekUsed percent used and Fable's own week fableUsed, both resetting in weekly.
func gateUsage(fiveLeft, weekUsed, fableUsed int, weekly time.Duration) func() (int, string) {
	return func() (int, string) {
		now := time.Now().UTC()
		reset := now.Add(weekly).Format(time.RFC3339)
		return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":%d,"resets_at":%q},"seven_day":{"utilization":%d,"resets_at":%q},`+
			`"limits":[{"kind":"weekly_scoped","percent":%d,"resets_at":%q,"scope":{"model":{"display_name":"Fable"}}}]}`,
			100-fiveLeft, now.Add(time.Hour).Format(time.RFC3339), weekUsed, reset, fableUsed, reset)
	}
}

// gatePick is the account the plugin's scheduler picks for session's main turn on model among the
// Claude accounts offered, as the host asks it.
func gatePick(t *testing.T, session, model string, offered ...string) string {
	t.Helper()
	var cands []pluginapi.SchedulerAuthCandidate
	for _, id := range offered {
		cands = append(cands, pluginapi.SchedulerAuthCandidate{ID: id, Provider: "claude"})
	}
	raw, _ := json.Marshal(pluginapi.SchedulerPickRequest{Provider: "claude", Model: model, Candidates: cands,
		Options: pluginapi.SchedulerOptions{Metadata: map[string]any{"canonical_session_id": "claude:" + session}}})
	out, err := pick(raw)
	var env struct {
		Result pluginapi.SchedulerPickResponse
	}
	if err != nil || json.Unmarshal(out, &env) != nil {
		t.Fatal(err)
	}
	return env.Result.AuthID
}

// gateRoute is the model the plugin routes a Fable main turn of session to: with the host's caller
// scope when scoped, by the Claude Code session header alone otherwise. "" when it leaves the
// request alone.
func gateRoute(t *testing.T, session string, scoped bool) string {
	t.Helper()
	meta := map[string]any{"request_path": "/v1/messages", "requested_model": fableModel}
	if scoped {
		meta["caller_scope"] = parityScope
	}
	raw, _ := json.Marshal(pluginapi.ModelRouteRequest{SourceFormat: "claude", RequestedModel: fableModel, AvailableProviders: []string{"claude", "codex"},
		Headers: http.Header{"X-Claude-Code-Session-Id": {session}}, Body: []byte(fableTurn()), Metadata: meta})
	out, err := route(raw)
	var env struct{ Result pluginapi.ModelRouteResponse }
	if err != nil || json.Unmarshal(out, &env) != nil {
		t.Fatal(err)
	}
	return env.Result.TargetModel
}

func TestOneFixtureEveryReaderAgrees(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		const a, b, x = "claude-one.json", "claude-two.json", "codex-astra.json"
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: a, AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: b, AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
			{ID: x, AuthIndex: "3", Provider: "codex", Email: "xia@example.com"},
		}
		h.usage = map[string]func() (int, string){x: usageOK("codex", "")}
		login := madeUpLogin(h)
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method != pluginabi.MethodHostAuthModels {
				return login(method, payload)
			}
			// The registry: Fable and Opus on both Claude accounts, Astra alone on the Codex one.
			var answer pluginapi.HostAuthModelsResponse
			for _, f := range h.files {
				models := []string{fableModel, contractModel}
				if f.Provider == "codex" {
					models = []string{"gpt-6.3-astra"}
				}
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
		h.usage[a], h.usage[b] = gateUsage(60, 30, 20, 24*time.Hour), gateUsage(60, 30, 20, 3*24*time.Hour)
		read()
		refs := map[string]string{}
		for _, r := range state.BuildForModel("claude", contractModel, "").Serving.Rows {
			refs[r.ID] = r.Reference
		}
		if refs[a] == "" || refs[b] == "" {
			t.Fatalf("no account references: %v", refs)
		}
		draft := fmt.Sprintf(`{"version":1,"account_order":{"claude":{"by":"listed","accounts":[%q,%q]}},`+
			`"fallback_map":{"claude:claude-fable*":[{"provider":"claude","model":%q,"mode":"auto"},{"provider":"codex","model":"gpt-6.3-astra","mode":"ask"}]}}`,
			refs[b], refs[a], contractModel)
		settings, _ := json.Marshal(map[string]any{"config_yaml": []byte("policy: " + draft + "\n")})
		if err := configure(settings); err != nil || state.Config().Policy.Mode != "policy" || state.Config().Policy.Rejection != nil {
			t.Fatalf("the policy did not load: %v %+v", err, state.Config().Policy)
		}
		acceptKey(parityKey)

		// The digest: what the loader applied, what validate computes for the same draft, what the
		// schema operation and the Ledger report as running, and what each preview names.
		loaded := state.Config().Policy.Digest
		status, doc := validate(t, draft)
		if status != http.StatusOK || loaded == "" || doc.Get("digest").Str != loaded {
			t.Fatalf("validate %d digest %s, loaded %s", status, doc.Get("digest").Str, loaded)
		}
		if _, doc = operation(t, http.MethodGet, schemaPath, "", nil); doc.Get("active.mode").Str != "policy" || doc.Get("active.digest").Str != loaded {
			t.Fatalf("schema active %s, loaded %s", doc.Get("active").Raw, loaded)
		}

		fable := `{"provider":"claude","model":"` + fableModel + `","client":"claude","format":"claude","purpose":"main","input_tokens":1000}`
		var forecast []string
		for _, step := range []struct {
			name             string
			usageA, usageB   func() (int, string)
			model            string   // the model the Fable turn runs on: the route's target, or Fable
			account          string   // the account every reader takes for it
			ranks            []string // label:reason in the order the preview, Ledger and quota-pool give
			outcome, reason  string   // the replacement walk
			steps            []string // each step's outcome:reason_code
			poolModel, floor string
		}{
			{"B listed before A", gateUsage(60, 30, 20, 24*time.Hour), gateUsage(60, 30, 20, 3*24*time.Hour),
				fableModel, b, []string{"b•••:ready", "a•••:ready"},
				core.ReplaceRequested, core.ReplaceSourceAvailable, []string{"not_reached:not_reached", "not_reached:crossing_inactive"}, fableModel, "25"},
			{"B low", gateUsage(60, 30, 20, 24*time.Hour), gateUsage(10, 30, 20, 3*24*time.Hour),
				fableModel, a, []string{"a•••:ready", "b•••:five_hour_low"},
				core.ReplaceRequested, core.ReplaceSourceAvailable, []string{"not_reached:not_reached", "not_reached:crossing_inactive"}, fableModel, "25"},
			// Fable used up on both: the local step runs; the crossing after it is never reached.
			{"Fable used up on both", gateUsage(60, 30, 100, 24*time.Hour), gateUsage(10, 30, 100, 3*24*time.Hour),
				contractModel, a, []string{"a•••:ready", "b•••:five_hour_low"},
				core.ReplaceTarget, core.ReplaceChosen, []string{"chosen:replacement_chosen", "not_reached:crossing_inactive"}, contractModel, "25"},
			// Both used up: the local step is skipped and the walk stops at the crossing, which has
			// Codex quota left and still never runs. Fable stays on Fable.
			{"both used up", gateUsage(60, 100, 100, 24*time.Hour), gateUsage(10, 100, 100, 3*24*time.Hour),
				fableModel, "", nil,
				core.ReplaceRequested, core.ReplaceStepStopped, []string{"skipped:target_used_up", "stopped:crossing_inactive"}, contractModel, "25"},
		} {
			h.usage[a], h.usage[b] = step.usageA, step.usageB
			read()

			status, doc := previewDraft(t, draft, fable)
			w, d := doc.Get("preview.replacement"), doc.Get("preview.decision")
			if status != http.StatusOK || doc.Get("digest").Str != loaded {
				t.Fatalf("%s: preview %d digest %s, loaded %s", step.name, status, doc.Get("digest").Str, loaded)
			}
			var walked []string
			for _, s := range w.Get("steps").Array() {
				walked = append(walked, s.Get("outcome").Str+":"+s.Get("reason_code").Str)
			}
			if w.Get("outcome").Str != step.outcome || w.Get("reason_code").Str != step.reason || !slices.Equal(walked, step.steps) {
				t.Errorf("%s: replacement %s %s %v, want %s %s %v", step.name, w.Get("outcome").Str, w.Get("reason_code").Str, walked,
					step.outcome, step.reason, step.steps)
			}
			// No reader may name the crossing's model or account as what the turn runs on.
			if d.Get("model").Str != step.model || d.Get("provider").Str != "claude" || strings.Contains(doc.Get("preview.effects").Raw, "codex") {
				t.Errorf("%s: preview runs %s/%s with effects %s, want claude/%s", step.name, d.Get("provider").Str, d.Get("model").Str,
					doc.Get("preview.effects").Raw, step.model)
			}

			// The real route of a scoped first main turn, and of one by the session header alone.
			wantRoute := ""
			if step.model != fableModel {
				wantRoute = step.model
			}
			if got := gateRoute(t, "s-"+step.name, true); got != wantRoute {
				t.Errorf("%s: a scoped main turn routes to %q, want %q", step.name, got, wantRoute)
			}
			if got := gateRoute(t, "h-"+step.name, false); got != "" {
				t.Errorf("%s: a header-only turn under policy routes to %q", step.name, got)
			}

			status, body := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{"provider": {"claude"}, "model": {step.model}})
			ledger := gjson.GetBytes(body, "preview")
			if status != http.StatusOK || gjson.GetBytes(body, "policy.digest").Str != loaded {
				t.Fatalf("%s: Ledger %d digest %s", step.name, status, gjson.GetBytes(body, "policy.digest").Str)
			}
			var ranks []string
			for _, r := range d.Get("rows").Array() {
				ranks = append(ranks, r.Get("label").Str+":"+r.Get("reason_code").Str)
			}
			var ledgerRanks []string
			for _, r := range ledger.Get("rows").Array() {
				ledgerRanks = append(ledgerRanks, r.Get("label").Str+":"+r.Get("reason_code").Str)
			}
			picked := gatePick(t, "s-"+step.name, step.model, a, b)
			if picked == "" || d.Get("auth_id").Str != picked || ledger.Get("auth_id").Str != picked || !slices.Equal(ledgerRanks, ranks) {
				t.Errorf("%s: preview %s %v, Ledger %s %v, pick %s", step.name, d.Get("auth_id").Str, ranks, ledger.Get("auth_id").Str, ledgerRanks, picked)
			}
			if step.account != "" && (picked != step.account || !slices.Equal(ranks, step.ranks)) {
				t.Errorf("%s: every reader takes %s %v, want %s %v", step.name, picked, ranks, step.account, step.ranks)
			}

			// quota-pool schema 2 for the model the turn runs on (Opus once Fable is used up): the
			// same order, no Codex account counted for it, no reference.
			status, body = resourceGet(t, "/v0/resource/plugins/quota-pilot/pool-v2", http.Header{"Authorization": {"Bearer " + parityKey}},
				url.Values{"model": {step.poolModel}, "window": {"7d"}, "floor": {step.floor}})
			if status != http.StatusOK || strings.Contains(string(body), "acc_") || gjson.GetBytes(body, "models.0.providers").Raw != `["claude"]` ||
				gjson.GetBytes(body, `models.0.rows.#(provider!="claude")`).Exists() {
				t.Fatalf("%s: quota-pool schema 2 %d %s", step.name, status, body)
			}
			labelOf := map[string]string{}
			for _, acct := range gjson.GetBytes(body, "accounts").Array() {
				labelOf[acct.Get("id").Str] = acct.Get("label").Str
			}
			rows := gjson.GetBytes(body, "models.0.rows").Array()
			slices.SortFunc(rows, func(p, q gjson.Result) int { return int(p.Get("order").Int() - q.Get("order").Int()) })
			var pool []string
			for _, r := range rows {
				pool = append(pool, labelOf[r.Get("account").Str]+":"+r.Get("reason_code").Str)
			}
			if step.account != "" && step.model == step.poolModel && !slices.Equal(pool, step.ranks) {
				t.Errorf("%s: quota-pool ranks %v, want %v", step.name, pool, step.ranks)
			}
			if step.account == "" && (len(pool) != 2 || !strings.HasSuffix(pool[0], ":"+core.RankUsedUp) || !strings.HasSuffix(pool[1], ":"+core.RankUsedUp)) {
				t.Errorf("%s: quota-pool %v, want both used up", step.name, pool)
			}

			// The forecast runs the same two Claude accounts at every stage: the crossing's Codex
			// quota is never Claude capacity.
			got := slices.Sorted(slices.Values(viewOf(t, buildTimeline(time.Now().UnixMilli(), "7d"), core.KindWeekly).Forecast))
			if forecast == nil {
				forecast = got
			}
			if len(got) != 2 || !slices.Equal(got, forecast) {
				t.Errorf("%s: the forecast runs %v, before %v", step.name, got, forecast)
			}
		}
	})
}
