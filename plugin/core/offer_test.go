package core

import (
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// An unanswered host.auth.models refresh empties the registry, so every consumer fails closed,
// while the offer walk takes it as no new evidence: a pending question stays as it was until
// its own window passes, and the next answered read decides it again.
func TestOfferWaitsOutAnUnansweredRegistry(t *testing.T) {
	const root, source = "claude:s1", "claude-opus-5-5"
	open := func(t *testing.T) (*State, *clock, FallbackOffer) {
		t.Helper()
		s, c := newTestState()
		s.UpdateInventory(inventory)
		s.UpdateRegistry(registered(source))
		codexWeek(s, c, "codex-a", 50)
		s.SetConfig(Config{ReplacementOrder: map[string][]policy.Target{"claude:*": {ask(sol)}}, Transfer: TransferSuggest})
		setQuota(s, c, "claude-a", 0, 0, 24*time.Hour)
		setQuota(s, c, "claude-b", 0, 0, 24*time.Hour)
		s.sessionLocked(root, c.t).RequestedModel = source
		q := s.bandOfferLocked(root, "", c.t)
		if q == nil || q.Status != "pending" || q.Model != sol || q.Episode == "" {
			t.Fatalf("no open question: %+v", q)
		}
		return s, c, *q
	}
	unchecked := func(t *testing.T, s *State, c *clock) {
		t.Helper()
		if v := s.servingLocked("codex", sol, c.t); v.Status != "unchecked" || v.Health != "unknown" {
			t.Fatalf("serving view after the unanswered read: %s %s", v.Status, v.Health)
		}
		if _, ok := s.registeredLocked()["codex"]; ok {
			t.Fatal("the snapshot still lists registered Codex models")
		}
	}

	t.Run("the question stays pending", func(t *testing.T) {
		s, c, first := open(t)
		s.RegistryUnanswered()
		unchecked(t, s, c)
		c.add(time.Hour)
		if q := s.bandOfferLocked(root, "", c.t); q == nil || *q != first {
			t.Fatalf("after the unanswered read the question is %+v, want %+v", q, first)
		}
	})
	t.Run("an answered read decides again", func(t *testing.T) {
		s, c, first := open(t)
		s.RegistryUnanswered()
		s.bandOfferLocked(root, "", c.t)
		s.UpdateRegistry([]Registered{})
		if q := s.bandOfferLocked(root, "", c.t); q == nil || q.Status != "expired" || q.Episode != first.Episode || q.Reason == "" {
			t.Fatalf("an answered empty registry left %+v", q)
		}
	})
	t.Run("the question still expires at its own deadline", func(t *testing.T) {
		s, c, first := open(t)
		s.RegistryUnanswered()
		c.add(24*time.Hour + 3*time.Minute)
		if q := s.bandOfferLocked(root, "", c.t); q == nil || q.Status != "expired" || q.Episode != first.Episode {
			t.Fatalf("past its window the question is %+v", q)
		}
		unchecked(t, s, c)
	})
}
