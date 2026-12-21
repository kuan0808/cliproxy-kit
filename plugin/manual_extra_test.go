package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/kuan0808/cliproxy-kit/plugin/core"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

func extraBand(t *testing.T, key string, cmd map[string]any) gjson.Result {
	t.Helper()
	h := http.Header{"X-Band-Session": {"s1"}, "Authorization": {"Bearer " + key}}
	if cmd != nil {
		h.Set("X-Band-Command", url.PathEscape(string(mustJSON(t, cmd))))
	}
	status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil)
	if status != http.StatusOK || !json.Valid(body) {
		t.Fatalf("band response %d", status)
	}
	return gjson.ParseBytes(body)
}

// Seed only the starting binding. All subsequent picks run through the plugin.
func manualStart(t *testing.T, from, to string) (*extraRun, map[string]any) {
	t.Helper()
	return manualCase(t, from, to, extraSetup{})
}

func manualCase(t *testing.T, from, to string, setup extraSetup) (*extraRun, map[string]any) {
	t.Helper()
	setup.carrier, setup.extra, setup.first = to, scoutExtra, from
	if setup.rules == nil {
		setup.rules = []string{opusRule(", manual: true")}
	}
	r := startExtraRun(t, setup)
	pick := r.s.scheduler.answer
	r.s.scheduler.answer = func(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		pick(req) // Observe the joined request before seeding its starting account.
		return pluginapi.SchedulerPickResponse{AuthID: r.s.id(from), Handled: true}
	}
	body := mainClaude
	if setup.thread {
		body = strings.Replace(mainClaude, "{", `{"thread":{"type":"create"},`, 1)
	}
	r.turn(t, "s1", body, nil)
	r.s.scheduler.answer = pick
	band := extraBand(t, contractKey, nil)
	return r, map[string]any{"action": "extra_usage", "session": "s1", "command_id": "prefer", "boot_id": band.Get("boot_id").Str,
		"generation": band.Get("sessions.s1.generation").Uint(), "model": contractModel, "auth_id": opaqueOf(r.s.id(to))}
}

func TestManualExtraThroughTheBand(t *testing.T) {
	ids := joinable(t)
	for _, pair := range []string{"BC", "CB"} {
		t.Run(pair, func(t *testing.T) {
			from, to := pair[:1], pair[1:]
			r, cmd := manualStart(t, from, to)
			before := len(r.s.scheduler.requests())
			band := extraBand(t, contractKey, cmd)
			ack := band.Get("acks.0")
			if !ids && (ack.Get("status").Str != "rejected" || band.Get("sessions.s1.extra_choice").Exists()) {
				t.Fatal("accepted without an observed join")
			}
			if ids && (ack.Get("status").Str != "applied" || ack.Get("reason").Str != "conditional" || !ack.Get("generation").Exists() || ack.Get("expires_at").Time().Sub(ack.Get("at").Time()) != 10*time.Minute) {
				t.Errorf("conditional acknowledgement = %s", ack.Raw)
			}
			if band.Get("sessions.s1.auth_id").Str != opaqueOf(r.s.id(from)) || band.Get("sessions.s1.last_switch").Exists() || before != len(r.s.scheduler.requests()) || len(sharedRecords(r.s)) != r.seen {
				t.Fatal("press moved or sent")
			}
			attempts, offer := r.turn(t, "s1", mainClaude, nil)
			t.Logf("first offer %s, attempts %s", offer, attempts)
			if !ids && (offer != "ABC" || attempts != from+"A"+to) {
				t.Fatalf("unjoined control: %s on %s", attempts, offer)
			}
			if ids && (offer != "ABC" || attempts != to || sessionExtra(t, "s1").Get("permission").Str != "manual") {
				t.Fatal("manual target did not serve alone")
			}
		})
	}
}

