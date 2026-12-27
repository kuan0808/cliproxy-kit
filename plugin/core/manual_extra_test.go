package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// A verified owner on b, a manual rule for c and all included windows used up.
func manualFixture(t *testing.T) (*extraFix, Command) {
	t.Helper()
	f := newExtraFix(t)
	rule := f.rule(xc.ID, xOpus)
	rule.Automatic, rule.Manual = false, true
	f.rules(rule)
	_, id := f.turn([]Candidate{xb}, stateless)
	f.success(id, xb.ID, xOpus)
	view := f.band(nil)
	g := view.Sessions["s1"].Generation
	if g == nil {
		t.Fatal("owner received no generation")
	}
	return f, Command{Session: "s1", Model: xOpus, AuthID: opaqueID(xc.ID), Action: ExtraUsageAction,
		CommandID: "choice", Generation: g, BootID: view.BootID}
}

func stateless(ii *InterceptInput, pi *PickInput) { ii.Thread = "" }

func (f *extraFix) success(id, auth, model string) {
	f.s.Observe(Usage{RequestID: id + "/" + auth, TraceID: id, Provider: "claude", Model: model, SessionID: "claude:s1",
		AuthID: auth, RequestedAt: f.c.t, Scope: xScope, ClientKey: "test-owner"})
	f.c.add(time.Second)
}

func (f *extraFix) band(cmd *Command) Snapshot {
	return f.s.Band("s1", xOpus, clientID("test-owner"), xScope, cmd)
}

func (f *extraFix) press(cmd Command) Ack {
	f.t.Helper()
	a := f.band(&cmd).Acks
	if len(a) == 0 || a[len(a)-1].Status != "applied" {
		f.t.Fatalf("press: %+v", a)
	}
	return a[len(a)-1]
}

func TestManualDeadlineAndReplay(t *testing.T) {
	f, cmd := manualFixture(t)
	cmd.CreatedAt = f.c.t.Add(time.Hour)
	f.s.TakeCooldownClears()
	f.s.TakeLog()
	a := f.press(cmd)
	if len(f.s.TakeCooldownClears()) != 0 || len(f.s.TakeLog()) != 0 {
		t.Fatal("press issued a clear or recorded a move or attempt")
	}
	if !a.At.Equal(f.c.t) || !a.ExpiresAt.Equal(f.c.t.Add(10*time.Minute)) {
		t.Fatalf("deadline: %+v", a)
	}
	f.c.add(10*time.Minute - time.Nanosecond)
	if c := f.band(nil).Sessions["s1"].ExtraChoice; c == nil || c.Status != "pending" {
		t.Fatalf("before deadline: %+v", c)
	}
	f.c.add(time.Nanosecond)
	if dup := f.press(cmd); dup.At != a.At || dup.ExpiresAt != a.ExpiresAt {
		t.Fatal("duplicate renewed choice")
	}
	if c := f.band(nil).Sessions["s1"].ExtraChoice; c == nil || c.Status != "closed" || c.ReasonCode != "expired" {
		t.Fatalf("at deadline: %+v", c)
	}
	d, _ := f.turn(abc, stateless)
	f.want(d, xb.ID, ExtraUsageUnavailable, "")
}

