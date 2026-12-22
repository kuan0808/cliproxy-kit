package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

func TestCodexMonthDoesNotReplaceTheWeek(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.usage["codex-x.json"] = func() (int, string) {
			return 200, `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25,"reset_at":946857600},"secondary_window":{"limit_window_seconds":2592000,"used_percent":90,"reset_at":949190400}}}`
		}
		pollOnce(t.Context(), 0, false)
		a := credOf(t, state.Build(), "codex-x.json")
		if len(a.Windows) != 2 || a.Windows[0].Kind != "7d" || a.Windows[0].Remaining != 0.75 || a.Windows[1].Kind != "30d" || !slices.Contains(a.Absent, "5h") {
			t.Fatalf("want a week, a month and no five-hour limit, got %+v", a)
		}
	})
}

func TestRefreshNeverSendsGoogleSignInsToQuotaAdapters(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "google", AuthIndex: "1", Provider: "gemini"},
			{ID: "changed", AuthIndex: "2", Provider: "claude"},
		}
		var gets, sends []string
		callHost = func(method string, payload any) (json.RawMessage, error) {
			switch method {
			case pluginabi.MethodHostAuthGet:
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				gets = append(gets, index)
				return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: json.RawMessage(`{"type":"gemini","access_token":"synthetic"}`)})
			case pluginabi.MethodHostHTTPDo:
				sends = append(sends, payload.(map[string]any)["url"].(string))
				return json.Marshal(pluginapi.HTTPResponse{StatusCode: 403})
			}
			return h.call(method, payload)
		}
		pollOnce(t.Context(), time.Minute, true)
		if len(sends) != 0 || !slices.Equal(gets, []string{"2"}) {
			t.Fatalf("host lookups %v, outbound calls %v", gets, sends)
		}
	})
}

func TestNamedFamiliesSurviveTheSnapshot(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.usage["codex-x.json"] = func() (int, string) {
			return 200, `{
 "plan_type":"pro","credits":{"balance":"42.5","unlimited":false},
 "rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":null},
 "additional_rate_limits":[
 {"limit_name":"Astra","rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":15}}},
 {"metered_feature":"Sol","rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":50},"secondary_window":{"limit_window_seconds":604800,"used_percent":75}}}
 ]}`
		}
		pollOnce(t.Context(), 0, false)
		status, body := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, nil)
		var doc struct {
			Providers map[string]struct {
				Credentials []struct {
					Windows []struct {
						Kind, Slot, Family, Source, Metric, Coverage, Scope string
						Seconds                                             int        `json:"duration_seconds"`
						Observed                                            time.Time  `json:"observed_at"`
						Reset                                               *time.Time `json:"reset_at"`
						Remaining                                           float64
					}
					Credits struct {
						State   string
						Balance float64
						ReadAt  time.Time `json:"read_at"`
					}
				}
			}
		}
		if status != 200 || json.Unmarshal(body, &doc) != nil || len(doc.Providers["codex"].Credentials) != 1 {
			t.Fatalf("snapshot %d %s", status, body)
		}
		a := doc.Providers["codex"].Credentials[0]
		got := map[string]float64{}
		for _, w := range a.Windows {
			if w.Scope == "" || w.Source != "poll" || w.Metric != "share" || w.Coverage != "measured" || !w.Observed.Equal(time.Now()) || w.Reset != nil || w.Seconds == 0 {
				t.Fatalf("missing or invented evidence %+v", w)
			}
			got[w.Family+"/"+w.Slot] = w.Remaining
		}
		if len(got) != 4 || got["/primary"] != .75 || got["astra/primary"] != .85 || got["sol/primary"] != .5 || got["sol/secondary"] != .25 || a.Credits.State != "some" || a.Credits.Balance != 42.5 || !a.Credits.ReadAt.Equal(time.Now()) {
			t.Fatalf("readings %+v", a)
		}
	})
}

