package core

import (
	"testing"
	"time"
)

// The counters a later audit judges mechanisms by: each writes an event line, and no report counts
// it (LogEntry.Counter).
func TestCountersWriteEventLines(t *testing.T) {
	one := func(t *testing.T, s *State, ev string) LogEntry {
		t.Helper()
		lines := eventLines(s, ev)
		if len(lines) != 1 {
			t.Fatalf("%s lines %+v", ev, lines)
		}
		if l := lines[0]; l.Counts() || !l.Counter() || !l.Poll {
			t.Fatalf("%s line counts, or is not a counter: %+v", ev, l)
		}
		return lines[0]
	}
	t.Run("a decline", func(t *testing.T) {
		s, c := retrySetup(t, 4_000)
		failed(s, c, "claude-a", "", 0, "EOF", time.Second, 0)
		c.add(2 * time.Second)
		pk(s, credB)
		if l := one(t, s, EventDecline); l.Session != "s1" || l.Account != "claude-a" || l.Model != opus || l.Note != FailConnection || l.F != "" || l.Since != 2_000 {
			t.Fatalf("line %+v", l)
		}
	})
	t.Run("a thread replayed after a switch", func(t *testing.T) {
		s, c := twoAccounts(t)
		served(s, c, "claude:s1", pick(s, "claude:s1", opus, both).AuthID, true)
		s.Apply(Command{CommandID: "w1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "switch", AuthID: "claude-b"})
		s.TakeLog()
		if d := s.Intercept(InterceptInput{Session: "s1", Format: "claude", Model: opus, RequestedModel: opus, Thread: "continue"}); !d.Terminate {
			t.Fatalf("decision %+v", d)
		}
		if l := one(t, s, EventReplay); l.Session != "s1" || l.Note != "account" || l.Model != opus {
			t.Fatalf("line %+v", l)
		}
	})
	t.Run("a thread replayed on a route", func(t *testing.T) {
		s, c := twoAccounts(t)
		served(s, c, "claude:s1", "claude-a", true)
		s.Apply(Command{CommandID: "r1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "route", Provider: "codex", Model: "gpt-6-sol"})
		s.TakeLog()
		s.Intercept(InterceptInput{Session: "s1", Format: "claude", Model: "gpt-6-sol", RequestedModel: opus, Thread: "continue"})
		if l := one(t, s, EventReplay); l.Note != "route" || l.Model != "gpt-6-sol" {
			t.Fatalf("line %+v", l)
		}
	})
	t.Run("an automatic route's start and end", func(t *testing.T) {
		s, c, in := fableSetup(t, Config{FallbackMap: map[string]string{"claude-fable": "claude-opus-5-5"}})
		fableLeft(s, c, "claude-a", 0)
		fableLeft(s, c, "claude-b", 0)
		s.Route(in)
		if l := one(t, s, EventRoute); l.Session != "s1" || l.Note != "auto" || l.Provider != "claude" || l.Model != "claude-opus-5-5" ||
			l.Cause == nil || l.Cause.Model != fable {
			t.Fatalf("start %+v", l)
		}
		c.add(61 * time.Minute)
		s.UpdateInventory(inventory)
		for _, id := range []string{"claude-a", "claude-b"} {
			weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
			s.MergeWindows(id, "claude", []Window{{Kind: "7d_fable", Remaining: 1, ResetAt: c.t.Add(7 * 24 * time.Hour), ObservedAt: c.t}})
		}
		s.Route(in)
		if l := one(t, s, EventRouteEnd); l.Note != "auto" || l.Model != "claude-opus-5-5" {
			t.Fatalf("end %+v", l)
		}
	})
	t.Run("the user's route and back", func(t *testing.T) {
		s, c := twoAccounts(t)
		served(s, c, "claude:s1", "claude-a", false)
		s.TakeLog()
		s.Apply(Command{CommandID: "r1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "route", Provider: "codex", Model: "gpt-6-sol"})
		if l := one(t, s, EventRoute); l.Note != "user" || l.Provider != "codex" || l.Model != "gpt-6-sol" {
			t.Fatalf("start %+v", l)
		}
		s.Apply(Command{CommandID: "u1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "unroute"})
		if l := one(t, s, EventRouteEnd); l.Note != "user" || l.Model != "gpt-6-sol" {
			t.Fatalf("end %+v", l)
		}
	})
	t.Run("a route that expired", func(t *testing.T) {
		s, c := twoAccounts(t)
		served(s, c, "claude:s1", "claude-a", false)
		s.Apply(Command{CommandID: "r1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "route", Provider: "codex", Model: "gpt-6-sol"})
		s.TakeLog()
		c.add(40 * 24 * time.Hour)
		s.Sweep()
		if l := one(t, s, EventRouteEnd); l.Note != "expired" {
			t.Fatalf("end %+v", l)
		}
	})
	t.Run("a refused command", func(t *testing.T) {
		s, c := twoAccounts(t)
		served(s, c, "claude:s1", "claude-a", false)
		s.TakeLog()
		s.Apply(Command{CommandID: "w1", Session: "s1", BootID: "another-boot", CreatedAt: c.t, Action: "switch", AuthID: "claude-b"})
		if l := one(t, s, EventRefused); l.Session != "s1" || l.Note != "switch: proxy restarted since the command was written" {
			t.Fatalf("line %+v", l)
		}
		s.Apply(Command{CommandID: "w2", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "switch", AuthID: "claude-b"})
		if lines := eventLines(s, EventRefused); len(lines) != 0 {
			t.Fatalf("an applied command wrote %+v", lines)
		}
	})
	t.Run("a note of the plugin's own", func(t *testing.T) {
		s, c := twoAccounts(t)
		s.Note(LogEntry{Ev: EventPickRead, Provider: "claude", Model: opus, OK: true})
		if l := one(t, s, EventPickRead); l.T != c.t.UnixMilli() || !l.OK {
			t.Fatalf("line %+v", l)
		}
	})
}
