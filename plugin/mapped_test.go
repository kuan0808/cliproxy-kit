package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
	session "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// Exercise a real authenticated main success, the band resource and the next
// turn through the host. Count actual upstream writes, including side traffic.
func mappedSession(t *testing.T) (*contractService, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	count := func(w http.ResponseWriter, r *http.Request) { calls.Add(1); answer(w, r) }
	script := map[string][]upstreamReply{}
	for _, name := range []string{"A", "B", "C", "X"} {
		script[name] = []upstreamReply{count, count, count, count}
	}
	s := pluginService(t, 0, script)
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	// Read what the host actually published, including later removals.
	host := callHost
	t.Cleanup(func() { callHost = host })
	callHost = func(method string, payload any) (json.RawMessage, error) {
		if method != pluginabi.MethodHostAuthModels {
			return host(method, payload)
		}
		var out pluginapi.HostAuthModelsResponse
		for id, name := range s.names {
			row := pluginapi.HostAuthModels{ID: id, Provider: "claude"}
			if name == "X" {
				row.Provider = "codex"
			}
			for _, m := range cliproxy.GlobalModelRegistry().GetModelsForClient(id) {
				row.Models = append(row.Models, m.ID)
			}
			out.Credentials = append(out.Credentials, row)
		}
		return json.Marshal(out)
	}
	now := time.Now()
	for _, name := range []string{"A", "B", "C"} {
		manualWeek(t, now, s.id(name), "claude", 0)

	}
	manualWeek(t, now, s.id("X"), "codex", 0.6)
	readServed()
	(&transferFixture{t: t}).load(otherYAML)
	return s, &calls
}

func mappedBand(t *testing.T, key string, cmd map[string]any) gjson.Result {
	t.Helper()
	h := http.Header{"X-Band-Session": {"same"}, "X-Band-Model": {contractModel}, "Authorization": {"Bearer " + key}}
	if cmd != nil {
		h.Set("X-Band-Command", url.PathEscape(string(mustJSON(t, cmd))))
	}
	code, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil)
	if code != 200 || !json.Valid(body) {
		t.Fatalf("band response %d", code)
	}
	return gjson.ParseBytes(body)
}

func mappedPress(t *testing.T, action string) map[string]any {
	t.Helper()
	snap := mappedBand(t, contractKey, nil)
	v := snap.Get("sessions.same")
	q := v.Get("fallback")
	if q.Get("status").Str != "pending" || q.Get("episode").Str == "" || q.Get("model").Str != contractCodexModel || q.Get("provider").Str != "codex" || !v.Get("generation").Exists() {
		t.Fatalf("expected an owned offer, got %s", q)
	}
	return map[string]any{"action": action, "session": "same", "command_id": "first", "generation": v.Get("generation").Uint(), "episode": q.Get("episode").Str, "source": contractModel, "provider": "codex", "model": contractCodexModel, "boot_id": snap.Get("boot_id").Str}
}

func TestMappedChoice(t *testing.T) {
	s, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	for range 2 {
		doc := mappedBand(t, contractKey, cmd)
		if doc.Get("acks.0.status").Str != "applied" || doc.Get("sessions.same.fallback.status").Str != "accepted" || calls.Load() != 1 {
			t.Fatalf("press %s, writes %d", doc.Get("acks"), calls.Load())
		}
	}
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	if got := s.servedBy(t, 2); got != "X" || calls.Load() != 2 {
		t.Fatalf("received by %s, writes %d", got, calls.Load())
	}
}

