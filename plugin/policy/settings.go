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
	// Draft is a rejected policy as Settings can edit it (see draft); nil when the file holds no
	// policy mapping to edit.
	Draft json.RawMessage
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
		return s, problems[0]
	}
	s.Revision = rev
	s.Present = true
	s.Status.Digest = rev.Digest
	return s, nil
}

func unconfigured() Settings {
	rev := Defaults()
	return Settings{Revision: rev, Status: Status{Digest: rev.Digest}}
}
