package main

import (
	"cmp"
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"slices"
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
	Since      int64                `json:"since"`
	Left       float64              `json:"left"`
	Capacity   int                  `json:"capacity"`
	Pooled     [][3]float64         `json:"pooled"` // [t, left, capacity], a step from each point to the next
	Unread     []core.UnreadStretch `json:"unread"`
	Estimated  []core.Stretch       `json:"estimated"`
	Accounts   []timelineAccount    `json:"accounts"`
	Ineligible []string             `json:"ineligible,omitempty"`
	// Forecast names the accounts the forecast runs, in the order of each forecast point's figures.
	Forecast []string       `json:"forecast"`
	Paces    []timelinePace `json:"paces"`
}

type timelineAccount struct {
	ObservedAt int64  `json:"observed_at,omitempty"`
	ID         string `json:"id"`
	Label      string `json:"label"`
	Removed    bool   `json:"removed,omitempty"` // the proxy no longer holds it: it counts until its last line
	Until      int64  `json:"until,omitempty"`   // that last line, for an account removed
	// Plan is its subscription as last read: the pool adds unlike sizes when its accounts' differ.
	Plan string `json:"plan,omitempty"`
	// Counted is false for an account with no reading of the kind: it is not in the pool.
	Counted bool           `json:"counted"`
	Left    float64        `json:"left"`
	ResetAt int64          `json:"reset_at,omitempty"`
	Points  [][2]float64   `json:"points"` // [t, left]
	Marks   []timelineMark `json:"marks"`
}

// timelineMark carries the balances around a drop within one window. A later reset starts
// a new window in core.AccountSeries, even when the drop qualifies for a cooldown clear.
type timelineMark struct {
	T      int64   `json:"t"`
	Mark   string  `json:"mark"`
	Before float64 `json:"before"`
	After  float64 `json:"after"`
}

// timelinePace is a pace's burn and that pace continued: when the pool stops serving and serves
// again (core.Outage; for a model's view the week is the lesser figure it shows), and its points.
// Where the readings cannot support that, Unknown says why and the pace has no outage or points.
type timelinePace struct {
	Pace string  `json:"pace"`
	Burn float64 `json:"burn"` // per hour
	// ModelUse is, on a model's view, what each account used per hour of the limit the model draws on
	// there: its own week, or the shared one on an account without it. An account not read has none.
	ModelUse map[string]float64 `json:"model_use_per_hour,omitempty"`
	core.Outage
	Points [][]float64 `json:"points"` // [t, left, then each forecast account's left]
	// Unknown is why the pace forecasts nothing (unknown*), "" when it forecasts; UnknownAccounts
	// are the ids of the accounts it names.
	Unknown         string   `json:"unknown,omitempty"`
	UnknownAccounts []string `json:"unknown_accounts,omitempty"`
}

// Why a pace has no forecast: its readings are missing, on another scale or window, or flat.
const (
	// unknownOtherWindow: accounts the proxy holds are measured on another window than the view's,
	// as a Codex account with a 30-day limit and no week is.
	unknownOtherWindow = "other_window"
	// unknownUnread: accounts the proxy holds have no reading of the view's window.
	unknownUnread = "unread"
	// unknownNoReading: no account the proxy holds serves the view's window with a reading of it.
	unknownNoReading = "no_reading"
	// unknownPlans: the accounts forecast are on different plans, whose percents are of unlike sizes.
	unknownPlans = "plans_differ"
	// unknownChanged: a plan or limit changed within the pace, which adds rises of unlike sizes.
	unknownChanged = "limit_changed"
	// unknownFlat: requests that draw on the window were served within the pace and no reading rose.
	unknownFlat = "flat"
)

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
	// elsewhere is an account held with no week, measured on another window: one the provider
	// says has no week, or with a reading of an account-wide limit of another duration.
	elsewhere bool
	lines     []core.LogEntry
	series    map[string]core.Series // by kind, as read
}

