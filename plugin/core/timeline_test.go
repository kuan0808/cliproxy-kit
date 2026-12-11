package core

import (
	"fmt"
	"math"
	"strings"
	"testing"
	"unique"
)

const hourMs = int64(3600 * 1000)

// marks prints a series as mark@hour:used%, hours from t0.
func marks(s Series, t0 int64) string {
	var out []string
	for _, p := range s.Points {
		out = append(out, fmt.Sprintf("%s@%g:%.0f", p.Mark, float64(p.T-t0)/float64(hourMs), p.Used*100))
	}
	return strings.Join(out, " ")
}

func weekly(t int64, used float64, reset int64) LogEntry {
	return LogEntry{T: t, Account: "a", Provider: "claude", Poll: true, Used7d: &used, Reset7: reset}
}

// A reset in place to nothing used is a reset; one that leaves more used is a changed limit; a
// window whose reset passes rolls to nothing used before the next begins.
func TestASeriesTellsAResetInPlaceFromALimitChange(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	reset := t0 + 100*hourMs
	min := int64(60 * 1000)
	lines := []LogEntry{
		weekly(t0, 0.10, reset),
		weekly(t0+hourMs, 0.80, reset),
		weekly(t0+2*hourMs, 0.40, reset), // a fall of 40 points, confirmed two minutes on
		weekly(t0+2*hourMs+2*min, 0.40, reset),
		weekly(t0+3*hourMs, 0.60, reset),
		weekly(t0+4*hourMs, 0.00, reset), // reset by hand
		weekly(t0+4*hourMs+2*min, 0.01, reset),
		weekly(reset+hourMs, 0.02, reset+weekMs),
	}
	got := marks(AccountSeries(lines, "a", KindWeekly, reset+2*hourMs), t0)
	want := "begin@0:10 read@1:80 limit@2:40 read@3:60 reset@4:0 read@4.033333333333333:1 rolled@100:0 begin@101:2"
	if got != want {
		t.Fatalf("series\n got %s\nwant %s", got, want)
	}
}

// A window that ends at its reset and is next read less used, naming no reset, simply ended: it
// rolls at its reset, no reset in place, and a reading a moment past the reset that still names it
// (the clocks differ) is of the window that ended.
func TestAWindowThatEndsAtItsResetRollsThere(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	reset := t0 + hourMs
	min := int64(60 * 1000)
	none := func(t int64, used float64) LogEntry { return weekly(t, used, 0) }
	lines := []LogEntry{
		weekly(t0, 0.60, reset),
		weekly(reset+5000, 0.60, reset),
		none(reset+10*min, 0),
		none(reset+11*min, 0),
		none(reset+30*min, 0.02),
	}
	got := marks(AccountSeries(lines, "a", KindWeekly, reset+hourMs), t0)
	if want := "begin@0:60 rolled@1:0 read@1.5:2"; got != want {
		t.Fatalf("series\n got %s\nwant %s", got, want)
	}
}

