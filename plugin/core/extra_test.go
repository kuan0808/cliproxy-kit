package core

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

const (
	xOpus   = "claude-opus-5-5"
	xSonnet = "claude-sonnet-5-5"
	xScope  = "scope-made-up"
)

var (
	xa, xb, xc = Candidate{ID: "a", Provider: "claude"}, Candidate{ID: "b", Provider: "claude"}, Candidate{ID: "c", Provider: "claude"}
	abc        = []Candidate{xa, xb, xc}
)

// extraFix is three made-up Claude seats a, b and c, each signed in with a proven identity and
// serving opus and sonnet, every one used up on included quota unless used says otherwise (a's week
// resets first, c's last, all within the hour) and c's extra usage on with some left; one caller
// scope has its selector.
type extraFix struct {
	t     *testing.T
	s     *State
	c     *clock
	ref   map[string]string
	seats map[string]*seat
	sel   string
	n     int
}

// seat is what the next usage read of an account answers: its week's use in percent, the week's
// reset and its extra usage member.
type seat struct {
	used  float64
	reset time.Time
	extra string
}

func newExtraFix(t *testing.T, used ...float64) *extraFix {
	t.Helper()
	s, c := newTestState()
	f := &extraFix{t: t, s: s, c: c, ref: map[string]string{}, seats: map[string]*seat{}}
	var list []CredInfo
	var reg []Registered
	for i, id := range []string{"a", "b", "c"} {
		list = append(list, CredInfo{ID: id, Provider: "claude"})
		reg = append(reg, Registered{ID: id, Provider: "claude", Models: []string{xOpus, xSonnet}})
		f.seats[id] = &seat{used: 100, reset: c.t.Add(time.Duration(30+10*i) * time.Minute)}
		if len(used) > i {
			f.seats[id].used = used[i]
		}
	}
	f.seats["c"].extra = proven()
	s.UpdateInventory(list)
	s.UpdateRegistry(reg)
	for i, info := range list {
		ref, _ := s.SetLoginIdentity(info, fmt.Sprintf("claude:2345678%d-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345", i), "", true)
		if ref == "" {
			t.Fatalf("%s: no account reference", info.ID)
		}
		f.ref[info.ID] = ref
	}
	f.pass(0, nil)
	s.selectors.Seen(xScope, c.t)
	f.sel = s.Selectors()[0].Selector
	return f
}

// read answers a usage read of id, a second on: an answer at the instant of the last is an older one.
func (f *extraFix) read(id string) {
	f.c.add(time.Second)
	x := f.seats[id]
	body := fmt.Sprintf(`{"five_hour":{"utilization":40,"resets_at":%q},"seven_day":{"utilization":%v,"resets_at":%q}`,
		f.c.t.Add(time.Hour).Format(time.RFC3339), x.used, x.reset.Format(time.RFC3339))
	if x.extra != "" {
		body += `,"extra_usage":` + x.extra
	}
	f.s.ReadUsage(id, "claude", []byte(body+"}"), f.c.t)
}

// set reads id again with its week's use and extra usage member.
func (f *extraFix) set(id string, used float64, extra string) {
	f.seats[id].used, f.seats[id].extra = used, extra
	f.read(id)
}

// pass moves the clock on by d and reads every account again: a week whose reset passed starts
// again, seven days on, at the use given for it (else as it was).
func (f *extraFix) pass(d time.Duration, used map[string]float64) {
	f.c.add(d)
	for _, id := range []string{"a", "b", "c"} {
		x := f.seats[id]
		if !x.reset.After(f.c.t) {
			x.reset = x.reset.Add(7 * 24 * time.Hour)
		}
		if u, ok := used[id]; ok {
			x.used = u
		}
		f.read(id)
	}
}

func (f *extraFix) rule(id, model string) policy.PayerRule {
	return policy.PayerRule{AccountReference: f.ref[id], Model: model, Mode: ModeStandard, PayerScope: f.sel, Automatic: true}
}

func (f *extraFix) rules(rules ...policy.PayerRule) { f.s.SetConfig(Config{ClaudeExtraUsage: rules}) }

// turn intercepts one standard main turn of session s1 and picks for it, adjust changing either
// first; the pick is checked against its explanation, which it returns with its request id.
func (f *extraFix) turn(cands []Candidate, adjust func(*InterceptInput, *PickInput)) (Decision, string) {
	f.t.Helper()
	f.n++
	id := fmt.Sprint("req-", f.n)
	ii := InterceptInput{Session: "s1", TraceID: id, Format: "claude", Model: xOpus, RequestedModel: xOpus, Tools: 20,
		Thread: "continue", Identity: mainTurn(xScope), RequestID: id, Facts: RequestFacts{Mode: ModeStandard}}
	pi := PickInput{Provider: "claude", Model: xOpus, Canonical: "claude:s1", Candidates: cands, RequestID: id, Scope: xScope}
	if adjust != nil {
		adjust(&ii, &pi)
	}
	f.s.Intercept(ii)
	d := f.s.Explain(pi)
	if r := checkedPick(f.s, pi); r.AuthID != d.AuthID {
		f.t.Fatalf("explained %s, picked %s", d.AuthID, r.AuthID)
	}
	return d, id
}