func TestBadPollRetainsTheLastMeasurementAsStale(t *testing.T) {
	for _, tc := range []struct{ provider, body, failure, want string }{
		{"codex", `{"rate_limit":{}}`, "unreadable", "5h 10 stale, 7d 30 stale"},
		{"codex", `{"rate_limit":{"primary_window":null,"secondary_window":{"used_percent":"?","limit_window_seconds":604800}}}`, "unreadable", "5h 10 stale, 7d 30 stale"},
		{"codex", `{"rate_limit":{"primary_window":{"used_percent":12,"limit_window_seconds":18000},"secondary_window":{"used_percent":32,"limit_window_seconds":604800}},"additional_rate_limits":{}}`, "", "5h 12, 7d 32"},
		{"codex", `{"rate_limit":{"primary_window":{"used_percent":12,"limit_window_seconds":18000}}}`, "", "5h 12, 7d 30 stale"},
		{"claude", `{"five_hour":{},"seven_day":{"utilization":"32"}}`, "unreadable", "5h 10 stale, 7d 30 stale"},
		{"claude", `{"seven_day":{"utilization":32}}`, "", "5h 10 stale, 7d 32"},
		{"claude", `{"five_hour":null,"seven_day":{"utilization":32},"limits":[{"kind":42}]}`, "", "7d 32"},
		{"claude", `{"five_hour":{"utilization":12},"seven_day":{"utilization":32,"resets_at":"invalid"}}`, "", "5h 12, 7d 30 stale"},
	} {
		withPoolHost(t, func(t *testing.T, h *poolHost) {
			id := h.files[slices.IndexFunc(h.files, func(f pluginapi.HostAuthFileEntry) bool { return f.Provider == tc.provider })].ID
			pollOnce(t.Context(), 0, false)
			time.Sleep(time.Second)
			h.usage[id] = func() (int, string) { return 200, tc.body }
			pollOnce(t.Context(), 0, false)
			a := credOf(t, state.Build(), id)
			var got []string
			for _, w := range a.Windows {
				text := fmt.Sprintf("%s %.0f", w.Kind, 100*(1-w.Remaining))
				if w.Stale {
					text += " stale"
				}
				got = append(got, text)
			}
			if limits := strings.Join(got, ", "); a.ReadFailure != tc.failure || limits != tc.want {
				t.Errorf("%s: failure %q, limits %s, want %q, %s", tc.body, a.ReadFailure, limits, tc.failure, tc.want)
			}
		})
	}
}

func TestMonthlyQuotaNeverAnswersAWeeklyFloor(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[1:]
		h.usage["codex-x.json"] = func() (int, string) {
			return 200, `{"rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":10},"secondary_window":null}}`
		}
		acceptKey("sk-made-up")
		status, body := poolGet(t, "sk-made-up", map[string][]string{"model": {"gpt-6-sol"}, "floor": {"20"}})
		doc := poolDoc(t, body)
		if status != 200 || len(doc.Models) != 1 || doc.Models[0].Verdict == nil || *doc.Models[0].Verdict != "unmeasured" || doc.Models[0].BestWeeklyLeft != nil || len(doc.Accounts[0].Windows) != 0 {
			t.Fatalf("weekly response %s", body)
		}
	})
}

