package core

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// The automatic extra usage preference (docs/adr/0018): where an automatic payer rule covers a
// qualified main pick, an account whose Claude extra usage is on, with some of its limit left in a
// fresh reading, comes first among the offered accounts that cannot serve on included quota. It
// places, rechecks or suppresses nothing anywhere else, and starts nothing: no retry, attempt,
// stop, cooldown clear, crossing, timer or move of its own.

// Request modes: how a Claude request asks to be served, read from the request as the client sent
// it. Standard only for an encoding known to mean it; anything else is unknown.
const (
	ModeStandard = "standard"
	ModeFast     = "fast"
	ModeUnknown  = "unknown"
)

// RequestFacts is what one execution asks of the models it names, beside its main model: its mode,
// whether it asks for a variant of the main model (a 1M context, by a suffix or a beta), and the
// models its advisor tools and fallbacks name, each of which it may draw on.
type RequestFacts struct {
	Mode      string
	Variant   bool
	Advisors  []string
	Fallbacks []string
}

// Why the preference does not act on a pick (ExtraCheck.ReasonCode), each beside its sentence.
const (
	ExtraUnjoined   = "extra_pick_unjoined"      // the pick names no request quota-pilot read
	ExtraUnverified = "extra_request_unverified" // reason_params.why: fast, unknown, or why it is not a main turn
	ExtraVariant    = "extra_model_variant"      // reason_params.kind: variant (a suffix or a 1M beta), alias or route
	ExtraUncovered  = "extra_model_uncovered"    // reason_params.role: main, advisor or fallback
	ExtraInactive   = "extra_scope_inactive"     // reason_params.why: unknown_selector or scope_mismatch; none without a rule
)

var extraCheckReasons = map[string]string{
	ExtraUnjoined:   "the pick names no request quota-pilot read; no extra usage preference",
	ExtraUnverified: "not a standard main turn quota-pilot can check; no extra usage preference",
	ExtraVariant:    "the request asks for a variant or an alias of its model, which no payer rule covers",
	ExtraUncovered:  "the request names a model no payer rule of this permission covers",
	ExtraInactive:   "no payer rule of this permission names this caller's selector",
}

// extraRouteReason is ExtraVariant's sentence where a route, not the client, changed the model.
const extraRouteReason = "a route changed the session's model; the preference only places a request on the model it was sent for"

// ExtraUsageAutomatic is a decision's extra_usage_permission when an automatic payer rule decided
// the account: the pick serves where Claude may charge extra usage.
const ExtraUsageAutomatic = "automatic"

// ExtraCheck is why the extra usage preference cannot act on a pick, by code and parameters, with
// the sentence for readers that know no code. It is given only while an automatic payer rule is in
// effect or the session's binding is extra-derived, and for the manual verdict (ExtraManual).
type ExtraCheck struct {
	ReasonCode string            `json:"reason_code"`
	Reason     string            `json:"reason"`
	Params     map[string]string `json:"reason_params,omitempty"`
}

func extraCheck(code, param, value string) *ExtraCheck {
	c := &ExtraCheck{ReasonCode: code, Reason: extraCheckReasons[code]}
	if value != "" {
		c.Params = map[string]string{param: value}
	}
	return c
}

// Manual verdicts (ExtraManual.Verdict).
const (
	ManualOneChoice = "one_matching_choice" // a manual rule would permit one matching choice
	ManualNone      = "none"                // no manual rule would: its ExtraCheck says why
)

// ExtraManual is the conditional manual verdict of a pick: whether a manual payer rule would permit
// one matching choice for it. A choice requires a separate owned command (manual_extra.go).
type ExtraManual struct {
	Verdict string `json:"verdict"`
	*ExtraCheck
}

// SessionExtra is what the session's last main pick made of the preference while a payer rule was
// in effect or its binding was extra-derived: the permission it served on, the account, why the
// automatic preference did not act, if it did not, and the manual verdict. In memory only.
type SessionExtra struct {
	Permission string    `json:"permission"`
	AuthID     string    `json:"auth_id,omitempty"`
	At         time.Time `json:"at"`
	*ExtraCheck
	Manual *ExtraManual `json:"manual,omitempty"`
}