// serve records the success of the turn with request id on auth.
func (f *extraFix) serve(id, auth string) {
	f.s.Observe(Usage{RequestID: id + "/" + auth, TraceID: id, Provider: "claude", Model: xOpus, SessionID: "claude:s1",
		AuthID: auth, RequestedAt: f.c.t})
	f.c.add(time.Minute)
}

func (f *extraFix) binding() *Binding { return f.s.bindings["claude|claude:s1"] }

func (f *extraFix) want(d Decision, auth, permission, code string) {
	f.t.Helper()
	got := ""
	if d.ExtraUsageCheck != nil {
		got = d.ExtraUsageCheck.ReasonCode
	}
	if d.AuthID != auth || d.ExtraUsagePermission != permission || got != code {
		f.t.Fatalf("got %s %s %q, want %s %s %q: %+v", d.AuthID, d.ExtraUsagePermission, got, auth, permission, code, d)
	}
}

// Where every offered account is used up on included quota, the one an automatic rule authorizes
// serves, first among them in the decision's rows; any usable included account, even low, an
// unread or stale reading, or anything that costs the authority, leaves the decision as the
// baseline's to the byte.
func TestThePreferenceComesAfterIncludedQuota(t *testing.T) {
	f := newExtraFix(t)
	f.rules(f.rule("c", xOpus))
	d, _ := f.turn(abc, nil)
	f.want(d, "c", ExtraUsageAutomatic, "")
	if d.Rows[0].AuthID != "c" || d.Rows[0].Order != 1 || d.Rows[1].AuthID != "a" || d.Rows[1].Order != 2 {
		t.Fatalf("rows: %+v", d.Rows)
	}

	xd := Candidate{ID: "d", Provider: "claude"}
	for _, tc := range []struct {
		name  string
		used  []float64
		cands []Candidate
		setup func(f *extraFix)
		rules func(f *extraFix) []policy.PayerRule
	}{
		{name: "a low but usable", used: []float64{99, 100, 100}},
		{name: "an account not yet read", cands: []Candidate{xa, xb, xc, xd}, setup: func(f *extraFix) {
			f.s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "c", Provider: "claude"}, {ID: "d", Provider: "claude"}})
		}},
		{name: "a read lower, not yet confirmed", setup: func(f *extraFix) { f.set("a", 10, "") }},
		{name: "a read lower twice, the first drop dismissed", setup: func(f *extraFix) {
			f.set("a", 10, "")
			f.c.add(4 * time.Minute)
			f.set("a", 60, "")
			f.c.add(time.Minute)
		}},
		{name: "c not offered", cands: []Candidate{xa, xb}},
		{name: "c extra usage off", setup: func(f *extraFix) { f.set("c", 100, proven("is_enabled=false")) }},
		{name: "c extra usage spent", setup: func(f *extraFix) { f.set("c", 100, proven("used_credits=5000.0", "utilization=100.0")) }},
		{name: "c extra usage unproven", setup: func(f *extraFix) { f.set("c", 100, proven("user_disabled=true")) }},
		{name: "c extra usage unread", setup: func(f *extraFix) { f.set("c", 100, "") }},
		{name: "c reading stale", setup: func(f *extraFix) { f.c.add(time.Second); f.s.NoteReadAt("c", "network", 0, f.c.t) }},
		{name: "c without a proven identity", setup: func(f *extraFix) { f.s.SetIdentity("c", "") }},
		{name: "c disabled", setup: func(f *extraFix) {
			f.s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "c", Provider: "claude", Disabled: true}})
		}},
		{name: "c not registered for the model", setup: func(f *extraFix) {
			f.s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{xOpus}}, {ID: "b", Provider: "claude", Models: []string{xOpus}},
				{ID: "c", Provider: "claude", Models: []string{xSonnet}}})
		}},
		{name: "a rule for another account", rules: func(f *extraFix) []policy.PayerRule { return []policy.PayerRule{f.rule("b", xOpus)} }},
		{name: "a manual rule only", rules: func(f *extraFix) []policy.PayerRule {
			r := f.rule("c", xOpus)
			r.Automatic, r.Manual = false, true
			return []policy.PayerRule{r}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cands := tc.cands
			if cands == nil {
				cands = abc
			}
			var got []string
			for _, ruled := range []bool{false, true} {
				f := newExtraFix(t, tc.used...)
				if tc.setup != nil {
					tc.setup(f)
				}
				if ruled && tc.rules != nil {
					f.rules(tc.rules(f)...)
				} else if ruled {
					f.rules(f.rule("c", xOpus))
				}
				d, _ := f.turn(cands, nil)
				body, _ := json.Marshal(d)
				got = append(got, string(body))
			}
			if got[0] != got[1] {
				t.Fatalf("the rule changed the decision:\n%s\n%s", got[0], got[1])
			}
		})
	}
}

