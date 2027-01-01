package main

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
	"unique"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// seedTimeline writes a stand-in log around now: a reads a reset in place a day ago, then nothing
// through the night, and its Fable week only from two hours ago; b is added twelve hours ago; c,
// which the proxy no longer holds, was last read two days ago. The proxy holds a and b.
func seedTimeline(t *testing.T, now time.Time) {
	t.Helper()
	tempHome(t)
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })
	state.UpdateInventory([]core.CredInfo{
		{ID: "claude-ada@example.com.json", Index: "1", Provider: "claude", Email: "ada@example.com"},
		{ID: "claude-bo@example.com.json", Index: "2", Provider: "claude", Email: "bo@example.com"},
	})
	at := func(d time.Duration) int64 { return now.Add(d).UnixMilli() }
	const a, b, c = "claude-ada@example.com.json", "claude-bo@example.com.json", "claude-cy@example.com.json"
	state.SetPlan(a, "claude", "max")
	resetA, resetB, resetC := at(48*time.Hour), at(144*time.Hour), at(-24*time.Hour)
	week := func(id string, d time.Duration, used float64, reset int64) core.LogEntry {
		return core.LogEntry{T: at(d), Account: id, Provider: "claude", Poll: true, Used7d: &used, Reset7: reset}
	}
	withFable := func(e core.LogEntry, used float64, reset int64) core.LogEntry {
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: used, Reset: reset}}
		return e
	}
	fable := func(id string, d time.Duration, output int64) core.LogEntry {
		return core.LogEntry{T: at(d), Account: id, Provider: "claude", Session: "s", Model: "claude-fable-5-2", Output: output}
	}
	const day = 24 * time.Hour
	appendLines([]core.LogEntry{
		{T: at(-7 * day), Account: c, Provider: "claude", Poll: true, Plan: "pro"},
		week(c, -6*day, 0.70, resetC),
		week(a, -4*day, 0.20, resetA),
		fable(a, -3*day, 100),
		week(a, -2*day, 0.50, resetA),
		week(c, -2*day, 0.90, resetC),
		fable(a, -2*day+time.Hour, 300),
		week(a, -day, 0, resetA), // reset by hand, confirmed two minutes on
		week(a, -day+2*time.Minute, 0, resetA),
		withFable(week(b, -12*time.Hour, 0.40, resetB), 0.10, resetB),
		withFable(week(a, -2*time.Hour, 0.30, resetA), 0.60, resetA),
		withFable(week(a, -time.Hour, 0.30, resetA), 0.65, resetA),
		withFable(week(b, -30*time.Minute, 0.50, resetB), 0.20, resetB),
	})
}

func viewOf(t *testing.T, doc timelineDoc, kind string) timelineView {
	t.Helper()
	return providerView(t, doc, "claude", kind)
}

func providerView(t *testing.T, doc timelineDoc, provider, kind string) timelineView {
	t.Helper()
	for _, p := range doc.Providers {
		for _, v := range p.Views {
			if p.Provider == provider && v.Kind == kind {
				return v
			}
		}
	}
	t.Fatalf("no %s %s view in %+v", provider, kind, doc)
	return timelineView{}
}

func timelineAccountOf(t *testing.T, v timelineView, label string) timelineAccount {
	t.Helper()
	for _, a := range v.Accounts {
		if a.Label == label {
			return a
		}
	}
	t.Fatalf("no account %s in %+v", label, v.Accounts)
	return timelineAccount{}
}

func paceOf(v timelineView, name string) timelinePace {
	for _, p := range v.Paces {
		if p.Pace == name {
			return p
		}
	}
	return timelinePace{}
}

// The week's view pools the accounts while the proxy holds them, marks the reset seen, tells the
// night no reading came, and continues the last day's pace: the soonest reset first, empty when
// neither account has any left, back at b's reset.
func TestTheTimelinePoolsTheWeekAndForecastsWhenItRunsOut(t *testing.T) {
	now := time.Now()
	seedTimeline(t, now)
	n := now.UnixMilli()
	hour := int64(time.Hour / time.Millisecond)
	doc := buildTimeline(n, "")
	if doc.Range != "7d" || doc.From != n-7*24*hour || doc.Until != n+7*24*hour {
		t.Fatalf("range %s from %d until %d", doc.Range, doc.From, doc.Until)
	}
	v := viewOf(t, doc, "7d")
	// a has 70% left, b 50%; c is gone since its last line.
	if math.Abs(v.Left-1.2) > 1e-9 || v.Capacity != 2 {
		t.Fatalf("left %v of %d", v.Left, v.Capacity)
	}
	// Each says its plan as last read, so the page can tell when the pool adds unlike sizes.
	if c := timelineAccountOf(t, v, "c•••"); !c.Removed || !c.Counted || c.Plan != "pro" || c.Until != n-48*hour {
		t.Fatalf("c = %+v", c)
	}
	// c's week reset a day after it left; what it had left stays as last read.
	if c := timelineAccountOf(t, v, "c•••"); math.Abs(c.Left-0.1) > 1e-9 {
		t.Fatalf("c's left %v", c.Left)
	}
	// Points keep four places: c's 90% used is 10% left, not 1-0.9's 0.09999999999999998.
	if c := timelineAccountOf(t, v, "c•••"); c.Points[len(c.Points)-1][1] != 0.1 {
		t.Fatalf("c's last point %v", c.Points[len(c.Points)-1])
	}
	if b := timelineAccountOf(t, v, "b•••"); b.Plan != "" {
		t.Fatalf("b's plan %q", b.Plan)
	}
	a := timelineAccountOf(t, v, "a•••")
	if a.Plan != "max" {
		t.Fatalf("a's plan %q", a.Plan)
	}
	if len(a.Marks) != 1 || a.Marks[0].Mark != core.MarkReset || a.Marks[0].T != n-24*hour || a.Marks[0].Before != 0.5 || a.Marks[0].After != 1 {
		t.Fatalf("a's marks %+v", a.Marks)
	}
	// The night a went unread, of the two accounts then held only b was read after it came.
	night := false
	for _, u := range v.Unread {
		night = night || u.From <= n-12*hour && n-13*hour < u.To && u.Of == 1 && u.Read == 0
	}
	if !night {
		t.Fatalf("pooled unread %+v", v.Unread)
	}
	// The last day: a used 30 points since its reset, b 10 since its first reading; to four places.
	day := paceOf(v, "24h")
	if math.Abs(day.Burn-0.4/24) > 5e-5 {
		t.Fatalf("24h burn %v", day.Burn)
	}
	// a's 70 points last 42 h, b serves to a's reset at 48 h, then its 40 points to 72 h; a's full
	// week to 132 h, when neither has any; b resets at 144 h.
	minute := int64(60 * 1000)
	if d := day.EmptyAt - (n + 132*hour); d < -minute || d > minute {
		t.Fatalf("empty %v h from now", float64(day.EmptyAt-n)/float64(hour))
	}
	if day.BackAt != n+144*hour {
		t.Fatalf("back %v h from now", float64(day.BackAt-n)/float64(hour))
	}
	// Neither has any of its week left then: the week runs out when the pool does, and serves again
	// with it.
	if day.WeekEmptyAt != day.EmptyAt || day.WeekBackAt != day.BackAt {
		t.Fatalf("the week runs out %v h from now, back %v h", float64(day.WeekEmptyAt-n)/float64(hour), float64(day.WeekBackAt-n)/float64(hour))
	}
	if len(v.Forecast) != 2 || len(day.Points[0]) != 4 {
		t.Fatalf("forecast runs %v, point %v", v.Forecast, day.Points[0])
	}
}