func TestManualPressInvalidation(t *testing.T) {
	for _, what := range []string{"revoke and restore", "supersede", "same id with another payload", "replay after consumption"} {
		t.Run(what, func(t *testing.T) {
			f, cmd := manualFixture(t)
			a := f.press(cmd)
			switch what {
			case "revoke and restore":
				cfg := f.s.Config()
				f.rules()
				f.s.SetConfig(cfg)
			case "supersede":
				other := cmd
				other.CommandID = "another"
				f.press(other)
				if c := f.band(nil).Sessions["s1"].ExtraChoice; c.CommandID != other.CommandID {
					t.Fatal("new choice missing")
				}
			case "same id with another payload":
				other := cmd
				other.AuthID = opaqueID(xa.ID)
				if got := f.band(&other).Acks[0]; got.Reason != OwnedReused {
					t.Fatalf("reuse: %+v", got)
				}
			case "replay after consumption":
				d, id := f.turn(abc, stateless)
				f.want(d, xc.ID, ExtraUsageManual, "")
				f.success(id, xc.ID, xOpus)
			}
			if dup := f.press(cmd); dup.At != a.At {
				t.Fatal("ack changed")
			}
			if raw, _ := json.Marshal(f.s.Export()); strings.Contains(string(raw), cmd.CommandID) {
				t.Fatal("choice persisted")
			}
			d, _ := f.turn(abc, stateless)
			switch what {
			case "revoke and restore":
				f.want(d, xb.ID, ExtraUsageUnavailable, "")
			case "replay after consumption":
				if d.AuthID != xa.ID || d.ExtraUsagePermission != ExtraUsageUnavailable {
					t.Fatal("replay rearmed preference")
				}
			default:
				f.want(d, xc.ID, ExtraUsageManual, "")
			}
		})
	}
}

// A pick is not proof of service. An old response cannot take its move,
// and a first pick the host cannot join must not pass the choice to a retry.
func TestManualChoiceRequiresCorrelation(t *testing.T) {
	for _, what := range []string{"late success", "wrong scope", "first pick unjoined", "omitted", "shared request", "host no pick", "child", "side", "thread without resend"} {
		t.Run(what, func(t *testing.T) {
			f, cmd := manualFixture(t)
			_, late := f.turn(abc, stateless)
			f.press(cmd)
			in := InterceptInput{Session: "s1", TraceID: "turn", Format: "claude", Model: xOpus, RequestedModel: xOpus, Tools: 1, Identity: mainTurn(xScope), RequestID: "turn", Facts: RequestFacts{Mode: ModeStandard}}
			pi := PickInput{Provider: "claude", Model: xOpus, Canonical: "claude:s1", Candidates: abc, RequestID: in.RequestID, Scope: xScope}
			switch what {
			case "child":
				in.Identity.Purpose = PurposeChild
				pi.Parent, pi.Canonical = pi.Canonical, pi.Canonical+agentMarker+"child"
			case "side":
				in.Identity.Purpose = PurposeSide
				in.Tools = 0
			case "thread without resend":
				in.Thread = "continue"
			}
			stopped := f.s.Intercept(in)
			switch what {
			case "child", "side":
				if checkedPick(f.s, pi).AuthID != xb.ID {
					t.Fatal("claimed by side work")
				}
				d, _ := f.turn(abc, stateless)
				f.want(d, xc.ID, ExtraUsageManual, "")
				return
			case "thread without resend":
				if !stopped.Terminate || stopped.ErrorCode != threadUnsupported {
					t.Fatal("continuation not stopped")
				}
				f.c.add(10 * time.Minute)
				if f.band(nil).Sessions["s1"].ExtraChoice.ReasonCode != "expired" {
					t.Fatal("no expiry")
				}
				return
			case "host no pick":
				d, _ := f.turn(abc, stateless)
				f.want(d, xb.ID, ExtraUsageUnavailable, "")
				return
			case "shared request":
				f.s.Intercept(in)
			case "first pick unjoined":
				pi.RequestID = ""
			case "omitted":
				pi.Candidates = []Candidate{xa, xb}
			case "late success", "wrong scope":
				if checkedPick(f.s, pi).AuthID != xc.ID {
					t.Fatal("choice missed")
				}
				if what == "late success" {
					f.success(late, xa.ID, xOpus)
				} else {
					f.s.Observe(Usage{RequestID: "other", TraceID: "turn", Provider: "claude", Model: xOpus, SessionID: pi.Canonical, AuthID: xc.ID, RequestedAt: f.c.t, Scope: "another", ClientKey: "another"})
				}
				if got := f.s.Build().Sessions["s1"]; got.LastSwitch != nil || got.AuthID != xb.ID {
					t.Fatal("unrelated success committed the move")
				}
				// Another caller's success also makes the conversation contested: its first owner reads it no more.
				if own := f.band(nil).Sessions["s1"]; (own == nil) != (what == "wrong scope") {
					t.Fatalf("owner reads %+v after %s", own, what)
				}
				return
			}
			if checkedPick(f.s, pi).AuthID != xb.ID {
				t.Fatal("unavailable target chosen")
			}
			pi.RequestID, pi.Candidates = in.RequestID, abc
			if checkedPick(f.s, pi).AuthID != xb.ID {
				t.Fatal("retry inherited choice")
			}
		})
	}
}

