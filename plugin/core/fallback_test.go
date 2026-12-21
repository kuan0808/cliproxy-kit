package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

const fable = "claude-fable-5-2"

// fableSetup is two Claude accounts with their week half used, beside a Codex one, and a session s1
// asking for Fable; fableLeft sets what is left of each account's own Fable week.
func fableSetup(t *testing.T, cfg Config) (*State, *clock, RouteInput) {
	t.Helper()
	s, c := newTestState()
	s.UpdateInventory(inventory)
	s.SetConfig(cfg)
	s.UpdateRegistry(registered(fable, opus, sonnet, "claude-haiku-4-5"))
	for _, id := range []string{"claude-a", "claude-b"} {
		weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
	}
	return s, c, RouteInput{Session: "s1", RequestedModel: fable, BodyBytes: 30000, Available: []string{"claude", "codex"}, Identity: mainTurn("scope-a")}
}

func fableLeft(s *State, c *clock, id string, left float64) {
	s.MergeWindows(id, "claude", []Window{{Kind: "7d_fable", Remaining: left, ResetAt: c.t.Add(3 * 24 * time.Hour), ObservedAt: c.t}})
}

func routeOf(s *State) *Route { return s.Build().Sessions["s1"].Route }

// An automatic route becomes visible only after the correlated main success.
func completeRoute(s *State, in RouteInput, model string) {
	trace := "served-" + in.RequestedModel
	s.Intercept(InterceptInput{Session: in.Session, TraceID: trace, Format: "claude",
		RequestedModel: in.RequestedModel, Model: model, Tools: 1, Identity: in.Identity})
	servedAs(s, trace, "sk-a", in.Identity.Scope, model, false)
}

func TestAttemptedRouteReadsAlwaysFinalize(t *testing.T) {
	const target = "claude-opus-5-5"
	for _, inventoryFirst := range []bool{false, true} {
		t.Run(fmt.Sprintf("inventoryFirst=%t", inventoryFirst), func(t *testing.T) {
			s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto(target)}}})
			for _, id := range []string{"claude-a", "claude-b"} {
				fableLeft(s, c, id, 0)
			}
			initial := s.Route(in)
			if !initial.Handled {
				t.Fatalf("initial route = %+v", initial)
			}
			completeRoute(s, in, opus)
			c.add(61 * time.Minute)
			if inventoryFirst {
				weeklyOnly(s, c, "claude-a", 0.5, 7*24*time.Hour)
				fableLeft(s, c, "claude-a", 1)
				if d := s.Route(in); !d.Recheck || d.Refresh {
					t.Fatalf("first read = %+v, want inventory", d)
				}
				list := append([]CredInfo{}, inventory...)
				list[0].Disabled = true
				list = append(list, CredInfo{ID: "new-account", Provider: "claude"})
				s.UpdateInventory(list)
				in.InventoryRead = "done"
				if d := s.Route(in); !d.Refresh || d.Recheck {
					t.Fatalf("second read = %+v, want quota", d)
				}
				in.QuotaRead = "failed"
			} else {
				if d := s.Route(in); !d.Refresh || d.Recheck {
					t.Fatalf("first read = %+v, want quota", d)
				}
				weeklyOnly(s, c, "claude-a", 0.5, 7*24*time.Hour)
				fableLeft(s, c, "claude-a", 1)
				in.QuotaRead = "done"
				if d := s.Route(in); !d.Recheck || d.Refresh {
					t.Fatalf("second read = %+v, want inventory", d)
				}
				in.InventoryRead = "failed"
			}
			if d := s.Route(in); !d.Handled || d.Refresh || d.Recheck || d.Provider != initial.Provider || d.Model != initial.Model {
				t.Fatalf("attempted reads left an unfinished route: %+v", d)
			}
			if r := routeOf(s); r == nil || !r.At.Equal(c.t) {
				t.Fatalf("kept route did not advance: %+v", r)
			}
			if d := s.Intercept(InterceptInput{Session: "s1", RequestedModel: fable, Model: initial.Model}); d.Terminate {
				t.Fatalf("kept route stopped the whole-history request: %+v", d)
			}
		})
	}
}

