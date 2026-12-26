package core

import (
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestOnlyServingAccountsDecideModelHealth(t *testing.T) {
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}, {ID: "b", Provider: "codex"}, {ID: "c", Provider: "codex", Disabled: true}})
	s.UpdateRegistry([]Registered{
		{ID: "a", Provider: "codex", Models: []string{"gpt-astra"}},
		{ID: "b", Provider: "codex", Models: []string{"gpt-sol"}},
		{ID: "c", Provider: "codex", Models: []string{"gpt-astra"}},
	})
	for id, left := range map[string]float64{"a": 0, "b": 0.75, "c": 1} {
		s.MergeWindows(id, "codex", []Window{{Kind: KindWeekly, Remaining: left, ObservedAt: c.t, ResetAt: c.t.Add(time.Hour)}})
	}
	for model, want := range map[string]string{" GPT-ASTRA(high)": "exhausted", "gpt-sol": "healthy", "gpt-astral": "unknown"} {
		if got := s.Health("codex", model); got != want {
			t.Errorf("%s health = %s, want %s", model, got, want)
		}
	}
}

// A named Codex limit stays out of a model's health, also of a model of its name, and stays listed
// on its account with what is left of it.
func TestANamedCodexLimitIsListedButDecidesNoHealth(t *testing.T) {
	const spark = "gpt-5.3-codex-spark"
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "codex"}})
	s.UpdateRegistry([]Registered{{ID: "a", Provider: "codex", Models: []string{spark}}})
	s.ReadUsage("a", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20},"secondary_window":null},"additional_rate_limits":[{"limit_name":"GPT-5.3-Codex-Spark","rate_limit":{"primary_window":{"limit_window_seconds":18000,"used_percent":100},"secondary_window":null}}]}`), c.t)
	if got := s.Health("codex", spark); got != "healthy" {
		t.Fatalf("health = %s", got)
	}
	listed := map[string]float64{}
	for _, w := range s.BuildForModel("codex", spark, "").Providers["codex"].Credentials[0].Windows {
		listed[w.Kind] = w.Remaining
	}
	if left, ok := listed["5h@"+spark]; !ok || left != 0 || listed[KindWeekly] != 0.8 {
		t.Fatalf("windows = %v", listed)
	}
}

// The management snapshot names the models each provider's accounts serve, by the registry, so the
// page can preview a pick for one; the band's snapshot names none.
func TestTheManagementSnapshotListsTheModelsItsAccountsServe(t *testing.T) {
	s, _ := newTestState()
	s.UpdateInventory([]CredInfo{
		{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude", Disabled: true},
		{ID: "c", Provider: "codex"}, {ID: "d", Provider: "codex", Index: "9"},
	})
	s.UpdateRegistry([]Registered{
		{ID: "a", Provider: "claude", Models: []string{"claude-opus-5-5", "Claude-Fable-5-2[1m]"}},
		{ID: "b", Provider: "claude", Models: []string{"claude-haiku-5-5"}},
		{ID: "c", Provider: "codex", Models: []string{"gpt-astra(high)", "gpt-sol"}},
		{ID: "d", Provider: "codex", Index: "4", Models: []string{"gpt-stale"}}, // another login's registration
		{ID: "gone", Provider: "claude", Models: []string{"claude-gone"}},
	})
	snap := s.Build()
	for provider, want := range map[string][]string{
		"claude": {"claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5"},
		"codex":  {"gpt-astra", "gpt-sol"},
	} {
		if got := snap.Providers[provider].Models; !slices.Equal(got, want) {
			t.Errorf("%s models = %q, want %q", provider, got, want)
		}
	}
	for provider, view := range s.BuildForBand("", "", "").Providers {
		if view.Models != nil {
			t.Errorf("the band's %s view names models %q", provider, view.Models)
		}
	}
}

// A provider the proxy holds no account of serves nothing, once both of the host's lists were read:
// until then, or with a credential of the config that only the registry names, nobody can tell.
func TestAProviderWithoutAccountsIsUnserved(t *testing.T) {
	claude := func(s *State) { s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}}) }
	registered := Registered{ID: "a", Provider: "claude", Models: []string{"claude-opus-5-5"}}
	for name, tc := range map[string]struct {
		read       func(s *State)
		want, stop string
	}{
		"both lists read":   {func(s *State) { claude(s); s.UpdateRegistry([]Registered{registered}) }, StopUnserved, StopNoAccount},
		"no account at all": {func(s *State) { s.UpdateInventory(nil); s.UpdateRegistry(nil) }, StopUnserved, StopNoAccount},
		"accounts not read": {func(s *State) { s.UpdateRegistry([]Registered{registered}) }, StopUnchecked, StopNoOffer},
		"registry not read": {claude, StopUnchecked, StopNoOffer},
		"accounts withheld": {func(s *State) {
			claude(s)
			s.UpdateRegistry([]Registered{registered})
			s.InvalidateInventory()
		}, StopUnchecked, StopNoOffer},
		"an account listed twice": {func(s *State) {
			claude(s)
			s.UpdateRegistry([]Registered{registered})
			s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "a", Provider: "claude"}})
		}, StopUnchecked, StopNoOffer},
		"withheld, then taken as empty": {func(s *State) {
			claude(s)
			s.UpdateRegistry(nil)
			s.InvalidateInventory()
			s.UpdateInventory(nil)
		}, StopUnserved, StopNoAccount},
		"registry unanswered": {func(s *State) { claude(s); s.UpdateRegistry([]Registered{registered}); s.RegistryUnanswered() }, StopUnchecked, StopNoOffer},
		// The proxy can still run the model, so no surface may call it unavailable.
		"served by another provider": {func(s *State) {
			claude(s)
			s.UpdateRegistry([]Registered{registered, {ID: "other", Provider: "openrouter", Models: []string{"gpt-6-sol"}}})
		}, StopUnserved, StopNoOffer},
		"a key from the config": {func(s *State) {
			claude(s)
			s.UpdateRegistry([]Registered{registered, {ID: "key", Provider: "codex", Models: []string{"gpt-6-sol"}}})
		}, StopUnchecked, StopNoOffer},
	} {
		t.Run(name, func(t *testing.T) {
			s, _ := newTestState()
			tc.read(s)
			snap := s.BuildForModel("codex", "gpt-6-sol", "")
			if v := snap.Serving; v.Status != tc.want || v.Health != "unknown" || v.Accounts != 0 {
				t.Fatalf("want %s: %+v", tc.want, v)
			}
			if stop := snap.Preview.Stop; stop == nil || stop.Code != tc.stop {
				t.Fatalf("want stop %s: %+v", tc.stop, stop)
			}
		})
	}
}

func TestServingSnapshotSeparatesMembersFromOffers(t *testing.T) {
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{
		{ID: "a", Provider: "codex"}, {ID: "b", Provider: "codex"}, {ID: "c", Provider: "codex", Disabled: true},
		{ID: "d", Provider: "claude"},
	})
	s.MergeWindows("a", "codex", []Window{{Kind: KindWeekly, ObservedAt: c.t}})
	checkedPick(s, PickInput{Provider: "codex", Canonical: "codex:s1", Model: "astra", Candidates: []Candidate{{ID: "offered", Provider: "codex"}}})
	complete := []Registered{
		{ID: "a", Provider: "codex", Models: []string{"ASTRA[1m]"}},
		{ID: "b", Provider: "codex", Models: []string{"sol"}},
		{ID: "d", Provider: "claude", Models: []string{"astra"}},
	}
	for _, tt := range []struct {
		name           string
		registry       []Registered
		status, health string
		count          int
	}{
		{"no registrations", nil, "unchecked", "unknown", 0},
		{"missing peer", complete[:1], "unchecked", "unknown", 1},
		{"wrong provider", append(complete[:1:1], Registered{ID: "b", Provider: "claude", Models: []string{"astra"}}), "unchecked", "unknown", 1},
		{"registry only", append(complete, Registered{ID: "orphan", Provider: "codex", Models: []string{"astra"}}), "unchecked", "unknown", 1},
		{"complete", complete, "checked", "exhausted", 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s.UpdateRegistry(tt.registry)
			v := s.BuildForModel("codex", "Astra(high)", "").Serving
			if v == nil || v.Status != tt.status || v.Health != tt.health || v.Accounts != tt.count || s.Health("codex", "astra") != tt.health {
				t.Fatalf("serving: %+v", v)
			}
			if tt.name == "complete" {
				rows := map[string]string{}
				for _, r := range v.Rows {
					rows[r.ID] = r.Status
				}
				if len(rows) != 3 || rows["a"] != "serving" || rows["b"] != "not_registered" || rows["c"] != "disabled" {
					t.Fatalf("rows: %v", rows)
				}
			}
		})
	}
	s.UpdateInventory(nil)
	if v := s.BuildForModel("codex", "astra", "").Serving; v.Status != "unchecked" || v.Accounts != 0 || v.Health != "unknown" {
		t.Fatalf("no inventory: %+v", v)
	}
}

func TestAccountReferencesSurviveReloginButNeedFreshProof(t *testing.T) {
	const seat = "23456789-2345-4234-8234-bcdef0123456"
	const org = "12345678-1234-4123-8123-abcdef012345"
	// Known answers from SHA-256 of the compact UTF-8 JSON tuples, encoded by Python's base64.
	for _, tc := range []struct{ provider, account, want string }{
		{"claude", "claude:" + seat + "/" + org, "acc_lyLAbCM1RjjyHCkONobwX5NjvuwIAHqTwsHPvev92f4"},
		{"codex", "codex:Team<X>&\"東京", "acc__XZe8-cP3SURmImFi5Vx5Fm_ifg57mw6tJAYtYUQIvA"},
		{"codex", "codex:" + org, "acc_kzRWqejfljv1dCDYw5YwPkc4-pVwbWFfTHgiTYxEFRk"},
	} {
		for _, id := range []string{"first", "renamed.json"} {
			s, _ := newTestState()
			list := []CredInfo{{ID: id, Provider: tc.provider, Email: "synthetic@example.com"}}
			s.UpdateInventory(list)
			s.UpdateRegistry([]Registered{{ID: id, Provider: tc.provider, Models: []string{"m"}}})
			ref := func(s *State) string { return s.BuildForModel(tc.provider, "m", "").Serving.Rows[0].Reference }
			if ref(s) != "" {
				t.Fatal("inferred a reference from inventory")
			}
			s.SetLoginIdentity(list[0], tc.account, "user-synthetic", true)
			if got := ref(s); got != tc.want {
				t.Fatalf("%s: reference %q", tc.provider, got)
			}
			for _, client := range []any{s.BuildForBand("", "m", ""), s.Pool(PoolInput{}), s.TakeLog()} {
				body, err := json.Marshal(client)
				if err != nil || strings.Contains(string(body), "acc_") || strings.Contains(string(body), "user-synthetic") {
					t.Fatalf("reference left management: %s, %v", body, err)
				}
			}
			// The state file keeps the reference for the choice of accounts (accounts.go), never the user.
			if body, err := json.Marshal(s.Export()); err != nil || !strings.Contains(string(body), tc.want) || strings.Contains(string(body), "user-synthetic") {
				t.Fatalf("saved state: %s, %v", body, err)
			}
			restarted, _ := newTestState()
			restarted.Import(s.Export())
			restarted.UpdateInventory(list)
			if ref(restarted) != "" {
				t.Fatal("historical identity granted listing")
			}
			s.SetIdentity(id, "")
			if ref(s) != "" {
				t.Fatal("lost proof retained a reference")
			}
		}
	}
}

func TestDuplicateSeatsShareQuotaOnlyWithinTheirOrganization(t *testing.T) {
	const seat = "claude:23456789-2345-4234-8234-bcdef0123456/"
	const org = "12345678-1234-4123-8123-abcdef012345"
	p := newPool("a", "b", "c")
	p.reg["c"] = seven
	in := p.input(floor(10), fable)
	p.s.UpdateRegistry(in.Registry)
	p.s.SetIdentity("a", seat+org)
	p.s.SetIdentity("b", "claude:"+strings.ToUpper(seat[7:]+org))
	p.s.SetIdentity("c", seat+org)
	p.full("a", win("7d", 75, p.c.t.Add(time.Hour)))
	p.c.add(time.Minute)
	p.full("b", win("7d", 0, p.c.t.Add(59*time.Minute)))
	view := func() *ServingView { return p.s.BuildForModel("claude", fable, "").Serving }
	v := view()
	if v.Accounts != 1 || v.Health != "exhausted" || v.Rows[0].Reference == "" || v.Rows[0].Reference != v.Rows[1].Reference || v.Rows[2].Status != "not_registered" {
		t.Fatalf("one seat: %+v", v)
	}
	if m := p.s.Pool(in).Models[0]; m.Accounts != 1 || verdictText(m) != "short/null" {
		t.Fatalf("weekly: %+v", m)
	}
	p.s.SetIdentity("b", seat+"12345678-1234-4123-8123-abcdef012346")
	v = view()
	if v.Accounts != 2 || v.Health != "healthy" || v.Rows[0].Reference == v.Rows[1].Reference {
		t.Fatalf("different organization: %+v", v)
	}
	p.s.SetIdentity("a", seat)
	if v := view(); v.Rows[0].Reference != "" || v.Rows[0].ReferenceReason != "identity_unverified" {
		t.Fatalf("missing organization: %+v", v)
	}
}

func TestSharedProjectGivesNoBalanceOrControl(t *testing.T) {
	s, _ := newTestState()
	s.UpdateInventory([]CredInfo{
		{ID: "a", Provider: "gemini", ProjectID: "shared"},
		{ID: "b", Provider: "gemini", ProjectID: "shared"},
		{ID: "c", Provider: "gemini", ProjectID: "unrelated"},
	})
	s.UpdateRegistry([]Registered{
		{ID: "a", Provider: "gemini", Models: []string{"flash"}},
		{ID: "b", Provider: "gemini", Models: []string{"flash"}},
		{ID: "c", Provider: "gemini", Models: []string{"flash"}},
	})
	v := s.BuildForModel("gemini", "flash", "").Serving
	if v.Accounts != 3 || v.Scopes != 2 || v.Health != "unknown" {
		t.Fatalf("project counts: %+v", v)
	}
	for _, r := range v.Rows {
		if r.Reference != "" {
			t.Fatal("Google reference")
		}
	}
	if d := checkedPick(s, PickInput{Canonical: "s", Model: "flash", Candidates: []Candidate{{ID: "a", Provider: "gemini"}, credA}}); d.Handled {
		t.Fatalf("mixed pick: %+v", d)
	}
}

func TestPoolRejectsContradictoryMembership(t *testing.T) {
	p := newPool("a")
	p.full("a", win("7d", 0, poolNow.Add(time.Hour)))
	in := p.input(floor(10), opus)
	in.Registry[0].Provider = "codex"
	if m := p.s.Pool(in).Models[0]; verdictText(m) != "unmeasured/registry" || m.Accounts != 0 {
		t.Fatalf("wrong provider: %+v", m)
	}
	in = p.input(floor(10), opus)
	in.Registry[0].Models = []string{"Claude-Opus-5-5[1m]"}
	if m := p.s.Pool(in).Models[0]; verdictText(m) != "short/null" || m.Accounts != 1 {
		t.Fatalf("normalized weekly verdict: %+v", m)
	}
}

func TestModelHealthRequiresFreshZeroAndUnambiguousMembership(t *testing.T) {
	p := newPool("a")
	p.s.UpdateRegistry(p.input(nil, opus).Registry)
	p.s.SetIdentity("a", "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345")
	p.s.SetPlan("a", "claude", "Team")
	p.list[0].Unavailable = true
	p.list[0].NextRetryAfter = p.c.t.Add(time.Hour)
	p.s.UpdateInventory(p.list)
	reset := p.c.t.Add(3 * time.Hour)
	check := func(step, want string) {
		t.Helper()
		if got := p.s.Health("claude", opus); got != want {
			t.Errorf("%s: %s, want %s", step, got, want)
		}
	}
	check("cooldown, no reading", "unknown")
	p.full("a", win("5h", 5, reset), win("7d", 80, reset))
	check("low quota despite cooldown", "healthy")
	p.c.add(time.Minute)
	p.full("a", win("5h", 0, reset), win("7d", 80, reset))
	check("fresh zero", "exhausted")
	p.c.add(time.Second)
	p.full("a", win("5h", 85, reset), win("7d", 80, reset))
	check("awaiting confirmation", "unknown")
	p.c.add(time.Minute)
	p.s.SetPlan("a", "claude", "Max")
	check("new plan", "unknown")
	p.c.add(time.Second)
	p.full("a", win("7d", 0, reset))
	check("fresh zero after change", "exhausted")
	p.s.UpdateInventory(append(p.list, p.list[0]))
	if v := p.s.BuildForModel("claude", opus, "").Serving; v.Status != "unchecked" || v.Health != "unknown" || v.Accounts != 0 || len(v.Rows) > 0 && v.Rows[0].Reference != "" {
		t.Fatalf("ambiguous inventory: %+v", v)
	}
}

func TestOnlyWellFormedClaudeComponentsCanIdentifyASeat(t *testing.T) {
	p := newPool("a")
	p.s.UpdateRegistry(p.input(nil, opus).Registry)
	const seat = "23456789-2345-4234-8234-bcdef0123456"
	const org = "12345678-1234-4123-8123-abcdef012345"
	for _, account := range []string{"claude:/" + org, "claude:" + seat + "/x" + org + "y", "claude:" + seat + "/00000000-0000-0000-0000-000000000000", "codex:" + org} {
		p.s.SetIdentity("a", account)
		if r := p.s.BuildForModel("claude", opus, "").Serving.Rows[0]; r.Reference != "" {
			t.Errorf("invalid identity %q: %+v", account, r)
		}
	}
}

func TestNewDurationOnADuplicateSupersedesTheOldLimit(t *testing.T) {
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{{ID: "old", Provider: "codex"}, {ID: "new", Provider: "codex"}})
	s.UpdateRegistry([]Registered{{ID: "old", Provider: "codex", Models: []string{"astra"}}, {ID: "new", Provider: "codex", Models: []string{"astra"}}})
	for _, id := range []string{"old", "new"} {
		s.SetIdentity(id, "codex:Workspace-X")
	}
	s.ReadUsage("old", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":2592000,"used_percent":100},"secondary_window":null}}`), c.t)
	c.add(time.Minute)
	s.ReadUsage("new", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":25},"secondary_window":null}}`), c.t)
	if got := s.Health("codex", "astra"); got != "healthy" {
		t.Fatalf("superseded month blocked the current week: %s", got)
	}
}

