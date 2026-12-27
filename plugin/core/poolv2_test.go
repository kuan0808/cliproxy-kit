package core

import (
	"encoding/json"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// Every figure here is made up: no reading of a real account.

const astra = "gpt-6.3-astra"

// codexAccount adds a Codex account by id to the pool, registering astra, and reads its usage
// answer: body is the rate_limit object.
func (p *pool) codexAccount(id, rateLimit string) {
	p.list = append(p.list, CredInfo{ID: id, Index: id, Provider: "codex", Email: id + "@example.com"})
	p.reg[id] = []string{astra}
	p.s.UpdateInventory(p.list)
	if rateLimit != "" {
		p.s.ReadUsage(id, "codex", []byte(`{"rate_limit":`+rateLimit+`}`), p.c.t)
	}
}

func (p *pool) v2(window string, floor *float64, models ...string) PoolV2 {
	return p.s.PoolV2(p.input(floor, models...), window)
}

func modelV2(t *testing.T, doc PoolV2, i int) PoolV2Model {
	t.Helper()
	if len(doc.Models) <= i {
		t.Fatalf("no model %d in %+v", i, doc.Models)
	}
	return doc.Models[i]
}

func verdictV2Text(m PoolV2Model) string {
	v, why, status := "null", "null", "null"
	if m.Verdict != nil {
		v = *m.Verdict
	}
	if m.UnmeasuredBecause != nil {
		why = *m.UnmeasuredBecause
	}
	if m.WindowStatus != nil {
		status = *m.WindowStatus
	}
	return status + " " + v + "/" + why
}

// weekAndMonth is a Codex account with 80 left of its week and 10 of its 30-day limit.
const weekAndMonth = `{"primary_window":{"limit_window_seconds":604800,"used_percent":20,"reset_after_seconds":86400},"secondary_window":{"limit_window_seconds":2592000,"used_percent":90,"reset_after_seconds":864000}}`

// The 30-day question of an account whose week has plenty and whose month is nearly used up: the
// weekly document still says enough, and schema 2 judges the month on its own figure.
func TestPoolV2JudgesTheWindowAsked(t *testing.T) {
	p := newPool()
	p.codexAccount("x", weekAndMonth)
	if got := verdictText(p.read(floor(25), astra).Models[0]); got != "enough/null" {
		t.Fatalf("schema 1 weekly verdict = %s", got)
	}
	doc := p.v2("30d", floor(25), astra)
	m := modelV2(t, doc, 0)
	if got := verdictV2Text(m); got != "known short/null" {
		t.Fatalf("30d verdict = %s", got)
	}
	if !reflect.DeepEqual(m.Windows, []string{"30d", "7d"}) || m.Accounts != 1 || m.Read != 1 || *m.BestLeft != 10 || *m.AtOrAboveFloor != 0 {
		t.Fatalf("30d model = %+v", m)
	}
	r := m.Rows[0].Reading
	if r.Window != "30d" || *r.DurationSeconds != 2592000 || r.Status != WindowMeasured || *r.Left != 10 || *r.Metric != "share" || r.Scope == nil || !r.ReadAt.Equal(poolNow) {
		t.Fatalf("30d reading = %+v", r)
	}
	if got := verdictV2Text(modelV2(t, p.v2("7d", floor(25), astra), 0)); got != "known enough/null" {
		t.Fatalf("7d verdict = %s", got)
	}
	// The weekly document of the same call is untouched: its fields have no month in them.
	body, _ := json.Marshal(p.read(floor(25), astra))
	if strings.Contains(string(body), "30d") || strings.Contains(string(body), `"left":10`) {
		t.Fatalf("schema 1 carries the month: %s", body)
	}
}

// A window name the model's accounts do not hold is unknown, with the names they do; neither it nor
// one that names two limits of an account gives a verdict.
func TestPoolV2UnknownAndAmbiguousWindowsHaveNoVerdict(t *testing.T) {
	p := newPool()
	p.codexAccount("x", weekAndMonth)
	for _, w := range []string{"5h", "30d@unknown", "7d@fable", "day@pacific", "90m"} {
		m := modelV2(t, p.v2(w, floor(25), astra), 0)
		if got := verdictV2Text(m); got != "unknown_window null/null" || len(m.Windows) != 2 || m.AtOrAboveFloor != nil || m.Rows[0].Reading != nil {
			t.Fatalf("%s = %s %+v", w, got, m)
		}
	}
	// Two weekly limits on one account: the name cannot pick one.
	p.codexAccount("y", `{"primary_window":{"limit_window_seconds":604800,"used_percent":20},"secondary_window":{"limit_window_seconds":604800,"used_percent":95}}`)
	m := modelV2(t, p.v2("7d", floor(25), astra), 0)
	if got := verdictV2Text(m); got != "ambiguous_window null/null" || len(m.Choices) != 2 {
		t.Fatalf("two weekly limits = %s %+v", got, m.Choices)
	}
	for _, c := range m.Choices {
		if c.Account != opaqueID("y") || *c.DurationSeconds != 604800 || c.Scope == nil || *c.Metric != "share" {
			t.Fatalf("choice = %+v", c)
		}
	}
	for _, r := range m.Rows {
		if r.Reading != nil {
			t.Fatalf("an ambiguous window gave a reading: %+v", r)
		}
	}
	// The second account has said nothing of a 30-day limit.
	if got := verdictV2Text(modelV2(t, p.v2("30d", floor(25), astra), 0)); got != "known unmeasured/unread" {
		t.Fatalf("30d beside the ambiguous week = %s", got)
	}
}

// An account that holds no reading of the window keeps the model from short; one the provider
// says lacks the limit stays out of it.
func TestPoolV2MissingReadingIsNeverShort(t *testing.T) {
	p := newPool()
	p.codexAccount("x", weekAndMonth)
	p.codexAccount("y", "")
	m := modelV2(t, p.v2("30d", floor(25), astra), 0)
	if got := verdictV2Text(m); got != "known unmeasured/unread" || m.Accounts != 2 || m.Read != 1 {
		t.Fatalf("one month unread = %s %+v", got, m)
	}
	if r := m.Rows[1].Reading; r == nil || r.Status != WindowUnknown || r.Left != nil {
		t.Fatalf("unread row = %+v", m.Rows[1])
	}
	// The second account reads a month, then a full answer without it: it has none now.
	p.s.ReadUsage("y", "codex", []byte(`{"rate_limit":`+weekAndMonth+`}`), p.c.t)
	p.c.add(60e9)
	p.s.ReadUsage("y", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20},"secondary_window":null}}`), p.c.t)
	m = modelV2(t, p.v2("30d", floor(25), astra), 0)
	if got := verdictV2Text(m); got != "known short/null" || m.Accounts != 1 {
		t.Fatalf("one month absent = %s %+v", got, m)
	}
	var statuses []string
	for _, r := range m.Rows {
		statuses = append(statuses, r.Reading.Status)
	}
	if !reflect.DeepEqual(statuses, []string{WindowMeasured, WindowAbsent}) && !reflect.DeepEqual(statuses, []string{WindowAbsent, WindowMeasured}) {
		t.Fatalf("statuses = %v", statuses)
	}
	// A reading past twice the polling interval is stale: not short either.
	p.c.add(26 * 60e9)
	if got := verdictV2Text(modelV2(t, p.v2("30d", floor(25), astra), 0)); got != "known unmeasured/unread" {
		t.Fatalf("stale month = %s", got)
	}
}

// Claude's own week of a model is that model's window alone.
func TestPoolV2NamesAModelsOwnWeek(t *testing.T) {
	p := newPool("alpha")
	p.full("alpha", win("5h", 80, ts("2026-01-10T15:00:00Z")), win("7d", 71, ts("2026-01-15T03:00:00Z")), win("7d_fable", 12, ts("2026-01-12T08:00:00Z")))
	doc := p.v2("7d@fable", floor(25), fable, opus)
	if m := modelV2(t, doc, 0); verdictV2Text(m) != "known short/null" || !reflect.DeepEqual(m.Windows, []string{"5h", "7d", "7d@fable"}) {
		t.Fatalf("fable = %s %v", verdictV2Text(m), m.Windows)
	}
	if m := modelV2(t, doc, 1); verdictV2Text(m) != "unknown_window null/null" || !reflect.DeepEqual(m.Windows, []string{"5h", "7d"}) {
		t.Fatalf("opus = %s %v", verdictV2Text(m), m.Windows)
	}
	var names []string
	for _, w := range doc.Accounts[0].Windows {
		names = append(names, w.Window)
	}
	if !reflect.DeepEqual(names, []string{"5h", "7d", "7d@fable"}) {
		t.Fatalf("account windows = %v", names)
	}
}

// Each model asked has its own entry and verdict, a repeated one too; no model is the inventory
// alone; no floor gives no verdict, and a floor of 0 one.
func TestPoolV2ModelsAndFloorsStayDistinct(t *testing.T) {
	p := newPool("alpha")
	p.full("alpha", win("5h", 80, ts("2026-01-10T15:00:00Z")), win("7d", 3, ts("2026-01-15T03:00:00Z")))
	p.codexAccount("x", weekAndMonth)
	doc := p.v2("7d", floor(25), astra, opus, astra)
	var got []string
	for _, m := range doc.Models {
		got = append(got, m.Model+" "+verdictV2Text(m))
	}
	if strings.Join(got, ", ") != "gpt-6.3-astra known enough/null, claude-opus-5-5 known short/null, gpt-6.3-astra known enough/null" {
		t.Fatalf("models = %v", got)
	}
	if inventory := p.v2("", nil); len(inventory.Models) != 0 || len(inventory.Accounts) != 2 || inventory.Window != nil {
		t.Fatalf("inventory = %+v", inventory)
	}
	if m := modelV2(t, p.v2("7d", nil, opus), 0); verdictV2Text(m) != "known null/null" || m.Rows[0].Reading.Status != WindowMeasured {
		t.Fatalf("no floor = %s", verdictV2Text(m))
	}
	if m := modelV2(t, p.v2("7d", floor(0), opus), 0); verdictV2Text(m) != "known enough/null" {
		t.Fatalf("floor 0 = %s", verdictV2Text(m))
	}
	if m := modelV2(t, p.v2("", nil, opus), 0); m.WindowStatus != nil || m.Verdict != nil || len(m.Windows) != 2 {
		t.Fatalf("no window = %+v", m)
	}
}

// Schema 1's membership lines come first, and a name no account registered has no window status.
func TestPoolV2KeepsTheMembershipVerdicts(t *testing.T) {
	p := newPool("alpha")
	p.full("alpha", win("5h", 80, ts("2026-01-10T15:00:00Z")), win("7d", 71, ts("2026-01-15T03:00:00Z")))
	in := p.input(floor(25), opus, "made-up-model")
	in.ListRead = false
	if m := p.s.PoolV2(in, "7d").Models[0]; verdictV2Text(m) != "null unmeasured/inventory" {
		t.Fatalf("no inventory = %s", verdictV2Text(m))
	}
	in = p.input(floor(25), opus, "made-up-model")
	in.RegistryRead = false
	if m := p.s.PoolV2(in, "7d").Models[0]; verdictV2Text(m) != "null unmeasured/registry" {
		t.Fatalf("no registry = %s", verdictV2Text(m))
	}
	if m := modelV2(t, p.v2("7d", floor(25), "made-up-model"), 0); verdictV2Text(m) != "null unmeasured/name_not_registered" {
		t.Fatalf("unregistered = %s", verdictV2Text(m))
	}
}

// The order and reasons are the decision a pick takes (decision.go): a used-up month ranks the
// account after the one with quota, and says so.
func TestPoolV2OrdersByTheDecision(t *testing.T) {
	p := newPool()
	p.codexAccount("x", `{"primary_window":{"limit_window_seconds":604800,"used_percent":20,"reset_after_seconds":86400},"secondary_window":{"limit_window_seconds":2592000,"used_percent":100,"reset_after_seconds":864000}}`)
	p.codexAccount("y", weekAndMonth)
	m := modelV2(t, p.v2("30d", floor(5), astra), 0)
	if got := verdictV2Text(m); got != "known enough/null" {
		t.Fatalf("verdict = %s", got)
	}
	rows := map[string]PoolV2Row{}
	for _, r := range m.Rows {
		rows[r.Account] = r
	}
	x, y := rows[opaqueID("x")], rows[opaqueID("y")]
	if *y.Order != 1 || *x.Order != 2 || *x.ReasonCode != RankUsedUp || x.ReasonParams["window"] != "30d" || x.BackAt == nil {
		t.Fatalf("x = %+v, y = %+v", x, y)
	}
	if !reflect.DeepEqual(m.Uncertain, []string{UncertainOffer}) {
		t.Fatalf("uncertain = %v", m.Uncertain)
	}
	explain := p.s.Explain(PickInput{Provider: "codex", Model: astra, Canonical: previewSession, Candidates: []Candidate{{ID: "x", Provider: "codex"}, {ID: "y", Provider: "codex"}}})
	if explain.AuthID != "y" {
		t.Fatalf("the pick takes %s", explain.AuthID)
	}
}

// A Codex additional limit whose family the vocabulary cannot spell (a dot in it) is counted on
// its account, not named; a used-up second week names its window as the vocabulary does.
func TestPoolV2NamesOnlyWindowsOfTheVocabulary(t *testing.T) {
	p := newPool()
	p.codexAccount("x", "")
	p.s.ReadUsage("x", "codex", []byte(`{"rate_limit":{"primary_window":{"limit_window_seconds":604800,"used_percent":20},"secondary_window":{"limit_window_seconds":604800,"used_percent":100,"reset_after_seconds":3600}},"additional_rate_limits":[{"limit_name":"GPT-5.3-Codex-Spark","rate_limit":{"primary_window":{"limit_window_seconds":18000,"used_percent":10}}}]}`), p.c.t)
	doc := p.v2("", nil, astra)
	a := doc.Accounts[0]
	var names []string
	for _, w := range a.Windows {
		names = append(names, w.Window)
	}
	if a.Unnamed != 1 || !reflect.DeepEqual(names, []string{"7d", "7d"}) {
		t.Fatalf("account = %d unnamed, windows %v", a.Unnamed, names)
	}
	row := modelV2(t, doc, 0).Rows[0]
	if *row.ReasonCode != RankUsedUp || row.ReasonParams["window"] != "7d" {
		t.Fatalf("row = %s %v", *row.ReasonCode, row.ReasonParams)
	}
	body, _ := json.Marshal(doc)
	if strings.Contains(strings.ToLower(string(body)), "spark") {
		t.Fatalf("a name outside the vocabulary: %s", body)
	}
	p.codexAccount("y", weekAndMonth)
	if body, _ := json.Marshal(p.v2("", nil).Accounts[1]); strings.Contains(string(body), "unnamed_windows") {
		t.Fatalf("an account with every window named: %s", body)
	}
}

func TestValidWindow(t *testing.T) {
	for _, good := range []string{"5h", "7d", "30d", "7d@fable", "day@pacific", "90m", "25h", "90s", "999999999d", "30d@a-b_1"} {
		if !ValidWindow(good) {
			t.Errorf("%s refused", good)
		}
	}
	for _, bad := range []string{"", "secondary", "168h", "24h", "60m", "120s", "3600s", "0d", "07d", "7D", "7 d", "1234567890d",
		"7d@", "7d@Fable", "7d@1x", "day", "day@other", "7d@" + strings.Repeat("a", 49), "7w", "-7d", "7d@fable@x"} {
		if ValidWindow(bad) {
			t.Errorf("%s accepted", bad)
		}
	}
}

func TestClientReadingsKeepTheLimitingMonth(t *testing.T) {
	p := newPool()
	p.codexAccount("x", weekAndMonth)
	for _, view := range []*ProviderView{p.s.BuildForBand("", astra, "").Providers["codex"], p.s.Owned("", "", "", nil).Pool["codex"]} {
		c := view.Credentials[0]
		if c.LimitingWindow != "30d" || len(c.Windows) != 2 || c.Windows[1].Kind != "30d" || c.Windows[1].Coverage != "measured" || c.Windows[1].Remaining > .101 || c.Credits != nil {
			t.Fatalf("expected the masked 90%% used month beside the week: %+v", c.Windows)
		}
	}
}

func TestClientLimitCoverage(t *testing.T) {
	s, c := newTestState()
	s.UpdateInventory(inventory[:1])
	s.MergeWindows("claude-a", "claude", []Window{{Kind: KindFiveHour, Remaining: .2, ObservedAt: c.t}})
	for _, view := range []*ProviderView{s.BuildForBand("", opus, "").Providers["claude"], s.Owned("", "", "", nil).Pool["claude"]} {
		cred := view.Credentials[0]
		if cred.ID != opaqueID("claude-a") || cred.LimitingWindow != KindFiveHour || !cred.Incomplete {
			t.Fatalf("missing week: %+v", cred)
		}
	}
	s.MergeWindows("claude-a", "claude", []Window{{Kind: KindWeekly, Remaining: .8, ObservedAt: c.t, Stale: true}})
	if v := s.BuildForBand("", opus, "").Providers["claude"].Credentials[0]; v.Incomplete || !v.StaleCoverage || v.LimitingWindow != KindFiveHour {
		t.Fatalf("stale week: %+v", v)
	}
	p := newPool()
	p.codexAccount("x", `{"primary_window":{"limit_window_seconds":2592000,"used_percent":90,"reset_after_seconds":864000},"secondary_window":null}`)
	if v := p.s.BuildForBand("", astra, "").Providers["codex"].Credentials[0]; v.Incomplete || v.LimitingWindow != "30d" {
		t.Fatalf("monthly plan: %+v", v)
	}
}

// Both schemas and the band read a limit the newest answer lost as unread, whichever sign-in of the
// account that answer went to.
func TestClientReadingsShareALostLimit(t *testing.T) {
	const (
		week    = "20/604800"
		badFive = `"10"/18000`
		noList  = claudeShared + `,"limits":[]}`
	)
	codex := func(primary, secondary string) string { return "{" + codexSlots(primary, secondary) + "}" }
	type answer struct {
		id, body string
		headers  map[string]string
	}
	for _, tc := range []struct {
		name, provider, window string
		answers                []answer
		reading                string // of the window asked
		weekly, asked          string // the verdict of each schema
		incomplete             []string
	}{
		{"a Fable week one sign-in read and another lost", "claude", "7d@fable",
			[]answer{{id: "a", body: claudeFable("40")}, {id: "b", body: claudeFable(`"100"`)}},
			WindowStale, "unmeasured/unread", "known unmeasured/unread", []string{"a", "b"}},
		{"lost, then read by the other", "claude", "7d@fable",
			[]answer{{id: "b", body: claudeFable(`"100"`)}, {id: "a", body: claudeFable("40")}},
			WindowMeasured, "enough/null", "known enough/null", []string{"b"}},
		{"used up, then lost by the other", "claude", "7d@fable",
			[]answer{{id: "a", body: claudeFable("100")}, {id: "b", body: claudeFable(`"100"`)}},
			WindowStale, "unmeasured/unread", "known unmeasured/unread", []string{"a", "b"}},
		{"a Fable week no account holds, ruled out and then lost", "claude", "7d",
			[]answer{{id: "a", body: noList}, {id: "a", headers: map[string]string{"Anthropic-Ratelimit-Unified-7d_oi-Utilization": "NaN"}}},
			WindowMeasured, "unmeasured/unread", "known enough/null", []string{"a"}},
		{"a Claude week one sign-in read and another lost", "claude", "7d",
			[]answer{{id: "a", body: noList}, {id: "b", headers: map[string]string{"Anthropic-Ratelimit-Unified-7d-Utilization": "NaN"}}},
			WindowStale, "unmeasured/unread", "known unmeasured/unread", []string{"a", "b"}},
		{"a Codex 5-hour slot one sign-in read and another lost", "codex", "5h",
			[]answer{{id: "a", body: codex("10/18000", week)}, {id: "b", body: codex(badFive, week)}},
			WindowStale, "enough/null", "known unmeasured/unread", []string{"a", "b"}},
		{"a Codex week one sign-in read and another lost", "codex", "7d",
			[]answer{{id: "a", body: codex("10/18000", week)}, {id: "b", body: codex("10/18000", `"20"/604800`)}},
			WindowStale, "unmeasured/unread", "known unmeasured/unread", []string{"a", "b"}},
		{"a Codex slot lost beside a good week", "codex", "7d",
			[]answer{{id: "a", body: codex(badFive, week)}},
			WindowMeasured, "enough/null", "known enough/null", []string{"a"}},
		{"a Codex slot ruled out", "codex", "7d",
			[]answer{{id: "a", body: codex("null", week)}},
			WindowMeasured, "enough/null", "known enough/null", nil},
		{"a Codex slot that keeps its figure", "codex", "7d",
			[]answer{{id: "a", body: codex("10/18000", week)}, {id: "a", body: codex(badFive, week)}},
			WindowMeasured, "enough/null", "known enough/null", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newPool()
			model, account := fable, "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345"
			if tc.provider == "codex" {
				model, account = astra, "codex:one"
			}
			seen := map[string]bool{}
			for _, a := range tc.answers {
				if !seen[a.id] {
					seen[a.id] = true
					p.list = append(p.list, CredInfo{ID: a.id, Index: a.id, Provider: tc.provider, Email: a.id + "@example.com"})
					p.reg[a.id] = []string{model}
					p.s.UpdateInventory(p.list)
					p.s.SetIdentity(a.id, account)
				}
				if a.headers != nil {
					h := http.Header{}
					for name, value := range a.headers {
						h.Set(name, value)
					}
					p.s.Observe(Usage{AuthID: a.id, Provider: tc.provider, RequestedAt: p.c.t, ResponseHeader: h})
				} else {
					p.s.ReadUsage(a.id, tc.provider, []byte(a.body), p.c.t)
				}
				p.c.add(time.Minute)
			}
			if got := verdictText(p.read(floor(50), model).Models[0]); got != tc.weekly {
				t.Errorf("schema 1: %s, want %s", got, tc.weekly)
			}
			m := modelV2(t, p.v2(tc.window, floor(50), model), 0)
			if got := verdictV2Text(m); got != tc.asked {
				t.Errorf("schema 2: %s, want %s", got, tc.asked)
			}
			for _, r := range m.Rows {
				if r.Counts && (r.Reading == nil || r.Reading.Status != tc.reading) {
					t.Errorf("schema 2 reading %+v, want %s", r.Reading, tc.reading)
				}
			}
			for id := range seen {
				for _, c := range p.s.BuildForBand("", model, "").Providers[tc.provider].Credentials {
					if c.ID == opaqueID(id) && c.Incomplete != slices.Contains(tc.incomplete, id) {
						t.Errorf("band: %s incomplete %v", id, c.Incomplete)
					}
				}
			}
		})
	}
}

// A week an answer ruled out and headers then lost is unread to the accounts beside it that hold one.
func TestPoolV2DoesNotCallALostLimitAbsent(t *testing.T) {
	p := newPool("a", "b")
	p.s.ReadUsage("a", "claude", []byte(claudeShared+`,"limits":[]}`), p.c.t)
	p.s.ReadUsage("b", "claude", []byte(claudeFable("80")), p.c.t)
	status := func() (reading string, listed bool) {
		doc := p.v2("7d@fable", floor(50), fable)
		for _, r := range modelV2(t, doc, 0).Rows {
			if r.Account == opaqueID("a") {
				reading = r.Reading.Status
			}
		}
		for _, a := range doc.Accounts {
			listed = listed || a.ID == opaqueID("a") && slices.Contains(a.Absent, "7d@fable")
		}
		for _, a := range p.read(floor(50), fable).Accounts {
			if a.ID == opaqueID("a") && slices.Contains(a.Absent, "7d_fable") != listed {
				t.Errorf("schema 1 lists %v, schema 2 %v", a.Absent, listed)
			}
		}
		return reading, listed
	}
	if got, listed := status(); got != WindowAbsent || !listed {
		t.Fatalf("ruled out: %s, listed %v", got, listed)
	}
	p.c.add(time.Minute)
	h := http.Header{}
	h.Set("Anthropic-Ratelimit-Unified-7d_oi-Utilization", "NaN")
	p.s.Observe(Usage{AuthID: "a", Provider: "claude", RequestedAt: p.c.t, ResponseHeader: h})
	if got, listed := status(); got != WindowUnknown || listed {
		t.Fatalf("lost: %s, listed %v", got, listed)
	}
}

// sharedPool is a pool of sign-ins a and b to one account that serve model.
func sharedPool(provider, model string) *pool {
	account := "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345"
	if provider == "codex" {
		account = "codex:one"
	}
	p := newPool()
	for _, id := range []string{"a", "b"} {
		p.list = append(p.list, CredInfo{ID: id, Index: id, Provider: provider, Email: id + "@example.com"})
		p.reg[id] = []string{model}
	}
	p.s.UpdateInventory(p.list)
	p.s.UpdateRegistry(p.input(nil).Registry)
	for id := range p.reg {
		p.s.SetIdentity(id, account)
	}
	return p
}

// verdicts is an account's serving health, then what each schema says of floor 50.
func (p *pool) verdicts(t *testing.T, provider, model, window string) string {
	t.Helper()
	return strings.Join([]string{p.s.BuildForModel(provider, model, "").Serving.Health,
		verdictText(p.read(floor(50), model).Models[0]), verdictV2Text(modelV2(t, p.v2(window, floor(50), model), 0))}, ", ")
}

// A limit read at zero and then lost reads the same whichever sign-in the newer answer went to.
func TestALostZeroReadsTheSameFromEitherSignIn(t *testing.T) {
	const week = "20/604800"
	codex := func(primary string) string { return "{" + codexSlots(primary, week) + "}" }
	claude := func(five, week string) string {
		return `{"five_hour":{"utilization":` + five + `},"seven_day":{"utilization":` + week + `}}`
	}
	for _, tc := range []struct{ name, provider, model, window, zero, lost, before, after string }{
		{"a Codex 8-hour slot", "codex", astra, "8h", codex("100/28800"), codex(`"100"/28800`),
			"exhausted, enough/null, known short/null", "unknown, enough/null, known unmeasured/unread"},
		{"a Claude 5-hour window", "claude", opus, "5h", claude("100", "20"), claude(`"100"`, "20"),
			"exhausted, enough/null, known short/null", "unknown, enough/null, known unmeasured/unread"},
		{"a Claude week", "claude", opus, "7d", claude("10", "100"), claude("10", `"100"`),
			"exhausted, short/null, known short/null", "unknown, unmeasured/unread, known unmeasured/unread"},
		{"a Claude week beside a used-up 5-hour window", "claude", opus, "7d", claude("100", "100"), claude("100", `"100"`),
			"exhausted, short/null, known short/null", "exhausted, unmeasured/unread, known unmeasured/unread"},
	} {
		for _, order := range [][2]string{{"a", "a"}, {"a", "b"}, {"b", "a"}, {"b", "b"}} {
			t.Run(tc.name+", read by "+order[0]+", lost by "+order[1], func(t *testing.T) {
				p := sharedPool(tc.provider, tc.model)
				p.s.ReadUsage(order[0], tc.provider, []byte(tc.zero), p.c.t)
				if got := p.verdicts(t, tc.provider, tc.model, tc.window); got != tc.before {
					t.Errorf("read: %s, want %s", got, tc.before)
				}
				p.c.add(time.Minute)
				p.s.ReadUsage(order[1], tc.provider, []byte(tc.lost), p.c.t)
				if got := p.verdicts(t, tc.provider, tc.model, tc.window); got != tc.after {
					t.Errorf("lost: %s, want %s", got, tc.after)
				}
			})
		}
	}
}

// A Codex limit one sign-in read after another's answer ruled it out is read; one read before is not.
func TestANewerCodexReadingStandsOverAnOlderAbsence(t *testing.T) {
	const five, week = "10/18000", "20/604800"
	for _, tc := range []struct{ window, ruledOut string }{
		{"5h", "{" + codexSlots(week, "null") + "}"},
		{"7d", "{" + codexSlots(five, "null") + "}"},
	} {
		p := sharedPool("codex", astra)
		p.s.ReadUsage("a", "codex", []byte(tc.ruledOut), p.c.t)
		p.c.add(time.Minute)
		h := http.Header{}
		for name, value := range map[string]string{"Primary-Used-Percent": "10", "Primary-Window-Minutes": "300", "Secondary-Used-Percent": "20", "Secondary-Window-Minutes": "10080"} {
			h.Set("X-Codex-"+name, value)
		}
		p.s.Observe(Usage{AuthID: "b", Provider: "codex", RequestedAt: p.c.t, ResponseHeader: h})
		if got := p.verdicts(t, "codex", astra, tc.window); got != "healthy, enough/null, known enough/null" {
			t.Errorf("%s read since: %s", tc.window, got)
		}
		p.c.add(time.Minute)
		p.s.ReadUsage("a", "codex", []byte(tc.ruledOut), p.c.t)
		if got := modelV2(t, p.v2(tc.window, floor(50), astra), 0); verdictV2Text(got) != "known unmeasured/unread" {
			t.Errorf("%s ruled out since: %s", tc.window, verdictV2Text(got))
		}
	}
}

// Schema 2 counts whom schema 1 counts. With nobody in use a window the accounts have is short, and
// one they do not have stays unknown.
func TestPoolV2CountsOnlyAccountsInUse(t *testing.T) {
	p, use := chosenPool(t)
	use("stop", "bravo")
	doc := p.v2("7d", floor(50), opus)
	m := modelV2(t, doc, 0)
	if got := verdictV2Text(m); got != "known short/null" || m.Accounts != 1 || *m.BestLeft != 40 {
		t.Errorf("one in use: %s over %d, best %v", got, m.Accounts, *m.BestLeft)
	}
	for _, r := range m.Rows {
		if inUse := r.Account == opaqueID("bravo"); r.Counts != inUse || !inUse && (*r.WhyNot != "not_in_use" || r.Reading != nil || r.Order != nil) {
			t.Errorf("row %+v", r)
		}
	}
	for _, a := range doc.Accounts {
		if want := map[string]string{opaqueID("bravo"): "on", opaqueID("delta"): "new"}[a.ID]; a.Use == nil || *a.Use != want && (want != "" || *a.Use != "off") {
			t.Errorf("account %+v", a)
		}
	}
	use("stop")
	for window, want := range map[string]string{"7d": "known short/null", "30d": "unknown_window null/null"} {
		m := modelV2(t, p.v2(window, floor(5), opus), 0)
		if got := verdictV2Text(m); got != want || m.Accounts != 0 || m.BestLeft != nil || m.Stop == nil || m.Stop.Code != StopAccountsOff {
			t.Errorf("nobody in use, %s: %s over %d, stop %+v; want %s", window, got, m.Accounts, m.Stop, want)
		}
	}
}
