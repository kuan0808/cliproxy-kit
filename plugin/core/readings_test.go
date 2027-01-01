package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestCooldownRequiresComparableEvidence(t *testing.T) {
	for _, change := range []string{
		"none", "earlier", "later", "relative", "headers", "duration", "plan", "source", "scope",
		"missing reset", "natural", "slot", "bad poll", "changed while confirming", "late reset",
		"early reset", "late confirmation", "early confirmation", "method while confirming",
		"scheduled during confirmation", "too soon", "old prior", "stale fall", "contradiction",
		"reordered", "absent", "incomplete", "wait", "no prior", "scheduled during wait", "missing confirmation reset",
	} {
		t.Run(change, func(t *testing.T) {
			s, c := newTestState()
			s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex", Index: "1"}})
			s.SetIdentity("a", "codex:seat")
			reset := c.t.Add(48 * time.Hour)
			if change == "scheduled during confirmation" || change == "scheduled during wait" {
				reset = c.t.Add(100 * time.Second)
			}
			slot, seconds, plan := "primary", 604800, "plus"
			header := change == "headers"
			read := func(used int) {
				t.Helper()
				if header {
					h := http.Header{}
					h.Set("X-Codex-Primary-Window-Minutes", "10080")
					h.Set("X-Codex-Primary-Used-Percent", fmt.Sprint(used))
					h.Set("X-Codex-Primary-Reset-At", fmt.Sprint(reset.Unix()))
					h.Set("X-Codex-Plan-Type", plan)
					s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: c.t, ResponseHeader: h})
					return
				}
				data := map[string]any{"used_percent": used, "limit_window_seconds": seconds}
				if change == "relative" {
					data["reset_after_seconds"] = int(reset.Sub(c.t).Seconds())
				} else if !reset.IsZero() {
					data["reset_at"] = reset.Unix()
				}
				slots := map[string]any{"primary_window": nil, "secondary_window": nil}
				slots[slot+"_window"] = data
				body, _ := json.Marshal(map[string]any{"plan_type": plan, "rate_limit": slots})
				if !s.ReadUsage("a", "codex", body, c.t) {
					t.Fatalf("rejected %s", body)
				}
			}
			if change != "no prior" {
				read(100)
			}
			c.add(time.Minute + 300*time.Millisecond)
			switch change {
			case "earlier":
				reset = reset.Add(-2 * time.Minute)
			case "later", "headers":
				reset = reset.Add(2 * time.Minute)
			case "late reset":
				reset = reset.Add(121 * time.Second)
			case "early reset":
				reset = reset.Add(-121 * time.Second)
			case "duration":
				seconds = 2592000
			case "plan":
				plan = "edu_plus"
			case "old prior", "wait", "bad poll":
				c.add(26 * time.Minute)
				if a := s.Build().Providers["codex"].Credentials[0]; !a.Windows[0].Stale || a.Tier != 2 || len(s.TakeCooldownClears()) != 0 {
					t.Fatalf("old week affected ranking or cleared cooldown: %+v", a)
				}
				if change == "bad poll" {
					s.ReadUsage("a", "codex", []byte("{}"), c.t)
				}
			case "reordered":
				c.add(-2 * time.Minute)
			case "source":
				header = true
			case "scope":
				s.SetIdentity("a", "codex:new-seat")
			case "missing reset":
				reset = time.Time{}
			case "natural":
				c.add(48 * time.Hour)
				reset = c.t.Add(7 * 24 * time.Hour)
			case "slot":
				slot = "secondary"
			}
			read(0)
			if got := s.TakeCooldownClears(); len(got) > 0 {
				t.Fatal("premature clear", got)
			}
			c.add(time.Minute + 300*time.Millisecond)
			switch change {
			case "changed while confirming":
				plan = "pro"
			case "late confirmation":
				reset = reset.Add(121 * time.Second)
			case "early confirmation":
				reset = reset.Add(-121 * time.Second)
			case "method while confirming":
				header = true
			case "missing confirmation reset":
				reset = time.Time{}
			case "too soon":
				c.add(-time.Second)
			case "stale fall":
				c.add(25 * time.Minute)
			}
			switch change {
			case "wait":
				c.add(4*time.Minute - 301*time.Millisecond)
			case "absent":
				if !s.ReadUsage("a", "codex", []byte(`{"rate_limit":null}`), c.t) {
					t.Fatal("null did not withdraw the limit")
				}
			case "incomplete":
				if !s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"secondary_window":{"limit_window_seconds":18000,"used_percent":10}}}`), c.t) {
					t.Fatal("the slot left out cost the other one")
				}
			case "contradiction":
				read(100)
			default:
				if change != "reordered" && change != "scheduled during wait" {
					read(0)
				}
			}
			want := 0
			switch change {
			case "none", "earlier", "later", "relative", "headers", "old prior":
				want = 1
			}
			if got := s.TakeCooldownClears(); len(got) != want {
				t.Fatalf("clears %v, want %d", got, want)
			}
			if change == "wait" {
				c.add(2 * time.Millisecond)
			} else {
				c.add(6 * time.Minute)
			}
			want = 0
			if change == "too soon" || change == "wait" || change == "method while confirming" || change == "missing confirmation reset" {
				want = 1
			}
			if got := s.TakeCooldownClears(); len(got) != want {
				t.Fatalf("settled clears %v, want %d", got, want)
			}
		})
	}
}

func TestCooldownAcrossReadingMethods(t *testing.T) {
	for _, first := range []string{"poll", "header"} {
		for _, scenario := range []string{
			"wait", "confirm after", "confirm before", "settle on arrival", "snapshot", "mixed pair",
			"invalidated", "contradiction", "spent before collection", "expired", "mixed high",
			"missing while held", "missing after confirmation", "missing after settlement",
		} {
			t.Run(first+"/"+scenario, func(t *testing.T) {
				s, c := newTestState()
				s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude", Index: "1"}})
				reset := c.t.Add(48 * time.Hour)
				if scenario == "expired" {
					reset = c.t.Add(4 * time.Minute)
				}
				read := func(header bool, used int) {
					t.Helper()
					if header {
						h := http.Header{}
						h.Set("Anthropic-Ratelimit-Unified-7d-Utilization", fmt.Sprint(float64(used)/100))
						if !reset.IsZero() {
							h.Set("Anthropic-Ratelimit-Unified-7d-Reset", fmt.Sprint(reset.Unix()))
						}
						s.Observe(Usage{AuthID: "a", Provider: "claude", RequestedAt: c.t, ResponseHeader: h})
					} else if !s.ReadUsage("a", "claude", claudeUsage(Window{Kind: KindWeekly, Remaining: 1 - float64(used)/100, ResetAt: reset}), c.t) {
						t.Fatal("weekly poll rejected")
					}
				}
				header := first == "header"
				read(header, 100)
				if scenario == "mixed high" {
					c.add(time.Second)
					read(!header, 98)
				}
				c.add(time.Minute)
				if scenario == "mixed pair" || scenario == "mixed high" {
					read(!header, 0)
				} else {
					read(header, 0)
				}
				c.add(time.Minute)
				want := []string{"1"}
				switch scenario {
				case "confirm before", "spent before collection", "missing after confirmation":
					read(header, 0)
					c.add(time.Second)
					if scenario == "missing after confirmation" {
						reset = time.Time{}
					}
					if scenario == "spent before collection" {
						read(!header, 100)
						want = nil
					} else {
						read(!header, 1)
					}
				case "settle on arrival", "snapshot", "missing after settlement":
					c.add(4*time.Minute + 30*time.Second)
					if scenario == "missing after settlement" {
						reset = time.Time{}
					}
					if scenario != "settle on arrival" {
						s.Build()
					}
					read(!header, 1)
				default:
					if scenario == "missing while held" {
						reset = time.Time{}
					}
					read(!header, 1)
					if scenario == "wait" {
						lines := s.TakeLog()
						series := AccountSeries(lines, "a", KindWeekly, c.t.UnixMilli())
						if len(series.Points) != 1 || series.Points[0].Used != 1 {
							t.Fatalf("report confirmed across methods: %+v", series)
						}
					}
					if got := s.TakeCooldownClears(); len(got) != 0 {
						t.Fatalf("other method confirmed early: %v", got)
					}
					c.add(time.Minute)
					switch scenario {
					case "confirm after":
						read(header, 2)
					case "invalidated":
						s.ReadUsage("a", "claude", []byte("{}"), c.t)
						want = nil
					case "contradiction":
						read(!header, 100)
						want = nil
					case "expired", "mixed pair", "mixed high":
						want = nil
					}
					if scenario != "confirm after" {
						c.add(3*time.Minute + time.Second)
					}
				}
				if got := indexes(s.TakeCooldownClears()); !slices.Equal(got, want) {
					t.Fatalf("clears %v, want %v", got, want)
				}
				c.add(6 * time.Minute)
				if got := s.TakeCooldownClears(); len(got) != 0 {
					t.Fatalf("unexpected later clear: %v", got)
				}
			})
		}
	}
}

func TestNewShorterSlotWinsAgainstLateHeaders(t *testing.T) {
	s, c := newTestState()
	read := func(at time.Time, minutes, used int) {
		h := http.Header{}
		h.Set("X-Codex-Primary-Window-Minutes", fmt.Sprint(minutes))
		h.Set("X-Codex-Primary-Used-Percent", fmt.Sprint(used))
		h.Set("X-Codex-Primary-Reset-At", fmt.Sprint(at.Add(time.Duration(minutes)*time.Minute).Unix()))
		s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: at, ResponseHeader: h})
	}
	first := c.t
	read(first, 43200, 100)
	c.add(time.Minute)
	read(c.t, 10080, 25)
	read(first, 43200, 100)
	a := s.Build().Providers["codex"].Credentials[0]
	if len(a.Windows) != 1 || a.Windows[0].Kind != "7d" || a.Windows[0].Remaining != .75 || !a.Windows[0].ResetAt.Equal(c.t.Add(7*24*time.Hour)) {
		t.Fatalf("obsolete slot %+v", a.Windows)
	}
}

func TestOnlyCompatibleWindowsReachTheWeeklyProjection(t *testing.T) {
	s, c := newTestState()
	if !s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":20}},"credits":{"balance":"3456.789"}}`), c.t) {
		t.Fatal("month unreadable")
	}
	if len(s.TakeLog()) != 0 {
		t.Fatal("month in weekly log")
	}
	p := s.Export()
	if w := p.Accounts["a"].Windows; p.SchemaVersion != 1 || len(w) != 1 || w["30d"].DurationSeconds != 2592000 {
		t.Fatalf("saved windows %+v", p.Accounts)
	}
	b, _ := json.Marshal(p)
	if strings.Contains(string(b), "3456.789") || strings.Contains(string(b), "credits") {
		t.Fatal("credits on disk")
	}
	var disk Persisted
	if err := json.Unmarshal(b, &disk); err != nil {
		t.Fatal(err)
	}
	restored, _ := newTestState()
	restored.Import(disk)
	a := restored.Build().Providers["codex"].Credentials[0]
	if len(a.Windows) != 1 || a.Windows[0].Kind != "30d" || a.Credits.State != "unknown" {
		t.Fatalf("restored %+v", a)
	}
}

func TestCodexForwardedFamiliesAreNotSharedQuota(t *testing.T) {
	s, c := newTestState()
	first := c.t
	if !s.ReadUsage("a", "codex", []byte(`{"plan_type":"edu_plus","credits":{"balance":"12.5"},"rate_limit":{"primary_window":{"used_percent":25,"limit_window_seconds":604800}}}`), first) {
		t.Fatal("initial usage rejected")
	}
	c.add(time.Minute)
	h := http.Header{}
	for _, prefix := range []string{"X-Codex-", "X-Codex-Additional-Astra-", "X-Codex-Sol-"} {
		h.Set(prefix+"Primary-Window-Minutes", "10080")
		h.Set(prefix+"Primary-Used-Percent", "31")
		h.Set(prefix+"Primary-Reset-After-Seconds", "600")
	}
	h.Set("X-Codex-Additional-Astra-Limit-Name", "Astra")
	h.Set("X-Codex-Plan-Type", "plus")
	h.Set("X-Codex-Credits-Unlimited", "false")
	h.Set("X-Codex-Credits-Balance", "0")
	s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
	a := s.Build().Providers["codex"].Credentials[0]
	if len(a.Windows) != 3 || a.Windows[1].Family != "astra" || a.Windows[2].Family != "sol" || a.Plan != "Edu_plus" || len(a.Absent) > 0 ||
		a.Credits.State != "some" || *a.Credits.Balance != 12.5 || !a.Credits.ReadAt.Equal(first) {
		t.Fatalf("forwarded fields %+v", a)
	}
	c.add(time.Minute)
	h.Set("X-Codex-Primary-Used-Percent", "NaN")
	h.Set("X-Codex-Sol-Primary-Used-Percent", "99")
	s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
	a = s.Build().Providers["codex"].Credentials[0]
	if got := limitsOf(s, "codex"); *a.Credits.Stale || got != "7d 31 stale, 7d@astra 31, 7d@sol 99" {
		t.Fatalf("a bad shared week: %s", got)
	}
}

