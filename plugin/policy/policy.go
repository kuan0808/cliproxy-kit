// Package policy compiles Quota Pilot settings without host calls or writes.
package policy

//go:generate python3 generate.py

import (
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

//go:embed schema.json
var schema json.RawMessage

type Status struct {
	Rejection *Problem `json:"rejection,omitempty"`
	Digest    string   `json:"digest,omitempty"`
	// Load counts the host's deliveries of the settings this boot, the latest included, whether
	// they ran or were turned away, so an editor can tell which load a rejection came from.
	Load uint64 `json:"load,omitempty"`
}

type Revision struct {
	Effective
	Digest string `json:"digest"`
}

// The policy subtree uses this subset of the bundled schema. Conditional
// transfer and recovery rules are checked on the complete effective values.
type field struct {
	Ref                                                     string `json:"$ref"`
	Type                                                    string
	Required                                                []string
	Enum                                                    []any
	Minimum, Maximum, ExclusiveMinimum, ExclusiveMaximum    *int
	MultipleOf                                              float64
	MaxProperties, MinItems, MaxItems, MinLength, MaxLength int
	Pattern, Format                                         string
	PropertyNames, Items                                    *field
	AdditionalProperties                                    json.RawMessage
	OneOf                                                   []*field
	Properties                                              map[string]*field `json:"properties"`
	Default                                                 any               `json:"default"`
	Const                                                   any               `json:"const"`
	Help                                                    map[string]string `json:"x-help"`
}

var contract = func() map[string]*field {
	var doc struct {
		Defs map[string]*field `json:"$defs"`
	}
	if err := json.Unmarshal(schema, &doc); err != nil {
		panic(err)
	}
	return doc.Defs
}()

func Defaults() Revision {
	var node yaml.Node
	if err := node.Encode(map[string]any{}); err != nil {
		panic(err)
	}
	rev, err := Compile(&node)
	if err != nil {
		panic(err)
	}
	return rev
}

// Schema is the bundled JSON Schema, with each field's owner, help, control and unit.
func Schema() json.RawMessage { return schema }

// Locales are the languages every field's help is written in.
func Locales() []string {
	return slices.Sorted(maps.Keys(contract["policy"].Properties["idle_poll_minutes"].Help))
}

// OrderProviders are the providers whose picks quota-pilot makes, so the only ones an account order
// or a choice of accounts can name: the proxy selects for every other one itself.
var OrderProviders = []string{"claude", "codex"}

// Capabilities says, for each policy option, whether this build accepts a
// value other than its default.
func Capabilities() map[string]bool {
	caps := map[string]bool{"transfer.remind_below_percent": true}
	for name := range contract["policy"].Properties {
		caps[name] = true
	}
	return caps
}

// Compile is the one semantic check of a policy object, shared by file loading, validation and
// preview. A valid policy gets defaults recursively and the digest of its canonical form. An
// invalid one answers every problem found: each field's own in the order of the document, then
// the checks across fields. The first is the one a file's rejection names.
func Compile(node *yaml.Node) (Revision, []*Problem) {
	raw, problems := decode(node, contract["policy"], "policy")
	root, _ := raw.(map[string]any)
	if root == nil {
		return Revision{}, problems
	}
	fail := func(path, code string) { problems = append(problems, &Problem{path, code}) }
	// A check across fields runs only when none of them failed already, so it never judges a default
	// standing in for a value that was turned away.
	clean := func(paths ...string) bool {
		for _, p := range problems {
			for _, path := range paths {
				if p.Path == path || strings.HasPrefix(p.Path, path+".") || strings.HasPrefix(p.Path, path+"[") {
					return false
				}
			}
		}
		return true
	}
	// An empty payer list and an omitted list have the same canonical form, and so has a choice of
	// accounts that names no provider.
	if rules, _ := root["claude_extra_usage"].([]any); len(rules) == 0 {
		delete(root, "claude_extra_usage")
	}
	if providers, _ := root["accounts_in_use"].(map[string]any); len(providers) == 0 {
		delete(root, "accounts_in_use")
	}
	// A policy with problems gets no digest, and may hold an empty stand-in the canonical form has
	// no spelling for.
	var data []byte
	if problems == nil {
		data = canonical(root)
	} else {
		data, _ = json.Marshal(root)
	}
	var e Effective
	if json.Unmarshal(data, &e) != nil {
		if problems == nil {
			fail("policy", "invalid_value")
		}
		return Revision{}, problems
	}
	if e.Recovery.FirstRestMinutes > e.Recovery.MaxRestMinutes && clean("policy.recovery.first_rest_minutes", "policy.recovery.max_rest_minutes") {
		fail("policy.recovery.first_rest_minutes", "above_max_rest")
	}
	if e.Transfer.Mode != "suggest" && e.Transfer.RemindBelowPercent != 0 && clean("policy.transfer") {
		fail("policy.transfer.remind_below_percent", "incompatible_mode")
	}
	if clean("policy.fallback_map") {
		before := len(problems)
		sources := ReplacementSources(node)
		for index, source := range sources {
			targets := e.FallbackMap[source]
			provider, _, _ := strings.Cut(source, ":")
			seen := map[string]bool{}
			for i, target := range targets {
				path := fmt.Sprintf("policy.fallback_map[%d][%d]", index, i)
				model := ModelKey(target.Model)
				key := target.Provider + ":" + model
				switch {
				case model == "":
					fail(path+".model", "invalid_name")
				case seen[key]:
					fail(path+".model", "duplicate_target")
				case key == source:
					fail(path+".model", "self_replacement")
				case target.Mode == "auto" && provider != target.Provider:
					fail(path+".mode", "cross_provider_auto")
				case target.Mode == "auto" && !slices.Contains(OrderProviders, target.Provider):
					fail(path+".provider", "unsupported_provider")
				case target.Mode == "ask" && provider == target.Provider:
					fail(path+".mode", "local_ask")
				case target.Mode == "ask" && (provider != "claude" || target.Provider != "codex"):
					fail(path+".mode", "unsupported_ask")
				case ambiguousTarget(model):
					fail(path+".model", "unqualified_alias")
				default:
					seen[key] = true
					continue
				}
			}
		}
		// A cycle is judged only among targets that each passed on their own.
		if len(problems) == before {
			if index, i := automaticCycle(e.FallbackMap, sources); i >= 0 {
				fail(fmt.Sprintf("policy.fallback_map[%d][%d].model", index, i), "automatic_cycle")
			}
		}
	}
	// A payer rule names one literal model the way a request does: the schema leaves no variant,
	// wildcard or other spelling, and a family name or a -latest alias names no model of its own.
	// Flags never make a second rule for the same account, model, mode and caller.
	if clean("policy.claude_extra_usage") {
		rules := map[PayerRule]bool{}
		for i, rule := range e.ClaudeExtraUsage {
			path := fmt.Sprintf("policy.claude_extra_usage[%d]", i)
			if unqualified(rule.Model) {
				fail(path+".model", "unqualified_alias")
				break
			}
			rule.Manual, rule.Automatic = false, false
			if rules[rule] {
				fail(path, "duplicate_rule")
				break
			}
			rules[rule] = true
		}
	}
	if problems != nil {
		return Revision{}, problems
	}
	return Revision{e, fmt.Sprintf("%x", sha256.Sum256(data))}, nil
}
