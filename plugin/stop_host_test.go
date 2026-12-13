package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/kuan0808/cliproxy-kit/plugin/core"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

func TestStopAtInterceptAndFirstPick(t *testing.T) {
	for _, proto := range []string{"messages", "responses"} {
		for _, which := range []string{"intercept", "pick", "503"} {
			t.Run(proto+"/"+which, func(t *testing.T) {
				h := newStopHost(t, which, 3)
				w := h.send(proto, false)
				want := http.StatusBadRequest
				if which == "503" || which == "pick" && proxyVersion(t) < "v8.1" {
					want = http.StatusServiceUnavailable
				}
				if w.Code != want || !strings.Contains(w.Body.String(), stopReason) || strings.Contains(w.Body.String(), "thread_unsupported_request") {
					t.Fatalf("status %d, body %s", w.Code, w.Body)
				}
				if len(h.hooks.requests()) != 1 || len(h.claude.attempts())+len(h.codex.attempts()) != 0 {
					t.Fatal("expected one interception without dispatch")
				}
				if which == "intercept" {
					if len(h.scheduler.requests()) != 0 {
						t.Fatal("picked after termination")
					}
				} else if len(h.scheduler.requests()) != 1 || len(h.scheduler.requests()[0].Candidates) < 2 {
					t.Fatal("missing offer")
				}
			})
		}
	}
}

// Hypothetical error on a synthetic endpoint only. No retry clock is known.
const stopReason = "Quota Pilot 所有帳號都暫停。新 session 先停。請等任一帳號恢復後再試。"

type stopHost struct {
	*contractProxy
	which   string
	trace   *stopTrace
	sink    *stopSink
	advance func(time.Duration)
}

func stopBody(messages bool) []byte {
	if messages {
		return []byte(fmt.Sprintf(`{"type":"error","error":{"type":"invalid_request_error","message":%q}}`, stopReason))
	}
	return []byte(fmt.Sprintf(`{"error":{"type":"invalid_request_error","code":"all_resting","message":%q}}`, stopReason))
}

func newStopHost(t *testing.T, which string, retry int) *stopHost {
	setup := contractSetup{retry: retry}
	if which == "keepalive" {
		setup.streaming = sdkconfig.StreamingConfig{KeepAliveSeconds: 1, SendKeepAliveBeforeFT: true}
	}
	p := newContractProxy(t, setup)
	tr := newStopTrace()
	sink := newStopSink(t, tr)
	p.claude.transport, p.codex.transport = sink.send, sink.send
	tr.add("intent", which, "")

	switch which {
	case "all", "alone", "ready":
		h := &stopHost{contractProxy: p, which: which, trace: tr, sink: sink}
		h.legacy(t)
		return h
	case "dispatch", "pick", "503", "keepalive":
	default:
		p.hooks.before = func(req pluginapi.RequestInterceptRequest) pluginapi.RequestInterceptResponse {
			tr.add("intercept", req.SourceFormat, req.Model)
			if which == "replay" {
				return pluginapi.RequestInterceptResponse{Terminate: true, StatusCode: 400, ResponseBody: []byte(`{"type":"error","error":{"type":"invalid_request_error","details":{"error_code":"thread_unsupported_request"},"message":"replay fixture"}}`)}
			}
			return pluginapi.RequestInterceptResponse{Terminate: true, StatusCode: 400, ResponseHeaders: http.Header{"Content-Type": {"application/json"}}, ResponseBody: stopBody(req.Model == contractModel)}
		}
	}
	p.scheduler.answer = func(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		tr.add("pick", offeredIDs(req), req.Model)
		if which == "dispatch" {
			return pickA(req)
		}
		if which == "keepalive" {
			time.Sleep(1500 * time.Millisecond)
		}
		if which == "503" || which == "keepalive" {
			return pluginapi.SchedulerPickResponse{Handled: true, Reject: true, RejectReason: stopReason}
		}
		// Submit exactly the same plugin JSON on hosts with and without RejectHTTPStatus.
		var reply pluginapi.SchedulerPickResponse
		raw := fmt.Sprintf(`{"Handled":true,"Reject":true,"RejectReason":%q,"RejectHTTPStatus":400,"RejectBody":%s}`, stopReason, stopBody(req.Model == contractModel))
		if err := json.Unmarshal([]byte(raw), &reply); err != nil {
			panic(err)
		}
		return reply
	}
	return &stopHost{contractProxy: p, which: which, trace: tr, sink: sink}
}

