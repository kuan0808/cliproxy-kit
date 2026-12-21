package core

import (
	"encoding/json"
	"testing"
	"time"
)

// stopOf is the stop reason the model snapshot's preview and a band's snapshot give a new session
// for opus; the two must agree.
func stopOf(t *testing.T, s *State) *StopReason {
	t.Helper()
	page := s.BuildForModel("claude", opus, "").Preview.Stop
	band := s.BuildForBand("", opus, "").Stop
	if (page == nil) != (band == nil) || page != nil && *page != *band {
		t.Fatalf("the page says %+v, the band %+v", page, band)
	}
	return page
}

// coolDown puts the proxy's own cooldown on the Claude accounts ids until `until` from now, as its
// account list says it.
func coolDown(s *State, c *clock, until time.Duration, ids ...string) {
	infos := []CredInfo{{ID: "codex-a", Provider: "codex"}}
	for _, info := range inventory[:2] {
		for _, id := range ids {
			if id == info.ID {
				info.Unavailable, info.NextRetryAfter = true, c.t.Add(until)
			}
		}
		infos = append(infos, info)
	}
	s.UpdateInventory(infos)
}

func TestStopReasons(t *testing.T) {
	ready := func(t *testing.T) (*State, *clock) {
		s, c := newTestState()
		s.UpdateInventory(inventory)
		s.UpdateRegistry(registered(opus))
		setQuota(s, c, claudes[0], 0.9, 0.5, 24*time.Hour)
		setQuota(s, c, claudes[1], 0.9, 0.5, 4*24*time.Hour)
		return s, c
	}
	want := func(t *testing.T, got *StopReason, code string, at time.Time) {
		t.Helper()
		if got == nil || got.Code != code || !got.RetryAt.Equal(at) || got.Reason == "" || got.Model != opus ||
			got.Provider != "claude" || got.Qualified {
			t.Fatalf("stop %+v, want %s at %v, never qualified", got, code, at)
		}
	}
	t.Run("an account that can serve gives none", func(t *testing.T) {
		s, _ := ready(t)
		if got := stopOf(t, s); got != nil {
			t.Fatalf("stop %+v", got)
		}
	})
	t.Run("every account resting gives the earliest rest's end", func(t *testing.T) {
		s, c := ready(t)
		restOn(s, c, claudes[0])
		restOn(s, c, claudes[1])
		until := s.creds[claudes[0]].health.until
		got := stopOf(t, s)
		want(t, got, StopAllResting, until)
		said := "All accounts resting. Earliest retry " + until.UTC().Format("Jan 2, 15:04") + " UTC. Starting now may still use a resting account."
		if got.Reason != said {
			t.Fatalf("reason %q, want %q", got.Reason, said)
		}
	})
	t.Run("one account resting gives none", func(t *testing.T) {
		s, c := ready(t)
		restOn(s, c, claudes[0])
		if got := stopOf(t, s); got != nil {
			t.Fatalf("stop %+v", got)
		}
	})
	t.Run("the proxy's cooldown on every account gives its end", func(t *testing.T) {
		s, c := ready(t)
		coolDown(s, c, 3*time.Minute, claudes[0], claudes[1])
		want(t, stopOf(t, s), StopCooling, c.t.Add(3*time.Minute))
	})
	t.Run("a cooldown on one account gives none", func(t *testing.T) {
		s, c := ready(t)
		coolDown(s, c, 3*time.Minute, claudes[0])
		if got := stopOf(t, s); got != nil {
			t.Fatalf("stop %+v", got)
		}
	})
	t.Run("a cooldown that has ended gives none", func(t *testing.T) {
		s, c := ready(t)
		coolDown(s, c, time.Minute, claudes[0], claudes[1])
		c.add(time.Minute)
		if got := stopOf(t, s); got != nil {
			t.Fatalf("stop %+v", got)
		}
	})
	t.Run("a cooldown after a rate limit on every account is a short rate", func(t *testing.T) {
		s, c := ready(t)
		attemptEnds(s, c, "claude:x", claudes[0], 429, "", time.Second, 0)
		attemptEnds(s, c, "claude:x", claudes[1], 429, "", time.Second, 0)
		coolDown(s, c, time.Minute, claudes[0], claudes[1])
		want(t, stopOf(t, s), StopRateLimited, c.t.Add(time.Minute))
	})
	t.Run("a rate limit on one account and a cooldown on both is a mix", func(t *testing.T) {
		s, c := ready(t)
		attemptEnds(s, c, "claude:x", claudes[0], 429, "", time.Second, 0)
		coolDown(s, c, time.Minute, claudes[0], claudes[1])
		got := stopOf(t, s)
		want(t, got, StopMixed, c.t.Add(time.Minute))
		if got.Counts != (StopCounts{Cooling: 1, RateLimited: 1}) {
			t.Fatalf("counts %+v", got.Counts)
		}
	})
	t.Run("a rate limit older than the lookback is a cooldown", func(t *testing.T) {
		s, c := ready(t)
		attemptEnds(s, c, "claude:x", claudes[0], 429, "", time.Second, 0)
		attemptEnds(s, c, "claude:x", claudes[1], 429, "", time.Second, 0)
		c.add(refusalLookback + time.Minute)
		coolDown(s, c, time.Minute, claudes[0], claudes[1])
		want(t, stopOf(t, s), StopCooling, c.t.Add(time.Minute))
	})
	t.Run("every account used up with a known reset gives one retry time", func(t *testing.T) {
		s, c := ready(t)
		setQuota(s, c, claudes[0], 0.9, 0, 24*time.Hour)
		setQuota(s, c, claudes[1], 0.9, 0, 4*24*time.Hour)
		want(t, stopOf(t, s), "used_up", c.t.Add(24*time.Hour))
	})
	t.Run("every account used up with no reset given is unknown", func(t *testing.T) {
		s, c := newTestState()
		s.UpdateInventory(inventory)
		s.UpdateRegistry(registered(opus))
		for _, id := range []string{claudes[0], claudes[1]} {
			s.ReadUsage(id, "claude", []byte(`{"five_hour":{"utilization":10},"seven_day":{"utilization":100}}`), c.t)
		}
		want(t, stopOf(t, s), StopRetryUnknown, time.Time{})
	})
	t.Run("no account serving the model is unserved", func(t *testing.T) {
		s, _ := ready(t)
		s.UpdateRegistry(registered(fable))
		got := stopOf(t, s)
		want(t, got, StopNoAccount, time.Time{})
		if got.Reason != "Model unavailable. Choose another model." {
			t.Fatalf("reason %q, the band's words for unserved", got.Reason)
		}
	})
	t.Run("an unchecked registry is not unserved", func(t *testing.T) {
		s, c := newTestState()
		s.UpdateInventory(inventory)
		setQuota(s, c, claudes[0], 0.9, 0.5, 24*time.Hour)
		if got := stopOf(t, s); got != nil {
			t.Fatalf("stop %+v", got)
		}
	})
}