func TestMappedDecline(t *testing.T) {
	s, calls := mappedSession(t)
	cmd := mappedPress(t, "keep")
	acceptKey(secondContractKey)
	if other := mappedBand(t, secondContractKey, cmd); other.Get("sessions.same").Exists() || other.Get("acks.0.reason").Str != "not_owned" {
		t.Fatal("other caller answered")
	}
	if got := mappedBand(t, contractKey, cmd); got.Get("acks.0.status").Str != "applied" {
		t.Fatal(got.Get("acks"))
	}
	(&transferFixture{t: t}).load(otherYAML)
	for range 3 {
		if got := mappedBand(t, contractKey, nil); got.Get("sessions.same.fallback.status").Str != "refused" || got.Get("sessions.same.route").Exists() {
			t.Fatal("reopened refusal")
		}
	}
	cmd["action"] = "use"
	if got := mappedBand(t, contractKey, cmd); got.Get("acks.0.reason").Str != "command_id_reused" {
		t.Fatal(got.Get("acks"))
	}
	cmd["command_id"] = "replay"
	if got := mappedBand(t, contractKey, cmd); got.Get("acks.0.status").Str != "rejected" || calls.Load() != 1 {
		t.Fatal("decline replay")
	}
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	if s.servedBy(t, 2) == "X" || calls.Load() != 2 {
		t.Fatal("ignored step sent history")
	}
}

func TestMappedDispatchChange(t *testing.T) {
	for _, change := range []string{"removed", "off", "rule", "source", "owner", "back", "oversized", "new cycle"} {
		t.Run(change, func(t *testing.T) {
			s, calls := mappedSession(t)
			cmd := mappedPress(t, "use")
			mappedBand(t, contractKey, cmd)
			h := nativeHeaders(messages, contractKey)
			scope := session.CallerScope(contractKey)
			id := core.RouteIdentity{Scope: scope, Protocol: "claude", Root: "claude:same", Purpose: core.PurposeMain}
			in := core.RouteInput{Session: "same", RequestedModel: contractModel, Available: []string{"claude", "codex"}, Identity: id}
			if d := state.Route(in); !d.Handled || d.Model != contractCodexModel {
				t.Fatalf("initial decision %+v", d)
			}
			intercept := core.InterceptInput{Session: "same", Format: "claude", Model: contractCodexModel, RequestedModel: contractModel, Identity: id}
			switch change {
			case "removed":
				state.UpdateRegistry(nil)
			case "off":
				(&transferFixture{t: t}).load(strings.ReplaceAll(modeSettings("off"), transferAlert, contractCodexModel))
			case "rule":
				(&transferFixture{t: t}).load(keptYAML)
			case "source":
				readMappedWeek(s.id("A"), 50)
			case "owner":
				intercept.Identity.Scope = session.CallerScope(secondContractKey)
			case "back":
				bandCommand(t, contractKey, "same", "back", "unroute")
			case "oversized":
				intercept.MaxOutput = 2000000
			case "new cycle":
				for _, n := range []string{"A", "B", "C"} {
					readMappedWeek(s.id(n), 100)
				}
			}
			if !state.Intercept(intercept).Terminate || calls.Load() != 1 {
				t.Fatal("stale routed request would reach receiver")
			}
			if change == "off" {
				if got := mappedBand(t, contractKey, nil); got.Get("sessions.same.fallback.status").Str != "suspended" {
					t.Fatal("missing suspension")
				}
				bandCommand(t, contractKey, "same", "back", "unroute")
			}
			if change == "back" || change == "off" {
				(&transferFixture{t: t}).load(otherYAML)
				if got := mappedBand(t, contractKey, nil); got.Get("sessions.same.fallback.status").Str != "ended" {
					t.Fatal("Back reopened question")
				}
				sendIdentity(t, s, messages, mainClaude, h, false)
				if s.servedBy(t, 2) == "X" {
					t.Fatal("Back did not end route")
				}
			}
		})
	}
}
func readMappedWeek(id string, used int) {
	now := time.Now()
	state.ReadUsage(id, "claude", []byte(fmt.Sprintf(`{"five_hour":null,"seven_day":{"utilization":%d,"resets_at":%q}}`, used, now.Add(24*time.Hour).Format(time.RFC3339Nano))), now)
}

