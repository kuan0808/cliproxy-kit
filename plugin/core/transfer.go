package core

import (
	"maps"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// The existing manual routes across providers (docs/adr/0015): the band's mapped "use <model>"
// alert and its switch menu, as 0.4.1 has them. A policy's transfer mode only restricts them:
// suggest keeps both, manual keeps the menu, off denies every route to another provider and
// suspends one already running, keeping Back. Nothing here adds a destination, an offer or a
// reminder, and no policy step, alias, wildcard or command can make the alert appear where the
// legacy settings did not show it.

// Transfer modes (policy.transfer.mode).
const (
	TransferSuggest = "suggest"
	TransferManual  = "manual"
	TransferOff     = "off"
)

// transferOffNote is the route note, and the stop, of a session whose route to another provider the
// policy turned off: Back still ends it.
const transferOffNote = "Routes to another provider are off in the policy. Use back in the band to return to the model this session asks for."

// ownProviderLocked is the provider a session asks for: its requested model's, else the one that
// last served it.
func (s *State) ownProviderLocked(root string) string {
	sess := s.sessions[root]
	if sess == nil {
		return ""
	}
	if p := ProviderOfModel(sess.RequestedModel); p != "" {
		return p
	}
	return sess.Provider
}

// transferOffLocked is whether transfer mode off suspends the session's route r.
func (s *State) transferOffLocked(root string, r Route) bool {
	return s.cfg.Transfer == TransferOff && s.crossesLocked(root, r)
}

// crossesLocked reports a route the user chose to another provider than the requested model's.
func (s *State) crossesLocked(root string, r Route) bool {
	return !r.Auto && s.ownProviderLocked(root) != r.Provider
}

// keepLegacyAlertLocked keeps, as legacy settings give way to a policy, the fallback map they ran:
// the evidence a policy step needs to keep the alert (legacyStepLocked). Any other settings drop
// it; a policy taking over from a policy, or from the safe settings of a rejected start that left
// a saved record pending (Import), keeps it.
func (s *State) keepLegacyAlertLocked(next string) {
	switch {
	case next != "policy":
		s.legacyAlert = nil
	case s.cfg.Policy.Mode != "policy" && s.legacyAlert == nil:
		s.legacyAlert = nil
		if len(s.cfg.FallbackMap) > 0 {
			s.legacyAlert = maps.Clone(s.cfg.FallbackMap)
		}
	}
}

// legacyChain is the first destination on another provider that a fallback map leads to from model
// on provider, through the same provider's own entries, whatever their quota; and the entry the
// model itself matched. ok is false when the chain ends or loops before leaving the provider.
func legacyChain(m map[string]string, provider, model string) (key string, to Route, ok bool) {
	key, _, _ = fallbackOf(m, provider, model)
	seen := map[string]bool{provider + ":" + modelKey(model): true}
	for source, at := provider, model; ; {
		_, p, target := fallbackOf(m, source, at)
		switch {
		case p == "" || target == "" || seen[p+":"+modelKey(target)]:
			return key, Route{}, false
		case p != provider:
			return key, Route{Provider: p, Model: target}, true
		}
		seen[p+":"+modelKey(target)] = true
		source, at = p, target
	}
}

// within is whether every model the policy source matches, a model on provider is matched by the
// legacy key too: a policy may keep the alert for fewer models, never for more.
func within(source, provider, key string) bool {
	if key == provider {
		return true
	}
	_, pattern, _ := strings.Cut(source, ":")
	prefix, _ := strings.CutSuffix(pattern, "*")
	return prefix != "" && strings.HasPrefix(modelKey(prefix), key)
}

// legacyStepLocked is whether a policy step on another provider keeps the alert the legacy
// settings showed for the requested model (keepsAlert), from the recorded map.
func (s *State) legacyStepLocked(provider, model string, step policy.Target) bool {
	return keepsAlert(s.legacyAlert, s.cfg.ReplacementOrder, s.cfg.Transfer, provider, model, step)
}

// keepsAlert is whether a policy step on another provider keeps the alert the legacy map record
// showed for the requested model: in suggest mode, the rules' order names, as a step that asks, the
// first destination on another provider the map led to, and its source covers no model the
// recorded entry did not. It permits no route by itself.
func keepsAlert(record map[string]string, rules map[string][]policy.Target, transfer, provider, model string, step policy.Target) bool {
	if transfer != TransferSuggest || step.Provider == provider || step.Mode != "ask" {
		return false
	}
	key, to, ok := legacyChain(record, provider, model)
	if !ok || to.Provider != step.Provider || modelKey(to.Model) != modelKey(step.Model) {
		return false
	}
	source, _, found := policy.Rule(rules, provider, model)
	return found && within(source, provider, key)
}

// alertLocked is the band's "use <model>" alert for a session whose next model is used up on every
// account: without a policy what the flat fallback map offers, as in 0.4.1; under a policy in
// suggest mode only that same offer from the recorded map, while the policy still keeps it.
func (s *State) alertLocked(provider, model string, now time.Time) (Route, bool) {
	available := map[string]bool{}
	for _, c := range s.creds {
		available[c.Provider] = true
	}
	if s.cfg.Policy.Mode != "policy" {
		to, _ := s.fallbackLocked(s.cfg.FallbackMap, provider, model, available, now, false)
		return to, to.Model != ""
	}
	if s.cfg.Transfer != TransferSuggest || s.legacyAlert == nil {
		return Route{}, false
	}
	to, _ := s.fallbackLocked(s.legacyAlert, provider, model, available, now, false)
	if to.Model == "" || to.Provider == provider {
		return Route{}, false
	}
	_, order, _ := policy.Rule(s.cfg.ReplacementOrder, provider, model)
	for _, step := range order {
		if step.Provider == to.Provider && modelKey(step.Model) == modelKey(to.Model) && s.legacyStepLocked(provider, model, step) {
			return to, true
		}
	}
	return Route{}, false
}