// Readings of one window name resets a moment apart: the window ends at the latest named, once, so
// a reading between two of them is no roll, and a rise read past the earlier one still counts.
func TestAWindowEndsOnceAtTheLatestResetItsReadingsName(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	r0 := t0 + 100*hourMs
	next := weekly(r0+hourMs, 0.02, r0+weekMs)
	at := func(t int64) string { return fmt.Sprintf("%g", float64(t-t0)/float64(hourMs)) }
	burns := func(lines []LogEntry) (float64, float64) {
		s := AccountSeries(lines, "a", KindWeekly, r0+2*hourMs)
		return Burn(s, r0+2*hourMs, 24*hourMs), Burn(s, r0+2*hourMs, weekMs)
	}
	plain := []LogEntry{weekly(t0, 0.10, r0), weekly(t0+90*hourMs, 0.80, r0+400), next}
	gap := []LogEntry{plain[0], plain[1], weekly(r0+100, 0.80, r0+400), next}
	got := marks(AccountSeries(gap, "a", KindWeekly, r0+2*hourMs), t0)
	if want := "begin@0:10 read@90:80 rolled@" + at(r0+400) + ":0 begin@101:2"; got != want {
		t.Fatalf("series\n got %s\nwant %s", got, want)
	}
	// 70 points over 90 h, 12 of them in the last day, and 2 since the reset; all of it in the week.
	day, week := burns(gap)
	if math.Abs(day-(0.7*12/90+0.02)) > 1e-9 || math.Abs(week-0.72) > 1e-9 {
		t.Fatalf("burn %v over the day, %v over the week", day, week)
	}
	if d, w := burns(plain); d != day || w != week {
		t.Fatalf("burn %v, %v without the reading between the resets, %v, %v with it", d, w, day, week)
	}
	// 90% read 200 ms before the reset first named, naming one 400 ms before it.
	late := []LogEntry{plain[0], weekly(t0+90*hourMs, 0.80, r0), weekly(r0-200, 0.90, r0-400), next}
	got = marks(AccountSeries(late, "a", KindWeekly, r0+2*hourMs), t0)
	if want := "begin@0:10 read@90:80 read@" + at(r0-200) + ":90 rolled@100:0 begin@101:2"; got != want {
		t.Fatalf("series\n got %s\nwant %s", got, want)
	}
	if _, week := burns(late); math.Abs(week-0.82) > 1e-9 {
		t.Fatalf("burn %v over the week, want 0.82", week)
	}
}

// As in the live state, a fall in a window that names no reset is no reset in place: the window
// may as well have ended.
func TestAFallInAWindowWithNoResetKnownIsNoResetInPlace(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	lines := []LogEntry{weekly(t0, 0.60, 0), weekly(t0+hourMs, 0, 0), weekly(t0+hourMs+2*60*1000, 0, 0)}
	if got, want := marks(AccountSeries(lines, "a", KindWeekly, t0+2*hourMs), t0), "begin@0:60 read@1:0"; got != want {
		t.Fatalf("series\n got %s\nwant %s", got, want)
	}
}

// A rise is spread from the reading before it, though that one read no rise: after a quiet night
// (50% at 22:50, then 50% at 09:00 and 53% at 09:20) the 3 points all fall after 09:00.
func TestBurnSpreadsARiseFromTheReadingBeforeIt(t *testing.T) {
	t0 := int64(1_800_000_000_000) // 22:50
	reset := t0 + 100*hourMs
	min := int64(60 * 1000)
	lines := []LogEntry{weekly(t0, 0.50, reset), weekly(t0+610*min, 0.50, reset), weekly(t0+630*min, 0.53, reset)}
	now := t0 + 640*min // 09:30
	s := AccountSeries(lines, "a", KindWeekly, now)
	for _, h := range []int64{1, 3, 6} {
		if got := Burn(s, now, h*hourMs); math.Abs(got-0.03) > 1e-9 {
			t.Errorf("burn over %dh = %v, want 0.03", h, got)
		}
	}
}

// A 5-hour window begins at its first use: its first reading's use is spread from that start, not
// from the window before's reset. 10% and 60% read on day 1 (09:00, 13:00, reset 14:00); nothing
// overnight; on day 2 a request at 09:00:30 reads 4% of a window begun at 09:00, then 9% at 09:20.
// At 09:30 all 9 points were used within the last half hour.
func TestBurnSpreadsAWindowsFirstReadingFromItsStart(t *testing.T) {
	t0 := int64(1_800_000_000_000) // day 1, 09:00
	min := int64(60 * 1000)
	five := func(t int64, used float64, reset int64) LogEntry {
		return LogEntry{T: t, Account: "a", Provider: "claude", Poll: true, Used5h: &used, Reset5: reset}
	}
	day2 := t0 + 24*hourMs
	lines := []LogEntry{
		five(t0, 0.10, t0+5*hourMs), five(t0+4*hourMs, 0.60, t0+5*hourMs),
		five(day2+min/2, 0.04, day2+5*hourMs), five(day2+20*min, 0.09, day2+5*hourMs),
	}
	now := day2 + 30*min
	s := AccountSeries(lines, "a", KindFiveHour, now)
	for _, h := range []int64{1, 3, 6} {
		if got := Burn(s, now, h*hourMs); math.Abs(got-0.09) > 1e-9 {
			t.Errorf("burn over %dh = %v, want 0.09", h, got)
		}
	}
}

