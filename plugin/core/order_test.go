package core

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// The account order of the policy, at the State's public seams: the pick, its explanation and the
// model snapshot's preview. Every account, seat and reference here is made up.

const madeUpOrg = "00000000-0000-4000-8000-0000000000f0"

// madeUpSeat is a verified Claude identity of seat n in one made-up organization.
func madeUpSeat(n int) string {
	return fmt.Sprintf("claude:00000000-0000-4000-8000-%012d/%s", n, madeUpOrg)
}

// orderedAccounts holds the accounts named, each signed in to the seat given (0 for none
// verified), with fresh readings: 5-hour left as given and a week half left resetting as given, or
// with no reset known when that is negative.
type orderedAccount struct {
	id    string
	seat  int
	five  float64
	reset time.Duration
	// fiveReset is when the 5-hour window resets, from now; 0 for in three hours.
	fiveReset time.Duration
}

func orderedState(t *testing.T, accounts ...orderedAccount) (*State, *clock) {
	t.Helper()
	s, c := newTestState()
	var list []CredInfo
	for i, a := range accounts {
		list = append(list, CredInfo{ID: a.id, Index: fmt.Sprint(i + 1), Provider: "claude"})
	}
	s.UpdateInventory(list)
	for _, a := range accounts {
		if a.seat > 0 {
			s.SetIdentity(a.id, madeUpSeat(a.seat))
		}
		five, week := Window{Kind: KindFiveHour, Remaining: a.five, ResetAt: c.t.Add(3 * time.Hour), ObservedAt: c.t},
			Window{Kind: KindWeekly, Remaining: 0.5, ResetAt: c.t.Add(a.reset), ObservedAt: c.t}
		if a.fiveReset > 0 {
			five.ResetAt = c.t.Add(a.fiveReset)
		}
		if a.reset < 0 { // a week read with no reset
			week.ResetAt = time.Time{}
		}
		s.MergeWindows(a.id, "claude", []Window{five, week})
	}
	return s, c
}

// referenceOf is the account's management reference, as the model snapshot gives it.
func referenceOf(t *testing.T, s *State, id string) string {
	t.Helper()
	for _, r := range s.BuildForModel("claude", "claude-opus-5-5", "").Serving.Rows {
		if r.ID == id && r.Reference != "" {
			return r.Reference
		}
	}
	t.Fatalf("%s has no reference", id)
	return ""
}

func withOrder(s *State, floor float64, order map[string]policy.Order) {
	s.SetConfig(Config{MinFiveHourLeftPercent: floor, AccountOrder: order})
}

// explained is what a new session would meet for the offer, checked against the pick it then takes.
func explained(t *testing.T, s *State, session string, offer ...Candidate) Decision {
	t.Helper()
	in := PickInput{Provider: "claude", Model: "claude-opus-5-5", Canonical: "claude:" + session, Candidates: offer}
	d := s.Explain(in)
	if got := checkedPick(s, in); got.AuthID != d.AuthID {
		t.Fatalf("explained %s, picked %s", d.AuthID, got.AuthID)
	}
	return d
}

func rowOrder(d Decision) string {
	var ids []string
	for _, r := range d.Rows {
		ids = append(ids, r.AuthID)
	}
	return strings.Join(ids, ",")
}

