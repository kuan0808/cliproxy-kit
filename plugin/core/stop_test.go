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
	t.Run("a rate limit on one account and a cooldown on both is a cooldown", func(t *testing.T) {
		s, c := ready(t)
		attemptEnds(s, c, "claude:x", claudes[0], 429, "", time.Second, 0)
		coolDown(s, c, time.Minute, claudes[0], claudes[1])
		want(t, stopOf(t, s), StopCooling, c.t.Add(time.Minute))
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
			if got == nil || got.Code != "resting_or_used_up" || !got.RetryAt.Equal(until) || got.Qualified {
				t.Fatalf("session %q preflight %+v, want resting or used up until %v", session, got, until)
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
	if d.Stop == nil || d.Stop.Code != "retry_unknown" || !d.Stop.RetryAt.IsZero() || !d.RetryAt.IsZero() {
		t.Fatalf("unreliable retry %+v, decision %v", d.Stop, d.RetryAt)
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