// With no automatic rule, every decision is the baseline's to the byte, and says nothing of the
// preference.
func TestWithoutAnAutomaticRuleTheDecisionIsUnchanged(t *testing.T) {
	base := newExtraFix(t)
	manual := newExtraFix(t)
	r := manual.rule("c", xOpus)
	r.Automatic, r.Manual = false, true
	manual.rules(r)
	for i := range 3 {
		var got []string
		for _, f := range []*extraFix{base, manual} {
			d, id := f.turn(abc, nil)
			if d.ExtraUsageCheck != nil || d.ExtraUsagePermission != ExtraUsageUnavailable {
				t.Fatalf("turn %d: %+v", i, d)
			}
			f.serve(id, d.AuthID)
			body, _ := json.Marshal(d)
			got = append(got, string(body))
		}
		if got[0] != got[1] {
			t.Fatalf("turn %d:\n%s\n%s", i, got[0], got[1])
		}
	}
}

// Each pick the preference cannot check says why, and runs as the baseline would.
func TestAPickThePreferenceCannotCheckSaysWhy(t *testing.T) {
	type edit = func(f *extraFix, ii *InterceptInput, pi *PickInput)
	for _, tc := range []struct {
		name, code, param, value string
		rules                    func(f *extraFix) []policy.PayerRule
		edit                     edit
	}{
		{"no request id", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { pi.RequestID = "" }},
		{"an id no intercept read", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { ii.RequestID = "other" }},
		{"another caller scope", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { pi.Scope = "scope-other" }},
		{"another model", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { pi.Model = xSonnet }},
		{"another root", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { ii.Session, ii.Identity.Root = "s2", "claude:s2" }},
		{"an id two intercepts carried", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			f.s.Intercept(InterceptInput{Session: "s1", TraceID: "dup", Format: "claude", Model: xOpus, RequestedModel: xOpus, Tools: 20,
				Identity: mainTurn(xScope), RequestID: ii.RequestID})
		}},
		{"a new generation", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			f.s.Intercept(*ii)
			f.s.sessionLocked("claude:s1", f.s.now()).Generation++
		}},
		{"fast", ExtraUnverified, "why", ModeFast, nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { ii.Facts.Mode = ModeFast }},
		{"an unknown mode", ExtraUnverified, "why", ModeUnknown, nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { ii.Facts.Mode = ModeUnknown }},
		{"no verified caller", ExtraUnjoined, "", "", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			ii.Identity, pi.Scope = mainTurn(""), ""
		}},
		{"a subagent", ExtraUnverified, "why", PurposeChild, nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			pi.Canonical, pi.Parent = "claude:s1"+agentMarker+"x", "claude:s1"
		}},
		{"a 1M variant", ExtraVariant, "kind", "variant", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { ii.Facts.Variant = true }},
		{"an alias", ExtraVariant, "kind", "alias", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) { ii.RequestedModel = "opus" }},
		{"no rule for the main model", ExtraUncovered, "role", "main", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			ii.Model, ii.RequestedModel, pi.Model = xSonnet, xSonnet, xSonnet
		}},
		{"an advisor no rule covers", ExtraUncovered, "role", "advisor", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			ii.Facts.Advisors = []string{xSonnet}
		}},
		{"a fallback no rule covers", ExtraUncovered, "role", "fallback", nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			ii.Facts.Fallbacks = []string{xSonnet}
		}},
		{"an advisor covered on another account only", ExtraUncovered, "role", "advisor", func(f *extraFix) []policy.PayerRule {
			return []policy.PayerRule{f.rule("c", xOpus), f.rule("b", xSonnet)}
		}, func(f *extraFix, ii *InterceptInput, pi *PickInput) { ii.Facts.Advisors = []string{xSonnet} }},
		{"a selector this store never minted", ExtraInactive, "why", SelectorUnknown, func(f *extraFix) []policy.PayerRule {
			r := f.rule("c", xOpus)
			r.PayerScope = "sel-000000000000000000000000"
			return []policy.PayerRule{r}
		}, nil},
		{"another caller's selector", ExtraInactive, "why", SelectorMismatch, nil, func(f *extraFix, ii *InterceptInput, pi *PickInput) {
			ii.Identity, pi.Scope = mainTurn("scope-other"), "scope-other"
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newExtraFix(t)
			if tc.rules != nil {
				f.rules(tc.rules(f)...)
			} else {
				f.rules(f.rule("c", xOpus))
			}
			d, _ := f.turn(abc, func(ii *InterceptInput, pi *PickInput) {
				if tc.edit != nil {
					tc.edit(f, ii, pi)
				}
			})
			f.want(d, "a", ExtraUsageUnavailable, tc.code)
			if c := d.ExtraUsageCheck; c.Reason != extraCheckReasons[tc.code] || tc.param != "" && c.Params[tc.param] != tc.value {
				t.Fatalf("check %+v", c)
			}
		})
	}

	// A covered advisor or fallback names the account every model's rule shares.
	f := newExtraFix(t)
	f.rules(f.rule("c", xOpus), f.rule("c", xSonnet))
	d, _ := f.turn(abc, func(ii *InterceptInput, pi *PickInput) {
		ii.Facts.Advisors, ii.Facts.Fallbacks = []string{xSonnet}, []string{xSonnet}
	})
	f.want(d, "c", ExtraUsageAutomatic, "")
	// A finished execution joins nothing more.
	d, id := f.turn(abc, nil)
	f.serve(id, d.AuthID)
	in := PickInput{Provider: "claude", Model: xOpus, Canonical: "claude:s1", Candidates: abc, RequestID: id, Scope: xScope}
	if d := f.s.Explain(in); d.ExtraUsageCheck == nil || d.ExtraUsageCheck.ReasonCode != ExtraUnjoined {
		t.Fatalf("finished execution joined: %+v", d)
	}
}

