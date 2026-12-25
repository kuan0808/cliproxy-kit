package core

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

func TestBandManualOffer(t *testing.T) {
	f, cmd := manualFixture(t)
	raw, _ := json.Marshal(f.band(nil))
	var snap struct {
		Sessions map[string]struct {
			Extra BandExtraOffer `json:"extra_offer"`
		}
	}
	if err := json.Unmarshal(raw, &snap); err != nil {
		t.Fatal(err)
	}
	offer := snap.Sessions["s1"].Extra
	if offer.ReasonCode != "conditional" || offer.Selector != f.sel || len(offer.Targets) != 1 || offer.Targets[0] != cmd.AuthID {
		t.Fatal("missing owner selector or opaque target")
	}
	for _, secret := range []string{xScope, f.ref[xc.ID], scopeHash(xScope)} {
		if strings.Contains(string(raw), secret) {
			t.Fatal("private evidence exposed")
		}
	}
}

func TestBandRechecksManualOffer(t *testing.T) {
	for _, tc := range []struct{ name, reason string }{
		{"own quota", "included_service"}, {"peer quota", "included_service"}, {"stale peer", "included_unknown"}, {"stale target", "included_unknown"}, {"peer drop unconfirmed", "included_unknown"}, {"no extra", "extra_unavailable"},
		{"unjoined", ExtraUnjoined}, {"suffix", ExtraVariant}, {"beta", ExtraVariant}, {"alias", ExtraVariant}, {"advisor", ExtraUncovered}, {"fallback", ExtraUncovered},
		{"revoked", ExtraInactive}, {"two callers", OwnedAmbiguous}, {"manual off", ""}, {"no rules", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, _ := manualFixture(t)
			switch tc.name {
			case "own quota":
				f.pass(51*time.Minute, map[string]float64{xb.ID: 99})
			case "peer quota":
				f.pass(51*time.Minute, map[string]float64{xa.ID: 99})
			case "stale peer", "stale target":
				f.c.add(26 * time.Minute)
				f.read(xb.ID)
				if tc.name == "stale peer" {
					f.read(xc.ID)
				} else {
					f.read(xa.ID)
				}
			case "peer drop unconfirmed":
				f.set(xa.ID, 10, "")
			case "no extra":
				f.set(xc.ID, 100, "")
			case "two callers":
				f.s.Intercept(InterceptInput{Session: "s1", Format: "claude", Identity: mainTurn("other"), Model: xOpus, Tools: 1})
			case "manual off":
				f.rules(f.rule(xc.ID, xOpus))
			case "no rules":
				f.rules()
			case "revoked":
				rule := f.rule(xc.ID, xOpus)
				rule.Manual, rule.PayerScope = true, "unbound"
				f.rules(rule)
			default:
				f.turn(abc, func(in *InterceptInput, p *PickInput) {
					in.Thread = ""
					switch tc.name {
					case "unjoined":
						p.RequestID = ""
					case "suffix":
						in.Model += "[1m]"
						in.RequestedModel, p.Model, in.Facts.Variant = in.Model, in.Model, true
					case "beta":
						in.Facts.Variant = true
					case "alias":
						in.RequestedModel = "opus"
					case "advisor":
						in.Facts.Advisors = []string{xSonnet}
					case "fallback":
						in.Facts.Fallbacks = []string{xSonnet}
					}
				})
			}
			v := f.band(nil).Sessions["s1"]
			o := v.ExtraOffer
			if tc.reason == "" {
				if o == nil || o.Selector != f.sel || len(o.Targets) != 0 {
					t.Fatal("manual surface while off")
				}
				return
			}
			if o == nil || o.ReasonCode != tc.reason || len(o.Targets) != 0 {
				t.Fatalf("want only %q, got %+v", tc.reason, o)
			}
			if tc.name == "two callers" && o.Selector != "" {
				t.Fatal("contested selector shown")
			}
		})
	}
}

func TestBandOfferIsPrivateAndRechecksAllModels(t *testing.T) {
	f, cmd := manualFixture(t)
	for _, v := range []*SessionView{
		f.s.Band("s1", xOpus, clientID("test-owner"), "other", nil).Sessions["s1"],
		f.s.Band("s1", xOpus, clientID("other"), xScope, nil).Sessions["s1"],

		f.s.Build().Sessions["s1"],
	} {
		if v != nil && v.ExtraOffer != nil {
			t.Fatal("private offer outside owned views")
		}
	}
	main, advisor := f.rule(xc.ID, xOpus), f.rule(xc.ID, xSonnet)
	main.Manual, advisor.Manual = true, true
	f.rules(main, advisor)
	f.turn(abc, func(in *InterceptInput, _ *PickInput) {
		in.Thread = ""
		in.Facts.Advisors = []string{xSonnet}
	})
	if o := f.band(nil).Sessions["s1"].ExtraOffer; o == nil || o.ReasonCode != "conditional" || len(o.Targets) != 1 || o.Targets[0] != cmd.AuthID {
		t.Fatal("no choice with both permissions and both models covered")
	}
	advisor = f.rule(xb.ID, xSonnet)
	advisor.Manual = true
	f.rules(main, advisor)
	if o := f.band(nil).Sessions["s1"].ExtraOffer; o == nil || o.ReasonCode != ExtraUncovered || len(o.Targets) != 0 {
		t.Fatal("combined permissions from two accounts")
	}
}