// usedUpWith is a Claude usage answer with the week used up and 5-hour quota left, plus the given
// top-level members.
func usedUpWith(c *clock, rest string) []byte {
	return []byte(`{"five_hour":{"utilization":40,"resets_at":"` + c.t.Add(time.Hour).Format(time.RFC3339) +
		`"},"seven_day":{"utilization":100,"resets_at":"` + c.t.Add(48*time.Hour).Format(time.RFC3339) + `"}` + rest + `}`)
}

// extraOf is the serving view's extra usage evidence of one row, nil without one.
func extraOf(t *testing.T, s *State, id string) *ExtraUsage {
	t.Helper()
	for _, row := range s.BuildForModel("claude", "claude-opus-5-5", "").Serving.Rows {
		if row.ID == id {
			return row.ExtraUsage
		}
	}
	t.Fatalf("no row %s", id)
	return nil
}

func claudeServing(ids ...string) *State {
	s, _ := newTestState()
	return claudeServingAt(s, ids...)
}

func claudeServingAt(s *State, ids ...string) *State {
	var list []CredInfo
	var reg []Registered
	for _, id := range ids {
		list = append(list, CredInfo{ID: id, Provider: "claude"})
		reg = append(reg, Registered{ID: id, Provider: "claude", Models: []string{"claude-opus-5-5"}})
	}
	s.UpdateInventory(list)
	s.UpdateRegistry(reg)
	return s
}

