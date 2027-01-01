package core

import (
	"maps"
	"slices"
	"strings"
	"time"
)

// A quota window's readings come from two sources that trail each other, the response headers and
// the usage endpoint, so one set of rules decides which reading tells what a window has used, for
// the live state and for the usage report alike:
//
//   - a reading names its window by when it resets; one naming an earlier window is a late one;
//   - within a window use only grows: the highest accepted reading stands, and
//     a reading older than one already taken says nothing newer (a long request's headers, timed
//     when it was sent, can arrive after a poll);
//   - a later reset begins the next window;
//   - a fall larger than resetDrop can be a reset in place or a late reading (50, 40, 50).
//     Readings in between wait for that decision. After a start-over, those nearer the old
//     highest are late readings of the window before (26, 0, 26, 0);
//   - during planChange, even a smaller fall can start the window over.
//
// Only the same method can confirm a fall early. If the fall named a reset, the confirmation
// must also name one. For cooldown evidence, see confirmedReset for the same window and
// checkMovedReset when a later reset has already replaced the old reading.

// lateReading is how far readings trail each other: the usage endpoint and the response headers by
// seconds, a reading in flight across a reset by a request's length.
const lateReading = 5 * 60 * 1000

// confirmAfter is how long after a fall a reading that agrees with it takes it at once: two
// readings that far apart are no late reading.
const confirmAfter = 60 * 1000

// planChange is how long after a plan change a fall of any size counts as a start-over.
const planChange = 60 * 60 * 1000

// verdict is what a reading tells of its window.
type verdict int

const (
	counts  verdict = iota // a reading of the current window
	begins                 // the first reading, or one naming a later reset: the next window
	restart                // a fall that settled: the window starts over here
	late                   // of an earlier window, or of the window before a start-over
)

// sample is one reading as the rules see it: when it was read, its window's key (a reset, or a
// start placed on the schedule; later windows have larger keys), and the part used.
type sample struct {
	t, w     int64
	u        float64
	poll     bool
	hasReset bool
}

// track applies the rules to one window kind of one account, reading by reading, and tells each
// reading's verdict to emit, a fall's once it is decided.
type track[T any] struct {
	emit    func(T, verdict)
	started bool
	w       int64   // the current window's key
	peak    float64 // its highest reading since it began
	last    int64   // when its latest reading taken was read
	planAt  int64   // when the plan last changed
	until   int64   // after a start-over, until when the window before may still be read
	mid     float64 // and above what a reading is nearer that window's highest than the fall
	fall    *fall[T]
}

// fall is a fall waiting for the readings after it.
type fall[T any] struct {
	s        sample
	tag      T
	peak     float64 // the window's highest before it
	last     float64 // the latest reading of the window read since
	lastT    int64   // when that was read
	seen     bool    // one came
	held     []held[T]
	conflict bool
}

type held[T any] struct {
	s   sample
	tag T
}

func (k *track[T]) earlierWindow(key int64) bool {
	return key < k.w-WindowJitter
}

// add takes the next reading in the order they were read.
func (k *track[T]) add(s sample, tag T) bool {
	if k.fall != nil && s.t-k.fall.s.t > lateReading {
		k.decide()
	}
	switch {
	case !k.started:
		k.started, k.w, k.peak, k.last = true, s.w, s.u, s.t
		k.emit(tag, begins)
	case k.earlierWindow(s.w):
		if k.fall != nil {
			k.fall.conflict = true
		}
		k.emit(tag, late)
		return false
	case s.w > k.w+WindowJitter:
		if k.fall != nil {
			k.fall.conflict = true
			k.decide() // its window ended; what came before decides it
		}
		k.w, k.peak, k.until, k.last = s.w, s.u, 0, s.t
		k.emit(tag, begins)
	case k.fall != nil:
		// Only what was read after the fall tells where it settled.
		f := k.fall
		if s.t >= f.s.t && s.t >= f.lastT {
			f.last, f.lastT, f.seen = s.u, s.t, true
		}
		f.held = append(f.held, held[T]{s, tag})
		if s.poll == f.s.poll && (!f.s.hasReset || s.hasReset) &&
			s.t == f.lastT && s.t-f.s.t >= confirmAfter && s.u <= (f.peak+f.s.u)/2 {
			k.decide() // a reading a minute on agrees: no late reading trails that far
		}
	default:
		return k.same(s, tag)
	}
	return true
}

