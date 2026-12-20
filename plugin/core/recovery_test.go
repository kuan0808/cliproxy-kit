package core

import (
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// The owner's recovery settings (docs/adr/0014): the retry window and the rest timings apply to the
// timers that start after an edit; a retry episode, an interval or a rest already running keeps
// the deadline it began with. Every account and figure is made up.

func setRecovery(s *State, retrySeconds, intervalMinutes, firstMinutes, longestMinutes int) {
	s.SetConfig(Config{Recovery: &policy.Recovery{RetryWindowSeconds: retrySeconds, RestWindowMinutes: intervalMinutes,
		FirstRestMinutes: firstMinutes, MaxRestMinutes: longestMinutes}})
}

func TestTheRetryWindowIsTheOwners(t *testing.T) {
	t.Run("a 3 s window holds the round until 3 s after the failure ended", func(t *testing.T) {
		s, c := retrySetup(t, 160_000)
		setRecovery(s, 3, 15, 5, 60)
		failed(s, c, "claude-a", "", 0, "EOF", time.Second, 0)
		end := c.t
		s.SetConfig(s.Config())
		draft, _, _ := s.CompareDraft(s.Config(), DraftRequest{Provider: "claude", Model: opus, Main: true})
		if draft.Events.Retry.Count != 1 || !draft.Events.Retry.At.Equal(end.Add(3*time.Second)) {
			t.Fatalf("retry preview %+v", draft.Events)
		}
		c.add(2 * time.Second)
		r := pk(s, credB)
		if !r.Reject {
			t.Fatalf("pick at 2 s %+v", r)
		}
		if d := s.Explain(PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: []Candidate{credB}}); d.ReasonCode != DecisionRetry || !d.RetryAt.Equal(end.Add(3*time.Second)) {
			t.Fatalf("decision %s until %v", d.ReasonCode, d.RetryAt)
		}
		c.add(time.Second)
		if r := pk(s, credB); r.Reject || r.AuthID != "claude-b" {
			t.Fatalf("pick at 3 s %+v", r)
		}
	})
	t.Run("a retry started inside the window is still the retry when it ends after it", func(t *testing.T) {
		s, c := retrySetup(t, 160_000)
		setRecovery(s, 3, 15, 5, 60)
		failed(s, c, "claude-a", "", 0, "EOF", time.Second, 0)
		c.add(2 * time.Second)
		pk(s, both...)
		sent := c.t
		c.add(40 * time.Second) // its record arrives late, long after the window
		s.Observe(Usage{Provider: "claude", Model: opus, SessionID: "claude:s1", AuthID: "claude-a", RequestedAt: sent, CacheRead: 160_000, Output: 5})
		if v := s.Build().Sessions["s1"]; v.RetryOutcome == nil || v.RetryOutcome.AfterMs != 2000 || boundTo(s) != "claude-a" {
			t.Fatalf("view %+v", v)
		}
	})
	t.Run("zero declines nothing: a dropped connection goes to the account offered", func(t *testing.T) {
		s, c := retrySetup(t, 160_000)
		setRecovery(s, 0, 15, 5, 60)
		pk(s, both...)
		failed(s, c, "claude-a", "", 0, "EOF", time.Second, 0)
		if r := pk(s, credB); r.Reject || r.AuthID != "claude-b" {
			t.Fatalf("pick %+v", r)
		}
		if v := s.Build().Sessions["s1"]; v.Retry != nil {
			t.Fatalf("retry %+v", v.Retry)
		}
	})
	t.Run("zero waits for no record before a pick that leaves the bound account out", func(t *testing.T) {
		s, _ := retrySetup(t, 160_000)
		setRecovery(s, 0, 15, 5, 60)
		pk(s, both...)
		if d := s.Explain(PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: []Candidate{credB}}); d.Outcome != OutcomePick {
			t.Fatalf("decision %s %s", d.Outcome, d.ReasonCode)
		}
	})
	t.Run("zero still moves a session off a hang at its next message", func(t *testing.T) {
		s, c := retrySetup(t, 160_000)
		setRecovery(s, 0, 15, 5, 60)
		pk(s, both...)
		c.add(135 * time.Second)
		failed(s, c, "claude-a", "", 0, "EOF", 135*time.Second, 0)
		if r := pk(s, both...); r.AuthID != "claude-b" {
			t.Fatalf("pick %+v", r)
		}
		answered(s, c, "claude:s1", "claude-b")
		if sw := s.Build().Sessions["s1"].LastSwitch; sw == nil || sw.Kind != MoveFailed || sw.Cause.Kind != FailHang || sw.Cause.Retries != 0 {
			t.Fatalf("record %+v", sw)
		}
	})
	t.Run("zero leaves Esc during a hang as it was: no mark, the session stays", func(t *testing.T) {
		s, c := retrySetup(t, 160_000)
		setRecovery(s, 0, 15, 5, 60)
		pk(s, both...)
		c.add(135 * time.Second)
		failed(s, c, "claude-a", "", 499, "context canceled", 135*time.Second, 0)
		if r := pk(s, both...); r.AuthID != "claude-a" {
			t.Fatalf("pick %+v", r)
		}
	})
	t.Run("an edit keeps the running episode's deadline, shorter or longer or off", func(t *testing.T) {
		for _, tc := range []struct {
			name           string
			before, after  int
			declinedAt     time.Duration // still declined this long after the failure ended
			notDeclinedAt  time.Duration
			newEpisodeEnds time.Duration // a failure after the edit gives up this long after it ended
		}{
			{"shorter", 10, 2, 9 * time.Second, 10 * time.Second, 2 * time.Second},
			{"longer", 3, 10, 2 * time.Second, 3 * time.Second, 10 * time.Second},
			{"off", 10, 0, 9 * time.Second, 10 * time.Second, 0},
		} {
			t.Run(tc.name, func(t *testing.T) {
				s, c := retrySetup(t, 160_000)
				setRecovery(s, tc.before, 15, 5, 60)
				failed(s, c, "claude-a", "", 0, "EOF", time.Second, 0)
				end := c.t
				c.add(time.Second)
				setRecovery(s, tc.after, 15, 5, 60)
				if v := s.Build().Sessions["s1"].Retry; v == nil || !v.GiveUpAt.Equal(end.Add(time.Duration(tc.before)*time.Second)) {
					t.Fatalf("retry %+v", v)
				}
				c.t = end.Add(tc.declinedAt)
				if r := pk(s, credB); !r.Reject {
					t.Fatalf("pick at %v %+v", tc.declinedAt, r)
				}
				c.t = end.Add(tc.notDeclinedAt)
				if r := pk(s, credB); r.Reject {
					t.Fatalf("pick at %v %+v", tc.notDeclinedAt, r)
				}
				// The next episode, after another success there, takes the window set now.
				answered(s, c, "claude:s1", "claude-a")
				c.add(time.Minute)
				failed(s, c, "claude-a", "", 0, "EOF", time.Second, 0)
				v := s.Build().Sessions["s1"].Retry
				switch {
				case tc.after == 0 && v != nil:
					t.Fatalf("an episode with the retry off: %+v", v)
				case tc.after > 0 && (v == nil || !v.GiveUpAt.Equal(c.t.Add(tc.newEpisodeEnds))):
					t.Fatalf("next episode %+v", v)
				}
			})
		}
	})
	t.Run("never a decline for a Codex session, whatever the window", func(t *testing.T) {
		s, c := newTestState()
		setRecovery(s, 10, 15, 5, 60)
		a, b := Candidate{ID: "codex-a", Provider: "codex"}, Candidate{ID: "codex-b", Provider: "codex"}
		in := func(cands ...Candidate) PickInput {
			return PickInput{Provider: "codex", Model: "gpt-6.1-sol", Canonical: "codex:c1", Candidates: cands}
		}
		checkedPick(s, in(a))
		s.Observe(Usage{Provider: "codex", Model: "gpt-6.1-sol", SessionID: "codex:c1", AuthID: "codex-a", RequestedAt: c.t, Output: 5})
		s.Observe(Usage{Provider: "codex", Model: "gpt-6.1-sol", SessionID: "codex:c1", AuthID: "codex-a", RequestedAt: c.t, Failed: true, ErrorText: "EOF", Latency: time.Second})
		if r := checkedPick(s, in(b)); r.Reject {
			t.Fatalf("pick %+v", r)
		}
	})
	t.Run("a Gemini pick is the proxy's own, whatever the window", func(t *testing.T) {
		s, _ := newTestState()
		setRecovery(s, 10, 15, 5, 60)
		g := []Candidate{{ID: "gemini-a", Provider: "gemini"}, {ID: "gemini-b", Provider: "gemini"}}
		if r := checkedPick(s, PickInput{Provider: "gemini", Model: "gemini-3-pro", Canonical: "gemini:g1", Candidates: g}); r.Handled || r.Reject {
			t.Fatalf("pick %+v", r)
		}
	})
}

