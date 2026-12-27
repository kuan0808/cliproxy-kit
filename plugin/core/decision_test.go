package core

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// stateDump writes out everything a State holds, following pointers, so two dumps differ when
// anything in it changed. Only the lock and the clock are left out.
func stateDump(s *State) string {
	var b strings.Builder
	dumpValue(&b, reflect.ValueOf(s).Elem(), map[uintptr]bool{})
	return b.String()
}

func dumpValue(b *strings.Builder, v reflect.Value, seen map[uintptr]bool) {
	switch v.Kind() {
	case reflect.Pointer:
		if v.IsNil() {
			b.WriteString("nil")
			return
		}
		if seen[v.Pointer()] {
			b.WriteString("<seen>")
			return
		}
		seen[v.Pointer()] = true
		defer delete(seen, v.Pointer())
		b.WriteString("&")
		dumpValue(b, v.Elem(), seen)
	case reflect.Interface:
		if v.IsNil() {
			b.WriteString("nil")
			return
		}
		dumpValue(b, v.Elem(), seen)
	case reflect.Struct:
		if v.Type() == reflect.TypeOf(time.Time{}) {
			fmt.Fprint(b, v)
			return
		}
		b.WriteString("{")
		for i := 0; i < v.NumField(); i++ {
			name := v.Type().Field(i).Name
			if v.Type() == reflect.TypeOf(State{}) && (name == "mu" || name == "now") {
				continue
			}
			b.WriteString(name + ":")
			dumpValue(b, v.Field(i), seen)
			b.WriteString(" ")
		}
		b.WriteString("}")
	case reflect.Map:
		keys := v.MapKeys()
		sort.Slice(keys, func(i, j int) bool { return fmt.Sprint(keys[i]) < fmt.Sprint(keys[j]) })
		b.WriteString("map[")
		for _, k := range keys {
			fmt.Fprint(b, k)
			b.WriteString(":")
			dumpValue(b, v.MapIndex(k), seen)
			b.WriteString(" ")
		}
		b.WriteString("]")
	case reflect.Slice, reflect.Array:
		b.WriteString("[")
		for i := 0; i < v.Len(); i++ {
			dumpValue(b, v.Index(i), seen)
			b.WriteString(" ")
		}
		b.WriteString("]")
	case reflect.Func, reflect.Chan:
		fmt.Fprintf(b, "%s@%x", v.Kind(), v.Pointer())
	default:
		fmt.Fprint(b, v)
	}
}

// explainChanged is Explain(in) on the state as it is, and whether that changed anything in it.
func explainChanged(s *State, in PickInput) (Decision, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	before := stateDump(s)
	d := s.explainLocked(in, s.now())
	return d, stateDump(s) != before
}

// checkedPick is s.Pick(in), explained first on the same clock and offer: the explanation changes
// nothing in the state, and says what the pick then does. Every pick the package's tests make
// goes through it, so their cases (bindings, retries, moves, rests, routes) all compare the two.
func checkedPick(s *State, in PickInput) PickResult {
	d, changed := explainChanged(s, in)
	if changed {
		panic(fmt.Sprintf("explaining %+v changed the state", in))
	}
	got := s.Pick(in)
	if d.Outcome == OutcomeWait {
		return got // the pick waits for a record first, and decides again on what it says
	}
	want := PickResult{Handled: d.Outcome != OutcomeHost, AuthID: d.AuthID, Reject: d.Outcome == OutcomeDecline || d.Outcome == OutcomeStop, Status: d.status}
	if d.Outcome == OutcomeStop {
		want.Code = d.ReasonCode
	}
	if d.Outcome != OutcomeHost {
		want.Reason = d.Reason
	}
	if got != want {
		panic(fmt.Sprintf("explained %+v, picked %+v", d, got))
	}
	return got
}

func decisionRow(d Decision, id string) DecisionRow {
	for _, r := range d.Rows {
		if r.AuthID == id {
			return r
		}
	}
	return DecisionRow{}
}

func opusWeek(s *State, c *clock, id string, left float64, reset time.Duration) {
	s.MergeWindows(id, "claude", []Window{{Kind: "7d_opus", Remaining: left, ResetAt: c.t.Add(reset), ObservedAt: c.t}})
}

// extraReadings are the states a reading of extra usage can take: the member as a usage answer
// carries it, "" for none, and the code it reads as.
var extraReadings = []struct{ member, code string }{
	{"", "extra_usage_absent"},
	{proven("user_disabled=true"), "extra_usage_unverified"},
	{proven(), "extra_usage_some_left"},
	{proven("used_credits=5000.0", "utilization=100.0"), "extra_usage_used_up"},
	{proven("is_enabled=false"), "extra_usage_off"},
}

// withExtra is a Claude usage answer with the extra usage member given, unchanged for "".
func withExtra(body []byte, member string) []byte {
	if member == "" {
		return body
	}
	return append(body[:len(body)-1], `,"extra_usage":`+member+`}`...)
}

