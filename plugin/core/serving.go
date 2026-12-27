package core

import (
	"maps"
	"slices"
	"sort"
	"strings"
	"time"
)

// ServingView describes the requested model independently of any one host offer.
// Accounts counts the known members even while some registrations are unchecked.
type ServingView struct {
	Provider string       `json:"provider"`
	Model    string       `json:"model"`
	Status   string       `json:"status"`
	Health   string       `json:"health"`
	Scopes   int          `json:"known_scopes"`
	Accounts int          `json:"accounts"`
	Rows     []ServingRow `json:"rows"`
	// Context is the model's context window under the running settings, on a model view.
	Context *ContextLimit `json:"context,omitempty"`
}

type ServingRow struct {
	CountedUnder    string `json:"counted_under,omitempty"`
	Reference       string `json:"account_reference,omitempty"`
	ReferenceReason string `json:"reference_reason,omitempty"`
	ID              string `json:"id"`
	Label           string `json:"label"`
	Status          string `json:"status"`
	Health          string `json:"health,omitempty"`
	// ExtraUsage is set on a Claude row that serves the model, once per account.
	ExtraUsage *ExtraUsage `json:"extra_usage,omitempty"`
}

// BuildForModel adds a management-only view from the same inventory and readings, with the preview
// of a request for the model: for a new session, or for the session named by its raw id.
func (s *State) BuildForModel(provider, model, session string) Snapshot {
	return s.buildForModel(provider, model, session, false)
}

// LiveLedger is only for the management HTTP response. Stored snapshots,
// decisions and the band never receive a monetary field.
func (s *State) LiveLedger(provider, model, session string) Snapshot {
	return s.buildForModel(provider, model, session, true)
}

func (s *State) buildForModel(provider, model, session string, live bool) Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := s.managementSnapshotLocked()
	if live && provider == "" && model == "" {
		// A seat's monthly reading does not depend on model membership.
		if view := snap.Providers["claude"]; view != nil {
			for _, row := range view.Credentials {
				if row.SameAs != "" {
					continue
				}
				group := s.sameAccountLocked(s.creds[row.ID])
				row.ExtraUsage = s.extraUsage(group, snap.GeneratedAt)
				addAmounts(row.ExtraUsage, group)
			}
		}
		return snap
	}
	v := s.servingLocked(provider, model, snap.GeneratedAt)
	sim := s.simulateLocked(DraftRequest{Provider: provider, Model: model, Session: session, Main: true}, snap.GeneratedAt)
	snap.Preview = &sim.Decision
	labels := s.labelsLocked()
	if !Supported(provider) {
		emails := map[string]string{}
		for _, row := range v.Rows {
			emails[row.ID] = s.inventory[row.ID].Email
		}
		labels = UniqueLabels(emails)
	}
	for i, row := range v.Rows {
		v.Rows[i].Label = labels[row.ID]
		if live && row.ExtraUsage != nil {
			if c := s.creds[row.ID]; c != nil {
				addAmounts(row.ExtraUsage, s.sameAccountLocked(c))
			}
		}
		if ref := s.referenceLocked(row.ID); ref != "" {
			v.Rows[i].Reference = ref
		} else {
			v.Rows[i].ReferenceReason = "identity_unverified"
		}
	}
	limit := s.cfg.ContextLimit(model)
	v.Context = &limit
	snap.Serving = &v
	return snap
}

