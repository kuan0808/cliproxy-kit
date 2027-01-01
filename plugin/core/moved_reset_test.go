package core

import (
	"testing"
	"time"
)

func TestCooldownWhenTheResetMoves(t *testing.T) {
	const week = 7 * 24 * time.Hour
	for _, tc := range []struct {
		name string
		want int
	}{
		{"unused week", 1}, {"fixed new date", 1}, {"headers", 1}, {"implicit week", 1},
		{"restart after high", 1}, {"restart after fall", 1}, {"late older reply", 1},
		{"settled before advancing poll", 1}, {"excess drift after settlement", 0},
		{"at old deadline", 0}, {"after old deadline", 0}, {"deadline before dispatch", 0},
		{"no fall", 0}, {"too soon", 0}, {"stale fall", 0}, {"stale high", 0},
		{"invalidated", 0}, {"contradiction", 0}, {"old date returns", 1}, {"wrong new date", 0},
		{"old date before dispatch", 1},
		{"older fall", 0}, {"older confirmation", 0}, {"older window", 0},
		{"spent", 0}, {"other limit spent", 1}, {"contradiction before dispatch", 0},
		{"no high reset", 0}, {"no confirmation reset", 0}, {"small drop", 0},
		{"another account", 0}, {"different family", 0}, {"different duration", 0},
		{"different slot", 0}, {"plan change", 0}, {"other method", 0}, {"mixed confirmation", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			s.SetIdentity("a", "codex:seat")
			s.SetPlan("a", "codex", "Plus")
			deadline := c.t.Add(5 * 24 * time.Hour)
			if tc.name == "deadline before dispatch" {
				deadline = c.t.Add(12 * time.Minute)
			}
			w := Window{Kind: KindWeekly, DurationSeconds: 604800, Slot: "primary", Source: "poll",
				ObservedAt: c.t, ResetAt: deadline}
			provider := "codex"
			switch tc.name {
			case "headers":
				w.Source = "header"
			case "implicit week":
				provider, w.Slot, w.DurationSeconds = "claude", "", 0
			case "no high reset":
				w.ResetAt = time.Time{}
			case "stale high":
				w.Stale = true
			}
			read := func(w Window) { s.MergeWindows("a", provider, []Window{w}) }
			read(w)
			if tc.name == "restart after high" {
				s = reloadReadings(t, s, c)
			}
			c.add(10 * time.Minute)
			switch tc.name {
			case "at old deadline":
				c.t = deadline
			case "after old deadline":
				c.t = deadline.Add(time.Second)
			case "another account":
				s.SetIdentity("a", "codex:other")
			case "different family":
				w.Family = "other"
			case "different duration":
				w.DurationSeconds = 18000
			case "different slot":
				w.Slot = "secondary"
			case "other method":
				w.Source = "header"
			}
			w.ObservedAt, w.ResetAt, w.Remaining = c.t, c.t.Add(week), 1
			switch tc.name {
			case "older fall":
				w.ObservedAt = c.t.Add(-11 * time.Minute)
			case "older window":
				w.ResetAt = deadline.Add(-time.Hour)
			case "no fall":
				w.Remaining = 0
			case "small drop":
				w.Remaining = 0.04
			}
			read(w)
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatalf("premature clear: %v", got)
			}
			c.add(30 * time.Second)
			switch tc.name {
			case "restart after fall":
				s = reloadReadings(t, s, c)
			case "invalidated":
				s.ReadUsage("a", provider, []byte("{}"), c.t)
			case "plan change":
				s.SetPlan("a", provider, "Pro")
			case "late older reply", "contradiction", "old date returns":
				other := w
				other.ObservedAt, other.Remaining = c.t, 0
				if tc.name == "late older reply" {
					other.ObservedAt = w.ObservedAt.Add(-time.Second)
				}
				if tc.name == "old date returns" {
					other.Source, other.ResetAt = "header", deadline
				}
				read(other)
				if got := s.TakeCooldownClears(); len(got) != 0 {
					t.Fatalf("trailing reading cleared cooldown: %v", got)
				}
			}
			c.add(30 * time.Second)
			switch tc.name {
			case "stale fall":
				c.add(26 * time.Minute)
			case "too soon":
				c.add(-time.Second)
			case "mixed confirmation":
				w.Source = "header"
			case "settled before advancing poll", "excess drift after settlement":
				c.add(5 * time.Minute)
				if got := s.StartedOver("a"); !got.Equal(w.ObservedAt) {
					t.Fatalf("settled at %v, want refill at %v", got, w.ObservedAt)
				}
			}
			w.ObservedAt = c.t
			switch tc.name {
			case "older confirmation":
				w.ObservedAt = c.t.Add(-2 * time.Minute)
			case "wrong new date", "excess drift after settlement":
				w.ResetAt = c.t.Add(week + time.Hour)
			case "no confirmation reset":
				w.ResetAt = time.Time{}
			case "fixed new date":
				w.Remaining = 0.9
			case "older window":
			default:
				w.ResetAt = c.t.Add(week)
			}
			if tc.name != "older fall" {
				read(w)
			}
			switch tc.name {
			case "deadline before dispatch":
				c.t = deadline
			case "spent", "contradiction before dispatch", "old date before dispatch":
				c.add(time.Second)
				w.ObservedAt, w.Remaining = c.t, 0
				if tc.name == "contradiction before dispatch" {
					w.Remaining = 0.1
				}
				if tc.name == "old date before dispatch" {
					w.Source, w.ResetAt = "header", deadline
				}
				read(w)
			case "other limit spent":
				read(Window{Kind: KindFiveHour, Slot: "secondary", DurationSeconds: 18000,
					Source: "poll", ObservedAt: c.t, ResetAt: c.t.Add(time.Hour)})
			}
			if got := s.TakeCooldownClears(); len(got) != tc.want {
				t.Fatalf("clears %v, want %d", got, tc.want)
			}
			c.add(6 * time.Minute)
			later := 0
			switch tc.name {
			case "too soon", "mixed confirmation", "no confirmation reset", "older confirmation", "contradiction":
				later = 1
			}
			if got := s.TakeCooldownClears(); len(got) != later {
				t.Fatalf("later clears %v, want %d", got, later)
			}
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatalf("duplicate clear: %v", got)
			}
		})
	}
}