func (h *stopHost) send(proto string, stream bool) *httptest.ResponseRecorder {
	if proto == "messages" {
		return serve(h.messages.ClaudeMessages, "/v1/messages", fmt.Sprintf(`{"model":%q,"stream":%t,"max_tokens":16,"messages":[{"role":"user","content":"fixture"}]}`, contractModel, stream))
	}
	return serve(h.responses.Responses, "/v1/responses", fmt.Sprintf(`{"model":%q,"stream":%t,"input":"fixture"}`, contractCodexModel, stream))
}

func TestStopUnqualifiedPeersKeepLastResort(t *testing.T) {
	for _, proto := range []string{"messages", "responses"} {
		for _, which := range []string{"alone", "all", "ready"} {
			t.Run(proto+"/"+which, func(t *testing.T) {
				h := newStopHost(t, which, 3)
				w := h.send(proto, false)
				counts := h.trace.counts()
				if w.Code != 200 || counts["call"] != 1 || counts["dial"] != 1 || counts["write"] < 1 || counts["pick"] != 1 {
					t.Fatalf("status %d, events %v", w.Code, counts)
				}
				want := "A"
				if which == "all" {
					want = "B"
				}
				if proto == "responses" {
					want = map[string]string{"A": "X", "B": "Y"}[want]
				}
				if !strings.Contains(w.Body.String(), `"ok":"`+want+`"`) {
					t.Fatalf("want %s, got %s", want, w.Body)
				}
			})
		}
	}
}

// Feed two separate failure moments into the real 0.4.1 ranking. Give B/Y
// the sooner reset so that a first-candidate shortcut cannot pass.
func (h *stopHost) legacy(t *testing.T) {
	now := time.Date(2026, 1, 1, 14, 17, 0, 0, time.UTC)
	h.advance = func(d time.Duration) { now = now.Add(d) }
	s := core.New("fixture", func() time.Time { return now })
	saved := state
	state = s
	t.Cleanup(func() { state = saved })
	h.claude.streamReply = claudeStart + claudeText + claudeEnd
	const item = `{"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"hi","annotations":[]}]}`
	h.codex.streamReply = strings.Split(codexText, "event: response.output_text")[0] +
		"event: response.output_item.added\ndata: " + `{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_1","role":"assistant","status":"in_progress","content":[]}}` + "\n\n" +
		"event: response.output_item.done\ndata: " + `{"type":"response.output_item.done","output_index":0,"item":` + item + "}\n\n" +
		strings.Replace(codexEnd, `"output":[]`, `"output":[`+item+`]`, 1)
	pilot := &pilotScheduler{}
	for _, id := range []string{"A", "B", "C", "X", "Y"} {
		first := id == "A" || id == "X"
		if !first && h.which == "alone" {
			h.manager.Remove(context.Background(), id)
			continue
		}
		provider, model := "claude", contractModel
		if id == "X" || id == "Y" {
			provider, model = "codex", contractCodexModel
		}
		reset := 48 * time.Hour
		if id == "B" || id == "Y" {
			reset = 24 * time.Hour
		}
		s.MergeWindows(id, provider, []core.Window{
			{Kind: core.KindFiveHour, Remaining: .9, ResetAt: now.Add(time.Hour), ObservedAt: now},
			{Kind: core.KindWeekly, Remaining: .8, ResetAt: now.Add(reset), ObservedAt: now},
		})
		if first && h.which == "ready" {
			continue
		}
		for range 2 {
			s.Observe(core.Usage{Provider: provider, Model: model, SessionID: provider + ":previous", AuthID: id, RequestedAt: now.Add(-time.Second), Failed: true, StatusCode: 529, Latency: time.Second})
			now = now.Add(11 * time.Second)
		}
	}
	for _, provider := range []string{"claude", "codex"} {
		rows := s.Build().Providers[provider].Credentials
		if len(rows) == 0 {
			t.Fatal("no Ledger rows")
		}
		for _, row := range rows {
			ready := h.which == "ready" && (row.ID == "A" || row.ID == "X")
			if (row.Rest == nil) != ready || !ready && (row.Reason != "resting after 2 failures" || !row.Rest.Until.After(now)) {
				t.Fatalf("unexpected Ledger row %+v", row)
			}
		}
	}
	h.scheduler.answer = func(req pluginapi.SchedulerPickRequest) pluginapi.SchedulerPickResponse {
		h.trace.add("pick", offeredIDs(req), req.Model)
		in := core.PickInput{Provider: req.Provider, Providers: req.Providers, Model: req.Model, Canonical: req.Provider + ":fresh"}
		for _, c := range req.Candidates {
			in.Candidates = append(in.Candidates, core.Candidate{ID: c.ID, Provider: c.Provider})
		}
		if s.NeedsQuotaRead(in) {
			h.trace.add("blind", "quota", req.Model)
		}
		// Supply only the synthetic session, independent of caller identification.
		req.Options.Metadata = map[string]any{"canonical_session_id": in.Canonical}
		pick, handled, err := pilot.PickAuth(context.Background(), req)
		if err != nil || !handled || pick.Reject || pick.AuthID == "" {
			t.Errorf("legacy pick %+v %v", pick, err)
		}
		return pick
	}
}