// execution is what Intercept read of one execution, by the host's request id: the record each
// pick of that execution joins (joinLocked). In memory only, until traceTTL; an execution a success
// answered keeps its record only so that its id, used again, joins nothing.
type execution struct {
	at               time.Time
	root, model      string // its session's root and the model its picks name, after any route
	requested        string // the model the client named
	routed           bool   // a route of the session sent it from requested to model
	generation       uint64
	identity         RouteIdentity
	facts            RequestFacts
	shared, finished bool // a second intercept carried its id; a success answered it
	// What its picks decided: the account the preference chose at its last pick, "" when the
	// preference did not choose, and whether its session's extra-derived binding was withheld.
	placed     string
	manual     bool // the last pick took the owned choice, so only its correlated success may move
	suppressed bool
}

// models are the models the execution names: its main model first, then its advisors' and its
// fallbacks'.
func (x *execution) models() []string {
	return append(append([]string{x.model}, x.facts.Advisors...), x.facts.Fallbacks...)
}

// noteExecutionLocked keeps what Intercept read of an execution under the host's request id. An id
// two intercepts carry is no one execution's.
func (s *State) noteExecutionLocked(in InterceptInput, generation uint64, now time.Time) {
	if in.RequestID == "" {
		return
	}
	if x := s.executions[in.RequestID]; x != nil {
		x.shared = true
		return
	}
	s.executions[in.RequestID] = &execution{at: now, root: in.Identity.Root, model: in.Model, requested: in.RequestedModel,
		generation: generation, identity: in.Identity, facts: in.Facts}
}

// noteRoutedLocked marks the execution of in as one a route sent to its model.
func (s *State) noteRoutedLocked(in InterceptInput) {
	if x := s.executions[in.RequestID]; x != nil && in.RequestID != "" {
		x.routed = true
	}
}

// joinLocked is the execution a pick belongs to: the one live record whose request id the pick's
// metadata carries, for the same root, model, caller scope and generation. No time, order, trace or
// session equality takes part, and a pick without an id joins nothing.
func (s *State) joinLocked(in PickInput, root string) *execution {
	x := s.executions[in.RequestID]
	if in.RequestID == "" || x == nil || x.shared || x.finished || x.root != root || x.model != in.Model ||
		x.identity.Scope == "" || x.identity.Scope != in.Scope || x.generation != s.generationLocked(root) {
		return nil
	}
	return x
}

// extraEval is the preference's reading of one pick: whether it reads the pick, whether the
// automatic preference reports on it, the execution it joined, whether it is a qualified main pick,
// why no automatic rule can authorize it and the manual verdict.
type extraEval struct {
	active    bool // a payer rule is in effect, or the session's binding is extra-derived
	automatic bool // an automatic rule is in effect, or the session's binding is extra-derived
	exec      *execution
	qualified bool        // a standard main turn of the session's own thread, joined to its execution
	check     *ExtraCheck // why no automatic rule can authorize the request; nil when one may
	manual    *ExtraManual
	models    []string
	rules     []policy.PayerRule // the automatic rules naming this caller's selector
}

