package core

import (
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
		want(t, stopOf(t, s), StopAllResting, s.creds[claudes[0]].health.until)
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
	t.Run("every account used up with a known reset gives none: the band's used-up row says it", func(t *testing.T) {
		s, c := ready(t)
		setQuota(s, c, claudes[0], 0.9, 0, 24*time.Hour)
		setQuota(s, c, claudes[1], 0.9, 0, 4*24*time.Hour)
		if got := stopOf(t, s); got != nil {
			t.Fatalf("stop %+v", got)
		}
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
		want(t, stopOf(t, s), StopNoAccount, time.Time{})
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
