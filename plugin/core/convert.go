package core

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// Converting the four legacy fields into a v1 policy (docs/architecture.md, "Converting the legacy
// settings"). A conversion is a draft only: nothing here writes, and the policy it gives runs only
// once a reader reviews it and the file holds it. It never widens what the legacy settings did: each
// fallback_map key keeps the models it decided, as a prefix, and its chain is written out, in the
// order the legacy map led through it, up to the first model on another provider, which stays a
// step that asks. A chain whose order holds a second automatic step blocks the conversion: the legacy
// settings stopped at a target no account serves, where a policy skips it and tries the next.
// A value the policy cannot hold is kept as written, so the draft stays invalid until the reader
// changes it; nothing is rounded, clamped or replaced.

// Codes of what a conversion says about a fallback_map key.
const (
	// ConvertCovers names the registered models the key decides now. The key is a start of a model
	// name (or a provider), so it also decides any model registered later that starts with it.
	ConvertCovers = "covers"
	// ConvertLoop: the key's chain comes back to a model it already walked; the order stops before it.
	ConvertLoop = "loop"
	// ConvertBeyond: the chain went on past the first model on another provider, which the band
	// offered in turn once that one was used up too; the order and the kept alert end at the first.
	ConvertBeyond = "beyond_crossing"
	// ConvertUnresolved: a target names no provider the plugin can tell, so the legacy settings stopped
	// there; the order ends there too, empty when it was the first.
	ConvertUnresolved = "unresolved_target"
	// ConvertSkipsUnserved: an order that holds a second automatic step (Models: the first two). The
	// legacy chain stopped at a target no account served; the order would skip it and switch to the
	// next, so the conversion is blocked until the legacy chain ends at its first automatic step.
	ConvertSkipsUnserved = "skips_unserved"
	// ConvertOwnKey: an automatic step names a model its own key decides. The legacy settings gave
	// that model no replacement there; it gets its own key (Source) with what they did for it.
	ConvertOwnKey = "own_key"
	// ConvertAmbiguous: two keys differ only in case or spacing, so which one ran cannot be told, or
	// the key is a start of its provider's own name, which no prefix in a policy can say. The key is
	// left out and the conversion is blocked until the legacy map is fixed.
	ConvertAmbiguous = "ambiguous_key"
	// ConvertNoProvider: the key starts no model name of a provider the plugin can tell. It is left out
	// and the conversion is blocked.
	ConvertNoProvider = "unknown_provider"
)

// ConvertFlag is one thing a reader must know about a key before converting. Blocking ones keep the
// conversion from being saved until the legacy settings change.
type ConvertFlag struct {
	Code     string   `json:"code"`
	Key      string   `json:"key"`              // the legacy fallback_map key, as the legacy settings match it
	Source   string   `json:"source,omitempty"` // the policy key it became
	Models   []string `json:"models,omitempty"` // for covers, the registered models it decides; for loop, beyond_crossing and unresolved_target, where the chain went
	Blocking bool     `json:"blocking,omitempty"`
}

// Conversion is the legacy fields as a v1 policy draft, defaults filled in for every other option,
// and what the reader must know about each fallback_map key.
type Conversion struct {
	Policy map[string]any `json:"policy"`
	Flags  []ConvertFlag  `json:"flags"`
	rules  map[string][]policy.Target
}

// Rules is the converted fallback_map, for comparing outcomes.
func (c Conversion) Rules() map[string][]policy.Target { return c.rules }

// OutcomeStep is one step of what happens once a model is used up on every account: `auto`, an
// automatic replacement on the same provider; `alert`, the band's use alert offering another
// provider's model; and, under a policy only, `ask` (a same-provider step that asks, which the
// walk stops at), `inactive` (another provider without the alert), `manual` (transfer mode manual:
// the switch menu alone) and `off` (transfer mode off). `unserved` is a same-provider step no account
// serves: the legacy settings stop there, a policy goes on to its next step.
type OutcomeStep struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
	Kind     string `json:"kind"`
}

