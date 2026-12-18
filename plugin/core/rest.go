package core

import (
	"fmt"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// Rest lives in memory and never changes the proxy's own state. Keep resting accounts
// available to pickLocked as a last resort (docs/architecture.md, "When an account fails").
// The settings' recovery times each rest and each interval when it starts; an edit never moves
// a deadline already set.
const (
	// momentWindow: failures that end this close to a moment's first failure are that moment, as
	// requests that hung from different times and failed together, or several sessions at once.
	momentWindow = 10 * time.Second
)

// health is an account's failure moments since its last success, and its rest.
type health struct {
	momentAt  time.Time // when the current moment's first failure ended
	pairUntil time.Time // the end of the interval it opened: a second moment by then starts a rest
	moments   int       // failure moments since the last success
	kind      string    // the kind of those moments' failures, "" once they differ
	status    int
	waitMs    int64
	length    time.Duration // the current or last rest's length since the last success; 0 for none
	until     time.Time     // the current or last rest's end
}

// restCounts tells whether a failure counts toward rest: the kinds the proxy cools no account for,
// or only briefly, except a failure with no status that ended in under a second. That one is this
// machine's network more often than the account (a lost network fails every account at once), and
// resting the accounts would only move their sessions onto cold caches.
func restCounts(kind string, status int, wait time.Duration) bool {
	if status == 0 && wait < time.Second {
		return false
	}
	switch kind {
	case FailHang, FailConnection, FailTimeout, FailOverloaded, FailServer:
		return true
	}
	return false
}

// failed notes a counting failure that ended at end: a moment of its own unless it ended within
// momentWindow of the current moment's first failure. A second moment within the interval the
// first one opened rests the account for the first rest; on trial, after a rest and before any
// success, one moment rests it again at once, for twice as long, up to the longest rest. r times
// the interval and rest that start now.
func (h *health) failed(kind string, status int, wait time.Duration, end time.Time, r policy.Recovery) {
	if !h.momentAt.IsZero() && end.Sub(h.momentAt).Abs() <= momentWindow {
		return
	}
	paired := !h.momentAt.IsZero() && !end.After(h.pairUntil)
	h.momentAt, h.pairUntil = end, end.Add(time.Duration(r.RestWindowMinutes)*time.Minute)
	if h.resting(end) {
		return // a request already running when the rest began
	}
	h.moments++
	switch {
	case h.moments == 1:
		h.kind = kind
	case h.kind != kind:
		h.kind = ""
	}
	h.status, h.waitMs = status, wait.Milliseconds()
	longest := time.Duration(r.MaxRestMinutes) * time.Minute
	switch {
	case h.length > 0:
		h.length = min(longest, 2*h.length)
	case h.moments >= 2 && paired:
		h.length = min(longest, time.Duration(r.FirstRestMinutes)*time.Minute)
	default:
		return
	}
	h.until = end.Add(h.length)
}

// succeeded ends a rest or a trial, and starts the count over.
func (h *health) succeeded() { *h = health{} }

func (h *health) resting(now time.Time) bool { return h.length > 0 && now.Before(h.until) }

func (h *health) trial(now time.Time) bool { return h.length > 0 && !now.Before(h.until) }

func (h *health) reason() string { return fmt.Sprintf("resting after %d failures", h.moments) }

// cause is a rest move's cause: the failures that led to it, their kind when they agree, and when the
// rest ends.
func (h *health) cause() *Cause {
	return &Cause{Kind: h.kind, Status: h.status, WaitMs: h.waitMs, Count: h.moments, Until: h.until}
}

// RestView is an account's rest as the snapshot shows it.
type RestView struct {
	Until    time.Time `json:"until"`
	Moments  int       `json:"moments"`
	LastKind string    `json:"last_kind,omitempty"`
	Trial    bool      `json:"trial,omitempty"`
}

func (h *health) view(now time.Time) *RestView {
	if h.length == 0 {
		return nil
	}
	return &RestView{Until: h.until, Moments: h.moments, LastKind: h.kind, Trial: h.trial(now)}
}
