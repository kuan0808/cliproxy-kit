package core

import (
	"strconv"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

func TestIdentifyOnlyAfterMainSuccessWithoutRules(t *testing.T) {
	s := New("discover", time.Now)
	s.Intercept(InterceptInput{TraceID: "first", RequestID: "r", Identity: mainTurn("caller"), Format: "claude", Session: "s1", Model: xOpus, RequestedModel: xOpus, Tools: 1})
	read := func() OwnedDoc { return s.Owned("claude:s1", clientID("owner"), "caller", nil) }
	if len(s.Selectors()) != 0 || read().Session != nil {
		t.Fatal("before success")
	}
	s.Observe(Usage{TraceID: "first", RequestID: "r/a", Provider: "claude", SessionID: "claude:s1", Model: xOpus, AuthID: "a", Scope: "caller", ClientKey: "owner", RequestedAt: time.Now()})
	v := read().Session
	b := s.Band("s1", xOpus, clientID("owner"), "caller", nil).Sessions["s1"]
	if v == nil || v.ExtraOffer == nil || b.ExtraOffer == nil || len(s.Selectors()) != 1 || v.ExtraOffer.Selector != s.Selectors()[0].Selector || b.ExtraOffer.Selector != v.ExtraOffer.Selector || len(v.ExtraOffer.Targets) > 0 {
		t.Fatal("owner cannot identify this client")
	}
}

func TestOwnedPreferenceHistory(t *testing.T) {
	f, press := manualFixture(t)
	read := func(c *OwnedCommand) OwnedDoc { return f.s.Owned("claude:s1", clientID("test-owner"), xScope, c) }
	doc := read(nil)
	cmd := OwnedCommand{CommandID: "first", Action: ExtraUsageAction, Session: "claude:s1", BootID: doc.BootID, Generation: press.Generation, Account: press.AuthID, Model: xOpus}
	for i, change := range []func(*OwnedCommand){
		func(c *OwnedCommand) { c.Session = "claude:other" },
		func(c *OwnedCommand) { c.Model = xSonnet },
		func(c *OwnedCommand) { c.BootID = "past" },
	} {
		bad := cmd
		bad.CommandID += strconv.Itoa(i)
		change(&bad)
		if got := read(&bad); got.Ack.Status != "rejected" || got.Session.ExtraChoice != nil {
			t.Fatal("accepted stale command")
		}
	}
	cmd.CommandID = "valid"
	got := read(&cmd)
	if got.Ack.Status != "applied" || got.Session.AuthID != opaqueID("b") || got.Session.ExtraChoice.Status != "pending" || got.Ack.Account != press.AuthID {
		t.Fatalf("not reserved: %+v", got.Ack)
	}
	cancel := cmd
	cancel.Action = CancelPreference
	cancel.ChoiceID = cmd.CommandID
	cancel.CommandID = "cancel"
	newer := press
	newer.CommandID = "second"
	f.press(newer)
	if read(&cancel).Ack.Status != "rejected" || read(&cmd).Ack.At != got.Ack.At || read(nil).Session.ExtraChoice.CommandID != "second" {
		t.Fatal("replay replaced a new choice")
	}
	cancel.CommandID = "latest"
	cancel.ChoiceID = "second"
	if read(&cancel).Ack.Status != "applied" || read(&cancel).Ack.Status != "applied" || f.band(nil).Sessions["s1"].ExtraChoice.ReasonCode != "cancelled" {
		t.Fatal("cancel failed")
	}
	d, _ := f.turn(abc, stateless)
	f.want(d, xb.ID, ExtraUsageUnavailable, "")
}

func TestPreferenceUsesOnlyServingSeatsAndFreshExhaustion(t *testing.T) {
	f, cmd := manualFixture(t)
	f.s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{xSonnet}}, {ID: "b", Provider: "claude", Models: []string{xOpus}}, {ID: "c", Provider: "claude", Models: []string{xOpus}}})
	cfg := f.s.Config()
	cfg.IdlePollMinutes = 60
	cfg.ClaudeExtraUsage[0].Automatic = true
	f.s.SetConfig(cfg)
	f.pass(51*time.Minute, map[string]float64{"a": 10})
	if len(f.band(nil).Sessions["s1"].ExtraOffer.Targets) != 1 {
		t.Fatal("unrelated account blocked offer")
	}
	f.c.add(17 * time.Minute)
	f.press(cmd)
	f.c.add(9 * time.Minute)
	f.read("c")
	d, _ := f.turn([]Candidate{xb, xc}, stateless)
	if d.ExtraUsagePermission != ExtraUsageUnavailable || f.band(nil).Sessions["s1"].ExtraChoice.ReasonCode != "included_unknown" {
		t.Fatal("extended idle interval granted permission")
	}
}

