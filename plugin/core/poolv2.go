package core

import (
	"maps"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Schema 2 of the pool (/pool-v2, docs/adr/0016): the pool of schema 1 with every window named by
// its actual duration, and one window, named by the caller, judged against the floor. Schema 1 and
// its weekly figures stay as they are for the callers built on them.

// PoolV2SchemaVersion is the version of the /pool-v2 document. A field added does not raise it.
const PoolV2SchemaVersion = 2

// Window status values of schema 2: a window kind as a counting account holds it.
const (
	WindowMeasured   = "measured"   // a fresh reading before its reset: its figure counts
	WindowStale      = "stale"      // a reading too old, or past its reset
	WindowConfirming = "confirming" // a fall waits for the readings after it (window.go)
	WindowAbsent     = "absent"     // the provider said the account has no such limit
	WindowUnknown    = "unknown"    // no reading of it
)

// Model window status values: what the window asked is to a model.
const (
	WindowKnown     = "known"            // one limit of each account has that name
	WindowUnknownTo = "unknown_window"   // no counting account holds a limit of that name
	WindowAmbiguous = "ambiguous_window" // an account holds two limits of that name
)

// windowSyntax is a window name of the pool's vocabulary: a positive count of up to nine digits
// with no leading zero, its unit, and an optional model family.
var windowSyntax = regexp.MustCompile(`^([1-9][0-9]{0,8})([dhms])(@[a-z][a-z0-9_-]{0,47})?$`)

// ValidWindow tells whether name is a window name of the vocabulary in its canonical spelling: the
// largest exact unit of d, h, m and s (a day is 86,400 seconds), so 7d, never 168h, and day@pacific
// for the calendar day of Los Angeles.
func ValidWindow(name string) bool {
	if name == "day@pacific" {
		return true
	}
	m := windowSyntax.FindStringSubmatch(name)
	if m == nil {
		return false
	}
	n, _ := strconv.Atoi(m[1])
	switch m[2] {
	case "h":
		return n%24 != 0
	case "m", "s":
		return n%60 != 0
	}
	return true
}

// windowName is a window kind's name in the vocabulary, "" for one it cannot spell: 7d_fable is
// 7d@fable, and a second limit of one duration (7d#secondary) has the duration's name.
func windowName(kind string) string {
	kind, _, _ = strings.Cut(kind, "#")
	if family, ok := strings.CutPrefix(kind, "7d_"); ok {
		kind = "7d@" + family
	}
	if !ValidWindow(kind) {
		return ""
	}
	return kind
}

// appliesTo tells whether a window kind bounds requests for model: a limit of the whole account, or
// on Claude the model's own week. A Codex additional limit names no model the plugin can match.
func appliesTo(kind, model string) bool {
	return !strings.Contains(kind, "@") && (!strings.HasPrefix(kind, "7d_") || kind == ModelBucket(model))
}

// PoolV2 is the schema 2 pool document. Every key but unnamed_windows is always there; null is a
// value not known or not applying.
type PoolV2 struct {
	SchemaVersion     int             `json:"schema_version"`
	QuotaPilot        string          `json:"quota_pilot"`
	GeneratedAt       time.Time       `json:"generated_at"`
	StaleAfterSeconds int             `json:"stale_after_seconds"`
	Window            *string         `json:"window"`
	Floor             *float64        `json:"floor"`
	Accounts          []PoolV2Account `json:"accounts"`
	Models            []PoolV2Model   `json:"models"`
	Errors            []string        `json:"errors"`
}

// PoolV2Account is PoolAccount with every window, by its name.
type PoolV2Account struct {
	ID               string          `json:"id"`
	Label            *string         `json:"label"`
	Provider         string          `json:"provider"`
	Plan             *string         `json:"plan"`
	Disabled         *bool           `json:"disabled"`
	SameAs           *string         `json:"same_as"`
	Rest             *RestView       `json:"rest"`
	RegisteredModels *int            `json:"registered_models"`
	ReadFailure      *string         `json:"read_failure"`
	Credits          *PoolCredits    `json:"credits"`
	Absent           []string        `json:"absent"`
	Windows          []PoolV2Reading `json:"windows"`
	Unnamed          int             `json:"unnamed_windows,omitempty"`
	Use              *string         `json:"use"`
	UseUntil         *time.Time      `json:"use_until"`
}

// PoolV2Reading is one window of an account: what it is, and its reading.
type PoolV2Reading struct {
	Window          string     `json:"window"`
	DurationSeconds *int       `json:"duration_seconds"`
	Slot            *string    `json:"slot"`
	Scope           *string    `json:"scope"`
	Metric          *string    `json:"metric"`
	Status          string     `json:"status"`
	Left            *float64   `json:"left"`
	ResetAt         *time.Time `json:"reset_at"`
	ReadAt          *time.Time `json:"read_at"`
}

// PoolV2Model is one model asked for: the windows its accounts hold, and the one asked judged.
type PoolV2Model struct {
	Stop              *StopReason    `json:"stop"`
	Model             string         `json:"model"`
	Providers         []string       `json:"providers"`
	Windows           []string       `json:"windows"`
	WindowStatus      *string        `json:"window_status"`
	Choices           []PoolV2Choice `json:"choices"`
	Verdict           *string        `json:"verdict"`
	UnmeasuredBecause *string        `json:"unmeasured_because"`
	Accounts          int            `json:"accounts"`
	Read              int            `json:"read"`
	AtOrAboveFloor    *int           `json:"at_or_above_floor"`
	BestLeft          *float64       `json:"best_left"`
	Uncertain         []string       `json:"uncertain"`
	Rows              []PoolV2Row    `json:"rows"`
}

// PoolV2Choice is one limit an ambiguous window name matches.
type PoolV2Choice struct {
	Account         string  `json:"account"`
	DurationSeconds *int    `json:"duration_seconds"`
	Slot            *string `json:"slot"`
	Scope           *string `json:"scope"`
	Metric          *string `json:"metric"`
}

// PoolV2Row is one account for one model: whether it counts, where the pick would place it and
// why, and its reading of the window asked.
type PoolV2Row struct {
	Account      string            `json:"account"`
	Provider     string            `json:"provider"`
	Counts       bool              `json:"counts"`
	WhyNot       *string           `json:"why_not"`
	CountedUnder *string           `json:"counted_under"`
	Order        *int              `json:"order"`
	ReasonCode   *string           `json:"reason_code"`
	Reason       *string           `json:"reason"`
	ReasonParams map[string]string `json:"reason_params"`
	BackAt       *time.Time        `json:"back_at"`
	Reading      *PoolV2Reading    `json:"reading"`
}

// PoolV2 builds the schema 2 document: the accounts, and for each model asked its windows and,
// given a window, each counting account's reading of it and, given a floor too, the verdict.
func (s *State) PoolV2(in PoolInput, window string) PoolV2 {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	floor := in.Floor
	in.Floor = nil // schema 1's weekly verdict is not computed
	base := s.poolLocked(in, now)
	doc := PoolV2{SchemaVersion: PoolV2SchemaVersion, QuotaPilot: base.QuotaPilot, GeneratedAt: base.GeneratedAt,
		StaleAfterSeconds: base.StaleAfterSeconds, Window: text(window), Floor: floor,
		Accounts: make([]PoolV2Account, 0, len(base.Accounts)), Models: make([]PoolV2Model, 0, len(base.Models)), Errors: base.Errors}
	for _, a := range base.Accounts {
		v := PoolV2Account{ID: a.ID, Label: a.Label, Provider: a.Provider, Plan: a.Plan, Disabled: a.Disabled, SameAs: a.SameAs,
			Rest: a.Rest, RegisteredModels: a.RegisteredModels, ReadFailure: a.ReadFailure, Credits: a.Credits,
			Use: a.Use, UseUntil: a.UseUntil}
		if c := a.cred; c != nil {
			v.Absent, v.Windows = []string{}, []PoolV2Reading{}
			for _, kind := range c.absences() {
				if name := windowName(kind); name == "" {
					v.Unnamed++
				} else if !slices.Contains(v.Absent, name) {
					v.Absent = append(v.Absent, name)
				}
			}
			sort.Strings(v.Absent)
			for _, w := range s.windowViewsLocked(c, now) {
				if name := windowName(w.Kind); name == "" {
					v.Unnamed++
				} else {
					v.Windows = append(v.Windows, windowReading(w, name))
				}
			}
		}
		doc.Accounts = append(doc.Accounts, v)
	}
	for _, pm := range base.Models {
		// Without a floor schema 1 drops why the membership picture is incomplete; the first
		// error says it.
		pm.UnmeasuredBecause = nil
		if len(base.Errors) > 0 {
			pm.UnmeasuredBecause = text(base.Errors[0])
		}
		doc.Models = append(doc.Models, s.poolV2ModelLocked(pm, window, floor, now))
	}
	return doc
}

// windowReading is a window as displayed (windowViewsLocked), by its name.
func windowReading(w WindowView, name string) PoolV2Reading {
	duration := w.DurationSeconds
	left := percent(w.Remaining)
	return PoolV2Reading{Window: name, DurationSeconds: &duration, Slot: text(w.Slot), Scope: text(w.Scope), Metric: text(w.Metric),
		Status: w.Coverage, Left: &left, ResetAt: when(w.ResetAt), ReadAt: when(w.ObservedAt)}
}

func (s *State) poolV2ModelLocked(pm PoolModel, window string, floor *float64, now time.Time) PoolV2Model {
	out := PoolV2Model{Model: pm.Model, Providers: pm.Providers, Windows: []string{}, Choices: []PoolV2Choice{},
		UnmeasuredBecause: pm.UnmeasuredBecause, Uncertain: []string{}, Rows: make([]PoolV2Row, 0, len(pm.Rows))}

	// The names a counting account holds, from every sign-in it is judged on; with every account that
	// serves the model not in use, the names those hold, so that a window they have is known and short.
	noneCounts := noneInUse(pm.Rows)
	for _, r := range pm.Rows {
		group := r.group
		if noneCounts && r.notInUse() && r.member.cred != nil {
			group = []*Cred{r.member.cred}
		}
		for _, c := range group {
			for kind := range c.Windows {
				if name := windowName(kind); name != "" && appliesTo(kind, pm.Model) && !slices.Contains(out.Windows, name) {
					out.Windows = append(out.Windows, name)
				}
			}
		}
	}
	sort.Strings(out.Windows)

	out.Stop = pm.Stop
	out.Uncertain = append(out.Uncertain, pm.uncertain...)
	judged := pm.UnmeasuredBecause == nil && slices.ContainsFunc(pm.Providers, Supported)
	if window != "" && judged {
		status := WindowUnknownTo
		if slices.Contains(out.Windows, window) {
			status = WindowKnown
		}
		out.WindowStatus = &status
	}
	for _, r := range pm.Rows {
		row := PoolV2Row{Account: r.Account, Provider: r.member.provider, Counts: r.Counts, WhyNot: r.WhyNot, CountedUnder: r.CountedUnder}
		if d, ok := pm.order[r.member.id]; ok {
			if d.Offered {
				n := d.Order
				row.Order = &n
			}
			row.ReasonCode, row.Reason, row.BackAt = text(d.ReasonCode), text(d.Reason), when(d.BackAt)
			row.ReasonParams = paramsV2(d.Params)
		}
		if r.Counts && out.WindowStatus != nil && *out.WindowStatus == WindowKnown {
			reading, choices := s.rowReadingLocked(r, window, pm.Model, now)
			row.Reading = reading
			out.Choices = append(out.Choices, choices...)
		}
		out.Rows = append(out.Rows, row)
	}
	if len(out.Choices) > 0 {
		status := WindowAmbiguous
		out.WindowStatus = &status
		for i := range out.Rows {
			out.Rows[i].Reading = nil
		}
	}
	verdictV2(&out, floor, noneCounts)
	return out
}

// paramsV2 is a decision's parameters with its window by its name, left out when it has none.
func paramsV2(params map[string]string) map[string]string {
	kind, ok := params["window"]
	if !ok {
		return params
	}
	out := maps.Clone(params)
	if name := windowName(kind); name != "" {
		out["window"] = name
	} else {
		delete(out, "window")
	}
	return out
}

// Use this read's registrations, including sign-ins counted under another
// row. Schema 2 also uses the decision for its per-provider row order.
// Without an unambiguous provider there is no single predicted pick.
func (s *State) poolPreflightLocked(pm *PoolModel, now time.Time) {
	pm.order = map[string]DecisionRow{}
	if len(pm.Providers) == 0 {
		pm.Stop = maskStop(s.previewLocked(ProviderOfModel(pm.Model), pm.Model, "", ServingView{Status: StopUnserved}, now).Stop)
		return
	}
	for _, provider := range pm.Providers {
		if !Supported(provider) {
			continue
		}
		v := ServingView{Status: StopUnserved}
		for _, row := range pm.Rows {
			m := row.member
			if m.provider != provider {
				continue
			}
			status := "serving"
			if row.WhyNot != nil {
				status = *row.WhyNot
			}
			if status == "serving" || status == "same_account" {
				if m.cred == nil {
					v.Status = StopUnchecked
					continue
				}
				if v.Status != StopUnchecked {
					v.Status = "checked"
				}
			}
			v.Rows = append(v.Rows, ServingRow{ID: m.id, Status: status})
		}
		d := s.previewLocked(provider, pm.Model, "", v, now)
		if len(pm.Providers) == 1 && v.Status != StopUnchecked {
			pm.Stop = maskStop(d.Stop)
		}
		for _, row := range d.Rows {
			if row.Offered || row.ReasonCode == StopCooling {
				pm.order[row.AuthID] = row
			}
		}
		for _, u := range d.Uncertain {
			if !slices.Contains(pm.uncertain, u) {
				pm.uncertain = append(pm.uncertain, u)
			}
		}
	}
}

// rowReadingLocked is a counting account's reading of the window named, across the sign-ins it is
// judged on; choices lists the limits the name matches when it matches more than one.
func (s *State) rowReadingLocked(r PoolRow, window, model string, now time.Time) (*PoolV2Reading, []PoolV2Choice) {
	reading := &PoolV2Reading{Window: window, Status: WindowUnknown}
	if r.member.cred == nil {
		return reading, nil
	}
	var kinds []string
	account := joined(r.group)
	for _, c := range r.group {
		for kind := range c.Windows {
			if windowName(kind) == window && appliesTo(kind, model) && !slices.Contains(kinds, kind) {
				kinds = append(kinds, kind)
			}
		}
	}
	sort.Strings(kinds)
	var views []WindowView
	for _, kind := range kinds {
		for _, c := range r.group {
			if _, ok := c.Windows[kind]; ok {
				views = append(views, s.windowViewOf(c, kind, now))
				break
			}
		}
	}
	switch {
	case len(kinds) > 1:
		var choices []PoolV2Choice
		for _, v := range views {
			duration := v.DurationSeconds
			choices = append(choices, PoolV2Choice{Account: r.Account, DurationSeconds: &duration, Slot: text(v.Slot), Scope: text(v.Scope), Metric: text(v.Metric)})
		}
		return nil, choices
	case len(kinds) == 0:
		if slices.ContainsFunc(account.absences(), func(kind string) bool { return windowName(kind) == window && appliesTo(kind, model) }) {
			reading.Status = WindowAbsent
		}
		return reading, nil
	}
	v := views[0]
	duration := v.DurationSeconds
	reading.DurationSeconds, reading.Slot, reading.Scope, reading.Metric = &duration, text(v.Slot), text(v.Scope), text(v.Metric)
	var latest time.Time
	for _, c := range r.group {
		if w, ok := c.Windows[kinds[0]]; ok && w.ObservedAt.After(latest) {
			latest = w.ObservedAt
		}
	}
	reading.ReadAt = when(latest)
	rem, reset, present, fresh, waits := s.readingLocked(r.group, kinds[0], now)
	switch {
	case account.absent(kinds[0]):
		// One sign-in holds the limit and another says it has none: the account is not read.
	case waits:
		reading.Status = WindowConfirming
	case !present:
	case !fresh:
		reading.Status = WindowStale
		left := percent(rem)
		reading.Left, reading.ResetAt = &left, when(reset)
	default:
		reading.Status = WindowMeasured
		left := percent(rem)
		reading.Left, reading.ResetAt = &left, when(reset)
	}
	return reading, nil
}

// windowViewOf is one window kind of c as windowViewsLocked displays it.
func (s *State) windowViewOf(c *Cred, kind string, now time.Time) WindowView {
	for _, v := range s.windowViewsLocked(c, now) {
		if v.Kind == kind {
			return v
		}
	}
	return WindowView{Kind: kind}
}

// verdictV2 sets a model's figures for the window asked and, given a floor, its verdict: schema
// 1's membership lines first, then none for a window unknown or ambiguous to the model, else
// enough, short or unmeasured on the measured readings of the accounts that hold the window; short
// too when noneCounts, as no account that serves the model is in use.
func verdictV2(pm *PoolV2Model, floor *float64, noneCounts bool) {
	known := pm.WindowStatus != nil && *pm.WindowStatus == WindowKnown
	above := 0
	for _, r := range pm.Rows {
		if !r.Counts || !known || r.Reading.Status == WindowAbsent {
			continue
		}
		pm.Accounts++
		if r.Reading.Status == WindowMeasured {
			pm.Read++
			if pm.BestLeft == nil || *r.Reading.Left > *pm.BestLeft {
				pm.BestLeft = r.Reading.Left
			}
			if floor != nil && *r.Reading.Left >= *floor {
				above++
			}
		}
	}
	if floor == nil {
		pm.UnmeasuredBecause = nil
		return
	}
	pooled := slices.ContainsFunc(pm.Providers, Supported)
	switch {
	case pm.UnmeasuredBecause != nil:
		pm.Verdict = text("unmeasured")
	case len(pm.Providers) == 0:
		pm.Verdict, pm.UnmeasuredBecause = text("unmeasured"), text("name_not_registered")
	case !pooled:
		pm.Verdict = text("not_pooled")
	case !known:
		// No verdict: the caller asked for a window the model does not have, or one it cannot tell.
	case above > 0:
		pm.AtOrAboveFloor, pm.Verdict = &above, text("enough")
	case pm.Accounts > 0 && pm.Read == pm.Accounts, noneCounts:
		pm.AtOrAboveFloor, pm.Verdict = &above, text("short")
	default:
		pm.AtOrAboveFloor, pm.Verdict, pm.UnmeasuredBecause = &above, text("unmeasured"), text("unread")
	}
}