func manualPlaced(t *testing.T) (*extraFix, Command) {
	t.Helper()
	f, cmd := manualFixture(t)
	f.press(cmd)
	d, id := f.turn(abc, stateless)
	f.want(d, xc.ID, ExtraUsageManual, "")
	f.success(id, xc.ID, xOpus)
	view := f.band(nil).Sessions["s1"]
	if view.LastSwitch == nil || view.LastSwitch.To != cmd.AuthID || view.LastSwitch.Kind != MoveUser {
		t.Fatal("manual move missing")
	}
	cmd.CommandID, cmd.Generation = "again", view.Generation
	return f, cmd
}

// A second model can have included quota while the first one's week is
// exhausted. Neither service there nor confirmation for the pair settles a
// later request for the first model alone.
func TestManualOriginRechecksModels(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		advisor, ready, revoked bool
	}{
		{"included turn", false, false, false}, {"ready takes over", false, true, false},
		{"advisor pair", true, false, false}, {"advisor and ready", true, true, true}, {"revoked", false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, _ := manualPlaced(t)
			if tc.revoked {
				f.rules()
			}
			used := map[string]float64{xc.ID: 20}
			if tc.ready {
				used[xa.ID] = 10
			}
			f.pass(51*time.Minute, used)
			opusWeek(f.s, f.c, xc.ID, 0, time.Hour)
			f.s.MergeWindows(xa.ID, "claude", []Window{{Kind: "7d_sonnet", Remaining: 0, ObservedAt: f.c.t, ResetAt: f.c.t.Add(time.Hour)}})
			d, id := f.turn(abc, func(ii *InterceptInput, pi *PickInput) {
				ii.Thread, ii.Model, ii.RequestedModel, pi.Model = "", xSonnet, xSonnet, xSonnet
				if tc.advisor {
					ii.Facts.Advisors = []string{xOpus}
				}
			})
			if d.AuthID != xc.ID || (d.Outcome == OutcomeKeep) == tc.advisor {
				t.Fatalf("second model: %s %s", d.AuthID, d.Outcome)
			}
			f.success(id, xc.ID, xSonnet)
			d, id = f.turn(abc, stateless)
			if d.AuthID != xa.ID || d.ExtraUsagePermission != ExtraUsageUnavailable {
				t.Fatalf("next pick: %s %s", d.AuthID, d.ExtraUsagePermission)
			}
			f.success(id, xa.ID, d.Model)
			if v := f.band(nil).Sessions["s1"]; v.LastSwitch.To != opaqueID(xa.ID) {
				t.Fatal("successful takeover missing")
			}
		})
	}
}