// The owner's session read carries the stop reason of its next request; a read refused carries none,
// and nothing about another key's session.
func TestTheOwnedReadCarriesTheStop(t *testing.T) {
	s, c, in := policyFable(t)
	in.Identity = mainTurn("scope-a")
	s.Route(in)
	interceptedAs(s, "t1", mainTurn("scope-a"), opus)
	servedAs(s, "t1", "key-a", "scope-a", opus, false)
	if doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil); doc.Session == nil || doc.Stop != nil {
		t.Fatalf("a ready session: %+v", doc)
	}
	coolDown(s, c, 3*time.Minute, claudes[0], claudes[1])
	doc := s.Owned("claude:s1", clientID("key-a"), "scope-a", nil)
	if doc.Session == nil || doc.Stop == nil || doc.Stop.Code != StopCooling || !doc.Stop.RetryAt.Equal(c.t.Add(3*time.Minute)) || doc.Stop.Qualified {
		t.Fatalf("a held session: %+v %+v", doc, doc.Stop)
	}
	if doc := s.Owned("claude:s1", clientID("key-b"), "scope-a", nil); doc.Session != nil || doc.Stop != nil {
		t.Fatalf("another key's read: %+v", doc)
	}
}

// A used-up peer cannot take a resting binding. The next request can
// still use the binding, and waiting is advice even on the first turn.
func TestPreflightOfTheServingSet(t *testing.T) {
	p := newPool(credA.ID, credB.ID, "other")
	s, c := p.s, p.c
	p.reg["other"] = []string{fable}
	in := p.input(nil, opus)
	s.UpdateRegistry(in.Registry)
	setQuota(s, c, credA.ID, 1, 1, time.Hour)
	setQuota(s, c, credB.ID, 1, 0, 2*time.Hour)
	if pick(s, "claude:s1", opus, both).AuthID != credA.ID {
		t.Fatal("initial binding")
	}
	restOn(s, c, credA.ID)
	until := c.t.Add(5 * time.Minute)
	for _, session := range []string{"", "s1"} {
		d := s.LiveLedger("claude", opus, session).Preview
		draft, _, _ := s.PreviewDraft(s.Config(), DraftRequest{Provider: "claude", Model: opus, Main: true, Session: session})
		for _, got := range []*StopReason{d.Stop, draft.Stop, s.BuildForBand(session, opus, "").Stop} {
			if got == nil || got.Code != "mixed" || got.Counts != (StopCounts{Resting: 1, UsedUp: 1}) || !got.RetryAt.Equal(until) || got.Qualified {
				t.Fatalf("session %q preflight %+v, want a mix of one resting and one used up until %v", session, got, until)
			}
		}
		if !d.RetryAt.Equal(until) || d.AuthID != credA.ID {
			t.Fatalf("prediction %+v", d)
		}
	}
	c.t = until
	if d := s.LiveLedger("claude", opus, "s1").Preview; d.Stop != nil || !d.RetryAt.IsZero() || d.AuthID != credA.ID {
		t.Fatalf("at expiry %+v", d)
	}
}