// One account has 60% of its week left until it resets in four days and 20% of its 5-hour window
// until it resets in two and a half hours, after 2.65 windows' worth in the last day. At that pace
// the 5-hour window is used up in 0.2 / (2.65 / 24) hours and no account can serve until it resets,
// while the week keeps quota left through the forecast: the week does not run out.
func TestAUsedUpFiveHourWindowStopsThePoolButNotTheWeek(t *testing.T) {
	now := time.Now()
	n := now.UnixMilli()
	hour := int64(time.Hour / time.Millisecond)
	tempHome(t)
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })
	const a = "claude-ada@example.com.json"
	state.UpdateInventory([]core.CredInfo{{ID: a, Index: "1", Provider: "claude", Email: "ada@example.com"}})
	at := func(h float64) int64 { return n + int64(h*float64(hour)) }
	read := func(h, week, five, fiveReset float64) core.LogEntry {
		return core.LogEntry{T: at(h), Account: a, Provider: "claude", Poll: true, Used7d: &week, Reset7: at(96), Used5h: &five, Reset5: at(fiveReset)}
	}
	// Three 5-hour windows in the last day, 95, 90 and 80 points used, the last running now.
	appendLines([]core.LogEntry{read(-23, 0.28, 0, -18), read(-19, 0.33, 0.95, -18), read(-12, 0.36, 0.90, -7), read(-2.5, 0.40, 0.80, 2.5)})
	day := paceOf(viewOf(t, buildTimeline(n, "7d"), "7d"), "24h")
	minute := int64(60 * 1000)
	if d := day.EmptyAt - at(0.2/2.65*24); d < -minute || d > minute {
		t.Fatalf("empty %v h from now", float64(day.EmptyAt-n)/float64(hour))
	}
	if day.BackAt != at(2.5) || day.WeekEmptyAt != 0 || day.WeekBackAt != 0 {
		t.Fatalf("back %v h from now, the week runs out %v h from now", float64(day.BackAt-n)/float64(hour), float64(day.WeekEmptyAt-n)/float64(hour))
	}
}

// The proxy holds only an account not read yet, and the one it replaced has a reading in range: the
// view has no account to forecast, so no pace says when it runs out or draws a line ahead.
func TestAViewWithNoAccountToForecastForecastsNothing(t *testing.T) {
	now := time.Now()
	tempHome(t)
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })
	const a, c = "claude-ada@example.com.json", "claude-cy@example.com.json"
	state.UpdateInventory([]core.CredInfo{{ID: a, Index: "1", Provider: "claude", Email: "ada@example.com"}})
	used := 0.4
	appendLines([]core.LogEntry{{T: now.Add(-48 * time.Hour).UnixMilli(), Account: c, Provider: "claude", Poll: true, Used7d: &used, Reset7: now.Add(72 * time.Hour).UnixMilli()}})
	v := viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d")
	if len(v.Forecast) != 0 || !timelineAccountOf(t, v, "c•••").Counted {
		t.Fatalf("forecast runs %v; accounts %+v", v.Forecast, v.Accounts)
	}
	for _, p := range v.Paces {
		if len(p.Points) != 0 || p.Outage != (core.Outage{}) {
			t.Fatalf("%s pace: %+v", p.Pace, p)
		}
	}
}

// Fable's view is each account's lesser figure from where every held account's is known, its week
// before the first reading estimated from its requests, and the account gone before then left out.
func TestFablesViewStartsWhereEveryAccountsFigureIsKnown(t *testing.T) {
	now := time.Now()
	seedTimeline(t, now)
	n := now.UnixMilli()
	hour := int64(time.Hour / time.Millisecond)
	v := viewOf(t, buildTimeline(n, "7d"), "7d_fable")
	if v.Since != n-12*hour {
		t.Fatalf("since %v h ago", float64(n-v.Since)/float64(hour))
	}
	// a: Fable 65% used beside a week 30% used; b: a week 50% used beside Fable 20%.
	if math.Abs(v.Left-0.85) > 1e-9 || v.Capacity != 2 {
		t.Fatalf("left %v of %d", v.Left, v.Capacity)
	}
	if len(v.Accounts) != 2 {
		t.Fatalf("accounts %+v", v.Accounts)
	}
	if len(v.Estimated) != 1 || v.Estimated[0] != (core.Stretch{From: n - 12*hour, To: n - 2*hour}) {
		t.Fatalf("estimated %+v", v.Estimated)
	}
	// Over the last day a's lesser figure rose 5 points since its Fable reading two hours ago; b's 10.
	if got := paceOf(v, "24h").Burn; math.Abs(got-0.15/24) > 5e-5 {
		t.Fatalf("24h burn %v", got)
	}
}

