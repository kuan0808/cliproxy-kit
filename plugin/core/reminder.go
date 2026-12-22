package core

import (
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Reminder is a passive reading for the requested model. Only a verified
// session read assigns an episode.
type Reminder struct {
	scope        string
	Episode      string    `json:"episode,omitempty"`
	Provider     string    `json:"provider"`
	Model        string    `json:"model"`
	BelowPercent int       `json:"below_percent"`
	Window       string    `json:"window"`
	Remaining    float64   `json:"remaining"`
	ObservedAt   time.Time `json:"observed_at"`
	ResetAt      time.Time `json:"reset_at"`
	ValidUntil   time.Time `json:"valid_until"`
}

func (c Config) reminderThreshold() int {
	if c.Transfer != TransferSuggest || c.Effective == nil {
		return 0
	}
	return c.Effective.Transfer.RemindBelowPercent
}

// Compare before display rounding, allowing for subtraction from utilization
// as in quotaRank. Zero belongs to the replacement walk.
func (r *Reminder) low() bool {
	return r.Remaining > 0 && r.Remaining+1e-16 < float64(r.BelowPercent)/100
}

func (s *State) headroomLocked(provider, model string, now time.Time) *Reminder {
	below := s.cfg.reminderThreshold()
	if below <= 0 || !Supported(provider) || !s.inventoryLoaded {
		return nil
	}
	groups := map[string]*Cred{}
	v := s.servingLimitsLocked(provider, model, now, groups)
	if v.Status != "checked" || v.Health != "healthy" {
		return nil
	}
	best := &Reminder{Provider: provider, Model: v.Model, BelowPercent: below, ValidUntil: now.Add(s.cfg.staleAfter())}
	// Count a healthy alternative even during a short rest. A temporary
	// exclusion must never lower the measured headroom. With no usable
	// sign-in the recovery explanation takes priority.
	d := s.previewLocked(provider, v.Model, "", v, now)
	usable := false
	for _, row := range d.Rows {
		if row.Offered && !row.resting && !row.blocked {
			usable = true
		}
	}
	if !usable {
		return nil
	}
	var shape []string
	for _, row := range v.Rows {
		if row.Status != "serving" {
			continue
		}
		c := groups[row.ID]
		if c == nil || row.Health == "unknown" {
			return nil
		}
		if provider == "claude" {
			if bucket := ModelBucket(v.Model); bucket != "" && !c.absent(bucket) {
				if _, ok := c.Windows[bucket]; !ok {
					return nil
				}
			}
		} else if !c.absent(KindFiveHour) {
			if _, ok := c.Windows[KindFiveHour]; !ok && !c.absent(KindWeekly) {
				return nil
			}
		}
		left := s.limitsLocked(c, v.Model, now)
		keys := slices.Sorted(maps.Keys(left))
		if len(keys) == 0 || len(left) != len(c.Windows) {
			return nil
		}
		// Positive fractions must refer to comparable sets of limits.
		// An exhausted account contributes zero under any set.
		if row.Health != "exhausted" {
			if shape != nil && !slices.Equal(shape, keys) {
				return nil
			}
			shape = keys
		}
		limiting := keys[0]
		for _, kind := range keys {
			w := c.Windows[kind]
			if windowName(kind) == "" || w.ObservedAt.IsZero() || w.ObservedAt.After(now) || !w.ResetAt.After(now) {
				return nil
			}
			if left[kind] < left[limiting] {
				limiting = kind
			}
			for _, end := range []time.Time{w.ResetAt, w.ObservedAt.Add(s.cfg.staleAfter())} {
				if end.Before(best.ValidUntil) {
					best.ValidUntil = end
				}
			}
		}
		if left[limiting] > best.Remaining {
			w := c.Windows[limiting]
			best.scope = s.servingIDs[row.ID].reference
			if best.scope == "" {
				best.scope = opaqueID(row.ID)
			}
			best.Window, best.Remaining = windowName(limiting), left[limiting]
			best.ResetAt, best.ObservedAt = w.ResetAt.UTC(), w.ObservedAt.UTC()
		}
	}
	if best.Window == "" || !now.Before(best.ValidUntil) {
		return nil
	}
	return best
}

type reminderKey struct {
	provider, model string
}

// A confirmed recovery can fall between two client reads. Only reconsider
// open episodes, at most once per model per update. Never open one here.
func (s *State) recoverRemindersLocked(provider string, windows []Window) {
	if provider == "claude" && slices.ContainsFunc(windows, func(w Window) bool { return w.Remaining > 0 }) {
		s.recoverOffersLocked(s.now())
	}
	threshold := s.cfg.reminderThreshold()
	if threshold == 0 || !slices.ContainsFunc(windows, func(w Window) bool {
		return w.Remaining+1e-16 >= float64(threshold)/100
	}) {
		return
	}
	recovered := map[reminderKey]bool{}
	now := s.now()
	for _, sess := range s.sessions {
		for key := range sess.reminders {
			if key.provider != provider {
				continue
			}
			if _, ok := recovered[key]; !ok {
				r := s.headroomLocked(provider, key.model, now)
				recovered[key] = r != nil && !r.low()
			}
			if recovered[key] {
				delete(sess.reminders, key)
				s.dirty = true
			}
		}
	}
}

// Keep the original limiting cycle even if a different limit becomes
// tightest. A missing or stale reading hides the row without rearming it.
type reminderEpisode struct {
	id, scope, window string
	reset             time.Time
}

func newWindow(old, reset, now time.Time) bool {
	return !old.IsZero() && (!now.Before(old.Add(WindowJitter*time.Millisecond)) || reset.UnixMilli() > old.UnixMilli()+WindowJitter)
}

func (s *State) newEpisodeLocked(root string, sess *session, key reminderKey, reset time.Time) string {
	sess.reminderSequence++
	s.dirty = true
	return opaqueID(root + "/" + key.provider + ":" + key.model + "/" + reset.String() + "/" + strconv.FormatUint(sess.reminderSequence, 10))
}

func (s *State) reminderLocked(root string, now time.Time) *Reminder {
	sess := s.sessions[root]
	r := s.headroomLocked(s.ownProviderLocked(root), sess.RequestedModel, now)
	if r == nil {
		return nil
	}
	key := reminderKey{r.Provider, r.Model}
	if !r.low() {
		if _, ok := sess.reminders[key]; ok {
			delete(sess.reminders, key)
			s.dirty = true
		}
		return nil
	}
	if sess.reminders == nil {
		sess.reminders = map[reminderKey]reminderEpisode{}
	}
	prev := sess.reminders[key]
	newCycle := prev.scope == r.scope && prev.window == r.Window && newWindow(prev.reset, r.ResetAt, now)
	if prev.id == "" || !now.Before(prev.reset.Add(WindowJitter*time.Millisecond)) || newCycle {
		id := s.newEpisodeLocked(root, sess, key, r.ResetAt)
		prev = reminderEpisode{id, r.scope, r.Window, r.ResetAt}
		sess.reminders[key] = prev
		s.dirty = true
	}
	r.Episode = prev.id
	return r
}

// SavedReminder is an open episode, kept so a restart within the same window
// cycle keeps the id a client already showed or dismissed.
type SavedReminder struct {
	Provider     string    `json:"provider"`
	Model        string    `json:"model"`
	Episode      string    `json:"episode"`
	Scope        string    `json:"scope,omitempty"`
	Window       string    `json:"window"`
	ResetAt      time.Time `json:"reset_at"`
	BelowPercent int       `json:"below_percent"`
}

func (s *State) savedRemindersLocked(sess *session) []SavedReminder {
	var out []SavedReminder
	below := s.cfg.reminderThreshold()
	for key, e := range sess.reminders {
		out = append(out, SavedReminder{key.provider, key.model, e.id, e.scope, e.window, e.reset, below})
	}
	slices.SortFunc(out, func(a, b SavedReminder) int {
		return strings.Compare(a.Provider+":"+a.Model, b.Provider+":"+b.Model)
	})
	return out
}

// A rule changed while the proxy was down closes the episode, as a reload would.
func (s *State) restoreRemindersLocked(sess *session, saved []SavedReminder) {
	below := s.cfg.reminderThreshold()
	for _, r := range saved {
		if r.Episode == "" || below == 0 || r.BelowPercent != below {
			continue
		}
		if sess.reminders == nil {
			sess.reminders = map[reminderKey]reminderEpisode{}
		}
		sess.reminders[reminderKey{r.Provider, r.Model}] = reminderEpisode{r.Episode, r.Scope, r.Window, r.ResetAt}
	}
}
