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