// a's week was read from twenty hours ago and its Fable week first ten hours ago, with no Fable
// request logged: Fable's view begins at that reading, with nothing estimated and nothing used.
func TestAModelsWeekWithNoRequestBeginsAtItsFirstReading(t *testing.T) {
	now := time.Now()
	n := now.UnixMilli()
	hour := int64(time.Hour / time.Millisecond)
	tempHome(t)
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })
	const a = "claude-ada@example.com.json"
	state.UpdateInventory([]core.CredInfo{{ID: a, Index: "1", Provider: "claude", Email: "ada@example.com"}})
	reset := now.Add(72 * time.Hour).UnixMilli()
	week := func(d time.Duration) core.LogEntry {
		used := 0.30
		return core.LogEntry{T: now.Add(d).UnixMilli(), Account: a, Provider: "claude", Poll: true, Used7d: &used, Reset7: reset}
	}
	first := week(-10 * time.Hour)
	first.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: 0.60, Reset: reset}}
	appendLines([]core.LogEntry{week(-20 * time.Hour), first})
	v := viewOf(t, buildTimeline(n, "7d"), "7d_fable")
	if v.Since != n-10*hour || len(v.Estimated) != 0 || paceOf(v, "24h").Burn != 0 {
		t.Fatalf("since %v h ago, estimated %+v, burn %v", float64(n-v.Since)/float64(hour), v.Estimated, paceOf(v, "24h").Burn)
	}
}

// A's Fable week ran from 40 days ago and was first read in the index 37 days ago, after a request.
// Where the log holds a line from before the index's 38 days, that week may have been read in
// lines aged out since, so it is not estimated; where the log began within the index, it is, from
// where a's week is known to that first reading.
func TestAModelsWeekIsNotEstimatedWhereOlderLinesAgedOut(t *testing.T) {
	now := time.Now()
	n := now.UnixMilli()
	const day = 24 * time.Hour
	at := func(d time.Duration) int64 { return now.Add(d).UnixMilli() }
	const a = "claude-ada@example.com.json"
	reset := at(-33 * day)
	read := func(d time.Duration, week, fable float64) core.LogEntry {
		e := core.LogEntry{T: at(d), Account: a, Provider: "claude", Poll: true, Used7d: &week, Reset7: reset}
		if fable >= 0 {
			e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: fable, Reset: reset}}
		}
		return e
	}
	estimated := func(lines []core.LogEntry) []core.Stretch {
		tempHome(t)
		resetLogIndex()
		t.Cleanup(resetLogIndex)
		saved := state
		state = core.New(newBootID(), nil)
		t.Cleanup(func() { state = saved })
		state.UpdateInventory([]core.CredInfo{{ID: a, Index: "1", Provider: "claude", Email: "ada@example.com"}})
		appendLines(lines)
		return viewOf(t, buildTimeline(n, "38d"), "7d_fable").Estimated
	}
	inIndex := []core.LogEntry{
		read(-37*day-12*time.Hour, 0.10, -1),
		{T: at(-37*day - 6*time.Hour), Account: a, Provider: "claude", Session: "s", Model: "claude-fable-5-2", Output: 100},
		read(-37*day, 0.20, 0.30),
	}
	if got := estimated(append([]core.LogEntry{read(-39*day, 0.05, 0.10)}, inIndex...)); len(got) != 0 {
		t.Fatalf("estimated %+v where older lines aged out", got)
	}
	want := core.Stretch{From: at(-37*day - 12*time.Hour), To: at(-37 * day)}
	if got := estimated(inIndex); len(got) != 1 || got[0] != want {
		t.Fatalf("estimated %+v, want %+v", got, want)
	}
}

// x left the proxy two days ago and a came twelve hours ago: Fable's view, which begins where a's
// figure is known, leaves x out, while the week's view counts x until its last line.
func TestAnAccountGoneBeforeAModelsViewBeginsIsLeftOut(t *testing.T) {
	now := time.Now()
	n := now.UnixMilli()
	hour := int64(time.Hour / time.Millisecond)
	tempHome(t)
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })
	const a, x = "claude-ada@example.com.json", "claude-xu@example.com.json"
	state.UpdateInventory([]core.CredInfo{{ID: a, Index: "1", Provider: "claude", Email: "ada@example.com"}})
	reset := now.Add(72 * time.Hour).UnixMilli()
	read := func(id string, d time.Duration, week, fable float64) core.LogEntry {
		return core.LogEntry{T: now.Add(d).UnixMilli(), Account: id, Provider: "claude", Poll: true, Used7d: &week, Reset7: reset,
			X: core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: fable, Reset: reset}}}
	}
	appendLines([]core.LogEntry{read(x, -72*time.Hour, 0.2, 0.3), read(x, -48*time.Hour, 0.3, 0.4), read(a, -12*time.Hour, 0.1, 0.2)})
	doc := buildTimeline(n, "7d")
	v := viewOf(t, doc, "7d_fable")
	if v.Since != n-12*hour || len(v.Accounts) != 1 || v.Accounts[0].ID != a {
		t.Fatalf("since %v h ago, accounts %+v", float64(n-v.Since)/float64(hour), v.Accounts)
	}
	if len(v.Pooled) == 0 || v.Pooled[0] != [3]float64{float64(n - 12*hour), 0.8, 1} {
		t.Fatalf("pooled %v", v.Pooled)
	}
	if w := viewOf(t, doc, "7d"); len(w.Accounts) != 2 {
		t.Fatalf("the week's accounts %+v", w.Accounts)
	}
}

// timelineState starts a stand-in proxy holding creds, with an empty log.
func timelineState(t *testing.T, creds ...core.CredInfo) {
	t.Helper()
	tempHome(t)
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })
	state.UpdateInventory(creds)
}