// A stretch with no reading for longer than the proxy can go unwatched is told, to the end too,
// from just after the reading before it: that reading was read.
func TestASeriesNamesItsUnreadStretches(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	reset := t0 + 100*hourMs
	lines := []LogEntry{weekly(t0, 0.1, reset), weekly(t0+10*60*1000, 0.1, reset), weekly(t0+3*hourMs, 0.2, reset)}
	got := AccountSeries(lines, "a", KindWeekly, t0+5*hourMs).Unread
	want := []Stretch{{From: t0 + 10*60*1000 + 1, To: t0 + 3*hourMs}, {From: t0 + 3*hourMs + 1, To: t0 + 5*hourMs}}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("unread %v, want %v", got, want)
	}
}

// A model's week before its first reading is spread over that model's requests by weight, from
// nothing used where the window began.
func TestAModelsWeekBeforeItsFirstReadingIsEstimatedFromItsRequests(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	reset := t0 + weekMs
	fable := func(t int64, used float64) LogEntry {
		return LogEntry{T: t, Account: "a", Provider: "claude", Poll: true, X: ModelWeeks{{Kind: unique.Make("7d_fable"), Used: used, Reset: reset}}}
	}
	request := func(t int64, model string, output int64) LogEntry {
		return LogEntry{T: t, Account: "a", Provider: "claude", Session: "s", Model: model, Output: output}
	}
	lines := []LogEntry{
		request(t0+hourMs, "claude-fable-5-2", 100),
		request(t0+2*hourMs, "claude-opus-5-5", 5000), // another model's request is no part of it
		request(t0+3*hourMs, "claude-fable-5-2", 300),
		fable(t0+10*hourMs, 0.40),
		fable(t0+11*hourMs, 0.45),
	}
	s := Estimate(AccountSeries(lines, "a", "7d_fable", t0+12*hourMs), lines, "a", "7d_fable", 0)
	if got, want := marks(s, t0), "estimated@0:0 estimated@1:10 estimated@3:40 read@10:40 read@11:45"; got != want {
		t.Fatalf("series\n got %s\nwant %s", got, want)
	}
	if s.Estimated == nil || *s.Estimated != (Stretch{From: t0, To: t0 + 10*hourMs}) {
		t.Fatalf("estimated %v", s.Estimated)
	}
	// The first reading goes on from the estimate: over the last two hours only its 5 points rose.
	if got := Burn(s, t0+11*hourMs, 2*hourMs); math.Abs(got-0.05) > 1e-9 {
		t.Fatalf("burn after the estimate = %v, want 0.05", got)
	}
	// A window that began with a reading needs no estimate.
	read := append([]LogEntry{fable(t0+10*60*1000, 0)}, lines...)
	if s := Estimate(AccountSeries(read, "a", "7d_fable", t0+12*hourMs), read, "a", "7d_fable", 0); s.Estimated != nil {
		t.Fatalf("estimated %v", marks(s, t0))
	}
	// The estimate stays once that week has ended and the next is read.
	next := LogEntry{T: reset + hourMs, Account: "a", Provider: "claude", Poll: true, X: ModelWeeks{{Kind: unique.Make("7d_fable"), Used: 0.05, Reset: reset + weekMs}}}
	later := append(lines, next)
	s = Estimate(AccountSeries(later, "a", "7d_fable", reset+2*hourMs), later, "a", "7d_fable", 0)
	if got, want := marks(s, t0), "estimated@0:0 estimated@1:10 estimated@3:40 read@10:40 read@11:45 rolled@168:0 begin@169:5"; got != want {
		t.Fatalf("series after the week\n got %s\nwant %s", got, want)
	}
}