// A band route that sends the session from opus to sonnet changes the model the client asked for:
// the preference never places the routed turn, even under a rule for sonnet, and says a route
// changed the model, not that the client named an alias.
func TestARoutedTurnGetsNoPreference(t *testing.T) {
	f := newExtraFix(t)
	f.rules(f.rule("c", xSonnet))
	d, id := f.turn(abc, nil)
	f.serve(id, d.AuthID)
	if ack := f.s.Apply(Command{CommandID: "r1", Session: "s1", BootID: "boot-1", CreatedAt: f.c.t, Action: "route", Provider: "claude", Model: xSonnet}); ack.Status != "applied" {
		t.Fatalf("ack %+v", ack)
	}
	d, _ = f.turn(abc, func(ii *InterceptInput, pi *PickInput) { ii.Model, ii.Thread, pi.Model = xSonnet, "", xSonnet })
	f.want(d, "a", ExtraUsageUnavailable, ExtraVariant)
	if c := d.ExtraUsageCheck; c.Params["kind"] != "route" || c.Reason != extraRouteReason {
		t.Fatalf("check %+v", c)
	}
}

// Rules 4 and 5: a session the preference placed stays while included quota is out and the rule
// still authorizes its account, yields to an offered account ready on included quota, and is
// withheld once nothing supports it, unless the baseline's own order chose its account before.
func TestAnExtraDerivedBindingChecksEachMainPick(t *testing.T) {
	place := func(t *testing.T) *extraFix {
		f := newExtraFix(t)
		f.rules(f.rule("c", xOpus))
		d, id := f.turn(abc, nil)
		f.want(d, "c", ExtraUsageAutomatic, "")
		f.serve(id, "c")
		if b := f.binding(); b == nil || b.AuthID != "c" || !b.extra {
			t.Fatalf("binding %+v", b)
		}
		return f
	}

	t.Run("kept by authority", func(t *testing.T) {
		f := place(t)
		d, _ := f.turn(abc, nil)
		f.want(d, "c", ExtraUsageAutomatic, "")
		if d.Outcome != OutcomeKeep {
			t.Fatalf("outcome %s", d.Outcome)
		}
	})
	t.Run("kept on its own included quota", func(t *testing.T) {
		f := place(t)
		f.pass(51*time.Minute, map[string]float64{"c": 50})
		d, _ := f.turn(abc, nil)
		f.want(d, "c", ExtraUsageUnavailable, "")
	})
	t.Run("yields to an account ready on included quota", func(t *testing.T) {
		f := place(t)
		f.pass(31*time.Minute, map[string]float64{"a": 0})
		d, id := f.turn(abc, nil)
		f.want(d, "a", ExtraUsageUnavailable, "")
		if d.ReasonCode != DecisionLeft || d.Params["from"] != "c" || d.Params["move"] != MoveQuota {
			t.Fatalf("move %+v", d)
		}
		f.serve(id, "a")
		if b := f.binding(); b.AuthID != "a" || b.extra {
			t.Fatalf("binding %+v", b)
		}
	})
	t.Run("withheld without authority", func(t *testing.T) {
		f := place(t)
		f.set("c", 100, proven("is_enabled=false"))
		d, id := f.turn(abc, nil)
		f.want(d, "a", ExtraUsageUnavailable, "")
		if d.ReasonCode != DecisionLeft || d.Params["from"] != "c" {
			t.Fatalf("move %+v", d)
		}
		f.serve(id, "a")
		if b := f.binding(); b.AuthID != "a" || b.extra {
			t.Fatalf("binding %+v", b)
		}
	})
	t.Run("kept where the baseline confirmed it", func(t *testing.T) {
		f := place(t)
		// The proxy offers c alone, so the baseline's own order lands on it.
		f.set("c", 100, proven("is_enabled=false"))
		d, id := f.turn([]Candidate{xc}, nil)
		f.want(d, "c", ExtraUsageUnavailable, "")
		if d.Outcome != OutcomePick || !d.suppressed {
			t.Fatalf("not withheld: %+v", d)
		}
		f.serve(id, "c")
		if b := f.binding(); !b.extra || !b.confirmedFor([]string{xOpus}) {
			t.Fatalf("binding %+v", b)
		}
		d, _ = f.turn(abc, nil)
		f.want(d, "c", ExtraUsageUnavailable, "")
		if d.Outcome != OutcomeKeep {
			t.Fatalf("outcome %s", d.Outcome)
		}
		// Confirmed for opus only: a request that names sonnet too is withheld again.
		f.rules(f.rule("c", xOpus), f.rule("c", xSonnet))
		d, _ = f.turn(abc, func(ii *InterceptInput, pi *PickInput) { ii.Facts.Advisors = []string{xSonnet} })
		if d.Outcome != OutcomePick || !d.suppressed {
			t.Fatalf("kept unconfirmed: %+v", d)
		}
	})
	t.Run("rule 6: a pick that is not qualified follows it", func(t *testing.T) {
		f := place(t)
		f.set("c", 100, proven("is_enabled=false"))
		d, _ := f.turn(abc, func(ii *InterceptInput, pi *PickInput) { ii.Facts.Mode = ModeFast })
		f.want(d, "c", ExtraUsageUnavailable, ExtraUnverified)
		if d.Outcome != OutcomeKeep {
			t.Fatalf("outcome %s", d.Outcome)
		}
	})
	t.Run("a subagent follows it without a binding of its own", func(t *testing.T) {
		f := place(t)
		child := "claude:s1" + agentMarker + "x"
		f.s.Observe(Usage{RequestID: "child", Provider: "claude", Model: xOpus, SessionID: child, ParentID: "claude:s1", AuthID: "c", RequestedAt: f.c.t})
		if b := f.s.bindings["claude|"+child]; b != nil {
			t.Fatalf("child binding %+v", b)
		}
	})
	t.Run("a switch to its own account keeps its origin", func(t *testing.T) {
		f := place(t)
		f.pass(51*time.Minute, map[string]float64{"b": 50, "c": 50})
		if ack := f.s.Apply(Command{CommandID: "k1", Session: "s1", BootID: "boot-1", CreatedAt: f.c.t, Action: "switch", AuthID: "c"}); ack.Status != "applied" {
			t.Fatalf("ack %+v", ack)
		}
		if b := f.binding(); !b.extra {
			t.Fatalf("binding %+v", b)
		}
		if ack := f.s.Apply(Command{CommandID: "k2", Session: "s1", BootID: "boot-1", CreatedAt: f.c.t, Action: "switch", AuthID: "b"}); ack.Status != "applied" {
			t.Fatalf("ack %+v", ack)
		}
		if b := f.binding(); b.extra {
			t.Fatalf("binding %+v", b)
		}
	})
	t.Run("never saved", func(t *testing.T) {
		f := place(t)
		if _, ok := f.s.Export().Bindings["claude|claude:s1"]; ok {
			t.Fatal("exported an extra-derived binding")
		}
	})
}