// A preference read while conditional and refused at submit names what changed in between, on
// both owned surfaces: only a different model is an invalid command.
func TestRefusedPreferenceNamesWhatChanged(t *testing.T) {
	for _, tc := range []struct {
		name, reason string
		change       func(f *extraFix)
	}{
		{"allow once off", extraMainUncovered, func(f *extraFix) { f.rules(f.rule(xc.ID, xOpus)) }},
		{"unjoined", ExtraUnjoined, func(f *extraFix) {
			f.turn(abc, func(in *InterceptInput, p *PickInput) { in.Thread, p.RequestID = "", "" })
		}},
		{"shared", ExtraUnjoined, func(f *extraFix) {
			f.turn(abc, func(in *InterceptInput, p *PickInput) {
				in.Thread = ""
				f.s.Intercept(*in)
			})
		}},
		{"contested", OwnedAmbiguous, func(f *extraFix) {
			f.s.Intercept(InterceptInput{Session: "s1", Format: "claude", Identity: mainTurn("other"), Model: xOpus, Tools: 1})
		}},
		{"included back", manualIncluded, func(f *extraFix) { f.pass(51*time.Minute, map[string]float64{xb.ID: 99}) }},
		{"model changed", OwnedInvalid, func(f *extraFix) {
			f.s.Route(RouteInput{Session: "s1", Identity: mainTurn(xScope), RequestedModel: xSonnet, Available: []string{"claude"}, Facts: RequestFacts{Mode: ModeStandard}})
			_, id := f.turn(abc, func(in *InterceptInput, p *PickInput) {
				in.Thread, in.Model, in.RequestedModel, p.Model = "", xSonnet, xSonnet, xSonnet
			})
			f.success(id, xb.ID, xSonnet)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, band := range []bool{true, false} {
				f, cmd := manualFixture(t)
				tc.change(f)
				var got string
				if band {
					acks := f.band(&cmd).Acks
					got = acks[len(acks)-1].Reason + "/" + acks[len(acks)-1].Status
				} else {
					a := f.s.Owned("claude:s1", clientID("test-owner"), xScope, &OwnedCommand{CommandID: cmd.CommandID, Action: cmd.Action,
						Session: "claude:s1", BootID: cmd.BootID, Generation: cmd.Generation, Account: cmd.AuthID, Model: cmd.Model}).Ack
					got = a.Reason + "/" + a.Status
				}
				if got != tc.reason+"/rejected" {
					t.Fatalf("band %v: got %s, want %s rejected", band, got, tc.reason)
				}
			}
		})
	}
}

// A conversation that accepted a mapped Codex replacement is told it now runs on another
// provider, never that its Claude model variant is unsupported, on the read and on submit.
func TestPreferenceOnAnotherProvider(t *testing.T) {
	f, before := manualFixture(t)
	f.s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "c", Provider: "claude"}, {ID: "codex-a", Provider: "codex"}})
	f.s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{xOpus, xSonnet}}, {ID: "b", Provider: "claude", Models: []string{xOpus, xSonnet}},
		{ID: "c", Provider: "claude", Models: []string{xOpus, xSonnet}}, {ID: "codex-a", Provider: "codex", Models: []string{sol}}})
	codexWeek(f.s, f.c, "codex-a", 50)
	cfg := f.s.Config()
	cfg.ReplacementOrder = map[string][]policy.Target{"claude:*": {ask(sol)}}
	cfg.Transfer = TransferSuggest
	f.s.SetConfig(cfg)
	v := f.band(nil).Sessions["s1"]
	if v.ExtraOffer.ReasonCode != "conditional" || v.Fallback == nil || v.Fallback.Model != sol {
		t.Fatalf("setup: offer %+v, question %+v", v.ExtraOffer, v.Fallback)
	}
	q := v.Fallback
	acks := f.band(&Command{CommandID: "use", Session: "s1", BootID: before.BootID, Generation: v.Generation, Action: UseOffer,
		Provider: q.Provider, Model: q.Model, Source: q.Source, Episode: q.Episode}).Acks
	if acks[len(acks)-1].Status != "applied" {
		t.Fatalf("accept: %+v", acks[len(acks)-1])
	}
	v = f.band(nil).Sessions["s1"]
	if v.Provider != "codex" || v.ExtraOffer.ReasonCode != extraOtherProvider || len(v.ExtraOffer.Targets) != 0 {
		t.Fatalf("routed offer %+v on %s", v.ExtraOffer, v.Provider)
	}
	submit := func(id string, g *uint64) string {
		a := f.s.Owned("claude:s1", clientID("test-owner"), xScope, &OwnedCommand{CommandID: id, Action: ExtraUsageAction,
			Session: "claude:s1", BootID: before.BootID, Generation: g, Account: before.AuthID, Model: xOpus}).Ack
		return a.Status + "/" + a.Reason
	}
	// The route moved the conversation, so a choice read before it is stale; one read after it
	// names the provider.
	if got := submit("read-before", before.Generation); got != "rejected/"+OwnedStale {
		t.Fatalf("choice read before the route: %s", got)
	}
	if got := submit("read-after", v.Generation); got != "rejected/"+extraOtherProvider {
		t.Fatalf("choice on the route: %s", got)
	}
}
