package core

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// Each requested model owns its replacement order (docs/adr/0015): a request reads
// only the order of the fallback_map source it matches, once, and never a destination's own order.
// replacementLocked walks it for the route and for the previews alike, changing nothing.

// Outcomes of a walk (Replacement.Outcome).
const (
	ReplaceRequested = "requested" // the request runs on the model it asked for
	ReplaceTarget    = "replace"   // a local automatic replacement runs instead
)

// Why a walk ends where it does (Replacement.ReasonCode), each beside its sentence.
const (
	ReplaceUnrouted        = "provider_unrouted" // quota-pilot routes Claude and Codex requests only
	ReplaceObserved        = "provider_observed" // a Google product: no replacement is verified
	ReplaceNoRule          = "no_rule"           // no source matches the requested model
	ReplaceRuleEmpty       = "rule_empty"        // the matched source lists no replacement
	ReplaceNotMain         = "not_main"          // reason_params.why: not a qualified main turn
	ReplaceSourceAvailable = "source_available"  // an account serving the model can still serve it
	ReplaceSourceUnread    = "source_unread"     // some serving account's reading is missing or stale
	ReplaceSourceUnchecked = "source_unchecked"  // the accounts serving the model are not all known
	ReplaceSourceUnserved  = "source_unserved"   // no enabled account serves the model
	ReplaceHeld            = "route_held"
	ReplaceExtraServes     = "same_model_extra" // a payer rule lets an account serve the model on extra usage
	ReplaceChosen          = "replaced"         // reason_params.model: the step chosen
	ReplaceOrderSpent      = "order_spent"      // every step was used up or not served
	ReplaceStepStopped     = "step_stopped"     // reason_params.step: the position of the step that stopped the walk
)

// Outcomes of one step (ReplacementStep.Outcome).
const (
	StepChosen     = "chosen"
	StepSkipped    = "skipped"     // known unusable: the walk goes on to the next step
	StepStopped    = "stopped"     // it cannot be checked or used safely: the walk ends here
	StepNotReached = "not_reached" // the walk ended before it
)

// Why a step comes out as it does (ReplacementStep.ReasonCode).
const (
	StepReplacement    = "replacement_chosen"
	StepCrossing       = "crossing_inactive"   // no manual offer for this destination
	StepUnverified     = "crossing_unverified" // a Google product: a route there is not verified
	StepMappedAlert    = "mapped_alert"        // another provider: the band's manual use alert
	StepTransferManual = "transfer_manual"     // another provider: manual mode keeps the band's switch menu only
	StepTransferOff    = "transfer_off"        // another provider: the policy turns routes there off
	StepAsk            = "ask_unavailable"     // a step that asks: no confirmation exists in this build
	StepUnread         = "target_unread"
	StepUnchecked      = "target_unchecked" // the accounts serving it are not all known
	StepUnserved       = "target_unserved"  // no enabled account serves it
	StepUsedUp         = "target_used_up"   // every account serving it is used up, a shared limit included
	StepContextUnknown = "context_unknown"  // its context size is not known
	StepTooLong        = "target_unfit"     // reason_params.need, limit: the conversation does not fit it
	StepWalkEnded      = "not_reached"
)