func TestASecondaryHeaderAloneCannotReplaceThePrimaryAtTheSameDuration(t *testing.T) {
	s, c := newTestState()
	s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"used_percent":25,"limit_window_seconds":604800},"secondary_window":{"used_percent":80,"limit_window_seconds":604800}}}`), c.t)
	c.add(time.Minute)
	h := http.Header{}
	h.Set("X-Codex-Secondary-Window-Minutes", "10080")
	h.Set("X-Codex-Secondary-Used-Percent", "90")
	s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
	a := s.Build().Providers["codex"].Credentials[0]
	if len(a.Windows) != 2 || a.Windows[0].Remaining != .75 || a.Windows[1].Slot != "secondary" || !near(a.Windows[1].Remaining, .1) {
		t.Fatalf("one slot replaced the other %+v", a.Windows)
	}
}

func TestAPartialFamilyLeavesTheSlotItOmitsStale(t *testing.T) {
	s, c := newTestState()
	first := `{"rate_limit":{"primary_window":{"used_percent":25,"limit_window_seconds":604800}},"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{"primary_window":{"used_percent":20,"limit_window_seconds":18000},"secondary_window":{"used_percent":80,"limit_window_seconds":604800}}}]}`
	s.ReadUsage("a", "codex", []byte(first), c.t)
	c.add(time.Minute)
	partial := strings.Replace(first, `,"secondary_window":{"used_percent":80,"limit_window_seconds":604800}`, "", 1)
	if !s.ReadUsage("a", "codex", []byte(partial), c.t) {
		t.Error("the slot left out cost the others")
	}
	if got := limitsOf(s, "codex"); got != "7d 25, 5h@astra 20, 7d@astra 80 stale" {
		t.Fatal(got)
	}
}

func TestCodexPlanIdentitySurvivesUpgrade(t *testing.T) {
	for _, tc := range []struct{ saved, wire, label string }{
		{"Edu_plus", "edu_plus", "Edu plus"},
		{"Self_serve_business_usage_based", "self_serve_business_usage_based", "Self serve business usage based"},
	} {
		s, c := newTestState()
		s.Import(Persisted{SchemaVersion: 1, Accounts: map[string]SavedAccount{"a": {Provider: "codex", Plan: tc.saved}}})
		reset := c.t.Add(48 * time.Hour).Unix()
		h := http.Header{}
		h.Set("X-Codex-Primary-Used-Percent", "100")
		h.Set("X-Codex-Primary-Window-Minutes", "10080")
		h.Set("X-Codex-Primary-Reset-At", fmt.Sprint(reset))
		s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
		s.TakeLog()
		poll := func(plan string) {
			c.add(time.Minute)
			body := fmt.Sprintf(`{"plan_type":%q,"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":0,"reset_at":%d},"secondary_window":null}}`, plan, reset)
			if !s.ReadUsage("a", "codex", []byte(body), c.t) {
				t.Fatal("poll rejected", body)
			}
		}
		poll(tc.wire)
		if log := s.TakeLog(); len(log) != 1 || log[0].Plan != "" || s.Export().Accounts["a"].Plan != tc.saved {
			t.Fatalf("unchanged %q generated a transition: %+v", tc.saved, log)
		}
		a := s.Build().Providers["codex"].Credentials[0]
		if a.Plan != tc.saved || len(a.Windows) != 1 || a.Windows[0].Confirming == nil || a.Windows[0].Remaining != 0 {
			t.Fatalf("lost the high before the first poll: %+v", a)
		}
		poll(strings.ToLower(tc.label))
		if log := s.TakeLog(); len(log) != 2 || log[0].Plan != tc.label || s.Export().Accounts["a"].Plan != tc.label {
			t.Fatalf("distinct plan identities merged: %+v", log)
		}
	}
}

func TestAPlanCanShortenTheResetWithoutClearingCooldown(t *testing.T) {
	s, c := newTestState()
	body := func(plan string, hours, used int) []byte {
		return []byte(fmt.Sprintf(`{"plan_type":%q,"rate_limit":{"primary_window":{"used_percent":%d,"limit_window_seconds":604800,"reset_after_seconds":%d},"secondary_window":null}}`, plan, used, hours*3600))
	}
	first := c.t
	s.ReadUsage("a", "codex", body("plus", 120, 100), first)
	c.add(time.Minute)
	s.ReadUsage("a", "codex", body("self_serve_business_usage_based", 24, 20), c.t)
	s.ReadUsage("a", "codex", body("plus", 120, 100), first)
	if logs := s.TakeLog(); len(logs) != 3 || logs[1].Plan != "Self_serve_business_usage_based" {
		t.Fatalf("plan change history: %+v", logs)
	}
	a := s.Build().Providers["codex"].Credentials[0]
	if a.Plan != "Self_serve_business_usage_based" || len(a.Windows) != 1 || !a.Windows[0].ResetAt.Equal(c.t.Add(24*time.Hour)) || a.Windows[0].Remaining != .8 {
		t.Fatalf("shorter reset lost %+v", a)
	}
	c.add(10 * time.Minute)
	if len(s.TakeCooldownClears()) != 0 {
		t.Fatal("plan change cleared cooldown")
	}
}

func TestQuotaOverageAndResetUnits(t *testing.T) {
	for _, provider := range []string{"claude", "codex"} {
		for _, method := range []string{"poll", "header"} {
			for _, tc := range []struct {
				percent, fraction string
				left              float64
			}{
				{"0", "0", 1}, {"25", "0.25", .75}, {"100", "1", 0}, {"112.5", "1.125", 0},
			} {
				t.Run(provider+"/"+method+"/"+tc.percent, func(t *testing.T) {
					s, c := newTestState()
					h := http.Header{}
					var body string
					if provider == "claude" {
						body = fmt.Sprintf(`{"five_hour":{"utilization":50},"seven_day":{"utilization":%s,"resets_at":"1970-01-01T00:00:00Z"},"limits":[{"kind":"weekly_scoped","scope":{"model":{"display_name":"Fable"}},"percent":%s}]}`, tc.percent, tc.percent)
						h.Set("Anthropic-Ratelimit-Unified-5h-Utilization", "0.5")
						h.Set("Anthropic-Ratelimit-Unified-7d-Utilization", tc.fraction)
						h.Set("Anthropic-Ratelimit-Unified-7d-Reset", "0")
						h.Set("Anthropic-Ratelimit-Unified-7d_oi-Utilization", tc.fraction)
					} else {
						body = fmt.Sprintf(`{"rate_limit":{"primary_window":{"used_percent":50,"limit_window_seconds":18000},"secondary_window":{"used_percent":%s,"limit_window_seconds":604800,"reset_at":0,"reset_after_seconds":0}},"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{"primary_window":{"used_percent":%s,"limit_window_seconds":2592000,"reset_at":0,"reset_after_seconds":3600}}}]}`, tc.percent, tc.percent)
						h.Set("X-Codex-Primary-Used-Percent", "50")
						h.Set("X-Codex-Primary-Window-Minutes", "300")
						h.Set("X-Codex-Secondary-Used-Percent", tc.percent)
						h.Set("X-Codex-Secondary-Window-Minutes", "10080")
						h.Set("X-Codex-Secondary-Reset-At", "0")
						h.Set("X-Codex-Secondary-Reset-After-Seconds", "0")
						h.Set("X-Codex-Astra-Primary-Used-Percent", tc.percent)
						h.Set("X-Codex-Astra-Primary-Window-Minutes", "43200")
						h.Set("X-Codex-Astra-Primary-Reset-At", "0")
						h.Set("X-Codex-Astra-Primary-Reset-After-Seconds", "3600")
					}
					if method == "poll" {
						if !s.ReadUsage("a", provider, []byte(body), c.t) {
							t.Fatal("rejected", body)
						}
						h = nil
					}
					s.Observe(Usage{AuthID: "a", Provider: provider, ResponseHeader: h, Failed: true, StatusCode: 429})
					a := s.Build().Providers[provider].Credentials[0]
					if len(a.Windows) != 3 {
						t.Fatalf("lost sibling: %+v", a.Windows)
					}
					for _, w := range a.Windows {
						left, reset := tc.left, time.Time{}
						switch w.Kind {
						case "5h":
							left = .5
						case "30d@astra":
							reset = c.t.Add(time.Hour)
						case "7d", "7d_fable":
						default:
							t.Fatal("unexpected kind", w.Kind)
						}
						if w.Stale || w.Remaining != left || !w.ResetAt.Equal(reset) {
							t.Fatalf("want %v left, reset %v: %+v", left, reset, w)
						}
					}
					if log := s.TakeLog(); slices.ContainsFunc(log, func(e LogEntry) bool { return e.F == FailQuota }) != (tc.left == 0) {
						t.Fatalf("429 classification: %+v", log)
					}
				})
			}
		}
	}
}

func TestRejectedClaudeLimitsWithNoReset(t *testing.T) {
	s, _ := newTestState()
	h := http.Header{}
	h.Set("Anthropic-Ratelimit-Unified-7d-Utilization", "1.2")
	h.Set("Anthropic-Ratelimit-Unified-7d-Status", "rejected")
	h.Set("Anthropic-Ratelimit-Unified-5h-Reset", "0")
	h.Set("Anthropic-Ratelimit-Unified-Status", "rejected")
	h.Set("Anthropic-Ratelimit-Unified-Representative-Claim", "five_hour")
	h.Set("Anthropic-Ratelimit-Unified-Reset", "0")
	s.Observe(Usage{AuthID: "a", Provider: "claude", ResponseHeader: h, Failed: true, StatusCode: 429})
	a := s.Build().Providers["claude"].Credentials[0]
	if len(a.Windows) != 2 || a.Windows[0].Remaining != 0 || a.Windows[1].Remaining != 0 || !a.Windows[0].ResetAt.IsZero() || !a.Unavailable {
		t.Fatalf("rejected limits: %+v", a)
	}
}

func TestWeeklyCountsKeepTheKnownReset(t *testing.T) {
	for _, field := range []string{"missing", "zero countdown", "zero timestamp", "positive"} {
		t.Run(field, func(t *testing.T) {
			s, c := newTestState()
			reset := c.t.Add(10 * time.Minute)
			body := fmt.Sprintf(`{"rate_limit":{"primary_window":null,"secondary_window":{"limit_window_seconds":604800,"used_percent":40,"reset_at":%d}}}`, reset.Unix())
			if !s.ReadUsage("a", "codex", []byte(body), c.t) {
				t.Fatal("weekly poll rejected")
			}
			c.add(time.Minute)
			h := http.Header{}
			h.Set("X-Codex-Secondary-Window-Minutes", "10080")
			h.Set("X-Codex-Secondary-Used-Percent", "100")
			switch field {
			case "zero countdown":
				h.Set("X-Codex-Secondary-Reset-After-Seconds", "0")
			case "zero timestamp":
				h.Set("X-Codex-Secondary-Reset-At", "0")
			case "positive":
				reset = reset.Add(-time.Minute)
				h.Set("X-Codex-Secondary-Reset-At", fmt.Sprint(reset.Unix()))
			}
			s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: c.t, ResponseHeader: h})
			a := s.Build().Providers["codex"].Credentials[0]
			w := a.Windows[0]
			if w.Remaining != 0 || w.Stale || !w.ObservedAt.Equal(c.t) || !w.ResetAt.Equal(reset) || !a.Unavailable || !a.BackAt.Equal(reset) {
				t.Fatalf("spent week due at %v: %+v, back at %v", reset, w, a.BackAt)
			}
			info, _ := s.Account("a")
			pool := s.Pool(PoolInput{}).Accounts[0].Windows[0]
			if !info.ResetAt.Equal(reset) || pool.ResetAt == nil || !pool.ResetAt.Equal(reset) || pool.Left != 0 || s.ResetPassed("a") {
				t.Fatalf("before expiry: account %+v, pool %+v", info, pool)
			}
			if lines := s.TakeLog(); len(lines) != 2 || (lines[1].Reset7 != 0) != (field == "positive") {
				t.Fatalf("incorrect header evidence: %+v", lines)
			}
			c.t = reset
			a = s.Build().Providers["codex"].Credentials[0]
			if !s.ResetPassed("a") || a.Unavailable || !a.Windows[0].Stale || a.Windows[0].Remaining != 1 {
				t.Fatalf("week failed to roll and request a poll: %+v", a)
			}
		})
	}
}