func TestIdleAutomaticRoutesRefreshUnknownQuota(t *testing.T) {
	const target = "claude-opus-5-5"
	for _, recovered := range []bool{true, false} {
		t.Run(fmt.Sprintf("recovered=%t", recovered), func(t *testing.T) {
			s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto(target)}}})
			fableLeft(s, c, "claude-a", 0)
			fableLeft(s, c, "claude-b", 0)
			if d := s.Route(in); !d.Handled || d.Refresh {
				t.Fatalf("initial fallback = %+v", d)
			}
			completeRoute(s, in, opus)
			c.add(10 * time.Minute)
			if d := s.Route(in); !d.Handled || d.Refresh {
				t.Fatalf("an ordinary turn requested polling: %+v", d)
			}
			at := routeOf(s).At
			c.add(61 * time.Minute)
			if d := s.Route(in); d.Handled || !d.Refresh {
				t.Fatalf("stale quota after rest = %+v", d)
			}
			if r := routeOf(s); r == nil || !r.At.Equal(at) {
				t.Fatalf("route finalized before reading quota: %+v", r)
			}
			left := 0.0
			if recovered {
				left = 1
			}
			for _, id := range []string{"claude-a", "claude-b"} {
				weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
				fableLeft(s, c, id, left)
			}
			in.QuotaRead = "done"
			s.UpdateInventory(inventory)
			d := s.Route(in)
			if d.Refresh || d.Handled == recovered {
				t.Fatalf("after refreshed quota, recovered=%t: %+v", recovered, d)
			}
			if r := routeOf(s); recovered && r != nil || !recovered && (r == nil || !r.At.Equal(c.t)) {
				t.Fatalf("route after refreshed quota = %+v", r)
			}
		})
	}
}

// An automatic route ends by itself only when that costs nothing: what it stood in for can serve
// again and the session has rested past its cache. Until then it stays, and `back` ends it.
func TestAnAutomaticRouteEndsOnceItCostsNothing(t *testing.T) {
	s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-opus-5-5")}}})
	fableLeft(s, c, "claude-a", 0)
	fableLeft(s, c, "claude-b", 0)
	if d := s.Route(in); !d.Handled {
		t.Fatalf("setup route = %+v", d)
	}
	completeRoute(s, in, opus)
	fresh := func() {
		s.UpdateInventory(inventory)
		for _, id := range []string{"claude-a", "claude-b"} {
			weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
			s.MergeWindows(id, "claude", []Window{{Kind: "7d_fable", Remaining: 1, ResetAt: c.t.Add(7 * 24 * time.Hour), ObservedAt: c.t}})
		}
	}
	c.add(10 * time.Minute)
	fresh()
	if d := s.Route(in); !d.Handled || d.Model != "claude-opus-5-5" {
		t.Fatalf("the route ended while the fallback's cache was warm: %+v", d)
	}
	c.add(61 * time.Minute)
	fresh()
	if d := s.Route(in); d.Handled || routeOf(s) != nil {
		t.Fatalf("after an hour's rest with Fable back: %+v route %+v", d, routeOf(s))
	}
}

// The policy's return_after_idle_hours sets that rest: a route stays a second short of it, ends at
// it, and at zero never ends by resting.
func TestThePolicyTimesTheAutomaticRoutesReturn(t *testing.T) {
	for _, tc := range []struct {
		hours int
		rest  time.Duration
		ended bool
	}{
		{2, 2*time.Hour - time.Second, false},
		{2, 2 * time.Hour, true},
		{0, 23 * time.Hour, false},
	} {
		s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-opus-5-5")}},
			Switching: &policy.Switching{RefillSoonMinutes: 30, MoveAfterIdleHours: 1, ReturnAfterIdleHours: tc.hours}})
		claude := []string{inventory[0].ID, inventory[1].ID} // the shared inventory's Claude accounts
		for _, id := range claude {
			fableLeft(s, c, id, 0)
		}
		if d := s.Route(in); !d.Handled {
			t.Fatalf("setup route = %+v", d)
		}
		completeRoute(s, in, opus)
		c.add(tc.rest - time.Second)
		side := in
		side.Identity.Purpose = PurposeSide
		s.Route(side)
		s.SetConfig(s.Config())
		c.add(time.Second)
		s.UpdateInventory(inventory)
		for _, id := range claude {
			weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
			s.MergeWindows(id, "claude", []Window{{Kind: "7d_fable", Remaining: 1, ResetAt: c.t.Add(7 * 24 * time.Hour), ObservedAt: c.t}})
		}
		want := opus
		if tc.ended {
			want = fable
		}
		sim, _, _ := s.CompareDraft(s.Config(), DraftRequest{Provider: "claude", Model: fable, Session: "s1", Main: true})
		if sim.Decision.Model != want || s.LiveLedger("claude", fable, "s1").Preview.Model != want {
			t.Errorf("preview %s want %s", sim.Decision.Model, want)
		}
		if d := s.Route(in); d.Handled == tc.ended || (routeOf(s) == nil) != tc.ended {
			t.Errorf("return after %dh, rested %s: %+v route %+v", tc.hours, tc.rest, d, routeOf(s))
		}
	}
}