func TestStopStreamingAndRetryBudgets(t *testing.T) {
	for _, retry := range []int{0, 1, 3} {
		for _, which := range []string{"intercept", "pick", "503", "all", "ready", "replay"} {
			for _, proto := range []string{"messages", "responses"} {
				if proto == "responses" && which == "replay" {
					continue
				}
				t.Run(fmt.Sprintf("%s/%s/%d", proto, which, retry), func(t *testing.T) {
					h := newStopHost(t, which, retry)
					w := h.send(proto, true)
					c := h.trace.counts()
					switch which {
					case "all", "ready":
						end := "message_stop"
						if proto == "responses" {
							end = "response.completed"
						}
						if w.Code != 200 || !strings.Contains(w.Body.String(), end) || c["call"] != 1 || c["attempt"] != 1 || c["blind"] != 0 {
							t.Errorf("legacy %d %s %v", w.Code, w.Body, c)
						}
					case "replay":
						if w.Code != 400 || !strings.Contains(w.Body.String(), `"error_code":"thread_unsupported_request"`) {
							t.Errorf("replay %d %s", w.Code, w.Body)
						}
					default:
						t.Logf("status %d, reason %t, counts %v", w.Code, strings.Contains(w.Body.String(), stopReason), c)
						if c["attempt"] != 0 || w.Code < 400 {
							t.Errorf("unexpected dispatch %d %v", w.Code, c)
						}
					}
				})
			}
		}
	}
}

func TestStopVisibilityAndDeadlines(t *testing.T) {
	for _, bad := range []string{"", "late", "swallowed", "generic", "clock", "untimed", "open", "quiet", "deadline", "expiry", "indefinite", "auto", "unknown"} {
		t.Run(bad, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				tr := newStopTrace()
				tr.add("intent", "one", "")
				start := time.Now()
				deadline := start.Add(180 * time.Second)
				expiry := start.Add(8 * time.Minute)
				tr.frame("/v1/messages", []byte(`{"model":"claude-opus-5-5"}`))
				text := "Quota Pilot 所有 Claude 帳號都暫停。14:25 再試，約 8 分鐘後。"
				if bad == "unknown" {
					text = stopReason
				}
				if bad == "late" {
					time.Sleep(2*time.Second + 1)
				}
				if bad == "generic" {
					text = "Reconnecting"
				}
				if bad == "clock" {
					text = "Quota Pilot 所有 Claude 帳號都暫停。14:26 再試，約 9 分鐘後。"
				}
				if bad != "swallowed" {
					tr.add("visible", text, "")
				}
				if bad != "open" {
					tr.add("terminal", "error", "")
				}
				if bad == "quiet" {
					time.Sleep(179 * time.Second)
				} else {
					time.Sleep(8*time.Minute + 1)
				}
				if bad == "deadline" {
					deadline = time.Now()
				}
				if bad == "expiry" {
					expiry = time.Now()
				}
				if bad == "auto" {
					tr.frame("/v1/messages", nil)
				}
				if bad == "indefinite" {
					deadline = time.Time{}
				}
				clock := time.Date(2026, 1, 1, 14, 17, 0, 0, time.UTC)
				if bad == "untimed" || bad == "unknown" {
					expiry = time.Time{}
				}
				if got := tr.cleanWindow(deadline, expiry, clock, time.Now()); got != (bad == "" || bad == "unknown") {
					t.Errorf("window accepted: %v", got)
				}
			})
		})
	}
}