func TestWeeklyResetRepollsAfterHeaderWithoutDeadline(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		const id = "codex-x.json"
		h.files = h.files[1:]
		h.usage[id] = usageResetting("codex", "", 3*time.Minute)
		pollOnce(t.Context(), 10*time.Minute, false)
		time.Sleep(time.Minute)
		header := http.Header{}
		header.Set("X-Codex-Secondary-Window-Minutes", "10080")
		header.Set("X-Codex-Secondary-Used-Percent", "100")
		header.Set("X-Codex-Secondary-Reset-After-Seconds", "0")
		state.Observe(core.Usage{AuthID: id, Provider: "codex", ResponseHeader: header})
		pollOnce(t.Context(), 10*time.Minute, false)
		if h.reads[id] != 1 || !credOf(t, state.Build(), id).Unavailable {
			t.Fatalf("before reset: reads %v", h.reads)
		}
		h.usage[id] = usageOK("codex", "")
		time.Sleep(2 * time.Minute)
		pollOnce(t.Context(), 10*time.Minute, false)
		a := credOf(t, state.Build(), id)
		if h.reads[id] != 2 || a.Unavailable || a.Windows[1].Stale || a.Windows[1].Remaining != .7 || len(h.cleared) != 0 {
			t.Fatalf("after reset: reads %v, account %+v, clears %v", h.reads, a, h.cleared)
		}
	})
}

func TestLatePollDoesNotInvalidateANewerHeader(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[1:]
		h.usage["codex-x.json"] = func() (int, string) {
			time.Sleep(time.Second)
			header := http.Header{}
			header.Set("X-Codex-Primary-Window-Minutes", "10080")
			header.Set("X-Codex-Primary-Used-Percent", "25")
			state.Observe(core.Usage{AuthID: "codex-x.json", Provider: "codex", RequestedAt: time.Now(), ResponseHeader: header})
			return usageOK("codex", "")()
		}
		pollOnce(t.Context(), 0, false)
		a := credOf(t, state.Build(), "codex-x.json")
		if a.ReadFailure != "" || len(a.Windows) != 1 || a.Windows[0].Stale || a.Windows[0].Remaining != .75 {
			t.Fatalf("late reply changed a newer reading %+v", a)
		}
		success := h.usage["codex-x.json"]
		h.usage["codex-x.json"] = func() (int, string) {
			success()
			return 503, ""
		}
		pollOnce(t.Context(), 0, false)
		a = credOf(t, state.Build(), "codex-x.json")
		if a.ReadStatus != 503 || a.Windows[0].Stale {
			t.Fatalf("late failure invalidated a newer header %+v", a)
		}
	})
}

func TestTransportFailuresPreserveReadingAgeAndWeeklyRank(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.usage["claude-a.json"] = usageOK("claude", "")
		pollOnce(t.Context(), 0, false)
		first := time.Now()
		for _, status := range []int{429, 503, 403} {
			time.Sleep(30 * time.Second)
			for _, f := range h.files {
				h.usage[f.ID] = func() (int, string) { return status, "" }
			}
			pollOnce(t.Context(), 0, false)
			for _, f := range h.files {
				a := credOf(t, state.Build(), f.ID)
				if a.ReadStatus != status || a.Tier != 1 || len(a.Windows) != 2 {
					t.Fatalf("status %d changed rank %+v", status, a)
				}
				for _, w := range a.Windows {
					if w.Stale || !w.ObservedAt.Equal(first) {
						t.Fatalf("status %d changed age %+v", status, w)
					}
				}
				if f.Provider == "codex" && (*a.Credits.Stale || !a.Credits.ReadAt.Equal(first)) {
					t.Fatalf("status %d changed credits %+v", status, a.Credits)
				}
			}
		}
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostHTTPDo {
				return nil, errors.New("network unavailable")
			}
			return h.call(method, payload)
		}
		time.Sleep(30 * time.Second)
		pollOnce(t.Context(), 0, false)
		a := credOf(t, state.Build(), "codex-x.json")
		if a.ReadFailure != "network" || a.Tier != 1 || !a.Windows[1].ObservedAt.Equal(first) || *a.Credits.Stale {
			t.Fatalf("network error changed reading %+v", a)
		}
		time.Sleep(24 * time.Minute)
		a = credOf(t, state.Build(), "codex-x.json")
		if a.Tier != 2 || !a.Windows[1].Stale || !*a.Credits.Stale {
			t.Fatalf("transport errors extended freshness %+v", a)
		}
	})
}