func TestMissingResetKeepsWeeklyPickOrder(t *testing.T) {
	s, c := newTestState()
	for id, hours := range map[string]int{"a": 8, "b": 2} {
		h := http.Header{}
		h.Set("X-Codex-Primary-Window-Minutes", "10080")
		h.Set("X-Codex-Primary-Used-Percent", "25")
		h.Set("X-Codex-Primary-Reset-At", fmt.Sprint(c.t.Add(time.Duration(hours)*time.Hour).Unix()))
		s.Observe(Usage{AuthID: id, Provider: "codex", ResponseHeader: h})
	}
	c.add(time.Minute)
	if !s.ReadUsage("b", "codex", []byte(`{"rate_limit":{"primary_window":{"used_percent":30,"limit_window_seconds":604800},"secondary_window":null}}`), c.t) {
		t.Fatal("poll rejected")
	}
	in := PickInput{Canonical: "codex:s1", Provider: "codex", Model: "gpt-6-sol", Candidates: []Candidate{{ID: "a", Provider: "codex"}, {ID: "b", Provider: "codex"}}}
	if got := checkedPick(s, in); got.AuthID != "b" {
		t.Fatalf("lost priority for the week expiring in two hours: %+v", got)
	}
}

func TestCooldownKeepsBothMethodsAtTheSameHigh(t *testing.T) {
	for _, first := range []string{"poll", "header"} {
		for _, scenario := range []string{
			"first confirms", "second confirms", "restart", "missing tie reset", "unproven tie",
			"lower reading", "retied without reset", "invalidated",
			"other confirms", "contradiction", "new high", "next week", "expired", "reset drift",
		} {
			t.Run(first+"/"+scenario, func(t *testing.T) {
				s, c := newTestState()
				reset := c.t.Add(48 * time.Hour)
				if scenario == "expired" {
					reset = c.t.Add(150 * time.Second)
				}
				read := func(header bool, used int, at time.Time) {
					t.Helper()
					if !header {
						body := claudeUsage(Window{Kind: KindWeekly, Remaining: 1 - float64(used)/100, ResetAt: at})
						if !s.ReadUsage("a", "claude", body, c.t) {
							t.Fatal("weekly poll rejected")
						}
						return
					}
					h := http.Header{}
					if used == 100 {
						h.Set("Anthropic-Ratelimit-Unified-7d-Status", "rejected")
					} else {
						h.Set("Anthropic-Ratelimit-Unified-7d-Utilization", fmt.Sprint(float64(used)/100))
					}
					if !at.IsZero() {
						h.Set("Anthropic-Ratelimit-Unified-7d-Reset", fmt.Sprint(at.Unix()))
					}
					s.Observe(Usage{AuthID: "a", Provider: "claude", RequestedAt: c.t, ResponseHeader: h})
				}
				header := first == "header"
				high := 100
				if scenario == "new high" {
					high = 80
				}
				read(header, high, reset)
				c.add(30 * time.Second)
				tie := reset
				switch scenario {
				case "missing tie reset", "unproven tie":
					tie = time.Time{}
				case "expired", "reset drift":
					tie = reset.Add(time.Minute)
				}
				read(!header, high, tie)
				want := 1
				switch scenario {
				case "second confirms":
					header = !header
				case "unproven tie":
					s = reloadReadings(t, s, c)
					header = !header
					want = 0
				case "invalidated":
					c.add(time.Second)
					s.ReadUsage("a", "claude", []byte("{}"), c.t)
					want = 0
				case "lower reading":
					c.add(time.Second)
					read(header, 98, reset.Add(time.Minute))
					s = reloadReadings(t, s, c)
				case "retied without reset":
					c.add(time.Second)
					read(header, high, time.Time{})
					header = !header
				case "restart", "reset drift":
					s = reloadReadings(t, s, c)
					if scenario == "reset drift" {
						reset = reset.Add(121 * time.Second)
						want = 0
					}
				case "new high", "next week":
					c.add(time.Second)
					if scenario == "next week" {
						reset = reset.Add(7 * 24 * time.Hour)
					}
					read(!header, 100, reset)
					want = 0
				case "expired":
					reset = tie
					want = 0
				}
				c.add(time.Minute)
				read(header, 0, reset)
				if got := s.TakeCooldownClears(); len(got) != 0 {
					t.Fatalf("cleared on the fall alone: %v", got)
				}
				c.add(time.Minute)
				switch scenario {
				case "other confirms":
					read(!header, 0, reset)
					if got := s.TakeCooldownClears(); len(got) != 0 {
						t.Fatalf("confirmed across methods: %v", got)
					}
					c.add(4*time.Minute + time.Millisecond)
				case "contradiction":
					read(!header, 100, reset)
					want = 0
				default:
					read(header, 0, reset)
				}
				if got := s.TakeCooldownClears(); len(got) != want {
					t.Fatalf("clears %v, want %d", got, want)
				}
				c.add(6 * time.Minute)
				if got := s.TakeCooldownClears(); len(got) != 0 {
					t.Fatalf("unexpected later clear: %v", got)
				}
			})
		}
	}
}

func TestCooldownKeepsResetEvidenceWithTheWeeklyHigh(t *testing.T) {
	for _, tc := range []struct {
		name        string
		first       int
		header      string
		polls       []int
		restart     bool
		missingFall bool
		want        int
	}{
		{name: "no intermediate", first: 100, want: 1},
		{name: "lower header", first: 100, header: "98", want: 1},
		{name: "lower poll", first: 100, polls: []int{98}, want: 1},
		{name: "equal poll", first: 100, polls: []int{100}, want: 1},
		{name: "restored high", first: 100, polls: []int{98}, restart: true, want: 1},
		{name: "equal header", first: 100, header: "100", want: 1},
		{name: "higher poll", first: 80, polls: []int{100}, want: 0},
		{name: "inherited high", first: 80, polls: []int{100, 98}, restart: true, want: 0},
		{name: "inherited equal", first: 80, polls: []int{100, 100}, want: 0},
		{name: "missing fall reset", first: 100, polls: []int{98}, missingFall: true, want: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			start := c.t
			reset := start.Add(48 * time.Hour)
			poll := func(used int, at int64) {
				t.Helper()
				body := fmt.Sprintf(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":%d,"reset_at":%d},"secondary_window":null}}`, used, at)
				if !s.ReadUsage("a", "codex", []byte(body), c.t) {
					t.Fatal("weekly poll rejected", body)
				}
			}
			poll(tc.first, reset.Unix())
			if tc.header != "" {
				c.add(30 * time.Second)
				h := http.Header{}
				h.Set("X-Codex-Primary-Window-Minutes", "10080")
				h.Set("X-Codex-Primary-Used-Percent", tc.header)
				s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
			}
			for _, used := range tc.polls {
				c.add(30 * time.Second)
				poll(used, 0)
			}
			if tc.restart {
				s = reloadReadings(t, s, c)
			}
			w := s.Build().Providers["codex"].Credentials[0].Windows[0]
			if w.Remaining != 0 || !w.ResetAt.Equal(reset) || w.Stale {
				t.Fatalf("lost the exhausted week or its deadline: %+v", w)
			}
			c.t = start.Add(10 * time.Minute)
			if tc.missingFall {
				poll(0, 0)
			} else {
				poll(0, reset.Unix())
			}
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatalf("cleared before confirmation: %+v", got)
			}
			c.add(time.Minute)
			poll(0, reset.Unix())
			if got := s.TakeCooldownClears(); len(got) != tc.want {
				t.Fatalf("clears after confirmation: %+v, want %d", got, tc.want)
			}
			c.add(5 * time.Minute)
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatalf("unexpected later clear: %+v", got)
			}
		})
	}
}

func reloadReadings(t *testing.T, s *State, c *clock) *State {
	t.Helper()
	data, err := json.Marshal(s.Export())
	if err != nil {
		t.Fatal(err)
	}
	var disk Persisted
	if err := json.Unmarshal(data, &disk); err != nil {
		t.Fatal(err)
	}
	restored := New("restored", c.now)
	restored.Import(disk)
	return restored
}

func TestZeroResetCannotProveCooldownClear(t *testing.T) {
	for _, missing := range []string{"first", "high", "restored high", "fall"} {
		t.Run(missing, func(t *testing.T) {
			s, c := newTestState()
			reset := c.t.Add(time.Hour)
			read := func(used string, known bool) {
				h := http.Header{}
				h.Set("X-Codex-Primary-Window-Minutes", "10080")
				h.Set("X-Codex-Primary-Used-Percent", used)
				h.Set("X-Codex-Primary-Reset-At", "0")
				h.Set("X-Codex-Primary-Reset-After-Seconds", "0")
				if known {
					h.Set("X-Codex-Primary-Reset-At", fmt.Sprint(reset.Unix()))
				}
				s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
				c.add(time.Minute)
			}
			if missing != "first" {
				read("25", true)
			}
			read("101", missing == "fall")
			if missing == "restored high" {
				s = reloadReadings(t, s, c)
			}
			w := s.Build().Providers["codex"].Credentials[0].Windows[0]
			want := reset
			if missing == "first" {
				want = time.Time{}
			}
			if w.Remaining != 0 || !w.ResetAt.Equal(want) || w.Stale {
				t.Fatalf("want exhausted until %v: %+v", want, w)
			}
			read("0", missing != "fall")
			read("0", true)
			c.add(6 * time.Minute)
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatalf("unproven reset cleared: %v", got)
			}
		})
	}
}

func TestCountsCannotBorrowAnotherWindowsReset(t *testing.T) {
	for _, change := range []string{"expired", "duration", "slot", "plan", "account", "invalidated"} {
		t.Run(change, func(t *testing.T) {
			s, c := newTestState()
			s.SetIdentity("a", "seat-1")
			s.ReadUsage("a", "codex", []byte(`{"plan_type":"plus","rate_limit":{"primary_window":{"used_percent":25,"limit_window_seconds":18000,"reset_after_seconds":60},"secondary_window":null}}`), c.t)
			c.add(time.Second)
			slot, minutes := "Primary", "300"
			switch change {
			case "expired":
				c.add(59 * time.Second)
			case "duration":
				minutes = "10080"
			case "slot":
				slot = "Secondary"
			case "plan":
				s.SetPlan("a", "codex", "Free")
			case "account":
				s.SetIdentity("a", "seat-2")
			case "invalidated":
				s.ReadUsage("a", "codex", []byte("{}"), c.t)
			}
			h := http.Header{}
			h.Set("X-Codex-"+slot+"-Window-Minutes", minutes)
			h.Set("X-Codex-"+slot+"-Used-Percent", "50")
			s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
			if !slices.ContainsFunc(s.Build().Providers["codex"].Credentials[0].Windows, func(w WindowView) bool {
				return w.Slot == strings.ToLower(slot) && w.ResetAt.IsZero() && !w.Stale && w.Remaining == .5
			}) {
				t.Fatal("new reading inherited an unrelated reset")
			}
		})
	}
}