// extraEvalLocked reads a pick for the preference. Without a payer rule, and on a binding the
// preference did not place, it is inactive and the pick runs as it always did. A binding it placed
// is read at every pick, rules or none, so that a revoked or suspended rule leaves it unsupported.
func (s *State) extraEvalLocked(in PickInput, root string, extraBound bool) extraEval {
	var auto, manual []policy.PayerRule
	for _, r := range s.cfg.ClaudeExtraUsage {
		if r.Mode == ModeStandard && r.Automatic {
			auto = append(auto, r)
		}
		if r.Mode == ModeStandard && r.Manual {
			manual = append(manual, r)
		}
	}
	if !slices.Contains(pickProviders(in), "claude") {
		return extraEval{}
	}
	// Keep the observation for first-rule discovery, without granting permission.
	if len(s.cfg.ClaudeExtraUsage) == 0 && !extraBound {
		return extraEval{exec: s.joinLocked(in, root)}
	}
	e := extraEval{active: true, automatic: len(auto) > 0 || extraBound, exec: s.joinLocked(in, root)}
	e.check = s.requestCheckLocked(&e, in, root)
	var manualCheck *ExtraCheck
	if e.check == nil {
		e.rules, e.check = s.coverLocked(auto, e)
		_, manualCheck = s.coverLocked(manual, e)
	} else {
		manualCheck = e.check
	}
	e.manual = &ExtraManual{Verdict: ManualOneChoice}
	if manualCheck != nil {
		e.manual = &ExtraManual{Verdict: ManualNone, ExtraCheck: manualCheck}
	}
	return e
}

// requestCheckLocked is why no rule of any permission can cover the request e joined: no
// execution, not a standard main turn, or a variant or an alias of its model. It marks a
// standard main turn qualified, with the models it names.
func (s *State) requestCheckLocked(e *extraEval, in PickInput, root string) *ExtraCheck {
	x := e.exec
	switch {
	case x == nil:
		return extraCheck(ExtraUnjoined, "", "")
	case !x.identity.Main() || x.identity.Protocol != "claude" || in.Canonical != root:
		why := x.identity.Reason
		if why == "" {
			why = PurposeChild // joined on the session's root from another thread
		}
		return extraCheck(ExtraUnverified, "why", why)
	case x.facts.Mode != ModeStandard:
		return extraCheck(ExtraUnverified, "why", x.facts.Mode)
	}
	e.qualified, e.models = true, x.models()
	switch {
	case x.facts.Variant:
		return extraCheck(ExtraVariant, "kind", "variant")
	case x.requested != x.model && x.routed:
		c := extraCheck(ExtraVariant, "kind", "route")
		c.Reason = extraRouteReason
		return c
	case x.requested != x.model:
		return extraCheck(ExtraVariant, "kind", "alias")
	}
	return nil
}

// coverLocked is which of one permission's rules name the caller's selector, and why none of them
// can authorize the request: one account's rules must cover every model it names, the main model,
// then each advisor's and each fallback's.
func (s *State) coverLocked(rules []policy.PayerRule, e extraEval) ([]policy.PayerRule, *ExtraCheck) {
	x := e.exec
	var named []policy.PayerRule
	inactive := ""
	for _, r := range rules {
		ok, why := s.selectors.Match(r.PayerScope, x.identity.Scope)
		if ok {
			named = append(named, r)
		} else if inactive == "" || why != SelectorUnknown {
			inactive = why
		}
	}
	if len(named) == 0 {
		return nil, extraCheck(ExtraInactive, "why", inactive)
	}
	var accounts []string
	for i, model := range e.models {
		var covered []string
		for _, r := range named {
			if r.Model == model && (i == 0 || slices.Contains(accounts, r.AccountReference)) {
				covered = append(covered, r.AccountReference)
			}
		}
		if accounts = covered; len(accounts) == 0 {
			role := "main"
			if i > 0 {
				role = "advisor"
				if i > len(x.facts.Advisors) {
					role = "fallback"
				}
			}
			return named, extraCheck(ExtraUncovered, "role", role)
		}
	}
	return named, nil
}

// authorizedLocked tells whether an automatic rule lets c serve this pick on its extra usage now:
// for every model the request names, a rule of this caller for c's verified account, and c's
// registration of that exact model; c enabled, not resting, and its seat's extra usage on with
// some of its limit left in a fresh reading. Nothing earlier supplies any of it.
func (s *State) authorizedLocked(e extraEval, c *Cred, now time.Time) bool {
	if !s.coveredLocked(e, c, now) {
		return false
	}
	extra := s.extraUsage(s.sameAccountLocked(c), now)
	return extra.ReasonCode == "extra_usage_some_left" && !extra.Stale
}