// provenMembers is the extra usage shape proof P1 found, in its order, with made-up values: on,
// with a quarter of its limit spent.
var provenMembers = [][2]string{
	{"is_enabled", "true"}, {"monthly_limit", "5000"}, {"used_credits", "1250.0"}, {"utilization", "25.0"},
	{"currency", `"USD"`}, {"decimal_places", "2"}, {"disabled_reason", "null"}, {"user_disabled", "false"},
	{"spend_limit_reached", "false"}, {"credits_can_pay", `"made-up"`}, {"credits_ever_enabled", "true"},
	{"daily", "null"}, {"weekly", "null"},
}

// proven is the proven shape with members changed: "name=value" sets one, in place or at the end,
// "-name" drops it, and "+name=value" adds it again after the others.
func proven(changes ...string) string {
	members := slices.Clone(provenMembers)
	for _, change := range changes {
		name, value, _ := strings.Cut(strings.TrimLeft(change, "+-"), "=")
		switch i := slices.IndexFunc(members, func(m [2]string) bool { return m[0] == name }); {
		case change[0] == '-':
			members = slices.Delete(members, i, i+1)
		case change[0] == '+' || i < 0:
			members = append(members, [2]string{name, value})
		default:
			members[i][1] = value
		}
	}
	var out []string
	for _, m := range members {
		out = append(out, `"`+m[0]+`":`+m[1])
	}
	return "{" + strings.Join(out, ",") + "}"
}

