package core

import (
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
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
	// A route's end and start, in the order written.
	routeLines := func(s *State) []LogEntry {
		var out []LogEntry
		for _, e := range s.TakeLog() {
			if e.Ev == EventRoute || e.Ev == EventRouteEnd {
				out = append(out, e)
			}
		}
		return out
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
		s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-opus-5-5")}}})
		fableLeft(s, c, "claude-a", 0)
		fableLeft(s, c, "claude-b", 0)
		s.Route(in)
		completeRoute(s, in, opus)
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
	t.Run("an automatic route the user's press replaces", func(t *testing.T) {
		s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-opus-5-5")}}})
		s.Observe(Usage{Provider: "claude", Model: fable, SessionID: "claude:s1", AuthID: "claude-a", ClientKey: "sk-a", RequestedAt: c.t})
		fableLeft(s, c, "claude-a", 0)
		fableLeft(s, c, "claude-b", 0)
		s.Route(in)
		completeRoute(s, in, opus)
		s.TakeLog()
		s.Apply(Command{Client: clientID("sk-a"), CommandID: "r1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "route", Provider: "codex", Model: "gpt-6-sol"})
		if l := routeLines(s); len(l) != 2 || l[0].Ev != EventRouteEnd || l[0].Note != "replaced" || l[0].Provider != "claude" || l[0].Model != "claude-opus-5-5" ||
			l[1].Ev != EventRoute || l[1].Note != "user" || l[1].Model != "gpt-6-sol" {
			t.Fatalf("lines %+v", l)
		}
	})
	t.Run("a route kept for another model that an automatic one replaces", func(t *testing.T) {
		s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-opus-5-5")}, "claude:claude-opus*": {auto("claude-sonnet-5-5")}}})
		fableLeft(s, c, "claude-a", 0)
		fableLeft(s, c, "claude-b", 0)
		s.Route(in)
		completeRoute(s, in, opus)
		s.TakeLog()
		for _, id := range []string{"claude-a", "claude-b"} {
			s.MergeWindows(id, "claude", []Window{{Kind: "7d_opus", Remaining: 0, ResetAt: c.t.Add(3 * 24 * time.Hour), ObservedAt: c.t}})
		}
		in.RequestedModel = opus
		if d := s.Route(in); !d.Handled || d.Model != "claude-sonnet-5-5" {
			t.Fatalf("decision %+v", d)
		}
		completeRoute(s, in, sonnet)
		if l := routeLines(s); len(l) != 2 || l[0].Ev != EventRouteEnd || l[0].Note != "replaced" || l[0].Model != "claude-opus-5-5" ||
			l[1].Ev != EventRoute || l[1].Note != "auto" || l[1].Model != "claude-sonnet-5-5" || l[1].Cause == nil || l[1].Cause.Model != opus {
			t.Fatalf("lines %+v", l)
		}
	})
	t.Run("a route that expired while the plugin was down", func(t *testing.T) {
		s, c := twoAccounts(t)
		served(s, c, "claude:s1", "claude-a", false)
		s.Apply(Command{CommandID: "r1", Session: "s1", BootID: "boot-1", CreatedAt: c.t, Action: "route", Provider: "codex", Model: "gpt-6-sol"})
		saved := s.Export()
		c.add(40 * 24 * time.Hour)
		restarted := New("boot-2", c.now)
		restarted.Import(saved)
		if l := one(t, restarted, EventRouteEnd); l.Note != "expired" || l.Session != "s1" || l.Model != "gpt-6-sol" {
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
