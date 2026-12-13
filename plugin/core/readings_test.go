package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestCooldownRequiresComparableEvidence(t *testing.T) {
	for _, change := range []string{"none", "duration", "plan", "source", "scope", "missing reset", "natural", "slot", "bad poll", "changed while confirming"} {
		t.Run(change, func(t *testing.T) {
			s, c := newTestState()
			s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex", Index: "1"}})
			s.SetIdentity("a", "codex:seat")
			s.SetPlan("a", "codex", "Plus")
			w := Window{Kind: "7d", DurationSeconds: 604800, Slot: "primary", ObservedAt: c.t, Source: "poll", ResetAt: c.t.Add(48 * time.Hour)}
			s.MergePoll("a", "codex", []Window{w}, false)
			c.add(time.Minute)
			switch change {
			case "duration":
				w.Kind = "30d"
				w.DurationSeconds = 2592000
			case "plan":
				s.SetPlan("a", "codex", "Pro")
			case "source":
				w.Source = "header"
			case "scope":
				s.SetIdentity("a", "codex:new-seat")
			case "missing reset":
				w.ResetAt = time.Time{}
			case "natural":
				c.add(48 * time.Hour)
				w.ResetAt = c.t.Add(7 * 24 * time.Hour)
			case "slot":
				w.Slot = "secondary"
			case "bad poll":
				s.NoteRead("a", "unreadable", 0)
			}
			w.ObservedAt = c.t
			w.Remaining = 1
			s.MergePoll("a", "codex", []Window{w}, false)
			if change == "changed while confirming" {
				s.SetPlan("a", "codex", "Pro")
			}
			if got := s.TakeCooldownClears(); len(got) > 0 {
				t.Fatal("premature clear", got)
			}
			c.add(time.Minute)
			w.ObservedAt = c.t
			s.MergePoll("a", "codex", []Window{w}, false)
			want := 0
			if change == "none" {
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
