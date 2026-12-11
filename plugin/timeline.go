package main

import (
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"sort"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

// The page's Forecast view: each provider's quota left over time, read from the usage log, how
// fast it went at each pace, and that pace continued a week ahead (core/timeline.go). Each provider
// has a view of its accounts' week and one of each model's own week (Fable's) its accounts read.

// timelinePaces are the paces a burn rate is measured over, shortest first.
var timelinePaces = []struct {
	name  string
	hours int64
}{{"1h", 1}, {"3h", 3}, {"6h", 6}, {"24h", 24}, {"7d", 168}}

// timelineHorizon is how far ahead the forecast runs: a week, so every weekly window resets in it.
const timelineHorizon = 7 * day

// timelineBuckets is how many stretches a line is thinned to: about a chart's width in points.
const timelineBuckets = 360

// timelineRange is how far back the chart reaches: 7 days unless 14 or 38 (all the log the index
// holds) are asked.
func timelineRange(rng string) (string, int64) {
	switch rng {
	case "14d":
		return rng, 14 * day
	case "38d":
		return rng, usageDays * day
	}
	return "7d", 7 * day
}

type timelineDoc struct {
	Range     string             `json:"range"`
	From      int64              `json:"from"`  // the chart's start
	To        int64              `json:"to"`    // now
	Until     int64              `json:"until"` // the forecast's end
	Providers []timelineProvider `json:"providers"`
}

type timelineProvider struct {
	Provider string         `json:"provider"`
	Views    []timelineView `json:"views"` // its accounts' week first, then each model's own week
}

// timelineView is one window kind's pool. Figures are parts of one account's window: 2.5 is two
// and a half accounts' worth left.
type timelineView struct {
	Kind string `json:"kind"`
	// Since is where the pooled line begins: the chart's start, or for a model's week the first time
	// every account counted has a figure of it.
	Since     int64                `json:"since"`
	Left      float64              `json:"left"`
	Capacity  int                  `json:"capacity"`
	Pooled    [][3]float64         `json:"pooled"` // [t, left, capacity], a step from each point to the next
	Unread    []core.UnreadStretch `json:"unread"`
	Estimated []core.Stretch       `json:"estimated"`
	Accounts  []timelineAccount    `json:"accounts"`
	// Forecast names the accounts the forecast runs, in the order of each forecast point's figures.
	Forecast []string       `json:"forecast"`
	Paces    []timelinePace `json:"paces"`
}

type timelineAccount struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Removed bool   `json:"removed,omitempty"` // the proxy no longer holds it: it counts until its last line
	Until   int64  `json:"until,omitempty"`   // that last line, for an account removed
	// Plan is its subscription as last read: the pool adds unlike sizes when its accounts' differ.
	Plan string `json:"plan,omitempty"`
	// Counted is false for an account with no reading of the kind: it is not in the pool.
	Counted bool           `json:"counted"`
	Left    float64        `json:"left"`
	ResetAt int64          `json:"reset_at,omitempty"`
	Points  [][2]float64   `json:"points"` // [t, left]
	Marks   []timelineMark `json:"marks"`
}

// timelineMark is a reset in place seen in the chart's stretch: "reset" (one asked for, to nothing
// used) or "limit" (a changed limit), with what was left before and after it.
type timelineMark struct {
	T      int64   `json:"t"`
	Mark   string  `json:"mark"`
	Before float64 `json:"before"`
	After  float64 `json:"after"`
}

type timelinePace struct {
	Pace    string  `json:"pace"`
	Burn    float64 `json:"burn"`               // per hour
	EmptyAt int64   `json:"empty_at,omitempty"` // when no account can serve, within the forecast
	BackAt  int64   `json:"back_at,omitempty"`  // when one can again after that, within the forecast
	// WeekEmptyAt is when the week runs out: the pooled figure (for a model's view, the lesser one it
	// shows) first reaches nothing, within the forecast. A used-up 5-hour window can bring EmptyAt
	// first while the week has quota left.
	WeekEmptyAt int64       `json:"week_empty_at,omitempty"`
	Points      [][]float64 `json:"points"` // [t, left, then each forecast account's left]
}

func timelineResponse(query url.Values) ([]byte, error) {
	body, errMarshal := json.Marshal(buildTimeline(time.Now().UnixMilli(), query.Get("range")))
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(http.StatusOK, body)
}

// fine keeps a figure to four places, a hundredth of a percent: finer than any reading, a third of
// the bytes of 1-0.9's 0.09999999999999998, and no float residue read as use.
func fine(left float64) float64 { return math.Round(left*1e4) / 1e4 }

// timelineMember is an account as one provider's views read it.
type timelineMember struct {
	id, label, plan string
	removed         bool
	until           int64
	kept            int64 // the log's lines are all there from kept on (see core.Estimate)
	absent          map[string]bool
	lines           []core.LogEntry
	series          map[string]core.Series // by kind, as read
}