// weekRead is a poll of id's week h hours from now, resetting in five days.
func weekRead(id, provider string, now time.Time, h, used float64) core.LogEntry {
	return core.LogEntry{T: now.Add(time.Duration(h * float64(time.Hour))).UnixMilli(), Account: id, Provider: provider,
		Poll: true, Used7d: &used, Reset7: now.Add(120 * time.Hour).UnixMilli()}
}

// unknownOf fails unless the pace has no forecast for the reason given, naming those accounts.
func unknownOf(t *testing.T, p timelinePace, why string, accounts ...string) {
	t.Helper()
	if p.Unknown != why || len(p.Points) != 0 || p.Outage != (core.Outage{}) || len(p.UnknownAccounts) != len(accounts) {
		t.Fatalf("%s pace: want no forecast for %s %v, got %+v", p.Pace, why, accounts, p)
	}
	for i, id := range accounts {
		if p.UnknownAccounts[i] != id {
			t.Fatalf("%s pace names %v, want %v", p.Pace, p.UnknownAccounts, accounts)
		}
	}
}

// A comparable pool keeps its forecast and says nothing is missing at any pace.
func TestAComparablePoolNamesNoMissingCoverage(t *testing.T) {
	now := time.Now()
	seedTimeline(t, now)
	doc := buildTimeline(now.UnixMilli(), "7d")
	for _, kind := range []string{"7d", "7d_fable"} {
		for _, p := range viewOf(t, doc, kind).Paces {
			if p.Unknown != "" || p.UnknownAccounts != nil {
				t.Fatalf("%s %s pace: %+v", kind, p.Pace, p)
			}
		}
	}
}

// A Codex account served requests all day while its week read the same: the last day's flat
// reading cannot say when the week runs out, so that pace has no forecast; with no request in the
// last hour, nothing used still lasts.
func TestAFlatReadingWhileServingHasNoForecast(t *testing.T) {
	now := time.Now()
	const c = "codex-cy@example.com.json"
	timelineState(t, core.CredInfo{ID: c, Index: "1", Provider: "codex", Email: "cy@example.com"})
	var lines []core.LogEntry
	for h := -23.0; h <= -3; h += 2 {
		read := weekRead(c, "codex", now, h, 0.36)
		lines = append(lines, read, core.LogEntry{T: read.T + 60_000, Account: c, Provider: "codex", Session: "s", Model: "gpt-6.3-astra", Input: 2000, Output: 800})
	}
	appendLines(append(lines, weekRead(c, "codex", now, -0.5, 0.36)))
	v := providerView(t, buildTimeline(now.UnixMilli(), "7d"), "codex", "7d")
	unknownOf(t, paceOf(v, "24h"), "flat")
	if hour := paceOf(v, "1h"); hour.Unknown != "" || len(hour.Points) == 0 {
		t.Fatalf("the last hour, with no request, has no forecast: %+v", hour)
	}
}

// A request served after the pace's last reading has not been read yet: its own line's reading was
// taken before it counted, so a week that read the same all day still lasts.
func TestARequestNoReadingFollowsDoesNotMakeAReadingFlat(t *testing.T) {
	now := time.Now()
	const a = "claude-sol@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "sol@example.com"})
	request := weekRead(a, "claude", now, -5.0/60, 0.4)
	request.Poll, request.Session, request.Model, request.Input, request.Output = false, "s", "claude-opus-5-5", 2000, 800
	appendLines([]core.LogEntry{weekRead(a, "claude", now, -20, 0.4), weekRead(a, "claude", now, -2, 0.4), request})
	if p := paceOf(viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d"), "24h"); p.Unknown != "" || len(p.Points) == 0 {
		t.Fatalf("24h pace %+v", p)
	}
}

// A request Claude bills to extra usage (fast mode) draws nothing on the week: a flat week beside
// it is nothing used, not a flat reading.
func TestFastModeRequestsDoNotMakeAReadingFlat(t *testing.T) {
	now := time.Now()
	const a = "claude-pim@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"})
	read := weekRead(a, "claude", now, -5, 0.4)
	appendLines([]core.LogEntry{read, {T: read.T + 60_000, Account: a, Provider: "claude", Session: "s",
		Model: "claude-opus-5-5", Input: 2000, Output: 800, TierAsked: "fast"}, weekRead(a, "claude", now, -1, 0.4)})
	if p := paceOf(viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d"), "24h"); p.Unknown != "" || len(p.Points) == 0 {
		t.Fatalf("24h pace %+v", p)
	}
}

// The proxy holds b, which was never read: a's pace alone cannot say when the pool runs out, so no
// pace forecasts and each names b.
func TestAHeldAccountWithNoReadingLeavesTheForecastOut(t *testing.T) {
	now := time.Now()
	const a, b = "claude-pim@example.com.json", "claude-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "claude", Email: "rue@example.com"})
	appendLines([]core.LogEntry{weekRead(a, "claude", now, -20, 0.2), weekRead(a, "claude", now, -10, 0.4), weekRead(a, "claude", now, -1, 0.6)})
	v := viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d")
	for _, p := range v.Paces {
		unknownOf(t, p, "unread", b)
	}
	// The pool's history and a's line stay as read.
	if math.Abs(v.Left-0.4) > 1e-9 || v.Capacity != 1 || !timelineAccountOf(t, v, "p•••").Counted {
		t.Fatalf("left %v of %d, accounts %+v", v.Left, v.Capacity, v.Accounts)
	}
}

// b is measured on a 30-day window only: its week is not the pool's week, so no pace forecasts
// the week, and each names b as measured elsewhere.
func TestAnAccountMeasuredOnAnotherWindowLeavesTheWeeksForecastOut(t *testing.T) {
	now := time.Now()
	const a, b = "codex-pim@example.com.json", "codex-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "codex", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "codex", Email: "rue@example.com"})
	appendLines([]core.LogEntry{weekRead(a, "codex", now, -20, 0.2), weekRead(a, "codex", now, -1, 0.6)})
	header := http.Header{}
	header.Set("X-Codex-Primary-Window-Minutes", "43200")
	header.Set("X-Codex-Primary-Used-Percent", "10")
	header.Set("X-Codex-Primary-Reset-After-Seconds", "864000")
	state.Observe(core.Usage{AuthID: b, Provider: "codex", ResponseHeader: header})
	for _, p := range providerView(t, buildTimeline(now.UnixMilli(), "7d"), "codex", "7d").Paces {
		unknownOf(t, p, "other_window", b)
	}
}