// ConvertOutcome is a registered model's outcome once it is used up on every account, under the
// legacy fields and under a policy: what each tries, in order, up to where it stops. Same is
// whether they agree step for step. Unserved names a same-provider step no account serves in this
// row, as once the registry changes; "" when every step is served.
type ConvertOutcome struct {
	Provider  string        `json:"provider"`
	Model     string        `json:"model"`
	Unserved  string        `json:"unserved,omitempty"`
	LegacyKey string        `json:"legacy_key,omitempty"`
	Legacy    []OutcomeStep `json:"legacy"`
	Source    string        `json:"source,omitempty"`
	Policy    []OutcomeStep `json:"policy"`
	Same      bool          `json:"same"`
}

// ConvertLegacy is the conversion of the legacy fields l, judged against the models registered now.
func (s *State) ConvertLegacy(l policy.Legacy) Conversion {
	s.mu.Lock()
	known := s.registeredLocked()
	s.mu.Unlock()
	return convertLegacy(l, known)
}

// LegacyOutcomes compares, for each registered model the legacy map or the rules decide, the
// outcome under the legacy map l with that under the rules and transfer mode. The record a policy
// keeps the alert from is l's own map, as it is once these settings give way to the policy.
func (s *State) LegacyOutcomes(l map[string]string, rules map[string][]policy.Target, transfer string) []ConvertOutcome {
	s.mu.Lock()
	known := s.registeredLocked()
	s.mu.Unlock()
	return legacyOutcomes(normalizedMap(l), rules, transfer, known)
}

// RunningLegacy is the legacy fields that run, as the settings held them; false unless they run.
func (s *State) RunningLegacy() (policy.Legacy, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cfg.Policy.Mode != "legacy" || s.cfg.Legacy == nil {
		return policy.Legacy{}, false
	}
	return *s.cfg.Legacy, true
}

// normalizedMap is a fallback map as the legacy settings run it: keys in lower case, keys and
// values trimmed (Config.Normalized).
func normalizedMap(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[strings.ToLower(strings.TrimSpace(k))] = strings.TrimSpace(v)
	}
	return out
}

func convertLegacy(l policy.Legacy, known map[string][]string) Conversion {
	var out map[string]any
	data, _ := json.Marshal(policy.Defaults().Effective)
	_ = json.Unmarshal(data, &out)
	conv := Conversion{Policy: out, Flags: []ConvertFlag{}}
	for _, field := range l.Fields {
		switch field {
		case "min_five_hour_left_percent":
			out[field] = l.MinFiveHourLeftPercent
		case "idle_poll_minutes":
			out[field] = l.IdlePollMinutes
		case "context_lengths":
			lengths := map[string]any{}
			for k, v := range l.ContextLengths {
				lengths[k] = v
			}
			out[field] = lengths
		case "fallback_map":
			conv.rules = conv.fallbacks(l.FallbackMap, known)
			rules := map[string]any{}
			for source, order := range conv.rules {
				rules[source] = order
			}
			out[field] = rules
		}
	}
	return conv
}