// coveredLocked is authorizedLocked without the reading: a rule of this caller for c's verified
// account names every model the request names, c registers each and is enabled and not resting. Only an
// account that is on pays: not one that is off, new, lent or taking over.
func (s *State) coveredLocked(e extraEval, c *Cred, now time.Time) bool {
	if !e.qualified || e.check != nil || c == nil || c.Provider != "claude" || c.Disabled || c.health.resting(now) ||
		s.standingLocked(c.Provider, c.ID, now).Use != UseOn {
		return false
	}
	reference := s.servingIDs[c.ID].reference
	if reference == "" || !s.registry[c.ID].matches(s.inventory[c.ID]) {
		return false
	}
	for _, model := range e.models {
		if !slices.ContainsFunc(e.rules, func(r policy.PayerRule) bool { return r.AccountReference == reference && r.Model == model }) ||
			!slices.Contains(s.registry[c.ID].Models, model) {
			return false
		}
	}
	return true
}

// Only an actionable automatic rule may defer a replacement. Unknown
// extra usage never prevents a walk to a healthy replacement.
func (s *State) routeExtraLocked(in walkInput, seats []Ranked, now time.Time) bool {
	x := &execution{model: in.model, requested: in.model, identity: in.identity, facts: in.facts}
	e := extraEval{exec: x}
	if s.requestCheckLocked(&e, PickInput{Canonical: in.identity.Root}, in.identity.Root) != nil {
		return false
	}
	var auto []policy.PayerRule
	for _, r := range s.cfg.ClaudeExtraUsage {
		if r.Mode == ModeStandard && r.Automatic {
			auto = append(auto, r)
		}
	}
	e.rules, e.check = s.coverLocked(auto, e)
	for _, r := range seats {
		if s.authorizedLocked(e, r.cred, now) && r.cred.refusedAt.IsZero() {
			return true
		}
	}
	return false
}

// preferLocked is the account the preference puts first among the offered accounts that cannot
// serve on included quota: the first in rank order that a rule authorizes, other than skip. It
// applies only where every account offered is one of those: included service always comes first.
func (s *State) preferLocked(e extraEval, ranked []Ranked, cands []Candidate, skip string, now time.Time) *Ranked {
	if !e.qualified || e.check != nil || includedReason(ranked, now) != "" {
		return nil
	}
	for i, r := range ranked {
		if r.ID == skip {
			continue
		}
		for _, c := range cands {
			if c.ID == r.ID && s.authorizedLocked(e, s.candidateLocked(c), now) {
				return &ranked[i]
			}
		}
	}
	return nil
}

// includedForLocked tells whether a fresh reading shows c with usable included quota for every
// model named: not used up, low positive included, and never unknown or stale.
func (s *State) includedForLocked(c *Cred, models []string, now time.Time) bool {
	for _, model := range models {
		if r := s.classifyLocked(c, model, now); c == nil || r.Blocked || r.Tier == 2 {
			return false
		}
	}
	return true
}

// readyForLocked is the offered account an extra-derived binding yields to: the first in rank order
// ready for the main model, with usable included quota for every other model the request names.
func (s *State) readyForLocked(ranked []Ranked, from string, models []string, now time.Time) *Ranked {
	for i, r := range ranked {
		if r.ID != from && r.Tier == 1 && !r.Blocked && !r.Resting && s.includedForLocked(s.creds[r.ID], models[1:], now) {
			return &ranked[i]
		}
	}
	return nil
}

// A manual placement has authority for one pick only. Confirmation of a
// main model with an advisor must not confirm the advisor as a main model,
// or any other combination. Preserve automatic-only sessions' existing keys.
func (b *Binding) confirmationKeys(models []string) []string {
	if !b.manualOrigin || len(models) == 0 {
		return models
	}
	others := slices.Clone(models[1:])
	slices.Sort(others)
	key, _ := json.Marshal(append([]string{models[0]}, slices.Compact(others)...))
	return []string{string(key)}
}

