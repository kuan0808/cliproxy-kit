package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// The two existing manual routes across providers under a policy's transfer mode (docs/adr/0015),
// driven through the band resource, the router, the interceptor and the preview operation as a
// band and the page reach them. The old rule fixture is the 0.4.1 map that offers "use gpt-5-sol"
// once Opus is used up; each case changes one thing about it.

const (
	transferSource = "claude-opus-5-5"
	transferAlert  = "gpt-5-sol"   // the destination the old rule names
	transferMenu   = "gpt-6.1-sol" // another model the band's menu lists
	transferMain   = `{"tools":[{"name":"Read"}],"messages":[{"role":"user","content":"next"}]}`
	transferSide   = `{"messages":[{"role":"user","content":"title"}]}`
)

type transferFixture struct {
	t       *testing.T
	now     time.Time
	command int
}

func newTransferFixture(t *testing.T, first string) *transferFixture {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	saved := state
	t.Cleanup(func() { state = saved })
	f := &transferFixture{t: t, now: time.Date(2026, 10, 4, 12, 0, 0, 0, time.UTC)}
	state = core.New("boot", func() time.Time { return f.now })
	f.load(first)
	f.accounts()
	state.Observe(core.Usage{SessionID: "claude:s1", AuthID: "a", Provider: "claude", Model: transferSource, ClientKey: "owner", RequestedAt: f.now})
	manualRequest(t, "s1", transferSource, transferMain, "", "")
	return f
}

// accounts lists two used-up Claude accounts and a Codex one serving both destinations.
func (f *transferFixture) accounts() {
	state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "a2", Provider: "claude"}, {ID: "b", Provider: "codex"}})
	manualWeek(f.t, f.now, "a", "claude", 0)
	manualWeek(f.t, f.now, "a2", "claude", 0)
	manualWeek(f.t, f.now, "b", "codex", 0.7)
	state.UpdateRegistry([]core.Registered{{ID: "a", Provider: "claude", Models: []string{transferSource}},
		{ID: "a2", Provider: "claude", Models: []string{transferSource}},
		{ID: "b", Provider: "codex", Models: []string{transferAlert, transferMenu}}})
}

func (f *transferFixture) load(settings string) {
	f.t.Helper()
	raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte(settings)})
	if err := configure(raw); err != nil {
		f.t.Fatal(err)
	}
	if st := state.Build().Policy; st.Rejection != nil {
		f.t.Fatalf("settings rejected: %+v", st.Rejection)
	}
}

// session is the band's view of the session, as the band reads it.
func (f *transferFixture) session() *core.SessionView {
	f.t.Helper()
	var snap core.Snapshot
	if err := json.Unmarshal(manualRead(f.t, "owner", nil, 200), &snap); err != nil || snap.Sessions["s1"] == nil {
		f.t.Fatalf("band snapshot: %v", err)
	}
	return snap.Sessions["s1"]
}

// alert is the "use <model>" the band offers, "" for none.
func (f *transferFixture) alert() string {
	if v := f.session(); v.Fallback != nil {
		return v.Fallback.Provider + ":" + v.Fallback.Model
	}
	return ""
}

// send presses a band control: the same wire command an old or a new band sends.
func (f *transferFixture) send(fields map[string]string) core.Ack {
	f.t.Helper()
	f.command++
	cmd := map[string]string{"command_id": "c" + string(rune('a'+f.command)), "session": "s1", "boot_id": "boot",
		"created_at": f.now.Add(time.Duration(f.command) * time.Millisecond).Format("2006-01-02T15:04:05.000Z")}
	for k, v := range fields {
		cmd[k] = v
	}
	manualRead(f.t, "owner", cmd, 200)
	acks := state.Build().Acks
	return acks[len(acks)-1]
}

func (f *transferFixture) route(model string) core.Ack {
	return f.send(map[string]string{"action": "route", "provider": "codex", "model": model})
}

// step is the preview's reason for the policy step to the alert's destination, for Opus.
func (f *transferFixture) step(draft string) string {
	f.t.Helper()
	status, doc := previewDraft(f.t, draft, opusRequest)
	if status != 200 {
		f.t.Fatalf("preview %d %s", status, doc.Raw)
	}
	for _, s := range doc.Get("preview.replacement.steps").Array() {
		if s.Get("provider").Str == "codex" {
			return s.Get("reason_code").Str
		}
	}
	return ""
}