// same takes a reading of the current window with no fall waiting.
func (k *track[T]) same(s sample, tag T) bool {
	drop := resetDrop
	if k.planAt > 0 && s.t >= k.planAt && s.t-k.planAt <= planChange {
		drop = 0
	}
	switch {
	case s.t <= k.until && s.u > k.mid, s.u < k.peak-drop && s.t < k.last:
		k.emit(tag, late)
		return false
	case s.u < k.peak-drop:
		k.fall = &fall[T]{s: s, tag: tag, peak: k.peak}
	default:
		k.peak, k.last = max(k.peak, s.u), max(k.last, s.t)
		k.emit(tag, counts)
	}
	return true
}

// decide settles the waiting fall, then takes the readings that waited behind it.
func (k *track[T]) decide() {
	f := k.fall
	mid := (f.peak + f.s.u) / 2
	if !f.seen || f.last <= mid {
		k.peak, k.until, k.mid, k.last = f.s.u, f.s.t+lateReading, mid, f.s.t
		k.emit(f.tag, restart)
	} else {
		k.emit(f.tag, counts)
	}
	k.fall = nil
	for _, h := range f.held {
		k.add(h.s, h.tag)
	}
}

// settle decides a fall that has waited lateReading by now.
func (k *track[T]) settle(now int64) {
	if k.fall != nil && now-k.fall.s.t > lateReading {
		k.decide()
	}
}

// planChanged notes when the plan changed.
func (k *track[T]) planChanged(t int64) {
	k.planAt = t
}

func (c *Cred) latest(kind string) time.Time {
	if k := c.tracks[kind]; k != nil && k.fall != nil {
		if held := k.fall.held; len(held) > 0 {
			return held[len(held)-1].tag.ObservedAt
		}
		return k.fall.tag.ObservedAt
	}
	return c.Windows[kind].ObservedAt
}

// placeSlot makes room for a reading of one slot. Preserve a sibling at the same
// duration and reject delayed readings before retiring an obsolete duration. alone is whether
// the answer did not tell of both slots, as headers need not.
func (c *Cred) placeSlot(w *Window, alone bool) bool {
	for kind, old := range c.Windows {
		if old.Slot == w.Slot && old.Family == w.Family && c.latest(kind).After(w.ObservedAt) {
			return false
		}
	}
	if alone {
		if other, ok := c.Windows[w.Kind]; ok && other.Slot != "" && other.Slot != w.Slot {
			if c.latest(other.Kind).After(w.ObservedAt) {
				return false
			}
			if w.Slot == "secondary" {
				w.Kind += "#secondary"
			} else {
				delete(c.Windows, other.Kind)
				delete(c.tracks, other.Kind)
				other.Kind += "#secondary"
				c.Windows[other.Kind] = other
			}
		}
	}
	for kind, old := range c.Windows {
		if old.Slot == w.Slot && old.Family == w.Family && kind != w.Kind {
			delete(c.Windows, kind)
			delete(c.tracks, kind)
		}
	}
	return true
}

// limitWord is the latest word on a limit: when an answer told of it, or should have, and what. A
// reading that only ages is not lost.
type limitWord struct {
	At   time.Time `json:"at"`
	Word string    `json:"word"`
}

const (
	limitRead = "read"
	limitNone = "none" // the account has no such limit
	limitLost = "lost" // told of illegibly, or left out where it should be named
)

// wordKeys are the limits words are kept of: the shared Codex slots, and the Claude windows a model
// can draw on.
var wordKeys = map[string][]string{
	"codex":  {"primary", "secondary"},
	"claude": append([]string{"7d_fable"}, claudeKeyedKinds...),
}

// wordKey is the limit a window reads, as wordKeys names it; "" for a named Codex limit.
func (w Window) wordKey() string {
	switch {
	case w.Family != "":
		return ""
	case w.Slot != "":
		return w.Slot
	}
	return w.Kind
}

// noteWord takes an answer's word on a limit, unless a newer one was taken.
func (c *Cred) noteWord(key string, at time.Time, word string) {
	if !slices.Contains(wordKeys[c.Provider], key) || at.Before(c.words[key].At) {
		return
	}
	if c.words == nil {
		c.words = map[string]limitWord{}
	}
	c.words[key] = limitWord{At: at, Word: word}
}