func TestPreflightWaitsForAllLimitsOnEachAccount(t *testing.T) {
	p := newPool("a", "b")
	s, c := p.s, p.c
	s.UpdateRegistry(p.input(nil, opus).Registry)
	setQuota(s, c, "a", 0, 0, time.Hour)
	setQuota(s, c, "b", 1, 0, 4*time.Hour)
	check := func(code string, after time.Duration) {
		t.Helper()
		d := s.BuildForModel("claude", opus, "").Preview
		var want time.Time
		if after > 0 {
			want = c.t.Add(after)
		}
		if d.Stop == nil || d.Stop.Code != code || !d.Stop.RetryAt.Equal(want) || !d.RetryAt.Equal(want) {
			t.Fatalf("got %+v, decision %v, want %s %v", d.Stop, d.RetryAt, code, want)
		}
	}
	check("used_up", 3*time.Hour)
	p.list[0].Unavailable, p.list[0].NextRetryAfter = true, c.t.Add(5*time.Hour)
	s.UpdateInventory(p.list)
	check("used_up", 4*time.Hour)
	p.list[0].Disabled = true
	s.UpdateInventory(p.list)
	check("used_up", 4*time.Hour)
	p.list[1].Disabled = true
	s.UpdateInventory(p.list)
	check("disabled", 0)
}