// A model's week with no request of the model before its first reading has nothing to spread: the
// series begins at that reading, and the 60% read there, used before, is no use since. Nor is the
// step from the week's 30% to it in the lesser figure.
func TestAModelsWeekWithNoRequestIsNotEstimated(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	reset := t0 + 10*hourMs + 3*24*hourMs
	week := weekly(t0, 0.30, t0+5*24*hourMs)
	first := weekly(t0+10*hourMs, 0.30, t0+5*24*hourMs)
	first.X = ModelWeeks{{Kind: unique.Make("7d_fable"), Used: 0.60, Reset: reset}}
	lines := []LogEntry{week, first}
	now := t0 + 11*hourMs
	s := Estimate(AccountSeries(lines, "a", "7d_fable", now), lines, "a", "7d_fable", 0)
	if got := marks(s, t0); s.Estimated != nil || got != "begin@10:60" {
		t.Fatalf("series %s, estimated %v", got, s.Estimated)
	}
	least := Least(AccountSeries(lines, "a", KindWeekly, now), s)
	if b, l := Burn(s, now, 24*hourMs), Burn(least, now, 24*hourMs); b != 0 || l != 0 {
		t.Fatalf("burn %v, of the lesser figure %v", b, l)
	}
}

// The estimate ends at the first reading's figure exactly, so the first reading is no rise: 1% read
// after Fable requests of 100 and 2200 output tokens, whose spread by weight lands a float residue
// off 1% when the parts are multiplied before they are divided.
func TestAnEstimateMeetsTheFirstReadingExactly(t *testing.T) {
	t0 := int64(1_800_000_000_000)
	reset := t0 + weekMs
	request := func(t int64, output int64) LogEntry {
		return LogEntry{T: t, Account: "a", Provider: "claude", Session: "s", Model: "claude-fable-5-2", Output: output}
	}
	first := LogEntry{T: t0 + 10*hourMs, Account: "a", Provider: "claude", Poll: true, X: ModelWeeks{{Kind: unique.Make("7d_fable"), Used: 0.010000000000000009, Reset: reset}}}
	lines := []LogEntry{request(t0+hourMs, 100), request(t0+3*hourMs, 2200), first}
	s := Estimate(AccountSeries(lines, "a", "7d_fable", t0+10*hourMs), lines, "a", "7d_fable", 0)
	if s.Estimated == nil {
		t.Fatalf("no estimate: %s", marks(s, t0))
	}
	if got := Burn(s, t0+10*hourMs, 5*hourMs); got != 0 {
		t.Fatalf("burn after the last request = %v, want 0", got)
	}
}

// For a model with a week of its own the account has what is less: its week's or the model's.
func TestAModelsFigureIsTheLesserOfTheTwoWeeks(t *testing.T) {
	t0 := int64(0)
	week := Series{Points: []Point{{T: 0, Used: 0.2, Mark: MarkBegin}, {T: 2 * hourMs, Used: 0.7, Mark: MarkRead}}}
	model := Series{Points: []Point{{T: hourMs, Used: 0.5, Mark: MarkBegin}, {T: 3 * hourMs, Used: 0.9, Mark: MarkRead}}}
	if got, want := marks(Least(week, model), t0), "read@1:50 read@2:70 read@3:90"; got != want {
		t.Fatalf("least %s, want %s", got, want)
	}
}