// extra_usage is decoded only in the shape one real answer proved: each shape below is that shape
// with one thing changed, so one rule decides it. Off needs an explicit false, some left a tie
// between use, cap and ratio and the provider's own word that the limit is not reached, and
// nothing outside the shape costs the reading its windows.
func TestExtraUsageReadsOnlyTheProvenShape(t *testing.T) {
	const on, off, unknown = "on", "off", "unknown"
	for _, tc := range []struct {
		name, extra             string
		enabled, left, unproven string
	}{
		{"nothing changed", proven(), on, "some", ""},
		{"zero use with a zero ratio", proven("used_credits=0.0", "utilization=0.0"), on, "some", ""},
		{"zero use with a null ratio", proven("used_credits=0.0", "utilization=null"), on, unknown, "tie"},
		{"ratio written long", proven("monthly_limit=3000", "used_credits=100.0", "utilization=3.333333333333333"), on, "some", ""},
		{"use at the cap, limit reached", proven("used_credits=5000.0", "utilization=100.0", "spend_limit_reached=true"), on, "none", ""},
		{"use at the cap, limit not reached", proven("used_credits=5000.0", "utilization=100.0"), on, "none", ""},
		{"use above the cap", proven("used_credits=5200.0", "utilization=104.0"), on, "none", ""},
		{"use on another scale", proven("used_credits=12.5"), on, unknown, "tie"},
		{"use written whole, ratio from a finer spend", proven("utilization=25.008"), on, "some", ""},
		{"ratio finer than the written use allows", proven("utilization=25.013"), on, unknown, "tie"},
		{"a real fraction digit keeps the proof's allowance", proven("used_credits=1250.5", "utilization=25.018"), on, unknown, "tie"},
		{"zero use with the ratio at 100", proven("monthly_limit=1", "used_credits=0.0", "utilization=100.0"), on, unknown, "tie"},
		{"use above the cap with the ratio clamped", proven("used_credits=5200.0", "utilization=100.0"), on, unknown, "tie"},
		{"ratio as a share and use in whole units, limit reached", proven("used_credits=50.0", "utilization=1.0", "spend_limit_reached=true"), on, unknown, "state"},
		{"ratio as a share and use in whole units, no word", proven("used_credits=50.0", "utilization=1.0", "-spend_limit_reached"), on, unknown, "state"},
		{"ratio null", proven("utilization=null"), on, unknown, "tie"},
		{"ratio missing", proven("-utilization"), on, unknown, "tie"},
		{"ratio quoted", proven(`utilization="25.0"`), on, unknown, "tie"},
		{"ratio negative", proven("utilization=-25.0"), on, unknown, "tie"},
		{"ratio inconsistent", proven("used_credits=2500.0", "utilization=3.0"), on, unknown, "tie"},
		{"percentage alone", proven("-monthly_limit", "-used_credits"), on, unknown, "limit"},
		{"cap null", proven("monthly_limit=null"), on, unknown, "limit"},
		{"cap missing", proven("-monthly_limit"), on, unknown, "limit"},
		{"cap zero", proven("monthly_limit=0"), on, unknown, "limit"},
		{"cap negative", proven("monthly_limit=-100"), on, unknown, "limit"},
		{"cap quoted", proven(`monthly_limit="5000"`), on, unknown, "limit"},
		{"cap unbounded", proven("monthly_limit=1e999"), on, unknown, "limit"},
		{"cap with an exponent", proven("monthly_limit=5e3"), on, unknown, "limit"},
		{"cap as a word", proven(`monthly_limit="unlimited"`), on, unknown, "limit"},
		{"use null", proven("used_credits=null"), on, unknown, "use"},
		{"use missing", proven("-used_credits"), on, unknown, "use"},
		{"use negative", proven("used_credits=-1.0"), on, unknown, "use"},
		{"use quoted", proven(`used_credits="1250.0"`), on, unknown, "use"},
		{"currency missing", proven("-currency"), on, unknown, "currency"},
		{"currency null", proven("currency=null"), on, unknown, "currency"},
		{"another currency", proven(`currency="EUR"`), on, unknown, "currency"},
		{"daily limit set", proven(`daily={"limit":1}`), on, unknown, "state"},
		{"weekly limit set", proven(`weekly={"limit":1}`), on, unknown, "state"},
		{"limit-reached word not a boolean", proven(`spend_limit_reached="no"`), on, unknown, "state"},
		{"limit reached below the cap", proven("spend_limit_reached=true"), on, unknown, "state"},
		{"no limit-reached word below the cap", proven("-spend_limit_reached"), on, unknown, "state"},
		{"no limit-reached word at the cap", proven("used_credits=5000.0", "utilization=100.0", "-spend_limit_reached"), on, "none", ""},
		{"turned off by the user", proven("user_disabled=true"), unknown, unknown, "state"},
		{"a reason it is disabled", proven(`disabled_reason="made_up"`), unknown, unknown, "state"},
		{"flag false", proven("is_enabled=false"), off, unknown, ""},
		{"flag false without numbers", `{"is_enabled":false}`, off, unknown, ""},
		{"flag false with another currency", proven("is_enabled=false", `currency="EUR"`), off, unknown, ""},
		{"flag missing", proven("-is_enabled"), unknown, unknown, "flag"},
		{"flag null", proven("is_enabled=null"), unknown, unknown, "flag"},
		{"flag as text", proven(`is_enabled="true"`), unknown, unknown, "flag"},
		{"flag twice", proven("+is_enabled=true"), unknown, unknown, "shape"},
		{"flag false then true", proven("is_enabled=false", "+is_enabled=true"), unknown, unknown, "shape"},
		{"cap twice", proven("+monthly_limit=5000"), unknown, unknown, "shape"},
		{"another case of the flag", proven("IS_ENABLED=false"), on, "some", ""},
		{"null", "null", unknown, unknown, "shape"},
		{"a list", "[true]", unknown, unknown, "shape"},
		{"a word", `"enabled"`, unknown, unknown, "shape"},
		{"empty", "{}", unknown, unknown, "flag"},
		{"no state members", proven("-user_disabled", "-disabled_reason", "-daily", "-weekly"), on, "some", ""},
		{"a member not read added", proven(`made_up={"x":1}`), on, "some", ""},
		{"a member not read removed", proven("-decimal_places", "-credits_can_pay"), on, "some", ""},
		{"a member not read changed", proven("decimal_places=9", "credits_ever_enabled=false"), on, "some", ""},
		{"a member not read twice", proven("+decimal_places=2"), on, "some", ""},
		{"spaced as a person would write it", strings.ReplaceAll(strings.ReplaceAll(proven(), ":", ": "), ",", " , "), on, "some", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := newTestState()
			claudeServingAt(s, "a")
			if !s.ReadUsage("a", "claude", usedUpWith(c, `,"extra_usage":`+tc.extra), c.t) {
				t.Fatal("extra usage cost the reading")
			}
			code := map[string]string{"some": "extra_usage_some_left", "none": "extra_usage_used_up"}[tc.left]
			switch {
			case tc.enabled == off:
				code = "extra_usage_off"
			case tc.enabled == unknown:
				code = "extra_usage_unverified"
			case tc.left == unknown:
				code = "extra_usage_left_unknown"
			}
			e := extraOf(t, s, "a")
			if e == nil || e.Enabled != tc.enabled || e.Left != tc.left || e.ReasonCode != code || e.Params["unproven"] != tc.unproven ||
				e.Stale || !e.ReadAt.Equal(c.t) {
				t.Fatalf("want %s %s %s %q: %+v", tc.enabled, tc.left, code, tc.unproven, e)
			}
			w := s.Build().Providers["claude"].Credentials[0].Windows
			if len(w) != 2 || w[0].Remaining != .6 || w[1].Remaining != 0 || s.Health("claude", "claude-opus-5-5") != "exhausted" {
				t.Fatalf("windows: %+v", w)
			}
		})
	}
	t.Run("extra_usage twice in the body", func(t *testing.T) {
		s, c := newTestState()
		claudeServingAt(s, "a")
		s.ReadUsage("a", "claude", usedUpWith(c, `,"extra_usage":`+proven("is_enabled=false")+`,"extra_usage":`+proven()), c.t)
		if e := extraOf(t, s, "a"); e.ReasonCode != "extra_usage_unverified" || e.Params["unproven"] != "shape" || e.Enabled != "unknown" {
			t.Fatalf("%+v", e)
		}
	})
	s, c := newTestState()
	claudeServingAt(s, "a")
	if e := extraOf(t, s, "a"); e == nil || e.ReasonCode != "extra_usage_unread" || e.ReadAt != nil || e.Enabled != "unknown" || e.Left != "unknown" {
		t.Fatalf("before a reading: %+v", e)
	}
	s.ReadUsage("a", "claude", usedUpWith(c, ""), c.t)
	if e := extraOf(t, s, "a"); e.ReasonCode != "extra_usage_absent" || e.Enabled != "unknown" || e.Left != "unknown" || e.Params != nil {
		t.Fatalf("without the key: %+v", e)
	}
}