func TestInvalidQuotaIsNotAnOverage(t *testing.T) {
	s, c := newTestState()
	for _, field := range []string{`"used_percent":-1`, `"used_percent":"110"`, `"used_percent":110,"reset_at":"0"`, `"used_percent":110,"reset_after_seconds":-1`} {
		if s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,`+field+`}}}`), c.t) {
			t.Fatal("accepted", field)
		}
	}
	s.ReadUsage("b", "claude", []byte(`{"seven_day":null,"limits":[{"kind":"weekly_scoped","percent":110}]}`), c.t)
	if got := limitsOf(s, "claude"); got != "no 7d" {
		t.Fatalf("accepted a missing model: %s", got)
	}
	for _, value := range []string{"+Inf", "NaN", "-0.1"} {
		h := http.Header{}
		h.Set("X-Codex-Primary-Window-Minutes", "10080")
		h.Set("X-Codex-Primary-Used-Percent", value)
		h.Set("Anthropic-Ratelimit-Unified-7d-Utilization", value)
		for _, provider := range []string{"codex", "claude"} {
			s.Observe(Usage{AuthID: provider, Provider: provider, ResponseHeader: h})
			if a := s.Build().Providers[provider].Credentials; slices.ContainsFunc(a, func(v *CredView) bool { return len(v.Windows) > 0 }) {
				t.Fatal("accepted", provider, value)
			}
		}
	}
}

func TestAMalformedClaudeHeaderLeavesTheLastFigureStale(t *testing.T) {
	s, c := newTestState()
	s.ReadUsage("a", "claude", []byte(`{"seven_day":{"utilization":50}}`), c.t)
	c.add(time.Minute)
	h := http.Header{}
	h.Set("Anthropic-Ratelimit-Unified-7d-Utilization", "NaN")
	s.Observe(Usage{AuthID: "a", Provider: "claude", ResponseHeader: h})
	a := s.Build().Providers["claude"].Credentials[0]
	if len(a.Windows) != 1 || !a.Windows[0].Stale || a.Windows[0].Remaining != .5 {
		t.Fatalf("bad header %+v", a)
	}
}

func TestOmittedOptionalLimitsAgeWithoutInvalidatingSharedWeeks(t *testing.T) {
	for _, tc := range []struct{ provider, kind, list, shared string }{
		{"claude", "7d_fable", "limits", `"five_hour":{"utilization":10},"seven_day":{"utilization":25}`},
		{"codex", "7d@astra", "additional_rate_limits", `"rate_limit":{"primary_window":{"limit_window_seconds":18000,"used_percent":10},"secondary_window":{"limit_window_seconds":604800,"used_percent":25}}`},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			s, c := newTestState()
			h := http.Header{}
			h.Set("Anthropic-Ratelimit-Unified-7d_oi-Utilization", "0.2")
			h.Set("Anthropic-Ratelimit-Unified-7d_opus-Utilization", "0.2")
			h.Set("X-Codex-Astra-Primary-Window-Minutes", "10080")
			h.Set("X-Codex-Astra-Primary-Used-Percent", "20")
			s.Observe(Usage{AuthID: "a", Provider: tc.provider, ResponseHeader: h})
			first := c.t
			saved := s.Export()
			s = New("restored", c.now)
			s.Import(saved)
			for i, extra := range []string{"", `,"` + tc.list + `":null`} {
				c.add(15 * time.Minute)
				if !s.ReadUsage("a", tc.provider, []byte("{"+tc.shared+extra+"}"), c.t) {
					t.Fatal("optional list required")
				}
				a := s.Build().Providers[tc.provider].Credentials[0]
				if a.ReadFailure != "" || a.Tier != 1 || len(a.Windows) < 3 || a.Windows[1].Remaining != .75 || a.Windows[1].Stale || !a.Windows[1].ObservedAt.Equal(c.t) {
					t.Fatalf("week lost %+v", a)
				}
				if tc.provider == "claude" && (len(a.Windows) != 4 || a.Windows[3].Kind != "7d_opus") {
					t.Fatalf("omitted keyed limit lost %+v", a.Windows)
				}
				for _, w := range a.Windows[2:] {
					if !w.ObservedAt.Equal(first) || w.Stale != (i == 1) || w.Remaining != .8 || slices.Contains(a.Absent, w.Kind) {
						t.Fatalf("omitted limit changed %+v", w)
					}
				}
			}
			c.add(time.Minute)
			if !s.ReadUsage("a", tc.provider, []byte("{"+tc.shared+`,"`+tc.list+`":[]}`), c.t) {
				t.Fatal("empty list rejected")
			}
			a := s.Build().Providers[tc.provider].Credentials[0]
			if !slices.Contains(a.Absent, tc.kind) || a.Windows[1].Stale {
				t.Fatalf("list did not retire %s: %+v", tc.kind, a)
			}
		})
	}
}

func TestCodexAdditionalLimitsDoNotWithdrawCodeReviewHeaders(t *testing.T) {
	s, c := newTestState()
	first := c.t
	h := http.Header{}
	h.Set("X-Codex-Code-Review-Primary-Window-Minutes", "300")
	h.Set("X-Codex-Code-Review-Primary-Used-Percent", "4")
	h.Set("X-Codex-Additional-Astra-Primary-Window-Minutes", "300")
	h.Set("X-Codex-Additional-Astra-Primary-Used-Percent", "20")
	s.Observe(Usage{AuthID: "ws", Provider: "codex", ResponseHeader: h})

	const poll = `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":null},"additional_rate_limits":%s}`
	for i, list := range []string{
		`[]`,
		`[{"limit_name":"Sol","rate_limit":{"primary_window":{"limit_window_seconds":18000,"used_percent":10}}}]`,
	} {
		c.add(15 * time.Minute)
		body := []byte(fmt.Sprintf(poll, list))
		for _, id := range []string{"ws", "peer"} {
			if !s.ReadUsage(id, "codex", body, c.t) {
				t.Fatalf("%s rejected list %s", id, list)
			}
		}
		creds := s.Build().Providers["codex"].Credentials
		if len(creds) != 2 {
			t.Fatalf("expected both accounts, got %d", len(creds))
		}
		for _, a := range creds {
			if a.ReadFailure != "" || slices.Contains(a.Absent, "5h@code-review") {
				t.Fatalf("%s misreported code review after %s: %+v", a.ID, list, a)
			}
			if len(a.Windows) == 0 || a.Windows[0].Kind != "7d" || a.Windows[0].Stale || a.Windows[0].Remaining != .75 {
				t.Fatalf("%s lost the shared week: %+v", a.ID, a.Windows)
			}
			if a.ID == "peer" {
				continue
			}
			if i == 0 && !slices.Contains(a.Absent, "5h@astra") {
				t.Fatalf("empty list did not retire Astra: %+v", a)
			}
			if !slices.ContainsFunc(a.Windows, func(w WindowView) bool {
				return w.Kind == "5h@code-review" && w.Source == "header" && w.Remaining == .96 &&
					w.ObservedAt.Equal(first) && w.Stale == (i == 1)
			}) {
				t.Fatalf("code review changed after %s: %+v", list, a.Windows)
			}
		}
	}
	c.add(time.Minute)
	body := fmt.Sprintf(poll, `[{"limit_name":"code-review","rate_limit":null}]`)
	if !s.ReadUsage("ws", "codex", []byte(body), c.t) {
		t.Fatal("explicit withdrawal rejected")
	}
	for _, a := range s.Build().Providers["codex"].Credentials {
		if a.ID == "ws" && !slices.Contains(a.Absent, "5h@code-review") {
			t.Fatalf("explicit withdrawal ignored: %+v", a)
		}
	}
}

func TestLedgerExcludesOnlyLimitsRuledOutByThePoll(t *testing.T) {
	s, c := newTestState()
	for id, body := range map[string]string{
		"complete": `{"rate_limit":{"primary_window":{"limit_window_seconds":18000,"used_percent":10},"secondary_window":{"limit_window_seconds":604800,"used_percent":20}},"additional_rate_limits":[]}`,
		"partial":  `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20}}}`,
		"family":   `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20},"secondary_window":null},"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":50}}}]}`,
		"month":    `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20},"secondary_window":{"limit_window_seconds":2592000,"used_percent":90}},"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":50},"secondary_window":null}}]}`,
		"double":   `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20},"secondary_window":{"limit_window_seconds":604800,"used_percent":10}}}`,
	} {
		if !s.ReadUsage(id, "codex", []byte(body), c.t) {
			t.Fatal(id)
		}
	}
	want := map[string][]string{
		"complete": {"30d", "30d@astra", "7d#secondary", "7d@astra"},
		"family":   {"30d", "5h", "7d#secondary"},
		"month":    {"5h", "7d#secondary", "7d@astra"},
		"double":   {"30d", "5h"},
	}
	for _, a := range s.Build().Providers["codex"].Credentials {
		if !slices.Equal(a.Absent, want[a.ID]) {
			t.Errorf("%s absent %v, want %v", a.ID, a.Absent, want[a.ID])
		}
	}
}

func TestNewPicksRespectSpentSharedSlotsOnly(t *testing.T) {
	for _, tc := range []struct{ name, body, want string }{
		{"month", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":{"limit_window_seconds":2592000,"used_percent":100}}}`, "b"},
		{"month only", `{"rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":100},"secondary_window":null}}`, "b"},
		{"second week", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":{"limit_window_seconds":604800,"used_percent":100}}}`, "b"},
		{"family", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25}},"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":100}}}]}`, "a"},
		{"some left", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":{"limit_window_seconds":2592000,"used_percent":99}}}`, "a"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			in := PickInput{Provider: "codex", Model: "gpt-6-sol", Canonical: "codex:bound", Candidates: []Candidate{{ID: "a", Provider: "codex"}, {ID: "b", Provider: "codex"}}}
			s.Observe(Usage{AuthID: "a", Provider: "codex", Model: in.Model, SessionID: in.Canonical, RequestedAt: c.t})
			if !s.ReadUsage("a", "codex", []byte(tc.body), c.t) {
				t.Fatal("poll rejected")
			}
			if got := checkedPick(s, in); got.AuthID != "a" {
				t.Fatalf("binding moved %+v", got)
			}
			in.Canonical = "codex:new"
			if got := checkedPick(s, in); got.AuthID != tc.want {
				t.Fatalf("new pick %+v, want %s", got, tc.want)
			}
			c.add(26 * time.Minute)
			in.Canonical = "codex:later"
			if got := checkedPick(s, in); got.AuthID != "a" {
				t.Fatalf("stale extra limit blocked a pick %+v", got)
			}
		})
	}
}

func TestExplicitNullLimitsWithdrawOnlyTheirScope(t *testing.T) {
	for _, null := range []string{`null`, `{"primary_window":null,"secondary_window":null}`} {
		s, c := newTestState()
		const week = `{"primary_window":{"used_percent":25,"limit_window_seconds":604800},"secondary_window":null}`
		read := func(shared, family string) {
			t.Helper()
			c.add(time.Minute)
			body := fmt.Sprintf(`{"rate_limit":%s,"additional_rate_limits":[{"limit_name":"astra","rate_limit":%s}],"credits":{"balance":3}}`, shared, family)
			if !s.ReadUsage("a", "codex", []byte(body), c.t) {
				t.Fatalf("valid nullable entry rejected: %s", body)
			}
		}
		read(week, week)
		read(week, null)
		a := s.Build().Providers["codex"].Credentials[0]
		if len(a.Windows) != 1 || a.Windows[0].Kind != "7d" || a.Windows[0].Stale || !slices.Contains(a.Absent, "7d@astra") || *a.Credits.Stale {
			t.Fatalf("family withdrawal invalidated shared reading: %+v", a)
		}
		read(null, week)
		a = s.Build().Providers["codex"].Credentials[0]
		if len(a.Windows) != 1 || a.Windows[0].Kind != "7d@astra" || !slices.Contains(a.Absent, "7d") {
			t.Fatalf("shared withdrawal invalidated family: %+v", a)
		}
		read(null, null)
		if a = s.Build().Providers["codex"].Credentials[0]; len(a.Windows) != 0 || a.ReadFailure != "" || !a.Credits.ReadAt.Equal(c.t) {
			t.Fatalf("all absent: %+v", a)
		}
	}
	s, c := newTestState()
	s.ReadUsage("a", "claude", []byte(`{"seven_day":{"utilization":12}}`), c.t)
	c.add(time.Minute)
	if !s.ReadUsage("a", "claude", []byte(`{"five_hour":null,"seven_day":null}`), c.t) {
		t.Fatal("Claude explicitly named both limits absent")
	}
	if a := s.Build().Providers["claude"].Credentials[0]; len(a.Windows) != 0 || !slices.Contains(a.Absent, "7d") {
		t.Fatalf("Claude kept withdrawn week: %+v", a)
	}
}