func TestManualOriginWhenIncludedReturns(t *testing.T) {
	for _, what := range []string{"manual only", "automatic", "confirmed", "ready", "reset and exhausted"} {
		t.Run(what, func(t *testing.T) {
			f, cmd := manualPlaced(t)
			if what == "confirmed" {
				d, id := f.turn([]Candidate{xc}, stateless)
				if d.Outcome != OutcomePick || d.AuthID != xc.ID {
					t.Fatal("not chosen afresh")
				}
				f.success(id, xc.ID, xOpus)
			}
			if what == "automatic" {
				r := f.rule(xc.ID, xOpus)
				r.Manual = true
				f.rules(r)
			}
			if what == "reset and exhausted" {
				f.pass(51*time.Minute, map[string]float64{xc.ID: 10})
				d, id := f.turn(abc, stateless)
				if d.AuthID != xc.ID || d.Outcome != OutcomeKeep {
					t.Fatal("did not keep included service")
				}
				f.success(id, xc.ID, xOpus)
				setQuota(f.s, f.c, xc.ID, 0, .8, time.Hour)
				d, _ = f.turn(abc, stateless)
				if d.AuthID != xa.ID {
					t.Fatal("included turn erased origin")
				}
				return
			}
			f.pass(24*time.Minute, nil)
			f.press(cmd)
			f.pass(7*time.Minute, map[string]float64{xa.ID: 10})
			f.c.add(time.Second)
			if what != "ready" {
				setQuota(f.s, f.c, xa.ID, .1, .9, time.Hour)
			}
			d, _ := f.turn(abc, stateless)
			want := xa.ID
			if what == "confirmed" {
				want = xc.ID
			}
			if d.AuthID != want || d.ExtraUsagePermission == ExtraUsageManual || f.band(nil).Sessions["s1"].ExtraChoice.ReasonCode != manualIncluded {
				t.Fatalf("%s %s", d.AuthID, d.ExtraUsagePermission)
			}
		})
	}
}

// All the permission and reading checks are repeated at the claiming pick.
// Rejections cannot leave the command pending for another request.
func TestManualChoiceChecksEvidenceAgain(t *testing.T) {
	for _, what := range []string{"lost login", "rejected reload", "failed read", "disabled", "unmeasurable", "unconfirmed drop", "uncovered fallback", "variant", "other caller", "other model", "expired at pick"} {
		t.Run(what, func(t *testing.T) {
			f, cmd := manualFixture(t)
			f.press(cmd)
			in := InterceptInput{Session: "s1", Format: "claude", Model: xOpus, RequestedModel: xOpus, Tools: 1, Identity: mainTurn(xScope), RequestID: "request", Facts: RequestFacts{Mode: ModeStandard}}
			switch what {
			case "uncovered fallback":
				in.Facts.Fallbacks = []string{xSonnet}
			case "variant":
				in.Facts.Variant = true
			case "other caller":
				in.Identity = mainTurn("second")
			case "other model":
				in.Model, in.RequestedModel = xSonnet, xSonnet
			}
			f.s.Intercept(in)
			switch what {
			case "lost login":
				f.s.SetLoginIdentity(CredInfo{ID: xc.ID, Provider: "claude"}, "", "", false)
			case "rejected reload":
				f.s.RejectConfig(policy.Status{}, &policy.Problem{Code: "invalid_document"}, nil, nil)
			case "failed read":
				f.s.NoteReadAt(xc.ID, "timeout", 0, f.c.t)
			case "disabled":
				f.set(xc.ID, 100, proven("is_enabled=false"))
			case "unmeasurable":
				f.set(xc.ID, 100, proven("monthly_limit=null"))
			case "unconfirmed drop":
				f.set(xa.ID, 10, "")
			case "expired at pick":
				f.c.add(10 * time.Minute)
			}
			pi := PickInput{Provider: "claude", Model: in.Model, Canonical: in.Identity.Root, Candidates: abc, RequestID: in.RequestID, Scope: in.Identity.Scope}
			if r := checkedPick(f.s, pi); r.AuthID != xb.ID {
				t.Fatalf("changed account to %s", r.AuthID)
			}
			if c := f.band(nil).Sessions["s1"].ExtraChoice; c.Status != "closed" || c.ReasonCode == "claimed" {
				t.Fatalf("choice: %+v", c)
			}
		})
	}
}