func TestMappedStalePress(t *testing.T) {
	for _, change := range []string{"off-on", "edited", "wrong receiver", "stale generation", "new registration", "recovered", "wrong boot", "payer-free polling"} {
		t.Run(change, func(t *testing.T) {
			s, calls := mappedSession(t)
			cmd := mappedPress(t, "use")
			f := transferFixture{t: t}
			switch change {
			case "off-on":
				f.load(modeSettings("off"))
				f.load(otherYAML)
			case "edited":
				f.load(keptYAML)
			case "wrong receiver":
				cmd["model"] = transferAlert
			case "stale generation":
				cmd["generation"] = 999
			case "new registration":
				state.UpdateInventory([]core.CredInfo{{ID: s.id("A"), Provider: "claude"}, {ID: "new", Provider: "claude"}, {ID: s.id("X"), Provider: "codex"}})
			case "recovered":
				readMappedWeek(s.id("A"), 10)
			case "wrong boot":
				cmd["boot_id"] = "old"
			case "payer-free polling":
				f.load(otherYAML)
			}
			got := mappedBand(t, contractKey, cmd)
			if got.Get("sessions.same.route").Exists() != (change == "payer-free polling") || calls.Load() != 1 || change != "payer-free polling" && got.Get("acks.0.reason").Str == "" {
				t.Fatalf("ack %s", got.Get("acks"))
			}
		})
	}
}

func TestMappedSideAndMode(t *testing.T) {
	s, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	mappedBand(t, contractKey, cmd)
	owner := nativeHeaders(messages, contractKey)
	f := transferFixture{t: t}
	f.load(strings.ReplaceAll(modeSettings("off"), transferAlert, contractCodexModel))
	if got := mappedBand(t, contractKey, nil); got.Get("sessions.same.fallback.status").Str != "suspended" || calls.Load() != 1 {
		t.Fatal("Off failed to suspend")
	}
	f.load(strings.ReplaceAll(modeSettings("manual"), transferAlert, contractCodexModel))
	sendIdentity(t, s, messages, mainClaude, owner, false)
	if s.servedBy(t, 2) != "X" {
		t.Fatal("manual lost chosen route")
	}
	side := strings.ReplaceAll(mainClaude, contractModel, contractOtherModel)
	side = side[:strings.Index(side, `,"tools"`)] + "}"
	sendIdentity(t, s, messages, side, owner, false)
	if s.servedBy(t, 3) != "X" || calls.Load() != 3 {
		t.Fatal("side request did not follow chosen route")
	}
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, secondContractKey), false)
	if s.servedBy(t, 4) == "X" || calls.Load() != 4 {
		t.Fatal("same session ID lent another principal a route")
	}
	if got := mappedBand(t, contractKey, nil); got.Get("sessions.same.fallback").Exists() {
		t.Fatal("ambiguous owner kept an offer")
	}
}

func TestMappedRestartAndRecovery(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
	v := f.session()
	if v.Fallback == nil {
		t.Fatal("no question")
	}
	cmd := map[string]any{"command_id": "keep", "session": "s1", "action": "keep", "boot_id": "boot", "source": transferSource, "provider": "codex", "model": transferAlert, "episode": v.Fallback.Episode, "generation": v.Generation}
	manualRead(t, "owner", cmd, 200)
	if got := f.session().Fallback; got == nil || got.Status != "refused" {
		t.Fatal("decline")
	}
	saved := state.Export()
	state = core.New("next", func() time.Time { return f.now })
	f.load(keptYAML)
	state.Import(saved)
	f.accounts()
	manualOwner(f.now, transferSource)
	if f.alert() != "" {
		t.Fatal("restart rearmed a declined question")
	}
	f.now = f.now.Add(2 * time.Hour)
	for _, id := range []string{"a", "a2", "b"} {
		provider, left := "claude", 0.0
		if id == "b" {
			provider, left = "codex", 0.6
		}
		state.MergeWindows(id, provider, []core.Window{{Kind: core.KindWeekly, Remaining: left, ObservedAt: f.now, ResetAt: f.now.Add(time.Hour), Source: "poll"}})
	}
	if f.alert() == "" {
		t.Fatal("new cycle did not rearm")
	}
}