// The burn rate spreads each rise over the time since the point before it; a reset is no use.
func TestBurnCountsRisesNotFalls(t *testing.T) {
	s := Series{Points: []Point{
		{T: 0, Used: 0, Mark: MarkBegin},
		{T: 2 * hourMs, Used: 0.10, Mark: MarkRead},
		{T: 3 * hourMs, Used: 0, Mark: MarkReset},
		{T: 4 * hourMs, Used: 0.02, Mark: MarkRead},
	}}
	for _, c := range []struct {
		now, h int64
		want   float64
	}{
		{2 * hourMs, hourMs, 0.05},     // half of a rise read two hours after the point before
		{2 * hourMs, 3 * hourMs, 0.10}, // all of it
		{4 * hourMs, hourMs, 0.02},     // after the reset: only the new rise
		{4 * hourMs, 10 * hourMs, 0.12},
	} {
		if got := Burn(s, c.now, c.h); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("burn over %dh at %dh = %v, want %v", c.h/hourMs, c.now/hourMs, got, c.want)
		}
	}
}

// An account held to the end of the pool counts at its end too: a reading at that very moment
// does not drop it.
func TestThePoolCountsAnAccountHeldToItsEnd(t *testing.T) {
	a := Member{Until: 10 * hourMs, Series: Series{Points: []Point{{T: 0, Used: 0.5}, {T: 10 * hourMs, Used: 0.6}}}}
	var got []string
	for _, p := range Pooled([]Member{a}, 0, 10*hourMs) {
		got = append(got, fmt.Sprintf("%d:%.0f/%d", p.T/hourMs, p.Left*100, p.Capacity))
	}
	if strings.Join(got, " ") != "0:50/1 10:40/1" {
		t.Fatalf("pool %v", got)
	}
}

// The pool adds what each account has left while it counts: from its first reading until it is
// gone, so the capacity steps as accounts come and go.
func TestThePoolCountsEachAccountWhileItIsThere(t *testing.T) {
	a := Member{Until: 6 * hourMs, Series: Series{Points: []Point{{T: 0, Used: 0.5}, {T: 4 * hourMs, Used: 0.6}}}}
	b := Member{Until: 10 * hourMs, Series: Series{Points: []Point{{T: 2 * hourMs, Used: 0.1}}}}
	var got []string
	for _, p := range Pooled([]Member{a, b}, hourMs, 10*hourMs) {
		got = append(got, fmt.Sprintf("%d:%.0f/%d", p.T/hourMs, p.Left*100, p.Capacity))
	}
	if strings.Join(got, " ") != "1:50/1 2:140/2 4:130/2 6:90/1" {
		t.Fatalf("pool %v", got)
	}
}

// Where an account counted but was not read, the pool says how many of them were read.
func TestThePoolNamesWhereAccountsWentUnread(t *testing.T) {
	a := Member{Until: 10 * hourMs, Series: Series{Points: []Point{{T: 0}}, Unread: []Stretch{{From: 2 * hourMs, To: 6 * hourMs}}}}
	b := Member{Until: 10 * hourMs, Series: Series{Points: []Point{{T: 0}}, Unread: []Stretch{{From: 4 * hourMs, To: 8 * hourMs}}}}
	got := fmt.Sprint(PooledUnread([]Member{a, b}, 0, 10*hourMs))
	if want := "[{{7200000 14400000} 1 2} {{14400000 21600000} 0 2} {{21600000 28800000} 1 2}]"; got != want {
		t.Fatalf("unread %s, want %s", got, want)
	}
}

func futures(points []FuturePoint) string {
	var out []string
	for _, p := range points {
		out = append(out, fmt.Sprintf("%g:%.0f", float64(p.T)/float64(hourMs), p.Left*100))
	}
	return strings.Join(out, " ")
}

// hours prints an outage in hours from t0.
func hours(at Outage, t0 int64) string {
	h := func(t int64) string {
		if t == 0 {
			return "-"
		}
		return fmt.Sprintf("%g", float64(t-t0)/float64(hourMs))
	}
	return fmt.Sprintf("empty %s back %s, week empty %s back %s", h(at.EmptyAt), h(at.BackAt), h(at.WeekEmptyAt), h(at.WeekBackAt))
}