// measuredElsewhere says whether a held account has no week but is measured on another window.
func measuredElsewhere(cv *core.CredView) bool {
	const week = 7 * 24 * 3600
	other := slices.Contains(cv.Absent, core.KindWeekly)
	for _, w := range cv.Windows {
		switch {
		case w.Family != "" || w.DurationSeconds <= 0 || w.DurationSeconds == 5*3600:
		case w.DurationSeconds == week:
			return false
		default:
			other = true
		}
	}
	return other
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
	known := map[string]bool{}
	// member is the sign-in that shows an account, by the one it counts under: that one, or the first in
	// use where it is not. Users of one Codex workspace count as one account and are chosen one by one.
	member := map[string]string{}
	for _, pv := range snap.Providers {
		for _, cv := range pv.Credentials {
			known[cv.ID] = true
			if cv.Use == core.UseOff || cv.Use == core.UseNew {
				delete(view, cv.ID)
				continue
			}
			if to := cmp.Or(cv.SameAs, cv.ID); !cv.Disabled && (member[to] == "" || cv.ID == to) {
				member[to] = cv.ID
			}
		}
	}
	for id, to := range canonical {
		canonical[id] = cmp.Or(member[to], to)
	}
	for to, id := range member {
		if id != to {
			canonical[to] = id
		}
	}
	lines := countedLines(view, canonical)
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
			if member[cmp.Or(cv.SameAs, cv.ID)] != cv.ID {
				continue
			}
			absent := map[string]bool{}
			for _, kind := range cv.Absent {
				absent[kind] = true
			}
			members = append(members, &timelineMember{id: cv.ID, plan: cv.Plan, until: now, kept: kept, absent: absent,
				elsewhere: measuredElsewhere(cv), lines: lines[cv.ID]})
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
			v := timelineOf(members, kind, doc)
			for _, cv := range snap.Providers[name].Credentials {
				if cv.Use == core.UseOff && !cv.UseUntil.IsZero() && !cv.Disabled {
					if serves, known := state.ServesKind(cv.ID, kind); known && !serves {
						v.Ineligible = append(v.Ineligible, cv.ID)
					}
				}
			}
			tp.Views = append(tp.Views, v)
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
	if model {
		// A model's view holds only the accounts the proxy serves one of its models with, where their
		// registration is known, as a pick of that model counts them.
		members = slices.DeleteFunc(slices.Clone(members), func(m *timelineMember) bool {
			serves, known := state.ServesKind(m.id, kind)
			return known && !serves
		})
	}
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
			pool = append(pool, core.Member{Series: s, Until: m.until})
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
	// What the forecast cannot see: held accounts measured on another window or not read, and the
	// plans of those it runs.
	var elsewhere, unread []string
	plans := map[string]bool{}
	for _, m := range members {
		s := shown[m.id]
		a := timelineAccount{ObservedAt: s.ObservedAt, ID: m.id, Label: m.label, Removed: m.removed, Plan: m.plan, Counted: len(s.Points) > 0,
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
		if !m.removed && !model && m.elsewhere {
			elsewhere = append(elsewhere, m.id)
		} else if a.Counted && !m.removed {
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
			if m.plan != "" {
				plans[m.plan] = true
			}
		} else if !m.removed {
			unread = append(unread, m.id)
		}
		v.Accounts = append(v.Accounts, a)
	}
	// Why no pace can forecast the view, in the order a reader would fix it.
	why, named := "", []string(nil)
	switch {
	case len(elsewhere) > 0:
		why, named = unknownOtherWindow, elsewhere
	case len(unread) > 0:
		why, named = unknownUnread, unread
	case len(forecast) == 0:
		why = unknownNoReading
	}
	show, drawn := []string{core.KindWeekly}, []string{core.KindWeekly, core.KindFiveHour}
	if model {
		show, drawn = append(show, kind), append(drawn, kind)
	}
	for _, pace := range timelinePaces {
		h := pace.hours * 3600 * 1000
		p := timelinePace{Pace: pace.name, Points: [][]float64{}, ModelUse: map[string]float64{}}
		rate, used := map[string]float64{}, 0.0
		for _, m := range members {
			use := core.Burn(shown[m.id], now, h)
			p.Burn += use
			if model {
				limit := kind
				if m.absent[kind] {
					limit = core.KindWeekly
				}
				own := m.of(limit)
				use = core.Burn(own, now, h)
				if len(own.Points) > 0 {
					p.ModelUse[m.id] = fine(use) / float64(pace.hours)
				}
			}
			used += use
			for _, k := range drawn {
				if !m.absent[k] {
					rate[k] += core.Burn(m.of(k), now, h) / float64(h)
				}
			}
		}
		p.Burn = fine(p.Burn / float64(pace.hours))
		p.Unknown, p.UnknownAccounts = why, named
		if why == "" {
			p.Unknown, p.UnknownAccounts = paceUnknown(members, v.Forecast, kind, show, drawn, used == 0, now, h)
			if p.Unknown == "" && len(plans) > 1 {
				p.Unknown = unknownPlans
			}
		}
		if p.Unknown != "" {
			v.Paces = append(v.Paces, p)
			continue
		}
		var points []core.FuturePoint
		points, p.Outage = core.Forecast(forecast, rate, rankKind, show, now, doc.Until)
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

// paceUnknown is why the pace (now-h, now] cannot be continued, with the accounts it names: a plan
// or limit changed within it on an account forecast, or requests that draw on the view's window were
// served on one while no reading rose (flat). Only a request a later reading of a shown window within
// the pace could reflect counts: a line's reading is taken before its own request counts. A request
// Claude bills to extra usage draws on none.
func paceUnknown(members []*timelineMember, forecast []string, kind string, show, drawn []string, flat bool, now, h int64) (string, []string) {
	in := func(t int64) bool { return t > now-h && t <= now }
	var changed []string
	requests := false
	for _, m := range members {
		if !slices.Contains(forecast, m.id) {
			continue
		}
		read := int64(0)
		for _, e := range m.lines {
			if in(e.T) && slices.ContainsFunc(show, func(k string) bool { used, _ := core.KindReading(e, k); return used != nil && !m.absent[k] }) {
				read = max(read, e.T)
			}
		}
		moved := false
		for _, e := range m.lines {
			if in(e.T) {
				moved = moved || e.Plan != ""
				requests = requests || !e.Poll && e.T < read && e.Weight() > 0 && (kind == core.KindWeekly || core.ModelBucket(e.Model) == kind)
			}
		}
		for _, k := range drawn {
			if !m.absent[k] {
				moved = moved || slices.ContainsFunc(m.of(k).Points, func(p core.Point) bool { return p.Mark == core.MarkLimit && in(p.T) })
			}
		}
		if moved {
			changed = append(changed, m.id)
		}
	}
	switch {
	case len(changed) > 0:
		return unknownChanged, changed
	case flat && requests:
		return unknownFlat, nil
	}
	return "", nil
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
