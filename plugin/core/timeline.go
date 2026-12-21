package core

import (
	"math"
	"sort"
	"time"
)

// The timeline: an account's readings of one window kind over time, its provider's accounts
// pooled, how fast they were used over a pace (the burn rate), and that pace continued (the
// forecast): when no account is left to serve and when quota comes back. Everything is read from
// the usage log, so only windows supported by readingOf can contribute.

// What a series point is.
const (
	MarkBegin     = "begin"     // the first reading of a window
	MarkRead      = "read"      // the reading rose
	MarkRolled    = "rolled"    // the window's reset passed: the next one starts with nothing used
	MarkReset     = "reset"     // a reset in place that left at most resetDrop used: a reset asked for
	MarkLimit     = "limit"     // a reset in place that left more used: a changed limit
	MarkEstimated = "estimated" // a model's week before its first reading, spread over its requests
)

// Point is a reading the series keeps: the part of the window used from T on, its reset, and why
// it is kept. From is where its rise is spread from: the reading of its window before it, or for a
// window's first reading the window's start (the point before when earlier or not known).
type Point struct {
	T     int64
	Used  float64
	Reset int64
	Mark  string
	From  int64
}

// Stretch is a span of time in unix milliseconds.
type Stretch struct {
	From int64 `json:"from"`
	To   int64 `json:"to"`
}

// Series is one account's readings of one window kind, as the window rules take them.
type Series struct {
	ObservedAt int64 // Last actual reading, even if flat. Never a simulated reset.
	Points     []Point
	// Unread are the stretches longer than unwatched with no reading of the kind: the line there is
	// the last reading kept, not a known one. Each begins just after the reading before it, which was
	// read, and ends at the next reading or the end.
	Unread []Stretch
	// Estimated is where the points are spread over requests rather than read (see Estimate).
	Estimated *Stretch
}

// KindReading is a line's reading of a window kind: its used part and its reset, nil when the line
// reads none. A reset at or before 1970, such as a year-one time an old writer left, names none.
func KindReading(e LogEntry, kind string) (*float64, int64) {
	used, reset := kindReading(e, kind)
	return used, max(reset, 0)
}

func kindReading(e LogEntry, kind string) (*float64, int64) {
	switch kind {
	case KindWeekly:
		return e.Used7d, e.Reset7
	case KindFiveHour:
		return e.Used5h, e.Reset5
	}
	for _, x := range e.X {
		if x.Kind.Value() == kind {
			used := x.Used
			return &used, x.Reset
		}
	}
	return nil, 0
}

// KindPeriod is how long a window of the kind runs: 5 hours, else a week.
func KindPeriod(kind string) int64 {
	if kind == KindFiveHour {
		return FiveMs
	}
	return weekMs
}