// The host keeps thread owners across tests, so each created message
// needs an id unique to this service's synthetic sign-in.
func manualThread(t *testing.T, now func() time.Time) (*extraRun, map[string]any, string) {
	t.Helper()
	id := "msg_" + uuid.NewString()
	create := func(w http.ResponseWriter, _ *http.Request) {
		streamHeaders(w)
		sse(w, strings.Replace(claudeStart, "msg_1", id, 1), claudeText, claudeEnd)
	}
	r, cmd := manualCase(t, "B", "C", extraSetup{now: now, thread: true, replies: map[string][]upstreamReply{"B": {create}}})
	return r, cmd, strings.Replace(mainClaude, "{", `{"thread":{"type":"continue","previous_message_id":"`+id+`"},`, 1)
}

// The plugin ends this continuation before the scheduler. Only the native
// stateless resend reaches the first pick.
func TestManualThreadContinuation(t *testing.T) {
	if !joinable(t) {
		t.Skip("host cannot join picks")
	}
	r, cmd, body := manualThread(t, nil)
	extraBand(t, contractKey, cmd)
	picks := len(r.s.scheduler.requests())

	req, err := http.NewRequestWithContext(t.Context(), "POST", r.s.url+messages, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header = nativeHeaders(messages, contractKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Claude-Code-Session-Id", "s1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil || resp.StatusCode != 400 || !strings.Contains(string(raw), "thread_unsupported_request") || picks != len(r.s.scheduler.requests()) || r.seen != len(sharedRecords(r.s)) {
		t.Fatalf("continuation %d: %s", resp.StatusCode, raw)
	}
	if got := extraBand(t, contractKey, nil).Get("sessions.s1.extra_choice.status").Str; got != "pending" {
		t.Fatalf("choice %s", got)
	}
	if attempts, offer := r.turn(t, "s1", mainClaude, nil); attempts != "C" || offer != "ABC" || len(r.s.scheduler.requests()) != picks+1 {
		t.Fatalf("resend %s on %s", attempts, offer)
	}
}

func TestManualIncludedAndRevalidation(t *testing.T) {
	if !joinable(t) {
		t.Skip("host cannot join picks")
	}
	low := func() (int, string) {
		status, body := usedUpAt("", time.Now().Add(3*time.Hour))
		return status, strings.ReplaceAll(body, "100,", "90,")
	}
	unknown := func() (int, string) { return 200, `{"five_hour":{"utilization":10}}` }
	for _, tc := range []struct {
		name, peer, body, expected, reason string
		read                               func() (int, string)
	}{
		{"low peer", "A", mainClaude, "A", "included_service", low},
		{"unknown peer", "A", mainClaude, "B", "included_unknown", unknown},
		{"own quota", "B", mainClaude, "B", "included_service", low},
		{"uncovered advisor", "", strings.Replace(mainClaude, `"tools":[`, `"tools":[{"type":"advisor_20260301","model":"`+contractOtherModel+`"},`, 1), "B", "extra_model_uncovered", nil},
		{"Fast", "", strings.Replace(mainClaude, "{", `{"speed":"fast",`, 1), "B", "extra_request_unverified", nil},
		{"unknown mode", "", strings.Replace(mainClaude, "{", `{"service_tier":"auto",`, 1), "B", "extra_request_unverified", nil},
		{"revoke", "", mainClaude, "B", "extra_scope_inactive", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var shift atomic.Int64
			now := func() time.Time { return time.Now().Add(time.Duration(shift.Load())) }
			setup := extraSetup{now: now, replies: map[string][]upstreamReply{"A": nil, "B": nil}}
			r, cmd := manualCase(t, "B", "C", setup)
			if ack := extraBand(t, contractKey, cmd).Get("acks.0"); ack.Get("status").Str != "applied" {
				t.Fatalf("ack: %s", ack.Raw)
			}
			if tc.name == "revoke" {
				if _, err := handleMethod(pluginabi.MethodPluginReconfigure, mustJSON(t, map[string]any{"config_yaml": []byte("policy: {}")})); err != nil {
					t.Fatal(err)
				}
			}
			if tc.read != nil {
				shift.Store(int64(2 * time.Minute))
				_, body := tc.read()
				state.ReadUsage(r.s.id(tc.peer), "claude", []byte(body), now())
			}
			attempts, offer := r.turn(t, "s1", tc.body, nil)
			c := extraBand(t, contractKey, nil).Get("sessions.s1.extra_choice")
			if attempts != tc.expected || offer != "ABC" || c.Get("reason_code").Str != tc.reason || c.Get("status").Str != "closed" {
				t.Fatalf("attempts %s on %s, choice %s", attempts, offer, c.Raw)
			}
		})
	}
}

func TestManualPlacementRechecksBeforeWarmReturn(t *testing.T) {
	if !joinable(t) {
		t.Skip("host cannot join picks")
	}
	for _, tc := range []struct {
		name, attempts, offers string
		replies                map[string][]upstreamReply
	}{
		{"baseline confirms", "ABC", "ABC BC C", nil},
		{"another accepts", "AB", "ABC BC", map[string][]upstreamReply{"B": nil}},
		{"target refused", "CB", "ABC AB", map[string][]upstreamReply{"C": {answer, unifiedRejection}, "B": nil}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, cmd := manualCase(t, "B", "C", extraSetup{replies: tc.replies})
			ack := extraBand(t, contractKey, cmd).Get("acks.0")
			if ack.Get("status").Str != "applied" {
				t.Fatalf("ack: %s", ack.Raw)
			}
			if tc.name != "target refused" {
				if attempts, _ := r.turn(t, "s1", mainClaude, nil); attempts != "C" {
					t.Fatalf("placement %s", attempts)
				}
				v := extraBand(t, contractKey, nil).Get("sessions.s1")
				if v.Get("last_switch.to").Str != cmd["auth_id"] || v.Get("generation").Uint() != ack.Get("generation").Uint()+1 {
					t.Fatalf("placement did not move on success")
				}
				if dup := extraBand(t, contractKey, cmd).Get("acks.0"); dup.Raw != ack.Raw {
					t.Fatal("duplicate changed the acknowledgement")
				}
			}
			start := len(r.s.scheduler.requests())
			attempts, _ := r.turn(t, "s1", mainClaude, nil)
			var offers []string
			for _, p := range r.s.scheduler.requests()[start:] {
				offers = append(offers, r.s.offered(p))
			}
			if attempts != tc.attempts || strings.Join(offers, " ") != tc.offers {
				t.Fatalf("attempts %s on %v", attempts, offers)
			}
			v := extraBand(t, contractKey, nil).Get("sessions.s1")
			if tc.name == "target refused" && v.Get("last_switch").Exists() {
				t.Fatal("refusal moved the session")
			}
			if v.Get("extra_usage.permission").Str == "manual" {
				t.Fatal("choice retained for a later pick")
			}
			if attempts, _ := r.turn(t, "s1", mainClaude, nil); attempts != tc.attempts[len(tc.attempts)-1:] {
				t.Fatalf("next turn %s", attempts)
			}
		})
	}
}

