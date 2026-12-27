package main

// Stand-in data for the README's screenshots and for checking the page by hand without a proxy,
// made by the plugin's own code from an invented usage log: fictional accounts with requests spread
// over invented projects, sessions and models, Fable's own week read, and a fallback rule. It writes
// the snapshot, the timelines (timeline-7d.json, timeline-14d.json, timeline-38d.json) and every
// usage report and session detail the page can ask for (usage.json by `account|range[|kind]`,
// sessions.json by `id|account|range[|kind]`). Every email is @example.com. It runs only when
// LAB_OUT names a directory; scripts/dev/serve-lab.ts serves it with the built page (see "Stand-in
// screenshots" in docs/architecture.md). Every time is set from now, so each run draws the same
// picture whatever the hour. LAB_SCENE names a file of testdata/scenes: who is signed in, what is
// used up, and the policy.

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unique"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"gopkg.in/yaml.v3"
)

type labSession struct {
	id, title, project, model, origin string
	remote                            bool
	scale                             float64 // its size beside the others
	agent                             float64 // part of its requests sent by subagents
	accounts                          []string
}

type labAccount struct {
	id, email, provider, plan string
	rate                      float64       // weekly part used per active hour
	next                      time.Duration // next weekly reset from now
	from, until               time.Duration // first and last line, from now
	fable                     float64       // Fable's part of the week used per active hour, 0 for none
}

func (a labAccount) name() string { name, _, _ := strings.Cut(a.email, "@"); return name }

// labScene is a file of testdata/scenes. Its policy names an account `acc_<name>` and the time of
// an account's weekly reset `reset_<name>`.
type labScene struct {
	Lab struct {
		Accounts []string          `yaml:"accounts"` // who is signed in; nil: the usual five
		UsedUp   map[string]string `yaml:"used_up"`  // by name: 5h, 7d or fable
		Disabled []string          `yaml:"disabled"` // on the proxy
		Removed  []string          `yaml:"removed"`  // signed in once, gone now
		Clients  int               `yaml:"clients"`  // client keys that have used Claude; one without a number
	} `yaml:"lab"`
	Policy    yaml.Node `yaml:"policy"`
	Meanwhile yaml.Node `yaml:"meanwhile"` // the policy another page writes just before this one's first write
}

// readScene reads LAB_SCENE's file, the empty scene without a name.
func readScene(t *testing.T, name string) (scene labScene) {
	t.Helper()
	if name == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join("testdata", "scenes", name+".yaml"))
	if err == nil {
		err = yaml.Unmarshal(raw, &scene)
	}
	if err != nil {
		t.Fatal(err)
	}
	return
}

// standIn is what fillStandIn put into the plugin.
type standIn struct {
	accounts []labAccount
	sessions []labSession
	held     []core.CredInfo
	served   []core.Registered
	google   []string
	// The plugin settings of the scene and those another page writes meanwhile, with their names filled in.
	settings, meanwhile []byte
}