func TestMappedHistory(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
	v := f.session()
	q := v.Fallback
	if q == nil {
		t.Fatal("no offer")
	}
	cmd := map[string]any{"command_id": "choose", "session": "s1", "boot_id": "boot", "action": "use", "source": q.Source, "provider": q.Provider, "model": q.Model, "generation": v.Generation, "episode": q.Episode}
	for range 2 {
		manualRead(t, "owner", cmd, 200)
	}
	f.send(map[string]string{"action": "unroute"})
	manualRead(t, "owner", cmd, 200)
	var events []string
	for _, e := range state.TakeLog() {
		if e.Ev == core.EventRoute || e.Ev == core.EventRouteEnd {
			if e.Model != q.Model || e.Provider != q.Provider || e.Note != "user" || e.Ev == core.EventRoute && (e.Cause == nil || e.Cause.Model != q.Source) {
				t.Fatalf("bad history %+v", e)
			}
			events = append(events, e.Ev)
		}
	}
	if strings.Join(events, ",") != "route,route-end" || f.session().Route != nil {
		t.Fatalf("replayed history %v", events)
	}
}

func TestMappedRecoveryBetweenTurns(t *testing.T) {
	s, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	mappedBand(t, contractKey, cmd)
	readMappedWeek(s.id("A"), 5)
	readMappedWeek(s.id("A"), 100)
	if got := mappedBand(t, contractKey, nil).Get("sessions.same.fallback"); got.Get("status").Str != "ended" || got.Get("reason").Str != "source_available" {
		t.Fatalf("old route still claims a new exhaustion %s", got)
	}
	id := core.RouteIdentity{Scope: session.CallerScope(contractKey), Protocol: "claude", Root: "claude:same", Purpose: core.PurposeMain}
	if state.Route(core.RouteInput{Session: "same", RequestedModel: contractModel, Available: []string{"claude", "codex"}, Identity: id}).Handled || calls.Load() != 1 {
		t.Fatal("old choice sent after recovery")
	}
}

func TestMappedNoOwner(t *testing.T) {
	_, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	acceptKey(secondContractKey)
	doc := mappedBand(t, secondContractKey, cmd)
	if doc.Get("sessions.same").Exists() || doc.Get("acks.0.status").Str != "rejected" || calls.Load() != 1 {
		t.Fatal("wrong caller sent a request")
	}
}

func TestMappedConcurrentPress(t *testing.T) {
	_, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	acceptKey(secondContractKey)
	start := make(chan struct{})
	replies := make(chan string, 2)
	for _, key := range []string{contractKey, secondContractKey} {
		raw := url.PathEscape(string(mustJSON(t, cmd)))
		go func() {
			<-start
			h := http.Header{"X-Band-Session": {"same"}, "X-Band-Model": {contractModel}, "Authorization": {"Bearer " + key}, "X-Band-Command": {raw}}
			_, body := resourceGetQuiet("/v0/resource/plugins/quota-pilot/band", h, nil)
			got := gjson.ParseBytes(body)
			if key == secondContractKey && (got.Get("sessions.same").Exists() || got.Get("acks.0.reason").Str != "not_owned") {
				t.Error("leaked between concurrent callers")
			}
			replies <- got.Get("acks.0.status").Str
		}()
	}
	close(start)
	a, b := <-replies, <-replies
	if a == b || a != "applied" && b != "applied" || calls.Load() != 1 {
		t.Fatalf("concurrent outcomes %s %s", a, b)
	}
}