// b was read on a week until ten days ago and is now measured on a 30-day window only: its old week
// rolled to nothing used is not a week it has, so b is measured elsewhere, not forecast.
func TestAnAccountNowMeasuredOnAnotherWindowIsNotForecastFromAnOldWeek(t *testing.T) {
	now := time.Now()
	const a, b = "codex-pim@example.com.json", "codex-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "codex", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "codex", Email: "rue@example.com"})
	old := weekRead(b, "codex", now, -240, 0.3)
	old.Reset7 = now.Add(-72 * time.Hour).UnixMilli()
	appendLines([]core.LogEntry{old, weekRead(a, "codex", now, -20, 0.2), weekRead(a, "codex", now, -1, 0.6)})
	header := http.Header{}
	header.Set("X-Codex-Primary-Window-Minutes", "43200")
	header.Set("X-Codex-Primary-Used-Percent", "10")
	header.Set("X-Codex-Primary-Reset-After-Seconds", "864000")
	state.Observe(core.Usage{AuthID: b, Provider: "codex", ResponseHeader: header})
	v := providerView(t, buildTimeline(now.UnixMilli(), "7d"), "codex", "7d")
	if len(v.Forecast) != 1 || v.Forecast[0] != a {
		t.Fatalf("the week forecasts %v", v.Forecast)
	}
	for _, p := range v.Paces {
		unknownOf(t, p, "other_window", b)
	}
}

// a and b are on different plans: a week's percent of one is not the other's, so no pace pools them.
func TestAccountsOnDifferentPlansHaveNoForecast(t *testing.T) {
	now := time.Now()
	const a, b = "claude-pim@example.com.json", "claude-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "claude", Email: "rue@example.com"})
	state.SetPlan(a, "claude", "max")
	state.SetPlan(b, "claude", "pro")
	appendLines([]core.LogEntry{weekRead(a, "claude", now, -20, 0.2), weekRead(b, "claude", now, -19, 0.1),
		weekRead(a, "claude", now, -1, 0.5), weekRead(b, "claude", now, -2, 0.4)})
	for _, p := range viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d").Paces {
		unknownOf(t, p, "plans_differ")
	}
}

func TestMixedPlansStillReportChangesWithinThePace(t *testing.T) {
	now := time.Now()
	const a, b = "claude-pim@example.com.json", "claude-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "claude", Email: "rue@example.com"})
	state.SetPlan(a, "claude", "max")
	state.SetPlan(b, "claude", "pro")
	appendLines([]core.LogEntry{
		weekRead(a, "claude", now, -20, 0.1), weekRead(b, "claude", now, -19, 0.1),
		{T: now.Add(-6 * time.Hour).UnixMilli(), Account: a, Provider: "claude", Poll: true, Plan: "max"},
		weekRead(a, "claude", now, -5, 0.4), weekRead(b, "claude", now, -2, 0.4),
	})
	v := viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d")
	unknownOf(t, paceOf(v, "24h"), "limit_changed", a)
	unknownOf(t, paceOf(v, "3h"), "plans_differ")
}

func TestMixedPlansKeepFlatWeeklyAndModelPaces(t *testing.T) {
	now := time.Now()
	const a, b = "claude-pim@example.com.json", "claude-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "claude", Email: "rue@example.com"})
	state.SetPlan(a, "claude", "max")
	state.SetPlan(b, "claude", "pro")
	read := func(id string, hours float64) core.LogEntry {
		e := weekRead(id, "claude", now, hours, 0.4)
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: 0.3, Reset: e.Reset7}}
		return e
	}
	appendLines([]core.LogEntry{
		read(a, -2), read(b, -2),
		{T: now.Add(-30 * time.Minute).UnixMilli(), Account: a, Provider: "claude", Session: "s",
			Model: "claude-fable-5-2", Input: 2000, Output: 800},
		read(a, -0.25), read(b, -0.25),
	})
	doc := buildTimeline(now.UnixMilli(), "7d")
	for _, kind := range []string{"7d", "7d_fable"} {
		unknownOf(t, paceOf(viewOf(t, doc, kind), "1h"), "flat")
	}
}

// a's plan changed six hours ago and its week fell with it: a pace reaching back past the change
// adds rises of two limits and has no forecast; the last three hours, all on the new limit, do.
func TestALimitChangeWithinAPaceLeavesThatPaceOut(t *testing.T) {
	now := time.Now()
	const a = "claude-pim@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"})
	at := func(h float64) int64 { return now.Add(time.Duration(h * float64(time.Hour))).UnixMilli() }
	appendLines([]core.LogEntry{
		{T: at(-30), Account: a, Provider: "claude", Poll: true, Plan: "pro"},
		weekRead(a, "claude", now, -20, 0.5), weekRead(a, "claude", now, -8, 0.8),
		{T: at(-6), Account: a, Provider: "claude", Poll: true, Plan: "max"},
		weekRead(a, "claude", now, -6, 0.2), weekRead(a, "claude", now, -5.9, 0.2),
		weekRead(a, "claude", now, -2.5, 0.22), weekRead(a, "claude", now, -1, 0.25),
	})
	v := viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d")
	unknownOf(t, paceOf(v, "24h"), "limit_changed", a)
	unknownOf(t, paceOf(v, "7d"), "limit_changed", a)
	if p := paceOf(v, "3h"); p.Unknown != "" || p.WeekEmptyAt == 0 {
		t.Fatalf("3h pace %+v", p)
	}
}