// a with 26% of its 5-hour window left and the week resetting first, b with 48% and a later week:
// the order ranks only the ready ones. Under a floor of 30 a is low, so b serves whatever the list
// says, and a's row says it is low; under 25 both are ready, and each method puts its own first.
func TestTheAccountOrderRanksOnlyEquallyReadyAccounts(t *testing.T) {
	a, b := Candidate{ID: "claude-one", Provider: "claude"}, Candidate{ID: "claude-two", Provider: "claude"}
	s, _ := orderedState(t, orderedAccount{"claude-one", 1, 0.26, 24 * time.Hour, 0}, orderedAccount{"claude-two", 2, 0.48, 4 * 24 * time.Hour, 0})
	refA, refB := referenceOf(t, s, "claude-one"), referenceOf(t, s, "claude-two")
	aFirst := map[string]policy.Order{"claude": {By: OrderListed, Accounts: []string{refA, refB}}}

	withOrder(s, 30, aFirst)
	d := explained(t, s, "s1", a, b)
	if d.AuthID != "claude-two" || rowOrder(d) != "claude-two,claude-one" {
		t.Fatalf("floor 30: %+v", d)
	}
	if low := decisionRow(d, "claude-one"); low.ReasonCode != RankLow || low.Params["floor_percent"] != "30" || low.Params["order_by"] != "" {
		t.Fatalf("a low account is ordered: %+v", low)
	}
	if ready := decisionRow(d, "claude-two"); ready.Params["order_by"] != OrderListed || ready.Params["listed_position"] != "2" {
		t.Fatalf("b's row: %+v", ready)
	}

	for _, tc := range []struct {
		name  string
		order map[string]policy.Order
		want  string
		rows  map[string]map[string]string // a row's parameters the order adds
	}{
		{"listed a first", aFirst, "claude-one,claude-two", map[string]map[string]string{
			"claude-one": {"order_by": OrderListed, "listed_position": "1"}, "claude-two": {"order_by": OrderListed, "listed_position": "2"}}},
		{"listed b first", map[string]policy.Order{"claude": {By: OrderListed, Accounts: []string{refB, refA}}}, "claude-two,claude-one", nil},
		{"most left", map[string]policy.Order{"claude": {By: OrderMostLeft}}, "claude-two,claude-one", map[string]map[string]string{
			"claude-two": {"order_by": OrderMostLeft, "left_percent": "48", "window": KindFiveHour, "reset_at": ""},
			"claude-one": {"order_by": OrderMostLeft, "left_percent": "26", "window": KindFiveHour}}},
		{"reset first", map[string]policy.Order{"claude": {By: OrderResetFirst}}, "claude-one,claude-two", map[string]map[string]string{
			"claude-one": {"order_by": OrderResetFirst, "window": KindWeekly, "tie": ""}}},
		{"another provider's order", map[string]policy.Order{"codex": {By: OrderMostLeft}}, "claude-one,claude-two", map[string]map[string]string{
			"claude-one": {"order_by": ""}, "claude-two": {"order_by": ""}}},
		{"no order", nil, "claude-one,claude-two", map[string]map[string]string{"claude-one": {"order_by": ""}}},
	} {
		withOrder(s, 25, tc.order)
		d := explained(t, s, "s-"+tc.name, a, b)
		if rowOrder(d) != tc.want || d.AuthID != strings.Split(tc.want, ",")[0] {
			t.Errorf("%s: %s, picked %s", tc.name, rowOrder(d), d.AuthID)
		}
		for id, params := range tc.rows {
			row := decisionRow(d, id)
			for k, v := range params {
				if row.Params[k] != v {
					t.Errorf("%s: %s %s = %q, want %q", tc.name, id, k, row.Params[k], v)
				}
			}
		}
	}
	// No order says nothing new on the rows: they read as they always have.
	withOrder(s, 25, nil)
	if d := explained(t, s, "s-plain", a, b); !reflect.DeepEqual(decisionRow(d, "claude-one").Params, map[string]string{"window": KindWeekly, "reset_at": "2026-10-05T12:00:00Z"}) {
		t.Fatalf("an unordered row: %+v", decisionRow(d, "claude-one").Params)
	}
}

// A list puts its accounts first, sign-ins of one account together; an account added since, and
// one whose identity is not verified, follow in the default order and say why. A listed reference
// the proxy holds no verified account for is skipped and named, by its place only.
func TestAListAppendsNewAndUnverifiedAccountsAndNamesUnknownOnes(t *testing.T) {
	s, _ := orderedState(t,
		orderedAccount{"claude-one", 1, 0.9, 24 * time.Hour, 0},
		orderedAccount{"claude-one2", 1, 0.9, 24 * time.Hour, 0}, // a second sign-in of a's seat
		orderedAccount{"claude-two", 2, 0.9, 4 * 24 * time.Hour, 0},
		orderedAccount{"claude-c", 3, 0.9, 2 * 24 * time.Hour, 0}, // added after the list was written
		orderedAccount{"claude-d", 0, 0.9, 3 * 24 * time.Hour, 0}, // identity not verified
	)
	gone := "acc_" + strings.Repeat("Z", 43)
	withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderListed, Accounts: []string{referenceOf(t, s, "claude-two"), gone, referenceOf(t, s, "claude-one")}}})
	var offer []Candidate
	for _, id := range []string{"claude-d", "claude-c", "claude-two", "claude-one2", "claude-one"} {
		offer = append(offer, Candidate{ID: id, Provider: "claude"})
	}
	d := explained(t, s, "s1", offer...)
	if rowOrder(d) != "claude-two,claude-one,claude-one2,claude-c,claude-d" {
		t.Fatalf("order %s", rowOrder(d))
	}
	want := map[string]map[string]string{
		"claude-two":  {"listed_position": "1", "order_fallback": "", "tie": ""},
		"claude-one":  {"listed_position": "3", "tie": ""},
		"claude-one2": {"listed_position": "3", "tie": "id"},
		"claude-c":    {"listed_position": "", "order_fallback": OrderUnlisted, "tie": ""},
		"claude-d":    {"listed_position": "", "order_fallback": OrderUnverified},
	}
	for id, params := range want {
		row := decisionRow(d, id)
		for k, v := range params {
			if row.Params[k] != v {
				t.Errorf("%s %s = %q, want %q", id, k, row.Params[k], v)
			}
		}
	}
	unknown := []*policy.Problem{{Path: "policy.account_order[0].accounts[1]", Code: WarnUnknownReference}}
	if !reflect.DeepEqual(d.Warnings, unknown) || !reflect.DeepEqual(s.OrderWarnings(s.Config().AccountOrder), unknown) {
		t.Fatalf("warnings %v", d.Warnings)
	}
	if strings.Contains(fmt.Sprint(d.Warnings), "acc_") {
		t.Fatal("a warning repeats the reference")
	}
}