func TestRestTimingIsTheOwners(t *testing.T) {
	t.Run("the interval, the first rest, its doubling to the cap and a success's reset", func(t *testing.T) {
		s, c := twoAccounts(t)
		setRecovery(s, 10, 2, 1, 3)
		attemptEnds(s, c, "claude:s1", "claude-a", 529, "", time.Second, time.Second)
		c.add(2*time.Minute + time.Second)
		attemptEnds(s, c, "claude:s1", "claude-a", 529, "", time.Second, time.Second)
		if resting(s, "claude-a") {
			t.Fatal("rested after moments further apart than the interval")
		}
		c.add(2 * time.Minute)
		attemptEnds(s, c, "claude:s1", "claude-a", 529, "", time.Second, time.Second)
		draft, _, _ := s.CompareDraft(s.Config(), DraftRequest{Provider: "claude", Model: opus, Main: true})
		if draft.Events.Rest.Count != 1 || !draft.Events.Rest.At.Equal(c.t.Add(time.Minute)) {
			t.Fatalf("rest preview %+v", draft.Events)
		}
		if !resting(s, "claude-a") || restLeft(s, "claude-a") != time.Minute {
			t.Fatalf("first rest: %v", restLeft(s, "claude-a"))
		}
		for _, want := range []time.Duration{2, 3, 3} {
			c.add(restLeft(s, "claude-a") + 20*time.Minute)
			attemptEnds(s, c, "claude:s1", "claude-a", 502, "", time.Second, time.Second)
			if !resting(s, "claude-a") || restLeft(s, "claude-a") != want*time.Minute {
				t.Fatalf("rest after a failed trial: %v, want %v", restLeft(s, "claude-a"), want*time.Minute)
			}
		}
		c.add(restLeft(s, "claude-a"))
		s.Observe(Usage{Provider: "claude", Model: opus, SessionID: "claude:s1", AuthID: "claude-a", RequestedAt: c.t, Output: 5})
		attemptEnds(s, c, "claude:s1", "claude-a", 502, "", time.Second, time.Second)
		c.add(time.Minute)
		attemptEnds(s, c, "claude:s1", "claude-a", 502, "", time.Second, time.Second)
		if restLeft(s, "claude-a") != time.Minute {
			t.Fatalf("after a success the first rest is again 1 minute, got %v", restLeft(s, "claude-a"))
		}
	})
	t.Run("a running rest keeps its end; the reduced cap applies to the next one", func(t *testing.T) {
		s, c := twoAccounts(t)
		restOn(s, c, "claude-a") // 5 minutes, as shipped
		end := s.creds["claude-a"].health.until
		setRecovery(s, 10, 15, 1, 2)
		c.add(time.Minute)
		attemptEnds(s, c, "claude:s1", "claude-a", 529, "", time.Second, time.Second) // during the rest
		if v := s.Build().Providers["claude"].Credentials; !s.creds["claude-a"].health.until.Equal(end) || len(v) == 0 {
			t.Fatalf("the rest ends %v, set to end %v", s.creds["claude-a"].health.until, end)
		}
		if d := s.Explain(PickInput{Provider: "claude", Model: opus, Canonical: "claude:new", Candidates: []Candidate{credA}}); d.Rows[0].ReasonCode != RankResting ||
			d.Rows[0].Params["until"] != end.UTC().Format(time.RFC3339) || !d.RetryAt.Equal(end) {
			t.Fatalf("decision %+v", d.Rows[0])
		}
		c.t = end.Add(time.Second)
		attemptEnds(s, c, "claude:s1", "claude-a", 502, "", time.Second, time.Second)
		if restLeft(s, "claude-a") != 2*time.Minute {
			t.Fatalf("trial rest %v, want the new cap of 2 minutes", restLeft(s, "claude-a"))
		}
	})
	t.Run("an interval keeps the length it began with", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			before, after int
			rests         bool
		}{
			{"shortened after the first moment", 15, 1, true},
			{"lengthened after the first moment", 1, 15, false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				s, c := twoAccounts(t)
				setRecovery(s, 10, tc.before, 5, 60)
				attemptEnds(s, c, "claude:s1", "claude-a", 529, "", time.Second, time.Second)
				setRecovery(s, 10, tc.after, 5, 60)
				c.add(10 * time.Minute)
				attemptEnds(s, c, "claude:s1", "claude-a", 529, "", time.Second, time.Second)
				if resting(s, "claude-a") != tc.rests {
					t.Fatalf("resting %v", resting(s, "claude-a"))
				}
				if !tc.rests {
					// The second moment opened an interval of the new length.
					c.add(14 * time.Minute)
					attemptEnds(s, c, "claude:s1", "claude-a", 529, "", time.Second, time.Second)
					if !resting(s, "claude-a") {
						t.Fatal("a third moment inside the new interval did not rest it")
					}
				}
			})
		}
	})
	t.Run("ten-second grouping and the subsecond exemption hold at the shortest settings", func(t *testing.T) {
		s, c := twoAccounts(t)
		setRecovery(s, 0, 1, 1, 1)
		for _, sess := range []string{"claude:s1", "claude:s2"} {
			attemptEnds(s, c, sess, "claude-a", 529, "", time.Second, time.Second)
			c.add(5 * time.Second)
		}
		for range 3 {
			attemptEnds(s, c, "claude:s1", "claude-a", 0, "dial tcp: connect: connection refused", 300*time.Millisecond, 0)
			c.add(15 * time.Second)
		}
		if resting(s, "claude-a") || s.creds["claude-a"].health.moments != 1 {
			t.Fatalf("moments %d", s.creds["claude-a"].health.moments)
		}
	})
	t.Run("what is not the account's own health never rests it, at the shortest settings", func(t *testing.T) {
		for _, f := range []struct {
			name   string
			status int
			text   string
			wait   time.Duration
		}{
			{"a client cancel", 499, "context canceled", 45 * time.Second},
			{"a short rate limit", 429, `{"type":"error","error":{"type":"rate_limit_error","message":"rate limited"}}`, time.Second},
			{"a fast-mode entitlement", 429, `{"type":"error","error":{"type":"rate_limit_error","message":"Usage credits are required for fast mode."}}`, time.Second},
			{"a sign-in refusal", 401, "", time.Second},
			{"a forbidden account", 403, `{"error":{"message":"permission denied"}}`, time.Second},
		} {
			t.Run(f.name, func(t *testing.T) {
				s, c := twoAccounts(t)
				setRecovery(s, 0, 60, 1, 1)
				for range 3 {
					c.add(time.Minute)
					attemptEnds(s, c, "claude:s2", "claude-a", f.status, f.text, f.wait, time.Second)
				}
				if resting(s, "claude-a") || s.creds["claude-a"].health.moments != 0 {
					t.Fatalf("moments %d", s.creds["claude-a"].health.moments)
				}
			})
		}
		t.Run("quota", func(t *testing.T) {
			s, c := twoAccounts(t)
			setRecovery(s, 0, 60, 1, 1)
			setQuota(s, c, "claude-a", 0, 0, 24*time.Hour)
			for range 3 {
				c.add(time.Minute)
				attemptEnds(s, c, "claude:s2", "claude-a", 429, "", time.Second, time.Second)
			}
			if s.creds["claude-a"].health.moments != 0 {
				t.Fatalf("moments %d", s.creds["claude-a"].health.moments)
			}
		})
	})
}