// withoutRowsExtraUsage is d as JSON with the rows' extra usage taken off, the one member a
// reading may change.
func withoutRowsExtraUsage(t *testing.T, d Decision) string {
	t.Helper()
	d.Rows = slices.Clone(d.Rows)
	for i := range d.Rows {
		d.Rows[i].ExtraUsage = nil
	}
	out, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// A model whose own week is used up on the account whose week resets first: the pick takes the
// other, and the explanation says why each was or was not taken, with the reset that decided it.
func TestAnExplanationGivesEachAccountsReasonForAModel(t *testing.T) {
	s, c := newTestState()
	setQuota(s, c, "claude-a", 0.9, 0.5, 24*time.Hour)
	setQuota(s, c, "claude-b", 0.9, 0.5, 3*24*time.Hour)
	opusWeek(s, c, "claude-a", 0, 24*time.Hour)
	opusWeek(s, c, "claude-b", 0.8, 3*24*time.Hour)
	c.add(time.Minute)
	in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: both}
	d := s.Explain(in)
	if d.Outcome != OutcomePick || d.AuthID != "claude-b" || d.ReasonCode != DecisionNew || d.Reason != "Weekly Opus quota resets soonest" || d.Offer != "host" {
		t.Fatalf("decision %+v", d)
	}
	b, a := decisionRow(d, "claude-b"), decisionRow(d, "claude-a")
	if b.Order != 1 || !b.Chosen || b.ReasonCode != RankReady || b.Params["window"] != "7d_opus" ||
		b.Params["reset_at"] != c.t.Add(3*24*time.Hour-time.Minute).UTC().Format(time.RFC3339) {
		t.Fatalf("chosen row %+v", b)
	}
	if a.Order != 2 || a.Chosen || a.ReasonCode != RankUsedUp || a.Reason != "Weekly Opus quota used up" || a.Params["window"] != "7d_opus" ||
		!a.ReadAt.Equal(c.t.Add(-time.Minute)) || !d.RetryAt.IsZero() {
		t.Fatalf("rejected row %+v, retry %v", a, d.RetryAt)
	}
	if d.ExtraUsagePermission != ExtraUsageUnavailable || a.ExtraUsage == nil || a.ExtraUsage.ReasonCode != "extra_usage_unread" {
		t.Fatalf("extra usage handed on: %q %+v", d.ExtraUsagePermission, a.ExtraUsage)
	}
	if got := checkedPick(s, in); got.AuthID != "claude-b" {
		t.Fatalf("pick %+v", got)
	}

	// The same accounts read with extra usage in each state: the same decision and pick, extra
	// usage never permitted, and only the rows' extra_usage differs.
	var first string
	for _, reading := range extraReadings {
		s, c := newTestState()
		for id, reset := range map[string]time.Duration{"claude-a": 24 * time.Hour, "claude-b": 3 * 24 * time.Hour} {
			opus := map[string]float64{"claude-a": 0, "claude-b": 0.8}[id]
			body := claudeUsage(Window{Kind: KindFiveHour, Remaining: 0.9, ResetAt: c.t.Add(3 * time.Hour)},
				Window{Kind: KindWeekly, Remaining: 0.5, ResetAt: c.t.Add(reset)}, Window{Kind: "7d_opus", Remaining: opus, ResetAt: c.t.Add(reset)})
			if !s.ReadUsage(id, "claude", withExtra(body, reading.member), c.t) {
				t.Fatal("reading refused")
			}
		}
		c.add(time.Minute)
		d := s.Explain(in)
		got := withoutRowsExtraUsage(t, d)
		if first == "" {
			first = got
		}
		if d.AuthID != "claude-b" || decisionRow(d, "claude-a").ReasonCode != RankUsedUp || got != first || d.ExtraUsagePermission != ExtraUsageUnavailable {
			t.Fatalf("%s moved the decision:\n%s\n%s", reading.code, got, first)
		}
		for _, row := range d.Rows {
			if row.ExtraUsage == nil || row.ExtraUsage.ReasonCode != reading.code {
				t.Fatalf("%s: row %s carries %+v", reading.code, row.AuthID, row.ExtraUsage)
			}
		}
		if got := checkedPick(s, in); got.AuthID != "claude-b" {
			t.Fatalf("%s: pick %+v", reading.code, got)
		}
	}
}

// Every Claude decision row carries the reading its seat's serving row shows: the counted row, a
// duplicate of the same account and a sign-in of the seat that serves another model alike. A
// disabled sign-in has no seat and carries its own last reading.
func TestDecisionRowsCarryTheirSeatsReading(t *testing.T) {
	const (
		seat   = "claude:23456789-2345-4234-8234-bcdef0123456/12345678-1234-4123-8123-abcdef012345"
		sonnet = "claude-sonnet-5-5"
	)
	s, c := newTestState()
	list := []CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "c", Provider: "claude"}, {ID: "d", Provider: "claude"}}
	s.UpdateInventory(list)
	s.UpdateRegistry([]Registered{
		{ID: "a", Provider: "claude", Models: []string{opus}},
		{ID: "b", Provider: "claude", Models: []string{sonnet}},
		{ID: "c", Provider: "claude", Models: []string{opus}},
		{ID: "d", Provider: "claude", Models: []string{opus}},
	})
	for _, id := range []string{"a", "b", "c", "d"} {
		s.SetIdentity(id, seat)
		s.ReadUsage(id, "claude", usedUpWith(c, `,"extra_usage":`+proven()), c.t)
	}
	c.add(time.Minute)
	s.ReadUsage("b", "claude", usedUpWith(c, `,"extra_usage":`+proven("used_credits=5000.0", "utilization=100.0")), c.t)
	c.add(time.Minute)
	s.ReadUsage("c", "claude", usedUpWith(c, `,"extra_usage":`+proven("is_enabled=false")), c.t)
	list[2].Disabled = true
	s.UpdateInventory(list)
	c.add(time.Minute)

	snap := s.BuildForModel("claude", opus, "")
	var counted *ExtraUsage
	for _, row := range snap.Serving.Rows {
		if row.Status == "serving" {
			counted = row.ExtraUsage
		}
	}
	if counted == nil || counted.ReasonCode != "extra_usage_used_up" {
		t.Fatalf("the seat's serving row: %+v", counted)
	}
	want, _ := json.Marshal(counted)
	for _, row := range snap.Preview.Rows {
		got, _ := json.Marshal(row.ExtraUsage)
		switch {
		case row.AuthID == "c":
			if row.ExtraUsage == nil || row.ExtraUsage.ReasonCode != "extra_usage_off" {
				t.Errorf("the disabled sign-in: %+v", row.ExtraUsage)
			}
		case string(got) != string(want):
			t.Errorf("%s (%s): %s, want %s", row.AuthID, row.ReasonCode, got, want)
		}
	}
	if ids := len(snap.Preview.Rows); ids != 4 {
		t.Fatalf("%d decision rows", ids)
	}
}

