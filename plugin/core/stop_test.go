package core

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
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

// Every sentence a request that no account in use can take is stopped with, its cause, its time and
// how it is answered. The front door, the pick, the page and the quota line say the same.
func TestStopsOfTheChoice(t *testing.T) {
	const change = " Change it on the Quota Pilot page, Settings."
	five := func(f *chosen) time.Time { return f.start.Add(3 * time.Hour) }
	week := func(id string) func(*chosen) time.Time {
		return func(f *chosen) time.Time { return f.start.Add(weekResets[id]) }
	}
	disable := func(f *chosen, ids ...string) {
		for _, id := range ids {
			f.change(id, func(c *CredInfo) { c.Disabled = true })
		}
	}
	for _, tc := range []struct {
		name    string
		on      string // the accounts in use; "" for none
		others  bool
		model   string // opus for ""
		adjust  func(*chosen)
		code    string
		account string
		back    func(*chosen) time.Time
		reason  string
		pick    bool // decided at the pick alone, and answered with 503
		atPick  bool // decided at the pick alone, and answered with 400
	}{
		{name: "one, 5 hours empty", on: "a", adjust: func(f *chosen) { f.left("a", 0) }, code: RankUsedUp, account: "a", back: five,
			reason: "Claude has stopped. Only a••• is used, and its 5-hour quota is used up until Oct 4, 15:00 UTC."},
		{name: "one, week empty", on: "a", adjust: func(f *chosen) { f.leftOf("a", .5, 0) }, code: RankUsedUp, account: "a", back: week("a"),
			reason: "Claude has stopped. Only a••• is used, and its weekly quota is used up until Oct 8, 16:00 UTC."},
		{name: "one, both empty: the later one counts", on: "a", adjust: func(f *chosen) { f.leftOf("a", 0, 0) }, code: RankUsedUp, account: "a", back: week("a"),
			reason: "Claude has stopped. Only a••• is used, and its weekly quota is used up until Oct 8, 16:00 UTC."},
		{name: "two, all empty", on: "ab", adjust: func(f *chosen) { f.leftOf("a", .5, 0); f.left("b", 0) }, code: RankUsedUp, account: "b", back: five,
			reason: "Claude has stopped. The 2 accounts in use are used up. b••• is back first, Oct 4, 15:00 UTC."},
		{name: "two, one signed out", on: "ab", adjust: func(f *chosen) { f.refused("a", 401); f.left("b", 0) }, code: RankUsedUp, account: "b", back: five,
			reason: "Claude has stopped. None of the 2 accounts in use can serve now. b••• is back first, Oct 4, 15:00 UTC."},
		{name: "empty for one model", on: "a", model: fable, adjust: func(f *chosen) { fableLeft(f.State, f.c, "a", 0) }, code: RankUsedUp, account: "a",
			back:   func(f *chosen) time.Time { return f.start.Add(72 * time.Hour) },
			reason: "Fable 5.2 has stopped. Only a••• is used, and its weekly Fable quota is used up until Oct 7, 12:00 UTC."},
		{name: "reset not known", on: "a", adjust: func(f *chosen) {
			clear(f.creds["a"].Windows)
			clear(f.creds["a"].tracks)
			f.ReadUsage("a", "claude", []byte(`{"five_hour":{"utilization":100},"seven_day":{"utilization":10}}`), f.c.t.Add(time.Second))
			f.c.add(time.Second)
		}, code: RankUsedUp, account: "a", reason: "Claude has stopped. Only a••• is used, and its 5-hour quota is used up. Check again later."},
		{name: "signed out", on: "a", adjust: func(f *chosen) { f.refused("a", 401) }, code: StopSignedOut, account: "a",
			reason: "Claude has stopped. a••• is signed out. Sign it in again on the proxy."},
		{name: "signed out before disabled", on: "ab", adjust: func(f *chosen) { disable(f, "a"); f.refused("b", 401) }, code: StopSignedOut, account: "b",
			reason: "Claude has stopped. b••• is signed out. Sign it in again on the proxy."},
		{name: "disabled", on: "a", adjust: func(f *chosen) { disable(f, "a") }, code: DecisionDisabled, account: "a",
			reason: "Claude has stopped. a••• is off on the proxy."},
		{name: "removed", on: "a", adjust: func(f *chosen) { f.remove("a") }, code: "disabled", account: "a",
			reason: "Claude has stopped. a••• is no longer on the proxy."},
		{name: "disabled before removed", on: "ab", adjust: func(f *chosen) { f.remove("a"); disable(f, "b") }, code: "disabled", account: "b",
			reason: "Claude has stopped. b••• is off on the proxy."},
		{name: "signed in again under a new file, not registered for the model", on: "a", adjust: func(f *chosen) {
			f.remove("a")
			again := CredInfo{ID: "a2", Index: "a2", Provider: "claude", Email: "a@example.com"}
			f.list, f.reg = append(f.list, again), append(f.reg, Registered{ID: "a2", Provider: "claude", Models: []string{sonnet}})
			f.UpdateInventory(f.list)
			f.UpdateRegistry(f.reg)
			f.SetIdentity("a2", madeUpSeat(1))
		}, code: StopNoAccount, account: "a2", atPick: true, reason: "Opus 5.5 has stopped. a••• does not serve this model."},
		{name: "one removed, one that does not serve the model", on: "ab", adjust: func(f *chosen) {
			f.remove("a")
			f.reg[0].Models = []string{sonnet}
			f.UpdateRegistry(f.reg)
		}, code: StopNoAccount, account: "b", atPick: true, reason: "Opus 5.5 has stopped. b••• does not serve this model."},
		{name: "every account it names is off and removed", code: "disabled", account: "a", adjust: func(f *chosen) {
			f.use("claude", "stop", map[string]policy.AccountUse{"a": {BackAt: f.start.Add(20 * time.Hour).Format(time.RFC3339)}})
			f.remove("a")
		}, reason: "Claude has stopped. a••• is no longer on the proxy."},
		{name: "one of those that are off is removed: its time brings nothing back", code: StopAccountsOff, adjust: func(f *chosen) {
			f.use("claude", "stop", map[string]policy.AccountUse{"a": {BackAt: f.start.Add(20 * time.Hour).Format(time.RFC3339)}, "b": {}, "c": {}})
			f.remove("a")
		}, reason: "Claude has stopped. All its accounts are off."},
		{name: "nobody", code: StopAccountsOff, reason: "Claude has stopped. All its accounts are off."},
		{name: "nobody until a time", code: StopAccountsOff, account: "b", back: func(f *chosen) time.Time { return f.start.Add(20*time.Hour + 30*time.Second) },
			adjust: func(f *chosen) {
				f.use("claude", "stop", map[string]policy.AccountUse{"a": {}, "c": {BackAt: f.start.Add(30 * time.Hour).Format(time.RFC3339)},
					"b": {BackAt: f.start.Add(20*time.Hour + 30*time.Second).Format(time.RFC3339)}})
			}, reason: "Claude has stopped. All its accounts are off. b••• is back Oct 5, 08:01 UTC."},
		{name: "others, everybody empty: the new one is not counted", on: "a", others: true, adjust: func(f *chosen) {
			f.left("a", 0)
			f.leftOf("b", .5, 0)
			f.leftOf("c", .5, 0)
		}, code: RankUsedUp, account: "a", back: five, reason: "Claude has stopped. The 3 accounts in use are used up. a••• is back first, Oct 4, 15:00 UTC."},
		{name: "the proxy holds it back", on: "a", adjust: func(f *chosen) {
			f.change("a", func(c *CredInfo) { c.Unavailable, c.NextRetryAfter = true, f.c.t.Add(3*time.Minute) })
		}, code: StopCooling, account: "a", back: func(f *chosen) time.Time { return f.start.Add(3 * time.Minute) }, pick: true,
			reason: "Claude has stopped. The proxy holds a••• back until Oct 4, 12:03 UTC."},
		{name: "a rate limit", on: "a", adjust: func(f *chosen) { f.refused("a", 429) }, code: StopRateLimited, account: "a", pick: true,
			reason: "Claude has stopped. The proxy holds a••• back for a short time. Send the message again later."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newChosen(t)
			whenUsedUp := map[bool]string{false: "stop", true: "others"}[tc.others]
			f.only(whenUsedUp, strings.Split(tc.on, "")...)
			if tc.adjust != nil {
				tc.adjust(f)
			}
			model := tc.model
			if model == "" {
				model = opus
			}
			want := StopReason{Code: tc.code, Reason: "quota-pilot: " + tc.reason + change, Provider: "claude", Model: model, Account: tc.account, Qualified: true}
			if tc.back != nil {
				want.RetryAt = tc.back(f)
			}
			same := func(where string, got *StopReason, want StopReason) {
				t.Helper()
				if got == nil || *got != want {
					t.Errorf("%s says\n%+v, want\n%+v", where, got, want)
				}
			}
			// The proxy offers what is not in use, and of the rest what is only used up.
			var offer []Candidate
			for _, c := range fourOffered {
				if code := f.heldAs(c.ID, model); f.creds[c.ID] != nil && (!strings.Contains(tc.on, c.ID) || code == RankUsedUp) {
					offer = append(offer, c)
				}
			}
			for _, session := range []string{"claude:s1", ""} {
				d := f.decide(session, model, offer...)
				same("the pick", d.Stop, want)
				if status := map[bool]int{false: 400, true: 503}[tc.pick]; d.status != status || !d.RetryAt.Equal(want.RetryAt) {
					t.Errorf("answered with %d, again at %v", d.status, d.RetryAt)
				}
			}
			door := f.Intercept(InterceptInput{Session: "s1", TraceID: "t1", Format: "claude", Model: model, RequestedModel: model})
			if later := tc.pick || tc.atPick; later != !door.Terminate || !later && (door.Message != want.Reason || door.StopCode != tc.code) {
				t.Errorf("the front door: %+v", door)
			}
			same("the page", f.BuildForModel("claude", model, "").Preview.Stop, want)
			want.Account = opaqueID(tc.account)
			same("the quota line", f.BuildForBand("", model, "").Stop, want)
		})
	}
}