func TestManualBandRefusesInvalidPresses(t *testing.T) {
	r, cmd := manualStart(t, "B", "C")
	acceptKey(secondContractKey)
	if other := extraBand(t, secondContractKey, cmd); other.Get("sessions.s1").Exists() || other.Get("acks.0.status").Str != "rejected" {
		t.Fatal("another caller could choose")
	}
	for field, bad := range map[string]any{"boot_id": "old", "generation": 1, "auth_id": r.s.id("C"), "model": contractOtherModel, "command_id": ""} {
		good := cmd[field]
		cmd["command_id"] = field
		cmd[field] = bad
		if got := extraBand(t, contractKey, cmd); got.Get("acks.0.status").Str != "rejected" || got.Get("sessions.s1.extra_choice").Exists() {
			t.Errorf("accepted %s", field)
		}
		cmd[field] = good
	}
	for _, rules := range [][]string{{}, {opusRule(", manual: false")}, {opusRule(", automatic: true")}} {
		t.Run("manual off", func(t *testing.T) {
			_, cmd := manualCase(t, "B", "C", extraSetup{rules: rules})
			if got := extraBand(t, contractKey, cmd); got.Get("acks.0.status").Str != "rejected" || got.Get("sessions.s1.extra_choice").Exists() {
				t.Fatal("accepted with manual off")
			}
		})
	}
}