// ServesKind says whether the proxy serves the account for a model that draws on a model's own
// week (ModelBucket, such as 7d_fable), as its registration lists; known is false while the
// account or its registration is unchecked, and for a week no model's requests are known to draw on.
func (s *State) ServesKind(id, kind string) (serves, known bool) {
	if ModelBucket(kind) != kind {
		return false, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	info, held := s.inventory[id]
	r := s.registry[id]
	if !held || !r.matches(info) || len(r.Models) == 0 {
		return false, false
	}
	return slices.ContainsFunc(r.Models, func(m string) bool { return ModelBucket(m) == kind }), true
}

func registers(models []string, key string) bool {
	return key != "" && slices.ContainsFunc(models, func(m string) bool { return modelKey(m) == key })
}

func (s *State) servingLocked(provider, model string, now time.Time) ServingView {
	return s.servingLimitsLocked(provider, model, now, nil)
}

// When requested, retain the same combined readings that decided each row.
func (s *State) servingLimitsLocked(provider, model string, now time.Time, limits map[string]*Cred) ServingView {
	key := modelKey(model)
	v := ServingView{Provider: provider, Model: key, Status: StopUnchecked, Health: "unknown"}
	rows, complete := s.servingRowsLocked(provider, key, now)
	v.Rows = rows
	groups := map[string][]*Cred{}
	representatives := map[servingIdentity]string{}
	for i, row := range v.Rows {
		if row.Status != "serving" {
			continue
		}
		under := row.ID
		if identity := s.servingIDs[row.ID]; identity.account != "" {
			if first, ok := representatives[identity]; ok {
				under = first
				v.Rows[i].Status = "same_account"
				v.Rows[i].CountedUnder = first
			} else {
				representatives[identity] = row.ID
			}
		}
		groups[under] = append(groups[under], s.creds[row.ID])
	}
	v.Accounts = len(groups)
	v.Scopes = len(representatives)
	if provider == "gemini" {
		projects := map[string]bool{}
		for id := range groups {
			if project := strings.TrimSpace(s.inventory[id].ProjectID); project != "" {
				projects[project] = true
			}
		}
		v.Scopes = len(projects)
	}
	spent, healthy := 0, false
	for i, row := range v.Rows {
		if row.Status != "serving" {
			continue
		}
		combined := combinedLimits(groups[row.ID], provider, key, now)
		if limits != nil {
			limits[row.ID] = combined
		}
		h := s.groupHealth(combined, key, now)
		v.Rows[i].Health = h
		if provider == "claude" {
			// The reading is the seat's, as on the decision rows: the latest among all its enabled
			// sign-ins, whatever model they serve. health above reads only those serving this one.
			seat := groups[row.ID]
			if c := s.creds[row.ID]; c != nil {
				seat = s.sameAccountLocked(c)
			}
			v.Rows[i].ExtraUsage = s.extraUsage(seat, now)
		}
		if h == "exhausted" {
			spent++
		}
		if h == "healthy" {
			healthy = true
		}
	}
	if complete {
		v.Status = "checked"
		switch {
		case v.Accounts == 0:
			v.Status = StopUnserved
		case healthy:
			v.Health = "healthy"
		case spent == v.Accounts:
			v.Health = "exhausted"
		}
	}
	return v
}

// servingRowsLocked is each account the proxy holds for provider with whether it serves the model
// key, sorted by id, and whether every account of the provider is known and its registration
// checked. Without any, both of the host's lists must have been read. It only reads, unlike the
// health servingLocked adds.
func (s *State) servingRowsLocked(provider, key string, now time.Time) (rows []ServingRow, complete bool) {
	rows = []ServingRow{}
	complete = key != "" && provider != ""
	seen := s.inventory != nil && s.registry != nil && !s.registryUnread
	pool := s.usableLocked(provider, key, now, nil)
	for id, info := range s.inventory {
		if info.Provider != provider {
			continue
		}
		seen = true
		r := s.registry[id]
		row := ServingRow{ID: id}
		switch {
		case info.Disabled:
			row.Status = "disabled"
		case !pool.has(id):
			row.Status = DecisionNotInUse // whatever it serves, no request goes to it
		case !r.matches(info) || len(r.Models) == 0 || key == "":
			row.Status = StopUnchecked
			complete = false
		case !registers(r.Models, key):
			row.Status = "not_registered"
		default:
			row.Status = "serving"
		}
		rows = append(rows, row)
	}
	for id, r := range s.registry {
		if _, ok := s.inventory[id]; !ok && r.Provider == provider && (len(r.Models) == 0 || registers(r.Models, key)) {
			row := ServingRow{ID: id, Status: StopUnchecked}
			if pool.has(id) {
				complete = false
			} else {
				row.Status = DecisionNotInUse
			}
			rows = append(rows, row)
		}
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].ID < rows[j].ID })
	return rows, seen && complete
}

func latestPolled(group []*Cred) *Cred {
	var latest *Cred
	for _, c := range group {
		if c.coverage != nil && (latest == nil || c.pollAt.After(latest.pollAt)) {
			latest = c
		}
	}
	return latest
}

// joined is what the sign-ins of one provider account say together, before any reading: the newest
// word on each limit, the limits ruled out and the last plan change. Of a Codex account only the
// newest answer rules limits out, as its slots take any length, and none that a sign-in read since.
func joined(group []*Cred) *Cred {
	account := &Cred{Provider: group[0].Provider, Windows: map[string]Window{}, ruledOut: map[string]bool{}}
	latest := latestPolled(group)
	for _, c := range group {
		account.joinWords(c)
		if c.planAt.After(account.planAt) {
			account.planAt = c.planAt
		}
		if c.Provider != "codex" || latest == nil || !c.pollAt.Before(latest.pollAt) {
			maps.Copy(account.ruledOut, c.ruledOut)
		}
	}
	if account.Provider == "codex" && latest != nil {
		maps.DeleteFunc(account.ruledOut, func(kind string, _ bool) bool {
			return slices.ContainsFunc(group, func(c *Cred) bool {
				w, held := c.Windows[kind]
				return held && !w.Stale && w.ObservedAt.After(latest.pollAt)
			})
		})
	}
	return account
}