// What the front door lets through while a provider is limited.
func TestTheFrontDoorLetsThrough(t *testing.T) {
	stopped := func(f *chosen, model string) bool {
		return f.Intercept(InterceptInput{Session: "s1", TraceID: "t", Format: "claude", Model: model, RequestedModel: model}).Terminate
	}
	empty := func(whenUsedUp string) *chosen {
		f := newChosen(t)
		f.only(whenUsedUp, "a")
		f.left("a", 0)
		return f
	}
	if f := empty("stop"); !stopped(f, opus) || stopped(f, "team-opus") || stopped(f, astra) {
		t.Error("only Claude's own models stop; an alias is the pick's to decide")
	}
	if f := empty("others"); stopped(f, opus) {
		t.Error("stopped although others take over")
	}
	f := empty("stop")
	f.SetConfig(Config{})
	if stopped(f, opus) {
		t.Error("stopped without a choice")
	}
	f = empty("stop")
	f.reg = append(slices.Clone(f.reg), Registered{ID: "g", Provider: "antigravity", Models: []string{opus}})
	f.UpdateRegistry(f.reg)
	if stopped(f, opus) || !stopped(f, sonnet) {
		t.Error("a model that another provider serves too is the pick's to decide")
	}
}

// A stop ends by itself: when the reset comes, when a reading shows it came early, when a back_at
// comes, and once what proves it is too old to count. What stops it is read again once a minute.
func TestAStopOfTheChoiceEnds(t *testing.T) {
	in := InterceptInput{Session: "s1", TraceID: "t", Format: "claude", Model: opus, RequestedModel: opus}
	stopped := func(f *chosen, want bool, step string) {
		t.Helper()
		if got := f.Intercept(in).Terminate; got != want {
			t.Fatalf("%s: stopped %v", step, got)
		}
		if d := f.decide("claude:s1", opus, fourOffered...); (d.Outcome == OutcomeStop) != want {
			t.Fatalf("%s: %+v", step, d)
		}
	}
	empty := func() *chosen {
		f := newChosen(t)
		f.c.add(time.Minute)
		f.left("a", 0)
		f.only("stop", "a")
		stopped(f, true, "used up")
		return f
	}
	pickIn := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: fourOffered}
	t.Run("the reset comes", func(t *testing.T) {
		f := empty()
		for f.c.t.Before(f.fiveReset) {
			f.left("a", 0)
			stopped(f, true, f.c.t.String())
			f.c.add(10 * time.Minute)
		}
		stopped(f, false, "at the reset")
	})
	t.Run("an early reset", func(t *testing.T) {
		f := empty()
		if len(f.NeedsStopRead(in)) > 0 || f.NeedsQuotaRead(pickIn) {
			t.Fatal("read again at once")
		}
		f.c.add(time.Minute)
		if len(f.NeedsStopRead(in)) == 0 || !f.NeedsQuotaRead(pickIn) {
			t.Fatal("not read again after a minute")
		}
		f.left("a", 0)
		if len(f.NeedsStopRead(in)) > 0 || f.NeedsQuotaRead(pickIn) {
			t.Fatal("read again right after a reading")
		}
		f.c.add(time.Minute)
		f.left("a", 1)
		stopped(f, false, "read as full")
	})
	t.Run("the readings fail", func(t *testing.T) {
		f := empty()
		f.c.add(f.cfg.staleAfter() + time.Second)
		stopped(f, false, "read too long ago")
	})
	t.Run("a back_at comes", func(t *testing.T) {
		f := newChosen(t)
		f.use("claude", "stop", map[string]policy.AccountUse{"a": {BackAt: f.c.t.Add(time.Hour).Format(time.RFC3339)}, "b": {}, "c": {}})
		stopped(f, true, "all off")
		if len(f.NeedsStopRead(in)) > 0 || f.NeedsQuotaRead(pickIn) {
			t.Fatal("no reading ends it")
		}
		f.c.add(time.Hour)
		stopped(f, false, "a is back")
	})
	t.Run("signed in again", func(t *testing.T) {
		f := newChosen(t)
		f.only("stop", "a")
		f.refused("a", 401)
		if !f.Intercept(in).Terminate {
			t.Fatal("not stopped")
		}
		f.c.add(time.Minute)
		f.ReadUsage("a", "claude", claudeUsage(Window{Kind: KindFiveHour, Remaining: .5, ResetAt: f.fiveReset}), f.c.t)
		stopped(f, false, "read again")
	})
	t.Run("without a choice nothing is read again", func(t *testing.T) {
		f := empty()
		f.SetConfig(Config{})
		f.left("a", 0)
		f.left("b", 0)
		f.left("c", 0)
		f.left("d", 0)
		f.c.add(10 * time.Minute)
		if len(f.NeedsStopRead(in)) > 0 || f.NeedsQuotaRead(pickIn) {
			t.Fatal("read again")
		}
	})
}