func TestManualBaselineCappedBeforeConfirmation(t *testing.T) {
	if !joinable(t) {
		t.Skip("host cannot join picks")
	}
	r, cmd := manualStart(t, "B", "C")
	extraBand(t, contractKey, cmd)
	if got, _ := r.turn(t, "s1", mainClaude, nil); got != "C" {
		t.Fatal(got)
	}
	r.s.manager.SetRetryConfig(0, 0, 2)
	for turn := range 2 {
		if turn > 0 {
			// Re-offer the same synthetic accounts for the independent second turn.
			for _, name := range []string{"A", "B"} {
				if _, _, err := r.s.manager.ResetQuota(coreauth.WithSkipPersist(t.Context()), r.s.id(name)); err != nil {
					t.Fatal(err)
				}
			}
		}
		before := len(r.s.scheduler.requests())
		h := nativeHeaders(messages, contractKey)
		h.Set("X-Claude-Code-Session-Id", "s1")
		if err := postIdentity(t.Context(), r.s.url+messages, mainClaude, h); err == nil || !strings.Contains(err.Error(), "HTTP 429") {
			t.Fatalf("turn %d: %v", turn, err)
		}
		records := r.s.records(t, r.seen+2)[r.seen:]
		r.seen += 2
		picks := r.s.scheduler.requests()[before:]
		if len(picks) != 2 || r.s.offered(picks[0]) != "ABC" || r.s.offered(picks[1]) != "BC" || !records[0].Failed || !records[1].Failed || records[0].AuthID != r.s.id("A") || records[1].AuthID != r.s.id("B") {
			t.Fatalf("turn %d: expected two refusals and no confirmation", turn)
		}
	}
}

func TestManualOtherRequestsFollowTheBinding(t *testing.T) {
	if !joinable(t) {
		t.Skip("host cannot join picks")
	}
	for _, mode := range []string{"active", "revoked"} {
		t.Run(mode, func(t *testing.T) {
			r, cmd := manualCase(t, "B", "C", extraSetup{replies: map[string][]upstreamReply{"A": nil}})
			extraBand(t, contractKey, cmd)
			if got, _ := r.turn(t, "s1", mainClaude, nil); got != "C" {
				t.Fatal(got)
			}
			if mode == "revoked" {
				if _, err := handleMethod(pluginabi.MethodPluginReconfigure, mustJSON(t, map[string]any{"config_yaml": []byte("policy: {}")})); err != nil {
					t.Fatal(err)
				}
			}
			child := nativeHeaders(messages, contractKey)
			child.Set("X-Claude-Code-Agent-Id", "child")
			for _, tc := range []struct {
				name, body string
				header     http.Header
			}{
				{"child", mainClaude, child},
				{"child thread", strings.Replace(mainClaude, "{", `{"thread":{"type":"create"},`, 1), child},
				{"title", strings.Split(mainClaude, `,"tools"`)[0] + "}", nil},
				{"fast", strings.Replace(mainClaude, "{", `{"speed":"fast",`, 1), nil},
				{"unknown", strings.Replace(mainClaude, "{", `{"service_tier":"auto",`, 1), nil},
				{"unjoined", mainClaude, nil},
			} {
				if tc.name == "unjoined" {
					r.s.scheduler.answer = func(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
						delete(req.Options.Metadata, "request_id")
						return pluginPick(req)
					}
				}
				attempts, offer := r.turn(t, "s1", tc.body, tc.header)
				if attempts != "C" || offer != "ABC" {
					t.Fatalf("%s: %s on %s", tc.name, attempts, offer)
				}
			}
			r.s.scheduler.answer = pluginPick
			for _, h := range []http.Header{nil, child} {
				if attempts, offer := r.turn(t, "s1", mainClaude, h); attempts != "A" || offer != "ABC" {
					t.Fatalf("parent move and child follow: %s on %s", attempts, offer)
				}
			}
		})
	}
}

