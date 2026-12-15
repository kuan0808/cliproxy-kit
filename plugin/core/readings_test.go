package core

import (
	"encoding/json"
	"fmt"
	"net/http"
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
		"scheduled during confirmation", "too soon",
	} {
		t.Run(change, func(t *testing.T) {
			s, c := newTestState()
			s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex", Index: "1"}})
			s.SetIdentity("a", "codex:seat")
			reset := c.t.Add(48 * time.Hour)
			if change == "scheduled during confirmation" {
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
			read(100)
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
				plan = "pro"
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
			case "bad poll":
				s.ReadUsage("a", "codex", []byte("{}"), c.t)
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
			case "too soon":
				c.add(-time.Second)
			}
			read(0)
			want := 0
			switch change {
			case "none", "earlier", "later", "relative", "headers":
				want = 1
			}
			if got := s.TakeCooldownClears(); len(got) != want {
				t.Fatalf("clears %v, want %d", got, want)
			}
			c.add(6 * time.Minute)
			if got := s.TakeCooldownClears(); len(got) > 0 {
				t.Fatal("late clear", got)
			}
		})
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
	if p.SchemaVersion != 1 || len(p.Accounts["a"].Windows) != 0 {
		t.Fatalf("legacy state %+v", p.Accounts)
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
	if len(a.Windows) != 3 || a.Windows[1].Family != "astra" || a.Windows[2].Family != "sol" || a.Credits.State != "none" || a.Plan != "Plus" || len(a.Absent) > 0 {
		t.Fatalf("forwarded fields %+v", a)
	}
	c.add(time.Minute)
	h.Set("X-Codex-Primary-Used-Percent", "NaN")
	h.Set("X-Codex-Sol-Primary-Used-Percent", "99")
	s.Observe(Usage{AuthID: "a", Provider: "codex", ResponseHeader: h})
	a = s.Build().Providers["codex"].Credentials[0]
	if !a.Windows[0].Stale || a.Windows[0].Remaining != .69 || !a.Windows[2].Stale || a.Windows[2].Remaining != .69 {
		t.Fatalf("bad header destroyed shared week %+v", a.Windows)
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

func TestAPartialFamilyCannotDropAnExistingSlot(t *testing.T) {
	s, c := newTestState()
	first := `{"rate_limit":{"primary_window":{"used_percent":25,"limit_window_seconds":604800}},"additional_rate_limits":[{"limit_name":"Astra","rate_limit":{"primary_window":{"used_percent":20,"limit_window_seconds":18000},"secondary_window":{"used_percent":80,"limit_window_seconds":604800}}}]}`
	s.ReadUsage("a", "codex", []byte(first), c.t)
	c.add(time.Minute)
	partial := strings.Replace(first, `,"secondary_window":{"used_percent":80,"limit_window_seconds":604800}`, "", 1)
	if s.ReadUsage("a", "codex", []byte(partial), c.t) {
		t.Error("incomplete family counted as a full poll")
	}
	a := s.Build().Providers["codex"].Credentials[0]
	if len(a.Windows) != 3 || !a.Windows[2].Stale {
		t.Fatalf("lost last figure %+v", a.Windows)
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
	s.ReadUsage("a", "codex", body("pro", 24, 20), c.t)
	s.ReadUsage("a", "codex", body("plus", 120, 100), first)
	a := s.Build().Providers["codex"].Credentials[0]
	if a.Plan != "Pro 200" || len(a.Windows) != 1 || !a.Windows[0].ResetAt.Equal(c.t.Add(24*time.Hour)) || a.Windows[0].Remaining != .8 {
		t.Fatalf("shorter reset lost %+v", a)
	}
	c.add(10 * time.Minute)
	if len(s.TakeCooldownClears()) != 0 {
		t.Fatal("plan change cleared cooldown")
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
			if got := s.Pick(in); got.AuthID != "a" {
				t.Fatalf("binding moved %+v", got)
			}
			in.Canonical = "codex:new"
			if got := s.Pick(in); got.AuthID != tc.want {
				t.Fatalf("new pick %+v, want %s", got, tc.want)
			}
			c.add(26 * time.Minute)
			in.Canonical = "codex:later"
			if got := s.Pick(in); got.AuthID != "a" {
				t.Fatalf("stale extra limit blocked a pick %+v", got)
			}
		})
	}
}