var replaceReasons = map[string]string{
	ReplaceUnrouted:        "quota-pilot replaces the models of Claude and Codex requests only",
	ReplaceObserved:        "replacing a model from this Google product is not verified",
	ReplaceNoRule:          "no replacement order matches this model",
	ReplaceRuleEmpty:       "the replacement order of this model is empty",
	ReplaceNotMain:         "only a main turn from a caller the proxy accepted can take a replacement",
	ReplaceSourceAvailable: "an account serving this model can still serve it",
	ReplaceSourceUnread:    "a reading of an account serving this model is missing or stale",
	ReplaceSourceUnchecked: "the accounts serving this model are not all known",
	ReplaceSourceUnserved:  "no enabled account serves this model",
	ReplaceHeld:            "the session keeps its route",
	ReplaceExtraServes:     "a payer rule lets an account serve this model on Claude extra usage first",
	ReplaceChosen:          "used up on every account; automatic replacement",
	ReplaceOrderSpent:      "used up on every account; no replacement is available",
	ReplaceStepStopped:     "the order stopped at a replacement step",
	StepReplacement:        "the first step that can serve",
	StepCrossing:           "no manual offer for this destination",
	StepUnverified:         "a replacement on this Google product is not verified",
	StepMappedAlert:        "available by hand from the band's use alert",
	StepTransferManual:     "in manual mode only the band's switch menu goes to another provider",
	StepTransferOff:        "routes to another provider are off in the policy",
	StepAsk:                "use automatic replacement within a provider",
	StepUnread:             "the replacement model has no fresh quota reading",
	StepUnchecked:          "the accounts serving this model are not all known",
	StepUnserved:           "no enabled account serves this model",
	StepUsedUp:             "used up on every account serving it",
	StepContextUnknown:     "its context size is not known",
	StepTooLong:            "the conversation is too long for it",
	StepWalkEnded:          "the walk ended before this step",
}

// Replacement is one walk of a requested model's replacement order: the source it matched, what
// came of the model itself, and each step with what came of it.
type Replacement struct {
	Provider   string            `json:"provider"`
	Model      string            `json:"model"`
	Source     string            `json:"source,omitempty"`
	Shadowed   []string          `json:"shadowed,omitempty"`
	Outcome    string            `json:"outcome"`
	ReasonCode string            `json:"reason_code"`
	Reason     string            `json:"reason"`
	Params     map[string]string `json:"reason_params,omitempty"`
	Steps      []ReplacementStep `json:"steps"`
	// Uncertain names what a preview takes as given (UncertainCaller).
	Uncertain []string `json:"uncertain,omitempty"`

	chosen *policy.Target
	// spent: every account known to serve the model is known used up.
	spent bool
	// reserved: the owner's one-turn preference, not an automatic rule, serves the model.
	reserved bool
}

// ReplacementStep is one destination of the order as the walk met it.
type ReplacementStep struct {
	Provider   string            `json:"provider"`
	Model      string            `json:"model"`
	Mode       string            `json:"mode"`
	Outcome    string            `json:"outcome"`
	ReasonCode string            `json:"reason_code"`
	Reason     string            `json:"reason"`
	Params     map[string]string `json:"reason_params,omitempty"`
	// After is the step, counted from 1, that stops the walk before this one; 0 while it can run.
	After int `json:"after,omitempty"`
}

// walkStop is the step that stops a walk over an order, a question or missing proof, and why: no
// later step runs. A step the walk would choose leaves the later ones as backups, eligible once
// its target runs out. At is -1 when no step stops it.
type walkStop struct {
	at     int
	code   string
	params map[string]string
}

func (s *State) walkStopLocked(in walkInput, order []policy.Target, now time.Time) walkStop {
	for i, t := range order {
		if outcome, code, params := s.stepLocked(in, t, now); outcome == StepStopped {
			return walkStop{i, code, params}
		}
	}
	return walkStop{at: -1}
}

// after is the step, counted from 1, that stops the walk before step i; 0 while step i can run.
func (w walkStop) after(i int) int {
	if w.at >= 0 && i > w.at {
		return w.at + 1
	}
	return 0
}

// UncertainCaller: a preview names no caller, so it walks as a qualified main turn whose caller no
// payer rule names.
const UncertainCaller = "caller_assumed"

// walkInput is what a walk reads of the request.
type walkInput struct {
	provider, model string
	need            int // the tokens the turn needs on a replacement
	held            bool
	accepted        bool
	notMain         string // empty for a qualified main turn
	identity        RouteIdentity
	facts           RequestFacts
}

