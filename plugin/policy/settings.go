package policy

import (
	"bytes"
	"encoding/json"
	"io"

	"gopkg.in/yaml.v3"
)

// MaxBytes bounds the plugin settings subtree, including any ignored siblings.
const MaxBytes = 1 << 20

type Settings struct {
	Status   Status
	Revision Revision
	Present  bool
	// Draft is a rejected policy as Settings can edit it (see draft), without an accounts_in_use
	// that cannot be read; nil when Settings cannot hold all the rest.
	Draft json.RawMessage
	// Accounts is a refused policy's accounts_in_use, read without the rest (see accountsInUse):
	// empty when it names no provider, nil when it cannot be told.
	Accounts map[string]AccountsInUse
}

// Problem never contains a YAML parser message, user key or value.
type Problem struct {
	Path string `json:"path"`
	Code string `json:"code"`
}

func (e *Problem) Error() string { return e.Path + ": " + e.Code }

// Read compiles only policy. The proxy owns its siblings, including enabled.
func Read(data []byte) (Settings, *Problem) {
	s := Settings{}
	if len(data) > MaxBytes {
		return s, &Problem{"settings", "too_large"}
	}
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	var doc yaml.Node
	err := decoder.Decode(&doc)
	if err == io.EOF {
		return unconfigured(), nil
	}
	if err != nil || decoder.Decode(new(yaml.Node)) != io.EOF {
		return s, &Problem{"settings", "invalid_document"}
	}
	root := doc.Content[0]
	if root.Kind != yaml.MappingNode || root.ShortTag() != "!!map" {
		return s, &Problem{"settings", "expected_object"}
	}
	var candidate *yaml.Node
	seen := map[string]bool{}
	for i := 0; i < len(root.Content); i += 2 {
		key := root.Content[i]
		if key.ShortTag() != "!!str" || key.Kind != yaml.ScalarNode {
			return s, &Problem{"settings", "invalid_key"}
		}
		if seen[key.Value] {
			return s, &Problem{"settings", "duplicate_key"}
		}
		seen[key.Value] = true
		if key.Value == "policy" {
			candidate = root.Content[i+1]
		}
	}
	if candidate == nil {
		return unconfigured(), nil
	}
	rev, problems := Compile(candidate)
	if problems != nil {
		s.Draft = draft(candidate)
		s.Accounts = accountsInUse(candidate)
		if s.Draft == nil && s.Accounts == nil {
			// The page says that this choice is lost, and a new one must not reset the other settings.
			s.Draft = draft(withoutChoice(candidate))
		}
		return s, problems[0]
	}
	s.Revision = rev
	s.Present = true
	s.Status.Digest = rev.Digest
	return s, nil
}

const choiceName = "accounts_in_use"

// accountsInUse is a policy's accounts_in_use on its own, for a policy something else is wrong with:
// which accounts are off must not hang on an unrelated typing error. It is whole or nil, as half a
// choice would use an account the owner switched off: nil when any of it is wrong, when it is written
// twice, or when the policy is no plain mapping of names, where a merge could hide it.
func accountsInUse(policy *yaml.Node) map[string]AccountsInUse {
	if policy.Kind != yaml.MappingNode || policy.Style&yaml.TaggedStyle != 0 {
		return nil
	}
	var written *yaml.Node
	for i := 0; i+1 < len(policy.Content); i += 2 {
		key := policy.Content[i]
		if key.Kind != yaml.ScalarNode || key.ShortTag() != "!!str" || key.Value == choiceName && written != nil {
			return nil
		}
		if key.Value == choiceName {
			written = policy.Content[i+1]
		}
	}
	choice := map[string]AccountsInUse{}
	if written == nil {
		return choice
	}
	value, problems := decode(written, contract["policy"].Properties[choiceName], "policy."+choiceName)
	if problems != nil || json.Unmarshal(canonical(value), &choice) != nil {
		return nil
	}
	return choice
}

// withoutChoice is a policy with its accounts_in_use left out, however often it is written.
func withoutChoice(policy *yaml.Node) *yaml.Node {
	if policy.Kind != yaml.MappingNode {
		return policy
	}
	rest := *policy
	rest.Content = nil
	for i := 0; i+1 < len(policy.Content); i += 2 {
		if policy.Content[i].Value != choiceName {
			rest.Content = append(rest.Content, policy.Content[i], policy.Content[i+1])
		}
	}
	return &rest
}

func unconfigured() Settings {
	rev := Defaults()
	return Settings{Revision: rev, Status: Status{Digest: rev.Digest}}
}
