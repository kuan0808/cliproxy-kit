package core

import (
	"encoding/json"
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
	s.Pick(PickInput{Provider: "codex", Canonical: "codex:s1", Model: "astra", Candidates: []Candidate{{ID: "offered", Provider: "codex"}}})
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
			v := s.BuildForModel("codex", "Astra(high)").Serving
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
	if v := s.BuildForModel("codex", "astra").Serving; v.Status != "unchecked" || v.Accounts != 0 || v.Health != "unknown" {
		t.Fatalf("no inventory: %+v", v)
	}
}

func TestAccountReferencesSurviveReloginButNeedFreshProof(t *testing.T) {
	const seat = "23456789-2345-4234-8234-bcdef0123456"
	const org = "12345678-1234-4123-8123-abcdef012345"
	// Known answers from SHA-256 of the compact UTF-8 JSON tuples, encoded by Python's base64.
	for _, tc := range []struct{ provider, account, want string }{
		{"claude", "claude:" + seat + "/" + org, "acc_lyLAbCM1RjjyHCkONobwX5NjvuwIAHqTwsHPvev92f4"},
		{"codex", "codex:Team<X>&\"東京", "acc_02IfTKHaPXohacqxMVHF4sj_ElnTMtU7CVdFR1Tyo3o"},
		{"codex", "codex:" + org, "acc_Uog8Q7oT-b378nsuvSh4GgkdqMYk8Qy-nBk15iqhSD8"},
	} {
		for _, id := range []string{"first", "renamed.json"} {
			s, _ := newTestState()
			list := []CredInfo{{ID: id, Provider: tc.provider, Email: "synthetic@example.com"}}
			s.UpdateInventory(list)
			s.UpdateRegistry([]Registered{{ID: id, Provider: tc.provider, Models: []string{"m"}}})
			ref := func(s *State) string { return s.BuildForModel(tc.provider, "m").Serving.Rows[0].Reference }
			if ref(s) != "" {
				t.Fatal("inferred a reference from inventory")
			}
			s.SetIdentity(id, tc.account)
			if got := ref(s); got != tc.want {
				t.Fatalf("%s: reference %q", tc.provider, got)
			}
			for _, client := range []any{s.BuildForBand("", "m", ""), s.Pool(PoolInput{}), s.Export(), s.TakeLog()} {
				body, err := json.Marshal(client)
				if err != nil || strings.Contains(string(body), "acc_") {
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
	view := func() *ServingView { return p.s.BuildForModel("claude", fable).Serving }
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
	v := s.BuildForModel("gemini", "flash").Serving
	if v.Accounts != 3 || v.Scopes != 2 || v.Health != "unknown" {
		t.Fatalf("project counts: %+v", v)
	}
	for _, r := range v.Rows {
		if r.Reference != "" {
			t.Fatal("Google reference")
		}
	}
	if d := s.Pick(PickInput{Canonical: "s", Model: "flash", Candidates: []Candidate{{ID: "a", Provider: "gemini"}, credA}}); d.Handled {
		t.Fatalf("mixed pick: %+v", d)
	}
}

func TestReferenceCollisionDisablesListingForBothAccounts(t *testing.T) {
	p := newPool("a", "b", "c")
	p.s.UpdateRegistry(p.input(nil, fable).Registry)
	// Simulate the otherwise impractical SHA-256 collision at the digest boundary.
	p.s.referenceDigest = func([]byte) [32]byte { return [32]byte{1} }
	for _, id := range []string{"a", "b", "c"} {
		p.s.SetIdentity(id, "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345")
	}
	p.s.SetIdentity("b", "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012346")
	v := p.s.BuildForModel("claude", fable).Serving
	if v.Accounts != 2 {
		t.Fatalf("collision merged unrelated identities: %+v", v)
	}
	for _, row := range v.Rows {
		if row.Reference != "" || row.ReferenceReason != "reference_collision" {
			t.Fatalf("ambiguous reference: %+v", row)
		}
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
	if v := p.s.BuildForModel("claude", opus).Serving; v.Status != "unchecked" || v.Health != "unknown" || v.Accounts != 0 || len(v.Rows) > 0 && v.Rows[0].Reference != "" {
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
		if r := p.s.BuildForModel("claude", opus).Serving.Rows[0]; r.Reference != "" {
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