// AccountSeries walks one account's lines, in time order, through the window rules (window.go) for
// one window kind, up to until: a reading is kept when it begins a window or rises, a fall is kept
// once it settles as a reset in place, and a window whose reset passed rolls to nothing used.
func AccountSeries(lines []LogEntry, account, kind string, until int64) Series {
	type reading struct {
		t, reset int64
		u        float64
		v        verdict
		decided  bool
	}
	readings := make([]reading, 0, len(lines))
	k := track[int]{emit: func(i int, v verdict) { readings[i].v, readings[i].decided = v, true }}
	period := KindPeriod(kind)
	var out Series
	last := int64(0)
	for _, e := range lines {
		if e.Account != account || e.T > until {
			continue
		}
		if e.Plan != "" {
			k.planChanged(e.T)
		}
		used, reset := KindReading(e, kind)
		if used == nil {
			continue
		}
		if last > 0 && e.T-last > unwatched {
			out.Unread = append(out.Unread, Stretch{From: last + 1, To: e.T})
		}
		last = max(last, e.T)
		w := k.w
		if reset > 0 {
			w = reset - period
		}
		readings = append(readings, reading{t: e.T, reset: reset, u: *used})
		k.add(e.sample(w, *used, reset), len(readings)-1)
	}
	out.ObservedAt = last
	if last > 0 && until-last > unwatched {
		out.Unread = append(out.Unread, Stretch{From: last + 1, To: until})
	}
	k.settle(until)
	// cur is the window in force's highest use, curReset its reset, seen when it was last read.
	cur, curReset, seen := -1.0, int64(0), int64(0)
	rolled := func(t int64) {
		if cur >= 0 && curReset > 0 && t >= curReset {
			out.Points = append(out.Points, Point{T: curReset, Mark: MarkRolled})
			cur, curReset, seen = 0, 0, curReset
		}
	}
	for _, r := range readings {
		if !r.decided || r.v == late {
			continue // a late reading, or a fall still waiting at the end
		}
		if r.v != begins && curReset > 0 {
			curReset = max(curReset, r.reset) // readings of one window name resets a moment apart
		}
		if r.reset > 0 && r.t >= max(r.reset, curReset) {
			continue // a reading of a window already ended
		}
		rolled(r.t)
		switch {
		case r.v == begins:
			cur, curReset = r.u, r.reset
			// Its use is spread from where the window began when the reading names it, as a 5-hour
			// window begun at its first use after a quiet night does; else from the point before.
			from := int64(0)
			if start := r.reset - period; r.reset > 0 && start < r.t {
				from = start
			}
			out.Points = append(out.Points, Point{T: r.t, Used: cur, Reset: curReset, Mark: MarkBegin, From: from})
		case r.v == restart && startsOverInPlace(time.UnixMilli(r.t), time.UnixMilli(curReset)):
			cur = r.u
			mark := MarkLimit
			if r.u <= resetDrop {
				mark = MarkReset
			}
			out.Points = append(out.Points, Point{T: r.t, Used: cur, Reset: curReset, Mark: mark})
		default:
			// A reading of the window in force, or a fall of one that ended: the next one's first reading.
			if curReset == 0 {
				curReset = r.reset
			}
			if r.u > cur || r.v == restart && r.u < cur {
				cur = r.u
				out.Points = append(out.Points, Point{T: r.t, Used: cur, Reset: curReset, Mark: MarkRead, From: seen})
			}
		}
		seen = r.t
	}
	rolled(until)
	return out
}

// Estimate fills a model's own week (kind) before its first reading, which a log written before
// such readings were kept lacks: the window in force began a week before its reset with nothing
// used, and its first reading's use is spread over the account's requests for that model between,
// by weight; with none, there is nothing to spread and the series begins at its first reading. Its
// ends are read; only the shape between is estimated. Earlier windows stay empty: without a reading
// to anchor them an estimate would rest on a rate that differs between accounts several times over.
// The lines are the log's whole from kept on; a window that began before kept may have been read in
// lines aged out since, so it is not estimated.
func Estimate(s Series, lines []LogEntry, account, kind string, kept int64) Series {
	if len(s.Points) == 0 || s.Points[0].Mark != MarkBegin || s.Points[0].Reset == 0 {
		return s
	}
	first := s.Points[0]
	start := first.Reset - KindPeriod(kind)
	if first.T <= start+unwatched || start < kept {
		return s
	}
	var requests []LogEntry
	total := 0.0
	for _, e := range lines {
		if e.Account == account && !e.Poll && e.T >= start && e.T < first.T && ModelBucket(e.Model) == kind {
			requests = append(requests, e)
			total += e.Weight()
		}
	}
	if total <= 0 {
		return s
	}
	points := []Point{{T: start, Reset: first.Reset, Mark: MarkEstimated}}
	sum := 0.0
	for _, e := range requests {
		if w := e.Weight(); w > 0 {
			sum += w
			points = append(points, Point{T: e.T, Used: first.Used * (sum / total), Reset: first.Reset, Mark: MarkEstimated})
		}
	}
	// The first reading goes on from the estimate: no new window begins there.
	s.Points = append(points, s.Points...)
	s.Points[len(points)].Mark = MarkRead
	s.Estimated = &Stretch{From: start, To: first.T}
	return s
}