func TestMissingLimitKeysCannotProveAbsence(t *testing.T) {
	for _, body := range []string{`{}`, `{"rate_limit":{}}`, `{"rate_limit":{"primary_window":null}}`, `{"rate_limit":{"primary_window":null},"additional_rate_limits":[]}`, `{"additional_rate_limits":[{"limit_name":"astra","rate_limit":false}]}`} {
		s, c := newTestState()
		s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"used_percent":25,"limit_window_seconds":604800}}}`), c.t)
		c.add(time.Minute)
		if s.ReadUsage("a", "codex", []byte(body), c.t) {
			t.Fatalf("accepted %s", body)
		}
		if a := s.Build().Providers["codex"].Credentials[0]; len(a.Windows) != 1 || !a.Windows[0].Stale || a.Windows[0].Remaining != .75 {
			t.Fatalf("discarded week for %s: %+v", body, a)
		}
	}
}

func TestCodexAllSpentKeepsLastResortRanking(t *testing.T) {
	for _, tc := range []struct {
		name    string
		seconds int
	}{
		{"five hours", 18000}, {"week", 604800}, {"month", 2592000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			in := PickInput{Canonical: "codex:new", Provider: "codex", Model: "gpt-6-sol",
				Candidates: []Candidate{{ID: "b", Provider: "codex"}, {ID: "a", Provider: "codex"}}}
			body := []byte(fmt.Sprintf(`{"rate_limit":{"primary_window":{"limit_window_seconds":%d,"used_percent":100},"secondary_window":null}}`, tc.seconds))
			for _, candidate := range in.Candidates {
				if !s.ReadUsage(candidate.ID, "codex", body, c.t) {
					t.Fatal("rejected usage")
				}
			}
			if got := checkedPick(s, in); !got.Handled || got.Reject || got.AuthID != "a" {
				t.Fatalf("break the tie by account ID: %+v", got)
			}
			in.Canonical = "codex:another"
			in.Candidates = append(in.Candidates, Candidate{ID: "c", Provider: "codex"})
			if !s.ReadUsage("c", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":null}}`), c.t) {
				t.Fatal("rejected available peer")
			}
			if got := checkedPick(s, in); !got.Handled || got.Reject || got.AuthID != "c" {
				t.Fatalf("available peer lost to a spent account: %+v", got)
			}
		})
	}
}

func TestSpentSharedSlotGovernsHealthSwitchAndRefusal(t *testing.T) {
	s, c := newTestState()
	in := PickInput{Canonical: "claude:s1", Provider: "codex", Model: "gpt-6-sol", Candidates: []Candidate{{ID: "a", Provider: "codex"}}}
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}})
	s.UpdateRegistry([]Registered{{ID: "a", Provider: "codex", Models: []string{"gpt-6-sol"}}})
	s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":{"limit_window_seconds":2592000,"used_percent":100}}}`), c.t)
	if got := s.Health("codex", in.Model); got != "exhausted" {
		t.Fatalf("shared month spent, health %s", got)
	}
	if got := checkedPick(s, in); !got.Handled || got.Reject || got.AuthID != "a" {
		t.Fatalf("only offered account: %+v", got)
	}
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}, {ID: "b", Provider: "codex"}})
	in.Candidates = append(in.Candidates, Candidate{ID: "b", Provider: "codex"})
	s.ReadUsage("b", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":null}}`), c.t)
	request := Usage{AuthID: "b", Provider: "codex", SessionID: in.Canonical, Model: in.Model, RequestedAt: c.t}
	s.Observe(request)
	if ack := s.Apply(Command{CommandID: "c1", BootID: "boot-1", CreatedAt: c.t, Session: "s1", Action: "switch", AuthID: "a"}); ack.Status != "rejected" || !strings.Contains(ack.Reason, "30d quota used up") {
		t.Fatalf("spent destination: %+v", ack)
	}
	if got := checkedPick(s, in); got.AuthID != "b" {
		t.Fatalf("healthy binding moved: %+v", got)
	}
	in.Canonical = "claude:s2"
	request.AuthID, request.SessionID = "a", in.Canonical
	s.Observe(request)
	if v := s.Build().Sessions["s2"]; !slices.Equal(v.Blocked, []string{"a"}) || !v.SwitchImminent || v.NextAuthID != "b" {
		t.Fatalf("session eligibility: %+v", v)
	}
	if got := checkedPick(s, in); got.AuthID != "a" {
		t.Fatalf("binding moved without refusal: %+v", got)
	}
	s.TakeLog()
	request.Failed, request.StatusCode = true, 429
	s.Observe(request)
	if lines := s.TakeLog(); !slices.ContainsFunc(lines, func(e LogEntry) bool { return e.F == FailQuota }) {
		t.Fatalf("429 not classified as quota: %+v", lines)
	}
	if got := checkedPick(s, in); got.AuthID != "b" {
		t.Fatalf("refusal did not move to available account: %+v", got)
	}
}

func TestMeasuredMonthNeedsNoBlindPickPoll(t *testing.T) {
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}})
	s.UpdateRegistry([]Registered{{ID: "a", Provider: "codex", Models: []string{"gpt-6-sol"}}})
	in := PickInput{Canonical: "codex:new", Provider: "codex", Model: "gpt-6-sol", Candidates: []Candidate{{ID: "a", Provider: "codex"}}}
	s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":25},"secondary_window":null}}`), c.t)
	if a := s.Build().Providers["codex"].Credentials[0]; s.NeedsQuotaRead(in) || s.Health("codex", in.Model) != "healthy" || a.Reason != "non-weekly quota measured" || a.Tier != 2 {
		t.Fatalf("fresh month misclassified: %+v", a)
	}
	c.add(26 * time.Minute)
	if !s.NeedsQuotaRead(in) {
		t.Fatal("stale month suppressed refresh")
	}
}

func TestSupersededHeadersKeepTokensButNotQuotaInTheReport(t *testing.T) {
	s, c := newTestState()
	read := func(at time.Time, used string) {
		h := http.Header{}
		for _, key := range []string{"5h", "7d", "7d_oi"} {
			h.Set("Anthropic-Ratelimit-Unified-"+key+"-Utilization", used)
			h.Set("Anthropic-Ratelimit-Unified-"+key+"-Reset", fmt.Sprint(c.t.Add(time.Hour).Unix()))
		}
		s.Observe(Usage{AuthID: "a", AuthIndex: "1", Provider: "claude", RequestedAt: at, ResponseHeader: h, Input: 123})
	}
	read(c.t, "0.405")
	read(c.t.Add(-5*time.Second), "0.41")
	lines := s.TakeLog()
	if len(lines) != 2 || lines[1].Input != 123 || lines[1].Used5h != nil || lines[1].Used7d != nil || len(lines[1].X) != 0 {
		t.Fatalf("late usage: %+v", lines)
	}
	windows := s.Build().Providers["claude"].Credentials[0].Windows
	if len(windows) != 3 {
		t.Fatalf("missing header windows: %+v", windows)
	}
	for _, w := range windows {
		points := AccountSeries(lines, "a", w.Kind, c.t.UnixMilli()).Points
		if !near(w.Remaining, .595) || len(points) != 1 || !near(points[0].Used, .405) {
			t.Fatalf("live %+v, report %+v", w, points)
		}
	}
	c.add(time.Second)
	read(c.t, "0.42")
	c.add(time.Second)
	read(c.t, "0.415")
	lines = append(lines, s.TakeLog()...)
	points := AccountSeries(lines, "a", "7d", c.t.UnixMilli()).Points
	if len(points) != 2 || !near(points[1].Used, .42) {
		t.Fatalf("valid peak lost: %+v", points)
	}
	c.add(10 * time.Second)
	read(c.t, "0")
	read(c.t.Add(-time.Second), "0.44")
	c.add(time.Minute)
	read(c.t, "0")
	lines = append(lines, s.TakeLog()...)
	points = AccountSeries(lines, "a", "7d", c.t.UnixMilli()).Points
	if len(points) != 3 || points[2].Mark != MarkReset || points[2].Used != 0 || len(s.TakeCooldownClears()) != 1 {
		t.Fatalf("superseded header interfered with a real reset: %+v", points)
	}
}

// limitsOf writes an account's limits as "7d 20", the share used, with "stale" after a figure that
// is no longer current, then the ones it is known to lack.
func limitsOf(s *State, provider string) string {
	a := s.Build().Providers[provider].Credentials[0]
	var out []string
	for _, w := range a.Windows {
		text := fmt.Sprintf("%s %.0f", w.Kind, 100*(1-w.Remaining))
		if w.Stale {
			text += " stale"
		}
		out = append(out, text)
	}
	for _, kind := range a.Absent {
		out = append(out, "no "+kind)
	}
	return strings.Join(out, ", ")
}

const codexLimits = `{"plan_type":"plus","credits":{"balance":"5"},
	"rate_limit":{"primary_window":{"used_percent":10,"limit_window_seconds":18000},"secondary_window":{"used_percent":20,"limit_window_seconds":604800}},
	"additional_rate_limits":[
		{"limit_name":"Astra","rate_limit":{"primary_window":{"used_percent":30,"limit_window_seconds":604800},"secondary_window":null}},
		{"limit_name":"Sol","rate_limit":{"primary_window":{"used_percent":40,"limit_window_seconds":604800},"secondary_window":null}}]}`

const claudeLimits = `{"five_hour":{"utilization":10},"seven_day":{"utilization":20},"seven_day_opus":{"utilization":30},"seven_day_sonnet":null,
	"limits":[{"kind":"weekly_scoped","percent":40,"scope":{"model":{"display_name":"Fable"}}}]}`