// Fable's view counts only accounts that serve a Fable model: b, registered for Opus alone, is
// neither forecast nor missing there, while the week still holds it.
func TestAModelsViewCountsOnlyAccountsThatServeIt(t *testing.T) {
	now := time.Now()
	const a, b = "claude-pim@example.com.json", "claude-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "claude", Email: "rue@example.com"})
	state.UpdateRegistry([]core.Registered{
		{ID: a, Provider: "claude", Index: "1", Models: []string{"claude-fable-5-2", "claude-opus-5-5"}},
		{ID: b, Provider: "claude", Index: "2", Models: []string{"claude-opus-5-5"}},
	})
	fable := func(e core.LogEntry, used float64) core.LogEntry {
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: used, Reset: e.Reset7}}
		return e
	}
	appendLines([]core.LogEntry{fable(weekRead(a, "claude", now, -10, 0.2), 0.3), weekRead(b, "claude", now, -9, 0.1),
		fable(weekRead(a, "claude", now, -1, 0.3), 0.5), weekRead(b, "claude", now, -2, 0.2)})
	doc := buildTimeline(now.UnixMilli(), "7d")
	v := viewOf(t, doc, "7d_fable")
	if len(v.Accounts) != 1 || v.Accounts[0].ID != a || len(v.Forecast) != 1 || paceOf(v, "24h").Unknown != "" {
		t.Fatalf("Fable's view: accounts %+v, forecast %v, 24h %+v", v.Accounts, v.Forecast, paceOf(v, "24h"))
	}
	if w := viewOf(t, doc, "7d"); len(w.Forecast) != 2 {
		t.Fatalf("the week forecasts %v", w.Forecast)
	}
	references := map[string]string{}
	for i, id := range []string{a, b} {
		state.SetIdentity(id, fmt.Sprintf("claude:00000000-0000-4000-8000-%012d/12345678-1234-4123-8123-abcdef012345", i+1))
	}
	for _, row := range state.Build().Providers["claude"].Credentials {
		references[row.ID] = row.Reference
	}
	state.SetConfig(core.Config{AccountsInUse: map[string]policy.AccountsInUse{"claude": {WhenUsedUp: "stop",
		Accounts: map[string]policy.AccountUse{
			references[a]: {InUse: true},
			references[b]: {BackAt: now.Add(time.Hour).Format(time.RFC3339)},
		}}}})
	v = viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d_fable")
	if len(v.Ineligible) != 1 || v.Ineligible[0] != b || len(v.Accounts) != 1 || v.Accounts[0].ID != a {
		t.Fatalf("Fable must exclude the Opus-only return: %+v", v)
	}
}

// modelUse reads from the response what each account used of a view's model per hour over the last day,
// and that pace's burn.
func modelUse(t *testing.T, kind string) (map[string]float64, float64) {
	t.Helper()
	body, err := json.Marshal(buildTimeline(time.Now().UnixMilli(), ""))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Providers []struct {
			Views []struct {
				Kind  string
				Paces []struct {
					Pace string
					Burn float64
					Use  map[string]float64 `json:"model_use_per_hour"`
				}
			}
		}
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatal(err)
	}
	for _, v := range doc.Providers[0].Views {
		for _, p := range v.Paces {
			if v.Kind == kind && p.Pace == "24h" {
				return p.Use, p.Burn
			}
		}
	}
	t.Fatalf("no %s view at 24h in %+v", kind, doc)
	return nil, 0
}

// One account's week fell from 60% to 50% within a day and its Fable week from 80% to 60%. The week is
// the lesser figure, so the burn of Fable's view is the week's 10 points; Fable's own 20 are named
// beside it, and the week's view names none.
func TestAModelsPaceCarriesItsOwnUseWhileTheWeekIsLesser(t *testing.T) {
	now := time.Now()
	const a = "claude-pim@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"})
	read := func(h, week, fable float64) core.LogEntry {
		e := weekRead(a, "claude", now, h, week)
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: fable, Reset: e.Reset7}}
		return e
	}
	appendLines([]core.LogEntry{read(-23, 0.4, 0.2), read(-1, 0.5, 0.4)})
	use, burn := modelUse(t, "7d_fable")
	if len(use) != 1 || math.Abs(use[a]-0.2/24) > 1e-9 || math.Abs(burn-0.1/24) > 5e-5 {
		t.Fatalf("Fable's own use %v beside a burn of %v", use, burn)
	}
	if use, _ := modelUse(t, "7d"); use != nil {
		t.Fatalf("the week's view names a model's use: %v", use)
	}
}

// Claude says b has no Fable week, so Fable draws on b's shared week there: b's use of Fable's view is
// its week's 10 points, beside a's own 20.
func TestAnAccountWithoutTheModelsLimitCarriesItsSharedUse(t *testing.T) {
	now := time.Now()
	const a, b = "claude-pim@example.com.json", "claude-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "claude", Email: "rue@example.com"})
	state.Import(core.Persisted{SchemaVersion: core.SchemaVersion, Accounts: map[string]core.SavedAccount{
		b: {Provider: "claude", Absent: []string{"7d_fable"}, Windows: map[string]core.Window{
			core.KindWeekly: {Remaining: 0.7, ResetAt: now.Add(120 * time.Hour), ObservedAt: now, Source: "poll"},
		}},
	}})
	fable := func(e core.LogEntry, used float64) core.LogEntry {
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: used, Reset: e.Reset7}}
		return e
	}
	appendLines([]core.LogEntry{
		fable(weekRead(a, "claude", now, -23, 0.4), 0.2), weekRead(b, "claude", now, -22, 0.2),
		weekRead(b, "claude", now, -2, 0.3), fable(weekRead(a, "claude", now, -1, 0.5), 0.4),
	})
	use, _ := modelUse(t, "7d_fable")
	if len(use) != 2 || math.Abs(use[a]-0.2/24) > 1e-9 || math.Abs(use[b]-0.1/24) > 1e-9 {
		t.Fatalf("use of Fable's limits %v", use)
	}
}