// Ranked by reset, equal resets fall to the stable id and say so, and a week whose reset is not
// known comes after every known one, saying that too. With no known reset ranked before it, it
// comes after none, so it says nothing of one.
func TestTheResetOrderNamesTiesAndMissingResets(t *testing.T) {
	s, _ := orderedState(t,
		orderedAccount{"claude-two", 2, 0.9, 24 * time.Hour, 0},
		orderedAccount{"claude-one", 1, 0.9, 24 * time.Hour, 0},
		orderedAccount{"claude-c", 3, 0.9, -1, 0},
		orderedAccount{"claude-d", 4, 0.9, -1, 0},
	)
	withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderResetFirst}})
	d := explained(t, s, "s1", Candidate{ID: "claude-c", Provider: "claude"}, Candidate{ID: "claude-two", Provider: "claude"}, Candidate{ID: "claude-one", Provider: "claude"})
	if rowOrder(d) != "claude-one,claude-two,claude-c" {
		t.Fatalf("order %s", rowOrder(d))
	}
	if a, b, c := decisionRow(d, "claude-one"), decisionRow(d, "claude-two"), decisionRow(d, "claude-c"); a.Params["tie"] != "" || b.Params["tie"] != "id" ||
		c.Params["reset"] != "unknown" || c.Params["reset_at"] != "" || c.Params["tie"] != "" {
		t.Fatalf("rows %+v %+v %+v", a.Params, b.Params, c.Params)
	}
	d = explained(t, s, "s2", Candidate{ID: "claude-c", Provider: "claude"})
	if row := decisionRow(d, "claude-c"); row.Params["order_by"] != OrderResetFirst || row.Params["reset"] != "" {
		t.Fatalf("sole %+v", row.Params)
	}
	d = explained(t, s, "s3", Candidate{ID: "claude-d", Provider: "claude"}, Candidate{ID: "claude-c", Provider: "claude"})
	if c, dd := decisionRow(d, "claude-c"), decisionRow(d, "claude-d"); rowOrder(d) != "claude-c,claude-d" ||
		c.Params["reset"] != "" || dd.Params["reset"] != "" || dd.Params["tie"] != "id" {
		t.Fatalf("none known %s %+v %+v", rowOrder(d), c.Params, dd.Params)
	}
}

// Most left weighs only accounts held to the same limits: one with a week of the model's own and
// one without cannot be weighed, so the default order decides and every row says why.
func TestMostLeftFallsBackToTheDefaultOrderOnLimitsThatDiffer(t *testing.T) {
	s, c := orderedState(t, orderedAccount{"claude-one", 1, 0.3, 24 * time.Hour, 0}, orderedAccount{"claude-two", 2, 0.9, 4 * 24 * time.Hour, 0})
	opusWeek(s, c, "claude-one", 0.9, 2*24*time.Hour)
	withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderMostLeft}})
	d := explained(t, s, "s1", Candidate{ID: "claude-two", Provider: "claude"}, Candidate{ID: "claude-one", Provider: "claude"})
	if rowOrder(d) != "claude-one,claude-two" {
		t.Fatalf("order %s", rowOrder(d))
	}
	for _, id := range []string{"claude-one", "claude-two"} {
		if row := decisionRow(d, id); row.Params["order_fallback"] != OrderIncomparable || row.Params["left_percent"] != "" || row.Params["reset_at"] == "" {
			t.Fatalf("%s: %+v", id, row.Params)
		}
	}
	// With the same limits read on both, the tightest one decides: b's 5-hour 90% against a's 30%.
	opusWeek(s, c, "claude-two", 0.95, 2*24*time.Hour)
	d = explained(t, s, "s2", Candidate{ID: "claude-one", Provider: "claude"}, Candidate{ID: "claude-two", Provider: "claude"})
	if rowOrder(d) != "claude-two,claude-one" || decisionRow(d, "claude-one").Params["left_percent"] != "30" || decisionRow(d, "claude-one").Params["window"] != KindFiveHour {
		t.Fatalf("comparable %s %+v", rowOrder(d), decisionRow(d, "claude-one").Params)
	}
}