func TestPreflightWithAnUnknownReset(t *testing.T) {
	p := newPool("a", "b")
	s, c := p.s, p.c
	s.UpdateRegistry(p.input(nil, opus).Registry)
	setQuota(s, c, "a", 1, 0, time.Hour)
	s.ReadUsage("b", "claude", []byte(`{"five_hour":{"utilization":100},"seven_day":{"utilization":100}}`), c.t)
	d := s.BuildForModel("claude", opus, "").Preview
	if d.Stop == nil || d.Stop.Code != "mixed" || d.Stop.Counts != (StopCounts{UsedUp: 1, ResetUnknown: 1}) || !d.Stop.RetryAt.IsZero() || !d.RetryAt.IsZero() {
		t.Fatalf("unreliable retry %+v, decision %v", d.Stop, d.RetryAt)
	}
	if d.Stop.Reason != "No account free now: 1 used up, 1 reset unknown. Check again before starting." {
		t.Fatalf("reason %q", d.Stop.Reason)
	}
}

// Each cause gives its own code only when it holds every account; any two or more give one mixed
// code that counts each, in the order resting, proxy cooldown, rate limited, used up, reset unknown,
// with the earliest retry over all of them while every one is known (docs/architecture.md, "Stop
// reasons"). A first rest lasts 5 min (docs/architecture.md, "First rest").
func TestStopCausesAndTheirMixes(t *testing.T) {
	const (
		rest    = "resting"
		cool    = "cooling"
		rated   = "rated"
		used    = "used_up"
		unknown = "unknown"
		// restUnknown rests, and then reads used up with no reset.
		restUnknown = "resting_unknown"
	)
	cases := []struct {
		name   string
		causes []string
		code   string
		counts StopCounts
		known  bool
		said   string
	}{
		{"every account resting", []string{rest, rest}, StopAllResting, StopCounts{}, true, ""},
		{"every account on proxy cooldown", []string{cool, cool}, StopCooling, StopCounts{}, true, ""},
		{"every account rate limited", []string{rated, rated}, StopRateLimited, StopCounts{}, true, ""},
		{"every account used up", []string{used, used}, RankUsedUp, StopCounts{}, true, ""},
		{"every account used up with no reset", []string{unknown, unknown}, StopRetryUnknown, StopCounts{}, false, ""},
		{"resting and used up", []string{rest, used}, StopMixed, StopCounts{Resting: 1, UsedUp: 1}, true, ""},
		{"resting and proxy cooldown", []string{rest, cool}, StopMixed, StopCounts{Resting: 1, Cooling: 1}, true, ""},
		{"resting, proxy cooldown and used up", []string{used, cool, rest}, StopMixed, StopCounts{Resting: 1, Cooling: 1, UsedUp: 1}, true,
			"No account free now: 1 resting, 1 on proxy cooldown, 1 used up. Earliest retry Jan 10, 12:04 UTC. Starting now may still use a resting account."},
		{"proxy cooldown and used up", []string{cool, used, used}, StopMixed, StopCounts{Cooling: 1, UsedUp: 2}, true,
			"No account free now: 1 on proxy cooldown, 2 used up. Earliest retry Jan 10, 12:03 UTC."},
		{"rate limited and used up", []string{used, rated}, StopMixed, StopCounts{RateLimited: 1, UsedUp: 1}, true, ""},
		{"rate limited and proxy cooldown", []string{rated, cool}, StopMixed, StopCounts{Cooling: 1, RateLimited: 1}, true, ""},
		{"used up and reset unknown", []string{used, unknown}, StopMixed, StopCounts{UsedUp: 1, ResetUnknown: 1}, false, ""},
		{"a resting account used up with no reset", []string{restUnknown, restUnknown}, StopRetryUnknown, StopCounts{}, false, ""},
		{"resting beside a resting account used up with no reset", []string{rest, restUnknown}, StopMixed, StopCounts{Resting: 1, ResetUnknown: 1}, false,
			"No account free now: 1 resting, 1 reset unknown. Check again before starting. Starting now may still use a resting account."},
		{"every cause", []string{unknown, used, rated, cool, rest}, StopMixed, StopCounts{1, 1, 1, 1, 1}, false,
			"No account free now: 1 resting, 1 on proxy cooldown, 1 rate limited, 1 used up, 1 reset unknown. Check again before starting. Starting now may still use a resting account."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var ids []string
			for i := range tc.causes {
				ids = append(ids, string(rune('a'+i)))
			}
			p := newPool(ids...)
			s, c := p.s, p.c
			s.UpdateRegistry(p.input(nil, opus).Registry)
			var earliest time.Time
			ends := func(at time.Time) {
				if earliest.IsZero() || at.Before(earliest) {
					earliest = at
				}
			}
			for i, cause := range tc.causes {
				if cause == used || cause == unknown {
					continue
				}
				if cause == restUnknown {
					restOn(s, c, ids[i])
					continue
				}
				setQuota(s, c, ids[i], 1, 1, 48*time.Hour)
				if cause == rest {
					restOn(s, c, ids[i])
					ends(c.t.Add(5 * time.Minute))
				}
			}
			cooled := false
			for i, cause := range tc.causes {
				switch cause {
				case rated:
					attemptEnds(s, c, "claude:x", ids[i], 429, "", time.Second, 0)
					fallthrough
				case cool:
					p.list[i].Unavailable, p.list[i].NextRetryAfter = true, c.t.Add(3*time.Minute)
					ends(c.t.Add(3 * time.Minute))
					cooled = true
				case used:
					setQuota(s, c, ids[i], 1, 0, 2*time.Hour)
					ends(c.t.Add(2 * time.Hour))
				case unknown, restUnknown:
					s.ReadUsage(ids[i], "claude", []byte(`{"five_hour":{"utilization":10},"seven_day":{"utilization":100}}`), c.t)
				}
			}
			if cooled {
				s.UpdateInventory(p.list)
			}
			got := stopOf(t, s)
			if !tc.known {
				earliest = time.Time{}
			}
			if got == nil || got.Code != tc.code || got.Counts != tc.counts || !got.RetryAt.Equal(earliest) || got.Qualified {
				t.Fatalf("stop %+v, want %s %+v at %v", got, tc.code, tc.counts, earliest)
			}
			if tc.said != "" && got.Reason != tc.said {
				t.Fatalf("reason %q, want %q", got.Reason, tc.said)
			}
		})
	}
}