// of reads the member's series of a window kind up to its until: now, or for an account removed its
// last line, after which its weeks do not roll on.
func (m *timelineMember) of(kind string) core.Series {
	if s, ok := m.series[kind]; ok {
		return s
	}
	s := core.AccountSeries(m.lines, m.id, kind, m.until)
	if kind != core.KindWeekly && kind != core.KindFiveHour {
		s = core.Estimate(s, m.lines, m.id, kind, m.kept)
	}
	m.series[kind] = s
	return s
}

func buildTimeline(now int64, asked string) timelineDoc {
	rng, back := timelineRange(asked)
	doc := timelineDoc{Range: rng, From: now - back, To: now, Until: now + timelineHorizon, Providers: []timelineProvider{}}
	since := now - usageDays*day
	view, _, logStart, done := logView(since)
	defer done()
	kept := int64(0)
	if logStart < since {
		kept = since // older lines aged out of the index
	}
	snap, canonical := state.BuildWithCanonical()
	lines := countedLines(view, canonical)
	known := map[string]bool{}
	for _, pv := range snap.Providers {
		for _, cv := range pv.Credentials {
			known[cv.ID] = true
		}
	}
	names := make([]string, 0, len(snap.Providers))
	for name := range snap.Providers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		// The accounts the proxy holds and uses, each provider account once, in routing order; then
		// those the log names that it no longer holds, while their lines reach the chart.
		var members []*timelineMember
		emails := map[string]string{}
		for _, cv := range snap.Providers[name].Credentials {
			if cv.Disabled || cv.SameAs != "" {
				continue
			}
			absent := map[string]bool{}
			for _, kind := range cv.Absent {
				absent[kind] = true
			}
			members = append(members, &timelineMember{id: cv.ID, plan: cv.Plan, until: now, kept: kept, absent: absent, lines: lines[cv.ID]})
			emails[cv.ID] = cv.Email
		}
		var gone []*timelineMember
		for id, ls := range lines {
			if id == "" || known[id] || len(ls) == 0 || ls[len(ls)-1].T < doc.From {
				continue
			}
			provider, plan := "", ""
			for _, e := range ls {
				if e.Provider != "" {
					provider = e.Provider
				}
				if e.Plan != "" {
					plan = e.Plan
				}
			}
			if provider == name {
				gone = append(gone, &timelineMember{id: id, plan: plan, removed: true, until: ls[len(ls)-1].T, kept: kept, lines: ls})
				emails[id] = offProxyEmail(id)
			}
		}
		sort.Slice(gone, func(i, j int) bool { return gone[i].id < gone[j].id })
		members = append(members, gone...)
		labels := core.UniqueLabels(emails)
		kinds := map[string]bool{}
		for _, m := range members {
			m.label, m.series = labels[m.id], map[string]core.Series{}
			for _, e := range m.lines {
				for _, x := range e.X {
					kinds[x.Kind.Value()] = true
				}
			}
		}
		tp := timelineProvider{Provider: name, Views: []timelineView{timelineOf(members, core.KindWeekly, doc)}}
		models := make([]string, 0, len(kinds))
		for kind := range kinds {
			models = append(models, kind)
		}
		sort.Strings(models)
		for _, kind := range models {
			tp.Views = append(tp.Views, timelineOf(members, kind, doc))
		}
		doc.Providers = append(doc.Providers, tp)
	}
	return doc
}