func TestMappedBandModel(t *testing.T) {
	_, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	for _, tc := range []struct{ header, status string }{{"sonnet", "rejected"}, {"opus[1m]", "applied"}} {
		cmd["command_id"] = tc.header
		h := http.Header{"X-Band-Session": {"same"}, "X-Band-Model": {url.PathEscape(tc.header)}, "Authorization": {"Bearer " + contractKey}, "X-Band-Command": {url.PathEscape(string(mustJSON(t, cmd)))}}
		_, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil)
		if gjson.GetBytes(body, "acks.0.status").Str != tc.status || calls.Load() != 1 {
			t.Fatalf("selection %s: %s", tc.header, gjson.GetBytes(body, "acks"))
		}
	}
}

func TestMappedDraftEdit(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
	v := f.session()
	q := v.Fallback
	if q == nil {
		t.Fatal("missing question")
	}
	cmd := map[string]any{"command_id": "choose", "session": "s1", "boot_id": "boot", "action": "use", "source": q.Source, "provider": q.Provider, "model": q.Model, "generation": v.Generation, "episode": q.Episode}
	manualRead(t, "owner", cmd, 200)
	req := core.DraftRequest{Provider: "claude", Model: transferSource}
	draft := state.Config()
	draft.ReplacementOrder = nil
	preview, _, _ := state.CompareDraft(draft, req)
	if preview.RoutesEnding != 1 || f.session().Fallback.Status != "accepted" {
		t.Fatal("draft must warn without changing the route")
	}
	f.load(otherYAML)
	f.load(keptYAML)
	if got := f.session().Fallback; got == nil || got.Status != "ended" || got.Reason != core.OfferRuleChanged {
		t.Fatal("restoring a removed step revived an old choice")
	}
}

// Simulate the host withdrawing X between quota polls. Its credential
// still exists. The cached plugin view alone would allow the crossing.
func TestMappedRegistrationWithdrawn(t *testing.T) {
	for _, when := range []string{"press", "dispatch"} {
		t.Run(when, func(t *testing.T) {
			s, calls := mappedSession(t)
			cmd := mappedPress(t, "use")
			if when == "dispatch" {
				if mappedBand(t, contractKey, cmd).Get("acks.0.status").Str != "applied" {
					t.Fatal("choice unavailable")
				}
			}
			cliproxy.GlobalModelRegistry().UnregisterClient(s.id("X"))
			if when == "press" {
				got := mappedBand(t, contractKey, cmd)
				if got.Get("acks.0.reason").Str != core.StepUnchecked || got.Get("sessions.same.route").Exists() {
					t.Fatalf("stale registration: %s", got.Get("acks"))
				}
			} else {
				err := postIdentity(t.Context(), s.url+messages, mainClaude, nativeHeaders(messages, contractKey))
				if err == nil || !strings.Contains(err.Error(), "HTTP 400,") {
					t.Fatalf("expected stop before auth selection, got %v", err)
				}
				got := mappedBand(t, contractKey, nil)
				if got.Get("sessions.same.fallback.reason").Str != core.StepUnchecked || got.Get("sessions.same.route").Exists() {
					t.Fatalf("missing reason: %s", got.Get("sessions.same.fallback"))
				}
			}
			if calls.Load() != 1 || len(s.scheduler.requests()) != 1 {
				t.Fatal("unavailable model reached credential selection or upstream")
			}
		})
	}
}