// Least is an account's figure for a model with a week of its own: what is left of the account's
// week or of the model's week, whichever is less, as a pick judges it. It runs where both are known.
func Least(week, model Series) Series {
	if len(week.Points) == 0 || len(model.Points) == 0 {
		return Series{}
	}
	from := max(week.Points[0].T, model.Points[0].T)
	out := Series{ObservedAt: min(week.ObservedAt, model.ObservedAt)}
	i, j := 0, 0
	a, b := -1.0, -1.0
	fa, fb := int64(0), int64(0)
	for i < len(week.Points) || j < len(model.Points) {
		var t int64
		switch {
		case j >= len(model.Points) || i < len(week.Points) && week.Points[i].T <= model.Points[j].T:
			t = week.Points[i].T
		default:
			t = model.Points[j].T
		}
		// Its rises and falls are the lesser figure's, so a point says only whether it was estimated.
		mark := MarkRead
		for ; i < len(week.Points) && week.Points[i].T == t; i++ {
			a, fa = week.Points[i].Used, week.Points[i].From
		}
		for ; j < len(model.Points) && model.Points[j].T == t; j++ {
			b, fb = model.Points[j].Used, model.Points[j].From
			if model.Points[j].Mark == MarkEstimated {
				mark = MarkEstimated
			}
		}
		if t < from || a < 0 || b < 0 {
			continue
		}
		used, from := a, fa
		if b > a {
			used, from = b, fb
		}
		if n := len(out.Points); n > 0 && out.Points[n-1].Used == used {
			continue
		}
		out.Points = append(out.Points, Point{T: t, Used: used, Mark: mark, From: from})
	}
	out.Unread = model.Unread
	out.Estimated = model.Estimated
	return out
}

// Burn is how much of one account's window the series used within (now-h, now]: each rise spread
// evenly since its point's From (the reading before it, or for a window's first reading the
// window's start). A fall (a reset in place, a rolled window) is not use.
func Burn(s Series, now, h int64) float64 {
	total := 0.0
	for i, p := range s.Points {
		if i == 0 || p.Mark == MarkRolled || p.Mark == MarkReset || p.Mark == MarkLimit {
			continue
		}
		prev := s.Points[i-1]
		rise := p.Used - prev.Used
		if p.Mark == MarkBegin {
			rise = p.Used // a new window, from nothing used
		}
		start := max(prev.T, p.From)
		if rise <= 0 || p.T <= start {
			continue
		}
		lo, hi := max(start, now-h), min(p.T, now)
		if hi > lo {
			total += rise * float64(hi-lo) / float64(p.T-start)
		}
	}
	return total
}

// Member is one account of a pooled series: its series and until when it counts (now while the
// proxy holds it, else its last reading).
type Member struct {
	Series Series
	Until  int64
}

// PoolPoint is the pooled figure from T on: what the accounts that count then have left, added,
// in parts of one account's window, and how many count.
type PoolPoint struct {
	T        int64
	Left     float64
	Capacity int
}