// Keep the owner active through a child while the root binding ages out.
// The host still has the thread. It offers only its original account.
func TestManualUnboundThreadOmitsTarget(t *testing.T) {
	if !joinable(t) {
		t.Skip("host cannot join picks")
	}
	var offset atomic.Int64
	now := func() time.Time { return time.Now().Add(time.Duration(offset.Load())) }
	r, cmd, body := manualThread(t, now)
	offset.Store(int64(time.Hour))
	state.Observe(core.Usage{Provider: "claude", Model: contractModel, SessionID: "claude:s1:agent:child", ParentID: "claude:s1", ClientKey: contractKey, Failed: true, RequestedAt: now()})
	offset.Store(int64(24*time.Hour + time.Minute))
	state.Sweep()
	if _, ok := state.Export().Bindings["claude|claude:s1"]; ok {
		t.Fatal("fixture retained binding")
	}
	for _, name := range []string{"A", "B", "C"} {
		extra := ""
		if name == "C" {
			extra = scoutExtra
		}
		_, body := usedUpAt(extra, now().UTC())
		state.ReadUsage(r.s.id(name), "claude", []byte(body), now())
	}
	if ack := extraBand(t, contractKey, cmd).Get("acks.0"); ack.Get("status").Str != "applied" {
		t.Fatalf("ack: %s", ack.Raw)
	}

	attempts, offer := r.turn(t, "s1", body, nil)
	c := extraBand(t, contractKey, nil).Get("sessions.s1.extra_choice")
	if offer != "B" || attempts != "B" || c.Get("reason_code").Str != "not_offered" {
		t.Fatalf("attempts %s on %s, choice %s", attempts, offer, c.Raw)
	}
}

func TestPreferenceResourceIsOptInAndSharesOneReservation(t *testing.T) {
	r, start := manualStart(t, "B", "C")
	_, pool := ownedGet(t, r.s, contractKey, "claude:s1", nil)
	if pool.Get("session.extra_offer").Exists() || pool.Get("session.extra_choice").Exists() {
		t.Fatal("pool received a preference")
	}
	read := func(mode string, command map[string]any) gjson.Result {
		h := http.Header{"Authorization": {"Bearer " + contractKey}, "X-Quota-Session": {"claude:s1"}, "X-Quota-Preference": {mode}}
		if command != nil {
			h.Set("X-Quota-Session-Command", url.PathEscape(string(mustJSON(t, command))))
		}
		status, raw := resourceGet(t, ownedPath, h, nil)
		if status != 200 || strings.Contains(string(raw), contractKey) || strings.Contains(string(raw), "monthly_limit") {
			t.Fatal("unsafe reply")
		}
		return gjson.ParseBytes(raw)
	}
	if read("identify", nil).Get("session.extra_offer.selector").Str != r.selector {
		t.Fatal("no reference")
	}
	offer := read("view", nil).Get("session.extra_offer")
	if offer.Get("selector").Exists() {
		t.Fatal("reference in routine view")
	}
	if !joinable(t) {
		if offer.Get("targets").Exists() || offer.Get("reason_code").Str != core.ExtraUnjoined {
			t.Fatal("old host offered a choice")
		}
		return
	}
	cmd := map[string]any{"command_id": "one", "action": "extra_usage", "account": start["auth_id"], "session": "claude:s1", "boot_id": start["boot_id"], "generation": start["generation"], "model": contractModel}
	if offer.Get("targets.0").Str != cmd["account"] {
		t.Fatal("no target")
	}
	ack := read("view", cmd).Get("ack")
	if ack.Get("status").Str != "applied" || ack.Get("account").Str != cmd["account"] || ack.Raw != read("view", cmd).Get("ack").Raw {
		t.Fatal("missing or changed acknowledgment")
	}
	if extraBand(t, contractKey, nil).Get("sessions.s1.extra_choice.command_id").Str != "one" {
		t.Fatal("different history")
	}
	if attempts, _ := r.turn(t, "s1", mainClaude, nil); attempts != "C" {
		t.Fatal(attempts)
	}
	cmd["command_id"], cmd["action"], cmd["choice_id"] = "two", "cancel_preference", "one"
	got := read("view", cmd)
	if got.Get("ack.status").Str != "rejected" || got.Get("session.extra_choice.reason_code").Str != "claimed" {
		t.Fatal("late cancel changed a claim")
	}
}