// Read a duplicate sign-in's windows once, in observation order. Reuse the
// window rules so a possible reset cannot turn a held zero into proof.
func combinedLimits(group []*Cred, provider, model string, now time.Time) *Cred {
	if slices.ContainsFunc(group, func(c *Cred) bool { return c == nil || c.Disabled || c.Provider != provider }) {
		return nil
	}
	combined, latest := joined(group), latestPolled(group)
	var readings []Window
	for _, c := range group {
		for kind := range c.Windows {
			w := c.Windows[kind]
			if (!weeklyViewKind(kind) && w.Family != "") || (strings.HasPrefix(kind, "7d_") && kind != ModelBucket(model)) {
				continue
			}
			// A newer complete Codex poll can retire a slot or replace its
			// duration. Keep observations of the same limit for reset detection.
			if provider == "codex" && latest != nil && w.ObservedAt.Before(latest.pollAt) && latest.coverage.covers(w) {
				if replacement, ok := latest.Windows[kind]; !ok || replacement.Slot != w.Slot {
					continue
				}
			}
			c.settle(kind, now)
			if t := c.tracks[kind]; t != nil && t.fall != nil {
				return nil
			}
			readings = append(readings, c.Windows[kind])
		}
	}
	sort.SliceStable(readings, func(i, j int) bool { return readings[i].ObservedAt.Before(readings[j].ObservedAt) })
	for _, w := range readings {
		if w.ObservedAt.Before(combined.planAt) || combined.absent(w.Kind) {
			return nil
		}
		if prior, ok := combined.Windows[w.Kind]; ok && w.ObservedAt.Equal(prior.ObservedAt) && w.Remaining != prior.Remaining {
			return nil
		}
		if w.Slot != "" && !combined.placeSlot(&w, w.Source == "header") {
			return nil
		}
		combined.observe(w)
	}
	for _, t := range combined.tracks {
		t.settle(now.UnixMilli())
		if t.fall != nil {
			return nil
		}
	}
	return combined
}

func (s *State) groupHealth(combined *Cred, model string, now time.Time) string {
	r := s.quotaRank(combined, model, now, true)
	if r.Blocked {
		return "exhausted"
	}
	if r.Tier == 2 && r.Reason != nonweeklyMeasured {
		return "unknown"
	}
	return "healthy"
}

func registrations(list []Registered) map[string]Registered {
	byID := make(map[string]Registered, len(list))
	for _, r := range list {
		if _, exists := byID[r.ID]; exists {
			byID[r.ID] = Registered{}
			continue
		}
		r.Provider = strings.ToLower(r.Provider)
		r.Models = slices.Clone(r.Models)
		if slices.ContainsFunc(r.Models, func(m string) bool { return modelKey(m) == "" }) {
			r.Models = nil
		}
		byID[r.ID] = r
	}
	return byID
}

func (r Registered) matches(info CredInfo) bool {
	return r.ID != "" && r.Provider != "" && r.Provider == strings.ToLower(info.Provider) && (r.Index == "" || r.Index == info.Index)
}

func addAmounts(reading *ExtraUsage, group []*Cred) {
	if latest := latestExtra(group); latest != nil && latest.extra.amounts != nil {
		a := *latest.extra.amounts
		reading.Amounts = &a
	}
}

func latestExtra(group []*Cred) *Cred {
	var latest *Cred
	for _, c := range group {
		if c != nil && c.extra.code != "" && (latest == nil || c.extraAt.After(latest.extraAt)) {
			latest = c
		}
	}
	return latest
}

// extraUsage is the latest extra usage reading among one account's sign-ins. It is stale past the
// polls' age limit, once a later read of the sign-in it came from failed, once the plan changed or
// the account turned a request away for quota on any of them after it, and when dated ahead of
// now; it keeps its own age.
func (s *State) extraUsage(group []*Cred, now time.Time) *ExtraUsage {
	latest := latestExtra(group)
	e := &ExtraUsage{Enabled: "unknown", Left: "unknown", ReasonCode: "extra_usage_unread", Reason: extraReasons["extra_usage_unread"]}
	if latest == nil {
		return e
	}
	at := latest.extraAt
	e.ReadAt = &at
	// Polling may extend ranking evidence, never spending evidence beyond
	// the shipped 10-minute poll's 25-minute lifetime.
	e.Stale = latest.failedReadAt.After(at) || now.Sub(at) > min(s.cfg.staleAfter(), 25*time.Minute) || now.Before(at)
	for _, c := range group {
		e.Stale = e.Stale || c != nil && c.outdatedAt.After(at)
	}
	e.Enabled, e.Left, e.ReasonCode, e.Reason = latest.extra.enabled, latest.extra.left, latest.extra.code, extraReasons[latest.extra.code]
	if latest.extra.unproven != "" {
		e.Params = map[string]string{"unproven": latest.extra.unproven}
	}
	return e
}