func TestAutomaticRouteChangesWaitForFreshInventory(t *testing.T) {
	const target = "claude-opus-5-5"
	for _, replace := range []bool{false, true} {
		t.Run(fmt.Sprintf("replace=%t", replace), func(t *testing.T) {
			s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto(target)}}})
			for _, id := range []string{"claude-a", "claude-b"} {
				fableLeft(s, c, id, 0)
			}
			if d := s.Route(in); !d.Handled {
				t.Fatalf("initial route = %+v", d)
			}
			completeRoute(s, in, opus)
			before := *routeOf(s)
			c.add(time.Minute)
			if !replace {
				c.add(time.Hour)
			}
			for _, id := range []string{"claude-a", "claude-b"} {
				weeklyOnly(s, c, id, 0.5, 3*24*time.Hour)
				left := 0.0
				if !replace && id == "claude-a" {
					left = 1
				}
				fableLeft(s, c, id, left)
				if replace {
					s.MergeWindows(id, "claude", []Window{{Kind: "7d_opus", Remaining: 0, ObservedAt: c.t}})
				}
			}
			list := append([]CredInfo{}, inventory...)
			if replace {
				list = append(list, CredInfo{ID: "new-account", Provider: before.Provider})
			} else {
				list[0].Disabled = true
			}
			if d := s.Route(in); !d.Recheck || d.Handled || d.Refresh {
				t.Fatalf("stale inventory did not stop route change: %+v", d)
			}
			if r := routeOf(s); r == nil || *r != before {
				t.Fatalf("route changed before inventory was read: %+v", r)
			}
			s.UpdateInventory(list)
			if d := s.Route(in); !d.Handled || d.Recheck || d.Refresh || d.Model != before.Model || d.Provider != before.Provider {
				t.Fatalf("fresh inventory did not preserve the working route: %+v", d)
			}
		})
	}
}

// A route the router keeps because a read failed is the one Intercept sends: its target used up
// meanwhile does not stop the turn as a replacement that changed.
func TestInterceptKeepsARouteHeldOnAFailedRead(t *testing.T) {
	for _, read := range []string{"inventory", "quota"} {
		t.Run(read, func(t *testing.T) {
			s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto(opus)}}})
			for _, id := range []string{"claude-a", "claude-b"} {
				fableLeft(s, c, id, 0)
			}
			if d := s.Route(in); !d.Handled || d.Model != opus {
				t.Fatalf("initial route = %+v", d)
			}
			completeRoute(s, in, opus)
			c.add(time.Minute)
			for _, id := range []string{"claude-a", "claude-b"} {
				s.MergeWindows(id, "claude", []Window{{Kind: "7d_opus", Remaining: 0, ResetAt: c.t.Add(24 * time.Hour), ObservedAt: c.t}})
			}
			if read == "inventory" {
				if d := s.Route(in); !d.Recheck || d.Handled {
					t.Fatalf("stale inventory = %+v, want a recheck", d)
				}
				in.InventoryRead = "failed"
			} else {
				s.UpdateInventory(inventory)
				in.QuotaRead = "failed"
			}
			if d := s.Route(in); !d.Handled || d.Model != opus {
				t.Fatalf("route after a failed %s read = %+v", read, d)
			}
			d := s.Intercept(InterceptInput{Session: in.Session, Format: "claude", RequestedModel: fable, Model: opus, Tools: 1, Identity: in.Identity})
			if d.Terminate {
				t.Fatalf("Intercept stopped the turn the router sent to %s: %+v", opus, d)
			}
		})
	}
}

// A refusal names the limit that refused it, when no window of its own does.
func TestARefusalNamesTheWindowThatIsUsedUp(t *testing.T) {
	now := time.Date(2026, 11, 10, 0, 0, 0, 0, time.UTC)
	h := http.Header{}
	h.Set("anthropic-ratelimit-unified-7d-utilization", "0.4")
	h.Set("anthropic-ratelimit-unified-7d-reset", "1794744000")
	h.Set("anthropic-ratelimit-unified-status", "rejected")
	h.Set("anthropic-ratelimit-unified-representative-claim", "seven_day_overage_included")
	h.Set("anthropic-ratelimit-unified-reset", "1794700000")
	got := map[string]string{}
	ws, _ := readHeaders("claude", h, now)
	for _, w := range ws {
		got[w.Kind] = fmt.Sprintf("%.1f@%d", w.Remaining, w.ResetAt.Unix())
	}
	if len(got) != 2 || got["7d"] != "0.6@1794744000" || got["7d_fable"] != "0.0@1794700000" {
		t.Fatalf("windows = %v", got)
	}
	h.Set("anthropic-ratelimit-unified-status", "allowed")
	if ws, _ := readHeaders("claude", h, now); len(ws) != 1 {
		t.Fatalf("an answered request named a used-up window: %+v", ws)
	}
}