func TestManualOriginExitsAndSwitches(t *testing.T) {
	for _, what := range []string{"refusal", "hung", "rest", "idle", "same account switch", "switch away and back", "compact"} {
		for _, revoked := range []bool{false, true} {
			t.Run(what+map[bool]string{true: " revoked"}[revoked], func(t *testing.T) {
				f, _ := manualPlaced(t)
				if revoked {
					f.rules()
				}
				fast := func(ii *InterceptInput, pi *PickInput) { ii.Thread = ""; ii.Facts.Mode = ModeFast }
				switch what {
				case "compact":
					d, _ := f.turn(abc, func(ii *InterceptInput, pi *PickInput) { ii.Identity.Purpose = PurposeCompact; ii.Thread = "" })
					if d.AuthID != xc.ID || d.Outcome != OutcomeKeep {
						t.Fatal("compact rechecked")
					}
					return
				case "same account switch", "switch away and back":
					f.pass(51*time.Minute, map[string]float64{xb.ID: 10, xc.ID: 10})
					change := func(target string) {
						a := f.s.Apply(Command{CommandID: target, Session: "s1", Client: clientID("test-owner"), BootID: "boot-1", CreatedAt: f.c.t, Action: "switch", AuthID: target})
						if a.Status != "applied" {
							t.Fatal(a.Reason)
						}
					}
					if what == "switch away and back" {
						change(xb.ID)
					}
					change(xc.ID)
					f.pass(time.Hour, map[string]float64{xa.ID: 10})
					setQuota(f.s, f.c, xc.ID, 0, .9, time.Hour)
					d, _ := f.turn(abc, stateless)
					if (d.AuthID == xc.ID) != (what == "switch away and back") {
						t.Fatalf("after switch: %s", d.AuthID)
					}
					return
				case "idle":
					f.pass(2*time.Hour, map[string]float64{xa.ID: 10})
				default:
					f.pass(31*time.Minute, map[string]float64{xa.ID: 10})
					if what == "refusal" {
						failed(f.s, f.c, xc.ID, "", 429, "rate_limit_error", time.Second, 0)
					} else {
						setQuota(f.s, f.c, xc.ID, .8, .8, time.Hour)
						f.turn(abc, fast)
						f.c.add(time.Minute)
						failed(f.s, f.c, xc.ID, "", 0, "EOF", time.Minute, 0)
						f.turn(abc, fast)
						f.c.add(time.Minute)
						if what == "hung" {
							failed(f.s, f.c, xc.ID, "", 499, "context canceled", time.Minute, 0)
						} else {
							failed(f.s, f.c, xc.ID, "", 0, "EOF", time.Minute, 0)
						}
					}
				}
				d, id := f.turn(abc, fast)
				if d.AuthID != xa.ID || d.ExtraUsagePermission != ExtraUsageUnavailable {
					t.Fatalf("exit: %s %s", d.AuthID, d.Reason)
				}
				f.success(id, xa.ID, xOpus)
				if _, ok := f.s.Export().Bindings["claude|claude:s1"]; !ok {
					t.Fatal("exit did not leave ordinary binding")
				}
			})
		}
	}
}

func TestManualOriginNeverAuthorizesAnotherTurn(t *testing.T) {
	for _, what := range []string{"revoked", "failed reload", "lost identity", "lost association", "second caller", "stale", "deadline", "variant", "alias", "beta", "advisor", "fallback", "other model"} {
		for _, ready := range []bool{false, true} {
			t.Run(what+map[bool]string{true: " with ready peer"}[ready], func(t *testing.T) {
				f, _ := manualPlaced(t)
				if ready {
					f.pass(31*time.Minute, map[string]float64{xa.ID: 20})
				}
				switch what {
				case "revoked":
					f.rules()
				case "failed reload":
					f.s.RejectConfig(policy.Status{}, &policy.Problem{Code: "invalid_document"}, nil, nil)
				case "lost identity":
					f.s.SetLoginIdentity(CredInfo{ID: xc.ID, Provider: "claude"}, "", "", false)
				case "lost association":
					f.s.Import(Persisted{SchemaVersion: SchemaVersion})
				case "stale":
					f.s.NoteReadAt(xc.ID, "timeout", 0, f.c.t.Add(time.Second))
				case "deadline":
					f.c.add(10 * time.Minute)
				}
				d, id := f.turn(abc, func(ii *InterceptInput, pi *PickInput) {
					ii.Thread = ""
					switch what {
					case "second caller":
						ii.Identity.Scope, pi.Scope = "second", "second"
					case "variant":
						ii.Model += "[1m]"
						ii.RequestedModel, pi.Model, ii.Facts.Variant = ii.Model, ii.Model, true
					case "alias":
						ii.RequestedModel = xSonnet
					case "beta":
						ii.Facts.Variant = true
					case "advisor":
						ii.Facts.Advisors = []string{xSonnet}
					case "fallback":
						ii.Facts.Fallbacks = []string{xSonnet}
					case "other model":
						ii.Model, ii.RequestedModel, pi.Model = xSonnet, xSonnet, xSonnet
					}
				})
				if d.AuthID != xa.ID || d.ExtraUsagePermission != ExtraUsageUnavailable || len(d.Rows) != len(abc) {
					t.Fatalf("inherited authority: %s %s", d.AuthID, d.ExtraUsagePermission)
				}
				if what == "alias" || what == "variant" || what == "beta" {
					f.want(d, xa.ID, ExtraUsageUnavailable, ExtraVariant)
				}
				if what == "advisor" || what == "fallback" {
					f.want(d, xa.ID, ExtraUsageUnavailable, ExtraUncovered)
				}
				if what != "second caller" {
					f.success(id, xa.ID, d.Model)
					if v := f.band(nil).Sessions["s1"]; v.LastSwitch.To != opaqueID(xa.ID) {
						t.Fatal("takeover not recorded")
					}
				}
			})
		}
	}
}