// Rule 5 after a revocation: once no automatic rule of the caller stands, removed or suspended by a
// rejected reload, a binding the preference placed is withheld at its next qualified main pick
// though its account's extra usage is still on, whatever other caller's rules remain. A pick that
// is not qualified follows it as it stands (rule 6).
func TestARevokedRuleLeavesAPlacedBindingNoAuthority(t *testing.T) {
	other := func(f *extraFix) policy.PayerRule {
		f.s.selectors.Seen("scope-other", f.c.t)
		r := f.rule("c", xOpus)
		for _, l := range f.s.Selectors() {
			if l.Selector != f.sel {
				r.PayerScope = l.Selector
			}
		}
		return r
	}
	for _, tc := range []struct {
		name   string
		revoke func(f *extraFix)
	}{
		{"rule removed", func(f *extraFix) { f.rules() }},
		{"rules suspended by a rejected reload", func(f *extraFix) {
			f.s.RejectConfig(policy.Status{}, &policy.Problem{Path: "policy", Code: "expected_object"}, nil, nil)
		}},
		{"rule removed, another caller's rule present", func(f *extraFix) { f.rules(other(f)) }},
		{"rules suspended, another caller's rule present before", func(f *extraFix) {
			f.rules(f.rule("c", xOpus), other(f))
			f.s.RejectConfig(policy.Status{}, &policy.Problem{Path: "policy", Code: "expected_object"}, nil, nil)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newExtraFix(t)
			f.rules(f.rule("c", xOpus))
			d, id := f.turn(abc, nil)
			f.want(d, "c", ExtraUsageAutomatic, "")
			f.serve(id, "c")
			tc.revoke(f)
			if len(f.s.Config().ClaudeExtraUsage) > 1 {
				t.Fatalf("rules %+v", f.s.Config().ClaudeExtraUsage)
			}

			d, _ = f.turn(abc, func(ii *InterceptInput, pi *PickInput) { ii.Facts.Mode = ModeFast })
			if d.Outcome != OutcomeKeep || d.AuthID != "c" || d.ExtraUsagePermission != ExtraUsageUnavailable {
				t.Fatalf("rule 6: %+v", d)
			}
			d, id = f.turn(abc, nil)
			f.want(d, "a", ExtraUsageUnavailable, ExtraInactive)
			if d.Outcome != OutcomePick || !d.suppressed || d.ReasonCode != DecisionLeft || d.Params["from"] != "c" {
				t.Fatalf("kept after the revocation: %+v", d)
			}
			f.serve(id, "a")
			if b := f.binding(); b.AuthID != "a" || b.extra {
				t.Fatalf("binding %+v", b)
			}
		})
	}
}