// A bound account the proxy leaves out: the pick moves the session, and the explanation names the
// bound account as not offered, the move and the account it lands on.
func TestAnExplanationOfAMissingHostCandidate(t *testing.T) {
	s, c := newTestState()
	setQuota(s, c, "claude-a", 0.9, 0.5, 24*time.Hour)
	setQuota(s, c, "claude-b", 0.9, 0.5, 3*24*time.Hour)
	pick(s, "claude:s1", opus, []Candidate{credB})
	served(s, c, "claude:s1", "claude-b", false)
	c.add(time.Minute)
	in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: []Candidate{credA}}
	d := s.Explain(in)
	if d.Outcome != OutcomePick || d.AuthID != "claude-a" || d.ReasonCode != DecisionLeft || d.Bound != "claude-b" ||
		d.Params["from"] != "claude-b" || d.Params["move"] != MoveLeftOut || d.Reason != "previous account unavailable; weekly quota resets soonest" {
		t.Fatalf("decision %+v", d)
	}
	if r := decisionRow(d, "claude-b"); r.Offered || r.Order != 0 || r.ReasonCode != DecisionUnseen || r.Params["move"] != MoveLeftOut {
		t.Fatalf("bound row %+v", r)
	}
	checkedPick(s, in)
}

// An offered bound account keeps its session, whatever ranks first; the explanation says so.
func TestAnExplanationOfAnActiveBinding(t *testing.T) {
	s, c := newTestState()
	setQuota(s, c, "claude-a", 0.9, 0.5, 3*24*time.Hour)
	setQuota(s, c, "claude-b", 0.9, 0.5, 24*time.Hour)
	pick(s, "claude:s1", opus, []Candidate{credA})
	served(s, c, "claude:s1", "claude-a", false)
	c.add(time.Minute)
	in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: both}
	d := s.Explain(in)
	if d.Outcome != OutcomeKeep || d.AuthID != "claude-a" || d.ReasonCode != DecisionKept || d.Bound != "claude-a" || d.Takeover != "claude-b" {
		t.Fatalf("decision %+v", d)
	}
	if r := decisionRow(d, "claude-a"); !r.Chosen || r.Order != 2 {
		t.Fatalf("the bound row is chosen where it ranks: %+v", r)
	}
	checkedPick(s, in)
}

// When every offered account is used up the pick still gives the first, and the
// explanation says when the first of them serves again.
func TestAnExplanationGivesTheNextPossibleRetry(t *testing.T) {
	s, c := newTestState()
	setQuota(s, c, "claude-a", 0.9, 0, 2*24*time.Hour)
	setQuota(s, c, "claude-b", 0.9, 0, 24*time.Hour)
	in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: both}
	d := s.Explain(in)
	if d.Outcome != OutcomePick || d.AuthID != "claude-a" || !d.RetryAt.Equal(c.t.Add(24*time.Hour)) {
		t.Fatalf("decision %+v", d)
	}
	if r := decisionRow(d, "claude-b"); r.ReasonCode != RankUsedUp || r.Params["back_at"] != c.t.Add(24*time.Hour).Format(time.RFC3339) {
		t.Fatalf("row %+v", r)
	}
	checkedPick(s, in)
}

// While a retry episode holds the request for its account, the explanation is the decline the
// pick gives, with when the hold ends.
func TestAnExplanationOfAHeldRetry(t *testing.T) {
	s, c := retrySetup(t, 4_000)
	pk(s, both...)
	s.Observe(Usage{Provider: "claude", Model: opus, SessionID: "claude:s1", AuthID: "claude-a", RequestedAt: c.t, Failed: true, ErrorText: "EOF", Latency: time.Millisecond})
	in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: []Candidate{credB}}
	d := s.Explain(in)
	if d.Outcome != OutcomeDecline || d.ReasonCode != DecisionRetry || d.Params["account"] != "claude-a" || d.RetryAt.IsZero() ||
		!strings.Contains(d.Reason, "retrying it now") {
		t.Fatalf("decision %+v", d)
	}
	if r := checkedPick(s, in); !r.Reject {
		t.Fatalf("pick %+v", r)
	}
}