func TestOneBadLimitInAUsageAnswerCostsOnlyThatLimit(t *testing.T) {
	later := strings.NewReplacer("\n", "", "\t", "", `:10,`, `:11,`, `:20,`, `:21,`, `:30,`, `:31,`, `:40,`, `:41,`, `:10}`, `:11}`, `:20}`, `:21}`, `:30}`, `:31}`)
	const (
		shared = `"rate_limit":{"primary_window":{"used_percent":11,"limit_window_seconds":18000},"secondary_window":{"used_percent":21,"limit_window_seconds":604800}}`
		astra  = `{"limit_name":"Astra","rate_limit":{"primary_window":{"used_percent":31,"limit_window_seconds":604800},"secondary_window":null}}`
		scope  = `"scope":{"model":{"display_name":"Fable"}}`
	)
	for _, tc := range []struct{ name, provider, old, new, want string }{
		{"nothing bad", "codex", "", "", "5h 11, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a figure in quotes", "codex", `"used_percent":11`, `"used_percent":"11"`, "5h 10 stale, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a figure too large to hold", "codex", `"used_percent":11`, `"used_percent":1e999`, "5h 10 stale, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a window of no length", "codex", `:18000`, `:0`, "5h 10 stale, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a slot with nothing in it", "codex", `"used_percent":11,"limit_window_seconds":18000`, `"used_percent":0,"limit_window_seconds":0,"reset_at":0`, "7d 21, 7d@astra 31, 7d@sol 41, no 5h"},
		{"a slot left out", "codex", `"primary_window":{"used_percent":11,"limit_window_seconds":18000},`, ``, "5h 10 stale, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"the shared limits left out", "codex", shared + ",", ``, "5h 10 stale, 7d 20 stale, 7d@astra 31, 7d@sol 41"},
		{"the shared limits of another type", "codex", shared, `"rate_limit":false`, "5h 10 stale, 7d 20 stale, 7d@astra 31, 7d@sol 41"},
		{"a family's figure", "codex", `:31,`, `:-1,`, "5h 11, 7d 21, 7d@astra 30 stale, 7d@sol 41"},
		{"a family without its limits", "codex", astra, `{"limit_name":"Astra"}`, "5h 11, 7d 21, 7d@astra 30 stale, 7d@sol 41"},
		{"a family twice", "codex", astra, astra + "," + astra, "5h 11, 7d 21, 7d@astra 30 stale, 7d@sol 41"},
		{"a family without a name", "codex", `"limit_name":"Astra",`, ``, "5h 11, 7d 21, 7d@astra 30 stale, 7d@sol 41"},
		{"a family of a name no window can carry", "codex", `"Astra"`, `"Nova (beta)"`, "5h 11, 7d 21, 7d@sol 41, no 7d@astra"},
		{"no list of families", "codex", `"additional_rate_limits":[`, `"additional_rate_limits":0,"x":[`, "5h 11, 7d 21, 7d@astra 30 stale, 7d@sol 40 stale"},
		{"a bad family beside limits withdrawn", "codex", shared + `,"additional_rate_limits":[` + astra, `"rate_limit":null,"additional_rate_limits":[{"limit_name":"Astra"}`, "7d@astra 30 stale, 7d@sol 41, no 5h, no 7d"},

		{"nothing bad", "claude", "", "", "5h 11, 7d 21, 7d_fable 41, 7d_opus 31, no 7d_sonnet"},
		{"a figure in quotes", "claude", `"five_hour":{"utilization":11}`, `"five_hour":{"utilization":"11"}`, "5h 10 stale, 7d 21, 7d_fable 41, 7d_opus 31, no 7d_sonnet"},
		{"a figure too large to hold", "claude", `"five_hour":{"utilization":11}`, `"five_hour":{"utilization":1e999}`, "5h 10 stale, 7d 21, 7d_fable 41, 7d_opus 31, no 7d_sonnet"},
		{"a reset that is no time", "claude", `"seven_day":{"utilization":21}`, `"seven_day":{"utilization":21,"resets_at":"soon"}`, "5h 11, 7d 20 stale, 7d_fable 41, 7d_opus 31, no 7d_sonnet"},
		{"the week left out", "claude", `"seven_day":{"utilization":21},`, ``, "5h 11, 7d 20 stale, 7d_fable 41, 7d_opus 31, no 7d_sonnet"},
		{"a model's week", "claude", `"seven_day_opus":{"utilization":31}`, `"seven_day_opus":[]`, "5h 11, 7d 21, 7d_fable 41, 7d_opus 30 stale, no 7d_sonnet"},
		{"a row's figure", "claude", `"percent":41,`, `"percent":1e999,`, "5h 11, 7d 21, 7d_fable 40 stale, 7d_opus 31, no 7d_sonnet"},
		{"a row without its model", "claude", scope, `"scope":{}`, "5h 11, 7d 21, 7d_fable 40 stale, 7d_opus 31, no 7d_sonnet"},
		{"no list of rows", "claude", `"limits":[`, `"limits":0,"x":[`, "5h 11, 7d 21, 7d_fable 40 stale, 7d_opus 31, no 7d_sonnet"},
	} {
		t.Run(tc.provider+"/"+tc.name, func(t *testing.T) {
			s, c := newTestState()
			first := map[string]string{"codex": codexLimits, "claude": claudeLimits}[tc.provider]
			if !s.ReadUsage("a", tc.provider, []byte(first), c.t) {
				t.Fatal("rejected", first)
			}
			c.add(time.Minute)
			body := later.Replace(first)
			if tc.old != "" && !strings.Contains(body, tc.old) {
				t.Fatalf("%s is not in %s", tc.old, body)
			}
			body = strings.Replace(body, tc.old, tc.new, 1)
			if !s.ReadUsage("a", tc.provider, []byte(body), c.t) {
				t.Errorf("rejected %s", body)
			}
			if got := limitsOf(s, tc.provider); got != tc.want {
				t.Errorf("limits\n got %s\nwant %s", got, tc.want)
			}
			if tc.provider == "codex" {
				if unread := unranked.MatchString(tc.want); codexVerdict(s) != map[bool]string{true: "unknown, 2 quota unknown", false: "healthy, 1 weekly quota resets soonest"}[unread] {
					t.Errorf("verdict %s for %s", codexVerdict(s), tc.want)
				}
			}
			a := s.Build().Providers[tc.provider].Credentials[0]
			if a.ReadFailure != "" || tc.provider == "codex" && (*a.Credits.Stale || !a.Credits.ReadAt.Equal(c.t)) {
				t.Errorf("the rest of the answer: failure %q, credits %+v", a.ReadFailure, a.Credits)
			}
		})
	}
}

func TestOneBadLimitInHeadersCostsOnlyThatLimit(t *testing.T) {
	codex := map[string]string{
		"X-Codex-Primary-Window-Minutes": "300", "X-Codex-Primary-Used-Percent": "11",
		"X-Codex-Secondary-Window-Minutes": "10080", "X-Codex-Secondary-Used-Percent": "21",
		"X-Codex-Bengalfox-Limit-Name": "Astra", "X-Codex-Bengalfox-Primary-Window-Minutes": "10080", "X-Codex-Bengalfox-Primary-Used-Percent": "31",
		"X-Codex-Sol-Primary-Window-Minutes": "10080", "X-Codex-Sol-Primary-Used-Percent": "41",
	}
	claude := map[string]string{
		"Anthropic-Ratelimit-Unified-5h-Utilization": ".11", "Anthropic-Ratelimit-Unified-7d-Utilization": ".21",
		"Anthropic-Ratelimit-Unified-7d_oi-Utilization": ".41", "Anthropic-Ratelimit-Unified-7d_opus-Utilization": ".31",
	}
	for _, tc := range []struct {
		name, provider string
		set            map[string]string
		want           string
	}{
		{"nothing bad", "codex", nil, "5h 11, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a figure that is no number", "codex", map[string]string{"X-Codex-Primary-Used-Percent": "NaN"}, "5h 10 stale, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a figure without its window", "codex", map[string]string{"X-Codex-Primary-Window-Minutes": ""}, "5h 10 stale, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a reset that is no time", "codex", map[string]string{"X-Codex-Secondary-Reset-At": "soon"}, "5h 11, 7d 20 stale, 7d@astra 31, 7d@sol 41"},
		{"a family's figure", "codex", map[string]string{"X-Codex-Sol-Primary-Used-Percent": "-1"}, "5h 11, 7d 21, 7d@astra 31, 7d@sol 40 stale"},
		{"a family of a name no window can carry", "codex", map[string]string{"X-Codex-Bengalfox-Limit-Name": "Nova (beta)"}, "5h 11, 7d 21, 7d@astra 30, 7d@sol 41"},
		{"a slot with nothing in it", "codex", map[string]string{"X-Codex-Primary-Window-Minutes": "0", "X-Codex-Primary-Used-Percent": "0"}, "5h 10, 7d 21, 7d@astra 31, 7d@sol 41"},
		{"a family spelled twice", "codex", map[string]string{"X-Codex-Additional-Astra-Primary-Window-Minutes": "10080", "X-Codex-Additional-Astra-Primary-Used-Percent": "33"}, "5h 11, 7d 21, 7d@astra 33, 7d@sol 41"},
		{"a family spelled twice, apart", "codex", map[string]string{"X-Codex-Additional-Astra-Primary-Window-Minutes": "300", "X-Codex-Additional-Astra-Primary-Used-Percent": "33"}, "5h 11, 7d 21, 7d@astra 30 stale, 7d@sol 41"},

		{"nothing bad", "claude", nil, "5h 11, 7d 21, 7d_fable 41, 7d_opus 31, no 7d_sonnet"},
		{"a figure that is no number", "claude", map[string]string{"Anthropic-Ratelimit-Unified-5h-Utilization": "NaN"}, "5h 10 stale, 7d 21, 7d_fable 41, 7d_opus 31, no 7d_sonnet"},
		{"a reset that is no time", "claude", map[string]string{"Anthropic-Ratelimit-Unified-7d_oi-Reset": "soon"}, "5h 11, 7d 21, 7d_fable 40 stale, 7d_opus 31, no 7d_sonnet"},
	} {
		t.Run(tc.provider+"/"+tc.name, func(t *testing.T) {
			s, c := newTestState()
			s.ReadUsage("a", tc.provider, []byte(map[string]string{"codex": codexLimits, "claude": claudeLimits}[tc.provider]), c.t)
			c.add(time.Minute)
			h := http.Header{}
			for name, value := range map[string]map[string]string{"codex": codex, "claude": claude}[tc.provider] {
				h.Set(name, value)
			}
			for name, value := range tc.set {
				h.Set(name, value)
			}
			s.Observe(Usage{AuthID: "a", Provider: tc.provider, RequestedAt: c.t, ResponseHeader: h})
			if got := limitsOf(s, tc.provider); got != tc.want {
				t.Errorf("limits\n got %s\nwant %s", got, tc.want)
			}
			if tc.provider == "codex" {
				if unread := unranked.MatchString(tc.want); codexVerdict(s) != map[bool]string{true: "unknown, 2 quota unknown", false: "healthy, 1 weekly quota resets soonest"}[unread] {
					t.Errorf("verdict %s for %s", codexVerdict(s), tc.want)
				}
			}
		})
	}
}

// unranked finds a shared limit no longer current, or no week at all, in what limitsOf writes.
var unranked = regexp.MustCompile(`(^|, )((5h|7d) \d+ stale|no 7d(,|$))`)

// codexVerdict is the health of a model that sign-in a serves, then its tier and reason.
func codexVerdict(s *State) string {
	const model = "gpt-6-sol"
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}})
	s.UpdateRegistry([]Registered{{ID: "a", Provider: "codex", Models: []string{model}}})
	a := s.Build().Providers["codex"].Credentials[0]
	return fmt.Sprintf("%s, %d %s", s.Health("codex", model), a.Tier, a.Reason)
}

// codexSlots is a usage answer's shared limits, each slot as "used/seconds", "" for one left out.
func codexSlots(primary, secondary string) string {
	var slots []string
	for name, slot := range map[string]string{"primary": primary, "secondary": secondary} {
		if used, seconds, ok := strings.Cut(slot, "/"); ok {
			slot = fmt.Sprintf(`{"used_percent":%s,"limit_window_seconds":%s}`, used, seconds)
		}
		if slot != "" {
			slots = append(slots, fmt.Sprintf(`"%s_window":%s`, name, slot))
		}
	}
	return `"rate_limit":{` + strings.Join(slots, ",") + `}`
}

// A shared Codex limit an answer told of illegibly, or should have named, can be the one used up:
// the account is unknown until that slot is read or ruled out, unless another limit blocks it.
func TestAnUnreadSharedCodexLimitLeavesTheAccountUnknown(t *testing.T) {
	const (
		unknown   = "unknown, 2 quota unknown"
		healthy   = "healthy, 1 weekly quota resets soonest"
		exhausted = "exhausted, 3 weekly quota used up"
		week      = "20/604800"
		bad       = `"100"/18000`
	)
	type step func(s *State, c *clock) *State
	poll := func(primary, secondary string) step {
		return func(s *State, c *clock) *State {
			s.ReadUsage("a", "codex", []byte("{"+codexSlots(primary, secondary)+"}"), c.t)
			return s
		}
	}
	raw := func(body string) step {
		return func(s *State, c *clock) *State { s.ReadUsage("a", "codex", []byte(body), c.t); return s }
	}
	header := func(primary, secondary string) step {
		return func(s *State, c *clock) *State {
			h := http.Header{}
			for name, slot := range map[string]string{"Primary": primary, "Secondary": secondary} {
				if used, minutes, ok := strings.Cut(slot, "/"); ok {
					h.Set("X-Codex-"+name+"-Used-Percent", used)
					h.Set("X-Codex-"+name+"-Window-Minutes", minutes)
				}
			}
			s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: c.t, ResponseHeader: h})
			return s
		}
	}
	restart := func(s *State, c *clock) *State { return reloadReadings(t, s, c) }
	wait := func(s *State, c *clock) *State { c.add(26 * time.Minute); return s }
	for _, tc := range []struct {
		name  string
		steps []step
		want  string
	}{
		{"first answer, a bad slot", []step{poll(bad, week)}, unknown},
		{"first answer, a slot left out", []step{poll("", week)}, unknown},
		{"first answer, a bad slot beside a month", []step{poll(bad, "20/2592000")}, unknown},
		{"first headers, a bad slot", []step{header("NaN/300", "20/10080")}, unknown},
		{"another length used up, then bad", []step{poll("100/28800", week), poll(`"100"/28800`, week)}, unknown},
		{"another length used up, then left out", []step{poll("100/28800", week), poll("", week)}, unknown},
		{"another length used up, then bad in headers", []step{poll("100/28800", week), header("NaN/480", "20/10080")}, unknown},
		{"an unreadable answer, then headers of the week alone", []step{poll("100/28800", week), raw(`{}`), header("", "20/10080")}, unknown},
		{"an unreadable answer with a bad slot, then headers of the week alone", []step{raw("{" + codexSlots(bad, `"20"/604800`) + "}"), header("", "20/10080")}, unknown},
		{"a slot ruled out, then bad", []step{poll("null", week), poll(bad, week)}, unknown},
		{"a week alone, then an unreadable answer", []step{poll(week, "null"), raw(`{}`)}, unknown},
		{"a bad slot beside a used-up week", []step{poll(bad, "100/604800")}, exhausted},
		{"kept over a restart", []step{poll(bad, week), restart}, unknown},
		{"kept over headers that do not name it", []step{poll(bad, week), header("", "21/10080")}, unknown},

		{"read by the next answer", []step{poll(bad, week), poll("10/18000", week)}, healthy},
		{"read by headers", []step{poll(bad, week), header("10/300", "")}, healthy},
		{"bad in headers, read by the next answer", []step{header("NaN/300", "20/10080"), poll("10/18000", week)}, healthy},
		{"ruled out", []step{poll(bad, week), poll("null", week)}, healthy},
		{"a slot ruled out, then left out", []step{poll(week, "null"), poll(week, "")}, healthy},
		{"a slot ruled out, an unreadable answer, then headers without it", []step{poll(week, "null"), raw(`{}`), header("20/10080", "")}, healthy},
		{"a slot ruled out, an unreadable answer, then headers with it empty", []step{poll(week, "null"), raw(`{}`), header("20/10080", "0/0")}, healthy},
		{"a slot never told of, an unreadable answer, then headers without it", []step{raw(`{}`), header("20/10080", "")}, healthy},
		{"read after a restart", []step{poll(bad, week), restart, poll("10/18000", week)}, healthy},

		{"a bad family", []step{raw("{" + codexSlots("null", week) + `,"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{}}]}`)}, healthy},
		{"a bad code-review limit", []step{raw("{" + codexSlots("null", week) + `,"additional_rate_limits":[{"limit_name":"code-review","rate_limit":{}}]}`)}, healthy},
		{"a month that only aged", []step{poll("50/2592000", week), wait, header("", "20/10080")}, healthy},
		{"another account signed in", []step{func(s *State, c *clock) *State { s.SetIdentity("a", "codex:one"); return s }, poll(bad, week),
			func(s *State, c *clock) *State { s.SetIdentity("a", "codex:two"); return s }, header("", "20/10080")}, healthy},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			for _, step := range tc.steps {
				s = step(s, c)
				c.add(time.Minute)
			}
			if got := codexVerdict(s); got != tc.want {
				t.Errorf("got %s, want %s with %s", got, tc.want, limitsOf(s, "codex"))
			}
		})
	}
}