// replacementLocked walks the requested model's own order under the running policy: the source
// must be used up on every account serving it, on fresh readings of a known membership, with no
// automatic payer rule to serve it on extra usage first; then the first step that is local,
// automatic, served, not used up and fits is chosen. It reads and changes nothing else.
func (s *State) replacementLocked(in walkInput, now time.Time) Replacement {
	w := Replacement{Provider: in.provider, Model: in.model, Outcome: ReplaceRequested, Steps: []ReplacementStep{}}
	keys := policy.Matches(s.cfg.ReplacementOrder, in.provider, in.model)
	found := len(keys) > 0
	if found {
		w.Source, w.Shadowed = keys[0], keys[1:]
	}
	order := s.cfg.ReplacementOrder[w.Source]
	stop := s.walkStopLocked(in, order, now)
	// A step on another provider never runs on its own, so it says why from the start, reached or not;
	// so does the step that stops the walk.
	for i, t := range order {
		code, params := StepWalkEnded, map[string]string(nil)
		switch {
		case i == stop.at:
			code, params = stop.code, stop.params
		case t.Provider != in.provider:
			code = s.crossingLocked(in, t, now)
		}
		w.Steps = append(w.Steps, ReplacementStep{Provider: t.Provider, Model: t.Model, Mode: t.Mode, Outcome: StepNotReached,
			ReasonCode: code, Reason: replaceReasons[code], Params: params, After: stop.after(i)})
	}
	end := func(code string, params map[string]string) Replacement {
		w.ReasonCode, w.Reason, w.Params = code, replaceReasons[code], params
		return w
	}
	switch {
	case Observed(in.provider):
		return end(ReplaceObserved, nil)
	case !slices.Contains(policy.OrderProviders, in.provider):
		return end(ReplaceUnrouted, nil)
	case in.held:
		return end(ReplaceHeld, nil)
	case !found:
		return end(ReplaceNoRule, nil)
	case len(order) == 0:
		return end(ReplaceRuleEmpty, nil)
	case in.notMain != "":
		return end(ReplaceNotMain, map[string]string{"why": in.notMain})
	}
	v := s.servingLocked(in.provider, in.model, now)
	w.spent = spentOn(v)
	switch {
	case v.Status == StopUnchecked:
		return end(ReplaceSourceUnchecked, nil)
	case v.Status == StopUnserved:
		return end(ReplaceSourceUnserved, nil)
	case v.Health == "healthy":
		return end(ReplaceSourceAvailable, nil)
	case v.Health != "exhausted":
		return end(ReplaceSourceUnread, nil)
	}
	if in.provider == "claude" && len(s.cfg.ClaudeExtraUsage) > 0 {
		seats, why := s.payerSeatsLocked(in.model, now)
		if why == "" {
			w.reserved = s.pendingPayerLocked(in, seats, now)
			if w.reserved || s.routeExtraLocked(in, seats, now) {
				return end(ReplaceExtraServes, nil)
			}
		}
	}
	for i, t := range order {
		step := &w.Steps[i]
		outcome, code, params := s.stepLocked(in, t, now)
		step.Outcome, step.ReasonCode, step.Reason, step.Params = outcome, code, replaceReasons[code], params
		switch {
		case outcome == StepChosen:
			w.chosen = &order[i]
			w.Outcome = ReplaceTarget
			return end(ReplaceChosen, map[string]string{"model": t.Model})
		case outcome == StepStopped:
			return end(ReplaceStepStopped, map[string]string{"step": strconv.Itoa(i + 1)})
		}
	}
	return end(ReplaceOrderSpent, nil)
}