func TestCooldownMovedWeekSettlement(t *testing.T) {
	for _, tc := range []struct {
		name string
		want int
	}{
		{"late high", 1}, {"late high after restart", 1}, {"late high with moving date", 1}, {"agreeing header", 1}, {"idle after refill", 1},
		{"other sign-in spent", 1}, {"exactly five points", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			serveClaude(s, "a", "b")
			for _, id := range []string{"a", "b"} {
				s.SetIdentity(id, "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345")
			}
			reset := c.t.Add(5 * 24 * time.Hour)
			poll := func(left float64) {
				if tc.name == "other sign-in spent" {
					s.MergeWindows("a", "claude", []Window{{Kind: KindWeekly, Source: "header", ObservedAt: c.t, ResetAt: reset, Remaining: left}})
					return
				}
				s.ReadUsage("a", "claude", claudeUsage(Window{Kind: KindWeekly, ResetAt: reset, Remaining: left}), c.t)
			}
			poll(0)
			c.add(10 * time.Minute)
			reset = c.t.Add(7 * 24 * time.Hour)
			left := 1.0
			if tc.name == "exactly five points" {
				left = 0.05
			}
			poll(left)
			c.add(30 * time.Second)
			switch tc.name {
			case "agreeing header":
				s.MergeWindows("a", "claude", []Window{{Kind: KindWeekly, Source: "header", ObservedAt: c.t, ResetAt: reset, Remaining: .9}})
			case "other sign-in spent":
				claudeStep{id: "b", five: "1"}.take(s, c.t)
			}
			c.add(30 * time.Second)
			if tc.name == "idle after refill" {
				c.add(5 * time.Minute)
			} else {
				poll(left)
			}
			clears := s.TakeCooldownClears()
			if len(clears) == 1 && clears[0].ID != "a" {
				t.Fatalf("cleared the wrong sign-in: %v", clears)
			}
			n := len(clears)
			switch tc.name {
			case "late high", "late high after restart", "late high with moving date":
				if tc.name == "late high after restart" {
					s = reloadReadings(t, s, c)
				}
				for _, left := range []float64{1, 0, 1, 1} {
					c.add(time.Minute)
					if tc.name == "late high with moving date" {
						reset = c.t.Add(7 * 24 * time.Hour)
					}
					poll(left)
					n += len(s.TakeCooldownClears())
				}
			}
			if n != tc.want {
				t.Fatalf("got %d clears, want %d", n, tc.want)
			}
		})
	}
}