// A reading keeps its own age and its categories: fresh up to the polls' age limit, then stale. Nothing but a newer
// usage reading renews it, and anything that makes it doubtful makes it stale at once.
func TestExtraUsageAgesWithoutRenewal(t *testing.T) {
	verified := `,"extra_usage":` + proven()
	read := func() (*State, *clock, time.Time) {
		s, c := newTestState()
		claudeServingAt(s, "a")
		s.ReadUsage("a", "claude", usedUpWith(c, verified), c.t)
		return s, c, c.t
	}
	check := func(t *testing.T, s *State, at time.Time, code string, stale bool) {
		t.Helper()
		e := extraOf(t, s, "a")
		if e == nil || e.ReasonCode != code || e.Stale != stale || e.ReadAt == nil || !e.ReadAt.Equal(at) ||
			code == "extra_usage_some_left" && (e.Enabled != "on" || e.Left != "some") {
			t.Fatalf("want %s stale=%t at %s: %+v", code, stale, at, e)
		}
	}

	s, c, at := read()
	limit := time.Duration(2*shipped.IdlePollMinutes+5) * time.Minute
	c.add(limit)
	check(t, s, at, "extra_usage_some_left", false)
	c.add(time.Nanosecond)
	check(t, s, at, "extra_usage_some_left", true)

	for _, tc := range []struct {
		name  string
		after func(s *State, c *clock)
		code  string
		stale bool
	}{
		{"response headers", func(s *State, c *clock) {
			h := http.Header{}
			h.Set("Anthropic-Ratelimit-Unified-7d-Utilization", "1")
			s.Observe(Usage{AuthID: "a", Provider: "claude", ResponseHeader: h, RequestedAt: c.t})
		}, "extra_usage_some_left", false},
		{"the same plan read again", func(s *State, c *clock) { s.SetPlan("a", "claude", "Max 20x"); s.SetPlan("a", "claude", "Max 20x") }, "extra_usage_some_left", false},
		{"an older answer arriving late", func(s *State, c *clock) { s.ReadUsage("a", "claude", usedUpWith(c, ""), c.t.Add(-2*time.Minute)) }, "extra_usage_some_left", false},
		{"a failed read", func(s *State, c *clock) { s.NoteReadAt("a", "network", 0, c.t) }, "extra_usage_some_left", true},
		{"a refused read", func(s *State, c *clock) { s.NoteReadAt("a", "refused", 401, c.t) }, "extra_usage_some_left", true},
		{"a timed-out read", func(s *State, c *clock) { s.NoteReadAt("a", "late", 0, c.t) }, "extra_usage_some_left", true},
		{"an unreadable answer", func(s *State, c *clock) { s.ReadUsage("a", "claude", []byte(`{"error":"made up"}`), c.t) }, "extra_usage_some_left", true},
		{"a plan change", func(s *State, c *clock) { s.SetPlan("a", "claude", "Pro"); s.SetPlan("a", "claude", "Max 20x") }, "extra_usage_some_left", true},
		{"a refusal of a request", func(s *State, c *clock) {
			s.Observe(Usage{AuthID: "a", Provider: "claude", Model: "claude-opus-5-5", RequestedAt: c.t, Failed: true, StatusCode: http.StatusTooManyRequests})
		}, "extra_usage_some_left", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c, at := read()
			c.add(time.Minute)
			tc.after(s, c)
			c.add(time.Minute)
			check(t, s, at, tc.code, tc.stale)
		})
	}

	t.Run("a newer reading without it", func(t *testing.T) {
		s, c, _ := read()
		s.NoteReadAt("a", "network", 0, c.t)
		c.add(time.Minute)
		s.ReadUsage("a", "claude", usedUpWith(c, ""), c.t)
		check(t, s, c.t, "extra_usage_absent", false)
	})
	t.Run("dated ahead of now", func(t *testing.T) {
		s, c := newTestState()
		claudeServingAt(s, "a")
		s.ReadUsage("a", "claude", usedUpWith(c, verified), c.t.Add(time.Minute))
		check(t, s, c.t.Add(time.Minute), "extra_usage_some_left", true)
	})
	t.Run("another account signs in", func(t *testing.T) {
		s, c, _ := read()
		s.SetIdentity("a", "claude:seat-1/org-1")
		s.ReadUsage("a", "claude", usedUpWith(c, verified), c.t)
		s.SetIdentity("a", "claude:seat-2/org-1")
		if e := extraOf(t, s, "a"); e.ReasonCode != "extra_usage_unread" || e.ReadAt != nil {
			t.Fatalf("a new login inherited the reading: %+v", e)
		}
	})
	t.Run("a restart", func(t *testing.T) {
		s, c, _ := read()
		saved, _ := json.Marshal(s.Export())
		if strings.Contains(string(saved), "extra") {
			t.Fatalf("extra usage reached the state file: %s", saved)
		}
		restarted := New("boot-2", c.now)
		restarted.Import(s.Export())
		claudeServingAt(restarted, "a")
		if e := extraOf(t, restarted, "a"); e.ReasonCode != "extra_usage_unread" || e.ReadAt != nil {
			t.Fatalf("a reading survived the restart: %+v", e)
		}
	})
	t.Run("disabled or removed", func(t *testing.T) {
		s, _, _ := read()
		s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude", Disabled: true}})
		if e := extraOf(t, s, "a"); e != nil {
			t.Fatalf("a disabled account kept evidence: %+v", e)
		}
		s.UpdateInventory(nil)
		if rows := s.BuildForModel("claude", "claude-opus-5-5", "").Serving.Rows; len(rows) != 1 || rows[0].ExtraUsage != nil {
			t.Fatalf("a removed account kept evidence: %+v", rows)
		}
	})
}