// Fable's view is flat by the use of Fable's own limit. In the last hour a's Fable fell 2 points through
// its requests and b's week 1 point through Opus, while each account's lesser figure, a's week and b's
// Fable, stayed: the burn is 0 and the pace still has a forecast.
func TestAModelsPaceIsNotFlatWhileItsOwnLimitFell(t *testing.T) {
	now := time.Now()
	const a, b = "claude-pim@example.com.json", "claude-rue@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"},
		core.CredInfo{ID: b, Index: "2", Provider: "claude", Email: "rue@example.com"})
	read := func(id string, h, week, fable float64) core.LogEntry {
		e := weekRead(id, "claude", now, h, week)
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: fable, Reset: e.Reset7}}
		return e
	}
	request := func(id, model string) core.LogEntry {
		return core.LogEntry{T: now.Add(-30 * time.Minute).UnixMilli(), Account: id, Provider: "claude", Session: "s",
			Model: model, Input: 2000, Output: 800}
	}
	appendLines([]core.LogEntry{
		read(a, -2, 0.7, 0.5), read(b, -2, 0.4, 0.8), read(a, -0.9, 0.7, 0.5), read(b, -0.9, 0.4, 0.8),
		request(a, "claude-fable-5-2"), request(b, "claude-opus-5-5"),
		read(a, -0.25, 0.7, 0.52), read(b, -0.25, 0.41, 0.8),
	})
	hour := paceOf(viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d_fable"), "1h")
	if hour.Unknown != "" || len(hour.Points) == 0 || hour.Burn != 0 || math.Abs(hour.ModelUse[a]-0.02) > 1e-9 || hour.ModelUse[b] != 0 {
		t.Fatalf("Fable's last hour %+v", hour)
	}
}

// Requests for Fable that left its own limit unchanged are flat, though the week, the lesser, fell.
func TestAModelsPaceIsFlatWhileOnlyTheWeekFell(t *testing.T) {
	now := time.Now()
	const a = "claude-pim@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"})
	read := func(h, week float64) core.LogEntry {
		e := weekRead(a, "claude", now, h, week)
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: 0.2, Reset: e.Reset7}}
		return e
	}
	appendLines([]core.LogEntry{read(-2, 0.5), read(-0.9, 0.5),
		{T: now.Add(-30 * time.Minute).UnixMilli(), Account: a, Provider: "claude", Session: "s",
			Model: "claude-fable-5-2", Input: 2000, Output: 800},
		read(-0.25, 0.51)})
	doc := buildTimeline(now.UnixMilli(), "7d")
	unknownOf(t, paceOf(viewOf(t, doc, "7d_fable"), "1h"), "flat")
	if week := paceOf(viewOf(t, doc, "7d"), "1h"); week.Unknown != "" || week.Burn == 0 {
		t.Fatalf("the week's last hour %+v", week)
	}
}

// Claude names a week of its own, Ember, that no model the registry lists is known to draw on: which
// accounts serve it is not known, so its view keeps the accounts read on it.
func TestAWeekNoModelIsKnownToDrawOnKeepsItsAccounts(t *testing.T) {
	now := time.Now()
	const a = "claude-pim@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"})
	state.UpdateRegistry([]core.Registered{{ID: a, Provider: "claude", Index: "1", Models: []string{"claude-opus-5-5"}}})
	ember := func(e core.LogEntry, used float64) core.LogEntry {
		e.X = core.ModelWeeks{{Kind: unique.Make("7d_ember"), Used: used, Reset: e.Reset7}}
		return e
	}
	appendLines([]core.LogEntry{ember(weekRead(a, "claude", now, -10, 0.2), 0.3), ember(weekRead(a, "claude", now, -1, 0.3), 0.5)})
	v := viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d_ember")
	if len(v.Accounts) != 1 || v.Accounts[0].ID != a || len(v.Forecast) != 1 || paceOf(v, "24h").Unknown != "" {
		t.Fatalf("Ember's view: accounts %+v, forecast %v, 24h %+v", v.Accounts, v.Forecast, paceOf(v, "24h"))
	}
}

// A line naming a year-one reset names none: the account has no reset to show and its week is
// forecast without one.
func TestAYearOneResetIsNoReset(t *testing.T) {
	now := time.Now()
	const a = "claude-pim@example.com.json"
	timelineState(t, core.CredInfo{ID: a, Index: "1", Provider: "claude", Email: "pim@example.com"})
	yearOne := time.Time{}.UnixMilli()
	first, last := weekRead(a, "claude", now, -10, 0.3), weekRead(a, "claude", now, -1, 0.4)
	first.Reset7, last.Reset7 = yearOne, yearOne
	appendLines([]core.LogEntry{first, last})
	v := viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d")
	if a := timelineAccountOf(t, v, "p•••"); a.ResetAt != 0 {
		t.Fatalf("a resets at %d", a.ResetAt)
	}
	if body, _ := json.Marshal(v); strings.Contains(string(body), "-62135") {
		t.Fatalf("a year-one time in %s", body)
	}
}

// The page reads the timeline as a management route, with its range.
func TestTheTimelineIsAManagementRoute(t *testing.T) {
	now := time.Now()
	seedTimeline(t, now)
	status, body := resourceGet(t, "/v0/management/quota-pilot/timeline", nil, url.Values{"range": {"14d"}})
	var doc timelineDoc
	if status != http.StatusOK || json.Unmarshal(body, &doc) != nil || doc.Range != "14d" || len(doc.Providers) != 1 {
		t.Fatalf("timeline = %d %s", status, body)
	}
	// A flat reading is still an observation, even though the chart drops it.
	if !strings.Contains(string(body), fmt.Sprintf(`"observed_at":%d`, now.Add(-time.Hour).UnixMilli())) {
		t.Fatal("last weekly observation missing from management timeline")
	}
}