// timelineOf is one window kind's view of a provider's accounts.
func timelineOf(members []*timelineMember, kind string, doc timelineDoc) timelineView {
	now := doc.To
	v := timelineView{Kind: kind, Since: doc.From, Accounts: []timelineAccount{},
		Pooled: [][3]float64{}, Unread: []core.UnreadStretch{}, Estimated: []core.Stretch{}, Forecast: []string{}, Paces: []timelinePace{}}
	model := kind != core.KindWeekly
	// shown is each account's figure in this view: its week, or for a model's own week the lesser of
	// the two (its week alone where the provider says the model has no separate limit).
	shown := map[string]core.Series{}
	for _, m := range members {
		s := m.of(core.KindWeekly)
		if model && !m.absent[kind] {
			s = core.Least(s, m.of(kind))
		}
		shown[m.id] = s
		if model && !m.removed && len(s.Points) > 0 {
			v.Since = max(v.Since, s.Points[0].T)
		}
	}
	// An account gone by the time the view begins takes no part in it.
	var in []*timelineMember
	var pool []core.Member
	for _, m := range members {
		if m.removed && m.until <= v.Since {
			continue
		}
		in = append(in, m)
		if s := shown[m.id]; len(s.Points) > 0 {
			pool = append(pool, core.Member{ID: m.id, Series: s, Until: m.until})
		}
	}
	members = in
	pooled := core.Pooled(pool, v.Since, now)
	if n := len(pooled); n > 0 {
		v.Left, v.Capacity = fine(pooled[n-1].Left), pooled[n-1].Capacity
	}
	for _, p := range core.Thin(pooled, func(p core.PoolPoint) int64 { return p.T }, func(p core.PoolPoint) float64 { return p.Left }, v.Since, now, timelineBuckets) {
		v.Pooled = append(v.Pooled, [3]float64{float64(p.T), fine(p.Left), float64(p.Capacity)})
	}
	if len(pool) > 0 {
		v.Unread = append(v.Unread, core.PooledUnread(pool, v.Since, now)...)
	}

	rankKind := kind
	var forecast []core.Account
	for _, m := range members {
		s := shown[m.id]
		a := timelineAccount{ID: m.id, Label: m.label, Removed: m.removed, Plan: m.plan, Counted: len(s.Points) > 0,
			Points: [][2]float64{}, Marks: []timelineMark{}}
		if m.removed {
			a.Until = m.until
		}
		if a.Counted {
			a.Left = fine(1 - s.Points[len(s.Points)-1].Used)
			for _, p := range core.Thin(clipped(s.Points, v.Since), func(p core.Point) int64 { return p.T }, func(p core.Point) float64 { return p.Used }, v.Since, now, timelineBuckets) {
				a.Points = append(a.Points, [2]float64{float64(p.T), fine(1 - p.Used)})
			}
			if e := s.Estimated; e != nil && e.To > v.Since {
				v.Estimated = append(v.Estimated, core.Stretch{From: max(e.From, v.Since), To: e.To})
			}
		}
		// The marks of the kind's own window.
		own := m.of(kind)
		if model && m.absent[kind] {
			own = core.Series{}
		}
		for i, p := range own.Points {
			if i > 0 && p.T >= v.Since && (p.Mark == core.MarkReset || p.Mark == core.MarkLimit) {
				a.Marks = append(a.Marks, timelineMark{T: p.T, Mark: p.Mark, Before: fine(1 - own.Points[i-1].Used), After: fine(1 - p.Used)})
			}
		}
		// The forecast runs the accounts the proxy holds, each with what it has left of the windows
		// a request of this view draws on.
		if a.Counted && !m.removed {
			stocks := map[string]*core.Stock{core.KindWeekly: core.StockOf(m.of(core.KindWeekly), core.KindWeekly, now)}
			if model && !m.absent[kind] {
				stocks[kind] = core.StockOf(m.of(kind), kind, now)
			}
			if !m.absent[core.KindFiveHour] {
				if five := core.StockOf(m.of(core.KindFiveHour), core.KindFiveHour, now); five != nil {
					stocks[core.KindFiveHour] = five
				}
			}
			if st := stocks[rankKind]; st != nil {
				a.ResetAt = st.Reset
			} else {
				a.ResetAt = stocks[core.KindWeekly].Reset
			}
			forecast = append(forecast, core.Account{ID: m.id, Stocks: stocks})
			v.Forecast = append(v.Forecast, m.id)
		}
		v.Accounts = append(v.Accounts, a)
	}
	show, drawn := []string{core.KindWeekly}, []string{core.KindWeekly, core.KindFiveHour}
	if model {
		show, drawn = append(show, kind), append(drawn, kind)
	}
	for _, pace := range timelinePaces {
		h := pace.hours * 3600 * 1000
		p := timelinePace{Pace: pace.name, Points: [][]float64{}}
		rate := map[string]float64{}
		for _, m := range members {
			p.Burn += core.Burn(shown[m.id], now, h)
			for _, k := range drawn {
				if !m.absent[k] {
					rate[k] += core.Burn(m.of(k), now, h) / float64(h)
				}
			}
		}
		p.Burn = fine(p.Burn / float64(pace.hours))
		points, emptyAt, backAt, weekEmptyAt := core.Forecast(forecast, rate, rankKind, show, now, doc.Until)
		p.EmptyAt, p.BackAt, p.WeekEmptyAt = emptyAt, backAt, weekEmptyAt
		for _, fp := range points {
			point := []float64{float64(fp.T), fine(fp.Left)}
			for _, left := range fp.Accounts {
				point = append(point, fine(left))
			}
			p.Points = append(p.Points, point)
		}
		v.Paces = append(v.Paces, p)
	}
	return v
}

// clipped are the points a chart from from on draws: the one in force at from, moved to from, and
// those after.
func clipped(points []core.Point, from int64) []core.Point {
	i := sort.Search(len(points), func(i int) bool { return points[i].T > from })
	if i == 0 {
		return points
	}
	out := append([]core.Point{points[i-1]}, points[i:]...)
	out[0].T = from
	return out
}