// A held retry whose only offered account the plugin does not hold yet names it as the takeover,
// as the pick holds it once listed: the decline and the explanation both.
func TestAnExplanationOfAHeldRetryNamesAnOfferedAccountNotYetHeld(t *testing.T) {
	s, c := retrySetup(t, 4_000)
	s.UpdateInventory([]CredInfo{{ID: "claude-a", Provider: "claude", Email: "dana@example.com"}, {ID: "claude-b", Provider: "claude", Email: "kim@example.com", Disabled: true}})
	failed(s, c, "claude-a", "", 0, "unexpected EOF", time.Second, 0)
	in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: []Candidate{credC}}
	d := s.Explain(in)
	if d.Outcome != OutcomeDecline || d.Takeover != "claude-c" || decisionRow(d, "claude-c").Label != "•••" {
		t.Fatalf("decision %+v", d)
	}
	if r := checkedPick(s, in); !r.Reject || r.Reason != "quota-pilot: d••• lost its connection; retrying it now; ••• is next if needed" {
		t.Fatalf("pick %+v", r)
	}
}

// A bound session idle past a prompt cache with every reading stale is kept as bound, but the
// pick reads quota first, and that read can move it: the explanation says so.
func TestAnExplanationOfAKeepTheQuotaReadCanOverturn(t *testing.T) {
	s, c := twoAccounts(t)
	if r := pick(s, "claude:s1", opus, both); r.AuthID != "claude-a" {
		t.Fatalf("setup pick %+v", r)
	}
	served(s, c, "claude:s1", "claude-a", false)
	c.add(2 * time.Hour)
	in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: both}
	d := s.Explain(in)
	if d.Outcome != OutcomeKeep || d.AuthID != "claude-a" || !slices.Contains(d.Uncertain, UncertainRead) || !s.NeedsQuotaRead(in) {
		t.Fatalf("decision %+v", d)
	}
	setQuota(s, c, "claude-a", 0.9, 0, 24*time.Hour)
	setQuota(s, c, "claude-b", 0.9, 0.5, 4*24*time.Hour)
	if r := checkedPick(s, in); r.AuthID != "claude-b" {
		t.Fatalf("pick after the read %+v", r)
	}
}

// A pick the plugin leaves to the proxy says why, with no account.
func TestAnExplanationOfAPickLeftToTheProxy(t *testing.T) {
	s, _ := newTestState()
	for why, in := range map[string]PickInput{
		"no_session":           {Provider: "claude", Candidates: both},
		"no_candidates":        {Provider: "claude", Canonical: "claude:s1"},
		"unsupported_provider": {Provider: "gemini", Canonical: "claude:s1", Candidates: []Candidate{{ID: "g", Provider: "gemini"}}},
	} {
		d := s.Explain(in)
		if d.Outcome != OutcomeHost || d.ReasonCode != DecisionHost || d.Params["why"] != why || d.AuthID != "" || d.Reason == "" {
			t.Fatalf("%s: %+v", why, d)
		}
		checkedPick(s, in)
	}
}

// An explanation reads a fall that is due by now as decided, as the pick does, and leaves it
// undecided in the state; and it never holds an account, a session or a listing it was offered,
// whatever an account's extra usage reads.
func TestAnExplanationChangesNothing(t *testing.T) {
	var first string
	for _, reading := range extraReadings {
		s, c := newTestState()
		s.ReadUsage("claude-a", "claude", withExtra(claudeUsage(Window{Kind: KindFiveHour, Remaining: 0.9, ResetAt: c.t.Add(3 * time.Hour)},
			Window{Kind: KindWeekly, Remaining: 0.5, ResetAt: c.t.Add(3 * 24 * time.Hour)}), reading.member), c.t)
		setQuota(s, c, "claude-a", 0.9, 0.5, 3*24*time.Hour)
		reset := c.t.Add(24 * time.Hour)
		read := func(used float64, at time.Duration) {
			s.MergeWindows("claude-b", "claude", []Window{{Kind: KindWeekly, Remaining: 1 - used, ResetAt: reset, ObservedAt: c.t.Add(at), Source: "header"},
				{Kind: KindFiveHour, Remaining: 0.9, ResetAt: c.t.Add(3 * time.Hour), ObservedAt: c.t.Add(at)}})
		}
		read(1, 0)
		read(0.2, time.Second) // a fall from used up: decided only after it waits
		c.add(10 * time.Minute)
		in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:new", Candidates: []Candidate{credA, credB, {ID: "claude-n", Provider: "claude"}}}
		d, changed := explainChanged(s, in)
		if changed {
			t.Fatal("the explanation changed the state")
		}
		if d.AuthID != "claude-b" || decisionRow(d, "claude-b").ReasonCode != RankReady || decisionRow(d, "claude-n").ReasonCode != RankUnknown {
			t.Fatalf("decision %+v", d)
		}
		if a := decisionRow(d, "claude-a").ExtraUsage; a == nil || a.ReasonCode != reading.code {
			t.Fatalf("%s: claude-a carries %+v", reading.code, a)
		}
		if got := withoutRowsExtraUsage(t, d); first == "" {
			first = got
		} else if got != first {
			t.Fatalf("%s moved the decision:\n%s\n%s", reading.code, got, first)
		}
		if s.creds["claude-n"] != nil || s.sessions["claude:new"] != nil || len(s.listed) != 0 || s.creds["claude-b"].tracks[KindWeekly].fall == nil {
			t.Fatal("the explanation held something")
		}
		checkedPick(s, in)
		if s.creds["claude-b"].tracks[KindWeekly].fall != nil {
			t.Fatal("the pick left its fall undecided")
		}
	}
}

