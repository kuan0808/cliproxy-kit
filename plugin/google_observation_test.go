package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// Google traffic through the plugin's own entry points: the host's account list, registry, picks
// and usage records in; the management snapshot and the usage report out. Every key, project,
// session and record is synthetic, and no amount comes from Google.

// The Google sign-ins of these tests: two Gemini API keys reporting one project, a native
// Interactions key, a Vertex credential the registry does not list, an AI Studio key, an
// Antigravity sign-in and a Code Assist (Gemini CLI) sign-in with no email or project.
var googleFiles = []pluginapi.HostAuthFileEntry{
	{ID: "gemini-key-1", AuthIndex: "g1", Provider: "gemini", ProjectID: "made-up-shared-project"},
	{ID: "gemini-key-2", AuthIndex: "g2", Provider: "gemini", ProjectID: "made-up-shared-project"},
	{ID: "interactions-key-1", AuthIndex: "g3", Provider: "gemini-interactions"},
	{ID: "vertex-1.json", AuthIndex: "g4", Provider: "vertex", ProjectID: "made-up-vertex-project"},
	{ID: "aistudio-1", AuthIndex: "g5", Provider: "aistudio"},
	{ID: "antigravity-1.json", AuthIndex: "g6", Provider: "antigravity", Email: "gil@example.com"},
	{ID: "gemini-cli-1.json", AuthIndex: "g7", Provider: "gemini-cli"},
}

// A sign-in of a provider that is neither read nor Google, as CLIProxyAPI's Kimi executor names it.
var kimiFile = pluginapi.HostAuthFileEntry{ID: "kimi-1.json", AuthIndex: "k1", Provider: "kimi", Email: "kim@example.com"}

type observedView struct {
	Accounts  int `json:"accounts"`
	Disabled  int `json:"disabled"`
	Unchecked int `json:"unchecked"`
	Projects  int `json:"projects"`
	NoProject int `json:"no_project"`
	Controls  []struct {
		Control string   `json:"control"`
		Status  string   `json:"status"`
		Needs   []string `json:"needs"`
	} `json:"controls"`
}

// The proxy holds Google sign-ins beside Claude and Codex ones. quota-pilot reads none of their
// quota, picks none of them and clears no cooldown of theirs; the management snapshot lists what
// the proxy holds of each Google product apart, with every control unavailable and the proof it
// needs, and lists none of them among the accounts it ranks.
func TestGoogleSignInsAreObservedNeverReadOrPicked(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = append(h.files, googleFiles...)
		disabled := pluginapi.HostAuthFileEntry{ID: "gemini-key-3", AuthIndex: "g8", Provider: "gemini", ProjectID: "made-up-other", Disabled: true}
		h.files = append(h.files, disabled, kimiFile)
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthModels {
				// The registry lists every sign-in but the Vertex one.
				raw, err := h.call(method, payload)
				var answer pluginapi.HostAuthModelsResponse
				if err != nil || json.Unmarshal(raw, &answer) != nil {
					return raw, err
				}
				answer.Credentials = slices.DeleteFunc(answer.Credentials, func(c pluginapi.HostAuthModels) bool { return c.ID == "vertex-1.json" })
				return json.Marshal(answer)
			}
			return h.call(method, payload)
		}
		time.Sleep(time.Second)
		pollOnce(t.Context(), 0, false)
		readServed()
		for _, f := range append(googleFiles, disabled) {
			if h.reads[f.ID] != 0 {
				t.Fatalf("quota-pilot read the quota of %s: %v", f.ID, h.reads)
			}
		}

		// A pick among Google sign-ins is left to the proxy's own selector.
		for _, provider := range []string{"gemini", "gemini-interactions", "gemini-cli"} {
			var cands []pluginapi.SchedulerAuthCandidate
			for _, f := range googleFiles {
				if f.Provider == provider {
					cands = append(cands, pluginapi.SchedulerAuthCandidate{ID: f.ID, Provider: f.Provider})
				}
			}
			got := manualCall[pluginapi.SchedulerPickResponse](t, pluginabi.MethodSchedulerPick, pluginapi.SchedulerPickRequest{
				Provider: provider, Providers: []string{provider}, Model: "gemini-pro", Candidates: cands,
				Options: pluginapi.SchedulerOptions{Metadata: map[string]any{"canonical_session_id": "gemini:s1"}},
			})
			if got.Handled || got.AuthID != "" {
				t.Fatalf("quota-pilot picked a %s sign-in: %+v", provider, got)
			}
		}

		status, body := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, url.Values{})
		var snap struct {
			Providers map[string]json.RawMessage `json:"providers"`
			Observed  map[string]observedView    `json:"observed"`
		}
		if status != http.StatusOK || json.Unmarshal(body, &snap) != nil {
			t.Fatalf("snapshot = %d: %s", status, body)
		}
		for provider := range snap.Providers {
			if provider != "claude" && provider != "codex" {
				t.Fatalf("the snapshot ranks %s accounts: %s", provider, body)
			}
		}
		want := map[string]observedView{
			// Two keys report one project: it counts once.
			"gemini":              {Accounts: 2, Disabled: 1, Projects: 1},
			"gemini-interactions": {Accounts: 1, NoProject: 1},
			"vertex":              {Accounts: 1, Unchecked: 1, Projects: 1},
			"aistudio":            {Accounts: 1, NoProject: 1},
			"antigravity":         {Accounts: 1, NoProject: 1},
			"gemini-cli":          {Accounts: 1, NoProject: 1},
		}
		if len(snap.Observed) != len(want) {
			t.Fatalf("observed products = %v, want each Google product apart and nothing else", slices.Sorted(func(yield func(string) bool) {
				for k := range snap.Observed {
					if !yield(k) {
						return
					}
				}
			}))
		}
		for provider, w := range want {
			got := snap.Observed[provider]
			if got.Accounts != w.Accounts || got.Disabled != w.Disabled || got.Unchecked != w.Unchecked ||
				got.Projects != w.Projects || got.NoProject != w.NoProject {
				t.Fatalf("%s = %+v, want %+v", provider, got, w)
			}
			needs := map[string]string{}
			for _, c := range got.Controls {
				if c.Status != "unavailable" {
					t.Fatalf("%s %s is %s with only observed counts", provider, c.Control, c.Status)
				}
				needs[c.Control] = strings.Join(c.Needs, ",")
			}
			if needs["quota"] != "quota_window,quota_scope" || needs["account"] != "account_identity,session_identity" ||
				needs["replacement"] != "tool_continuity,conversation_continuity" {
				t.Fatalf("%s controls = %v", provider, needs)
			}
		}
		if strings.Contains(string(body), "made-up-shared-project") || strings.Contains(string(body), "made-up-vertex-project") {
			t.Fatal("the snapshot names a project; it only counts them")
		}
		// Neither a band nor an agent sees any of it.
		if band := state.BuildForBand("", "gemini-pro", ""); band.Observed != nil {
			t.Fatalf("a band snapshot carries observed providers: %+v", band.Observed)
		}
		if len(h.cleared) != 0 {
			t.Fatalf("cooldowns cleared: %v", h.cleared)
		}
	})
}