// A supported, actionable question stops at the user's choice. A disabled
// or unavailable question leaves later rows reachable. Uncertainty stops.
func (s *State) stepLocked(in walkInput, t policy.Target, now time.Time) (outcome, code string, params map[string]string) {
	if t.Provider != in.provider {
		code = s.crossingLocked(in, t, now)
		switch code {
		case StepTransferManual, StepTransferOff, StepUsedUp, StepUnserved, StepCrossing, StepUnverified:
			return StepSkipped, code, nil
		case StepMappedAlert:
			if limit := s.contextLengthLocked(t.Model); limit == 0 {
				return StepStopped, StepContextUnknown, nil
			} else if in.need > limit {
				return StepStopped, StepTooLong, map[string]string{"need": strconv.Itoa(in.need), "limit": strconv.Itoa(limit)}
			}
		}
		return StepStopped, code, nil
	}
	if t.Mode != "auto" {
		return StepSkipped, StepAsk, nil
	}
	v := s.servingLocked(t.Provider, t.Model, now)
	switch {
	case v.Status == StopUnchecked:
		return StepStopped, StepUnchecked, nil
	case v.Status == StopUnserved:
		return StepSkipped, StepUnserved, nil
	case v.Health == "exhausted":
		return StepSkipped, StepUsedUp, nil
	case v.Health != "healthy":
		return StepStopped, StepUnread, nil
	}
	limit := s.contextLengthLocked(t.Model)
	switch {
	case limit == 0:
		return StepStopped, StepContextUnknown, nil
	case in.need > limit:
		return StepStopped, StepTooLong, map[string]string{"need": strconv.Itoa(in.need), "limit": strconv.Itoa(limit)}
	}
	return StepChosen, StepReplacement, nil
}

// crossingLocked is why a step on another provider does not run: a Google product's is never
// verified, whatever the mode; else what the transfer mode leaves of the existing manual routes,
// and, in suggest mode, whether the band can offer the target.
func (s *State) crossingLocked(in walkInput, t policy.Target, now time.Time) string {
	switch {
	case Observed(t.Provider):
		return StepUnverified
	case s.cfg.Transfer == TransferOff:
		return StepTransferOff
	case s.cfg.Transfer == TransferManual && !in.accepted:
		return StepTransferManual
	case in.provider == "claude" && t.Provider == "codex" && t.Mode == "ask":
		if !s.providerAvailableLocked(t.Provider) {
			return StepUnserved
		}
		v := s.servingLocked(t.Provider, t.Model, now)
		switch {
		case v.Status == StopUnserved:
			return StepUnserved
		case v.Status == StopUnchecked:
			return StepUnchecked
		case v.Health == "exhausted":
			return StepUsedUp
		case v.Health != "healthy":
			return StepUnread
		}
		return StepMappedAlert
	}
	return StepCrossing
}

// spentOn is whether at least one account is known to serve the model and every such account is
// known used up.
func spentOn(v ServingView) bool {
	n := 0
	for _, row := range v.Rows {
		if row.Status != "serving" {
			continue
		}
		if row.Health != "exhausted" {
			return false
		}
		n++
	}
	return n > 0
}

// note is the walk's word for the session's route note: why a model that ran out took no
// replacement; "" when it took one, when there was nothing to replace, and while an account
// serving the model may still serve it (a reading or a membership the walk cannot check stops it
// all the same), a payer rule serves it on extra usage, or the walk stops at the step that keeps
// the band's use alert, which says it instead.
func (w Replacement) note() string {
	switch w.ReasonCode {
	case ReplaceHeld, ReplaceChosen, ReplaceUnrouted, ReplaceObserved, ReplaceNoRule, ReplaceRuleEmpty, ReplaceNotMain, ReplaceSourceAvailable, ReplaceExtraServes:
		return ""
	case ReplaceSourceUnchecked, ReplaceSourceUnread:
		if !w.spent {
			return ""
		}
	case ReplaceStepStopped:
		for _, step := range w.Steps {
			if step.Outcome == StepStopped {
				if step.ReasonCode == StepMappedAlert {
					return ""
				}
				return w.Model + " is used up; its replacement " + step.Model + " cannot run: " + step.Reason
			}
		}
	case ReplaceOrderSpent:
		return w.Model + " is used up; no replacement is available"
	}
	return "no automatic replacement for " + w.Model + ": " + w.Reason
}