// claudeVerdict is the health of model over the sign-ins that serve it, then how sign-in a ranks.
func claudeVerdict(s *State, model string) string {
	snap := s.BuildForModel("claude", model, "")
	for _, row := range snap.Preview.Rows {
		if row.AuthID == "a" {
			return strings.TrimSpace(fmt.Sprintf("%s, %s %s", snap.Serving.Health, row.ReasonCode, row.Params["window"]))
		}
	}
	return snap.Serving.Health + ", not ranked"
}

func serveClaude(s *State, ids ...string) {
	var accounts []CredInfo
	var registered []Registered
	for _, id := range ids {
		accounts = append(accounts, CredInfo{ID: id, Provider: "claude"})
		registered = append(registered, Registered{ID: id, Provider: "claude", Models: []string{fable, opus, "claude-sonnet-5-5"}})
	}
	s.UpdateInventory(accounts)
	s.UpdateRegistry(registered)
}

const claudeShared = `{"five_hour":{"utilization":10},"seven_day":{"utilization":20}`

// claudeFable is a usage answer whose list holds Fable's own week with this use, as JSON.
func claudeFable(used string) string {
	return claudeShared + `,"limits":[{"kind":"weekly_scoped","percent":` + used + `,"scope":{"model":{"display_name":"Fable"}}}]}`
}

// A model's own Claude week an answer told of illegibly can be the one used up: the account is
// unknown for that model alone, until that week is read or ruled out.
func TestAnUnreadClaudeModelWeekLeavesTheAccountUnknownForThatModel(t *testing.T) {
	const (
		sonnet = "claude-sonnet-5-5"
		oi     = "Anthropic-Ratelimit-Unified-7d_oi-Utilization"
		week   = "healthy, ready 7d"
		own    = "healthy, ready 7d_fable"
		unread = "unknown, quota_unknown 7d_fable"
	)
	type answer struct {
		body    string
		headers map[string]string
	}
	poll := func(body string) answer { return answer{body: body} }
	header := func(extra ...string) answer {
		h := map[string]string{"Anthropic-Ratelimit-Unified-5h-Utilization": ".1", "Anthropic-Ratelimit-Unified-7d-Utilization": ".2"}
		for i := 0; i < len(extra); i += 2 {
			h[extra[i]] = extra[i+1]
		}
		return answer{headers: h}
	}
	restart := answer{}
	bad := poll(claudeFable(`"100"`))
	for _, tc := range []struct {
		name, model string
		answers     []answer
		want        string
	}{
		{"a bad figure", fable, []answer{bad}, unread},
		{"a row without its model", fable, []answer{poll(claudeShared + `,"limits":[{"kind":"weekly_scoped","percent":100,"scope":{}}]}`)}, unread},
		{"no list of rows", fable, []answer{poll(claudeShared + `,"limits":0}`)}, unread},
		{"a bad header", fable, []answer{header(oi, "NaN")}, unread},
		{"a bad Opus week", opus, []answer{poll(claudeShared + `,"seven_day_opus":{"utilization":"100"}}`)}, "unknown, quota_unknown 7d_opus"},
		{"a bad Sonnet week", sonnet, []answer{poll(claudeShared + `,"seven_day_sonnet":[]}`)}, "unknown, quota_unknown 7d_sonnet"},
		{"a bad Opus header", opus, []answer{header("Anthropic-Ratelimit-Unified-7d_opus-Utilization", "-1")}, "unknown, quota_unknown 7d_opus"},
		{"ruled out, then bad", fable, []answer{poll(claudeShared + `,"limits":[]}`), bad}, unread},
		{"an unreadable answer with a bad figure, then headers without it", fable, []answer{poll(`{"limits":[{"kind":"weekly_scoped","percent":"100","scope":{"model":{"display_name":"Fable"}}}]}`), header()}, unread},
		{"kept over an answer that does not name it", fable, []answer{bad, poll(claudeShared + `}`)}, unread},
		{"kept over a restart", fable, []answer{bad, restart}, unread},
		{"a bad figure beside a used-up week", fable, []answer{poll(strings.Replace(claudeFable(`"100"`), ":20}", ":100}", 1))}, "exhausted, used_up 7d"},

		{"another model", opus, []answer{bad}, week},
		{"never told of", fable, []answer{poll(claudeShared + `}`)}, week},
		{"never told of, an unreadable answer, then headers", fable, []answer{poll(claudeShared + `}`), poll(`{}`), header()}, week},
		{"read by the next answer", fable, []answer{bad, poll(claudeFable("40"))}, own},
		{"read by headers", fable, []answer{bad, header(oi, ".4")}, own},
		{"bad in headers, read by the next answer", fable, []answer{header(oi, "NaN"), poll(claudeFable("40"))}, own},
		{"ruled out", fable, []answer{bad, poll(claudeShared + `,"limits":[]}`)}, week},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			serveClaude(s, "a")
			for _, a := range tc.answers {
				switch {
				case a.headers != nil:
					h := http.Header{}
					for name, value := range a.headers {
						h.Set(name, value)
					}
					s.Observe(Usage{AuthID: "a", Provider: "claude", RequestedAt: c.t, ResponseHeader: h})
				case a.body != "":
					s.ReadUsage("a", "claude", []byte(a.body), c.t)
				default:
					s = reloadReadings(t, s, c)
					serveClaude(s, "a")
				}
				c.add(time.Minute)
			}
			if got := claudeVerdict(s, tc.model); got != tc.want {
				t.Errorf("got %s, want %s with %s", got, tc.want, limitsOf(s, "claude"))
			}
		})
	}
}

// claudeStep is what one step told of a sign-in's limits: a usage answer, or response headers of the
// 5-hour window, the week and any others by name.
type claudeStep struct {
	id, body, five, week string
	others               map[string]string
}

func (a claudeStep) take(s *State, at time.Time) {
	if a.body != "" {
		s.ReadUsage(a.id, "claude", []byte(a.body), at)
		return
	}
	h := http.Header{}
	for name, value := range map[string]string{"5h": a.five, "7d": a.week} {
		if value != "" {
			h.Set("Anthropic-Ratelimit-Unified-"+name+"-Utilization", value)
		}
	}
	for name, value := range a.others {
		h.Set("Anthropic-Ratelimit-Unified-"+name+"-Utilization", value)
	}
	s.Observe(Usage{AuthID: a.id, Provider: "claude", RequestedAt: at, ResponseHeader: h})
}

// A limit ruled out before and told of illegibly since is not known to be absent.
func TestAnIllegibleClaudeLimitEndsItsAbsence(t *testing.T) {
	const (
		weekOnly = `{"five_hour":null,"seven_day":{"utilization":20}}`
		healthy  = "healthy, ready 7d"
		unread   = "unknown, quota_unknown 5h"
	)
	badFive := claudeStep{id: "a", five: "NaN", week: ".2"}
	week := claudeStep{id: "a", week: ".2"}
	restart := claudeStep{}
	poll := func(body string) claudeStep { return claudeStep{id: "a", body: body} }
	for _, tc := range []struct {
		name  string
		steps []claudeStep
		want  string
		none  bool // the 5-hour window is listed as absent
	}{
		{"ruled out", []claudeStep{poll(weekOnly), week}, healthy, true},
		{"then bad in headers", []claudeStep{poll(weekOnly), badFive}, unread, false},
		{"kept over headers without it", []claudeStep{poll(weekOnly), badFive, week}, unread, false},
		{"kept over a restart", []claudeStep{poll(weekOnly), badFive, restart}, unread, false},
		{"bad in an unreadable answer, then headers", []claudeStep{poll(weekOnly), poll(`{"five_hour":{"utilization":"10"}}`), week}, unread, false},
		{"an unreadable answer without it, then headers", []claudeStep{poll(weekOnly), poll(`{}`), week}, healthy, true},
		{"left out by an answer", []claudeStep{poll(weekOnly), poll(`{"seven_day":{"utilization":20}}`)}, unread, false},
		{"ruled out again", []claudeStep{poll(weekOnly), badFive, poll(weekOnly)}, healthy, true},
		{"read since", []claudeStep{poll(weekOnly), badFive, {id: "a", five: ".1", week: ".2"}}, healthy, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			serveClaude(s, "a")
			for _, step := range tc.steps {
				if step.id == "" {
					s = reloadReadings(t, s, c)
					serveClaude(s, "a")
				} else {
					step.take(s, c.t)
				}
				c.add(time.Minute)
			}
			if got := claudeVerdict(s, opus); got != tc.want {
				t.Errorf("got %s, want %s with %s", got, tc.want, limitsOf(s, "claude"))
			}
			if got := slices.Contains(s.Build().Providers["claude"].Credentials[0].Absent, "5h"); got != tc.none {
				t.Errorf("5h absent %v, want %v", got, tc.none)
			}
			if _, _, absent := s.FiveHour("a"); absent != tc.none {
				t.Errorf("FiveHour absent %v, want %v", absent, tc.none)
			}
		})
	}
}

// A state saved before words were kept loads its absences as they stand.
func TestAStateWithoutWordsKeepsItsAbsences(t *testing.T) {
	s, c := newTestState()
	claudeStep{id: "a", body: `{"five_hour":null,"seven_day":{"utilization":20}}`}.take(s, c.t)
	saved := s.Export()
	for id, a := range saved.Accounts {
		a.Words = nil
		saved.Accounts[id] = a
	}
	s = New("old-state", c.now)
	s.Import(saved)
	serveClaude(s, "a")
	if got, limits := claudeVerdict(s, opus), limitsOf(s, "claude"); got != "healthy, ready 7d" || !strings.Contains(limits, "no 5h") {
		t.Errorf("%s with %s", got, limits)
	}
}

// An answer asked for before the headers that lost a limit neither rules it out nor reads it.
func TestALateAnswerCannotSettleAClaudeLimit(t *testing.T) {
	for name, body := range map[string]string{"rules it out": `{"five_hour":null,"seven_day":{"utilization":20}}`, "reads it": claudeShared + `}`} {
		s, c := newTestState()
		serveClaude(s, "a")
		asked := c.t
		c.add(time.Second)
		claudeStep{id: "a", five: "NaN", week: ".2"}.take(s, c.t)
		s.ReadUsage("a", "claude", []byte(body), asked)
		if got := claudeVerdict(s, opus); got != "unknown, quota_unknown 5h" {
			t.Errorf("%s: %s with %s", name, got, limitsOf(s, "claude"))
		}
	}
}