// A user route cannot grant a preference for the rewritten model.
func TestManualChoiceOnARoutedSession(t *testing.T) {
	f := newExtraFix(t)
	rule := f.rule(xc.ID, xSonnet)
	rule.Automatic, rule.Manual = false, true
	f.rules(rule)
	_, id := f.turn([]Candidate{xb}, stateless)
	f.success(id, xb.ID, xOpus)
	route := Command{CommandID: "r1", Session: "s1", BootID: f.band(nil).BootID, CreatedAt: f.c.t, Client: clientID("test-owner"), Action: "route", Provider: "claude", Model: xSonnet}
	if ack := f.s.Apply(route); ack.Status != "applied" {
		t.Fatalf("route: %+v", ack)
	}
	view := f.band(nil)
	if v := view.Sessions["s1"]; v.Model != xSonnet || v.Generation == nil {
		t.Fatalf("band view: %+v", v)
	}
	if a := f.band(&Command{Session: "s1", Model: xSonnet, AuthID: opaqueID(xc.ID), Action: ExtraUsageAction,
		CommandID: "choice", Generation: view.Sessions["s1"].Generation, BootID: view.BootID}).Acks; len(a) == 0 || a[len(a)-1].Status != "rejected" {
		t.Fatal("accepted a routed model")
	}

	d, _ := f.turn(abc, func(ii *InterceptInput, pi *PickInput) { ii.Model, ii.Thread, pi.Model = xSonnet, "", xSonnet })
	if d.AuthID != xb.ID || d.ExtraUsagePermission != ExtraUsageUnavailable {
		t.Fatalf("routed turn placed: %s %s", d.AuthID, d.ExtraUsagePermission)
	}
	if c := f.band(nil).Sessions["s1"].ExtraChoice; c != nil {
		t.Fatalf("choice: %+v", c)
	}
}

func TestReservedTurnDoesNotOfferOrTakeAReplacement(t *testing.T) {
	f, cmd := manualFixture(t)
	cfg := f.s.Config()
	cfg.ReplacementOrder = map[string][]policy.Target{"claude:" + xOpus: {ask(sol), auto(xSonnet)}}
	f.s.SetConfig(cfg)
	f.s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "c", Provider: "claude"}, {ID: "d", Provider: "codex"}})
	f.s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{xSonnet}}, {ID: "b", Provider: "claude", Models: []string{xOpus}}, {ID: "c", Provider: "claude", Models: []string{xOpus}}, {ID: "d", Provider: "codex", Models: []string{sol}}})
	codexWeek(f.s, f.c, "d", 50)
	if f.band(nil).Sessions["s1"].Fallback == nil {
		t.Fatal("missing question before choice")
	}
	f.press(cmd)
	if f.band(nil).Sessions["s1"].Fallback != nil {
		t.Fatal("question competing with a reserved preference")
	}
	cfg.Transfer = TransferOff
	f.s.SetConfig(cfg)
	weeklyOnly(f.s, f.c, "a", 0.5, 24*time.Hour)
	in := RouteInput{Session: "s1", RequestedModel: xOpus, Available: []string{"claude"}, Identity: mainTurn(xScope), Facts: RequestFacts{Mode: ModeStandard}}
	if d := f.s.Route(in); d.Handled {
		t.Fatal(d)
	}
	d, _ := f.turn([]Candidate{xb, xc}, stateless)
	if d.AuthID != "c" || d.ExtraUsagePermission != ExtraUsageManual {
		t.Fatalf("reserved pick: %+v", d)
	}
}

