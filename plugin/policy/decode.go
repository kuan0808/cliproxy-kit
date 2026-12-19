package policy

import (
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

func defaultValue(f *field) any {
	if f.Type != "object" {
		return f.Default
	}
	obj := map[string]any{}
	for k, p := range f.Properties {
		obj[k] = defaultValue(p)
	}
	return obj
}

// decode checks a value against its schema and answers it with every problem found: a mapping
// goes on past a field that fails, so a reader sees each bad field at once, and keeps that field's
// default in its place for the checks that read the whole policy. The value is complete only when
// no problem is answered.
func decode(n *yaml.Node, f *field, path string) (any, []*Problem) {
	if f.Ref != "" {
		f = contract[strings.TrimPrefix(f.Ref, "#/$defs/")]
	}
	one := func(code string) (any, []*Problem) { return nil, []*Problem{{path, code}} }
	if f.OneOf != nil {
		for _, variant := range f.OneOf {
			if value, problems := decode(n, variant, path); problems == nil {
				return value, nil
			}
		}
		return one("invalid_order")
	}
	if n.Kind == yaml.AliasNode || n.Style&yaml.TaggedStyle != 0 {
		return one("invalid_type")
	}
	switch {
	case f.Type == "object":
		if n.Kind != yaml.MappingNode {
			return one("expected_object")
		}
		return object(n, f, path)
	case f.Type == "array":
		if n.Kind != yaml.SequenceNode {
			return one("expected_array")
		}
		if len(n.Content) < f.MinItems || len(n.Content) > f.MaxItems {
			return one("array_size")
		}
		values := make([]any, len(n.Content))
		seen := map[string]bool{}
		var problems []*Problem
		for i, item := range n.Content {
			v, itemProblems := decode(item, f.Items, fmt.Sprintf("%s[%d]", path, i))
			if itemProblems != nil {
				problems = append(problems, itemProblems...)
				continue
			}
			key, _ := json.Marshal(v)
			if seen[string(key)] {
				problems = append(problems, &Problem{path, "duplicate_item"})
				continue
			}
			seen[string(key)] = true
			values[i] = v
		}
		if problems != nil {
			return nil, problems
		}
		return values, nil
	case f.Type == "integer" || f.Type == "number" || path == "policy.version":
		if value, problem := number(n, f, path); problem != nil {
			return nil, []*Problem{problem}
		} else {
			return value, nil
		}
	case f.Type == "boolean":
		// Strict: only the plain words true and false, never yes, on, 1 or a quoted string.
		if n.Kind != yaml.ScalarNode || n.ShortTag() != "!!bool" || n.Value != "true" && n.Value != "false" {
			return one("expected_boolean")
		}
		return n.Value == "true", nil
	default:
		if n.Kind != yaml.ScalarNode || n.ShortTag() != "!!str" {
			return one("expected_string")
		}
		s := n.Value
		size := utf8.RuneCountInString(s)
		if size < f.MinLength || f.MaxLength > 0 && size > f.MaxLength || strings.IndexFunc(s, unicode.IsSpace) >= 0 || strings.IndexFunc(s, unicode.IsControl) >= 0 {
			return one("invalid_name")
		}
		if f.Pattern != "" && !regexp.MustCompile(f.Pattern).MatchString(s) {
			return one("invalid_name")
		}
		if f.Enum != nil && !slices.Contains(f.Enum, any(s)) || f.Const != nil && f.Const != s {
			return one("invalid_choice")
		}
		return s, nil
	}
}

func object(n *yaml.Node, f *field, path string) (map[string]any, []*Problem) {
	if f.MaxProperties > 0 && len(n.Content)/2 > f.MaxProperties {
		return nil, []*Problem{{path, "too_many_keys"}}
	}
	var item *field
	if f.PropertyNames != nil {
		if err := json.Unmarshal(f.AdditionalProperties, &item); err != nil {
			panic(err)
		}
	}
	obj := map[string]any{}
	var problems []*Problem
	fail := func(path, code string) { problems = append(problems, &Problem{path, code}) }
	for i := 0; i < len(n.Content); i += 2 {
		k, v := n.Content[i], n.Content[i+1]
		if k.Kind != yaml.ScalarNode || k.ShortTag() != "!!str" {
			fail(path, "invalid_key")
			continue
		}
		name := k.Value
		sub := f.Properties[name]
		childPath := path + "." + name
		if item != nil {
			childPath = fmt.Sprintf("%s[%d]", path, i/2)
			if _, keyProblems := decode(k, f.PropertyNames, childPath); keyProblems != nil {
				problems = append(problems, keyProblems...)
				continue
			}
			switch path {
			case "policy.account_order":
				if !slices.Contains(OrderProviders, name) {
					fail(childPath, "unsupported_provider")
					continue
				}
			case "policy.context_lengths":
				name = ModelKey(name)
			case "policy.fallback_map":
				provider, pattern, _ := strings.Cut(name, ":")
				suffix := ""
				if strings.HasSuffix(pattern, "*") {
					suffix = "*"
					pattern = strings.TrimSuffix(pattern, "*")
				}
				normalized := ModelKey(pattern)
				if pattern != "" && normalized == "" {
					fail(childPath, "invalid_name")
					continue
				}
				name = provider + ":" + normalized + suffix
			}
			if name == "" {
				fail(childPath, "invalid_name")
				continue
			}
			sub = item
		}
		if sub == nil {
			fail(path, "unknown_field")
			continue
		}
		if _, found := obj[name]; found {
			fail(childPath, "duplicate_key")
			continue
		}
		val, valueProblems := decode(v, sub, childPath)
		if valueProblems != nil {
			problems = append(problems, valueProblems...)
			// A named field keeps its place: a group with what it read and defaults for the rest, or
			// its default. Map entries that fail are left out.
			if m, ok := val.(map[string]any); ok && item == nil {
				obj[name] = m
			} else if item == nil {
				obj[name] = defaultValue(sub)
			}
			continue
		}
		obj[name] = val
	}
	for _, k := range f.Required {
		if _, ok := obj[k]; !ok {
			fail(path+"."+k, "required")
		}
	}
	for k, sub := range f.Properties {
		if _, ok := obj[k]; !ok {
			obj[k] = defaultValue(sub)
		}
	}
	return obj, problems
}

// Decimal text is checked before conversion to binary floating point. Limit
// exponent and mantissa length before asking Rat to allocate powers of ten.
var decimal = regexp.MustCompile(`^[+-]?(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]{1,3})?$`)

func number(n *yaml.Node, f *field, path string) (any, *Problem) {
	if n.Kind != yaml.ScalarNode || n.ShortTag() != "!!int" && n.ShortTag() != "!!float" || len(n.Value) > 128 || !decimal.MatchString(n.Value) {
		return nil, &Problem{path, "expected_number"}
	}
	exact, ok := new(big.Rat).SetString(n.Value)
	if !ok {
		return nil, &Problem{path, "expected_number"}
	}
	if f.MultipleOf != 0 {
		step, _ := new(big.Rat).SetString(fmt.Sprint(f.MultipleOf))
		if !new(big.Rat).Quo(exact, step).IsInt() {
			return nil, &Problem{path, "precision"}
		}
	} else if !exact.IsInt() {
		return nil, &Problem{path, "expected_integer"}
	}
	val, _ := exact.Float64()
	if f.Const != nil && val != f.Const {
		return nil, &Problem{path, "unsupported_version"}
	}
	if f.Minimum != nil && val < float64(*f.Minimum) || f.Maximum != nil && val > float64(*f.Maximum) ||
		f.ExclusiveMinimum != nil && val <= float64(*f.ExclusiveMinimum) || f.ExclusiveMaximum != nil && val >= float64(*f.ExclusiveMaximum) {
		return nil, &Problem{path, "out_of_range"}
	}
	if val == 0 {
		return float64(0), nil
	}
	return val, nil
}