// fallbacks converts each legacy key to a policy source with its chain written out.
func (c *Conversion) fallbacks(raw map[string]string, known map[string][]string) map[string][]policy.Target {
	m := normalizedMap(raw)
	spellings := map[string]int{}
	for k := range raw {
		spellings[strings.ToLower(strings.TrimSpace(k))]++
	}
	rules := map[string][]policy.Target{}
	for _, key := range slices.Sorted(maps.Keys(m)) {
		if key == "" {
			continue
		}
		if spellings[key] > 1 {
			c.Flags = append(c.Flags, ConvertFlag{Code: ConvertAmbiguous, Key: key, Blocking: true})
			continue
		}
		provider, wide := keyProvider(key, known)
		if provider == "" {
			c.Flags = append(c.Flags, ConvertFlag{Code: ConvertNoProvider, Key: key, Blocking: true})
			continue
		}
		// A key shorter than its provider's name never decided a model named after the provider,
		// whose name the provider's own key matched first; a prefix key would.
		if !wide && strings.HasPrefix(provider, key) {
			c.Flags = append(c.Flags, ConvertFlag{Code: ConvertAmbiguous, Key: key, Blocking: true})
			continue
		}
		source := provider + ":" + key + "*"
		if wide {
			source = provider + ":*"
		}
		chain := legacySteps(m, provider, key)
		order := targets(chain.steps)
		rules[source] = order
		covers := []string{}
		for _, model := range known[provider] {
			if k, _, _ := fallbackOf(m, provider, model); k == key {
				covers = append(covers, model)
			}
		}
		c.Flags = append(c.Flags, ConvertFlag{Code: ConvertCovers, Key: key, Source: source, Models: covers})
		for _, end := range chain.ends {
			c.Flags = append(c.Flags, ConvertFlag{Code: end.code, Key: key, Source: source, Models: []string{end.model}})
		}
		if len(order) > 1 && order[1].Mode == "auto" {
			c.Flags = append(c.Flags, ConvertFlag{Code: ConvertSkipsUnserved, Key: key, Source: source, Models: []string{order[0].Model, order[1].Model}, Blocking: true})
		}
	}
	// A key that names, as an automatic step, a model it decides itself (codex: gpt-6.1-sol) gave
	// that model no replacement, its chain stopping at itself; a policy would read that as a step
	// leading back to its own source. The model gets its own key with what the legacy map did for it.
	own := map[string][]policy.Target{}
	for _, source := range slices.Sorted(maps.Keys(rules)) {
		provider, _, _ := strings.Cut(source, ":")
		for _, t := range rules[source] {
			exact := provider + ":" + modelKey(t.Model)
			if _, ok := rules[exact]; ok || own[exact] != nil || t.Mode != "auto" {
				continue
			}
			if at, _, _ := policy.Rule(rules, provider, t.Model); at != source {
				continue
			}
			key, _, _ := fallbackOf(m, provider, t.Model)
			own[exact] = targets(legacySteps(m, provider, t.Model).steps)
			c.Flags = append(c.Flags, ConvertFlag{Code: ConvertOwnKey, Key: key, Source: exact, Models: []string{t.Model}})
		}
	}
	maps.Copy(rules, own)
	return rules
}

// targets is a legacy chain's steps as a policy order: the alert a step that asks.
func targets(steps []OutcomeStep) []policy.Target {
	order := make([]policy.Target, 0, len(steps))
	for _, step := range steps {
		mode := "auto"
		if step.Kind == "alert" {
			mode = "ask"
		}
		order = append(order, policy.Target{Provider: step.Provider, Model: step.Model, Mode: mode})
	}
	return order
}

// keyProvider is the provider whose models a legacy key decides: the provider it names (wide), else
// the one its start of a model name belongs to, else the only provider with a registered model
// starting with it; "" when that cannot be told.
func keyProvider(key string, known map[string][]string) (string, bool) {
	if key == "claude" || key == "codex" || known[key] != nil {
		return key, true
	}
	if p := ProviderOfModel(key); p != "" {
		return p, false
	}
	found := ""
	for provider, models := range known {
		if slices.ContainsFunc(models, func(m string) bool { return strings.HasPrefix(m, key) }) {
			if found != "" {
				return "", false
			}
			found = provider
		}
	}
	return found, false
}

// chainEnd is why a legacy chain ended other than where the map names nothing: its code and the
// model it ended at.
type chainEnd struct{ code, model string }

type chain struct {
	steps []OutcomeStep
	ends  []chainEnd
}

// legacySteps is what a legacy fallback map does for model on provider once it is used up on every
// account, as fallbackLocked walks it: each model on the same provider it replaces it with
// automatically, in turn as each is used up too, and the first model on another provider it leads
// to, which the band offers as its use alert. It ends where the map names nothing, at a target with
// no provider, at a model already walked, or at that alert.
func legacySteps(m map[string]string, provider, model string) chain {
	var c chain
	seen := map[string]bool{provider + ":" + modelKey(model): true}
	for source, at := provider, model; ; {
		_, p, target := fallbackOf(m, source, at)
		switch {
		case target == "":
			return c
		case p == "":
			c.ends = append(c.ends, chainEnd{ConvertUnresolved, target})
			return c
		case seen[p+":"+modelKey(target)]:
			c.ends = append(c.ends, chainEnd{ConvertLoop, target})
			return c
		case p != provider:
			c.steps = append(c.steps, OutcomeStep{p, target, "alert"})
			if _, _, next := fallbackOf(m, p, target); next != "" {
				c.ends = append(c.ends, chainEnd{ConvertBeyond, next})
			}
			return c
		}
		seen[p+":"+modelKey(target)] = true
		c.steps = append(c.steps, OutcomeStep{p, target, "auto"})
		source, at = p, target
	}
}