// A route that stops qualifying ends with its cause. A request Route did not
// rewrite carries no crossing, so it reaches the model its client asked for.
func TestMappedRouteLapse(t *testing.T) {
	side := strings.ReplaceAll(mainClaude, contractModel, contractOtherModel)
	side = side[:strings.Index(side, `,"tools"`)] + "}"
	sonnet := strings.ReplaceAll(mainClaude, contractModel, contractOtherModel)
	for _, c := range []struct{ change, reason, before string }{
		{"model", "model_changed", "accepted"}, {"refill", "source_available", "ended"}, {"rule", "rule_changed", "ended"},
	} {
		t.Run(c.change, func(t *testing.T) {
			s, calls := mappedSession(t)
			owner := nativeHeaders(messages, contractKey)
			cmd := mappedPress(t, "use")
			mappedBand(t, contractKey, cmd)
			bodies := []string{side, mainClaude}
			switch c.change {
			case "model":
				bodies = []string{sonnet, side}
			case "refill":
				readMappedWeek(s.id("A"), 50)
			case "rule":
				(&transferFixture{t: t}).load(keptYAML)
			}
			// The cause shows at once, as one ended record, before the next request and any new question.
			for range 2 {
				f := mappedBand(t, contractKey, nil).Get("sessions.same.fallback")
				if f.Get("status").Str != c.before || f.Get("episode").Str != cmd["episode"] || c.before == "ended" && f.Get("reason").Str != c.reason {
					t.Fatalf("before the next request the band shows %s, want %s with %s", f, c.before, c.reason)
				}
			}
			for i, body := range bodies {
				sendIdentity(t, s, messages, body, owner, false)
				if got := s.servedBy(t, i+2); got == "X" || got == "" || calls.Load() != int32(i+2) {
					t.Fatalf("request %d served by %q, writes %d", i+2, got, calls.Load())
				}
			}
			q := mappedBand(t, contractKey, nil).Get("sessions.same")
			if q.Get("route").Exists() {
				t.Fatal("lapsed route kept")
			}
			f := q.Get("fallback")
			if c.change == "rule" && f.Get("status").Str == "pending" && f.Get("episode").Str != cmd["episode"] {
				return
			}
			if f.Get("status").Str != "ended" || f.Get("reason").Str != c.reason || f.Get("episode").Str != cmd["episode"] {
				t.Fatalf("band shows %s, want ended with %s", f, c.reason)
			}
		})
	}
}

// What happened stays on the band until OK or a new episode, across polls
// and later quota reads.
func TestMappedOutcomeStays(t *testing.T) {
	for _, c := range []struct{ answer, want, reason string }{
		{"", "expired", "source_available"}, {"use", "ended", "source_available"},
		{"keep", "refused", ""}, {"back", "ended", "user"},
	} {
		t.Run(c.want+"/"+c.answer, func(t *testing.T) {
			s, _ := mappedSession(t)
			cmd := mappedPress(t, "use")
			switch c.answer {
			case "use", "back":
				mappedBand(t, contractKey, cmd)
			case "keep":
				cmd["action"] = "keep"
				mappedBand(t, contractKey, cmd)
			}
			if c.answer == "back" {
				bandCommand(t, contractKey, "same", "back", "unroute")
			}
			readMappedWeek(s.id("A"), 50)
			for range 3 {
				f := mappedBand(t, contractKey, nil).Get("sessions.same.fallback")
				if f.Get("status").Str != c.want || f.Get("reason").Str != c.reason || f.Get("episode").Str != cmd["episode"] {
					t.Fatalf("band shows %s, want %s with %q", f, c.want, c.reason)
				}
				readMappedWeek(s.id("A"), 40)
			}
		})
	}
}

// Turning asking off says so, not that the order changed.
func TestMappedModeChangeCause(t *testing.T) {
	mappedSession(t)
	cmd := mappedPress(t, "use")
	(&transferFixture{t: t}).load(strings.ReplaceAll(modeSettings("manual"), transferAlert, contractCodexModel))
	f := mappedBand(t, contractKey, nil).Get("sessions.same.fallback")
	if f.Get("status").Str != "expired" || f.Get("reason").Str != "transfer_manual" || f.Get("episode").Str != cmd["episode"] {
		t.Fatalf("band shows %s, want expired with transfer_manual", f)
	}
}