// The provider may report the use and the date of an early reset in two steps.
func TestCooldownWhenTheDateFollowsTheUse(t *testing.T) {
	const tick, minute = 30 * time.Second, time.Minute
	type step struct {
		after time.Duration
		left  float64
		moved bool
	}
	for _, tc := range []struct {
		name  string
		steps []step
		want  int
	}{
		{"both at once", []step{{10 * minute, 1, true}, {minute, 1, true}}, 1},
		{"date 30 seconds later", []step{{10 * minute, 1, false}, {tick, 1, true}, {minute, 1, true}}, 1},
		{"date a minute later", []step{{10 * minute, 1, false}, {minute, 1, true}, {minute, 1, true}}, 1},
		{"date 4 minutes later", []step{{10 * minute, 1, false}, {4 * minute, 1, true}, {minute, 1, true}}, 1},
		{"date after the fall was confirmed", []step{{10 * minute, 1, false}, {minute, 1, false}, {minute, 1, true}}, 1},
		{"date 10 minutes later", []step{{10 * minute, 1, false}, {10 * minute, 1, true}, {minute, 1, true}}, 1},
		{"old date returns", []step{{10 * minute, 1, false}, {tick, 1, true}, {minute, 1, false}}, 1},
		{"spent again at the new date", []step{{10 * minute, 1, false}, {tick, 1, true}, {minute, 0, true}}, 0},
		{"only the date moves", []step{{10 * minute, 0, true}, {minute, 0, true}}, 0},
		{"the date moves and the fall was wrong", []step{{10 * minute, 1, false}, {tick, 0, true}, {minute, 0, true}}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			s.SetIdentity("a", "codex:seat")
			s.SetPlan("a", "codex", "Plus")
			announced := c.t.Add(5 * 24 * time.Hour)
			clears := 0
			read := func(st step) {
				for end := c.t.Add(st.after); c.t.Before(end); {
					c.add(tick)
					clears += len(s.TakeCooldownClears())
				}
				reset := announced
				if st.moved {
					reset = c.t.Add(7 * 24 * time.Hour)
				}
				s.MergeWindows("a", "codex", []Window{{Kind: KindWeekly, DurationSeconds: 604800, Slot: "primary",
					Source: "poll", ObservedAt: c.t, ResetAt: reset, Remaining: st.left}})
				clears += len(s.TakeCooldownClears())
			}
			read(step{})
			for _, st := range tc.steps {
				read(st)
			}
			// The polls of the next hour agree with the last one.
			last := tc.steps[len(tc.steps)-1]
			last.after = 10 * minute
			for range 6 {
				read(last)
			}
			if clears != tc.want {
				t.Fatalf("%d clears, want %d", clears, tc.want)
			}
		})
	}
}

func TestCooldownWithRoundedReset(t *testing.T) {
	const minute = time.Minute
	for _, tc := range []struct {
		name                 string
		high, reset, confirm time.Duration
		remaining            float64
		want                 int
	}{
		{"rounded down", 10 * minute, 0, 0, 1, 1},
		{"within two seconds", 10 * minute, 2 * time.Second, 2 * time.Second, 1, 1},
		{"outside two seconds", 10 * minute, 3 * time.Second, 3 * time.Second, 1, 0},
		{"step at confirmation", 8 * minute, 0, 10 * minute, 1, 1},
		{"step before dispatch", 7 * minute, 0, 0, 1, 1},
		{"unrounded", 11 * minute, 3 * minute, 3 * minute, 1, 0},
		{"too early", 12*minute + time.Second, 0, 0, 1, 0},
		{"too late", minute, 10 * minute, 10 * minute, 1, 0},
		{"date alone", 10 * minute, 0, 0, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			base := c.t
			read := func(left float64, reset time.Time) {
				s.MergeWindows("a", "claude", []Window{{Kind: KindFiveHour, Source: "poll",
					ObservedAt: c.t, ResetAt: reset, Remaining: left}})
			}
			c.add(tc.high)
			read(0, c.t.Add(time.Hour))
			c.add(time.Minute)
			read(tc.remaining, base.Add(5*time.Hour+tc.reset))
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatal("premature clear", got)
			}
			c.add(time.Minute)
			read(tc.remaining, base.Add(5*time.Hour+tc.confirm))
			if tc.name == "step before dispatch" {
				c.add(time.Minute)
				read(tc.remaining, c.t.Add(5*time.Hour))
			}
			if got := s.TakeCooldownClears(); len(got) != tc.want {
				t.Fatalf("clears %v, want %d", got, tc.want)
			}
			c.add(6 * time.Minute)
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatal("unexpected later clear", got)
			}
		})
	}
}

func TestCooldownWhenConfirmedResetMovesBeforeDispatch(t *testing.T) {
	for _, tc := range []struct {
		name string
		left float64
		want int
	}{
		{"refilled", 1, 1}, {"light use", 0.95, 1}, {"spent", 0, 0},
		{"contradicted", 0.1, 0}, {"at deadline", 1, 0}, {"settles on arrival", 1, 1},
		{"further refill", 1, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			deadline := c.t.Add(15 * time.Minute)
			read := func(left float64, reset time.Time) {
				s.MergeWindows("a", "codex", []Window{{Kind: KindWeekly, Slot: "primary",
					DurationSeconds: 604800, Source: "poll", ObservedAt: c.t, ResetAt: reset, Remaining: left}})
			}
			read(0, deadline)
			c.add(time.Minute)
			refill := 1.0
			if tc.name == "further refill" {
				refill = 0.8
			}
			read(refill, deadline)
			if tc.name == "settles on arrival" {
				c.add(5 * time.Minute)
			} else {
				c.add(time.Minute)
				read(refill, deadline)
			}
			if got := s.TakeCooldownClearsExcept(map[string]bool{"a": true}); len(got) != 0 {
				t.Fatal("cleared during plan check", got)
			}
			c.add(time.Minute)
			read(tc.left, c.t.Add(7*24*time.Hour))
			if tc.name == "at deadline" {
				c.t = deadline
			}
			if got := s.TakeCooldownClears(); len(got) != tc.want {
				t.Fatalf("clears %v, want %d", got, tc.want)
			}
			c.add(6 * time.Minute)
			if got := s.TakeCooldownClears(); len(got) != 0 {
				t.Fatal("unexpected later clear", got)
			}
		})
	}
}
