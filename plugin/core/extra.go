package core

import (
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
	ExtraVariant    = "extra_model_variant"      // reason_params.kind: variant (a suffix or a 1M beta) or alias
	ExtraUncovered  = "extra_model_uncovered"    // reason_params.role: main, advisor or fallback
	ExtraInactive   = "extra_scope_inactive"     // reason_params.why: unknown_selector, scope_mismatch or no_scope
)

var extraCheckReasons = map[string]string{
	ExtraUnjoined:   "the pick names no request quota-pilot read; no extra usage preference",
	ExtraUnverified: "not a standard main turn quota-pilot can check; no extra usage preference",
	ExtraVariant:    "the request asks for a variant or an alias of its model, which no payer rule covers",
	ExtraUncovered:  "the request names a model no payer rule covers",
	ExtraInactive:   "no payer rule names this caller's selector",
}

// ExtraUsageAutomatic is a decision's extra_usage_permission when an automatic payer rule decided
// the account: the pick serves where Claude may charge extra usage.
const ExtraUsageAutomatic = "automatic"

// ExtraCheck is why the extra usage preference cannot act on a pick, by code and parameters, with
// the sentence for readers that know no code. It is given only while an automatic payer rule is in
// effect.
type ExtraCheck struct {
	ReasonCode string            `json:"reason_code"`
	Reason     string            `json:"reason"`
	Params     map[string]string `json:"reason_params,omitempty"`
}

func extraCheck(code, param, value string) *ExtraCheck {
	c := &ExtraCheck{ReasonCode: code, Reason: extraCheckReasons[code]}
	if param != "" {
		c.Params = map[string]string{param: value}
	}
	return c
}

// SessionExtra is what the session's last main pick made of the preference while an automatic
// payer rule was in effect: the permission it served on, the account and why the preference did
// not act, if it did not. In memory only.
type SessionExtra struct {
	Permission string    `json:"permission"`
	AuthID     string    `json:"auth_id,omitempty"`
	At         time.Time `json:"at"`
	*ExtraCheck
}