const (
	oldRule   = "fallback_map:\n  claude: codex:gpt-5-sol\n"
	kept      = `{"version":1,"fallback_map":{"claude:*":[{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]}}`
	keptYAML  = "policy:\n  version: 1\n  fallback_map:\n    \"claude:*\": [{provider: codex, model: gpt-5-sol, mode: ask}]\n"
	otherYAML = "policy:\n  version: 1\n  fallback_map:\n    \"claude:*\": [{provider: codex, model: gpt-6.1-sol, mode: ask}]\n"
)

func modeSettings(mode string) string {
	return "policy:\n  version: 1\n  transfer: {mode: " + mode + "}\n  fallback_map:\n    \"claude:*\": [{provider: codex, model: gpt-5-sol, mode: ask}]\n"
}

// Before and after conversion the alert follows its own rule and the menu its own: the alert only
// where the old rule offered it and a policy step still names it; the menu with or without either.
func TestTransferKeepsBothManualRoutesApart(t *testing.T) {
	f := newTransferFixture(t, oldRule)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("legacy alert %q", got)
	}
	if got := f.step(kept); got != core.StepLegacyAlert {
		t.Fatalf("draft step before adoption: %q", got)
	}
	f.load(keptYAML)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("an equivalent policy lost the alert: %q", got)
	}
	if got := f.step(kept); got != core.StepLegacyAlert {
		t.Fatalf("step after adoption: %q", got)
	}
	// The policy step never runs on its own: the session asks for Opus and no route starts.
	manualRequest(t, "s1", transferSource, transferMain, "", "")
	if f.session().Route != nil {
		t.Fatal("a policy step started a route")
	}
	// The menu needs neither the alert nor the step.
	if ack := f.route(transferMenu); ack.Status != "applied" {
		t.Fatalf("menu route: %+v", ack)
	}
	manualRequest(t, "s1", transferSource, transferMain, transferMenu, "")
	manualRequest(t, "s1", "claude-haiku-4-5", transferSide, transferMenu, "")
	if ack := f.send(map[string]string{"action": "unroute"}); ack.Status != "applied" {
		t.Fatalf("back: %+v", ack)
	}
	manualRequest(t, "s1", transferSource, transferMain, "", "")
	// Back to the four fields: the old rule runs as before, and a later adoption reads it afresh.
	f.load(oldRule)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("downgraded alert %q", got)
	}
}

// A main turn after an equivalent adoption stops at the kept step silently, as 0.4.1 stopped at the
// provider boundary: no route note takes the band's place of the "use gpt-5-sol" alert.
func TestTransferAlertOutlivesAMainTurn(t *testing.T) {
	f := newTransferFixture(t, oldRule)
	f.load(keptYAML)
	route := manualCall[pluginapi.ModelRouteResponse](t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{
		RequestedModel: transferSource, SourceFormat: "claude", Headers: http.Header{"X-Claude-Code-Session-Id": {"s1"}},
		Body: []byte(transferMain), AvailableProviders: []string{"claude", "codex"},
		Metadata: map[string]any{cliproxyexecutor.CallerScopeMetadataKey: "owner", cliproxyexecutor.RequestPathMetadataKey: "/v1/messages"},
	})
	if route.Handled {
		t.Fatalf("a policy step started a route: %+v", route)
	}
	// The walk reached the kept step and stopped there, rather than ending before it.
	status, doc := previewDraft(t, kept, opusRequest)
	walk := doc.Get("preview.replacement")
	if status != 200 || walk.Get("reason_code").Str != core.ReplaceStepStopped ||
		walk.Get("steps.0.outcome").Str != core.StepStopped || walk.Get("steps.0.reason_code").Str != core.StepLegacyAlert {
		t.Fatalf("walk under the running policy: %d %s", status, walk.Raw)
	}
	v := f.session()
	if v.Fallback == nil || v.Fallback.Provider+":"+v.Fallback.Model != "codex:"+transferAlert {
		t.Fatalf("alert after a main turn: %+v", v.Fallback)
	}
	if v.RouteNote != "" {
		t.Fatalf("route note masks the alert: %q", v.RouteNote)
	}
}