// The forecast uses the soonest weekly reset first, runs out when no account can serve, and comes
// back at the next reset: the saw-tooth. With every week used up, the week runs out then too.
func TestTheForecastUsesTheSoonestResetFirstAndComesBackAtTheNextReset(t *testing.T) {
	week := func(left float64, reset int64) map[string]*Stock {
		return map[string]*Stock{KindWeekly: {Left: left, Reset: reset, Period: weekMs, Fixed: true}}
	}
	accounts := []Account{{ID: "b", Stocks: week(0.5, 30*hourMs)}, {ID: "a", Stocks: week(0.2, 10*hourMs)}}
	rate := map[string]float64{KindWeekly: 0.1 / float64(hourMs)}
	points, at := Forecast(accounts, rate, KindWeekly, []string{KindWeekly}, 0, 12*hourMs)
	if got, want := hours(at, 0), "empty 7 back 10, week empty 7 back 10"; got != want {
		t.Fatalf("%s, want %s", got, want)
	}
	// A refill is a step: the line stays at nothing until the reset, then stands up.
	if got, want := futures(points), "0:70 2:50 7:0 10:0 10:100 12:80"; got != want {
		t.Fatalf("forecast %s, want %s", got, want)
	}
	// The accounts given are left as they were.
	if accounts[1].Stocks[KindWeekly].Left != 0.2 {
		t.Fatal("the forecast used up the accounts it was given")
	}
}

// A 5-hour window starts at its first use and refills five hours later; while it is used up the
// account cannot serve, though its week has quota, so the week does not run out.
func TestAFiveHourWindowRefillsFiveHoursAfterItsFirstUse(t *testing.T) {
	accounts := []Account{{ID: "a", Stocks: map[string]*Stock{
		KindWeekly:   {Left: 1, Reset: 100 * hourMs, Period: weekMs, Fixed: true},
		KindFiveHour: {Left: 1, Period: FiveMs},
	}}}
	rate := map[string]float64{KindWeekly: 0.01 / float64(hourMs), KindFiveHour: 0.5 / float64(hourMs)}
	_, at := Forecast(accounts, rate, KindWeekly, []string{KindWeekly}, 0, 10*hourMs)
	if got, want := hours(at, 0), "empty 2 back 5, week empty - back -"; got != want {
		t.Fatalf("%s, want %s", got, want)
	}
}

// An account whose week is used up does not serve when its 5-hour window refills: the pool comes
// back at the week's reset. Its week, the pooled figure, ran out when it stopped serving.
func TestARefillThatLeavesAWindowUsedUpDoesNotBringThePoolBack(t *testing.T) {
	accounts := []Account{{ID: "a", Stocks: map[string]*Stock{
		KindWeekly:   {Left: 0.08, Reset: 10 * hourMs, Period: weekMs, Fixed: true},
		KindFiveHour: {Left: 1, Period: FiveMs},
	}}}
	rate := map[string]float64{KindWeekly: 0.05 / float64(hourMs), KindFiveHour: 0.5 / float64(hourMs)}
	_, at := Forecast(accounts, rate, KindWeekly, []string{KindWeekly}, 0, 20*hourMs)
	if got, want := hours(at, 0), "empty 1.6 back 10, week empty 1.6 back 10"; got != want {
		t.Fatalf("%s, want %s", got, want)
	}
}

// A week that refills while its account's 5-hour window is still used up does not serve: the pool
// serves again when the 5-hour window refills too, though the week has quota from its reset.
func TestAWeekThatRefillsBesideAUsedUpFiveHourWindowDoesNotServe(t *testing.T) {
	now := int64(1_800_000_000_000)
	accounts := []Account{{ID: "a", Stocks: map[string]*Stock{
		KindWeekly:   {Left: 0, Reset: now + 2*hourMs, Period: weekMs, Fixed: true},
		KindFiveHour: {Left: 0, Reset: now + 4*hourMs, Period: FiveMs},
	}}}
	rate := map[string]float64{KindWeekly: 0.05 / float64(hourMs), KindFiveHour: 0.1 / float64(hourMs)}
	points, at := Forecast(accounts, rate, KindWeekly, []string{KindWeekly}, now, now+10*hourMs)
	if got, want := hours(at, now), "empty 0 back 4, week empty 0 back 4"; got != want {
		t.Fatalf("%s, want %s", got, want)
	}
	// The week's refill shows on the pooled line at its reset, two hours before the pool serves.
	refilled := false
	for _, p := range points {
		refilled = refilled || p.T == now+2*hourMs && p.Left == 1
	}
	if !refilled {
		t.Fatalf("forecast %s", futures(points))
	}
}