// Equal deciding values fall to the default order, whose earliest reset comes before the id: z,
// resetting a day before a, comes first though its id sorts last, so a's row says the reset
// decided, not the id. Most left names the reset it compared, as it names no reset_at; two
// sign-ins of one listed seat keep their reset_at.
func TestAnEarlierResetDecidesEqualValuesAndNamesIt(t *testing.T) {
	s, _ := orderedState(t, orderedAccount{"claude-z", 1, 0.8, 24 * time.Hour, 0}, orderedAccount{"claude-a", 1, 0.9, 2 * 24 * time.Hour, 0})
	for _, tc := range []struct {
		order policy.Order
		z, a  map[string]string
	}{
		{policy.Order{By: OrderMostLeft},
			map[string]string{"left_percent": "50", "tie": "", "order_reset_at": "2026-10-05T12:00:00Z", "reset_at": ""},
			map[string]string{"left_percent": "50", "tie": "reset", "order_reset_at": "2026-10-06T12:00:00Z", "reset_at": ""}},
		{policy.Order{By: OrderListed, Accounts: []string{referenceOf(t, s, "claude-z")}},
			map[string]string{"listed_position": "1", "tie": "", "reset_at": "2026-10-05T12:00:00Z", "order_reset_at": ""},
			map[string]string{"listed_position": "1", "tie": "reset", "reset_at": "2026-10-06T12:00:00Z", "order_reset_at": ""}},
	} {
		withOrder(s, 25, map[string]policy.Order{"claude": tc.order})
		d := explained(t, s, "s-"+tc.order.By, Candidate{ID: "claude-a", Provider: "claude"}, Candidate{ID: "claude-z", Provider: "claude"})
		if rowOrder(d) != "claude-z,claude-a" {
			t.Fatalf("%s: order %s", tc.order.By, rowOrder(d))
		}
		for id, want := range map[string]map[string]string{"claude-z": tc.z, "claude-a": tc.a} {
			row := decisionRow(d, id)
			for k, v := range want {
				if row.Params[k] != v {
					t.Errorf("%s: %s %s = %q, want %q", tc.order.By, id, k, row.Params[k], v)
				}
			}
		}
	}
}

// The near-reset exception makes an account ready; most left still ranks it on what its 5-hour
// window reads. a has 10% left resetting in 20 minutes and 80% of its week, b 40% and 30%: both
// serve, and b's tightest 30% beats a's read 10%.
func TestMostLeftRanksANearResetWindowOnItsReading(t *testing.T) {
	s, c := orderedState(t, orderedAccount{"claude-a", 1, 0.1, 24 * time.Hour, 20 * time.Minute}, orderedAccount{"claude-b", 2, 0.4, 4 * 24 * time.Hour, 0})
	s.MergeWindows("claude-a", "claude", []Window{{Kind: KindWeekly, Remaining: 0.8, ResetAt: c.t.Add(24 * time.Hour), ObservedAt: c.t}})
	s.MergeWindows("claude-b", "claude", []Window{{Kind: KindWeekly, Remaining: 0.3, ResetAt: c.t.Add(4 * 24 * time.Hour), ObservedAt: c.t}})
	s.SetConfig(Config{MinFiveHourLeftPercent: 25, AccountOrder: map[string]policy.Order{"claude": {By: OrderMostLeft}},
		Switching: &policy.Switching{RefillSoonMinutes: 30, MoveAfterIdleHours: 1, ReturnAfterIdleHours: 1}})
	d := explained(t, s, "s1", Candidate{ID: "claude-a", Provider: "claude"}, Candidate{ID: "claude-b", Provider: "claude"})
	if rowOrder(d) != "claude-b,claude-a" {
		t.Fatalf("order %s", rowOrder(d))
	}
	a, b := decisionRow(d, "claude-a"), decisionRow(d, "claude-b")
	if a.ReasonCode != RankReady || b.ReasonCode != RankReady {
		t.Fatalf("both ready: %s %s", a.ReasonCode, b.ReasonCode)
	}
	if a.Params["left_percent"] != "10" || a.Params["window"] != KindFiveHour || b.Params["left_percent"] != "30" || b.Params["window"] != KindWeekly {
		t.Fatalf("rows %+v %+v", a.Params, b.Params)
	}
}