// Each case changes one thing about an equivalent adoption; none of them may show the alert.
func TestTransferAlertNeedsTheOldRule(t *testing.T) {
	for _, tc := range []struct {
		name, legacy, policy, draft, step string
	}{
		{"new destination", oldRule, otherYAML,
			`{"version":1,"fallback_map":{"claude:*":[{"provider":"codex","model":"gpt-6.1-sol","mode":"ask"}]}}`, core.StepCrossing},
		{"broader scope, same target", "fallback_map:\n  claude-opus: codex:gpt-5-sol\n", keptYAML, kept, core.StepCrossing},
		{"lost original evidence", "", keptYAML, kept, core.StepCrossing},
		{"manual", oldRule, modeSettings("manual"),
			`{"version":1,"transfer":{"mode":"manual"},"fallback_map":{"claude:*":[{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]}}`, core.StepTransferManual},
		{"off", oldRule, modeSettings("off"),
			`{"version":1,"transfer":{"mode":"off"},"fallback_map":{"claude:*":[{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]}}`, core.StepTransferOff},
		{"alias", oldRule, "policy:\n  version: 1\n  fallback_map:\n    \"claude:*\": [{provider: codex, model: gpt-5-sol-0908, mode: ask}]\n",
			`{"version":1,"fallback_map":{"claude:*":[{"provider":"codex","model":"gpt-5-sol-0908","mode":"ask"}]}}`, core.StepCrossing},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newTransferFixture(t, tc.legacy)
			if got := f.step(tc.draft); got != tc.step {
				t.Fatalf("draft step %q, want %q", got, tc.step)
			}
			f.load(tc.policy)
			if got := f.alert(); got != "" {
				t.Fatalf("alert %q", got)
			}
			if got := f.step(tc.draft); got != tc.step {
				t.Fatalf("step %q, want %q", got, tc.step)
			}
			manualRequest(t, "s1", transferSource, transferMain, "", "")
		})
	}
	// A narrower source keeps the alert the old rule showed for Opus.
	f := newTransferFixture(t, "fallback_map:\n  claude-opus: codex:gpt-5-sol\n")
	f.load("policy:\n  version: 1\n  fallback_map:\n    \"claude:claude-opus-5-5\": [{provider: codex, model: gpt-5-sol, mode: ask}]\n")
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("narrower source lost the alert: %q", got)
	}
	// A restart while the policy runs keeps the record; one saved under other settings does not count.
	saved := state.Export()
	state = core.New("boot", func() time.Time { return f.now })
	f.load("policy:\n  version: 1\n  fallback_map:\n    \"claude:claude-opus-5-5\": [{provider: codex, model: gpt-5-sol, mode: ask}]\n")
	state.Import(saved)
	f.accounts()
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("restart lost the record: %q", got)
	}
	state = core.New("boot", func() time.Time { return f.now })
	f.load("")
	state.Import(saved)
	f.accounts()
	f.load("policy:\n  version: 1\n  fallback_map:\n    \"claude:claude-opus-5-5\": [{provider: codex, model: gpt-5-sol, mode: ask}]\n")
	if got := f.alert(); got != "" {
		t.Fatalf("a record saved under other settings minted the alert: %q", got)
	}
}

// A start whose policy file is rejected keeps the saved record pending, unused: the next policy
// keeps it under the same checks, any other settings drop it.
func TestTransferAlertSurvivesARejectedStart(t *testing.T) {
	restart := func(f *transferFixture, saved core.Persisted) {
		t.Helper()
		state = core.New("boot", func() time.Time { return f.now })
		raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte("policy:\n  version: 1\n  fallback_mapp: {}\n")})
		if err := configure(raw); err != nil {
			t.Fatal(err)
		}
		if st := state.Build().Policy; st.Rejection == nil || st.Mode != "safe" {
			t.Fatalf("typo not rejected: %+v", st)
		}
		state.Import(saved)
		f.accounts()
	}
	for _, tc := range []struct {
		name, next, draft, step, alert string
	}{
		{"corrected policy", keptYAML, kept, core.StepLegacyAlert, "codex:" + transferAlert},
		{"policy without the step", otherYAML,
			`{"version":1,"fallback_map":{"claude:*":[{"provider":"codex","model":"gpt-6.1-sol","mode":"ask"}]}}`, core.StepCrossing, ""},
		{"deliberate other settings", "", kept, core.StepCrossing, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newTransferFixture(t, oldRule)
			f.load(keptYAML)
			restart(f, state.Export())
			if got := f.alert(); got != "" {
				t.Fatalf("alert under the rejected start: %q", got)
			}
			// A second rejected start still finds the record in the saved state.
			restart(f, state.Export())
			f.load(tc.next)
			if tc.next == "" {
				f.load(keptYAML)
			}
			if got := f.alert(); got != tc.alert {
				t.Fatalf("alert %q, want %q", got, tc.alert)
			}
			if got := f.step(tc.draft); got != tc.step {
				t.Fatalf("step %q, want %q", got, tc.step)
			}
		})
	}
}