// Sign-ins of one seat show one reading, the latest; another organization's seat with the same
// account never shares it, and a sign-in that cannot be identified keeps its own.
func TestExtraUsageCountsOnceAndStaysWithItsSeat(t *testing.T) {
	const seat = "claude:23456789-2345-4234-8234-bcdef0123456/"
	s, c := newTestState()
	claudeServingAt(s, "a", "b", "c", "d")
	s.SetIdentity("a", seat+"12345678-1234-4123-8123-abcdef012345")
	s.SetIdentity("b", seat+"12345678-1234-4123-8123-abcdef012345")
	s.SetIdentity("c", seat+"99999999-1234-4123-8123-abcdef012345")
	s.ReadUsage("a", "claude", usedUpWith(c, `,"extra_usage":`+proven()), c.t)
	c.add(time.Minute)
	s.ReadUsage("b", "claude", usedUpWith(c, ""), c.t)
	rows := map[string]ServingRow{}
	for _, row := range s.BuildForModel("claude", "claude-opus-5-5", "").Serving.Rows {
		rows[row.ID] = row
	}
	if a := rows["a"].ExtraUsage; a == nil || a.ReasonCode != "extra_usage_absent" || !a.ReadAt.Equal(c.t) {
		t.Fatalf("the seat's latest reading: %+v", rows["a"])
	}
	if rows["b"].Status != "same_account" || rows["b"].ExtraUsage != nil {
		t.Fatalf("the duplicate counted twice: %+v", rows["b"])
	}
	for _, id := range []string{"c", "d"} {
		if e := rows[id].ExtraUsage; e == nil || e.ReasonCode != "extra_usage_unread" {
			t.Fatalf("%s took another seat's reading: %+v", id, rows[id])
		}
	}
}

// The reading shown once for a seat goes stale when the account turns a request away for quota or
// its plan changes on any of its sign-ins after it; a newer reading renews it. A read that fails
// on another sign-in's own login says nothing of the account and leaves it current.
func TestExtraUsageStalesOnAnySignInOfItsSeat(t *testing.T) {
	const login = "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345"
	extra := `,"extra_usage":` + proven()
	read := func() (*State, *clock, time.Time) {
		s, c := newTestState()
		claudeServingAt(s, "a", "b")
		s.SetIdentity("a", login)
		s.SetIdentity("b", login)
		for _, id := range []string{"a", "b"} {
			s.ReadUsage(id, "claude", usedUpWith(c, extra), c.t)
		}
		if e := extraOf(t, s, "a"); e == nil || e.Stale || extraOf(t, s, "b") != nil {
			t.Fatalf("a is not the counted row: %+v", e)
		}
		return s, c, c.t
	}
	for _, tc := range []struct {
		name  string
		after func(s *State, c *clock)
		stale bool
	}{
		{"a refusal of a request", func(s *State, c *clock) {
			s.Observe(Usage{AuthID: "b", Provider: "claude", Model: "claude-opus-5-5", RequestedAt: c.t, Failed: true, StatusCode: http.StatusTooManyRequests})
		}, true},
		{"a plan change", func(s *State, c *clock) { s.SetPlan("b", "claude", "Pro"); s.SetPlan("b", "claude", "Max 20x") }, true},
		{"a refused read", func(s *State, c *clock) { s.NoteReadAt("b", "refused", 401, c.t) }, false},
		{"a missing login", func(s *State, c *clock) { s.NoteReadAt("b", "login", 0, c.t) }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c, at := read()
			c.add(time.Minute)
			tc.after(s, c)
			if e := extraOf(t, s, "a"); e == nil || e.Stale != tc.stale || !e.ReadAt.Equal(at) {
				t.Fatalf("want stale=%t: %+v", tc.stale, e)
			}
			c.add(time.Minute)
			s.ReadUsage("a", "claude", usedUpWith(c, extra), c.t)
			if e := extraOf(t, s, "a"); e == nil || e.Stale || !e.ReadAt.Equal(c.t) {
				t.Fatalf("a newer reading did not renew it: %+v", e)
			}
		})
	}

	// A revoked sign-in is refused on every tick, between the working one's reads and in the same
	// batch, in either order; the working one's reading stays current throughout.
	for _, bFirst := range []bool{false, true} {
		s, c, _ := read()
		for tick := 0; tick < 6; tick++ {
			c.add(time.Minute)
			if tick%3 == 2 {
				if bFirst {
					s.NoteReadAt("b", "refused", 401, c.t)
				}
				s.ReadUsage("a", "claude", usedUpWith(c, extra), c.t)
				s.NoteReadAt("a", "", 200, c.t)
				if !bFirst {
					s.NoteReadAt("b", "refused", 401, c.t)
				}
			} else {
				s.NoteReadAt("b", "refused", 401, c.t)
			}
			if e := extraOf(t, s, "a"); e == nil || e.Stale {
				t.Fatalf("b first %t, tick %d: a revoked sign-in staled the account: %+v", bFirst, tick, e)
			}
		}
	}
}