// A policy edit moves no session: a warm binding, a session the user switched, a child thread and
// a binding read as used up but not yet refused all keep their account, idle or not, while a new
// session follows the new order.
func TestAPolicyEditNeverMovesASessionByItself(t *testing.T) {
	a, b := Candidate{ID: "claude-one", Provider: "claude"}, Candidate{ID: "claude-two", Provider: "claude"}
	s, c := orderedState(t, orderedAccount{"claude-one", 1, 0.9, 24 * time.Hour, 0}, orderedAccount{"claude-two", 2, 0.9, 4 * 24 * time.Hour, 0})
	served(s, c, "claude:s1", pick(s, "claude:s1", "claude-opus-5-5", []Candidate{a, b}).AuthID, true)
	served(s, c, "claude:s2", pick(s, "claude:s2", "claude-opus-5-5", []Candidate{a, b}).AuthID, true)
	served(s, c, "claude:s1:agent:x", pick(s, "claude:s1:agent:x", "claude-opus-5-5", []Candidate{a, b}).AuthID, true)
	if ack := s.Apply(Command{CommandID: "c1", Session: "s2", BootID: "boot-1", CreatedAt: c.t, Action: "switch", AuthID: "claude-one"}); ack.Status != "applied" {
		t.Fatalf("switch %+v", ack)
	}
	withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderListed, Accounts: []string{referenceOf(t, s, "claude-two"), referenceOf(t, s, "claude-one")}}})
	for _, wait := range []time.Duration{time.Minute, 3 * time.Hour} {
		c.add(wait)
		setQuota(s, c, "claude-one", 0.9, 0.5, 24*time.Hour)
		setQuota(s, c, "claude-two", 0.9, 0.5, 4*24*time.Hour)
		for _, session := range []string{"s1", "s2", "s1:agent:x"} {
			if d := explained(t, s, session, a, b); d.Outcome != OutcomeKeep || d.AuthID != "claude-one" {
				t.Fatalf("after %s, %s: %+v", wait, session, d)
			}
		}
		if d := explained(t, s, "new-"+wait.String(), a, b); d.AuthID != "claude-two" {
			t.Fatalf("a new session: %+v", d)
		}
	}
	// Read used up, a's sessions stay until it turns a request away: a fresh zero is still healthy.
	s.MergeWindows("claude-one", "claude", []Window{{Kind: KindWeekly, Remaining: 0, ResetAt: c.t.Add(24 * time.Hour), ObservedAt: c.t}})
	if d := explained(t, s, "s1", a, b); d.Outcome != OutcomeKeep || d.AuthID != "claude-one" {
		t.Fatalf("a used-up binding before a refusal: %+v", d)
	}
}

// A failover goes where the order says, and only a success there moves the session: a late
// success from the account it left does not take it back.
func TestAnOrderedTakeoverCommitsOnlyOnSuccess(t *testing.T) {
	s, c := orderedState(t,
		orderedAccount{"claude-one", 1, 0.9, 24 * time.Hour, 0},
		orderedAccount{"claude-two", 2, 0.9, 2 * 24 * time.Hour, 0},
		orderedAccount{"claude-c", 3, 0.9, 4 * 24 * time.Hour, 0},
	)
	three := []Candidate{{ID: "claude-one", Provider: "claude"}, {ID: "claude-two", Provider: "claude"}, {ID: "claude-c", Provider: "claude"}}
	served(s, c, "claude:s1", pick(s, "claude:s1", "claude-opus-5-5", three).AuthID, false)
	withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderListed, Accounts: []string{referenceOf(t, s, "claude-c"), referenceOf(t, s, "claude-two")}}})
	left := three[1:]
	if d := explained(t, s, "s1", left...); d.AuthID != "claude-c" || d.ReasonCode != DecisionLeft {
		t.Fatalf("the failover %+v", d)
	}
	if got := pick(s, "claude:s1", "claude-opus-5-5", three); got.AuthID != "claude-one" {
		t.Fatalf("an unanswered failover moved the session: %+v", got)
	}
	pick(s, "claude:s1", "claude-opus-5-5", left)
	c.add(time.Second)
	served(s, c, "claude:s1", "claude-c", false)
	s.Observe(Usage{Provider: "claude", Model: "claude-opus-5-5", SessionID: "claude:s1", AuthID: "claude-one", RequestedAt: c.t.Add(-time.Millisecond), Output: 5})
	if d := explained(t, s, "s1", three...); d.Outcome != OutcomeKeep || d.AuthID != "claude-c" {
		t.Fatalf("after a late success from a: %+v", d)
	}
}

