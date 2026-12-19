package policy

import (
	"bytes"
	"io"
	"math"
	"sort"
	"time"

	"gopkg.in/yaml.v3"
)

// MaxBytes bounds the plugin settings subtree, including any ignored siblings.
const MaxBytes = 1 << 20

type Legacy struct {
	FallbackMap            map[string]string `yaml:"fallback_map"`
	MinFiveHourLeftPercent float64           `yaml:"min_five_hour_left_percent"`
	IdlePollMinutes        int               `yaml:"idle_poll_minutes"`
	ContextLengths         map[string]int    `yaml:"context_lengths"`
}

type Settings struct {
	Status   Status
	Revision Revision
	Legacy   Legacy
	// Problems are every problem a rejected policy has, the one Read answers first.
	Problems []*Problem
}

// Problem never contains a YAML parser message, user key or value.
type Problem struct {
	Path string `json:"path"`
	Code string `json:"code"`
}

func (e *Problem) Error() string { return e.Path + ": " + e.Code }

// Read accepts only this plugin's settings. On rejection, retain the presence
// information for registration but never return a partly compiled candidate.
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
	var flatFields []string
	seen := map[string]bool{}
	var problem *Problem
	for i := 0; i < len(root.Content); i += 2 {
		key := root.Content[i]
		if key.ShortTag() != "!!str" || key.Kind != yaml.ScalarNode {
			problem = &Problem{"settings", "invalid_key"}
			continue
		}
		if seen[key.Value] {
			problem = &Problem{"settings", "duplicate_key"}
			continue
		}
		seen[key.Value] = true
		switch key.Value {
		case "policy":
			candidate = root.Content[i+1]
		case "idle_poll_minutes", "min_five_hour_left_percent", "fallback_map", "context_lengths":
			flatFields = append(flatFields, key.Value)
		}
	}
	if candidate != nil {
		sort.Strings(flatFields)
		s.Status.Present = true
		s.Status.IgnoredFields = flatFields
	}
	if problem != nil {
		return s, problem
	}
	if candidate == nil {
		if len(flatFields) == 0 {
			return unconfigured(), nil
		}
		var legacy Legacy
		if err := root.Decode(&legacy); err != nil {
			return Settings{}, &Problem{"settings", "invalid_legacy"}
		}
		if n := legacy.MinFiveHourLeftPercent; math.IsNaN(n) || math.IsInf(n, 0) {
			return Settings{}, &Problem{"min_five_hour_left_percent", "non_finite"}
		}
		if int64(legacy.IdlePollMinutes) > (math.MaxInt64/int64(time.Minute)-5)/2 {
			return Settings{}, &Problem{"idle_poll_minutes", "overflow"}
		}
		return Settings{Legacy: legacy, Status: Status{Mode: "legacy"}}, nil
	}
	rev, problems := Compile(candidate)
	if problems != nil {
		s.Problems = problems
		return s, problems[0]
	}
	s.Revision = rev
	s.Status.Mode = "policy"
	s.Status.Digest = rev.Digest
	return s, nil
}

func unconfigured() Settings {
	rev := Defaults()
	return Settings{Revision: rev, Status: Status{Mode: "unconfigured", Digest: rev.Digest}}
}