func TestPreferencePrecedesActiveAutomaticReplacement(t *testing.T) {
	f := newExtraFix(t, 10, 100, 100)
	f.s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{xSonnet}}, {ID: "b", Provider: "claude", Models: []string{xOpus}}, {ID: "c", Provider: "claude", Models: []string{xOpus}}})
	cfg := f.s.Config()
	cfg.ReplacementOrder = map[string][]policy.Target{"claude:" + xOpus: {auto(xSonnet)}}
	f.s.SetConfig(cfg)
	route := RouteInput{Session: "s1", Identity: mainTurn(xScope), RequestedModel: xOpus, Available: []string{"claude"}, Facts: RequestFacts{Mode: ModeStandard}}
	if got := f.s.Route(route); got.Model != xSonnet {
		t.Fatalf("initial route %+v", got)
	}
	_, id := f.turn([]Candidate{xa}, func(ii *InterceptInput, pi *PickInput) { ii.Thread = ""; ii.Model = xSonnet; pi.Model = xSonnet })
	f.success(id, "a", xSonnet)
	rule := f.rule("c", xOpus)
	rule.Manual = true
	rule.Automatic = false
	cfg.ClaudeExtraUsage = []policy.PayerRule{rule}
	f.s.SetConfig(cfg)
	doc := f.band(nil)
	v := doc.Sessions["s1"]
	if v.Route == nil || !v.Route.Auto || len(v.ExtraOffer.Targets) != 1 {
		t.Fatalf("missing original model choice: %+v", v.ExtraOffer)
	}
	f.press(Command{Session: "s1", Action: ExtraUsageAction, Model: xOpus, AuthID: opaqueID("c"), BootID: doc.BootID, Generation: v.Generation, CommandID: "once"})
	if got := f.s.Route(route); got.Handled {
		t.Fatal("automatic route beat reservation")
	}
	d, _ := f.turn([]Candidate{xb, xc}, stateless)
	f.want(d, "c", ExtraUsageManual, "")
	if got := f.s.Route(route); got.Model != xSonnet {
		t.Fatal("reservation changed later route")
	}
	// The yielded turn ran on the original literal, which stays the one to reserve.
	doc = f.band(nil)
	v = doc.Sessions["s1"]
	if v.ExtraOffer.ReasonCode != "conditional" || v.ExtraOffer.Model != xOpus || len(v.ExtraOffer.Targets) != 1 {
		t.Fatalf("yielded turn left no original model choice: %+v", v.ExtraOffer)
	}
	f.press(Command{Session: "s1", Action: ExtraUsageAction, Model: xOpus, AuthID: opaqueID("c"), BootID: doc.BootID, Generation: v.Generation, CommandID: "again"})
}

// An automatic payer rule never takes an established automatic route's turns back to the
// used-up model: the route keeps serving on included quota, turn after turn.
func TestActiveAutomaticReplacementKeepsItsRouteOverAutomaticPayer(t *testing.T) {
	f := newExtraFix(t, 10, 100, 100)
	f.s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{xSonnet}}, {ID: "b", Provider: "claude", Models: []string{xOpus}}, {ID: "c", Provider: "claude", Models: []string{xOpus}}})
	cfg := f.s.Config()
	cfg.ReplacementOrder = map[string][]policy.Target{"claude:" + xOpus: {auto(xSonnet)}}
	f.s.SetConfig(cfg)
	route := RouteInput{Session: "s1", Identity: mainTurn(xScope), RequestedModel: xOpus, Available: []string{"claude"}, Facts: RequestFacts{Mode: ModeStandard}}
	sonnet := func(ii *InterceptInput, pi *PickInput) { ii.Thread = ""; ii.Model = xSonnet; pi.Model = xSonnet }
	if got := f.s.Route(route); got.Model != xSonnet {
		t.Fatalf("initial route %+v", got)
	}
	_, id := f.turn([]Candidate{xa}, sonnet)
	f.success(id, "a", xSonnet)
	cfg.ClaudeExtraUsage = []policy.PayerRule{f.rule("c", xOpus)}
	f.s.SetConfig(cfg)
	note := f.band(nil).Sessions["s1"].RouteNote
	for i := 0; i < 3; i++ {
		if got := f.s.Route(route); got.Model != xSonnet {
			t.Fatalf("turn %d: automatic payer took the route's turn: %+v", i, got)
		}
		d, id := f.turn([]Candidate{xa}, sonnet)
		if d.AuthID != "a" || d.ExtraUsagePermission == ExtraUsageAutomatic || d.ExtraUsagePermission == ExtraUsageManual {
			t.Fatalf("turn %d: routed turn drew on extra usage: %+v", i, d)
		}
		f.success(id, "a", xSonnet)
		v := f.band(nil).Sessions["s1"]
		if v.Route == nil || v.Route.Model != xSonnet || v.RouteNote != note {
			t.Fatalf("turn %d: route %+v, note %q, want %q", i, v.Route, v.RouteNote, note)
		}
	}
}