// The policy's switching times the voluntary moves: the 5-hour exception counts the reset itself
// and is off at zero, and an idle session leaves an account gone low once idle the hours set, not
// a second before, and never at zero.
func TestSwitchingTimesTheFiveHourExceptionAndTheIdleMove(t *testing.T) {
	a, b := Candidate{ID: "claude-one", Provider: "claude"}, Candidate{ID: "claude-two", Provider: "claude"}
	lowFive := func(refill int, reset time.Duration) string {
		s, _ := orderedState(t, orderedAccount{"claude-one", 1, 0.2, 24 * time.Hour, reset}, orderedAccount{"claude-two", 2, 0.9, 4 * 24 * time.Hour, 0})
		s.SetConfig(Config{Switching: &policy.Switching{RefillSoonMinutes: refill, MoveAfterIdleHours: 1, ReturnAfterIdleHours: 1}})
		return explained(t, s, "s", a, b).AuthID
	}
	for _, tc := range []struct {
		refill int
		reset  time.Duration
		want   string
	}{
		{30, 30 * time.Minute, "claude-one"},
		{30, 30*time.Minute + time.Second, "claude-two"},
		{60, 59 * time.Minute, "claude-one"},
		{0, time.Minute, "claude-two"},
	} {
		if got := lowFive(tc.refill, tc.reset); got != tc.want {
			t.Errorf("refill %d, reset in %s: %s, want %s", tc.refill, tc.reset, got, tc.want)
		}
	}

	for _, tc := range []struct {
		hours int
		idle  time.Duration
		want  string
	}{
		{2, 2*time.Hour - time.Second, "claude-one"},
		{2, 2 * time.Hour, "claude-two"},
		{0, 23 * time.Hour, "claude-one"},
	} {
		s, c := orderedState(t, orderedAccount{"claude-one", 1, 0.9, 24 * time.Hour, 0}, orderedAccount{"claude-two", 2, 0.9, 4 * 24 * time.Hour, 0})
		s.SetConfig(Config{Switching: &policy.Switching{RefillSoonMinutes: 30, MoveAfterIdleHours: tc.hours, ReturnAfterIdleHours: 1}})
		served(s, c, "claude:s1", pick(s, "claude:s1", "claude-opus-5-5", []Candidate{a, b}).AuthID, true)
		c.add(tc.idle - time.Second)
		pick(s, "claude:s1:agent:child", opus, []Candidate{a, b})
		side := mainTurn("scope-a")
		side.Purpose = PurposeSide
		s.Intercept(InterceptInput{Session: "s1", RequestID: "title", Model: opus, RequestedModel: opus, Format: "claude", Identity: side})
		checkedPick(s, PickInput{Provider: "claude", Model: opus, Canonical: "claude:s1", Candidates: []Candidate{a, b}, RequestID: "title", Scope: "scope-a"})
		s.SetConfig(s.Config())
		c.add(time.Second)
		setQuota(s, c, "claude-one", 0.05, 0.5, 24*time.Hour)
		setQuota(s, c, "claude-two", 0.9, 0.5, 4*24*time.Hour)
		sim, _, _ := s.CompareDraft(s.Config(), DraftRequest{Provider: "claude", Model: opus, Session: "s1", Main: true})
		if sim.Decision.AuthID != tc.want || s.LiveLedger("claude", opus, "s1").Preview.AuthID != tc.want {
			t.Errorf("preview %s want %s", sim.Decision.AuthID, tc.want)
		}
		if got := explained(t, s, "s1", a, b).AuthID; got != tc.want {
			t.Errorf("move after %dh, idle %s: %s, want %s", tc.hours, tc.idle, got, tc.want)
		}
	}
}