// noteAnswer takes a usage answer's word on each limit words are kept of. One it should have named
// and left out is lost, except a Codex slot an answer ruled out before; an answer unreadable as a
// whole rules nothing out, and loses what it told of illegibly or the account holds a figure of.
func (c *Cred) noteAnswer(coverage *pollCoverage, readable bool, at time.Time) {
	for _, key := range wordKeys[c.Provider] {
		word := coverage.word(key)
		switch {
		case word == limitLost:
		case !readable:
			for _, w := range c.Windows {
				if w.wordKey() == key {
					c.noteWord(key, at, limitLost)
				}
			}
			continue
		case word == "":
			if !coverage.lost(Window{Kind: key}) || c.Provider == "codex" && c.words[key].Word == limitNone {
				continue
			}
			word = limitLost
		}
		c.noteWord(key, at, word)
	}
}

// joinWords takes the words on another sign-in of the account; of two at once, the loss, then the
// absence.
func (c *Cred) joinWords(other *Cred) {
	for key, l := range other.words {
		if held := c.words[key]; !l.At.Equal(held.At) || l.Word == limitLost || held.Word != limitLost && l.Word == limitNone {
			c.noteWord(key, l.At, l.Word)
		}
	}
}

func (c *Cred) lost(key string) bool {
	return c.words[key].Word == limitLost
}

// absent tells whether the account is known to have no limit of a kind.
func (c *Cred) absent(kind string) bool {
	return c.ruledOut[kind] && !c.mayHave(kind)
}

// absences lists the kinds the account is known to have no limit of.
func (c *Cred) absences() []string {
	kinds := []string{}
	for kind := range c.ruledOut {
		if c.absent(kind) {
			kinds = append(kinds, kind)
		}
	}
	slices.Sort(kinds)
	return kinds
}

// mayHave tells whether the newest word on a limit overrules an answer that ruled its kind out: it
// was read or lost since. A Codex slot takes any length, so a lost one can be of any shared kind.
func (c *Cred) mayHave(kind string) bool {
	if c.Provider == "codex" {
		return !strings.Contains(kind, "@") && (c.lost("primary") || c.lost("secondary"))
	}
	return c.words[kind].Word == limitRead || c.lost(kind)
}

// among tells whether readings hold one of the same limit: the same slot of a Codex family,
// whatever its length, or the same Claude kind.
func (w Window) among(readings []Window) bool {
	return slices.ContainsFunc(readings, func(r Window) bool {
		return r.Slot == w.Slot && r.Family == w.Family && (r.Slot != "" || r.Kind == w.Kind)
	})
}

func (w Window) hasReportedReset() bool {
	return !w.ResetAt.IsZero() && !w.ResetInherited
}

// observe applies one reading to the account's window of its kind by the window rules.
func (c *Cred) observe(w Window) bool {
	old, ok := c.Windows[w.Kind]
	if ok && w.ObservedAt.Before(c.latest(w.Kind)) {
		return false
	}
	if ok && (old.Stale || old.Slot != w.Slot || old.Family != w.Family || old.DurationSeconds != w.DurationSeconds) {
		delete(c.Windows, w.Kind)
		delete(c.tracks, w.Kind)
		ok = false
	}
	k := c.tracks[w.Kind]
	if k == nil {
		k = c.trackOf(w.Kind)
	}
	// As after a same-date restart, reject a trailing high for five minutes.
	// The date may keep advancing, so the window key alone cannot carry this guard.
	if f := old.Moved; ok && f != nil && f.Settled {
		if w.ObservedAt.Sub(f.At) <= lateReading*time.Millisecond {
			if w.Remaining < f.Mid {
				c.apply(w, late)
				return false
			}
			w.Moved = f
		}
		old.Moved = nil
	}
	key := w.ResetAt.UnixMilli()
	if w.ResetAt.IsZero() {
		key = k.w // a reading that does not say its reset counts in the current window
	}
	moved := k.started && key > k.w+WindowJitter && (k.fall == nil || k.fall.s.hasReset)
	undated := k.fall == nil && w.ResetAt.IsZero()
	accepted := k.add(sample{t: w.ObservedAt.UnixMilli(), w: key, u: 1 - w.Remaining,
		poll: w.Source == "poll", hasReset: w.hasReportedReset()}, w)
	if accepted && ok && w.Moved == nil && (moved || undated || old.Moved != nil) {
		current := c.Windows[w.Kind]
		current.Moved = c.checkMovedReset(old, w)
		c.Windows[w.Kind] = current
	}
	return accepted
}