func TestPoolPreflightUsesTheRequestedModel(t *testing.T) {
	p := newPool("a", "b")
	p.reg["b"] = []string{fable}
	in := p.input(nil, opus, fable, "missing")
	p.s.UpdateRegistry(in.Registry)
	restOn(p.s, p.c, "a")
	check := func(in PoolInput, index int, code string, at time.Time) {
		t.Helper()
		for _, doc := range []any{p.s.Pool(in), p.s.PoolV2(in, "")} {
			body, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			var result struct{ Models []struct{ Stop *StopReason } }
			if err := json.Unmarshal(body, &result); err != nil {
				t.Fatal(err)
			}
			got := result.Models[index].Stop
			if code == "" && got == nil {
				continue
			}
			if got == nil || got.Code != code || got.Qualified || !got.RetryAt.Equal(at) {
				t.Fatalf("%T: %s got %+v want %q %v", doc, in.Models[index], got, code, at)
			}
		}
	}
	check(in, 0, "all_resting", p.c.t.Add(5*time.Minute))
	check(in, 1, "", time.Time{})
	check(in, 2, "unserved", time.Time{})
	in.RegistryRead = false
	check(in, 0, "", time.Time{})
}

// The reason names the retry minute rounded up, never one before an account can serve, while
// retry_at keeps the exact instant: a cooldown ending 12:03:37 is said as 12:04, as the page, the
// band and the terminal command round it, and one ending on 12:03:00 stays 12:03.
func TestStopReasonRoundsTheRetryMinuteUp(t *testing.T) {
	for _, tc := range []struct {
		name  string
		rest  bool
		after time.Duration // from 12:00:00 UTC, when the cooldown or the rest ends
		said  string
	}{
		{"cooldown seconds past the minute", false, 3*time.Minute + 37*time.Second, "Proxy cooldown. Earliest retry Oct 4, 12:04 UTC."},
		{"cooldown a millisecond past the minute", false, 3*time.Minute + time.Millisecond, "Proxy cooldown. Earliest retry Oct 4, 12:04 UTC."},
		{"cooldown on the minute", false, 3 * time.Minute, "Proxy cooldown. Earliest retry Oct 4, 12:03 UTC."},
		{"rest seconds past the minute", true, 6*time.Minute + 37*time.Second, "All accounts resting. Earliest retry Oct 4, 12:07 UTC. Starting now may still use a resting account."},
		{"rest across midnight", true, 11*time.Hour + 59*time.Minute + 30*time.Second, "All accounts resting. Earliest retry Oct 5, 00:00 UTC. Starting now may still use a resting account."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			s.UpdateInventory(inventory)
			s.UpdateRegistry(registered(opus))
			setQuota(s, c, claudes[0], 0.9, 0.5, 24*time.Hour)
			setQuota(s, c, claudes[1], 0.9, 0.5, 4*24*time.Hour)
			end := c.t.Add(tc.after)
			if tc.rest {
				// restOn rests for 5 min from its second failure, a minute after its first.
				c.add(tc.after - 6*time.Minute)
				restOn(s, c, claudes[0])
				restOn(s, c, claudes[1])
			} else {
				coolDown(s, c, tc.after, claudes[0], claudes[1])
			}
			got := stopOf(t, s)
			if got == nil || !got.RetryAt.Equal(end) || got.Reason != tc.said {
				t.Fatalf("stop %+v, want retry_at %v said %q", got, end, tc.said)
			}
		})
	}
}