// Pooled adds the members' figures from from on: an account counts from its first point until its
// Until (through until when it is held that long), with its last point kept between readings, so the
// capacity steps as accounts come and go.
func Pooled(members []Member, from, until int64) []PoolPoint {
	var times []int64
	for _, m := range members {
		for _, p := range m.Series.Points {
			times = append(times, max(p.T, from))
		}
		if m.Until < until {
			times = append(times, m.Until)
		}
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	at := make([]int, len(members)) // each member's next point
	used := make([]float64, len(members))
	var out []PoolPoint
	for n, t := range times {
		if n > 0 && times[n-1] == t || t > until {
			continue
		}
		left, capacity := 0.0, 0
		for i, m := range members {
			for at[i] < len(m.Series.Points) && m.Series.Points[at[i]].T <= t {
				used[i] = m.Series.Points[at[i]].Used
				at[i]++
			}
			if at[i] > 0 && (t < m.Until || m.Until >= until) {
				left += 1 - used[i]
				capacity++
			}
		}
		if n := len(out); n > 0 && out[n-1].Left == left && out[n-1].Capacity == capacity {
			continue
		}
		out = append(out, PoolPoint{T: t, Left: left, Capacity: capacity})
	}
	return out
}

// UnreadStretch is a stretch in which Read of the Of accounts that counted were read.
type UnreadStretch struct {
	Stretch
	Read int `json:"read"`
	Of   int `json:"of"`
}

// PooledUnread is where some of the accounts that counted went unread, each stretch with how many
// were read; a stretch of the same count runs on.
func PooledUnread(members []Member, from, until int64) []UnreadStretch {
	var edges []int64
	for _, m := range members {
		for _, u := range m.Series.Unread {
			edges = append(edges, max(u.From, from), max(u.To, from))
		}
		if len(m.Series.Points) > 0 {
			edges = append(edges, max(m.Series.Points[0].T, from))
		}
		edges = append(edges, m.Until)
	}
	edges = append(edges, from, until)
	sort.Slice(edges, func(i, j int) bool { return edges[i] < edges[j] })
	var out []UnreadStretch
	for n := 0; n+1 < len(edges); n++ {
		lo, hi := edges[n], edges[n+1]
		if lo >= hi || lo < from || hi > until {
			continue
		}
		read, of := 0, 0
		for _, m := range members {
			if len(m.Series.Points) == 0 || m.Series.Points[0].T > lo || lo >= m.Until {
				continue
			}
			of++
			read++
			for _, u := range m.Series.Unread {
				if u.From <= lo && hi <= u.To {
					read--
					break
				}
			}
		}
		if read == of {
			continue
		}
		if k := len(out); k > 0 && out[k-1].To == lo && out[k-1].Read == read && out[k-1].Of == of {
			out[k-1].To = hi
			continue
		}
		out = append(out, UnreadStretch{Stretch: Stretch{From: lo, To: hi}, Read: read, Of: of})
	}
	return out
}

// Stock is what an account has left of one window in a forecast.
type Stock struct {
	Left   float64
	Reset  int64 // 0: the window does not run; it starts at the next use
	Period int64
	Fixed  bool // it runs on a fixed schedule (a week): the next reset is a period after the last
}

// StockOf is what a series has left now of a window of its kind: its last point, and the reset
// it last named; a window whose reset passed is full, a week then rolling on by whole weeks, a
// 5-hour window not running until its next use. Nil for a series with no point.
func StockOf(s Series, kind string, now int64) *Stock {
	if len(s.Points) == 0 {
		return nil
	}
	st := &Stock{Left: 1 - s.Points[len(s.Points)-1].Used, Period: KindPeriod(kind), Fixed: kind != KindFiveHour}
	for i := len(s.Points) - 1; i >= 0 && st.Reset == 0; i-- {
		st.Reset = s.Points[i].Reset
	}
	if st.Reset > 0 && st.Reset <= now {
		st.Left = 1
		if !st.Fixed {
			st.Reset = 0
		}
		for st.Reset > 0 && st.Reset <= now {
			st.Reset += st.Period
		}
	}
	return st
}

// Account is one account in a forecast: a stock per window kind.
type Account struct {
	ID     string
	Stocks map[string]*Stock
}

// FuturePoint is a forecast figure: the pooled left at T, and each account's, in the order given.
type FuturePoint struct {
	T        int64
	Left     float64
	Accounts []float64
}

// Outage is when a forecast's pool stops serving and when it serves again, each 0 when it does not
// come before the forecast's end. EmptyAt is when no account can serve first and BackAt when one
// can again after that: a refill that leaves every account short of another window does not bring
// the pool back. WeekEmptyAt is when the week runs out, the pooled figure first reaching nothing,
// which a used-up 5-hour window can leave well after EmptyAt, and WeekBackAt when an account can
// serve again after that.
type Outage struct {
	EmptyAt     int64 `json:"empty_at,omitempty"`
	BackAt      int64 `json:"back_at,omitempty"`
	WeekEmptyAt int64 `json:"week_empty_at,omitempty"`
	WeekBackAt  int64 `json:"week_back_at,omitempty"`
}

// Forecast continues a pace from now until: the accounts are used, at rate (by window kind, the
// part of one account's window per millisecond), soonest rankKind reset first among accounts
// with quota in every tracked window. Live picks can see limits outside the log. A window
// refills at its reset, a week a period later each time, a 5-hour window at the first use after
// it ended. It returns the pooled figure over show (each account's least of those kinds), and when
// the pool stops serving and serves again.
func Forecast(accounts []Account, rate map[string]float64, rankKind string, show []string, now, until int64) (points []FuturePoint, at Outage) {
	accts := make([]Account, len(accounts))
	for i, a := range accounts {
		accts[i] = Account{ID: a.ID, Stocks: map[string]*Stock{}}
		for k, s := range a.Stocks {
			copied := *s
			accts[i].Stocks[k] = &copied
		}
	}
	snapshot := func(t int64) {
		p := FuturePoint{T: t, Accounts: make([]float64, len(accts))}
		for i, a := range accts {
			least := 1.0
			for _, k := range show {
				if s := a.Stocks[k]; s != nil {
					least = min(least, s.Left)
				}
			}
			p.Accounts[i] = least
			p.Left += least
		}
		if n := len(points); n > 0 && points[n-1].T == t && points[n-1].Left == p.Left {
			return
		}
		points = append(points, p)
	}
	key := func(a *Account) int64 {
		s := a.Stocks[rankKind]
		if s == nil {
			s = a.Stocks[KindWeekly] // an account without the model's own week goes by its week
		}
		if s != nil && s.Reset > 0 {
			return s.Reset
		}
		return math.MaxInt64 // a window that names no reset comes after every one that does
	}
	t := now
	snapshot(t)
	// Each step reaches a reset or uses up a window, so steps are bounded by the resets ahead.
	for steps := 0; t < until && steps < 100_000; steps++ {
		for _, a := range accts {
			for _, s := range a.Stocks {
				if s.Reset > 0 && s.Reset <= t {
					s.Left = 1
					if s.Fixed && s.Period > 0 {
						for s.Reset <= t {
							s.Reset += s.Period
						}
					} else {
						s.Reset = 0
					}
				}
			}
		}
		snapshot(t)
		var serving *Account
		for i := range accts {
			a := &accts[i]
			can := true
			for _, s := range a.Stocks {
				can = can && s.Left > 1e-9
			}
			if can && (serving == nil || key(a) < key(serving) || key(a) == key(serving) && a.ID < serving.ID) {
				serving = a
			}
		}
		next := until
		for _, a := range accts {
			for _, s := range a.Stocks {
				if s.Reset > t && s.Reset < next {
					next = s.Reset
				}
			}
		}
		if serving == nil {
			if at.EmptyAt == 0 {
				at.EmptyAt = t
			}
			if at.WeekEmptyAt == 0 && points[len(points)-1].Left <= 1e-9 {
				at.WeekEmptyAt = t
			}
			t = next
			snapshot(t)
			continue
		}
		if at.EmptyAt > 0 && at.BackAt == 0 {
			at.BackAt = t
		}
		if at.WeekEmptyAt > 0 && at.WeekBackAt == 0 {
			at.WeekBackAt = t
		}
		for k, s := range serving.Stocks {
			if r := rate[k]; r > 0 {
				if d := s.Left / r; d < float64(next-t) {
					next = t + int64(math.Ceil(d-1e-6)) // to the millisecond, past float error
				}
			}
		}
		if next <= t {
			next = t + 1
		}
		dt := float64(next - t)
		for k, s := range serving.Stocks {
			if r := rate[k]; r > 0 {
				if s.Reset == 0 {
					s.Reset = t + s.Period // it starts running at this use
				}
				if s.Left = max(0, s.Left-r*dt); s.Left < 1e-9 {
					s.Left = 0
				}
			}
		}
		t = next
		snapshot(t)
	}
	return points, at
}

// Thin keeps at most four points of each of n equal stretches of [from, to]: the first, the
// lowest, the highest and the last, so a line drawn through them keeps every rise and fall a
// chart that wide can show.
func Thin[P any](points []P, at func(P) int64, value func(P) float64, from, to int64, n int) []P {
	if len(points) <= 4*n || to <= from {
		return points
	}
	width := float64(to-from) / float64(n)
	bucket := func(p P) int { return int(float64(at(p)-from) / width) }
	var out []P
	for i := 0; i < len(points); {
		j := i
		for j < len(points) && bucket(points[j]) == bucket(points[i]) {
			j++
		}
		lo, hi := i, i
		for k := i; k < j; k++ {
			if value(points[k]) < value(points[lo]) {
				lo = k
			}
			if value(points[k]) > value(points[hi]) {
				hi = k
			}
		}
		picked := []int{i, lo, hi, j - 1}
		sort.Ints(picked)
		for k, idx := range picked {
			if k == 0 || idx != picked[k-1] {
				out = append(out, points[idx])
			}
		}
		i = j
	}
	return out
}
