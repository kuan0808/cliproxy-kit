package main

import (
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"testing"
	"time"
	"unique"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

// seedTimeline writes a stand-in log around now: a reads a reset in place a day ago, then nothing
// through the night, and its Fable week only from two hours ago; b is added twelve hours ago; c,
// which the proxy no longer holds, was last read two days ago. The proxy holds a and b.
func seedTimeline(t *testing.T, now time.Time) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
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
	for _, p := range doc.Providers {
		for _, v := range p.Views {
			if p.Provider == "claude" && v.Kind == kind {
				return v
			}
		}
	}
	t.Fatalf("no claude %s view in %+v", kind, doc)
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
	t.Setenv("HOME", t.TempDir())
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
	t.Setenv("HOME", t.TempDir())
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
	t.Setenv("HOME", t.TempDir())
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
		t.Setenv("HOME", t.TempDir())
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
	t.Setenv("HOME", t.TempDir())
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

// The page reads the timeline as a management route, with its range.
func TestTheTimelineIsAManagementRoute(t *testing.T) {
	seedTimeline(t, time.Now())
	status, body := resourceGet(t, "/v0/management/quota-pilot/timeline", nil, url.Values{"range": {"14d"}})
	var doc timelineDoc
	if status != http.StatusOK || json.Unmarshal(body, &doc) != nil || doc.Range != "14d" || len(doc.Providers) != 1 {
		t.Fatalf("timeline = %d %s", status, body)
	}
}