func TestRecoveryTimelineThroughPreflight(t *testing.T) {
	p := newPool(credA.ID)
	s, c := p.s, p.c
	s.UpdateRegistry(p.input(nil, opus).Registry)
	setQuota(s, c, credA.ID, 1, 1, time.Hour)
	setRecovery(s, 0, 15, 1, 3)
	served(s, c, "claude:s1", pick(s, "claude:s1", opus, []Candidate{credA}).AuthID, true)
	fail := func() { attemptEnds(s, c, "claude:s1", credA.ID, 529, "", time.Second, time.Second) }
	check := func(minutes int) {
		t.Helper()
		d, live, _ := s.CompareDraft(s.Config(), DraftRequest{Provider: "claude", Model: opus, Main: true, Session: "s1"})
		if minutes == 0 {
			if d.Decision.Stop != nil || d.Events.Rest.Count != 0 {
				t.Fatalf("unexpected rest %+v", d)
			}
			return
		}
		at := c.t.Add(time.Duration(minutes) * time.Minute)
		if d.Decision.Stop == nil || !d.Decision.Stop.RetryAt.Equal(at) || !live.Events.Rest.At.Equal(at) {
			t.Fatalf("missing deadline %v in %+v", at, d)
		}
		if d.Events.RestSessions != 1 {
			t.Fatalf("expected one affected active session: %+v", d.Events)
		}
	}
	c.add(time.Minute)
	fail()
	c.add(10 * time.Second)
	fail()
	check(0)
	c.add(time.Second)
	fail()
	check(1)
	for _, minutes := range []int{1, 2, 3} {
		c.add(time.Duration(minutes) * time.Minute)
		check(0)
		fail()
		check(min(3, minutes*2))
	}
	c.add(time.Second)
	answered(s, c, "claude:s1", credA.ID)
	check(0)
	failures := 0
	for _, entry := range s.TakeLog() {
		if entry.F == FailOverloaded {
			failures++
		}
	}
	if failures != 6 {
		t.Fatalf("%d of six failures remain in history", failures)
	}
}