// Every code a decision gives travels with a sentence, so a reader that does not know the code
// can still show something true.
func TestEveryCodeComesWithASentence(t *testing.T) {
	s, c := newTestState()
	setQuota(s, c, "claude-a", 0.05, 0.5, 24*time.Hour)
	setQuota(s, c, "claude-b", 0.9, 0, 24*time.Hour)
	s.UpdateInventory([]CredInfo{{ID: "claude-a", Provider: "claude"}, {ID: "claude-b", Provider: "claude"}, {ID: "claude-c", Provider: "claude"}, {ID: "claude-d", Provider: "claude", Disabled: true}})
	for _, d := range []Decision{
		s.Explain(PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: []Candidate{credA, credB, {ID: "claude-c", Provider: "claude"}, {ID: "claude-d", Provider: "claude"}}}),
		*s.BuildForModel("claude", opus, "").Preview,
	} {
		if d.ReasonCode == "" || d.Reason == "" {
			t.Fatalf("decision %+v", d)
		}
		for _, r := range d.Rows {
			if r.ReasonCode == "" || r.Reason == "" {
				t.Fatalf("row %+v", r)
			}
		}
	}
}

// One session on b, which a pick without a choice keeps it on, and then the choice of a alone: every
// way in which the session, or a request without one, could still reach another account.
func TestAPickObeysTheChoice(t *testing.T) {
	onB := func(t *testing.T) *chosen {
		f := newChosen(t)
		if d := f.decide("claude:s1", opus, fourOffered...); d.AuthID != "b" {
			t.Fatalf("without a choice: %+v", d)
		}
		served(f.State, f.c, "claude:s1", "b", false)
		f.TakeLog()
		return f
	}
	picks := func(t *testing.T, d Decision, want string) {
		t.Helper()
		if d.Outcome != OutcomePick || d.AuthID != want {
			t.Fatalf("%s %q %s, want %s", d.Outcome, d.AuthID, d.Reason, want)
		}
	}
	stops := func(t *testing.T, d Decision, code string, status int) {
		t.Helper()
		if d.Outcome != OutcomeStop || d.AuthID != "" || d.ReasonCode != code || d.status != status || d.Stop == nil || !d.Stop.Qualified {
			t.Fatalf("%s %q %s %d %+v, want a stop %s %d", d.Outcome, d.AuthID, d.ReasonCode, d.status, d.Stop, code, status)
		}
	}
	t.Run("a session leaves with its next request, and the row and the move say why", func(t *testing.T) {
		f := onB(t)
		back := f.c.t.Add(24 * time.Hour)
		f.use("claude", "stop", map[string]policy.AccountUse{"a": {InUse: true}, "b": {BackAt: back.Format(time.RFC3339)}, "c": {}})
		d := f.decide("claude:s1", opus, fourOffered...)
		picks(t, d, "a")
		if d.why.kind != MoveChoice || d.ReasonCode != DecisionLeft || rowOrder(d) != "a,b,c,d" {
			t.Fatalf("%s %s, rows %s", d.why.kind, d.ReasonCode, rowOrder(d))
		}
		for _, r := range d.Rows[1:] {
			if r.Offered || r.ReasonCode != DecisionNotInUse || r.Reason != "not in use" || !r.BackAt.Equal(map[string]time.Time{"b": back}[r.AuthID]) {
				t.Fatalf("row %+v", r)
			}
		}
		served(f.State, f.c, "claude:s1", "a", false)
		if moved := moveLines(f.TakeLog()); len(moved) != 1 || moved[0].Move != MoveChoice || moved[0].From != "b" || moved[0].Cause == nil || moved[0].Cause.Reason != "not in use" {
			t.Fatalf("log %+v", moved)
		}
		if v := f.Build().Sessions["s1"]; v.AuthID != "a" || v.LastSwitch == nil || v.LastSwitch.Kind != MoveChoice || v.LastSwitch.From != "b" {
			t.Fatalf("%+v %+v", v, v.LastSwitch)
		}
	})
	t.Run("also when its account is not even offered", func(t *testing.T) {
		f := onB(t)
		f.only("stop", "a")
		d := f.decide("claude:s1", opus, fourOffered[0])
		picks(t, d, "a")
		if d.why.kind != MoveChoice || rowOrder(d) != "a,b" || d.Rows[1].ReasonCode != DecisionNotInUse {
			t.Fatalf("%s %+v", d.why.kind, d.Rows)
		}
	})
	t.Run("a session the user moved there by hand", func(t *testing.T) {
		f := onB(t)
		if ack := f.press("s1", "c"); ack.Status != "applied" {
			t.Fatalf("%+v", ack)
		}
		served(f.State, f.c, "claude:s1", "c", false)
		f.only("stop", "a")
		picks(t, f.decide("claude:s1", opus, fourOffered...), "a")
	})
	t.Run("its retry ends", func(t *testing.T) {
		f := onB(t)
		f.c.add(135 * time.Second)
		failed(f.State, f.c, "b", "", 0, `Post "http://x": EOF`, 135*time.Second, 0)
		if d := f.decide("claude:s1", opus, fourOffered[0], fourOffered[2]); d.Outcome != OutcomeDecline {
			t.Fatalf("without a choice: %+v", d)
		}
		f.only("stop", "a")
		picks(t, f.decide("claude:s1", opus, fourOffered[0], fourOffered[2]), "a")
		if len(f.episodes) != 0 {
			t.Fatalf("%+v", f.episodes)
		}
	})
	t.Run("nothing waits for the record of its last attempt", func(t *testing.T) {
		f := onB(t)
		f.decide("claude:s1", opus, fourOffered...)
		f.only("stop", "a")
		picks(t, f.decide("claude:s1", opus, fourOffered[0]), "a")
	})
	t.Run("lent time and a take-over end", func(t *testing.T) {
		f := newChosen(t)
		f.use("claude", "others", map[string]policy.AccountUse{"a": {InUse: true}, "b": {UsedUntil: f.c.t.Add(time.Hour).Format(time.RFC3339)}, "c": {}})
		picks(t, f.decide("claude:s1", opus, fourOffered...), "b")
		served(f.State, f.c, "claude:s1", "b", false)
		f.c.add(time.Hour)
		picks(t, f.decide("claude:s1", opus, fourOffered...), "a")
		served(f.State, f.c, "claude:s1", "a", false)
		f.left("a", 0)
		d := f.decide("claude:s1", opus, fourOffered...)
		picks(t, d, "b")
		if d.why.kind != MoveQuota {
			t.Fatalf("left a used-up account as %s", d.why.kind)
		}
		served(f.State, f.c, "claude:s1", "b", false)
		if d := f.decide("claude:s1", opus, fourOffered...); d.Outcome != OutcomeKeep || d.AuthID != "b" {
			t.Fatalf("the take-over does not hold: %+v", d)
		}
		f.c.add(3 * time.Hour)
		picks(t, f.decide("claude:s1", opus, fourOffered...), "a")
	})
	t.Run("while others take over, a session leaves a used-up account before it turns a request away", func(t *testing.T) {
		for _, limited := range []bool{false, true} {
			f := newExtraFix(t, 10, 10, 10)
			f.set("a", 10, proven()) // extra usage on: it would serve on, and cost money
			d, id := f.turn(abc, nil)
			f.want(d, "a", ExtraUsageUnavailable, "")
			f.serve(id, "a")
			if limited {
				f.chooses("others", map[string]policy.AccountUse{"a": {InUse: true}, "b": {}, "c": {}})
			}
			f.set("a", 100, proven())
			d, id = f.turn(abc, nil)
			if !limited {
				if d.Outcome != OutcomeKeep || d.AuthID != "a" {
					t.Fatalf("without a choice: %+v", d)
				}
				continue
			}
			picks(t, d, "b")
			if d.why.kind != MoveQuota || d.Params["from"] != "a" || d.ExtraUsagePermission != ExtraUsageUnavailable {
				t.Fatalf("%s %+v", d.why.kind, d)
			}
			f.serve(id, "b")
			for range 3 {
				if d, id = f.turn(abc, nil); d.Outcome != OutcomeKeep || d.AuthID != "b" {
					t.Fatalf("it does not stay: %+v", d)
				}
				f.serve(id, "b")
			}
		}
	})
	t.Run("also for one that takes over and is used up, and for a low account", func(t *testing.T) {
		f := newChosen(t)
		f.only("others", "a")
		f.left("a", 0)
		picks(t, f.decide("claude:s1", opus, fourOffered...), "b")
		served(f.State, f.c, "claude:s1", "b", false)
		f.left("b", 0)
		f.left("c", .01)
		if v := f.Build().Sessions["s1"]; !v.SwitchImminent || v.SwitchReason != "5-hour quota used up" || v.NextAuthID != "c" {
			t.Fatalf("imminent %v %q next %q", v.SwitchImminent, v.SwitchReason, v.NextAuthID)
		}
		picks(t, f.decide("claude:s1", opus, fourOffered...), "c")
	})
	t.Run("also when the proxy does not offer the used-up account and its retry is held", func(t *testing.T) {
		for _, tc := range []struct {
			name, whenUsedUp string // "" for no choice
			left             float64
			want             string
		}{
			{"no choice", "", 0, OutcomeDecline},
			{"others, not used up", "others", .5, OutcomeDecline},
			{"others", "others", 0, OutcomePick},
			{"stop, not used up", "stop", .5, OutcomeDecline},
			{"stop", "stop", 0, OutcomeStop},
		} {
			f := newChosen(t)
			served(f.State, f.c, "claude:s1", "a", false)
			if tc.whenUsedUp != "" {
				f.only(tc.whenUsedUp, "a")
			}
			f.c.add(135 * time.Second)
			failed(f.State, f.c, "a", "", 0, `Post "http://x": EOF`, 135*time.Second, 0)
			f.left("a", tc.left)
			if tc.want == OutcomePick {
				if v := f.Build().Sessions["s1"]; v.Retry != nil || !v.SwitchImminent {
					t.Fatalf("%s: the session says it retries: %+v", tc.name, v.Retry)
				}
			}
			d := f.decide("claude:s1", opus, fourOffered[1:]...)
			if d.Outcome != tc.want {
				t.Fatalf("%s: %+v", tc.name, d)
			}
			if held := len(f.episodes) > 0; held != (tc.want == OutcomeDecline) {
				t.Fatalf("%s: retries held %+v", tc.name, f.episodes)
			}
			switch tc.want {
			case OutcomePick:
				picks(t, d, "b")
				if d.why != (leaving{MoveQuota, "5-hour quota used up"}) || rowOrder(d) != "b,c,d,a" {
					t.Fatalf("%+v, rows %s", d.why, rowOrder(d))
				}
			case OutcomeStop:
				stops(t, d, RankUsedUp, 400)
			}
		}
	})
	t.Run("nor for the record of its last attempt", func(t *testing.T) {
		for whenUsedUp, want := range map[string]string{"others": OutcomePick, "stop": OutcomeStop} {
			f := newChosen(t)
			f.only(whenUsedUp, "a")
			picks(t, f.decide("claude:s1", opus, fourOffered...), "a")
			served(f.State, f.c, "claude:s1", "a", false)
			f.decide("claude:s1", opus, fourOffered...)
			f.left("a", 0)
			if d := f.decide("claude:s1", opus, fourOffered[1:]...); d.Outcome != want {
				t.Fatalf("%s: %+v", whenUsedUp, d)
			}
		}
	})
	t.Run("a used-up account that may pay is still waited for", func(t *testing.T) {
		f := newExtraFix(t)
		f.rules(f.rule("c", xOpus))
		f.chooses("stop", map[string]policy.AccountUse{"a": {}, "b": {}, "c": {InUse: true}})
		d, id := f.turn(abc, nil)
		f.want(d, "c", ExtraUsageAutomatic, "")
		f.serve(id, "c")
		failed(f.s, f.c, "c", "", 0, `Post "http://x": EOF`, 10*time.Second, 0)
		if d, _ := f.turn([]Candidate{xa, xb}, nil); d.Outcome != OutcomeDecline {
			t.Fatalf("%+v", d)
		}
	})
	t.Run("the account it goes to is read first when its quota is unknown", func(t *testing.T) {
		f := newChosen(t)
		f.use("claude", "others", map[string]policy.AccountUse{"a": {InUse: true}, "b": {}})
		served(f.State, f.c, "claude:s1", "a", false)
		f.creds["b"].Windows = nil
		in := PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: fourOffered}
		if f.NeedsQuotaRead(in) {
			t.Fatal("read for a session that stays")
		}
		f.left("a", 0)
		if !f.NeedsQuotaRead(in) {
			t.Fatal("b is chosen blind")
		}
	})
	t.Run("while another account in use can serve, the ordinary rule holds", func(t *testing.T) {
		f := newChosen(t)
		f.only("others", "a", "b")
		served(f.State, f.c, "claude:s1", "a", false)
		f.left("a", 0)
		if d := f.decide("claude:s1", opus, fourOffered...); d.Outcome != OutcomeKeep || d.AuthID != "a" {
			t.Fatalf("%+v", d)
		}
	})
	t.Run("a new account is never used", func(t *testing.T) {
		f := newChosen(t)
		f.only("others", "a")
		f.left("a", 0)
		f.left("b", 0)
		f.left("c", 0)
		stops(t, f.decide("claude:s1", opus, fourOffered...), RankUsedUp, 400)
	})
	t.Run("only accounts that are not in use are offered", func(t *testing.T) {
		f := onB(t)
		f.only("stop", "a")
		d := f.decide("claude:s1", opus, fourOffered[1:]...)
		stops(t, d, StopNoOffer, 503)
		if d.Reason != "quota-pilot: The proxy offered only accounts that are not in use. Send the message again." {
			t.Fatal(d.Reason)
		}
	})
	t.Run("nothing is offered", func(t *testing.T) {
		f := onB(t)
		f.only("stop", "a")
		if d := f.decide("claude:s1", opus); d.Outcome != OutcomeHost {
			t.Fatalf("%+v", d)
		}
		f.left("a", 0)
		stops(t, f.decide("claude:s1", opus), RankUsedUp, 400)
	})
	t.Run("a request without a session", func(t *testing.T) {
		f := newChosen(t)
		if d := f.decide("", opus, fourOffered...); d.Outcome != OutcomeHost || d.Params["why"] != "no_session" {
			t.Fatalf("without a choice: %+v", d)
		}
		f.only("stop", "a")
		picks(t, f.decide("", opus, fourOffered...), "a")
		f.left("a", 0)
		stops(t, f.decide("", opus, fourOffered...), RankUsedUp, 400)
		if len(f.bindings) != 0 || len(f.sessions) != 0 {
			t.Fatalf("kept %+v %+v", f.bindings, f.sessions)
		}
	})
	t.Run("an offer with a provider Quota Pilot does not manage", func(t *testing.T) {
		f := newChosen(t)
		mixed := append([]Candidate{{ID: "z", Provider: "gemini"}, {ID: "w", Provider: "gemini"}}, fourOffered...)
		if d := f.decide("claude:s1", opus, mixed...); d.Outcome != OutcomeHost || d.Params["why"] != "unsupported_provider" {
			t.Fatalf("without a choice: %+v", d)
		}
		f.only("stop", "a")
		picks(t, f.decide("claude:s1", opus, mixed...), "a")
		f.left("a", 0)
		picks(t, f.decide("claude:s1", opus, mixed...), "w")
		if f.creds["w"] != nil {
			t.Fatal("an account of another provider is kept")
		}
	})
	t.Run("low, unread and resting ones in use are tried, nobody steps in", func(t *testing.T) {
		for name, adjust := range map[string]func(*chosen){
			"low":     func(f *chosen) { f.left("a", .01) },
			"unread":  func(f *chosen) { f.creds["a"].Windows = nil },
			"resting": func(f *chosen) { restOn(f.State, f.c, "a") },
		} {
			f := newChosen(t)
			f.only("others", "a")
			adjust(f)
			if d := f.decide("claude:s1", opus, fourOffered...); d.AuthID != "a" {
				t.Fatalf("%s: %+v", name, d)
			}
		}
	})
	t.Run("a subagent and its own thread", func(t *testing.T) {
		f := onB(t)
		child := "claude:s1" + agentMarker + "x"
		served(f.State, f.c, child, "b", false)
		f.only("stop", "a")
		picks(t, f.decide(child, opus, fourOffered...), "a")
	})
	t.Run("the choice for Claude leaves Codex alone, and the other way round", func(t *testing.T) {
		f := newChosen(t)
		codex := []Candidate{{ID: "x", Provider: "codex"}, {ID: "y", Provider: "codex"}}
		in := PickInput{Provider: "codex", Model: astra, Canonical: "codex:c1", Candidates: codex}
		first := checkedPick(f.State, in).AuthID
		f.only("stop", "a")
		if got := checkedPick(f.State, in).AuthID; got != first {
			t.Fatalf("picked %s, then %s", first, got)
		}
		f = newChosen(t)
		other := map[string]string{"x": "y", "y": "x"}[first]
		f.use("codex", "stop", map[string]policy.AccountUse{first: {}, other: {InUse: true}})
		if got := checkedPick(f.State, in).AuthID; got != other {
			t.Fatalf("picked %s", got)
		}
		picks(t, f.decide("claude:s1", opus, fourOffered...), "b")
	})
}

