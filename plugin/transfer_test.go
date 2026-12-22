package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// The two existing manual routes across providers under a policy's transfer mode (docs/adr/0015),
// driven through the band resource, the router, the interceptor and the preview operation as a
// band and the page reach them.

const (
	transferSource = "claude-opus-5-5"
	transferAlert  = "gpt-5-sol"   // the destination the policy names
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
	manualOwner(f.now, transferSource)
	manualRequest(t, "s1", transferSource, transferMain, "", "")
	return f
}

// accounts lists two used-up Claude accounts and a Codex one serving both destinations.
func (f *transferFixture) accounts() {
	state.UpdateInventory([]core.CredInfo{{ID: "a", Provider: "claude"}, {ID: "a2", Provider: "claude"}, {ID: "b", Provider: "codex"}})
	manualWeek(f.t, f.now, "a", "claude", 0)
	manualWeek(f.t, f.now, "a2", "claude", 0)
	manualWeek(f.t, f.now, "b", "codex", 0.7)
	manualRegistry(f.t, []core.Registered{{ID: "a", Provider: "claude", Models: []string{transferSource}},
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
	if v := f.session(); v.Fallback != nil && v.Fallback.Status == "pending" {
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
	kept      = `{"fallback_map":{"claude:*":[{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]}}`
	keptYAML  = "policy:\n  fallback_map:\n    \"claude:*\": [{provider: codex, model: gpt-5-sol, mode: ask}]\n"
	otherYAML = "policy:\n  fallback_map:\n    \"claude:*\": [{provider: codex, model: gpt-6.1-sol, mode: ask}]\n"
)

func modeSettings(mode string) string {
	return "policy:\n  transfer: {mode: " + mode + "}\n  fallback_map:\n    \"claude:*\": [{provider: codex, model: gpt-5-sol, mode: ask}]\n"
}

func TestTransferKeepsBothManualRoutesApart(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("configured alert %q", got)
	}
	if got := f.step(kept); got != core.StepMappedAlert {
		t.Fatalf("preview step: %q", got)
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
	f.load(otherYAML)
	if got := f.alert(); got != "codex:"+transferMenu {
		t.Fatalf("edited alert %q", got)
	}
}

func TestTransferAlertOutlivesAMainTurn(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
	route := manualCall[pluginapi.ModelRouteResponse](t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{
		RequestedModel: transferSource, SourceFormat: "claude", Headers: http.Header{"X-Claude-Code-Session-Id": {"s1"}},
		Body: []byte(transferMain), AvailableProviders: []string{"claude", "codex"},
		Metadata: map[string]any{cliproxyexecutor.CallerScopeMetadataKey: cliproxysession.CallerScope("owner"), cliproxyexecutor.RequestPathMetadataKey: "/v1/messages"},
	})
	if route.Handled {
		t.Fatalf("a policy step started a route: %+v", route)
	}
	// The walk reached the kept step and stopped there, rather than ending before it.
	status, doc := previewDraft(t, kept, opusRequest)
	walk := doc.Get("preview.replacement")
	if status != 200 || walk.Get("reason_code").Str != core.ReplaceStepStopped ||
		walk.Get("steps.0.outcome").Str != core.StepStopped || walk.Get("steps.0.reason_code").Str != core.StepMappedAlert {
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

func TestMappedAlertFollowsTransferModeAndTargetQuota(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
	for _, mode := range []string{"manual", "off"} {
		f.load(modeSettings(mode))
		if f.alert() != "" {
			t.Fatalf("alert in %s mode", mode)
		}
	}
	f.load(keptYAML)
	f.now = f.now.Add(time.Minute)
	manualWeek(t, f.now, "b", "codex", 0)
	if f.alert() != "" {
		t.Fatal("offered a used-up destination")
	}
}

func TestTransferOffStopsCrossingsAndKeepsBack(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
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
	// Neither there nor, unasked, back on Opus: main and side requests alike stop with the band's control named.
	manualRequest(t, "s1", transferSource, transferMain, "", "Press “Back to requested model” in the band to leave the route.")
	manualRequest(t, "s1", "claude-haiku-4-5", transferSide, "", "Press “Back to requested model” in the band to leave the route.")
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
	raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte("policy: {transfer: {mode: off, remind_below_percent: 5}}")})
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

// The real host serves one turn. Neither a preview nor the owner's successive
// reads can spend a second one, reserve a choice or change the binding.
func TestOwnedReminder(t *testing.T) {
	var calls atomic.Int32
	count := func(w http.ResponseWriter, r *http.Request) { calls.Add(1); answer(w, r) }
	script := map[string][]upstreamReply{}
	for _, name := range []string{"A", "B", "C", "X"} {
		script[name] = []upstreamReply{count, count}
	}
	s := pluginService(t, 0, script)
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	var reg []core.Registered
	now := time.Now()
	reset := now.Add(time.Hour).Format(time.RFC3339Nano)
	for i, name := range []string{"A", "B", "C"} {
		id := s.id(name)
		reg = append(reg, core.Registered{ID: id, Provider: "claude", Models: []string{contractModel}})
		state.ReadUsage(id, "claude", []byte(fmt.Sprintf(`{"five_hour":{"utilization":%d,"resets_at":%q},"seven_day":{"utilization":%d,"resets_at":%q},"seven_day_opus":null}`, []int{93, 20, 100}[i], reset, []int{10, 85, 0}[i], reset)), now)
	}
	state.UpdateRegistry(reg)
	read := func() string {
		t.Helper()
		status, doc := ownedGet(t, s, contractKey, "claude:same", nil)
		if status != 200 || doc.Get("ack").Exists() || doc.Get("session.route").Exists() {
			t.Fatal("unexpected command or route")
		}
		return doc.Get("session.reminder.episode").Str
	}
	if read() != "" {
		t.Fatal("enabled by default")
	}
	status, doc := previewDraft(t, `{"transfer":{"remind_below_percent":20}}`, opusRequest)
	if status != 200 || doc.Get("preview.reminder").Exists() || read() != "" {
		t.Fatalf("preview %d %s", status, doc.Get("preview.reminder"))
	}
	f := transferFixture{t: t}
	f.load("policy: {transfer: {remind_below_percent: 20}}")
	first := read()
	if first == "" {
		t.Fatal("expected 15% weekly, the best of 7%, 15% and zero")
	}
	for range 3 {
		snap := bandCommand(t, contractKey, "same", "", "")
		v := snap.Sessions["same"]
		if v == nil || v.Reminder == nil || v.Reminder.Episode != first || v.Reminder.Window != "7d" || v.Reminder.Remaining < .1499 || v.Reminder.Remaining > .1501 || !v.Reminder.ObservedAt.Equal(now) || v.Fallback != nil || v.Route != nil || v.ExtraChoice != nil || len(snap.Acks) != 0 || read() != first {
			t.Fatal("band and command should read the same single weekly reminder")
		}
	}
	f.load("policy: {transfer: {mode: off}}")
	if read() != "" {
		t.Fatal("off left a pending notice")
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("upstream requests %d, want one", got)
	}
}