// trackOf starts the rules for a window kind from the reading in force, kept across a restart.
func (c *Cred) trackOf(kind string) *track[Window] {
	k := &track[Window]{emit: c.apply}
	if !c.planAt.IsZero() {
		k.planAt = c.planAt.UnixMilli()
	}
	if old, ok := c.Windows[kind]; ok {
		k.started, k.w, k.peak, k.last = true, old.ResetAt.UnixMilli(), 1-old.Remaining, old.ObservedAt.UnixMilli()
	}
	if c.tracks == nil {
		c.tracks = map[string]*track[Window]{}
	}
	c.tracks[kind] = k
	return k
}

func (w Window) highReset(source string) time.Time {
	if w.ObservedAt.IsZero() || source == "" {
		return time.Time{}
	}
	if w.Source == source && w.hasReportedReset() {
		return w.ResetAt
	}
	switch source {
	case "poll":
		return w.PollHighReset
	case "header":
		return w.HeaderHighReset
	}
	return time.Time{}
}

// A later reset immediately replaces the high in the Ledger. Keep just the evidence
// needed to confirm the fall across polls and restarts, until the original deadline.
type movedReset struct {
	At            time.Time `json:"at"`
	Deadline      time.Time `json:"deadline"`
	Reset         time.Time `json:"reset"`
	Source        string    `json:"source"`
	Mid           float64   `json:"mid"`
	HighRemaining float64   `json:"high_remaining,omitempty"`
	Settled       bool      `json:"settled,omitempty"`
}

type confirmedRefill struct {
	Window
	mid float64
}

// A cooldown comparison needs the high and the fall from the same method.
// Allow for rounding when subtracting used shares from one at the five-point boundary.
func fallHighReset(old, w Window) time.Time {
	if old.Stale || w.Stale || !w.ObservedAt.After(old.ObservedAt) ||
		w.Remaining-old.Remaining <= resetDrop+1e-15 {
		return time.Time{}
	}
	return old.highReset(w.Source)
}

func resetRounding(reset time.Time) time.Duration {
	const step = 10 * time.Minute
	if reset.Sub(reset.Round(step)).Abs() <= 2*time.Second {
		return step
	}
	return 0
}

// An unused window can keep reporting a full period from the time of each read.
func (f *movedReset) matchesReset(w Window) bool {
	const jitter = WindowJitter * time.Millisecond
	drift := w.ResetAt.Sub(f.Reset)
	return drift >= -jitter && drift <= w.ObservedAt.Sub(f.At)+jitter+resetRounding(w.ResetAt)
}

func (c *Cred) checkMovedReset(old, w Window) *movedReset {
	const jitter = WindowJitter * time.Millisecond
	if fall := c.resetInPlace; fall != nil && fall.Kind == w.Kind && fall.Moved == nil &&
		w.ObservedAt.Before(fall.ResetAt) && w.Remaining >= fall.mid {
		return nil
	}
	if f := old.Moved; f != nil {
		if w.Stale || w.Remaining < f.Mid || !w.ObservedAt.Before(f.Deadline) {
			return nil
		}
		if f.Reset.IsZero() {
			if w.Source != f.Source || !w.hasReportedReset() {
				return f
			}
			if w.ResetAt.Sub(f.Deadline) <= jitter {
				return nil
			}
			old = Window{Remaining: f.HighRemaining, Source: f.Source, ObservedAt: f.At, ResetAt: f.Deadline}
		} else {
			if w.hasReportedReset() && !f.matchesReset(w) {
				return nil
			}
			if w.Source != f.Source || !w.hasReportedReset() || w.ObservedAt.Sub(f.At) < confirmAfter*time.Millisecond {
				return f
			}
			c.confirmMoved(w, f)
			guard := *f
			guard.Settled = true
			return &guard
		}
	}
	high := fallHighReset(old, w)
	if high.IsZero() || high.Sub(old.ResetAt).Abs() > jitter {
		return nil
	}
	deadline := old.ResetAt
	if high.Before(deadline) {
		deadline = high
	}
	if !w.ObservedAt.Before(deadline) {
		return nil
	}
	mid := (w.Remaining + old.Remaining) / 2
	if w.ResetAt.IsZero() {
		return &movedReset{At: old.ObservedAt, Deadline: deadline, Source: w.Source, Mid: mid, HighRemaining: old.Remaining}
	}
	if !w.hasReportedReset() {
		return nil
	}
	// The new period must actually have started since the high. A correction
	// to the old date alone does not establish a restart.
	period := time.Duration(w.DurationSeconds) * time.Second
	if period == 0 {
		period = time.Duration(KindPeriod(w.Kind)) * time.Millisecond
	}
	start := w.ResetAt.Add(-period)
	earliest := old.ObservedAt.Add(-jitter - resetRounding(w.ResetAt))
	if start.Before(earliest) || start.After(w.ObservedAt.Add(jitter)) {
		return nil
	}
	return &movedReset{At: w.ObservedAt, Deadline: deadline, Reset: w.ResetAt, Source: w.Source, Mid: mid}
}