// A session's preview names its account and gives each account one row, also where the request stops.
func TestAStoppedPreviewNamesTheBoundAccountOnce(t *testing.T) {
	for _, tc := range []struct {
		name, bound, code string
		adjust            func(*chosen)
	}{
		{"others, all used up", "a", RankUsedUp, func(f *chosen) {
			f.only("others", "a")
			f.left("a", 0)
			f.left("b", 0)
			f.left("c", 0)
		}},
		{"on one that is used up and held back", "a", StopCooling, func(f *chosen) {
			f.left("a", 0)
			f.change("a", func(c *CredInfo) { c.Unavailable, c.NextRetryAfter = true, f.c.t.Add(3*time.Minute) })
		}},
		{"on an account that is off", "b", DecisionNotInUse, func(f *chosen) { f.left("a", 0) }},
		{"on the one the proxy holds back", "a", StopCooling, func(f *chosen) {
			f.change("a", func(c *CredInfo) { c.Unavailable, c.NextRetryAfter = true, f.c.t.Add(3*time.Minute) })
		}},
		{"on the one that is used up", "a", RankUsedUp, func(f *chosen) { f.left("a", 0) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newChosen(t)
			served(f.State, f.c, "claude:s1", tc.bound, false)
			f.only("stop", "a")
			tc.adjust(f)
			d := f.BuildForModel("claude", opus, "s1").Preview
			if d.Outcome != OutcomeStop || d.Bound != tc.bound {
				t.Fatalf("%s, bound %q", d.Outcome, d.Bound)
			}
			rows := map[string][]string{}
			for _, r := range d.Rows {
				rows[r.AuthID] = append(rows[r.AuthID], r.ReasonCode)
			}
			if len(rows) != 4 || len(d.Rows) != 4 || rows[tc.bound][0] != tc.code {
				t.Fatalf("rows %v", rows)
			}
		})
	}
}