// The manual column of the plan's table as verdicts on the session, never as a choice: manual only
// and both on give one matching choice, everything else none with its reason, and the decision
// stays the automatic preference's or the baseline's.
func TestTheManualVerdictIsAVerdictOnly(t *testing.T) {
	flags := func(manual, automatic bool) func(f *extraFix) []policy.PayerRule {
		return func(f *extraFix) []policy.PayerRule {
			r := f.rule("c", xOpus)
			r.Manual, r.Automatic = manual, automatic
			return []policy.PayerRule{r}
		}
	}
	type edit = func(ii *InterceptInput, pi *PickInput)
	for _, tc := range []struct {
		name          string
		rules         func(f *extraFix) []policy.PayerRule
		edit          edit
		verdict, code string
		auth          string
	}{
		{"both off", flags(false, false), nil, ManualNone, ExtraInactive, "a"},
		{"manual only", flags(true, false), nil, ManualOneChoice, "", "a"},
		{"automatic only", flags(false, true), nil, ManualNone, ExtraInactive, "c"},
		{"both on", flags(true, true), nil, ManualOneChoice, "", "c"},
		{"fast, both on", flags(true, true), func(ii *InterceptInput, pi *PickInput) { ii.Facts.Mode = ModeFast }, ManualNone, ExtraUnverified, "a"},
		{"unknown, both on", flags(true, true), func(ii *InterceptInput, pi *PickInput) { ii.Facts.Mode = ModeUnknown }, ManualNone, ExtraUnverified, "a"},
		{"1M beta, both on", flags(true, true), func(ii *InterceptInput, pi *PickInput) { ii.Facts.Variant = true }, ManualNone, ExtraVariant, "a"},
		{"an advisor no rule covers, both on", flags(true, true), func(ii *InterceptInput, pi *PickInput) {
			ii.Facts.Advisors = []string{xSonnet}
		}, ManualNone, ExtraUncovered, "a"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newExtraFix(t)
			f.rules(tc.rules(f)...)
			d, _ := f.turn(abc, tc.edit)
			if d.AuthID != tc.auth || tc.auth == "a" && d.ExtraUsagePermission != ExtraUsageUnavailable {
				t.Fatalf("decision %+v", d)
			}
			v := f.s.Build().Sessions["s1"]
			if v == nil || v.ExtraUsage == nil || v.ExtraUsage.Manual == nil {
				t.Fatalf("no verdict: %+v", v)
			}
			m := v.ExtraUsage.Manual
			got := ""
			if m.ExtraCheck != nil {
				got = m.ReasonCode
			}
			if m.Verdict != tc.verdict || got != tc.code {
				t.Fatalf("verdict %s %q, want %s %q", m.Verdict, got, tc.verdict, tc.code)
			}
		})
	}

	// Absent rules: no verdict, nothing on the session.
	f := newExtraFix(t)
	f.turn(abc, nil)
	if v := f.s.Build().Sessions["s1"]; v != nil && v.ExtraUsage != nil {
		t.Fatalf("a verdict without a rule: %+v", v.ExtraUsage)
	}
}

// A session on included quota keeps its account until that refuses; then the account a rule
// authorizes comes before the other used-up one, whichever it is.
func TestABoundSessionMeetsThePreferenceOnlyWhenItsAccountRunsOut(t *testing.T) {
	for _, carrier := range []string{"a", "c"} {
		t.Run(carrier, func(t *testing.T) {
			f := newExtraFix(t, 100, 50, 100)
			f.seats["c"].extra, f.seats[carrier].extra = "", proven()
			f.pass(0, nil)
			f.rules(f.rule(carrier, xOpus))
			d, id := f.turn(abc, nil)
			f.want(d, "b", ExtraUsageUnavailable, "")
			f.serve(id, "b")
			// b runs out and refuses: while the proxy still offers it, the session stays, as before.
			f.set("b", 100, "")
			d, id = f.turn(abc, nil)
			f.want(d, "b", ExtraUsageUnavailable, "")
			f.s.Observe(Usage{RequestID: id + "/refused", TraceID: id, Provider: "claude", Model: xOpus, SessionID: "claude:s1",
				AuthID: "b", RequestedAt: f.c.t, Failed: true, StatusCode: http.StatusTooManyRequests})
			in := PickInput{Provider: "claude", Model: xOpus, Canonical: "claude:s1", Candidates: abc, RequestID: id, Scope: xScope}
			f.want(f.s.Explain(in), "b", ExtraUsageUnavailable, "")
			// The proxy's own retry offers the others: the carrier comes before the other used-up one.
			in.Candidates = []Candidate{xa, xc}
			d = f.s.Explain(in)
			f.want(d, carrier, ExtraUsageAutomatic, "")
			if d.ReasonCode != DecisionLeft || d.Params["from"] != "b" {
				t.Fatalf("move %+v", d)
			}
		})
	}
}