// The owner's Back answers the episode like a refusal, across a restart.
func TestMappedBackSurvivesRestart(t *testing.T) {
	f := newTransferFixture(t, keptYAML)
	v := f.session()
	q := v.Fallback
	if q == nil {
		t.Fatal("no offer")
	}
	manualRead(t, "owner", map[string]any{"command_id": "choose", "session": "s1", "boot_id": "boot", "action": "use", "source": q.Source, "provider": q.Provider, "model": q.Model, "generation": v.Generation, "episode": q.Episode}, 200)
	f.send(map[string]string{"action": "unroute"})
	if got := f.session().Fallback; got == nil || got.Status != "ended" || got.Reason != "user" {
		t.Fatalf("Back recorded %+v", got)
	}
	saved := state.Export()
	state = core.New("next", func() time.Time { return f.now })
	f.load(keptYAML)
	state.Import(saved)
	f.accounts()
	manualOwner(f.now, transferSource)
	if got := f.session().Fallback; got == nil || got.Status != "ended" || got.Episode != q.Episode {
		t.Fatalf("restart reopened a question the owner ended: %+v", got)
	}
}

// A route that ended while provider changes are off says it ended, not that it is paused.
func TestMappedEndedNotPaused(t *testing.T) {
	mappedSession(t)
	cmd := mappedPress(t, "use")
	mappedBand(t, contractKey, cmd)
	(&transferFixture{t: t}).load(modeSettings("off"))
	f := mappedBand(t, contractKey, nil).Get("sessions.same.fallback")
	if f.Get("status").Str != "ended" || f.Get("reason").Str != "rule_changed" || f.Get("episode").Str != cmd["episode"] {
		t.Fatalf("band shows %s, want ended with rule_changed", f)
	}
}

// An episode that ended while provider changes are off leaves no route behind:
// the next request reaches the model it asked for.
func TestMappedEndedWhileOff(t *testing.T) {
	s, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	mappedBand(t, contractKey, cmd)
	(&transferFixture{t: t}).load(strings.ReplaceAll(modeSettings("off"), transferAlert, contractCodexModel))
	if f := mappedBand(t, contractKey, nil).Get("sessions.same.fallback"); f.Get("status").Str != "suspended" {
		t.Fatalf("band shows %s, want suspended", f)
	}
	readMappedWeek(s.id("A"), 50)
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	if got := s.servedBy(t, 2); got == "X" || got == "" || calls.Load() != 2 {
		t.Fatalf("served by %q, writes %d", got, calls.Load())
	}
	v := mappedBand(t, contractKey, nil).Get("sessions.same")
	if v.Get("route").Exists() || v.Get("fallback.status").Str != "ended" || v.Get("fallback.reason").Str != "source_available" {
		t.Fatalf("band shows %s, want the route removed and ended with source_available", v)
	}
}

// A model change ends an accepted route even while provider changes are off:
// the turn and its side traffic reach the model asked for, and the band says why.
func TestMappedModelChangeWhileOff(t *testing.T) {
	s, calls := mappedSession(t)
	cmd := mappedPress(t, "use")
	mappedBand(t, contractKey, cmd)
	(&transferFixture{t: t}).load(strings.ReplaceAll(modeSettings("off"), transferAlert, contractCodexModel))
	if f := mappedBand(t, contractKey, nil).Get("sessions.same.fallback"); f.Get("status").Str != "suspended" {
		t.Fatalf("band shows %s, want suspended", f)
	}
	owner := nativeHeaders(messages, contractKey)
	side := strings.ReplaceAll(mainClaude, contractModel, contractOtherModel)
	side = side[:strings.Index(side, `,"tools"`)] + "}"
	for i, body := range []string{strings.ReplaceAll(mainClaude, contractModel, contractOtherModel), side} {
		sendIdentity(t, s, messages, body, owner, false)
		if got := s.servedBy(t, i+2); got == "X" || got == "" || calls.Load() != int32(i+2) {
			t.Fatalf("request %d served by %q, writes %d", i+2, got, calls.Load())
		}
	}
	v := mappedBand(t, contractKey, nil).Get("sessions.same")
	if v.Get("route").Exists() || v.Get("fallback.status").Str != "ended" || v.Get("fallback.reason").Str != "model_changed" {
		t.Fatalf("band shows %s, want the route removed and ended with model_changed", v)
	}
}