func (c *Cred) confirmMoved(w Window, f *movedReset) {
	c.startedOver = f.At
	w.ObservedAt, w.Moved = f.At, f
	c.resetInPlace = &confirmedRefill{w, f.Mid}
	// An agreeing reading may itself have started a smaller, overlapping fall.
	if k := c.tracks[w.Kind]; k.fall != nil {
		k.fall.conflict = true
	}
}

func confirmedReset(old Window, f *fall[Window]) *confirmedRefill {
	w := f.tag
	highReset := fallHighReset(old, w)
	if f.conflict || !w.hasReportedReset() || highReset.IsZero() {
		return nil
	}
	earliest := min(old.ResetAt.UnixMilli(), highReset.UnixMilli(), w.ResetAt.UnixMilli())
	latest := max(old.ResetAt.UnixMilli(), highReset.UnixMilli(), w.ResetAt.UnixMilli())
	for _, h := range f.held {
		if h.s.u > (f.peak+f.s.u)/2 {
			return nil
		}
		if !h.s.hasReset {
			continue
		}
		reset := h.tag.ResetAt.UnixMilli()
		earliest, latest = min(earliest, reset), max(latest, reset)
	}
	if max(f.s.t, f.lastT) >= earliest || latest-earliest > WindowJitter {
		return nil
	}
	w.ResetAt = time.UnixMilli(earliest)
	return &confirmedRefill{w, (w.Remaining + old.Remaining) / 2}
}

// apply takes a reading's verdict into the window in force.
func (c *Cred) apply(w Window, v verdict) {
	switch v {
	case begins, restart:
		if v == restart {
			c.startedOver = w.ObservedAt
			old := c.Windows[w.Kind]
			if fall := confirmedReset(old, c.tracks[w.Kind].fall); fall != nil {
				c.resetInPlace = fall
			}
		}
	case counts:
		if old, ok := c.Windows[w.Kind]; ok {
			if old.Remaining < w.Remaining {
				w.Remaining, w.Source, w.ResetInherited = old.Remaining, old.Source, true
			}
			if w.ResetAt.IsZero() && w.ObservedAt.Before(old.ResetAt) {
				w.ResetAt, w.ResetInherited = old.ResetAt, true
			}
			if w.Remaining == old.Remaining && w.ObservedAt.Before(old.ResetAt) {
				if w.ResetInherited && w.ResetAt.Equal(old.highReset(w.Source)) {
					w.ResetInherited = false
				}
				if w.highReset("poll").IsZero() {
					w.PollHighReset = old.highReset("poll")
				}
				if w.highReset("header").IsZero() {
					w.HeaderHighReset = old.highReset("header")
				}
			}
		}
	default:
		if old := c.Windows[w.Kind]; old.Moved != nil && old.Moved.Reset.IsZero() && w.Remaining < old.Moved.Mid &&
			(!w.hasReportedReset() || !c.tracks[w.Kind].earlierWindow(w.ResetAt.UnixMilli())) {
			old.Moved = nil
			c.Windows[w.Kind] = old
		}
		if fall := c.resetInPlace; fall != nil && fall.Kind == w.Kind {
			if fall.Moved != nil && w.hasReportedReset() && c.tracks[w.Kind].earlierWindow(w.ResetAt.UnixMilli()) {
				return
			}
			c.resetInPlace = nil
		}
		return
	}
	if f := c.Windows[w.Kind].Moved; f != nil && f.Reset.IsZero() && w.Moved == nil {
		w.Moved = f
	}
	c.Windows[w.Kind] = w
	delete(c.ruledOut, w.Kind)
}