// The snapshot says which sessions run a fallback, for the ledger, and shows a model's route only
// while the session still asks for that model.
func TestTheSnapshotTellsWhoRunsAFallback(t *testing.T) {
	s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-opus-5-5")}}})
	fableLeft(s, c, "claude-a", 0)
	fableLeft(s, c, "claude-b", 0)
	s.Route(in)
	completeRoute(s, in, opus)
	snap := s.Build()
	if got := fmt.Sprintf("%+v", snap.Providers["claude"].Fallbacks); got != "[{From:claude-fable-5-2 Model:claude-opus-5-5 Sessions:1}]" {
		t.Fatalf("fallbacks = %s", got)
	}
	if v := snap.Sessions["s1"]; v.Model != "claude-opus-5-5" || v.Route == nil {
		t.Fatalf("the session's next turn = %s, route %+v", v.Model, v.Route)
	}
	// The reader picks Sonnet with /model: its turns run as asked, and nothing says fallback.
	sonnet := in
	sonnet.RequestedModel = "claude-sonnet-5-5"
	s.Route(sonnet)
	snap = s.Build()
	if v := snap.Sessions["s1"]; v.Model != "claude-sonnet-5-5" || v.Route != nil || len(snap.Providers["claude"].Fallbacks) != 0 {
		t.Fatalf("after /model sonnet: next turn %s, route %+v, fallbacks %+v", v.Model, v.Route, snap.Providers["claude"].Fallbacks)
	}
}

func TestBandOmitsManagementFallbackActivityAcrossClientKeys(t *testing.T) {
	s, c, in := fableSetup(t, Config{ReplacementOrder: map[string][]policy.Target{"claude:claude-fable*": {auto("claude-opus-5-5")}}})
	s.Observe(Usage{Provider: "claude", Model: fable, SessionID: "claude:s1", AuthID: "claude-a", RequestedAt: c.t, ClientKey: "sk-a", Scope: in.Identity.Scope})
	s.Observe(Usage{Provider: "claude", Model: "claude-opus-5-5", SessionID: "claude:s2", AuthID: "claude-b", RequestedAt: c.t, ClientKey: "sk-b"})
	fableLeft(s, c, "claude-a", 0)
	fableLeft(s, c, "claude-b", 0)
	if d := s.Route(in); !d.Handled || d.Model != "claude-opus-5-5" {
		t.Fatalf("initial fallback = %+v", d)
	}
	completeRoute(s, in, opus)
	for _, q := range []struct {
		session, key string
		own          bool
	}{
		{"s1", "sk-b", false},
		{"s2", "sk-b", true},
		{"s1", "sk-a", true},
		{"", "sk-b", false},
	} {
		client, ok := s.Client(q.key)
		if !ok {
			t.Fatalf("client key was not accepted: %s", q.key)
		}
		band := s.BuildForBand(q.session, fable, client)
		if q.own {
			if band.Sessions[q.session] == nil {
				t.Fatalf("own session was hidden: %+v", band.Sessions)
			}
			if q.session == "s1" && (band.Sessions["s1"].Route == nil || band.Sessions["s1"].Route.Model != "claude-opus-5-5") {
				t.Fatalf("own route was hidden: %+v", band.Sessions["s1"])
			}
		} else if len(band.Sessions) != 0 {
			t.Fatalf("another client's session was disclosed: %+v", band.Sessions)
		}
		raw, err := json.Marshal(band)
		if err != nil {
			t.Fatal(err)
		}
		var wire struct {
			Providers map[string]map[string]json.RawMessage `json:"providers"`
		}
		if err := json.Unmarshal(raw, &wire); err != nil {
			t.Fatal(err)
		}
		for provider, view := range wire.Providers {
			if _, present := view["fallbacks"]; present {
				t.Fatalf("/band disclosed %s fallback activity to %s: %s", provider, q.key, raw)
			}
		}
	}
	got := s.Build().Providers["claude"].Fallbacks
	if len(got) != 1 || got[0] != (FallbackView{From: fable, Model: "claude-opus-5-5", Sessions: 1}) {
		t.Fatalf("management lost its fallback aggregate: %+v", got)
	}
}
