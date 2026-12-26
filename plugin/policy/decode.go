package policy

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"math/big"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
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
		// A value written for one variant answers that variant's own problems, each at its field.
		if variant := fitting(n, f.OneOf); variant != nil {
			return decode(n, variant, path)
		}
		if f == contract["order"] {
			return one("invalid_order")
		}
		return one("invalid_value")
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
			if seen[string(key)] && f.Items.Ref != "#/$defs/target" {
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
	case f.Type == "integer" || f.Type == "number":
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
		if f.Const != nil && f.Const != (n.Value == "true") {
			return one("invalid_choice")
		}
		return n.Value == "true", nil
	case f.Format == "date-time":
		if !isTime(n) || !rfc3339.MatchString(n.Value) {
			return one("invalid_time")
		}
		if _, err := time.Parse(time.RFC3339, n.Value); err != nil {
			return one("invalid_time")
		}
		return timeText(n), nil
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
			case "policy.account_order", "policy.accounts_in_use":
				if !slices.Contains(OrderProviders, name) {
					fail(childPath, "unsupported_provider")
					continue
				}
			case "policy.context_lengths":
				// A suffix such as [1m] names the same model on purpose.
				name = ModelKey(name)
			case "policy.fallback_map":
				name = sourceKey(name)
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
		if _, ok := obj[k]; !ok && !f.optional(k) {
			obj[k] = defaultValue(sub)
		}
	}
	return obj, problems
}

// optional says whether a mapping may go without the field: it is not required and has no default to
// stand in for it, so the effective policy leaves it out as well.
func (f *field) optional(name string) bool {
	return f.Properties[name].Default == nil && !slices.Contains(f.Required, name)
}