// settle decides a fall of a window kind that has waited long enough by now.
func (c *Cred) settle(kind string, now time.Time) {
	if k := c.tracks[kind]; k != nil {
		k.settle(now.UnixMilli())
		w := c.Windows[kind]
		if f := w.Moved; f != nil && f.Reset.IsZero() {
			if !now.Before(f.Deadline) {
				w.Moved = nil
				c.Windows[kind] = w
			}
		} else if f != nil && now.Sub(f.At) > lateReading*time.Millisecond {
			w.Moved = nil
			c.Windows[kind] = w
			if !f.Settled && !w.Stale && now.Before(f.Deadline) {
				c.confirmMoved(w, f)
			}
		}
	}
}

// at is a window kind as settle would leave it by now, without deciding anything: a fall that has
// waited long enough is decided on a copy, so a read changes nothing (a preview, docs/adr/0007).
func (c *Cred) at(kind string, now time.Time) (Window, bool) {
	w, ok, _ := c.settledAt(kind, now)
	return w, ok
}

// settledAt is at, and whether a fall still waits then: the figure in force stands, but the window
// may be gone. The readings held behind a fall that is decided can start another.
func (c *Cred) settledAt(kind string, now time.Time) (w Window, ok, waits bool) {
	k := c.tracks[kind]
	if k == nil || k.fall == nil || now.UnixMilli()-k.fall.s.t <= lateReading {
		w, ok = c.Windows[kind]
		return w, ok, k != nil && k.fall != nil
	}
	copied := &Cred{Windows: maps.Clone(c.Windows), ruledOut: maps.Clone(c.ruledOut)}
	if copied.Windows == nil {
		copied.Windows = map[string]Window{}
	}
	t, f := *k, *k.fall
	f.held = slices.Clone(f.held)
	t.fall, t.emit = &f, copied.apply
	copied.tracks = map[string]*track[Window]{kind: &t}
	t.settle(now.UnixMilli())
	w, ok = copied.Windows[kind]
	return w, ok, t.fall != nil
}

// waiting is the fall in place of a window kind that waits for the readings after it, if one does.
func (c *Cred) waiting(kind string) (Window, bool) {
	if k := c.tracks[kind]; k != nil && k.fall != nil && c.inPlace(k.fall.tag) {
		return k.fall.tag, true
	}
	return Window{}, false
}

// inPlace tells whether a reading was read before the reset of the window in force of its kind: a
// fall then starts that window over in place, where a fall read at or after it, naming no reset, is
// the window ending.
func (c *Cred) inPlace(w Window) bool {
	old, ok := c.Windows[w.Kind]
	return ok && startsOverInPlace(w.ObservedAt, old.ResetAt)
}

// startsOverInPlace tells whether a fall read at t starts over in place a window that resets at
// reset: one read at or after it, or with no reset known, is the window ending.
func startsOverInPlace(t, reset time.Time) bool {
	return t.Before(reset)
}

// A plan change invalidates outstanding confirmation and starts a new
// measurement history. Retain the last figures as stale until replaced, except one
// read after the change, which a late answer can tell of.
func (c *Cred) planChanged(at time.Time) {
	c.planAt = at
	c.tracks = nil
	c.resetInPlace = nil
	c.ruledOut, c.coverage = nil, nil
	c.creditsStale = true
	for kind, w := range c.Windows {
		w.Moved = nil
		w.Stale = w.Stale || !w.ObservedAt.After(at)
		c.Windows[kind] = w
	}
}

// absentAfter takes from a usage answer asked for at at what it says of the limits it gave no
// figure for: that the account has none, or nothing where it should have told. It cannot take
// back a newer reading.
func (c *Cred) absentAfter(windows []Window, at time.Time) {
	named := map[string]bool{}
	for _, w := range windows {
		named[w.Kind] = true
	}
	kinds := []string{KindFiveHour, KindWeekly}
	if c.Provider == "claude" {
		kinds = append(append([]string(nil), claudeKeyedKinds...), "7d_fable")
	}
	c.ruledOut = make(map[string]bool)
	for kind, w := range c.Windows {
		if !w.among(windows) && !c.latest(kind).After(at) && c.coverage.covers(w) {
			delete(c.Windows, kind)
			delete(c.tracks, kind)
			c.ruledOut[kind] = true
		}
	}
	c.invalidate(at, func(w Window) bool { return !w.among(windows) && c.coverage.lost(w) })
	for _, kind := range kinds {
		if _, held := c.Windows[kind]; !held && !named[kind] && c.coverage.covers(Window{Kind: kind}) {
			c.ruledOut[kind] = true
		}
	}
}