// routePlan decides whether to keep a route, return to the request
// or follow its order. Only Route acts on a refresh or ends the route.
// The preview has no caller authority. The band uses the owner's last facts.
type routePlan struct {
	walk    Replacement
	held    Route
	end     string
	refresh bool
}

func (s *State) preRouteLocked(root string, in walkInput, readFailed bool, now time.Time) routePlan {
	var plan routePlan
	if r, ok := s.routeOfLocked(root, in.model); root != "" && ok {
		if !r.current(s.cfg) {
			plan.end = "policy"
		} else if r.Auto && in.notMain == "" {
			// An active automatic fallback yields to a one-turn reservation alone.
			if !readFailed && len(s.cfg.ClaudeExtraUsage) > 0 {
				if w := s.replacementLocked(in, now); w.reserved {
					return routePlan{walk: w}
				}
			}
			r.unreviewed = readFailed
			if !readFailed {
				end, refresh := s.autoReviewLocked(r, in.provider, in.model, now)
				plan.refresh = refresh
				if end {
					plan.end = "auto"
				}
			}
		}
		if plan.end == "" {
			plan.held = r
			in.held = true
		}
	}
	plan.walk = s.replacementLocked(in, now)
	return plan
}

func (w Replacement) offer() *FallbackOffer {
	for _, step := range w.Steps {
		if step.Outcome == StepStopped && step.ReasonCode == StepMappedAlert {
			return &FallbackOffer{Provider: step.Provider, Model: step.Model}
		}
	}
	return nil
}

// ReplacementWarnings is advisory. A registration can disappear between
// saving and dispatch. Keep such rules editable, including suspended ones.
func (s *State) ReplacementWarnings(cfg Config, sources []string) []*policy.Problem {
	if len(sources) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	running := s.cfg
	s.cfg = cfg.Normalized()
	defer func() { s.cfg = running }()
	registered := s.registeredLocked()
	matches, wins := map[string]bool{}, map[string]bool{}
	for provider, models := range registered {
		for _, model := range models {
			for i, key := range policy.Matches(cfg.ReplacementOrder, provider, model) {
				matches[key] = true
				if i == 0 {
					wins[key] = true
				}
			}
		}
	}
	var warnings []*policy.Problem
	now := s.now()
	for index, key := range sources {
		provider, source, _ := strings.Cut(key, ":")
		at := fmt.Sprintf("policy.fallback_map[%d]", index)
		switch {
		case len(cfg.ReplacementOrder[key]) == 0:
		case !wins[key] && matches[key]:
			warnings = append(warnings, &policy.Problem{Path: at, Code: "source_shadowed"})
		case !wins[key]:
			warnings = append(warnings, &policy.Problem{Path: at, Code: "source_missing"})
		case !strings.HasSuffix(source, "*") && ProviderOfModel(source) != provider:
			warnings = append(warnings, &policy.Problem{Path: at, Code: "source_unrecognized"})
		}
		stop := s.walkStopLocked(walkInput{provider: provider}, cfg.ReplacementOrder[key], now)
		for row, target := range cfg.ReplacementOrder[key] {
			path := fmt.Sprintf("%s[%d].model", at, row)
			warn := func(code string) { warnings = append(warnings, &policy.Problem{Path: path, Code: code}) }
			if stop.after(row) > 0 {
				warn("step_unreachable")
			}
			v := s.servingLocked(target.Provider, target.Model, now)
			switch {
			case v.Status == StopUnchecked:
				warn(StepUnchecked)
			case v.Status == StopUnserved:
				warn(StepUnserved)
			case cfg.ContextLimit(target.Model).Tokens == 0:
				warn(StepContextUnknown)
			case v.Health == "unknown":
				warn(StepUnread)
			}
		}
	}
	return warnings
}