// A preference the owner check refuses is still answered as that command, so a client can say it
// was not applied instead of leaving the outcome unknown.
func TestRefusedPreferenceAnswersItsCommand(t *testing.T) {
	f, cmd := manualFixture(t)
	owned := OwnedCommand{CommandID: "other", Action: ExtraUsageAction, Session: "claude:s1", BootID: cmd.BootID,
		Generation: cmd.Generation, Account: cmd.AuthID, Model: xOpus}
	a := f.s.Owned("claude:s1", clientID("test-owner"), "another-scope", &owned).Ack
	if a == nil || a.Status != "rejected" || a.Reason != OwnedNotOwned || a.Action != ExtraUsageAction ||
		a.Account != cmd.AuthID || a.Model != xOpus || a.CommandID != "other" {
		t.Fatalf("owned rejection: %+v", a)
	}
	acks := f.s.Band("s1", xOpus, clientID("test-owner"), "another-scope", &cmd).Acks
	if len(acks) == 0 {
		t.Fatal("band answered nothing")
	}
	b := acks[len(acks)-1]
	if b.Status != "rejected" || b.Reason != OwnedNotOwned || b.Action != ExtraUsageAction || b.Account != cmd.AuthID || b.Model != xOpus {
		t.Fatalf("band rejection: %+v", b)
	}
	if f.band(nil).Sessions["s1"].ExtraChoice != nil {
		t.Fatal("refused command made a choice")
	}
}

// Paying by hand is for an account that is on. Switching it off closes a choice already made, for
// good, and one that is off, lent or taking over cannot be chosen.
func TestAManualChoiceNeedsAnAccountThatIsOn(t *testing.T) {
	on := policy.AccountUse{InUse: true}
	f, cmd := manualFixture(t)
	f.chooses("stop", map[string]policy.AccountUse{"a": {}, "b": on, "c": on})
	f.press(cmd)
	if d, _ := f.turn(abc, stateless); d.AuthID != xc.ID || d.ExtraUsagePermission != ExtraUsageManual {
		t.Fatalf("on: %+v", d)
	}
	for name, entry := range map[string]policy.AccountUse{"off": {}, "lent": {UsedUntil: "2026-10-05T12:00:00Z"}} {
		f, cmd := manualFixture(t)
		f.press(cmd)
		f.chooses("stop", map[string]policy.AccountUse{"a": {}, "b": on, "c": entry})
		if c := f.band(nil).Sessions["s1"].ExtraChoice; c == nil || c.Status != "closed" || c.ReasonCode != OwnedUnavailable {
			t.Fatalf("%s: %+v", name, c)
		}
		if d, _ := f.turn(abc, stateless); d.Outcome != OutcomeStop {
			t.Fatalf("%s: %+v", name, d)
		}
		cmd.CommandID = "again"
		if a := f.band(&cmd).Acks; len(a) == 0 || a[len(a)-1].Status == "applied" {
			t.Fatalf("%s: chosen again: %+v", name, a)
		}
		f.s.SetConfig(Config{ClaudeExtraUsage: f.s.Config().ClaudeExtraUsage})
		if c := f.band(nil).Sessions["s1"].ExtraChoice; c != nil && c.Status != "closed" {
			t.Fatalf("%s: open again: %+v", name, c)
		}
	}
}