// policySteps is what a policy's order does for model on provider once it is used up on every
// account, read without any account's state: each automatic step on the same provider in turn,
// leaving out the model itself, up to the first step that asks or names another provider, which
// the walk stops at. record is the legacy map the policy keeps the band's alert from. An automatic
// step on unserved, which no account serves, is skipped, as stepLocked skips it. When unserved is an
// automatic step of the record's chain, no step on another provider is offered, whatever the order
// holds, as alertLocked's walk of the record stops there too.
func policySteps(record map[string]string, rules map[string][]policy.Target, transfer, provider, model, unserved string) (string, []OutcomeStep) {
	source, order, _ := policy.Rule(rules, provider, model)
	steps := []OutcomeStep{}
	stopped := unserved != "" && slices.ContainsFunc(legacySteps(record, provider, model).steps, func(s OutcomeStep) bool {
		return s.Kind == "auto" && modelKey(s.Model) == modelKey(unserved)
	})
	for _, t := range order {
		if t.Provider == provider && modelKey(t.Model) == modelKey(model) {
			continue
		}
		if t.Provider != provider && stopped {
			break
		}
		step := OutcomeStep{t.Provider, t.Model, "auto"}
		switch {
		case t.Provider != provider && transfer == TransferOff:
			step.Kind = "off"
		case t.Provider != provider && transfer == TransferManual:
			step.Kind = "manual"
		case t.Provider != provider && keepsAlert(record, rules, transfer, provider, model, t):
			step.Kind = "alert"
		case t.Provider != provider:
			step.Kind = "inactive"
		case t.Mode != "auto":
			step.Kind = "ask"
		case unserved != "" && modelKey(t.Model) == modelKey(unserved):
			step.Kind = "unserved"
		}
		steps = append(steps, step)
		if step.Kind != "auto" && step.Kind != "unserved" {
			break
		}
	}
	return source, steps
}

// legacyOutcomes compares each model with every step served, then, for each automatic step of its
// legacy chain, with that step served by no account: the legacy settings stop there, as
// fallbackLocked does, and a policy skips it.
func legacyOutcomes(m map[string]string, rules map[string][]policy.Target, transfer string, known map[string][]string) []ConvertOutcome {
	out := []ConvertOutcome{}
	for _, provider := range slices.Sorted(maps.Keys(known)) {
		for _, model := range known[provider] {
			key, _, _ := fallbackOf(m, provider, model)
			if _, ok := m[key]; !ok {
				key = ""
			}
			chain := legacySteps(m, provider, model).steps
			source, steps := policySteps(m, rules, transfer, provider, model, "")
			if key == "" && source == "" {
				continue
			}
			legacy := append([]OutcomeStep{}, chain...)
			out = append(out, ConvertOutcome{
				Provider: provider, Model: model, LegacyKey: key, Legacy: legacy,
				Source: source, Policy: steps, Same: sameSteps(legacy, steps),
			})
			for i, step := range chain {
				if step.Kind != "auto" {
					break
				}
				legacy := append(slices.Clone(chain[:i]), OutcomeStep{step.Provider, step.Model, "unserved"})
				_, steps := policySteps(m, rules, transfer, provider, model, step.Model)
				out = append(out, ConvertOutcome{
					Provider: provider, Model: model, Unserved: step.Model, LegacyKey: key, Legacy: legacy,
					Source: source, Policy: steps, Same: sameSteps(legacy, steps),
				})
			}
		}
	}
	return out
}

func sameSteps(a, b []OutcomeStep) bool {
	return slices.EqualFunc(a, b, func(x, y OutcomeStep) bool {
		return x.Provider == y.Provider && modelKey(x.Model) == modelKey(y.Model) && x.Kind == y.Kind
	})
}