// An account that is not in use is in no line, pool or forecast, and is in them again once its back_at
// has come. One lent or taking over is in them while that lasts, and one off never reads as removed.
func TestAnAccountThatIsNotInUseHasNoLine(t *testing.T) {
	now := time.Now()
	ids := []string{"claude-pim@example.com.json", "claude-rue@example.com.json", "claude-sol@example.com.json"}
	var creds []core.CredInfo
	for i, id := range ids {
		creds = append(creds, core.CredInfo{ID: id, Index: fmt.Sprint(i), Provider: "claude", Email: strings.TrimSuffix(strings.TrimPrefix(id, "claude-"), ".json")})
	}
	timelineState(t, creds...)
	for i, id := range ids {
		state.SetIdentity(id, fmt.Sprintf("claude:00000000-0000-4000-8000-%012d/12345678-1234-4123-8123-abcdef012345", i+1))
		appendLines([]core.LogEntry{weekRead(id, "claude", now, -10, 0.2), weekRead(id, "claude", now, -1, 0.3)})
	}
	pim, rue := state.Build().Providers["claude"].Credentials[0].Reference, state.Build().Providers["claude"].Credentials[1].Reference
	hours := func(h int) string { return now.Add(time.Duration(h) * time.Hour).Format(time.RFC3339) }
	for _, tc := range []struct {
		name  string
		rue   policy.AccountUse
		empty bool // pim's quota
		want  string
	}{
		{"off", policy.AccountUse{}, false, "p•••"},
		{"off until later", policy.AccountUse{BackAt: hours(1)}, false, "p•••"},
		{"back since an hour", policy.AccountUse{BackAt: hours(-1)}, false, "p••• r•••"},
		{"lent", policy.AccountUse{UsedUntil: hours(1)}, false, "p••• r•••"},
		{"taking over", policy.AccountUse{}, true, "r••• p•••"},
	} {
		// sol is not named, so it waits.
		state.SetConfig(core.Config{AccountsInUse: map[string]policy.AccountsInUse{"claude": {WhenUsedUp: "others",
			Accounts: map[string]policy.AccountUse{pim: {InUse: true}, rue: tc.rue}}}})
		if tc.empty {
			state.MergeWindows(ids[0], "claude", []core.Window{{Kind: core.KindFiveHour, ResetAt: now.Add(time.Hour), ObservedAt: now}})
		}
		v := viewOf(t, buildTimeline(now.UnixMilli(), "7d"), "7d")
		var lines []string
		for _, a := range v.Accounts {
			if a.Removed {
				t.Errorf("%s: %s reads as removed", tc.name, a.Label)
			}
			lines = append(lines, a.Label)
		}
		if got := strings.Join(lines, " "); got != tc.want || v.Capacity != len(lines) || len(v.Forecast) != len(lines) {
			t.Errorf("%s: %s, capacity %v, forecast %v; want %s", tc.name, got, v.Capacity, v.Forecast, tc.want)
		}
	}
}

// Two users of one Codex workspace count as one account here and are two in the choice: the one that is
// not in use neither stands for the other nor lends it its readings. One disabled on the proxy still does.
func TestAUserThatIsNotInUseLendsTheWorkspaceNoReading(t *testing.T) {
	now := time.Now()
	ada := core.CredInfo{ID: "codex-ada.json", Index: "1", Provider: "codex", Email: "ada@example.com"}
	bea := core.CredInfo{ID: "codex-bea.json", Index: "2", Provider: "codex", Email: "bea@example.com"}
	timelineState(t, ada, bea)
	// ada is read last, so the workspace counts under that sign-in.
	references := map[string]string{}
	for _, info := range []core.CredInfo{bea, ada} {
		references[info.ID], _ = state.SetLoginIdentity(info, "codex:Workspace", info.ID, true)
	}
	if got := state.Canonical()[bea.ID]; got != ada.ID {
		t.Fatalf("bea counts under %q", got)
	}
	appendLines([]core.LogEntry{weekRead(bea.ID, "codex", now, -10, 0.2), weekRead(ada.ID, "codex", now, -5, 0.5),
		weekRead(bea.ID, "codex", now, -1, 0.3), weekRead(ada.ID, "codex", now, -0.5, 0.6)})
	on, off := policy.AccountUse{InUse: true}, policy.AccountUse{}
	for _, tc := range []struct {
		name     string
		choice   map[string]policy.AccountUse
		disabled bool // ada, on the proxy
		label    string
		left     float64
	}{
		{"no choice", nil, false, "a•••", 0.4},
		{"both in use", map[string]policy.AccountUse{references[ada.ID]: on, references[bea.ID]: on}, false, "a•••", 0.4},
		{"ada off", map[string]policy.AccountUse{references[ada.ID]: off, references[bea.ID]: on}, false, "b•••", 0.7},
		{"ada new", map[string]policy.AccountUse{references[bea.ID]: on, "acc_other": off}, false, "b•••", 0.7},
		{"bea off", map[string]policy.AccountUse{references[ada.ID]: on, references[bea.ID]: off}, false, "a•••", 0.4},
		{"both off", map[string]policy.AccountUse{references[ada.ID]: off, references[bea.ID]: off}, false, "", 0},
		{"ada disabled", nil, true, "b•••", 0.4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ada.Disabled = tc.disabled
			state.UpdateInventory([]core.CredInfo{ada, bea})
			state.SetConfig(core.Config{AccountsInUse: map[string]policy.AccountsInUse{"codex": {WhenUsedUp: "stop", Accounts: tc.choice}}})
			v := providerView(t, buildTimeline(now.UnixMilli(), "7d"), "codex", "7d")
			if tc.label == "" {
				if len(v.Accounts) != 0 || v.Capacity != 0 {
					t.Errorf("%+v", v.Accounts)
				}
				return
			}
			if len(v.Accounts) != 1 || v.Capacity != 1 || len(v.Forecast) != 1 {
				t.Fatalf("%+v, capacity %d, forecast %v", v.Accounts, v.Capacity, v.Forecast)
			}
			if a := v.Accounts[0]; a.Label != tc.label || a.Removed || a.Left != tc.left || v.Left != tc.left {
				t.Errorf("%s, removed %v, left %v, pooled %v; want %s with %v", a.Label, a.Removed, a.Left, v.Left, tc.label, tc.left)
			}
		})
	}
}