func TestStandInLab(t *testing.T) {
	out := os.Getenv("LAB_OUT")
	if out == "" {
		t.Skip("LAB_OUT not set")
	}
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })

	now := time.Now().Truncate(time.Minute)
	const fableM, gptM = "claude-fable-5-2", "gpt-6.2-sol"
	scene := readScene(t, os.Getenv("LAB_SCENE"))
	// The clients a payment can be allowed for: made-up names, bound to nothing.
	clients := &core.SavedSelectors{}
	for i := range max(1, scene.Lab.Clients) {
		clients.Entries = append(clients.Entries, core.SavedSelector{Selector: fmt.Sprintf("sel-%024x", i+1),
			ScopeHash: fmt.Sprintf("%064x", i+1), Last: now.Add(-time.Duration(i*50+2) * time.Minute)})
	}
	state.Import(core.Persisted{SchemaVersion: core.SchemaVersion, Selectors: clients})
	lab := fillStandIn(t, now, scene)
	accounts, sessions, held, google := lab.accounts, lab.sessions, lab.held, lab.google
	// Each as a whole made-up config.yaml, for serve-lab.ts (LAB_CONFIG, LAB_MEANWHILE).
	for name, settings := range map[string][]byte{"config.yaml": lab.settings, "meanwhile.yaml": lab.meanwhile} {
		if settings == nil {
			continue
		}
		var doc map[string]any
		if err := yaml.Unmarshal(settings, &doc); err != nil {
			t.Fatal(err)
		}
		raw, _ := yaml.Marshal(map[string]any{"plugins": map[string]any{"configs": map[string]any{"quota-pilot": doc}}})
		if err := os.WriteFile(filepath.Join(out, name), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// LAB_REST names a provider whose held accounts each failed twice a minute ago, so all of them
	// rest: the page as it is when the original order can still give a resting account.
	if provider := os.Getenv("LAB_REST"); provider != "" {
		for _, a := range accounts {
			if a.until != 0 || a.provider != provider {
				continue
			}
			model := fableM
			if provider == "codex" {
				model = gptM
			}
			for _, ago := range []time.Duration{90 * time.Second, 60 * time.Second} {
				state.Observe(core.Usage{Provider: provider, Model: model, SessionID: provider + ":lab-rest", AuthID: a.id,
					RequestedAt: time.Now().Add(-ago), Failed: true, StatusCode: 529, Latency: time.Second})
			}
		}
	}

	// LAB_HOLD names a provider whose held accounts the proxy holds back for three minutes, as its
	// account list says it (`cooling`); `<provider>:rate` after a rate limit with quota left, for a
	// minute: the page's stop reasons rate_limited and cooling.
	if hold := os.Getenv("LAB_HOLD"); hold != "" {
		provider, rate := strings.CutSuffix(hold, ":rate")
		until, model := 3*time.Minute, fableM
		if provider == "codex" {
			model = gptM
		}
		if rate {
			until = time.Minute
		}
		for i := range held {
			if held[i].Provider != provider {
				continue
			}
			held[i].Unavailable, held[i].NextRetryAfter = true, time.Now().Add(until)
			if rate {
				state.Observe(core.Usage{Provider: provider, Model: model, SessionID: provider + ":lab-hold", AuthID: held[i].ID,
					RequestedAt: time.Now().Add(-30 * time.Second), Failed: true, StatusCode: 429, Latency: time.Second})
			}
		}
		state.UpdateInventory(held)
	}

	write := func(name string, doc any) {
		body, err := json.MarshalIndent(doc, "", " ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(out, name), body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, rng := range []string{"7d", "14d", "38d"} {
		write("timeline-"+rng+".json", buildTimeline(now.UnixMilli(), rng))
	}
	snap := state.Build()
	write("snapshot.json", state.LiveLedger("", "", ""))
	// Each model's preview as the management page receives it, for a new session and for each
	// session in use of its provider, by `provider|model|session`.
	previews := map[string]core.Snapshot{}
	for provider, view := range snap.Providers {
		for _, model := range view.Models {
			previews[provider+"|"+model+"|"] = state.LiveLedger(provider, model, "")
			for id, s := range snap.Sessions {
				if s.Provider == provider {
					previews[provider+"|"+model+"|"+id] = state.LiveLedger(provider, model, id)
				}
			}
		}
	}
	write("models.json", previews)

	// Every report the page can ask for, by `account|range`, and every session's detail, by
	// `id|account|range`.
	body := func(raw []byte, err error) json.RawMessage {
		if err != nil {
			t.Fatal(err)
		}
		var reply struct {
			Result struct {
				StatusCode int
				Body       []byte
			}
		}
		if json.Unmarshal(raw, &reply) != nil || reply.Result.StatusCode != http.StatusOK {
			return nil
		}
		return reply.Result.Body
	}
	scopes := []string{"all", "provider:claude", "provider:codex"}
	for _, a := range accounts {
		scopes = append(scopes, a.id)
	}
	scopes = append(scopes, google...)
	usageDocs, details := map[string]json.RawMessage{}, map[string]json.RawMessage{}
	ids := []string{"s-route"}
	for _, s := range sessions {
		ids = append(ids, s.id)
	}
	for _, scope := range scopes {
		for _, rng := range []string{"5h", "week", "7d", "30d"} {
			// "" is the weekly window; a model's own week is asked for by its kind.
			for _, kind := range []string{"", "7d_fable"} {
				if kind != "" && (rng == "5h" || scope == "all" || strings.Contains(scope, "codex")) {
					continue
				}
				key := scope + "|" + rng
				q := url.Values{"account": {scope}, "range": {rng}, "tz": {"Asia/Taipei"}}
				if kind != "" {
					key += "|" + kind
					q.Set("kind", kind)
				}
				if b := body(usageResponse(q)); b != nil {
					usageDocs[key] = b
				}
				for _, id := range ids {
					q := url.Values{"id": {id}, "account": {scope}, "range": {rng}, "tz": {"Asia/Taipei"}}
					if kind != "" {
						q.Set("kind", kind)
					}
					if b := body(usageSessionResponse(q)); b != nil {
						details[id+"|"+key] = b
					}
				}
			}
		}
	}
	write("usage.json", usageDocs)
	write("sessions.json", details)

	// LAB_SERVE (host:port) keeps the stand-in running and answers the management routes live, on
	// this machine alone, so the page's policy operations run the plugin's own validation and
	// preview on it. POST /lab/reconfigure delivers its body as the plugin settings, as the host's
	// reload after a save does (without the background loops). It blocks until stopped: run it with -timeout 0.
	if addr := os.Getenv("LAB_SERVE"); addr != "" {
		t.Logf("stand-in management routes at http://%s", addr)
		err := http.ListenAndServe(addr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			payload, _ := io.ReadAll(io.LimitReader(r.Body, policy.MaxBytes+1))
			if r.Method == http.MethodPost && r.URL.Path == "/lab/reconfigure" {
				raw, _ := json.Marshal(map[string][]byte{"config_yaml": payload})
				if err := configure(raw); err != nil {
					http.Error(w, err.Error(), http.StatusInternalServerError)
				}
				return
			}
			request, _ := json.Marshal(pluginapi.ManagementRequest{Method: r.Method, Path: r.URL.Path, Query: r.URL.Query(), Body: payload})
			out, err := handleMethod(pluginabi.MethodManagementHandle, request)
			var reply struct{ Result pluginapi.ManagementResponse }
			if err != nil || json.Unmarshal(out, &reply) != nil {
				http.Error(w, `{"error":"stand-in failed"}`, http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(reply.Result.StatusCode)
			_, _ = w.Write(reply.Result.Body)
		}))
		t.Fatal(err)
	}
}

// labLogin proves the identity of the i-th sign-in and answers its account reference.
func labLogin(c core.CredInfo, i int) string {
	account := fmt.Sprintf("claude:%08x-0000-4000-8000-%012x/00000000-0000-4000-8000-0000000000aa", i+1, i+1)
	if c.Provider == "codex" {
		account = fmt.Sprintf("codex:%08x-0000-4000-8000-%012x", i+1, i+1)
	}
	reference, _ := state.SetLoginIdentity(c, account, "lab-user", true)
	return reference
}

// fillStandIn gives the plugin the invented accounts and log, every time in them set from now.
func fillStandIn(t *testing.T, now time.Time, scene labScene) standIn {
	t.Helper()
	const day = 24 * time.Hour
	accounts := []labAccount{
		{"claude-ada@example.com.json", "ada@example.com", "claude", "max", 0.0105, 58 * time.Hour, -38 * day, 0, 0.012},
		{"claude-bo@example.com.json", "bo@example.com", "claude", "max", 0.0115, 125 * time.Hour, -38 * day, 0, 0.007},
		{"claude-cy@example.com.json", "cy@example.com", "claude", "max", 0.016, 98 * time.Hour, -3 * day, 0, 0.009},
		{"claude-dee@example.com.json", "dee@example.com", "claude", "max", 0.009, 77 * time.Hour, -38 * day, -5 * day, 0},
		{"codex-eve@example.com.json", "eve@example.com", "codex", "pro", 0.007, 70 * time.Hour, -38 * day, 0, 0},
		{"codex-fay@example.com.json", "fay@example.com", "codex", "pro", 0.0095, 140 * time.Hour, -38 * day, 0, 0},
	}
	if who := scene.Lab.Accounts; who != nil {
		accounts = append(accounts,
			labAccount{"claude-gil@example.com.json", "gil@example.com", "claude", "max", 0.0075, 84 * time.Hour, -38 * day, 0, 0.005},
			labAccount{"claude-hal@example.com.json", "hal@example.com", "claude", "max", 0.0085, 64 * time.Hour, -38 * day, 0, 0.004})
		accounts = slices.DeleteFunc(accounts, func(a labAccount) bool { return !slices.Contains(who, a.name()) })
		for i := range accounts {
			accounts[i].until = 0
		}
	}
	// One plan a provider, named as a read names it, so its accounts' quotas add up.
	for i, a := range accounts {
		accounts[i].plan = map[string]string{"max": "Max 20x", "pro": "Pro 200"}[a.plan]
	}
	const (
		ada, bo, cy, dee = "claude-ada@example.com.json", "claude-bo@example.com.json", "claude-cy@example.com.json", "claude-dee@example.com.json"
		eve, fay         = "codex-eve@example.com.json", "codex-fay@example.com.json"
		fableM, opusM    = "claude-fable-5-2", "claude-opus-5-5"
		sonnetM, haikuM  = "claude-sonnet-5-5", "claude-haiku-5-5"
		gptM             = "gpt-6.2-sol"
	)
	sessions := []labSession{
		{"s-limit", "Rate-limit the public API", "trading-engine", fableM, "", false, 1.6, 0.35, []string{ada, cy}},
		{"s-flaky", "Fix the flaky checkout test", "trading-engine", fableM, "", false, 1.1, 0.1, []string{ada, bo}},
		{"s-upload", "Write the image upload docs", "trading-engine", sonnetM, "", false, 0.7, 0, []string{ada}},
		{"s-hero", "Redo the landing hero", "portfolio-site", opusM, "", false, 0.9, 0.2, []string{bo, cy}},
		{"s-seo", "Audit the SEO tags", "portfolio-site", sonnetM, "", false, 0.4, 0, []string{bo}},
		{"s-led", "Tune the LED fade curve", "ambient-light", fableM, "", true, 0.8, 0, []string{cy}},
		{"s-ext1", "Nightly store listing check", "browser-extension", haikuM, "sdk-py", false, 0.25, 0, []string{ada, bo, cy}},
		{"s-ext2", "Nightly store listing check", "browser-extension", haikuM, "sdk-py", false, 0.2, 0, []string{ada, bo, cy}},
		{"s-ext3", "Port the popup to MV3", "browser-extension", opusM, "", false, 0.6, 0.3, []string{bo}},
		{"s-voice", "Transcribe long recordings", "voice-notes", sonnetM, "", false, 0.5, 0, []string{cy, dee}},
		{"s-notes", "Sort the reading list", "notes", haikuM, "", false, 0.15, 0, []string{ada, dee}},
		{"s-fleet", "Wire the agent fleet board", "agent-fleet", fableM, "", false, 0.7, 0.6, []string{bo}},
		{"x-engine", "Port the matcher to Rust", "trading-engine", gptM, "codex-tui", false, 1.2, 0, []string{eve, fay}},
		{"x-dash", "Dashboard chart polish", "dashboard", gptM, "codex-tui", false, 0.8, 0, []string{eve}},
		{"x-design", "Token audit for the design system", "design-system", gptM, "Claude Code", false, 0.5, 0, []string{fay}},
		// A claude -p run with no band and no folder in its requests: its project is not reported.
		{"s-nightly", "Summarize the nightly build log", "", haikuM, "sdk-cli", false, 0.2, 0, []string{cy}},
	}
	byAccount := map[string][]labSession{}
	for _, s := range sessions {
		for _, a := range s.accounts {
			byAccount[a] = append(byAccount[a], s)
		}
		info := namedSession{Asked: s.title, Origin: s.origin}
		if s.project != "" {
			info = namedSession{Title: s.title, Cwd: "/work/" + s.project, Root: "/work/" + s.project, Repo: "github.com/acme/" + s.project, Placed: true, Origin: s.origin}
		}
		if s.origin == "sdk-py" {
			// The scheduled check runs in a tool's own copy of the repository, a bare repository
			// kept in a folder named by a hash: the page still shows it as the repository.
			info.Cwd, info.Root = "/work/.tool/worktrees/7c41e9a0b3d2/nightly", "/work/.tool/repos/7c41e9a0b3d2"
		}
		if s.remote {
			info.Remote, info.Device = true, "studio"
		}
		noteSession(s.id, info, now)
	}

	var held []core.CredInfo
	for i, a := range accounts {
		if a.until == 0 {
			held = append(held, core.CredInfo{ID: a.id, Index: strconv.Itoa(i + 1), Provider: a.provider, Email: a.email})
		}
	}
	// One that was signed in once is known before it goes, so the plugin can say whose name it was.
	for i, name := range scene.Lab.Removed {
		held = append(held, core.CredInfo{ID: "claude-" + name + "@example.com.json", Index: strconv.Itoa(100 + i), Provider: "claude", Email: name + "@example.com"})
	}
	state.UpdateInventory(held)
	// A fallback to another provider, whose target the Codex accounts serve: the ledger's footer
	// names it with the band's offer. LAB_POLICY names a settings file to load in its place, as
	// the host delivers one, to see the page under a policy.
	load(t, "policy: {fallback_map: {'claude:*': [{provider: codex, model: "+gptM+", mode: ask}]}}")
	if file := os.Getenv("LAB_POLICY"); file != "" {
		yaml, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string][]byte{"config_yaml": yaml})
		if err := configure(raw); err != nil || state.Config().Policy.Rejection != nil {
			t.Fatalf("LAB_POLICY: %v %v", err, state.Config().Policy.Rejection)
		}
	}
	var served []core.Registered
	for _, c := range held {
		models := []string{fableM, opusM, sonnetM, haikuM}
		if c.Provider == "codex" {
			models = []string{gptM, "gpt-6.3-astra"}
		}
		served = append(served, core.Registered{ID: c.ID, Provider: c.Provider, Models: models})
	}
	state.UpdateRegistry(served)
	named := []string{}
	// Each sign-in's identity, proven by an invented login answer, gives it the account reference
	// Settings lists an account order by.
	for i, c := range held {
		reference := labLogin(c, i)
		name, _, _ := strings.Cut(c.Email, "@")
		named = append(named, "acc_"+name, reference)
	}
	if gone := len(scene.Lab.Removed); gone > 0 || len(scene.Lab.Disabled) > 0 {
		held = held[:len(held)-gone]
		for i, c := range held {
			name, _, _ := strings.Cut(c.Email, "@")
			held[i].Disabled = slices.Contains(scene.Lab.Disabled, name)
		}
		state.UpdateInventory(held)
	}
	for _, a := range accounts {
		named = append(named, "reset_"+a.name(), now.Add(a.next).UTC().Format(time.RFC3339))
	}
	filled := func(policy *yaml.Node) []byte {
		if policy.IsZero() {
			return nil
		}
		raw, err := yaml.Marshal(map[string]any{"policy": policy})
		if err != nil {
			t.Fatal(err)
		}
		return []byte(strings.NewReplacer(named...).Replace(string(raw)))
	}
	settings := filled(&scene.Policy)
	if settings != nil {
		load(t, string(settings))
	}

	var lines []core.LogEntry
	last := map[string][3]float64{}    // weekly, 5-hour and Fable used at the last reading
	fiveEnds := map[string]time.Time{} // when each account's 5-hour window in progress resets
	for _, a := range accounts {
		lines = append(lines, core.LogEntry{T: now.Add(a.from).UnixMilli(), Account: a.id, Provider: a.provider, Poll: true, Plan: a.plan})
		used, fableUsed, five := 0.0, 0.0, 0.0
		reset0, limited := false, false
		var fiveEnd time.Time
		reset := now.Add(a.next)
		for reset.After(now.Add(a.from)) {
			reset = reset.Add(-7 * day)
		}
		// Read every ten minutes while in use, as the plugin polls; the hour's use spread over them.
		const step = 10 * time.Minute
		n := 0
		for h := now.Add(a.from); !h.After(now.Add(a.until)); h = h.Add(step) {
			if !h.Before(reset) {
				reset, used, fableUsed = reset.Add(7*day), 0, 0
			}
			ago := now.Sub(h)
			// Each day the 8 hours ending 10 hours before now go unread, as a night does: nothing is
			// used and nothing polls.
			if ago%day >= 10*time.Hour && ago%day < 18*time.Hour {
				continue
			}
			n++
			wave := (1 + 0.6*math.Sin(ago.Seconds()/9000)) * step.Hours()
			used = math.Round(math.Min(1, used+a.rate*wave)*1e4) / 1e4
			// The Fable week rises with the step's Fable requests, as the provider counts it.
			var picks []labSession
			fableWeight := 0.0
			for k := 0; k < 2 && len(byAccount[a.id]) > 0; k++ {
				s := byAccount[a.id][(n/6+k*3+n/40)%len(byAccount[a.id])]
				picks = append(picks, s)
				if s.model == fableM {
					fableWeight += s.scale
				}
			}
			fableUsed = math.Round(math.Min(1, fableUsed+a.fable*1.15*wave*fableWeight)*1e4) / 1e4
			if !h.Before(fiveEnd) {
				fiveEnd, five = h.Add(5*time.Hour), 0
			}
			five = math.Round(math.Min(1, five+5*a.rate*wave)*1e4) / 1e4
			// ada was reset by hand at the first reading from 26 hours ago, confirmed two minutes on; bo's
			// limit changed at the first from 90 hours ago.
			if a.id == ada && !reset0 && !h.Before(now.Add(-26*time.Hour)) {
				used, reset0 = 0, true
				u, u5 := used, five
				lines = append(lines, core.LogEntry{T: h.Add(2 * time.Minute).UnixMilli(), Account: a.id, Provider: a.provider, Poll: true, Used7d: &u, Reset7: reset.UnixMilli(), Used5h: &u5, Reset5: fiveEnd.UnixMilli()})
			}
			if a.id == bo && !limited && !h.Before(now.Add(-90*time.Hour)) {
				used, limited = math.Round(used*0.55*1e4)/1e4, true
			}
			u, u5 := used, five
			e := core.LogEntry{T: h.UnixMilli(), Account: a.id, Provider: a.provider, Poll: true, Used7d: &u, Reset7: reset.UnixMilli(), Used5h: &u5, Reset5: fiveEnd.UnixMilli()}
			if a.provider == "codex" {
				e.Used5h, e.Reset5 = nil, 0
			}
			// Fable's own week is read from two days ago, as from the release that logs it.
			if a.fable > 0 && h.After(now.Add(-2*day)) {
				e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: fableUsed, Reset: reset.UnixMilli()}}
			}
			lines = append(lines, e)
			// Two of the account's sessions each step, turning by the hour, so every session has
			// stretches of its own.
			for k, s := range picks {
				outTok := int64(24000 * wave * s.scale)
				lines = append(lines, core.LogEntry{T: h.Add(time.Duration(3+k) * time.Minute).UnixMilli(), Account: a.id, Provider: a.provider,
					Session: s.id, Model: s.model, Agent: s.agent > 0 && float64(n%10)/10 < s.agent, Remote: s.remote,
					Input: outTok / 6, Output: outTok, CacheRead: outTok * 38, CacheWrite: outTok * 2})
			}
			last[a.id] = [3]float64{used, five, fableUsed}
			fiveEnds[a.id] = fiveEnd
		}
	}
	// A session that crossed providers: two Opus replies on Claude, then the user sends it to Astra,
	// which answers four and fails once.
	noteSession("s-route", namedSession{Title: "Move the invoice worker to Astra", Cwd: "/work/trading-engine", Root: "/work/trading-engine",
		Repo: "github.com/acme/trading-engine", Placed: true}, now)
	crossed := func(d time.Duration, account, provider, model, route string) core.LogEntry {
		return core.LogEntry{T: now.Add(d).UnixMilli(), Account: account, Provider: provider, Session: "s-route", Model: model,
			Requested: opusM, Client: core.ClientClaude, Route: route, Method: core.AccountingMethod,
			Input: 3000, Output: 9000, CacheRead: 160000, CacheWrite: 12000}
	}
	usual := scene.Lab.Accounts == nil || slices.Contains(scene.Lab.Accounts, "cy") && slices.Contains(scene.Lab.Accounts, "eve")
	for _, d := range []time.Duration{-52 * time.Minute, -47 * time.Minute} {
		lines = append(lines, crossed(d, cy, "claude", opusM, core.RouteNone))
	}
	for _, d := range []time.Duration{-38 * time.Minute, -33 * time.Minute, -27 * time.Minute, -22 * time.Minute} {
		lines = append(lines, crossed(d, eve, "codex", "gpt-6.3-astra", core.RouteUser))
	}
	failed := crossed(-25*time.Minute, eve, "codex", "gpt-6.3-astra", core.RouteUser)
	failed.Input, failed.Output, failed.CacheRead, failed.CacheWrite = 0, 0, 0, 0
	failed.Poll, failed.F, failed.St = true, core.FailServer, 502
	lines = append(lines, failed)
	if !usual {
		lines = slices.DeleteFunc(lines, func(e core.LogEntry) bool { return e.Session == "s-route" })
	}
	appendLines(lines)
	google := labGoogle(t, now, held, served)

	// The live readings the snapshot shows, the same as each held account's last line but for what the
	// scene has used up.
	for _, a := range accounts {
		if a.until != 0 {
			continue
		}
		if at := slices.Index([]string{"7d", "5h", "fable"}, scene.Lab.UsedUp[a.name()]); at >= 0 {
			read := last[a.id]
			read[at] = 1
			last[a.id] = read
		}
		reset := now.Add(a.next)
		h := http.Header{}
		if a.provider == "claude" {
			h.Set("anthropic-ratelimit-unified-7d-utilization", strconv.FormatFloat(last[a.id][0], 'f', 4, 64))
			h.Set("anthropic-ratelimit-unified-7d-reset", strconv.FormatInt(reset.Unix(), 10))
			h.Set("anthropic-ratelimit-unified-5h-utilization", strconv.FormatFloat(last[a.id][1], 'f', 4, 64))
			h.Set("anthropic-ratelimit-unified-5h-reset", strconv.FormatInt(fiveEnds[a.id].Unix(), 10))
			h.Set("anthropic-ratelimit-unified-7d_oi-utilization", strconv.FormatFloat(last[a.id][2], 'f', 4, 64))
			h.Set("anthropic-ratelimit-unified-7d_oi-reset", strconv.FormatInt(reset.Unix(), 10))
		} else {
			h.Set("x-codex-secondary-window-minutes", "10080")
			h.Set("x-codex-secondary-used-percent", strconv.FormatFloat(last[a.id][0]*100, 'f', 2, 64))
			h.Set("x-codex-secondary-reset-at", strconv.FormatInt(reset.Unix(), 10))
		}
		model := fableM
		if a.provider == "codex" {
			model = gptM
		}
		state.Observe(core.Usage{Provider: a.provider, Model: model, SessionID: a.provider + ":s", AuthID: a.id, RequestedAt: now.Add(-time.Minute), ResponseHeader: h})
		// All figures belong to the fictional lab accounts.
		if extra, ok := map[string]string{ada: `,"extra_usage":{"is_enabled":true,"user_disabled":false,"disabled_reason":null,"currency":"USD","decimal_places":2,"monthly_limit":5000,"used_credits":1250,"utilization":25,"spend_limit_reached":false}`,
			cy: `,"extra_usage":{"is_enabled":false}`, bo: ""}[a.id]; ok {
			body := fmt.Sprintf(`{"five_hour":{"utilization":%g,"resets_at":%q},"seven_day":{"utilization":%g,"resets_at":%q},`+
				`"limits":[{"kind":"weekly_scoped","percent":%g,"resets_at":%q,"scope":{"model":{"display_name":"Fable"}}}]%s}`,
				last[a.id][1]*100, fiveEnds[a.id].UTC().Format(time.RFC3339), last[a.id][0]*100, reset.UTC().Format(time.RFC3339),
				last[a.id][2]*100, reset.UTC().Format(time.RFC3339), extra)
			state.ReadUsage(a.id, a.provider, []byte(body), now.Add(-time.Minute))
		}
		// A Codex answer also names a 30-day limit, one model's own week and the credits.
		if month, ok := map[string]float64{eve: 34, fay: 12}[a.id]; ok {
			body := fmt.Sprintf(`{"rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":%g,"reset_at":%d},`+
				`"secondary_window":{"limit_window_seconds":604800,"used_percent":%g,"reset_at":%d}},`+
				`"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":%g,"reset_at":%d},"secondary_window":null}}],`+
				`"credits":{"balance":"%g","unlimited":false}}`,
				month, reset.Add(12*day).Unix(), last[a.id][0]*100, reset.Unix(), month/2, reset.Unix(), month*5)
			state.ReadUsage(a.id, a.provider, []byte(body), now.Add(-time.Minute))
		}
		state.SetPlan(a.id, a.provider, a.plan)
	}
	return standIn{accounts: accounts, sessions: sessions, held: held, served: served, google: google, settings: settings, meanwhile: filled(&scene.Meanwhile)}
}