// A pick whose decision panicked answers by the setting alone.
func TestAPanickedPickObeysTheChoice(t *testing.T) {
	f := newChosen(t)
	gemini := Candidate{ID: "0", Provider: "gemini"}
	check := func(step, session string, offer []Candidate, want PickResult) {
		t.Helper()
		if got := f.PanicPick(PickInput{Provider: "claude", Model: opus, Canonical: session, Candidates: offer}); got != want {
			t.Errorf("%s: %+v, want %+v", step, got, want)
		}
	}
	refusal := PickResult{Handled: true, Reject: true, Reason: offeredOthers, Status: 503, Code: StopNoOffer}
	check("no choice", "claude:s1", fourOffered, PickResult{Handled: true, AuthID: "a"})
	check("no choice, no session", "", fourOffered, PickResult{})
	f.only("stop", "c")
	check("in use", "claude:s1", fourOffered, PickResult{Handled: true, AuthID: "c"})
	check("without a session", "", fourOffered, PickResult{Handled: true, AuthID: "c"})
	check("not offered", "claude:s1", fourOffered[:2], refusal)
	check("an account never seen", "claude:s1", []Candidate{{ID: "ghost", Provider: "claude"}}, refusal)
	check("nothing offered", "claude:s1", nil, PickResult{})
	check("beside another provider", "", append([]Candidate{gemini}, fourOffered[:2]...), PickResult{Handled: true, AuthID: "0"})
	f.only("others", "c")
	check("others", "claude:s1", fourOffered[:2], PickResult{Handled: true, AuthID: "a"})
	check("others, and only a new one", "claude:s1", fourOffered[3:], refusal)
}