// What outdated the seat's reading stays true of the account once the sign-in it happened on leaves.
func TestExtraUsageStaysStaleWhenTheSignInThatOutdatedItLeaves(t *testing.T) {
	const org = "claude:23456789-2345-4234-8234-bcdef0123456/"
	events := map[string]func(s *State, c *clock){
		"a refusal": func(s *State, c *clock) {
			s.Observe(Usage{AuthID: "b", Provider: "claude", Model: "claude-opus-5-5", RequestedAt: c.t, Failed: true, StatusCode: http.StatusTooManyRequests})
		},
		"a plan change": func(s *State, c *clock) { s.SetPlan("b", "claude", "Pro"); s.SetPlan("b", "claude", "Max 20x") },
	}
	exits := map[string]func(s *State){
		"disabled": func(s *State) {
			s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude", Disabled: true}})
		},
		"removed":             func(s *State) { s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}}) },
		"signed in elsewhere": func(s *State) { s.SetIdentity("b", org+"99999999-1234-4123-8123-abcdef012345") },
	}
	for event, happen := range events {
		for exit, leave := range exits {
			t.Run(event+", "+exit, func(t *testing.T) {
				s, c := newTestState()
				claudeServingAt(s, "a", "b")
				for _, id := range []string{"a", "b"} {
					s.SetIdentity(id, org+"12345678-1234-4123-8123-abcdef012345")
					s.ReadUsage(id, "claude", usedUpWith(c, `,"extra_usage":`+proven()), c.t)
				}
				at := c.t
				c.add(time.Minute)
				happen(s, c)
				leave(s)
				if e := extraOf(t, s, "a"); e == nil || !e.Stale || !e.ReadAt.Equal(at) {
					t.Fatalf("the outdated reading: %+v", e)
				}
				c.add(time.Minute)
				s.ReadUsage("a", "claude", usedUpWith(c, `,"extra_usage":`+proven()), c.t)
				if e := extraOf(t, s, "a"); e == nil || e.Stale || !e.ReadAt.Equal(c.t) {
					t.Fatalf("a newer reading did not renew it: %+v", e)
				}
			})
		}
	}
}

// The serving row reads the whole seat, as the decision rows do: a sign-in of the seat that
// serves another model only still gives the latest reading and stales it, while health reads only
// the sign-ins that serve this model. A disabled sign-in and another seat's stand apart.
func TestExtraUsageReadsTheWholeSeatOfTheServingRow(t *testing.T) {
	const (
		org    = "claude:23456789-2345-4234-8234-bcdef0123456/"
		seat   = org + "12345678-1234-4123-8123-abcdef012345"
		other  = org + "99999999-1234-4123-8123-abcdef012345"
		sonnet = "claude-sonnet-5-5"
	)
	someLeft, usedUp := `,"extra_usage":`+proven(), `,"extra_usage":`+proven("used_credits=5000.0", "utilization=100.0")
	// a serves the model; b, of the seat given, serves another model only.
	fixture := func(bSeat string, bDisabled bool) (*State, *clock) {
		s, c := newTestState()
		s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}})
		s.UpdateRegistry([]Registered{
			{ID: "a", Provider: "claude", Models: []string{"claude-opus-5-5"}},
			{ID: "b", Provider: "claude", Models: []string{sonnet}},
		})
		s.SetIdentity("a", seat)
		s.SetIdentity("b", bSeat)
		if bDisabled {
			s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude", Disabled: true}})
		}
		return s, c
	}
	refuse := func(s *State, c *clock) {
		s.Observe(Usage{AuthID: "b", Provider: "claude", Model: sonnet, RequestedAt: c.t, Failed: true, StatusCode: http.StatusTooManyRequests})
	}
	changePlan := func(s *State) { s.SetPlan("b", "claude", "Pro"); s.SetPlan("b", "claude", "Max 20x") }
	t0 := time.Date(2026, 10, 4, 12, 0, 0, 0, time.UTC)
	t1 := t0.Add(time.Minute)
	for _, tc := range []struct {
		name  string
		run   func(s *State, c *clock)
		code  string
		at    time.Time
		stale bool
	}{
		{"nothing after", func(s *State, c *clock) {}, "extra_usage_some_left", t0, false},
		{"b turns a request away for quota", func(s *State, c *clock) { c.add(time.Minute); refuse(s, c) }, "extra_usage_some_left", t0, true},
		{"b's plan changes", func(s *State, c *clock) { c.add(time.Minute); changePlan(s) }, "extra_usage_some_left", t0, true},
		{"b is read again later", func(s *State, c *clock) {
			c.add(time.Minute)
			s.ReadUsage("b", "claude", usedUpWith(c, usedUp), c.t)
		}, "extra_usage_used_up", t1, false},
		{"b is read again later, then b's read fails", func(s *State, c *clock) {
			c.add(time.Minute)
			s.ReadUsage("b", "claude", usedUpWith(c, usedUp), c.t)
			c.add(time.Minute)
			s.NoteReadAt("b", "network", 0, c.t)
		}, "extra_usage_used_up", t1, true},
		{"b is read again later, then a's read fails", func(s *State, c *clock) {
			c.add(time.Minute)
			s.ReadUsage("b", "claude", usedUpWith(c, usedUp), c.t)
			c.add(time.Minute)
			s.NoteReadAt("a", "network", 0, c.t)
		}, "extra_usage_used_up", t1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, c := fixture(seat, false)
			s.ReadUsage("a", "claude", usedUpWith(c, someLeft), c.t)
			s.ReadUsage("b", "claude", usedUpWith(c, someLeft), c.t)
			tc.run(s, c)
			if e := extraOf(t, s, "a"); e == nil || e.ReasonCode != tc.code || !e.ReadAt.Equal(tc.at) || e.Stale != tc.stale {
				t.Fatalf("want %s at %s stale=%t: %+v", tc.code, tc.at.Format(time.TimeOnly), tc.stale, e)
			}
		})
	}
	t.Run("only b is read", func(t *testing.T) {
		s, c := fixture(seat, false)
		s.ReadUsage("b", "claude", usedUpWith(c, usedUp), c.t)
		if e := extraOf(t, s, "a"); e == nil || e.ReasonCode != "extra_usage_used_up" || !e.ReadAt.Equal(t0) || e.Stale {
			t.Fatalf("b's reading: %+v", e)
		}
	})
	for _, ctl := range []struct {
		name     string
		seat     string
		disabled bool
	}{{"b disabled", seat, true}, {"b on another seat", other, false}} {
		t.Run(ctl.name, func(t *testing.T) {
			s, c := fixture(ctl.seat, ctl.disabled)
			s.ReadUsage("a", "claude", usedUpWith(c, someLeft), c.t)
			c.add(time.Minute)
			s.ReadUsage("b", "claude", usedUpWith(c, usedUp), c.t)
			c.add(time.Minute)
			refuse(s, c)
			changePlan(s)
			s.NoteReadAt("b", "network", 0, c.t)
			if e := extraOf(t, s, "a"); e == nil || e.ReasonCode != "extra_usage_some_left" || !e.ReadAt.Equal(t0) || e.Stale {
				t.Fatalf("a's own reading: %+v", e)
			}
		})
	}
}