// The preview and the pick are one decision: under the same offer they name the same account in
// the same order, and under a smaller one the pick takes the first of the preview's order that is
// offered. The difference is the accounts left out, never a second sorting.
func TestThePreviewPredictsTheOrderedPick(t *testing.T) {
	s, c := orderedState(t,
		orderedAccount{"claude-one", 1, 0.9, 24 * time.Hour, 0},
		orderedAccount{"claude-two", 2, 0.9, 4 * 24 * time.Hour, 0},
		orderedAccount{"claude-c", 3, 0.9, 2 * 24 * time.Hour, 0},
	)
	s.UpdateRegistry([]Registered{
		{ID: "claude-one", Provider: "claude", Models: []string{"claude-opus-5-5"}},
		{ID: "claude-two", Provider: "claude", Models: []string{"claude-opus-5-5"}},
		{ID: "claude-c", Provider: "claude", Models: []string{"claude-opus-5-5"}},
	})
	withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderListed, Accounts: []string{referenceOf(t, s, "claude-two"), referenceOf(t, s, "claude-one")}}})
	all := []Candidate{{ID: "claude-one", Provider: "claude"}, {ID: "claude-two", Provider: "claude"}, {ID: "claude-c", Provider: "claude"}}
	for step, offers := range [][]Candidate{all, {{ID: "claude-one", Provider: "claude"}, {ID: "claude-c", Provider: "claude"}}, {{ID: "claude-c", Provider: "claude"}}} {
		preview := s.BuildForModel("claude", "claude-opus-5-5", "").Preview
		if rowOrder(*preview) != "claude-two,claude-one,claude-c" {
			t.Fatalf("step %d preview %s", step, rowOrder(*preview))
		}
		offered := map[string]bool{}
		for _, cand := range offers {
			offered[cand.ID] = true
		}
		var kept, left []string
		for _, r := range preview.Rows {
			if offered[r.AuthID] {
				kept = append(kept, r.AuthID)
			} else {
				left = append(left, r.AuthID)
			}
		}
		d := explained(t, s, fmt.Sprintf("s%d", step), offers...)
		if rowOrder(d) != strings.Join(kept, ",") || d.AuthID != kept[0] {
			t.Fatalf("step %d: the pick ranked %s, the preview less %v ranks %v", step, rowOrder(d), left, kept)
		}
		t.Logf("step %d: offer leaves out %v; preview %s, pick %s", step, left, rowOrder(*preview), d.AuthID)
	}
	// b low: the preview and the pick both pass over it, and its row says why.
	setQuota(s, c, "claude-two", 0.05, 0.5, 4*24*time.Hour)
	preview := s.BuildForModel("claude", "claude-opus-5-5", "").Preview
	if d := explained(t, s, "s-low", all...); preview.AuthID != "claude-one" || d.AuthID != "claude-one" || rowOrder(*preview) != rowOrder(d) ||
		decisionRow(d, "claude-two").ReasonCode != RankLow {
		t.Fatalf("b low: preview %s, pick %+v", rowOrder(*preview), d)
	}
}

func TestPreciseRankingAcrossReaders(t *testing.T) {
	for _, tc := range []struct {
		name, method string
		a, b         float64
		want         string
	}{
		{"below", OrderResetFirst, .24999, .3, "b"},
		{"equal", OrderResetFirst, .25, .3, "a"},
		{"rounded but unequal", OrderMostLeft, .30001, .30002, "b"},
		{"exact tie", OrderMostLeft, .3, .3, "a"},
	} {
		s, _ := orderedState(t, orderedAccount{"a", 1, tc.a, 24 * time.Hour, 0}, orderedAccount{"b", 2, tc.b, 48 * time.Hour, 0})
		s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{opus}}, {ID: "b", Provider: "claude", Models: []string{opus}}})
		withOrder(s, 25, map[string]policy.Order{"claude": {By: tc.method}})
		draft, live, _ := s.CompareDraft(s.Config(), DraftRequest{Provider: "claude", Model: opus, Main: true})
		for _, d := range []Decision{draft.Decision, live.Decision, *s.LiveLedger("claude", opus, "").Preview, explained(t, s, "new", Candidate{"a", "claude"}, Candidate{"b", "claude"})} {
			if d.AuthID != tc.want {
				t.Errorf("%s got %s want %s", tc.name, d.AuthID, tc.want)
			}
		}
	}
}

// A preview changes only the projected deadlines. The original main turn
// remains the clock origin even after an unrelated reload.
func TestPreviewIdleImpact(t *testing.T) {
	s, c := orderedState(t, orderedAccount{"a", 1, .9, 24 * time.Hour, 0}, orderedAccount{"b", 2, .5, 48 * time.Hour, 0})
	served(s, c, "claude:s1", pick(s, "claude:s1", opus, []Candidate{{"a", "claude"}}).AuthID, true)
	start := c.t
	c.add(time.Minute)
	setQuota(s, c, "a", .05, .5, 24*time.Hour)
	cfg := s.Config()
	cfg.Switching = &policy.Switching{MoveAfterIdleHours: 2}
	draft, live, _ := s.CompareDraft(cfg, DraftRequest{Provider: "claude", Model: opus, Main: true})
	if draft.Events.Move.Count != 1 || !draft.Events.Move.At.Equal(start.Add(2*time.Hour)) || !live.Events.Move.At.Equal(start.Add(time.Hour)) {
		t.Fatalf("deadlines %+v / %+v", draft.Events, live.Events)
	}
	// While b takes over, the session on a used-up a does not wait for its idle time.
	for _, id := range []string{"a", "b"} {
		s.identities[id] = Identity{Reference: "acc_" + id}
	}
	setQuota(s, c, "a", 0, .5, 24*time.Hour)
	cfg.AccountsInUse = map[string]policy.AccountsInUse{"claude": {WhenUsedUp: "others", Accounts: map[string]policy.AccountUse{"acc_a": {InUse: true}, "acc_b": {}}}}
	draft, live, _ = s.CompareDraft(cfg, DraftRequest{Provider: "claude", Model: opus, Main: true})
	if draft.Events.Move.Count != 0 || live.Events.Move.Count != 1 {
		t.Fatalf("moves %+v / %+v", draft.Events.Move, live.Events.Move)
	}
}