// Only the state file keeps the selector association, as a hash.
func TestSelectorsPersistAsAHashOnly(t *testing.T) {
	f := newExtraFix(t)
	f.rules(f.rule("c", xOpus))
	d, id := f.turn(abc, nil)
	f.serve(id, d.AuthID)
	hash := scopeHash(xScope)

	saved, err := json.Marshal(f.s.Export())
	if err != nil || !strings.Contains(string(saved), hash) || strings.Contains(string(saved), xScope) {
		t.Fatalf("state file: %v %s", err, saved)
	}
	for name, v := range map[string]any{"snapshot": f.s.Build(), "band": f.s.BuildForBand("s1", xOpus, ""), "pool": f.s.Pool(PoolInput{}),
		"log": f.s.TakeLog(), "selectors": f.s.Selectors(), "decision": d} {
		body, _ := json.Marshal(v)
		if strings.Contains(string(body), xScope) || strings.Contains(string(body), hash) ||
			name != "snapshot" && strings.Contains(string(body), "acc_") { // the page names accounts by reference
			t.Fatalf("%s shows the scope: %s", name, body)
		}
	}

	restore := func(t *testing.T, saved []byte) *extraFix {
		var p Persisted
		if err := json.Unmarshal(saved, &p); err != nil {
			t.Fatal(err)
		}
		g := newExtraFix(t)
		g.s.selectors = NewSelectors()
		g.s.Import(p)
		g.sel = f.sel
		g.rules(g.rule("c", xOpus))
		return g
	}
	g := restore(t, saved)
	d, _ = g.turn(abc, nil)
	g.want(d, "c", ExtraUsageAutomatic, "")

}

// The session keeps what its last main pick made of the preference, in memory.
func TestTheSessionShowsItsLastMainPick(t *testing.T) {
	f := newExtraFix(t)
	f.rules(f.rule("c", xOpus))
	f.turn(abc, nil)
	v := f.s.Build().Sessions["s1"]
	if v == nil || v.ExtraUsage == nil || v.ExtraUsage.Permission != ExtraUsageAutomatic || v.ExtraUsage.AuthID != "c" || v.ExtraUsage.ExtraCheck != nil {
		t.Fatalf("session %+v", v)
	}
	f.turn(abc, func(ii *InterceptInput, pi *PickInput) { ii.Facts.Mode = ModeFast })
	v = f.s.Build().Sessions["s1"]
	if v.ExtraUsage.Permission != ExtraUsageUnavailable || v.ExtraUsage.ReasonCode != ExtraUnverified {
		t.Fatalf("session %+v", v.ExtraUsage)
	}
	if p := f.s.Export(); strings.Contains(fmt.Sprint(p.Sessions), ExtraUnverified) {
		t.Fatal("saved the session's extra usage")
	}

	// The band sees an opaque id for the account, as for every other reference; the session's own
	// record keeps the credential id.
	f.turn(abc, nil)
	if x := f.s.BuildForBand("s1", xOpus, "").Sessions["s1"].ExtraUsage; x == nil || x.AuthID != opaqueID("c") {
		t.Fatalf("band extra usage %+v", x)
	}
	if x := f.s.Build().Sessions["s1"].ExtraUsage; x.AuthID != "c" {
		t.Fatalf("the band changed the session's record: %+v", x)
	}

	// Once no rule stands, removed or suspended by a rejected reload, the next main pick clears it.
	for name, revoke := range map[string]func(f *extraFix){
		"rule removed": func(f *extraFix) { f.rules() },
		"rejected reload": func(f *extraFix) {
			f.s.RejectConfig(policy.Status{}, &policy.Problem{Path: "policy", Code: "expected_object"}, nil, nil)
		},
	} {
		g := newExtraFix(t, 50, 100, 100)
		r := g.rule("c", xOpus)
		r.Manual = true
		g.rules(r)
		d, id := g.turn(abc, nil)
		g.serve(id, d.AuthID)
		if v := g.s.Build().Sessions["s1"]; v.ExtraUsage == nil || v.ExtraUsage.Manual == nil || v.ExtraUsage.Manual.Verdict != ManualOneChoice {
			t.Fatalf("%s: before %+v", name, v.ExtraUsage)
		}
		revoke(g)
		g.turn(abc, nil)
		if v := g.s.Build().Sessions["s1"]; v.ExtraUsage != nil {
			t.Fatalf("%s: kept %+v", name, v.ExtraUsage)
		}
	}
}

func TestLongPollingCannotAuthorizeOldExtraUsage(t *testing.T) {
	f := newExtraFix(t)
	f.s.SetConfig(Config{IdlePollMinutes: 1440, ClaudeExtraUsage: []policy.PayerRule{f.rule("c", xOpus)}})
	for _, test := range []struct {
		main  bool
		model string
		want  bool
	}{{true, xOpus, true}, {false, xOpus, false}, {true, fable, false}} {
		draft, live, _ := f.s.CompareDraft(f.s.Config(), DraftRequest{Provider: "claude", Model: test.model, Main: test.main})
		if draft.Decision.AssumesNoPayer != test.want || live.Decision.AssumesNoPayer != test.want {
			t.Fatalf("payer assumption for %+v: %+v", test, draft.Decision)
		}
	}
	f.c.add(26 * time.Minute)
	d, _ := f.turn(abc, nil)
	if d.ExtraUsagePermission != ExtraUsageUnavailable || d.AuthID == "c" {
		t.Errorf("old allowance granted %s to %s", d.ExtraUsagePermission, d.AuthID)
	}
}

// Only a standard-mode automatic rule can pay for the standard main turn a preview models, so a
// fast-mode rule alone leaves nothing to assume.
func TestAFastModeRuleAssumesNoPayerOfAStandardTurn(t *testing.T) {
	f := newExtraFix(t)
	r := f.rule("c", xOpus)
	r.Mode = ModeFast
	f.rules(r)
	draft, live, _ := f.s.CompareDraft(f.s.Config(), DraftRequest{Provider: "claude", Model: xOpus, Main: true})
	if draft.Decision.AssumesNoPayer || live.Decision.AssumesNoPayer {
		t.Fatalf("a fast-mode rule assumed a payer: %+v", draft.Decision)
	}
}

