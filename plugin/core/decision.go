package core

import (
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// One decision for a pick and its explanation (docs/adr/0007): decideLocked reads the state as a
// pick finds it and says what the pick does and why, changing nothing. State.Pick acts on it;
// State.Explain and the model snapshot's preview only read it, so a preview and a pick on the same
// clock and offer agree. Every code travels with its English description.

// Outcomes of a decision.
const (
	OutcomeHost    = "host"    // left to the proxy's own selector
	OutcomeKeep    = "keep"    // the bound account, as bound
	OutcomeDecline = "decline" // declined: the binding's retry waits for its account
	OutcomeWait    = "wait"    // waits for the record of the attempt just answered with the bound account
	OutcomePick    = "pick"    // the account the ranking puts first
	OutcomeStop    = "stop"    // a preview's turn stopped before any account is picked: Decision.Stop says why
)

// Decision reason codes (reason_code), each beside its sentence (reason).
const (
	DecisionHost     = "host_selects"    // reason_params.why: no_session, no_candidates, unsupported_provider
	DecisionKept     = "binding_kept"    // reason_params.switched: true for the user's switch
	DecisionRetry    = "retry_held"      // reason_params.account, failure
	DecisionWait     = "awaiting_record" // reason_params.account
	DecisionNew      = "new_binding"     // a session with no binding gets the first ranked
	DecisionLeft     = "binding_left"    // reason_params.from, move (a switch_kind), cause
	DecisionUnseen   = "not_offered"     // a row: the bound account was not offered; reason_params.move
	DecisionDisabled = "disabled"        // a preview row: disabled in the proxy's list
	DecisionUnserved = "not_registered"  // a preview row: the proxy does not serve the model with it
)

// Rank reason codes of a row (Ranked.Code).
const (
	RankReady    = "ready"               // reason_params.window, reset_at
	RankUnknown  = "quota_unknown"       // reason_params.window: the reading missing or stale
	RankMeasured = "nonweekly_measured"  // a Codex account with a measured non-weekly limit only
	RankLow      = "five_hour_low"       // reason_params.window, floor_percent, back_at
	RankUsedUp   = "used_up"             // reason_params.window, back_at
	RankDisabled = "disabled"            // disabled in the proxy's list
	RankCooling  = "cooling_other_model" // never in a pick: the host left a cooling account out
	RankResting  = "resting"             // reason_params.until
)

// Uncertainties a decision names (Decision.Uncertain).
const (
	UncertainOffer     = "offer_assumed"      // a preview takes every enabled serving account as offered
	UncertainRegistry  = "registry_unchecked" // some accounts' models are not known
	UncertainInventory = "inventory_unread"   // the proxy's account list has not been read
	UncertainSession   = "session_unseen"     // the named session is not known to the proxy
	UncertainRead      = "quota_read_first"   // the pick reads quota before it chooses, which can change it
)

// ExtraUsageUnavailable is the permission unless an automatic rule or a claimed manual
// choice decided the account. The readings alone decide nothing.
const ExtraUsageUnavailable = "unavailable"

// Decision is one pick, explained.
type Decision struct {
	Provider string `json:"provider,omitempty"`
	Model    string `json:"model"`
	Session  string `json:"session,omitempty"`
	Outcome  string `json:"outcome"`
	AuthID   string `json:"auth_id,omitempty"`
	Label    string `json:"label,omitempty"`
	// ReasonCode says why; Reason is the sentence the pick has always given (PickResult.Reason), or
	// one in its style where it gave none, for readers that know no code.
	ReasonCode string            `json:"reason_code"`
	Reason     string            `json:"reason"`
	Params     map[string]string `json:"reason_params,omitempty"`
	Bound      string            `json:"bound,omitempty"`    // the bound account, offered or not
	Takeover   string            `json:"takeover,omitempty"` // State.takeoverLocked, with this offer listed
	// RetryAt is the next possible retry: the end of a held retry, or, when a stop applies, its
	// earliest reliable retry (Stop.RetryAt); zero when none or unknown.
	RetryAt time.Time `json:"retry_at,omitzero"`
	// Offer is "host" for the proxy's own offer and "assumed" for a preview's: the proxy can still
	// leave out an account, cooling or weighted 0, that the plugin cannot see.
	Offer                string   `json:"offer"`
	Uncertain            []string `json:"uncertain,omitempty"`
	AssumesNoPayer       bool     `json:"assumes_no_payer,omitempty"`
	ExtraUsagePermission string   `json:"extra_usage_permission"`
	// ExtraUsageCheck is why the extra usage preference does not act on this pick, while an automatic
	// payer rule is in effect or the session's binding is extra-derived (extra.go); absent otherwise,
	// and from a preview.
	ExtraUsageCheck *ExtraCheck   `json:"extra_usage_check,omitempty"`
	Rows            []DecisionRow `json:"rows"`
	// Stop is the stop reason a preview's request meets (stop.go), absent when none applies; a
	// pick carries none.
	Stop *StopReason `json:"stop,omitempty"`
	// Warnings name the listed references of the provider's account order that match no verified
	// account (WarnUnknownReference): the order skips them. Management readers only.
	Warnings []*policy.Problem `json:"warnings,omitempty"`

	why          leaving   // a move's cause, for the displaced record
	episode      *episode  // a held or kept retry
	extra        extraEval // the preference's reading of the pick
	choiceReason string
	suppressed   bool // the session's extra-derived binding is withheld from this execution
}

// DecisionRow is one account as the decision ranked it, in pick order; a row not offered comes
// after, with Order 0.
type DecisionRow struct {
	AuthID     string            `json:"auth_id"`
	Label      string            `json:"label,omitempty"`
	Order      int               `json:"order"`
	Offered    bool              `json:"offered"`
	Chosen     bool              `json:"chosen,omitempty"`
	Tier       int               `json:"tier,omitempty"`
	ReasonCode string            `json:"reason_code"`
	Reason     string            `json:"reason"`
	Params     map[string]string `json:"reason_params,omitempty"`
	BackAt     time.Time         `json:"back_at,omitzero"`
	// ReadAt is the oldest reading the rank rests on: how old its evidence is.
	ReadAt     time.Time   `json:"read_at,omitzero"`
	ExtraUsage *ExtraUsage `json:"extra_usage,omitempty"`

	blocked, resting bool
}

// Explain is the decision a pick of in would take now, with nothing changed: no reading, binding,
// counter, timer, log line or wait. The offer is the one given, as the proxy's.
func (s *State) Explain(in PickInput) Decision {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.explainLocked(in, s.now())
}

func (s *State) explainLocked(in PickInput, now time.Time) Decision {
	d := s.decideLocked(in, now, true)
	s.decorateLocked(&d, in, now)
	d.Stop = s.stopLocked(&d, "checked", now)
	return d
}

// decideLocked is a pick of in at now, as pickLocked takes it. It reads the state as the pick
// finds it once it has listed the offer, held the session and dropped an ended retry episode, and
// changes nothing.
func (s *State) decideLocked(in PickInput, now time.Time, mayWait bool) Decision {
	d := Decision{Provider: strings.ToLower(in.Provider), Model: in.Model, Offer: "host", ExtraUsagePermission: ExtraUsageUnavailable,
		Rows: []DecisionRow{}}
	host := func(why string) Decision {
		d.Outcome, d.ReasonCode, d.Reason, d.Params = OutcomeHost, DecisionHost, "left to the proxy's own selector", map[string]string{"why": why}
		return d
	}
	switch {
	case in.Canonical == "":
		return host("no_session")
	case len(in.Candidates) == 0:
		return host("no_candidates")
	}
	for _, c := range in.Candidates {
		if !Supported(strings.ToLower(c.Provider)) {
			return host("unsupported_provider")
		}
	}
	offered := map[string]bool{}
	for _, c := range in.Candidates {
		offered[c.ID] = true
	}
	root := RootSession(in.Canonical, in.Parent)
	sess := s.sessions[root]
	if sess == nil {
		sess = &session{} // as the pick holds it
	}
	key, b := s.boundLocked(pickProviders(in), in.Canonical, root)
	ek := episodeKey{key, modelKey(in.Model)}
	e, ended := s.episodeFateLocked(ek, b, sess, now)
	ranked := s.rankLocked(in.Candidates, in.Model, now, true)
	d.Rows = s.rowsLocked(ranked)
	best := ranked[0]
	d.extra = s.extraEvalLocked(in, root, b != nil && b.extra)
	if d.extra.automatic {
		d.ExtraUsageCheck = d.extra.check
		// On a manual placement the absence of an automatic rule should
		// not hide the specific advisor or fallback the manual rule missed.
		if b != nil && b.manualOrigin && d.extra.check != nil && d.extra.check.ReasonCode == ExtraInactive {
			if m := d.extra.manual.ExtraCheck; m != nil && m.ReasonCode == ExtraUncovered && m.Params["role"] != "main" {
				d.ExtraUsageCheck = m
			}
		}
	}
	manual, reason := s.manualPickLocked(sess, d.extra, ranked, now)
	d.choiceReason = reason
	bound := b != nil && offered[b.AuthID]
	var boundCred *Cred
	if b != nil {
		d.Bound = b.AuthID
		boundCred = s.creds[b.AuthID]
		for _, c := range in.Candidates {
			if c.ID == b.AuthID {
				boundCred = s.candidateLocked(c)
				break
			}
		}
	}
	// A conditional choice is explicit even on a warm session. Leave a
	// missing binding's retry hold intact, and do not displace it on press.
	if manual != nil && !bound && e != nil {
		manual, d.choiceReason = nil, DecisionRetry
	}
	if manual != nil {
		d.Outcome, d.AuthID, d.ReasonCode, d.Reason = OutcomePick, manual.ID, DecisionNew, manual.Reason
		d.ExtraUsagePermission, d.ExtraUsageCheck = ExtraUsageManual, nil
		rankFirst(d.Rows, manual.ID)
		if b != nil && b.AuthID != manual.ID {
			d.why = leaving{MoveUser, manualMove}
			s.leftLocked(&d, b)
			d.Reason = manualMove
		}
		return s.chooseLocked(d)
	}
	// An extra-derived binding withheld from this execution gives no warm return and no rank: every
	// pick of the execution is chosen as unbound (extra.go, rule 5).
	if b != nil && b.extra && d.extra.exec != nil && d.extra.exec.suppressed {
		return s.unboundLocked(d, in, ranked, b, boundCred, bound, now)
	}
	refused := bound && s.refusedLocked(b, boundCred, best, in.Model, now)
	// A resting account gives its sessions to one that can serve and is not resting, when offered;
	// so does a binding marked `hung` (retry.go): another hang beats no answer only when alone.
	var other *Ranked
	for i := range ranked {
		if r := ranked[i]; bound && r.ID != b.AuthID && !r.Resting && !r.Blocked {
			other = &ranked[i]
			break
		}
	}
	resting := bound && !refused && other != nil && boundCred.health.resting(now)
	hung := bound && !refused && other != nil && !resting && (s.hung[ek] || ended != nil && ended.marksHung())
	if resting || hung {
		best = *other
	}
	var yields *leaving
	if bound && !refused && !resting && !hung && !s.moveIdleLocked(b, boundCred, best, in.Model, now) {
		// A qualified main pick checks an extra-derived binding where the baseline would keep it:
		// included quota first, then an offered account ready for the request, then authority, then
		// what the baseline's own order confirmed; else the binding is withheld.
		authority := false
		if !b.extra && d.choiceReason == manualIncluded && s.classify(boundCred, in.Model, now, true).Blocked {
			yields = &leaving{MoveQuota, s.classifyLocked(boundCred, in.Model, now).Reason}
		}
		if b.extra && d.extra.qualified && !s.includedForLocked(boundCred, d.extra.models, now) {
			if r := s.readyForLocked(ranked, b.AuthID, d.extra.models, now); r != nil {
				best, yields = *r, &leaving{MoveQuota, s.classifyLocked(boundCred, in.Model, now).Reason}
			} else if authority = includedReason(ranked, now) == "" && s.authorizedLocked(d.extra, boundCred, now); !authority && !b.confirmedFor(d.extra.models) {
				return s.unboundLocked(d, in, ranked, b, boundCred, bound, now)
			}
		}
		if yields == nil {
			d.Outcome, d.AuthID, d.ReasonCode, d.Reason, d.episode = OutcomeKeep, b.AuthID, DecisionKept, b.Reason, e
			if b.Reason == switchedReason {
				d.Params = map[string]string{"switched": "true"}
			}
			if authority {
				d.ExtraUsagePermission = ExtraUsageAutomatic
			}
			return s.chooseLocked(d)
		}
	}
	if b != nil && !bound {
		d.Rows = append(d.Rows, DecisionRow{AuthID: b.AuthID, ReasonCode: DecisionUnseen, Reason: "not offered",
			Params: map[string]string{"move": s.leftOutLocked(b.AuthID).kind}})
		// The episode keeps the request on its account until it is offered again.
		if e != nil && e.tries < retries && now.Before(e.giveUp()) {
			d.Outcome, d.ReasonCode, d.Reason, d.RetryAt, d.episode = OutcomeDecline, DecisionRetry, s.declineLocked(e, in.Model, now, in.Candidates), e.giveUp(), e
			d.Params = map[string]string{"account": e.account, "failure": e.cause.Kind}
			return d
		}
		// The attempt just answered with it may have failed: its record decides, unless the retry
		// is off and no record can start an episode.
		if e == nil && mayWait && !s.inflight[ek].IsZero() && s.cfg.Recovery.RetryWindowSeconds > 0 {
			d.Outcome, d.ReasonCode, d.Reason = OutcomeWait, DecisionWait, "waiting for the record of the attempt just answered with the bound account"
			d.Params = map[string]string{"account": b.AuthID}
			return d
		}
	}
	if yields == nil {
		s.preferInto(&d, &best, ranked, in.Candidates, "", now)
	}
	d.Outcome, d.AuthID, d.ReasonCode, d.Reason = OutcomePick, best.ID, DecisionNew, best.Reason
	switch {
	case yields != nil:
		d.why = *yields
	case refused:
		d.why = leaving{MoveQuota, s.classifyLocked(boundCred, in.Model, now).Reason}
	case resting:
		d.why = leaving{kind: MoveRest}
	case hung:
		d.why = leaving{kind: MoveHung}
	case b != nil && !bound:
		d.why = s.leftOutLocked(b.AuthID)
	case bound:
		d.why = leaving{MoveIdle, s.classifyLocked(boundCred, in.Model, now).Reason}
	}
	if b != nil {
		s.leftLocked(&d, b)
	}
	return s.chooseLocked(d)
}

// leftLocked words a pick that leaves the binding b, from d.why.
func (s *State) leftLocked(d *Decision, b *Binding) {
	d.ReasonCode = DecisionLeft
	d.Params = map[string]string{"from": b.AuthID, "move": d.why.kind}
	if d.why.reason != "" {
		d.Params["cause"] = d.why.reason
	}
	if d.why.kind == MoveIdle {
		d.Reason = "moved while idle; " + d.Reason
	} else {
		d.Reason = "previous account unavailable; " + d.Reason
	}
}

// preferInto puts the account the extra usage preference prefers first, where it prefers one: a
// fresh choice at a qualified main pick among offered accounts none of which can serve on included
// quota (extra.go). skip is an account it may not prefer.
func (s *State) preferInto(d *Decision, best *Ranked, ranked []Ranked, cands []Candidate, skip string, now time.Time) {
	if r := s.preferLocked(d.extra, ranked, cands, skip, now); r != nil {
		*best = *r
		d.ExtraUsagePermission = ExtraUsageAutomatic
		rankFirst(d.Rows, r.ID)
	}
}

// unboundLocked chooses for a pick whose session's extra-derived binding is withheld: as for a
// session with no binding, the binding's account taking no rank, and an account another rule
// authorizes as the only preference. The binding stays, to keep its origin.
func (s *State) unboundLocked(d Decision, in PickInput, ranked []Ranked, b *Binding, boundCred *Cred, bound bool, now time.Time) Decision {
	d.suppressed = true
	best := ranked[0]
	s.preferInto(&d, &best, ranked, in.Candidates, b.AuthID, now)
	d.Outcome, d.AuthID, d.ReasonCode, d.Reason = OutcomePick, best.ID, DecisionNew, best.Reason
	d.why = leaving{MoveQuota, s.classifyLocked(boundCred, in.Model, now).Reason}
	if !bound {
		d.why = s.leftOutLocked(b.AuthID)
		d.Rows = append(d.Rows, DecisionRow{AuthID: b.AuthID, ReasonCode: DecisionUnseen, Reason: "not offered",
			Params: map[string]string{"move": d.why.kind}})
	}
	if best.ID != b.AuthID {
		s.leftLocked(&d, b)
	}
	return s.chooseLocked(d)
}

// chooseLocked marks the chosen row. Only explanations need a preflight.
func (s *State) chooseLocked(d Decision) Decision {
	for i := range d.Rows {
		if r := &d.Rows[i]; r.Offered && r.AuthID == d.AuthID {
			r.Chosen = true
		}
	}
	return d
}

// rowsLocked are the ranked offer as rows, with each rank's code and parameters.
func (s *State) rowsLocked(ranked []Ranked) []DecisionRow {
	rows := make([]DecisionRow, 0, len(ranked)+1)
	for i, r := range ranked {
		row := DecisionRow{AuthID: r.ID, Order: i + 1, Offered: true, Tier: r.Tier, ReasonCode: r.Code, Reason: r.Reason,
			BackAt: r.BackAt, blocked: r.Blocked, resting: r.Resting}
		params := map[string]string{}
		if r.Window != "" {
			params["window"] = r.Window
		}
		switch r.Code {
		case RankReady:
			if !r.reset.IsZero() {
				params["reset_at"] = r.reset.UTC().Format(time.RFC3339)
			}
		case RankLow:
			params["floor_percent"] = strconv.FormatFloat(s.cfg.MinFiveHourLeftPercent, 'f', -1, 64)
		case RankResting:
			params["until"] = r.BackAt.UTC().Format(time.RFC3339)
		}
		if !r.BackAt.IsZero() && (r.Code == RankUsedUp || r.Code == RankLow) {
			params["back_at"] = r.BackAt.UTC().Format(time.RFC3339)
		}
		if r.order != nil {
			r.order.params(params)
		}
		if len(params) > 0 {
			row.Params = params
		}
		rows = append(rows, row)
	}
	return rows
}

// decorateLocked adds to a decision what a reader needs and the pick does not: labels, the age of
// each row's evidence, the takeover account, Claude extra usage as read, and what the pick may
// still learn first. It changes nothing.
func (s *State) decorateLocked(d *Decision, in PickInput, now time.Time) {
	labels := labelsOf(s.offerViewLocked(in.Candidates))
	d.Label = labels[d.AuthID]
	for i := range d.Rows {
		r := &d.Rows[i]
		r.Label = labels[r.AuthID]
		c := s.creds[r.AuthID]
		if c == nil {
			continue
		}
		r.ReadAt = s.readAtLocked(c, in.Model, now)
		if c.Provider == "claude" {
			r.ExtraUsage = s.extraUsage(s.sameAccountLocked(c), now)
		}
	}
	if d.Bound != "" {
		d.Takeover = s.takeoverAt(d.Bound, in.Model, now, in.Candidates)
	}
	if d.Provider != "" {
		d.Warnings = s.orderWarningsLocked(s.cfg.AccountOrder, d.Provider)
	}
	if (d.Outcome == OutcomePick || d.Outcome == OutcomeKeep) && s.needsQuotaReadLocked(in, now) {
		d.Uncertain = append(d.Uncertain, UncertainRead)
	}
}

// readAtLocked is the oldest reading a rank of c for model rests on, zero for none.
func (s *State) readAtLocked(c *Cred, model string, now time.Time) time.Time {
	kinds := []string{KindWeekly, KindFiveHour}
	if bucket := ModelBucket(model); bucket != "" && c.Provider == "claude" {
		kinds = append(kinds, bucket)
	}
	if c.Provider == "codex" {
		for kind, w := range c.Windows {
			if !weeklyViewKind(kind) && w.Family == "" && w.Slot != "" {
				kinds = append(kinds, kind)
			}
		}
	}
	var oldest time.Time
	for _, kind := range kinds {
		if w, ok := c.at(kind, now); ok && !w.ObservedAt.IsZero() && (oldest.IsZero() || w.ObservedAt.Before(oldest)) {
			oldest = w.ObservedAt
		}
	}
	return oldest.UTC()
}

// sameAccountLocked is c with the sign-ins of the same verified account, for reading what they
// share once.
func (s *State) sameAccountLocked(c *Cred) []*Cred {
	identity := s.servingIDs[c.ID]
	if identity.account == "" {
		return []*Cred{c}
	}
	var group []*Cred
	for id, other := range s.creds {
		if s.servingIDs[id] == identity {
			group = append(group, other)
		}
	}
	sort.Slice(group, func(i, j int) bool { return group[i].ID < group[j].ID })
	return group
}

// previewSession stands for a session the proxy has not seen: no binding is ever kept under it.
const previewSession = "quota-pilot:preview"

// previewLocked is the decision a request for model would meet now, for a new session or the
// session named (its raw id), assuming the registered, enabled accounts outside a known proxy cooldown.
func (s *State) previewLocked(provider, model, session string, v ServingView, now time.Time) *Decision {
	var cands []Candidate
	var left []DecisionRow
	var uncertain []string
	for _, row := range v.Rows {
		if _, held := s.inventory[row.ID]; !held {
			continue
		}
		switch row.Status {
		case "disabled":
			left = append(left, DecisionRow{AuthID: row.ID, ReasonCode: DecisionDisabled, Reason: "disabled"})
		case "not_registered":
			left = append(left, DecisionRow{AuthID: row.ID, ReasonCode: DecisionUnserved, Reason: "the proxy does not serve the model with it"})
		default:
			if c := s.creds[row.ID]; c != nil && c.Unavailable && now.Before(c.NextRetryAfter) {
				r := s.classify(c, model, now, true)
				at := c.NextRetryAfter
				if r.Blocked && (r.BackAt.IsZero() || r.BackAt.After(at)) {
					at = r.BackAt
				}
				left = append(left, DecisionRow{AuthID: row.ID, ReasonCode: StopCooling, Reason: "proxy cooldown", BackAt: at, blocked: r.Blocked})
			} else {
				cands = append(cands, Candidate{ID: row.ID, Provider: provider})
			}
			if row.Status == StopUnchecked && !slices.Contains(uncertain, UncertainRegistry) {
				uncertain = append(uncertain, UncertainRegistry)
			}
		}
	}
	if len(cands) > 0 {
		uncertain = append([]string{UncertainOffer}, uncertain...)
	}
	if !s.inventoryLoaded {
		uncertain = append(uncertain, UncertainInventory)
	}
	canonical := previewSession
	if session != "" {
		canonical = rootFromRaw(session)
		if s.sessions[canonical] == nil {
			uncertain = append(uncertain, UncertainSession)
		}
	}
	in := PickInput{Provider: provider, Model: model, Canonical: canonical, Candidates: cands}
	d := s.decideLocked(in, now, true)
	d.Session, d.Offer, d.ExtraUsageCheck = session, "assumed", nil
	sort.Slice(left, func(i, j int) bool { return left[i].AuthID < left[j].AuthID })
	for _, row := range left {
		if row.AuthID == d.Bound && len(d.Rows) > 0 && d.Rows[len(d.Rows)-1].ReasonCode == DecisionUnseen {
			d.Rows = d.Rows[:len(d.Rows)-1]
		}
	}
	d.Rows = append(d.Rows, left...)
	s.decorateLocked(&d, in, now)
	d.Uncertain = append(uncertain, d.Uncertain...)
	d.Stop = s.stopLocked(&d, v.Status, now)
	return &d
}