// time.Parse also takes a one-digit hour, a comma before the fraction and an offset past a day.
var rfc3339 = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$`)

// isTime says whether a value is written the way a time can be: quoted, or as YAML's own timestamp.
func isTime(n *yaml.Node) bool {
	return n.Kind == yaml.ScalarNode && (n.ShortTag() == "!!str" || n.ShortTag() == "!!timestamp")
}

// timeText is a time's text as the proxy's JSON config route gives it, which is how Settings reads
// the file: a quoted one as written, a plain YAML timestamp as RFC 3339 of the time it parses to.
func timeText(n *yaml.Node) timestamp {
	var t time.Time
	if n.ShortTag() != "!!timestamp" || n.Decode(&t) != nil {
		return timestamp(n.Value)
	}
	return timestamp(t.Format(time.RFC3339Nano))
}

// draft is a rejected policy as an editor can hold it: every value as written (a time as timeText
// has it), a value the compiler turns away included, so the editor shows it where it is wrong, and
// the default for a field left out. Each mapping keeps the file's order, so a problem the editor's
// check of it finds has the path the file's rejection named. Nil when the editor cannot hold all of
// it: a policy that is not a mapping, or any name the schema does not know, name written twice,
// required field left out, or value not of the kind its field takes, so a save from the editor
// never drops part of the file unannounced.
func draft(n *yaml.Node) json.RawMessage {
	value, ok := lenient(n, contract["policy"]).(*ordered)
	if !ok {
		return nil
	}
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	return data
}

// lenient is a value as draft holds it, with defaults for the fields it leaves out, if it and
// everything in it is of the kind its field takes; else nil.
func lenient(n *yaml.Node, f *field) any {
	if f.Ref != "" {
		f = contract[strings.TrimPrefix(f.Ref, "#/$defs/")]
	}
	if f.OneOf != nil {
		for _, variant := range f.OneOf {
			if value, problems := decode(n, variant, ""); problems == nil {
				return value
			}
		}
		if variant := fitting(n, f.OneOf); variant != nil {
			return lenient(n, variant)
		}
		return nil
	}
	if n.Kind == yaml.AliasNode || n.Style&yaml.TaggedStyle != 0 {
		return nil
	}
	switch {
	case f.Type == "object":
		if n.Kind != yaml.MappingNode {
			return nil
		}
		var item *field
		if f.PropertyNames != nil {
			if err := json.Unmarshal(f.AdditionalProperties, &item); err != nil {
				panic(err)
			}
		}
		obj := &ordered{values: map[string]any{}}
		for i := 0; i+1 < len(n.Content); i += 2 {
			k := n.Content[i]
			sub := f.Properties[k.Value]
			if item != nil {
				sub = item
			}
			if _, twice := obj.values[k.Value]; twice || k.Kind != yaml.ScalarNode || k.ShortTag() != "!!str" || sub == nil {
				return nil
			}
			value := lenient(n.Content[i+1], sub)
			if value == nil {
				return nil
			}
			obj.set(k.Value, value)
		}
		for _, k := range slices.Sorted(maps.Keys(f.Properties)) {
			if _, ok := obj.values[k]; ok {
				continue
			}
			if slices.Contains(f.Required, k) {
				return nil
			}
			if f.optional(k) {
				continue
			}
			obj.set(k, defaultValue(f.Properties[k]))
		}
		return obj
	case f.Type == "array":
		if n.Kind != yaml.SequenceNode {
			return nil
		}
		values := []any{}
		for _, item := range n.Content {
			value := lenient(item, f.Items)
			if value == nil {
				return nil
			}
			values = append(values, value)
		}
		return values
	case f.Type == "integer" || f.Type == "number":
		if n.Kind != yaml.ScalarNode || n.ShortTag() != "!!int" && n.ShortTag() != "!!float" {
			return nil
		}
		value, err := strconv.ParseFloat(n.Value, 64)
		if err != nil || math.IsInf(value, 0) || math.IsNaN(value) {
			return nil
		}
		return value
	case f.Type == "boolean":
		if value, problems := decode(n, f, ""); problems == nil {
			return value
		}
		return nil
	case f.Format == "date-time":
		if !isTime(n) {
			return nil
		}
		return timeText(n)
	default:
		if n.Kind != yaml.ScalarNode || n.ShortTag() != "!!str" {
			return nil
		}
		return n.Value
	}
}

// ordered is a mapping that writes its names as JSON in the order they were set.
type ordered struct {
	keys   []string
	values map[string]any
}

func (o *ordered) set(key string, value any) {
	o.keys = append(o.keys, key)
	o.values[key] = value
}

func (o *ordered) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, k := range o.keys {
		if i > 0 {
			b.WriteByte(',')
		}
		key, err := json.Marshal(k)
		if err != nil {
			return nil, err
		}
		value, err := json.Marshal(o.values[k])
		if err != nil {
			return nil, err
		}
		b.Write(key)
		b.WriteByte(':')
		b.Write(value)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// fitting is the variant a mapping no variant takes was written for: the object variant that has a
// field for every name written and whose fixed choices (a const or an enum) take the values written.
func fitting(n *yaml.Node, variants []*field) *field {
	if n.Kind != yaml.MappingNode {
		return nil
	}
variants:
	for _, variant := range variants {
		if variant.Ref != "" {
			variant = contract[strings.TrimPrefix(variant.Ref, "#/$defs/")]
		}
		if variant.Type != "object" {
			continue
		}
		for i := 0; i+1 < len(n.Content); i += 2 {
			sub := variant.Properties[n.Content[i].Value]
			value := n.Content[i+1].Value
			if sub == nil || sub.Const != nil && fmt.Sprint(sub.Const) != value || sub.Enum != nil && !slices.Contains(sub.Enum, any(value)) {
				continue variants
			}
		}
		return variant
	}
	return nil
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
	if f.Minimum != nil && val < float64(*f.Minimum) || f.Maximum != nil && val > float64(*f.Maximum) ||
		f.ExclusiveMinimum != nil && val <= float64(*f.ExclusiveMinimum) || f.ExclusiveMaximum != nil && val >= float64(*f.ExclusiveMaximum) {
		return nil, &Problem{path, "out_of_range"}
	}
	if val == 0 {
		return float64(0), nil
	}
	return val, nil
}