// withoutExtraUsage is a model snapshot's serving view and preview with extra usage taken off
// every row, the one member a reading may change.
func withoutExtraUsage(t *testing.T, snap Snapshot) string {
	t.Helper()
	v, d := *snap.Serving, *snap.Preview
	v.Rows, d.Rows = slices.Clone(v.Rows), slices.Clone(d.Rows)
	for i := range v.Rows {
		v.Rows[i].ExtraUsage = nil
	}
	for i := range d.Rows {
		d.Rows[i].ExtraUsage = nil
	}
	out, err := json.Marshal([]any{v, d})
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// Reading the whole seat for extra usage moves nothing else: with and without the member, before
// and after a sign-in of the seat that serves another model turns a request away, the serving view
// but extra usage, the preview, the pick, the pool, the band and the state file are the same. And
// health still reads only the sign-ins that serve the model: a used-up week on a sign-in of the
// seat that serves another model leaves the view as it is with that sign-in on another seat.
func TestTheSeatReadingMovesNothingElse(t *testing.T) {
	const (
		org    = "claude:23456789-2345-4234-8234-bcdef0123456/"
		seat   = org + "12345678-1234-4123-8123-abcdef012345"
		other  = org + "99999999-1234-4123-8123-abcdef012345"
		sonnet = "claude-sonnet-5-5"
	)
	week := func(c *clock, used int, rest string) []byte {
		return []byte(`{"five_hour":{"utilization":40,"resets_at":"` + c.t.Add(time.Hour).Format(time.RFC3339) +
			`"},"seven_day":{"utilization":` + strconv.Itoa(used) + `,"resets_at":"` + c.t.Add(48*time.Hour).Format(time.RFC3339) + `"}` + rest + `}`)
	}
	// a serves the model with quota left; b, of the seat given, serves another model only, used up.
	fixture := func(bSeat, extra string) (*State, *clock) {
		s, c := newTestState()
		s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}})
		s.UpdateRegistry([]Registered{
			{ID: "a", Provider: "claude", Models: []string{"claude-opus-5-5"}},
			{ID: "b", Provider: "claude", Models: []string{sonnet}},
		})
		s.SetIdentity("a", seat)
		s.SetIdentity("b", bSeat)
		s.ReadUsage("a", "claude", week(c, 50, extra), c.t)
		s.ReadUsage("b", "claude", week(c, 100, extra), c.t)
		return s, c
	}
	record := func(extra string, refused bool) (out []string) {
		s, c := fixture(seat, extra)
		if refused {
			c.add(time.Minute)
			s.Observe(Usage{AuthID: "b", Provider: "claude", Model: sonnet, RequestedAt: c.t, Failed: true, StatusCode: http.StatusTooManyRequests})
		}
		c.add(time.Minute)
		add := func(v any) {
			b, err := json.Marshal(v)
			if err != nil {
				t.Fatal(err)
			}
			out = append(out, string(b))
		}
		snap := s.BuildForModel("claude", "claude-opus-5-5", "")
		out = append(out, withoutExtraUsage(t, snap))
		add(s.Pool(PoolInput{}))
		add(s.BuildForBand("", "claude-opus-5-5", ""))
		add(s.Export())
		add(checkedPick(s, PickInput{Provider: "claude", Model: "claude-opus-5-5", Canonical: "claude:s1",
			Candidates: []Candidate{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}}}))
		add(s.Export())
		return out
	}
	for _, refused := range []bool{false, true} {
		for _, extra := range []string{`,"extra_usage":` + proven(), `,"extra_usage":` + proven("is_enabled=false")} {
			with, without := record(extra, refused), record("", refused)
			if len(with) != len(without) {
				t.Fatalf("%d outputs against %d", len(with), len(without))
			}
			for i := range with {
				if with[i] != without[i] {
					t.Errorf("refused %t, output %d moved:\n%s\n%s", refused, i, with[i], without[i])
				}
			}
		}
	}

	type control struct {
		Status, Health                     string
		Accounts, Scopes                   int
		RowStatus, CountedUnder, RowHealth string
	}
	controlOf := func(bSeat string) control {
		s, _ := fixture(bSeat, `,"extra_usage":`+proven())
		v := s.BuildForModel("claude", "claude-opus-5-5", "").Serving
		got := control{Status: v.Status, Health: v.Health, Accounts: v.Accounts, Scopes: v.Scopes}
		for _, row := range v.Rows {
			if row.ID == "a" {
				got.RowStatus, got.CountedUnder, got.RowHealth = row.Status, row.CountedUnder, row.Health
			}
		}
		return got
	}
	want := control{"checked", "healthy", 1, 1, "serving", "", "healthy"}
	for name, bSeat := range map[string]string{"b in a's seat": seat, "b on another seat": other} {
		if got := controlOf(bSeat); got != want {
			t.Errorf("%s: %+v, want %+v", name, got, want)
		}
	}
}

// What is left of a limit, compared only once a limit and a use are known to share a unit and a
// period; no reading supplies such a pair yet.
func TestExtraLeftNeedsAPositiveLimitAndAKnownUse(t *testing.T) {
	for _, tc := range []struct {
		limit, used float64
		want        string
	}{
		{100, 0, "some"},
		{100, 99.9, "some"},
		{100, 100, "none"},
		{100, 150, "none"},
		{0, 0, "unknown"},
		{-100, 0, "unknown"},
		{100, -1, "unknown"},
		{math.Inf(1), 0, "unknown"},
		{100, math.NaN(), "unknown"},
		{math.NaN(), 0, "unknown"},
		{100, math.Inf(1), "unknown"},
	} {
		if got := extraLeft(tc.limit, tc.used); got != tc.want {
			t.Errorf("limit %v, used %v: %s, want %s", tc.limit, tc.used, got, tc.want)
		}
	}
}

func TestClaudeAmountsUseTheReportedCurrency(t *testing.T) {
	for _, tc := range []struct {
		change string
		show   bool
	}{
		{`currency="EUR"`, true}, {`currency="US"`, false}, {"-used_credits", false}, {"monthly_limit=null", false},
	} {
		r := claudeExtraUsage([]byte(`{"extra_usage":` + proven(tc.change) + `}`))
		if (r.amounts != nil) != tc.show || tc.show && (r.amounts.Currency != "EUR" || r.amounts.Remaining != 3750 || r.left != "unknown") {
			t.Errorf("display or permission for %s", tc.change)
		}
	}
}