type observedReport struct {
	Providers []struct {
		Provider string `json:"provider"`
		Observed bool   `json:"observed"`
		Accounts []struct {
			ID       string `json:"id"`
			OffProxy bool   `json:"off_proxy"`
			Known    bool   `json:"known"`
			ResetAt  string `json:"reset_at"`
		} `json:"accounts"`
	} `json:"providers"`
	Known    bool `json:"known"`
	Attempts struct {
		Total   int            `json:"total"`
		Failed  int            `json:"failed"`
		Reasons map[string]int `json:"reasons"`
		Paths   []attemptPath  `json:"paths"`
	} `json:"attempts"`
	Composition struct {
		Requests int           `json:"requests"`
		Tokens   attemptTokens `json:"tokens"`
	} `json:"composition"`
}

func observedUsage(t *testing.T, scope, rng string) observedReport {
	t.Helper()
	status, body := resourceGet(t, "/v0/management/quota-pilot/usage", nil, url.Values{"account": {scope}, "range": {rng}, "tz": {"UTC"}})
	var doc observedReport
	if status != http.StatusOK || json.Unmarshal(body, &doc) != nil {
		t.Fatalf("usage %s %s = %d: %s", scope, rng, status, body)
	}
	return doc
}

// What the proxy sent to Google is counted on the product that served it, each apart: requests,
// failures by kind and tokens, over a range of days. A sign-in the proxy holds is not one it no
// longer holds, and none of them is given a week it never read.
func TestGoogleUsageIsCountedPerProductOverDays(t *testing.T) {
	attemptHost(t)
	// The Claude and Codex sign-ins the attempt host holds, and the Google ones beside them.
	var held []core.CredInfo
	for provider, view := range state.Build().Providers {
		for _, c := range view.Credentials {
			held = append(held, core.CredInfo{ID: c.ID, Index: c.Index, Provider: provider})
		}
	}
	for _, f := range append(googleFiles, kimiFile) {
		held = append(held, core.CredInfo{ID: f.ID, Index: f.AuthIndex, Provider: f.Provider, Email: f.Email, ProjectID: f.ProjectID})
	}
	state.UpdateInventory(held)
	at := time.Now().Add(-2 * time.Hour)
	n := 0
	record := func(provider, account, model string, in, out int64) pluginapi.UsageRecord {
		n++
		return pluginapi.UsageRecord{RequestID: "exec-g" + string(rune('a'+n)), Provider: provider, Model: model, AuthID: account,
			SessionID: "gemini:s1", RequestedAt: at.Add(time.Duration(n) * time.Minute),
			Detail: pluginapi.UsageDetail{InputTokens: in, OutputTokens: out, ReasoningTokens: 10}}
	}
	first := record("gemini", "gemini-key-1", "gemini-pro", 100, 40)
	deliver(t, first)
	deliver(t, first) // handed over twice: counted once
	deliver(t, record("gemini", "gemini-key-2", "gemini-pro", 200, 60))
	deliver(t, record("gemini-interactions", "interactions-key-1", "gemini-pro", 300, 70))
	deliver(t, record("gemini-cli", "gemini-cli-1.json", "gemini-flash", 400, 80))
	refused := record("gemini", "gemini-key-2", "gemini-pro", 0, 0)
	refused.Failed, refused.Failure, refused.Detail = true, pluginapi.UsageFailure{StatusCode: 429}, pluginapi.UsageDetail{}
	deliver(t, refused)
	busy := record("aistudio", "aistudio-1", "gemini-flash", 0, 0)
	busy.Failed, busy.Failure, busy.Detail = true, pluginapi.UsageFailure{StatusCode: 503}, pluginapi.UsageDetail{}
	deliver(t, busy)
	deliver(t, record("kimi", "kimi-1.json", "kimi-k2", 500, 90))
	appendLog(state.TakeLog())

	doc := observedUsage(t, "all", "7d")
	byProvider := map[string]attemptPath{}
	for _, p := range doc.Attempts.Paths {
		got := byProvider[p.Provider]
		got.Attempts += p.Attempts
		got.Failed += p.Failed
		got.Tokens.Input += p.Tokens.Input
		got.Tokens.Output += p.Tokens.Output
		byProvider[p.Provider] = got
	}
	// Gemini-style providers report reasoning beside the output: it is added there, once.
	for provider, want := range map[string][3]int64{
		"gemini":              {3, 1, 300 + 100 + 20},
		"gemini-interactions": {1, 0, 300 + 80},
		"gemini-cli":          {1, 0, 400 + 90},
		"aistudio":            {1, 1, 0},
	} {
		got := byProvider[provider]
		if int64(got.Attempts) != want[0] || int64(got.Failed) != want[1] || got.Tokens.Input+got.Tokens.Output != want[2] {
			t.Fatalf("%s = %d attempts, %d failed, %d tokens; want %v", provider, got.Attempts, got.Failed,
				got.Tokens.Input+got.Tokens.Output, want)
		}
	}
	if doc.Attempts.Reasons[core.FailRate] != 1 || doc.Attempts.Reasons[core.FailServer] != 1 {
		t.Fatalf("failures by kind = %v", doc.Attempts.Reasons)
	}
	observed := map[string]bool{}
	for _, p := range doc.Providers {
		observed[p.Provider] = p.Observed
		for _, a := range p.Accounts {
			// Kimi is listed from its lines alone, as before Google sign-ins were observed.
			if a.OffProxy != (p.Provider == "kimi") {
				t.Fatalf("%s of %s: off_proxy %v", a.ID, p.Provider, a.OffProxy)
			}
		}
	}
	want := map[string]bool{"claude": false, "codex": false, "kimi": false, "gemini": true, "gemini-interactions": true,
		"vertex": true, "aistudio": true, "antigravity": true, "gemini-cli": true}
	for provider, w := range want {
		if got, ok := observed[provider]; !ok || got != w {
			t.Fatalf("observed providers = %v, want %v", observed, want)
		}
	}

	// The current window of a Google product is none: no week, no reading, nothing in it.
	week := observedUsage(t, "provider:gemini", "week")
	if week.Known || week.Attempts.Total != 0 {
		t.Fatalf("Gemini was given a week: known %v, %d attempts", week.Known, week.Attempts.Total)
	}
	for _, p := range week.Providers {
		for _, a := range p.Accounts {
			if p.Observed && (a.Known || !strings.HasPrefix(a.ResetAt, "0001-")) {
				t.Fatalf("%s has a reset it never read: %+v", a.ID, a)
			}
		}
	}
	days := observedUsage(t, "provider:gemini", "7d")
	if days.Known || days.Attempts.Total != 3 || days.Composition.Requests != 2 {
		t.Fatalf("Gemini API over 7 days = known %v, %d attempts, %d requests", days.Known, days.Attempts.Total, days.Composition.Requests)
	}
}