// Off turns away every route to another provider, from either band, suspends a running one before
// another request goes out, and keeps Back and the account switch. Manual keeps the menu alone.
func TestTransferOffStopsCrossingsAndKeepsBack(t *testing.T) {
	f := newTransferFixture(t, oldRule)
	if ack := f.route(transferMenu); ack.Status != "applied" {
		t.Fatalf("menu route: %+v", ack)
	}
	f.load(modeSettings("manual"))
	manualRequest(t, "s1", transferSource, transferMain, transferMenu, "")
	if ack := f.route(transferAlert); ack.Status != "applied" {
		t.Fatalf("manual turned the menu away: %+v", ack)
	}
	f.load(modeSettings("off"))
	v := f.session()
	if v.Route == nil || v.Route.Provider == "claude" || v.Provider != "claude" || v.RouteNote == "" || v.Fallback != nil {
		t.Fatalf("off left the route running: %+v", v)
	}
	if got := state.Build().Config.Transfer; got != core.TransferOff {
		t.Fatalf("band config transfer %q", got)
	}
	// Neither there nor, unasked, back on Opus: main and side requests alike stop with Back named.
	manualRequest(t, "s1", transferSource, transferMain, "", "back in the band")
	manualRequest(t, "s1", "claude-haiku-4-5", transferSide, "", "back in the band")
	if ack := f.route(transferMenu); ack.Status != "rejected" || ack.Reason != "routes to another provider are off in the policy" {
		t.Fatalf("off accepted a route: %+v", ack)
	}
	// The account switch is judged as ever: a2 is turned away only because it is used up too.
	var band core.Snapshot
	if err := json.Unmarshal(manualRead(t, "owner", nil, 200), &band); err != nil {
		t.Fatal(err)
	}
	other := ""
	for _, c := range band.Providers["claude"].Credentials {
		if c.ID != band.Sessions["s1"].AuthID {
			other = c.ID // the band names accounts by its own opaque ids
		}
	}
	if ack := f.send(map[string]string{"action": "switch", "auth_id": other}); !strings.HasPrefix(ack.Reason, "account cannot serve now") {
		t.Fatalf("switch under off: %+v", ack)
	}
	if ack := f.send(map[string]string{"action": "unroute"}); ack.Status != "applied" {
		t.Fatalf("back: %+v", ack)
	}
	manualRequest(t, "s1", transferSource, transferMain, "", "")
	if v := f.session(); v.Route != nil || v.Fallback != nil {
		t.Fatalf("after back: %+v", v)
	}
	// A draft that turns it on again changes nothing until it runs; a rejected reload keeps off.
	if status, _ := previewDraft(t, kept, opusRequest); status != 200 {
		t.Fatal(status)
	}
	raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte("policy: {version: 1, transfer: {mode: off, remind_below_percent: 5}}")})
	if err := configure(raw); err != nil {
		t.Fatal(err)
	}
	if ack := f.route(transferMenu); ack.Status != "rejected" {
		t.Fatalf("a draft or a rejected reload lifted off: %+v", ack)
	}
	// Suggest again: the menu works, the suspended route was ended by Back, the record still holds.
	f.load(keptYAML)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("alert after off: %q", got)
	}
	if ack := f.route(transferMenu); ack.Status != "applied" {
		t.Fatalf("menu after off: %+v", ack)
	}
}

// A reminder threshold is kept, sends nothing, and says so in the preview.
func TestTransferReminderStaysInactive(t *testing.T) {
	f := newTransferFixture(t, oldRule)
	status, doc := previewDraft(t, `{"version":1,"transfer":{"remind_below_percent":20}}`,
		opusRequest)
	if status != 200 || doc.Get("preview.reminder.code").Str != "reminder_unavailable" || doc.Get("preview.reminder.below_percent").Int() != 20 {
		t.Fatalf("%d %s", status, doc.Raw)
	}
	f.load("policy: {version: 1, transfer: {remind_below_percent: 20}}")
	if v := f.session(); v.Fallback != nil || v.RouteNote != "" {
		t.Fatalf("a reminder acted: %+v", v)
	}
}