// chooses keeps the payer rules and sets which accounts are in use, by id.
func (f *extraFix) chooses(whenUsedUp string, entries map[string]policy.AccountUse) {
	named := map[string]policy.AccountUse{}
	for id, entry := range entries {
		named[f.ref[id]] = entry
	}
	cfg := f.s.Config()
	cfg.AccountsInUse = map[string]policy.AccountsInUse{"claude": {Accounts: named, WhenUsedUp: whenUsedUp}}
	f.s.SetConfig(cfg)
}

// Only an account that is on pays by itself, and only after every account that may serve on its
// included quota, one that takes over among them. The rule lets the request past the front door.
func TestOnlyAnAccountThatIsOnPays(t *testing.T) {
	on := policy.AccountUse{InUse: true}
	for _, tc := range []struct {
		name       string
		used       []float64 // of a, b and c; all used up for nil
		whenUsedUp string
		entries    map[string]policy.AccountUse
		want       string // "" for a stop
		permission string
		stopsFirst bool // before a pick
	}{
		{name: "on", whenUsedUp: "stop", entries: map[string]policy.AccountUse{"a": on, "b": {}, "c": on}, want: "c", permission: ExtraUsageAutomatic},
		{name: "on, with others", whenUsedUp: "others", entries: map[string]policy.AccountUse{"a": on, "b": {}, "c": on}, want: "c", permission: ExtraUsageAutomatic},
		{name: "off", whenUsedUp: "stop", entries: map[string]policy.AccountUse{"a": on, "b": on, "c": {}}, stopsFirst: true},
		{name: "new", whenUsedUp: "stop", entries: map[string]policy.AccountUse{"a": on, "b": {}}, stopsFirst: true},
		{name: "lent", whenUsedUp: "stop", entries: map[string]policy.AccountUse{"a": on, "b": {}, "c": {UsedUntil: "2026-10-05T12:00:00Z"}}, stopsFirst: true},
		{name: "taking over", whenUsedUp: "others", entries: map[string]policy.AccountUse{"a": on, "b": {}, "c": {}}, stopsFirst: true},
		{name: "another takes over first", used: []float64{100, 10, 100}, whenUsedUp: "others",
			entries: map[string]policy.AccountUse{"a": on, "b": {}, "c": on}, want: "b", permission: ExtraUsageUnavailable},
		{name: "another in use comes first", used: []float64{100, 10, 100}, whenUsedUp: "stop",
			entries: map[string]policy.AccountUse{"a": {}, "b": on, "c": on}, want: "b", permission: ExtraUsageUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newExtraFix(t, tc.used...)
			f.rules(f.rule("c", xOpus))
			f.chooses(tc.whenUsedUp, tc.entries)
			d, _ := f.turn(abc, nil)
			if tc.want == "" {
				if d.Outcome != OutcomeStop || d.AuthID != "" || !d.Stop.Qualified {
					t.Fatalf("%+v", d)
				}
			} else if d.AuthID != tc.want || d.ExtraUsagePermission != tc.permission {
				t.Fatalf("%s %s, want %s %s", d.AuthID, d.ExtraUsagePermission, tc.want, tc.permission)
			}
			door := f.s.Intercept(InterceptInput{Session: "s2", TraceID: "door", Format: "claude", Model: xOpus, RequestedModel: xOpus, RequestID: "door"})
			if door.Terminate != tc.stopsFirst {
				t.Fatalf("the front door: %+v", door)
			}
		})
	}
	t.Run("a proxy whose picks carry no request id cannot pay, so the front door stops", func(t *testing.T) {
		f := newExtraFix(t)
		f.rules(f.rule("c", xOpus))
		f.chooses("stop", map[string]policy.AccountUse{"a": on, "b": {}, "c": on})
		in := InterceptInput{Session: "s2", TraceID: "door", Format: "claude", Model: xOpus, RequestedModel: xOpus}
		if f.s.Intercept(in).Terminate {
			t.Fatal("stopped before any pick told which proxy it is")
		}
		if r := f.s.Pick(PickInput{Provider: "claude", Model: xOpus, Canonical: "claude:s2", Candidates: abc}); !r.Reject || r.Status != 400 {
			t.Fatalf("%+v", r)
		}
		if !f.s.Intercept(in).Terminate {
			t.Fatal("not stopped")
		}
	})
	t.Run("a session on a payer that is switched off", func(t *testing.T) {
		f := newExtraFix(t)
		f.rules(f.rule("c", xOpus))
		d, id := f.turn(abc, nil)
		f.want(d, "c", ExtraUsageAutomatic, "")
		f.serve(id, "c")
		f.chooses("stop", map[string]policy.AccountUse{"a": on, "b": on, "c": {}})
		if d, _ := f.turn(abc, nil); d.Outcome != OutcomeStop {
			t.Fatalf("%+v", d)
		}
	})
}