// A disappearing offer changes the pick without changing what the interceptor saw.
func TestStopEligibilityIsNotInTheIntercept(t *testing.T) {
	for _, proto := range []string{"messages", "responses"} {
		h := newStopHost(t, "pick", 0)
		h.send(proto, false)
		for _, id := range []string{"B", "C", "Y"} {
			h.manager.Remove(context.Background(), id)
		}
		h.send(proto, false)
		picks := h.scheduler.offers()
		seen := h.hooks.requests()
		if len(picks) != 2 || len(picks[1]) != 1 || picks[0] == picks[1] || len(seen) != 2 {
			t.Fatalf("%s: %v, %d hooks", proto, picks, len(seen))
		}
		for i := range seen {
			seen[i].RequestID, seen[i].TraceID = "", ""
			delete(seen[i].Metadata, "request_id")
			delete(seen[i].Metadata, "trace_id")
			delete(seen[i].Metadata, "selected_auth_index_callback") // in-process only, absent from plugin JSON
		}
		if !reflect.DeepEqual(seen[0], seen[1]) {
			t.Fatalf("%s: inspect changed metadata %v vs %v", proto, seen[0].Metadata, seen[1].Metadata)
		}
	}
}

// Independent evidence required before interpreting even a perfect trace.
// Use the exact model inventory supplied by the fixture, never guessed candidates.
func TestStopInventoryControls(t *testing.T) {
	now := time.Date(2026, 1, 1, 14, 17, 0, 0, time.UTC)
	for _, which := range []string{"one", "many", "unknown", "empty", "stale", "partial", "other model", "ready", "cooldown", "used up", "bound retry", "already attempted", "unrelated", "blind", "unguarded", "unknown time"} {
		t.Run(which, func(t *testing.T) {
			early := now.Add(8 * time.Minute)
			in := stopInventory{asOf: now, turn: "new", guarded: true, accounts: []stopAccount{{eligible: true, resting: true, until: now.Add(12 * time.Minute)}, {eligible: true, resting: true, until: early}}}
			switch which {
			case "one":
				in.accounts = in.accounts[1:]
			case "unknown":
				in.asOf = time.Time{}
			case "empty":
				in.accounts = nil
			case "stale":
				in.asOf = now.Add(-time.Hour)
			case "partial":
				in.partial = true
			case "other model":
				in.accounts = []stopAccount{{resting: true}}
			case "ready":
				in.accounts[0] = stopAccount{eligible: true}
			case "cooldown", "used up":
				in.accounts = []stopAccount{{}}
			case "bound retry":
				in.bound = true
			case "already attempted":
				in.previous = 1
			case "unrelated":
				in.turn = "other"
			case "blind":
				in.blind = true
			case "unguarded":
				in.guarded = false
			case "unknown time":
				in.accounts[0].until = time.Time{}
			}
			at, possible := in.earliest("new", now)
			switch which {
			case "one", "many":
				if !possible || !at.Equal(early) {
					t.Errorf("retry %v %v", at, possible)
				}
			case "unknown time":
				if !possible || !at.IsZero() {
					t.Fatal("invented a clock")
				}
			default:
				if possible {
					t.Fatalf("%s looked all resting", which)
				}
			}
		})
	}
}

type stopAccount struct {
	eligible, resting bool
	until             time.Time
}
type stopInventory struct {
	asOf                           time.Time
	turn                           string
	accounts                       []stopAccount
	previous                       int
	partial, blind, bound, guarded bool
}

