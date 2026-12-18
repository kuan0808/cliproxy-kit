package core

import (
	"encoding/json"
	"math"
	"net/http"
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
			for _, client := range []any{s.BuildForBand("", "m", ""), s.Pool(PoolInput{}), s.Export(), s.TakeLog()} {
				body, err := json.Marshal(client)
				if err != nil || strings.Contains(string(body), "acc_") || strings.Contains(string(body), "user-synthetic") {
					t.Fatalf("reference left management: %s, %v", body, err)
				}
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

// Every value of extra_usage reads as unverified until a sample proves its units, the real shape
// and the disabled one included, and none of them costs the reading its windows.
func TestExtraUsageReadsAsUnverifiedWhateverItsShape(t *testing.T) {
	shapes := map[string]string{
		"enabled and unspent, as one real answer typed it": `{"is_enabled":true,"monthly_limit":5000,"used_credits":0.0,"utilization":0.0,"currency":"USD","decimal_places":2}`,
		"flag false with positive numbers":                 `{"is_enabled":false,"monthly_limit":5000,"used_credits":12.5}`,
		"missing flag":                                     `{"monthly_limit":5000,"used_credits":12.5}`,
		"null flag":                                        `{"is_enabled":null}`,
		"flag as text":                                     `{"is_enabled":"true","monthly_limit":5000,"used_credits":0}`,
		"null":                                             `null`,
		"wrong type":                                       `"enabled"`,
		"a list":                                           `[true]`,
		"empty":                                            `{}`,
		"no limit":                                         `{"is_enabled":true,"monthly_limit":null,"used_credits":0}`,
		"zero limit":                                       `{"is_enabled":true,"monthly_limit":0,"used_credits":0}`,
		"negative limit":                                   `{"is_enabled":true,"monthly_limit":-100,"used_credits":0}`,
		"negative use":                                     `{"is_enabled":true,"monthly_limit":5000,"used_credits":-1}`,
		"unbounded number":                                 `{"is_enabled":true,"monthly_limit":1e999,"used_credits":0}`,
		"number as text":                                   `{"is_enabled":true,"monthly_limit":"inf","used_credits":"0"}`,
		"duplicate keys":                                   `{"is_enabled":false,"is_enabled":true,"monthly_limit":5000,"used_credits":0}`,
		"percentage alone":                                 `{"is_enabled":true,"utilization":12.5}`,
		"inconsistent utilization":                         `{"is_enabled":true,"monthly_limit":5000,"used_credits":2500,"utilization":3}`,
		"another currency":                                 `{"is_enabled":true,"monthly_limit":5000,"used_credits":0,"currency":"EUR"}`,
		"limit reached":                                    `{"is_enabled":true,"monthly_limit":5000,"used_credits":5000,"spend_limit_reached":true}`,
	}
	for name, extra := range shapes {
		t.Run(name, func(t *testing.T) {
			s, c := newTestState()
			claudeServingAt(s, "a")
			if !s.ReadUsage("a", "claude", usedUpWith(c, `,"extra_usage":`+extra), c.t) {
				t.Fatal("extra usage cost the reading")
			}
			e := extraOf(t, s, "a")
			if e == nil || e.ReasonCode != "extra_usage_unverified" || e.Enabled != "unknown" || e.Left != "unknown" || e.Stale || !e.ReadAt.Equal(c.t) {
				t.Fatalf("evidence: %+v", e)
			}
			w := s.Build().Providers["claude"].Credentials[0].Windows
			if len(w) != 2 || w[0].Remaining != .6 || w[1].Remaining != 0 || s.Health("claude", "claude-opus-5-5") != "exhausted" {
				t.Fatalf("windows: %+v", w)
			}
		})
	}
	s, c := newTestState()
	claudeServingAt(s, "a")
	if e := extraOf(t, s, "a"); e == nil || e.ReasonCode != "extra_usage_unread" || e.ReadAt != nil || e.Enabled != "unknown" || e.Left != "unknown" {
		t.Fatalf("before a reading: %+v", e)
	}
	s.ReadUsage("a", "claude", usedUpWith(c, ""), c.t)
	if e := extraOf(t, s, "a"); e.ReasonCode != "extra_usage_absent" || e.Enabled != "unknown" || e.Left != "unknown" {
		t.Fatalf("without the key: %+v", e)
	}
}

// A reading keeps its own age: fresh up to the polls' age limit, then stale. Nothing but a newer
// usage reading renews it, and anything that makes it doubtful makes it stale at once.
func TestExtraUsageAgesWithoutRenewal(t *testing.T) {
	unverified := `,"extra_usage":{"is_enabled":true}`
	read := func() (*State, *clock, time.Time) {
		s, c := newTestState()
		claudeServingAt(s, "a")
		s.ReadUsage("a", "claude", usedUpWith(c, unverified), c.t)
		return s, c, c.t
	}
	check := func(t *testing.T, s *State, at time.Time, code string, stale bool) {
		t.Helper()
		e := extraOf(t, s, "a")
		if e == nil || e.ReasonCode != code || e.Stale != stale || e.ReadAt == nil || !e.ReadAt.Equal(at) {
			t.Fatalf("want %s stale=%t at %s: %+v", code, stale, at, e)
		}
	}

	s, c, at := read()
	limit := time.Duration(2*shipped.IdlePollMinutes+5) * time.Minute
	c.add(limit)
	check(t, s, at, "extra_usage_unverified", false)
	c.add(time.Nanosecond)
	check(t, s, at, "extra_usage_unverified", true)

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
		}, "extra_usage_unverified", false},
		{"the same plan read again", func(s *State, c *clock) { s.SetPlan("a", "claude", "Max 20x"); s.SetPlan("a", "claude", "Max 20x") }, "extra_usage_unverified", false},
		{"an older answer arriving late", func(s *State, c *clock) { s.ReadUsage("a", "claude", usedUpWith(c, ""), c.t.Add(-2*time.Minute)) }, "extra_usage_unverified", false},
		{"a failed read", func(s *State, c *clock) { s.NoteReadAt("a", "network", 0, c.t) }, "extra_usage_unverified", true},
		{"a refused read", func(s *State, c *clock) { s.NoteReadAt("a", "refused", 401, c.t) }, "extra_usage_unverified", true},
		{"a timed-out read", func(s *State, c *clock) { s.NoteReadAt("a", "late", 0, c.t) }, "extra_usage_unverified", true},
		{"an unreadable answer", func(s *State, c *clock) { s.ReadUsage("a", "claude", []byte(`{"error":"made up"}`), c.t) }, "extra_usage_unverified", true},
		{"a plan change", func(s *State, c *clock) { s.SetPlan("a", "claude", "Pro"); s.SetPlan("a", "claude", "Max 20x") }, "extra_usage_unverified", true},
		{"a refusal of a request", func(s *State, c *clock) {
			s.Observe(Usage{AuthID: "a", Provider: "claude", Model: "claude-opus-5-5", RequestedAt: c.t, Failed: true, StatusCode: http.StatusTooManyRequests})
		}, "extra_usage_unverified", true},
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
		s.ReadUsage("a", "claude", usedUpWith(c, unverified), c.t.Add(time.Minute))
		check(t, s, c.t.Add(time.Minute), "extra_usage_unverified", true)
	})
	t.Run("another account signs in", func(t *testing.T) {
		s, c, _ := read()
		s.SetIdentity("a", "claude:seat-1/org-1")
		s.ReadUsage("a", "claude", usedUpWith(c, unverified), c.t)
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
	s.ReadUsage("a", "claude", usedUpWith(c, `,"extra_usage":{"is_enabled":true}`), c.t)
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
	extra := `,"extra_usage":{"is_enabled":true}`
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