// Exercise both possible winners at the reservation boundary. The command
// that loses cannot affect a retry, even after other submissions.
func TestOwnedCancelAtReservation(t *testing.T) {
	for _, first := range []bool{true, false} {
		f, cmd := manualFixture(t)
		original := f.press(cmd)
		f.c.add(time.Minute)
		cancel := OwnedCommand{CommandID: "stop", Action: CancelPreference, Session: "claude:s1", BootID: cmd.BootID, Generation: cmd.Generation, Account: cmd.AuthID, Model: xOpus, ChoiceID: cmd.CommandID}
		send := func(c OwnedCommand) *OwnedAck {
			return f.s.Owned("claude:s1", clientID("test-owner"), xScope, &c).Ack
		}
		for i := 0; i < 35; i++ {
			wrong := cancel
			wrong.CommandID = strconv.Itoa(i)
			wrong.ChoiceID = "old"
			if send(wrong).Status != "rejected" {
				t.Fatal("cancelled the wrong choice")
			}
		}
		if f.press(cmd).ExpiresAt != original.ExpiresAt {
			t.Fatal("replay renewed the reservation")
		}
		if first && send(cancel).Status != "applied" {
			t.Fatal("early cancel lost")
		}
		f.s.Intercept(InterceptInput{Session: "s1", Format: "claude", Model: xOpus, RequestedModel: xOpus, Tools: 1, Identity: mainTurn(xScope), RequestID: "race", Facts: RequestFacts{Mode: ModeStandard}})
		if !first && send(cancel).Status != "rejected" {
			t.Fatal("late cancel won")
		}
		pi := PickInput{Provider: "claude", Model: xOpus, Canonical: "claude:s1", Candidates: abc, RequestID: "race", Scope: xScope}
		want, reason := xc.ID, "claimed"
		if first {
			want, reason = xb.ID, "cancelled"
		}
		if checkedPick(f.s, pi).AuthID != want || f.band(nil).Sessions["s1"].ExtraChoice.ReasonCode != reason {
			t.Fatal("wrong first pick")
		}
		if f.s.Explain(pi).ExtraUsagePermission == ExtraUsageManual {
			t.Fatal("retry inherited authority")
		}
	}
}

func TestOwnedSwitchHasNoPayerAuthority(t *testing.T) {
	f, cmd := manualFixture(t)
	move := OwnedCommand{CommandID: "switch", Action: "switch", Account: cmd.AuthID, Generation: cmd.Generation}
	apply := func() OwnedDoc { return f.s.Owned("claude:s1", clientID("test-owner"), xScope, &move) }
	if got := apply(); got.Ack.Status != "rejected" || got.Session.ExtraChoice != nil {
		t.Fatal("Switch selected an exhausted payer")
	}
	f.pass(51*time.Minute, map[string]float64{xc.ID: 10})
	move.CommandID = "available"
	if got := apply(); got.Ack.Status != "applied" || got.Session.ExtraChoice != nil {
		t.Fatal("Switch did not move independently")
	}
	f.set(xc.ID, 100, proven())
	d, _ := f.turn(abc, stateless)
	if d.ExtraUsagePermission != ExtraUsageUnavailable || f.band(nil).Sessions["s1"].ExtraChoice != nil {
		t.Fatal("Switch granted authority")
	}
}