// A week that runs out after a 5-hour window stopped the pool earlier has its own time to serve
// again: the 5-hour window serves again at its reset, the week at its own.
func TestAWeekThatRunsOutAfterAFiveHourStopServesAgainAtItsReset(t *testing.T) {
	accounts := []Account{{ID: "a", Stocks: map[string]*Stock{
		KindWeekly:   {Left: 0.3, Reset: 100 * hourMs, Period: weekMs, Fixed: true},
		KindFiveHour: {Left: 0.1, Reset: 3 * hourMs, Period: FiveMs},
	}}}
	rate := map[string]float64{KindWeekly: 0.04 / float64(hourMs), KindFiveHour: 0.1 / float64(hourMs)}
	_, at := Forecast(accounts, rate, KindWeekly, []string{KindWeekly}, 0, 120*hourMs)
	// The 5-hour window's 10 points last an hour; from its reset at 3 h the week's 26 last 6.5 h.
	if got, want := hours(at, 0), "empty 1 back 3, week empty 9.5 back 100"; got != want {
		t.Fatalf("%s, want %s", got, want)
	}
}

// A pace that uses next to nothing lasts: the forecast steps to its end, not a millisecond at a time.
func TestAForecastAtATinyRateReachesItsEnd(t *testing.T) {
	now := int64(1_800_000_000_000)
	accounts := []Account{{ID: "a", Stocks: map[string]*Stock{KindWeekly: {Left: 1, Reset: now + 50*hourMs, Period: weekMs, Fixed: true}}}}
	points, at := Forecast(accounts, map[string]float64{KindWeekly: 1e-24}, KindWeekly, []string{KindWeekly}, now, now+40*hourMs)
	if n := len(points); n > 3 || points[n-1].T != now+40*hourMs || at != (Outage{}) {
		t.Fatalf("%d points, the last %vh from now, %s", n, float64(points[n-1].T-now)/float64(hourMs), hours(at, now))
	}
}

// A pool that lasts past the horizon has no empty time, and its week does not run out.
func TestAPoolThatLastsHasNoEmptyTime(t *testing.T) {
	accounts := []Account{{ID: "a", Stocks: map[string]*Stock{KindWeekly: {Left: 1, Reset: 50 * hourMs, Period: weekMs, Fixed: true}}}}
	_, at := Forecast(accounts, map[string]float64{KindWeekly: 0.01 / float64(hourMs)}, KindWeekly, []string{KindWeekly}, 0, 40*hourMs)
	if at != (Outage{}) {
		t.Fatalf("%s", hours(at, 0))
	}
}

// Thinning keeps each stretch's first, lowest, highest and last point.
func TestThinningKeepsEachStretchsExtremes(t *testing.T) {
	var points []PoolPoint
	for i := int64(0); i < 100; i++ {
		points = append(points, PoolPoint{T: i, Left: float64((i * 37) % 11)})
	}
	got := Thin(points, func(p PoolPoint) int64 { return p.T }, func(p PoolPoint) float64 { return p.Left }, 0, 100, 2)
	var left []string
	for _, p := range got {
		left = append(left, fmt.Sprintf("%d:%g", p.T, p.Left))
	}
	// (i*37)%11: 0..49 is first 0, highest 10 at 8, last 9 at 49; 50..99 is first 2 at 50, highest
	// 10 at 52, lowest 0 at 55, last 0 at 99.
	if want := "0:0 8:10 49:9 50:2 52:10 55:0 99:0"; strings.Join(left, " ") != want {
		t.Fatalf("thinned %v, want %s", left, want)
	}
}