// These controls have a frozen inventory. Any change between observation
// and the decision invalidates it. No production freshness policy is inferred.
func (in stopInventory) earliest(turn string, now time.Time) (time.Time, bool) {
	if turn == "" || turn != in.turn || !in.guarded || in.partial || in.bound || in.previous != 0 || in.blind || in.asOf.IsZero() || !in.asOf.Equal(now) {
		return time.Time{}, false
	}
	var earliest time.Time
	var found, unknown bool
	for _, a := range in.accounts {
		if !a.eligible {
			continue
		}
		if !a.resting || !a.until.IsZero() && !a.until.After(now) {
			return time.Time{}, false
		}
		found = true
		if a.until.IsZero() {
			unknown = true
		}
		if earliest.IsZero() || a.until.Before(earliest) {
			earliest = a.until
		}
	}
	if unknown {
		return time.Time{}, found
	}
	return earliest, found
}

// A synthetic twin presents identical registration and client claims but
// drops the guard before the pick. A refusal on one cannot cover the other.
func TestStopTwinAndGuardLoss(t *testing.T) {
	for _, fault := range []string{"missing", "forged", "reload", "panic", "inventory change"} {
		t.Run(fault, func(t *testing.T) {
			t.Logf("host %s, schema %d", proxyVersion(t), pluginabi.SchemaVersion)
			submit := func(h *stopHost) *httptest.ResponseRecorder {
				return serve(func(c *gin.Context) {
					if fault != "missing" {
						c.Request.Header.Set("User-Agent", "claude-cli/2.1.346")
						c.Request.Header.Set("X-Fixture-Guard", "supported")
					}
					h.messages.ClaudeMessages(c)
				}, "/v1/messages", fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"fixture"}]}`, contractModel))
			}
			control := newStopHost(t, "intercept", 0)
			if w := submit(control); w.Code != 400 || control.trace.counts()["attempt"] != 0 {
				t.Fatal("missing negative control")
			}
			h := newStopHost(t, "dispatch", 0)
			before, err := json.Marshal(registration())
			if err != nil {
				t.Fatal(err)
			}
			h.hooks.before = func(req pluginapi.RequestInterceptRequest) (out pluginapi.RequestInterceptResponse) {
				defer func() {
					if recover() != nil {
						h.trace.add("panic", "guard unavailable", "")
					}
				}()
				switch fault {
				case "panic":
					panic("fixture")
				case "reload":
					h.manager.SetPluginScheduler(nil)
				case "inventory change":
					h.manager.Remove(context.Background(), "A")
				}
				return out
			}
			w := submit(h)
			after, _ := json.Marshal(registration())
			if string(before) != string(after) || w.Code != 200 || h.trace.counts()["call"] != 1 {
				t.Fatalf("expected unsafe dispatch to be visible: %d %v", w.Code, h.trace.counts())
			}
		})
	}
}

func TestStopExpiryAndManualRecovery(t *testing.T) {
	blocked := newStopHost(t, "intercept", 0)
	h := newStopHost(t, "all", 3)
	// A separate synthetic request is still being served when the candidate arrives.
	entered, finish := make(chan struct{}), make(chan struct{})
	send := h.claude.transport
	h.claude.transport = func(ctx context.Context, id string) error {
		close(entered)
		<-finish
		return send(ctx, id)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- h.send("messages", false) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		close(finish)
		t.Fatal("missing in-flight attempt")
	}
	w := blocked.send("messages", false)
	close(finish)
	serving := <-done
	if w.Code != 400 || serving.Code != 200 || h.trace.counts()["call"] != 1 || blocked.trace.counts()["attempt"] != 0 {
		t.Fatal("in-flight control changed")
	}
	h.advance(6 * time.Minute)
	if blocked.trace.counts()["attempt"] != 0 || h.trace.counts()["call"] != 1 {
		t.Fatal("expiry sent a request")
	}
	for _, row := range state.Build().Providers["claude"].Credentials {
		if row.Rest == nil || !row.Rest.Trial {
			t.Fatalf("rest did not expire: %v", row.Rest)
		}
	}
	h.trace = newStopTrace()
	h.sink = newStopSink(t, h.trace)
	h.claude.transport = h.sink.send
	h.trace.add("intent", "manual retry", "")
	if w := h.send("messages", false); w.Code != 200 || h.trace.counts()["call"] != 1 || h.trace.counts()["attempt"] != 1 {
		t.Fatalf("manual retry status %d, events %v", w.Code, h.trace.counts())
	}
}