// execution is what Intercept read of one execution, by the host's request id: the record each
// pick of that execution joins (joinLocked). In memory only, until traceTTL; an execution a success
// answered keeps its record only so that its id, used again, joins nothing.
type execution struct {
	at               time.Time
	root, model      string // its session's root and the model its picks name, after any route
	requested        string // the model the client named
	generation       uint64
	identity         RouteIdentity
	facts            RequestFacts
	shared, finished bool // a second intercept carried its id; a success answered it
	// What its picks decided: the account the preference chose at its last pick, "" when the
	// preference did not choose, and whether its session's extra-derived binding was withheld.
	placed     string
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

// extraEval is the preference's reading of one pick: whether an automatic rule is in effect, the
// execution it joined, whether it is a qualified main pick, and why no rule can authorize it.
type extraEval struct {
	active    bool
	exec      *execution
	qualified bool        // a standard main turn of the session's own thread, joined to its execution
	check     *ExtraCheck // why no rule can authorize the request; nil when one may
	models    []string
	rules     []policy.PayerRule // the automatic rules naming this caller's selector
}

// extraEvalLocked reads a pick for the preference. Without an automatic payer rule it is inactive
// and the pick runs as it always did.
func (s *State) extraEvalLocked(in PickInput, root string) extraEval {
	var rules []policy.PayerRule
	for _, r := range s.cfg.ClaudeExtraUsage {
		if r.Automatic && r.Mode == ModeStandard {
			rules = append(rules, r)
		}
	}
	if len(rules) == 0 || !slices.Contains(pickProviders(in), "claude") {
		return extraEval{}
	}
	e := extraEval{active: true, exec: s.joinLocked(in, root)}
	x := e.exec
	switch {
	case x == nil:
		e.check = extraCheck(ExtraUnjoined, "", "")
		return e
	case !x.identity.Main() || x.identity.Protocol != "claude" || in.Canonical != root:
		why := x.identity.Reason
		if why == "" {
			why = PurposeChild // joined on the session's root from another thread
		}
		e.check = extraCheck(ExtraUnverified, "why", why)
		return e
	case x.facts.Mode != ModeStandard:
		e.check = extraCheck(ExtraUnverified, "why", x.facts.Mode)
		return e
	}
	e.qualified, e.models = true, x.models()
	switch {
	case x.facts.Variant:
		e.check = extraCheck(ExtraVariant, "kind", "variant")
		return e
	case x.requested != x.model:
		e.check = extraCheck(ExtraVariant, "kind", "alias")
		return e
	}
	inactive := SelectorUnknown
	for _, r := range rules {
		ok, why := s.selectors.Match(r.PayerScope, x.identity.Scope)
		if ok {
			e.rules = append(e.rules, r)
		} else if why != SelectorUnknown {
			inactive = why
		}
	}
	if len(e.rules) == 0 {
		e.check = extraCheck(ExtraInactive, "why", inactive)
		return e
	}
	// One account's rules must cover every model the request names: the main model, then each
	// advisor's and each fallback's.
	var accounts []string
	for i, model := range e.models {
		var covered []string
		for _, r := range e.rules {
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
			e.check = extraCheck(ExtraUncovered, "role", role)
			return e
		}
	}
	return e
}

// authorizedLocked tells whether an automatic rule lets c serve this pick on its extra usage now:
// for every model the request names, a rule of this caller for c's verified account, and c's
// registration of that exact model; c enabled, not resting, and its seat's extra usage on with
// some of its limit left in a fresh reading. Nothing earlier supplies any of it.
func (s *State) authorizedLocked(e extraEval, c *Cred, now time.Time) bool {
	if !e.qualified || e.check != nil || c == nil || c.Provider != "claude" || c.Disabled || c.health.resting(now) {
		return false
	}
	reference := s.servingIDs[c.ID].reference
	if reference == "" {
		return false
	}
	for _, model := range e.models {
		if !slices.ContainsFunc(e.rules, func(r policy.PayerRule) bool { return r.AccountReference == reference && r.Model == model }) ||
			!slices.Contains(s.registry[c.ID].Models, model) {
			return false
		}
	}
	extra := s.extraUsage(s.sameAccountLocked(c), now)
	return extra.ReasonCode == "extra_usage_some_left" && !extra.Stale
}

// preferLocked is the account the preference puts first among the offered accounts that cannot
// serve on included quota: the first in rank order that a rule authorizes, other than skip. It
// applies only where every account offered is one of those: included service always comes first.
func (s *State) preferLocked(e extraEval, ranked []Ranked, cands []Candidate, skip string, now time.Time) *Ranked {
	if !e.qualified || e.check != nil || !ranked[0].Blocked {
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

// confirmedFor tells whether the baseline's own unbound order chose the binding's account for a
// request naming these models before.
func (b *Binding) confirmedFor(models []string) bool {
	for _, m := range models {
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
		b.extra, b.confirmed = true, nil
	case x.placed == "" && x.suppressed && b.extra:
		if b.confirmed == nil {
			b.confirmed = map[string]bool{}
		}
		for _, m := range x.models() {
			b.confirmed[m] = true
		}
	}
}

// noteExtraPickLocked keeps on the session what its last main pick made of the preference.
func (s *State) noteExtraPickLocked(in PickInput, root string, d Decision, e extraEval, now time.Time) {
	if !e.active || in.Canonical != root || e.exec != nil && e.exec.identity.Purpose != PurposeMain {
		return
	}
	if sess := s.sessions[root]; sess != nil {
		sess.extraPick = &SessionExtra{Permission: d.ExtraUsagePermission, AuthID: d.AuthID, At: now.UTC(), ExtraCheck: d.ExtraUsageCheck}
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