func TestPollClockSurvivesSaveAndPauses(t *testing.T) {
	s, c := orderedState(t, orderedAccount{"a", 1, .9, 24 * time.Hour, 0})
	pick(s, "claude:s1", opus, []Candidate{{"a", "claude"}})
	s.PollCompleted()
	start := c.t
	c.add(9 * time.Minute)
	cfg := s.Config()
	cfg.MinFiveHourLeftPercent = 40
	s.SetConfig(cfg)
	draft, _, _ := s.CompareDraft(cfg, DraftRequest{Provider: "claude", Model: opus, Main: true})
	if !draft.Events.PollAt.Equal(start.Add(10*time.Minute)) || s.PollDue() {
		t.Fatalf("poll after save %+v", draft.Events)
	}
	c.add(time.Minute)
	if !s.PollDue() {
		t.Fatal("poll did not become due at equality")
	}
	c.add(6 * time.Minute)
	if s.PollDue() {
		t.Fatal("poll did not pause")
	}
}

func TestListedAccountRequiresCurrentIdentityAcrossReaders(t *testing.T) {
	s, _ := orderedState(t, orderedAccount{"a", 1, .9, 24 * time.Hour, 0}, orderedAccount{"b", 2, .9, 48 * time.Hour, 0})
	ref := referenceOf(t, s, "b")
	for _, tc := range []struct {
		name, id string
		seat     int
		want     string
	}{
		{"verified", "b", 2, "b"}, {"deleted", "removed", 0, "a"}, {"signed in again", "new", 2, "new"}, {"different identity", "new", 3, "a"},
	} {
		s, c := orderedState(t, orderedAccount{"a", 1, .9, 24 * time.Hour, 0}, orderedAccount{tc.id, tc.seat, .9, 48 * time.Hour, 0})
		s.UpdateRegistry([]Registered{{ID: "a", Provider: "claude", Models: []string{opus}}, {ID: tc.id, Provider: "claude", Models: []string{opus}}})
		withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderListed, Accounts: []string{ref}}})
		assertPick := func(want string) {
			t.Helper()
			sim, live, _ := s.CompareDraft(s.Config(), DraftRequest{Provider: "claude", Model: opus, Main: true})
			for _, d := range []Decision{sim.Decision, live.Decision, *s.LiveLedger("claude", opus, "").Preview, explained(t, s, "new", Candidate{"a", "claude"}, Candidate{tc.id, "claude"})} {
				if d.AuthID != want {
					t.Errorf("%s picked %s want %s", tc.name, d.AuthID, want)
				}
			}
		}
		assertPick(tc.want)
		if tc.seat == 2 {
			restOn(s, c, tc.id)
			assertPick("a")
		}
	}
}

func TestProviderOrderCannotReorderAMixedOffer(t *testing.T) {
	s, c := newTestState()
	s.UpdateInventory([]CredInfo{{ID: "a", Provider: "claude"}, {ID: "b", Provider: "claude"}, {ID: "x", Provider: "codex"}})
	for i, id := range []string{"a", "b", "x"} {
		provider := "claude"
		if id == "x" {
			provider = "codex"
		}
		s.MergeWindows(id, provider, []Window{
			{Kind: KindFiveHour, Remaining: .4 + float64(i)*.1, ResetAt: c.t.Add(time.Hour), ObservedAt: c.t},
			{Kind: KindWeekly, Remaining: .8, ResetAt: c.t.Add(time.Duration(i+1) * 24 * time.Hour), ObservedAt: c.t},
		})
	}
	withOrder(s, 25, map[string]policy.Order{"claude": {By: OrderMostLeft}})
	in := PickInput{Providers: []string{"claude", "codex"}, Canonical: "claude:mixed", Model: opus, Candidates: []Candidate{{"b", "claude"}, {"x", "codex"}, {"a", "claude"}}}
	d := s.Explain(in)
	if got := checkedPick(s, in); d.AuthID != "a" || got.AuthID != "a" || rowOrder(d) != "a,b,x" {
		t.Fatalf("mixed pick %+v, explanation %+v", got, d)
	}
}