// confirmedFor tells whether the baseline's own unbound order chose the binding's account for a
// request naming these models before.
func (b *Binding) confirmedFor(models []string) bool {
	for _, m := range b.confirmationKeys(models) {
		if !b.confirmed[m] {
			return false
		}
	}
	return len(models) > 0
}

// rankFirst moves the chosen row to the front of the rows that cannot serve, where the preference
// put it, and numbers the offered rows again in pick order.
func rankFirst(rows []DecisionRow, id string) {
	at, first := -1, -1
	for i, r := range rows {
		if r.Offered && r.blocked && first < 0 {
			first = i
		}
		if r.Offered && r.AuthID == id {
			at = i
		}
	}
	if at < 0 || first < 0 || at <= first {
		return
	}
	chosen := rows[at]
	copy(rows[first+1:at+1], rows[first:at])
	rows[first] = chosen
	for i := range rows {
		if rows[i].Offered {
			rows[i].Order = i + 1
		}
	}
}

// noteOriginLocked keeps what an execution's success says of its session's binding: a choice the
// preference made, served, makes the binding extra-derived; the baseline's unbound order landing on
// a withheld extra-derived binding's own account confirms it for the models the request names.
func (s *State) noteOriginLocked(x *execution, provider, canonical, root, authID string) {
	b := s.bindings[provider+"|"+root]
	if canonical != root || b == nil || b.AuthID != authID {
		return
	}
	switch {
	case x.placed == authID && !b.extra:
		b.extra, b.manualOrigin, b.confirmed = true, x.manual, nil
	case x.placed == "" && x.suppressed && b.extra:
		if b.confirmed == nil {
			b.confirmed = map[string]bool{}
		}
		for _, m := range b.confirmationKeys(x.models()) {
			b.confirmed[m] = true
		}
	}
}

// noteExtraPickLocked keeps on the session what its last main pick made of the preference.
func (s *State) noteExtraPickLocked(in PickInput, root string, d Decision, e extraEval, now time.Time) {
	sess := s.sessions[root]
	if sess == nil || in.Canonical != root || e.exec != nil && e.exec.identity.Purpose != PurposeMain {
		return
	}
	sess.extraPick, sess.extraRequest = nil, e.exec
	if e.active {
		sess.extraPick = &SessionExtra{Permission: d.ExtraUsagePermission, AuthID: d.AuthID, At: now.UTC(), ExtraCheck: d.ExtraUsageCheck,
			Manual: e.manual}
	}
}

// sweepExecutionsLocked drops the records of executions older than traceTTL.
func (s *State) sweepExecutionsLocked(now time.Time) {
	for id, x := range s.executions {
		if now.Sub(x.at) > traceTTL {
			delete(s.executions, id)
		}
	}
}

// A long idle interval can extend ranking evidence, never spending authority. Nor can a used-up
// figure that a newer, lower reading contradicts, though it ranks until that reading is confirmed.
// At pick the actual offer replaces the tentative serving set.
func includedReason(ranked []Ranked, now time.Time) string {
	for _, r := range ranked {
		if !r.Blocked && r.Code != RankUnknown {
			return manualIncluded
		}
		if r.Code != RankUsedUp || r.cred == nil {
			return "included_unknown"
		}
		w, ok, waits := r.cred.settledAt(r.Window, now)
		if !ok || waits || now.Before(w.ObservedAt) || now.Sub(w.ObservedAt) > 25*time.Minute || r.cred.failedReadAt.After(w.ObservedAt) {
			return "included_unknown"
		}
	}
	return ""
}

func (s *State) payerSeatsLocked(model string, now time.Time) ([]Ranked, string) {
	rows, complete := s.servingRowsLocked("claude", modelKey(model), now)
	if len(rows) == 0 || !complete {
		return nil, "included_unknown"
	}
	var seats []Ranked
	for _, row := range rows {
		if row.Status != "serving" {
			continue
		}
		c := s.creds[row.ID]
		r := s.quotaRank(c, model, now, true)
		r.cred = c
		seats = append(seats, r)
	}
	return seats, includedReason(seats, now)
}