// Of the sign-ins of one account, the newest word on a limit stands over an older absence.
func TestDuplicateSignInsShareTheNewestWordOnAClaudeLimit(t *testing.T) {
	const weekOnly = `{"five_hour":null,"seven_day":{"utilization":20}}`
	s, c := newTestState()
	serveClaude(s, "a", "b")
	for _, id := range []string{"a", "b"} {
		s.SetIdentity(id, "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345")
	}
	for i, step := range []struct {
		claudeStep
		want string
	}{
		{claudeStep{id: "a", body: weekOnly}, "healthy"},
		{claudeStep{id: "b", five: "NaN", week: ".2"}, "unknown"},
		{claudeStep{id: "a", body: weekOnly}, "healthy"},
		{claudeStep{id: "b", body: `{"seven_day":{"utilization":20}}`}, "unknown"},
		{claudeStep{id: "a", body: weekOnly}, "healthy"},
		{claudeStep{id: "b", body: claudeShared + `}`}, "healthy"},
		{claudeStep{id: "a", five: "NaN", week: ".2"}, "unknown"},
		{claudeStep{id: "b", body: claudeShared + `}`}, "healthy"},
	} {
		step.take(s, c.t)
		if v := s.BuildForModel("claude", opus, "").Serving; v.Accounts != 1 || v.Health != step.want {
			t.Errorf("step %d, %s: %+v, want %s", i, step.id, v, step.want)
		}
		c.add(time.Minute)
	}
}

func TestDuplicateSignInsShareAnUnreadClaudeModelWeek(t *testing.T) {
	s, c := newTestState()
	serveClaude(s, "a", "b")
	for _, id := range []string{"a", "b"} {
		s.SetIdentity(id, "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345")
	}
	for _, step := range []struct{ id, used, want string }{
		{"a", `"100"`, "unknown"}, {"b", "40", "healthy"}, {"a", `"100"`, "unknown"}, {"a", "41", "healthy"},
	} {
		s.ReadUsage(step.id, "claude", []byte(claudeFable(step.used)), c.t)
		if v := s.BuildForModel("claude", fable, "").Serving; v.Accounts != 1 || v.Health != step.want {
			t.Errorf("%s reads %s: %+v, want %s", step.id, step.used, v, step.want)
		}
		c.add(time.Minute)
	}
}

// An answer that comes late says nothing of a slot told of since it was asked for.
func TestALateAnswerCannotSettleASharedCodexLimit(t *testing.T) {
	for name, tc := range map[string]struct{ header, late, want string }{
		"read before it was lost": {"NaN", "10/18000", "unknown, 2 quota unknown"},
		"lost before it was read": {"10", `"10"/18000`, "healthy, 1 weekly quota resets soonest"},
	} {
		s, c := newTestState()
		asked := c.t
		c.add(time.Second)
		h := http.Header{}
		h.Set("X-Codex-Primary-Used-Percent", tc.header)
		h.Set("X-Codex-Primary-Window-Minutes", "300")
		s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: c.t, ResponseHeader: h})
		s.ReadUsage("a", "codex", []byte("{"+codexSlots(tc.late, "20/604800")+"}"), asked)
		if got := codexVerdict(s); got != tc.want {
			t.Errorf("%s: %s", name, got)
		}
	}
}

// Sign-ins of one account share its limits: the latest word on a slot, from any of them, counts.
func TestDuplicateSignInsShareAnUnreadCodexLimit(t *testing.T) {
	const model, week, bad = "gpt-6-sol", "20/604800", `"100"/18000`
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}, {ID: "b", Provider: "codex"}})
	s.UpdateRegistry([]Registered{{ID: "a", Provider: "codex", Models: []string{model}}, {ID: "b", Provider: "codex", Models: []string{model}}})
	s.SetIdentity("a", "codex:one")
	s.SetIdentity("b", "codex:one")
	for _, step := range []struct{ id, primary, want string }{
		{"a", "10/18000", "healthy"},
		{"b", bad, "unknown"},
		{"a", "10/18000", "healthy"},
		{"a", bad, "unknown"},
		{"b", "null", "healthy"},
	} {
		s.ReadUsage(step.id, "codex", []byte("{"+codexSlots(step.primary, week)+"}"), c.t)
		v := s.BuildForModel("codex", model, "").Serving
		if v.Accounts != 1 || v.Health != step.want {
			t.Errorf("%s reads %s: %+v, want %s", step.id, step.primary, v, step.want)
		}
		c.add(time.Minute)
	}
}

// A bad slot cannot hand its figure's place to the other one, which can last as long.
func TestABadSlotKeepsItsOwnFigureBesideAnotherOfTheSameLength(t *testing.T) {
	for source, want := range map[string]string{"poll": "7d 20 stale, 7d#secondary 60", "header": "7d 20 stale, 7d#secondary 60"} {
		s, c := newTestState()
		s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"used_percent":20,"limit_window_seconds":604800},"secondary_window":null}}`), c.t)
		c.add(time.Minute)
		if source == "poll" {
			s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"used_percent":"21","limit_window_seconds":604800},"secondary_window":{"used_percent":60,"limit_window_seconds":604800}}}`), c.t)
		} else {
			h := http.Header{}
			h.Set("X-Codex-Primary-Window-Minutes", "10080")
			h.Set("X-Codex-Primary-Used-Percent", "NaN")
			h.Set("X-Codex-Secondary-Window-Minutes", "10080")
			h.Set("X-Codex-Secondary-Used-Percent", "60")
			s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: c.t, ResponseHeader: h})
		}
		if got := limitsOf(s, "codex"); got != want {
			t.Errorf("%s: %s", source, got)
		}
	}
}

// A usage answer asked for before a response's headers were read still tells what headers never do.
func TestALateUsageAnswerKeepsWhatNoNewerHeaderRead(t *testing.T) {
	s, c := newTestState()
	s.ReadUsage("a", "codex", []byte(codexLimits), c.t)
	s.ReadUsage("b", "claude", []byte(claudeLimits), c.t)
	c.add(time.Minute)
	asked := c.t
	c.add(time.Second)
	h := http.Header{}
	h.Set("X-Codex-Primary-Window-Minutes", "300")
	h.Set("X-Codex-Primary-Used-Percent", "15")
	h.Set("Anthropic-Ratelimit-Unified-5h-Utilization", ".15")
	s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: c.t, ResponseHeader: h})
	s.Observe(Usage{AuthID: "b", Provider: "claude", RequestedAt: c.t, ResponseHeader: h})
	c.add(time.Second)
	if !s.ReadUsage("a", "codex", []byte(`{"plan_type":"plus","credits":{"balance":"4"},"rate_limit":{"primary_window":null,"secondary_window":{"used_percent":21,"limit_window_seconds":604800}},"additional_rate_limits":[{"limit_name":"Sol","rate_limit":{"primary_window":{"used_percent":41,"limit_window_seconds":604800},"secondary_window":null}}]}`), asked) ||
		!s.ReadUsage("b", "claude", []byte(`{"five_hour":null,"seven_day":{"utilization":21},"seven_day_opus":null,"limits":[{"kind":"weekly_scoped","percent":41,"scope":{"model":{"display_name":"Fable"}}}]}`), asked) {
		t.Fatal("rejected a late answer")
	}
	if got := limitsOf(s, "codex"); got != "5h 15, 7d 21, 7d@sol 41, no 7d@astra" {
		t.Errorf("codex: %s", got)
	}
	if got := limitsOf(s, "claude"); got != "5h 15, 7d 21, 7d_fable 41, no 7d_opus" {
		t.Errorf("claude: %s", got)
	}
	if a := s.Build().Providers["codex"].Credentials[0]; *a.Credits.Balance != 4 || !a.Credits.ReadAt.Equal(asked) {
		t.Errorf("credits %+v", a.Credits)
	}
}

// A plan told by a late answer leaves current what was read after it was asked for.
func TestALatePlanChangeKeepsNewerReadings(t *testing.T) {
	s, c := newTestState()
	s.ReadUsage("a", "codex", []byte(codexLimits), c.t)
	c.add(time.Minute)
	asked := c.t
	c.add(time.Second)
	h := http.Header{}
	h.Set("X-Codex-Primary-Window-Minutes", "300")
	h.Set("X-Codex-Primary-Used-Percent", "15")
	s.Observe(Usage{AuthID: "a", Provider: "codex", RequestedAt: c.t, ResponseHeader: h})
	s.ReadUsage("a", "codex", []byte(`{"plan_type":"pro","rate_limit":{"primary_window":{"used_percent":12,"limit_window_seconds":18000},"secondary_window":{"used_percent":5,"limit_window_seconds":604800}}}`), asked)
	if got := limitsOf(s, "codex"); got != "5h 15, 7d 5, 7d@astra 30 stale, 7d@sol 40 stale" {
		t.Error(got)
	}
	if a := s.Build().Providers["codex"].Credentials[0]; a.Plan != "Pro 200" {
		t.Error(a.Plan)
	}
}

func TestCooldownAfterUndatedRefill(t *testing.T) {
	for _, kind := range []string{KindFiveHour, KindWeekly, "7d_fable"} {
		period := 7 * 24 * time.Hour
		if kind == KindFiveHour {
			period = 5 * time.Hour
		}
		for _, tc := range []struct {
			name string
			want int
		}{
			{"once", 1}, {"for hours", 1}, {"never dated", 0}, {"spent again", 0},
			{"at deadline", 0}, {"past deadline", 0}, {"old date", 0}, {"restart", 1},
			{"plan changed", 0}, {"account changed", 0}, {"invalidated", 0},
			{"other method", 0}, {"settles without confirmation", 1}, {"five points", 0},
			{"dated before settlement", 1}, {"restart before settlement", 1},
			{"spent before settlement", 0}, {"spent just after settlement", 0},
		} {
			t.Run(kind+"/"+tc.name, func(t *testing.T) {
				s, c := newTestState()
				s.SetIdentity("a", "claude:first")
				s.SetPlan("a", "claude", "Pro")
				deadline := c.t.Add(4 * time.Hour)
				poll := func(left float64, reset time.Time) {
					t.Helper()
					if !s.ReadUsage("a", "claude", claudeUsage(Window{Kind: kind, Remaining: left, ResetAt: reset}), c.t) {
						t.Fatal("poll rejected")
					}
				}
				check := func(want int) {
					t.Helper()
					if got := s.TakeCooldownClears(); len(got) != want {
						t.Fatalf("clears %v, want %d at %v", got, want, c.t)
					}
				}
				poll(0, deadline)
				c.add(10 * time.Minute)
				left := 1.0
				if tc.name == "five points" {
					left = 0.05
				}
				poll(left, time.Time{})
				switch tc.name {
				case "restart before settlement":
					s = reloadReadings(t, s, c)
				case "spent before settlement":
					c.add(30 * time.Second)
					poll(0, time.Time{})
				case "spent just after settlement":
					c.add(time.Minute)
					poll(1, time.Time{})
					c.add(time.Minute)
					poll(0, time.Time{})
				case "dated before settlement":
				default:
					c.add(6 * time.Minute)
				}
				check(0)
				switch tc.name {
				case "for hours":
					for range 12 {
						c.add(10 * time.Minute)
						poll(1, time.Time{})
						check(0)
					}
					left = 0.96
				case "never dated":
					c.t = deadline
					check(0)
					return
				case "restart":
					s = reloadReadings(t, s, c)
				case "spent again":
					poll(0, time.Time{})
				case "plan changed":
					s.SetPlan("a", "claude", "Max")
				case "account changed":
					s.SetIdentity("a", "claude:second")
				case "invalidated":
					s.ReadUsage("a", "claude", []byte("{}"), c.t)
				case "at deadline":
					c.t = deadline.Add(-time.Minute)
				case "past deadline":
					c.t = deadline
				}
				c.add(time.Minute)
				reset := c.t.Add(period)
				if tc.name == "old date" {
					reset = deadline
				}
				read := func() {
					if tc.name == "other method" {
						s.MergeWindows("a", "claude", []Window{{Kind: kind, Remaining: left, ResetAt: reset,
							Source: "header", ObservedAt: c.t}})
					} else {
						poll(left, reset)
					}
				}
				read()
				check(0)
				if tc.name == "settles without confirmation" {
					c.add(6 * time.Minute)
				} else {
					c.add(time.Minute)
					read()
				}
				check(tc.want)
				c.add(6 * time.Minute)
				check(0)
			})
		}
	}
}
