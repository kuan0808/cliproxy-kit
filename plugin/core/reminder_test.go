package core

import (
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

func reminderConfig(n int) Config {
	e := policy.Defaults().Effective
	e.Transfer.RemindBelowPercent = n
	return Config{Effective: &e}
}

func TestReminderEpisode(t *testing.T) {
	s, c, in := fableSetup(t, reminderConfig(50))
	s.Route(in)
	completeRoute(s, in, fable)
	reset := c.t.Add(4 * 24 * time.Hour)
	read := func(left float64) {
		c.add(time.Minute)
		for _, id := range []string{credA.ID, credB.ID} {
			s.ReadUsage(id, "claude", claudeUsage(Window{Kind: KindWeekly, Remaining: .8, ResetAt: reset}, Window{Kind: "7d_fable", Remaining: left, ResetAt: reset}), c.t)
		}
	}
	episode := func() string {
		t.Helper()
		doc := s.Owned("claude:s1", clientID("sk-a"), "scope-a", nil)
		if doc.Session == nil {
			t.Fatalf("no owned session: %s", doc.Reason)
		}
		if r := doc.Session.Reminder; r != nil {
			if r.Window != "7d@fable" || r.Model != fable {
				t.Fatalf("wrong source %+v", r)
			}
			return r.Episode
		}
		return ""
	}
	read(.5)
	if episode() != "" {
		t.Fatal("equality")
	}
	read(.49)
	first := episode()
	if first == "" {
		t.Fatal("first low reading at the maximum threshold")
	}
	if s.Build().Sessions["s1"].Reminder != nil || s.Band("s1", fable, clientID("sk-a"), "other", nil).Sessions["s1"].Reminder != nil {
		t.Fatal("unverified disclosure")
	}
	cfg := reminderConfig(50)
	cfg.IdlePollMinutes = 11
	s.SetConfig(cfg)
	read(.4)
	if episode() != first {
		t.Fatal("poll or unrelated reload repeated the reminder")
	}
	c.add(28 * time.Minute)
	if episode() != "" {
		t.Fatal("stale")
	}
	read(.39)
	if episode() != first {
		t.Fatal("staleness rearmed the reminder")
	}
	s.SetConfig(reminderConfig(45))
	changed := episode()
	if changed == "" || changed == first {
		t.Fatal("new rule did not replace the notice")
	}
	s.SetConfig(reminderConfig(0))
	if episode() != "" {
		t.Fatal("disabled")
	}
	s.SetConfig(reminderConfig(45))
	enabled := episode()
	if enabled == "" || enabled == changed {
		t.Fatal("re-enabled rule")
	}
	read(.45)
	read(.45)
	if episode() != "" {
		t.Fatal("recovery to threshold")
	}
	read(.43)
	recovered := episode()
	if recovered == "" || recovered == enabled {
		t.Fatal("recovery failed to rearm")
	}
	reset = reset.Add(7 * 24 * time.Hour)
	read(.42)
	cycle := episode()
	if cycle == "" || cycle == recovered {
		t.Fatal("new cycle did not rearm")
	}
	// A small correction is held at the previous reading by the shared tracker.
	read(.45)
	if episode() != cycle {
		t.Fatal("an unconfirmed correction rearmed the notice")
	}
	// Two readings a minute apart confirm recovery. Allow late readings
	// from the old window to clear before the next genuine drop.
	read(.55)
	read(.55)
	c.add(6 * time.Minute)
	read(.42)
	if id := episode(); id == "" || id == cycle {
		t.Fatal("confirmed recovery between client reads did not rearm")
	}
	read(0)
	if episode() != "" {
		t.Fatal("used up")
	}
}

func TestReminderEvidence(t *testing.T) {
	for _, tc := range []struct{ name, window string }{
		{"healthy peer", ""}, {"resting healthy peer", ""}, {"cooling healthy peer", ""},
		{"unknown membership", ""}, {"missing model limit", ""}, {"stale peer", ""}, {"different limits", ""},
		{"disabled", ""}, {"all resting", ""}, {"cooldown", ""}, {"zero and low", "5h"}, {"duplicate", "5h"}, {"near refill", "5h"}, {"below start floor", "5h"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			s.UpdateInventory(inventory)
			s.UpdateRegistry(registered(fable))
			cfg := reminderConfig(20)
			s.SetConfig(cfg)
			reset := c.t.Add(3 * time.Hour)
			if tc.name == "near refill" {
				reset = c.t.Add(10 * time.Minute)
			}
			put := func(id string, left float64) {
				if !s.ReadUsage(id, "claude", claudeUsage(Window{Kind: KindFiveHour, Remaining: left, ResetAt: reset}, Window{Kind: KindWeekly, Remaining: .85, ResetAt: c.t.Add(48 * time.Hour)}), c.t) {
					t.Fatal("usage")
				}
			}
			switch tc.name {
			case "healthy peer":
				put(credB.ID, .8)
			case "resting healthy peer":
				put(credB.ID, .8)
				restOn(s, c, credB.ID)
			case "cooling healthy peer":
				put(credB.ID, .8)
				coolDown(s, c, time.Hour, credB.ID)
			case "unknown membership":
				put(credB.ID, .1)
				s.UpdateRegistry(registered(fable)[:1])
			case "missing model limit":
				setQuota(s, c, credB.ID, .1, .9, time.Hour)
			case "stale peer":
				put(credB.ID, .1)
				c.add(26 * time.Minute)
			case "different limits":
				weeklyOnly(s, c, credB.ID, .1, 24*time.Hour)
			case "disabled":
				s.UpdateInventory([]CredInfo{{ID: credA.ID, Provider: "claude", Disabled: true}, {ID: credB.ID, Provider: "claude", Disabled: true}})
			case "all resting":
				put(credB.ID, .1)
				restOn(s, c, credA.ID)
				restOn(s, c, credB.ID)
			case "cooldown":
				put(credB.ID, .1)
				coolDown(s, c, time.Hour, credA.ID, credB.ID)
			case "zero and low":
				put(credB.ID, 0)
			case "duplicate":
				for _, id := range claudes[:2] {
					s.SetIdentity(id, "claude:12345678-1234-4123-8123-abcdef012346/12345678-1234-4123-8123-abcdef012345")
				}
				put(credB.ID, .85)
				c.add(time.Minute)
			default:
				put(credB.ID, .1)
			}
			put(credA.ID, .19)
			sim, _, _ := s.CompareDraft(cfg, DraftRequest{Provider: "claude", Model: fable + "[1m]", Main: true})
			if tc.window == "" && sim.Reminder != nil || tc.window != "" && (sim.Reminder == nil || sim.Reminder.Window != tc.window || sim.Reminder.Remaining < .1899) {
				t.Fatalf("reminder %+v, want %q", sim.Reminder, tc.window)
			}
		})
	}
}

func TestReminderMeasuredLimits(t *testing.T) {
	for _, tc := range []struct{ name, body, want string }{
		{"one measured month", `{"rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":88,"reset_after_seconds":3600},"secondary_window":null}}`, "30d"},
		{"missing slot", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":88,"reset_after_seconds":3600}}}`, ""},
		{"unknown reset", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":88},"secondary_window":null}}`, ""},
		{"equal after conversion", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":80,"reset_after_seconds":3600},"secondary_window":null}}`, ""},
		{"week and month", `{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":30,"reset_after_seconds":3600},"secondary_window":{"limit_window_seconds":2592000,"used_percent":82,"reset_after_seconds":7200}}}`, "30d"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}})
			s.UpdateRegistry([]Registered{{ID: "a", Provider: "codex", Models: []string{astra}}})
			if !s.ReadUsage("a", "codex", []byte(tc.body), c.t) {
				t.Fatal("fixture")
			}
			draft, _, _ := s.CompareDraft(reminderConfig(20), DraftRequest{Provider: "codex", Model: astra, Main: true})
			if r := draft.Reminder; (r == nil) != (tc.want == "") || r != nil && r.Window != tc.want {
				t.Fatalf("got %+v want %q", r, tc.want)
			}
		})
	}
}
