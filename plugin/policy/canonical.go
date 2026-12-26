package policy

import (
	"bytes"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

// ModelKey is the model identity shared by picks, usage and policy keys.
// Destination literals stay intact for dispatch.
func ModelKey(model string) string {
	if i := strings.IndexAny(model, "[("); i >= 0 {
		model = model[:i]
	}
	return strings.ToLower(strings.TrimSpace(model))
}

// RFC 8785 for the validated value domain. Names and enum literals contain
// no controls. Booleans are the JSON literals. All numbers are bounded integers or hundredths in (0,100), so
// their shortest ECMAScript representation always uses fixed notation. A timestamp is
// written as RFC 3339 of its time, so this is what a digest is taken of, not what the policy holds.
func canonical(value any) []byte {
	var b bytes.Buffer
	appendValue(&b, value)
	return b.Bytes()
}

// timestamp is a checked time's text as the policy holds it. The proxy puts quotes around a plain YAML
// timestamp inside braces before the plugin reads it, so its text there can differ from the one
// Settings is answered; the digest takes the time in one form for both.
type timestamp string

func appendValue(b *bytes.Buffer, value any) {
	switch v := value.(type) {
	case map[string]any:
		keys := slices.SortedFunc(maps.Keys(v), func(a, c string) int {
			return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(c)))
		})
		b.WriteByte('{')
		for i, k := range keys {
			if i != 0 {
				b.WriteByte(',')
			}
			appendValue(b, k)
			b.WriteByte(':')
			appendValue(b, v[k])
		}
		b.WriteByte('}')
	case []any:
		b.WriteByte('[')
		for i, item := range v {
			if i != 0 {
				b.WriteByte(',')
			}
			appendValue(b, item)
		}
		b.WriteByte(']')
	case timestamp:
		t, err := time.Parse(time.RFC3339, string(v))
		if err != nil {
			panic("unchecked policy time")
		}
		appendValue(b, t.Format(time.RFC3339Nano))
	case string:
		b.WriteByte('"')
		for _, r := range v {
			if r == '"' || r == '\\' {
				b.WriteByte('\\')
			}
			b.WriteRune(r)
		}
		b.WriteByte('"')
	case float64:
		b.WriteString(strconv.FormatFloat(v, 'f', -1, 64))
	case bool:
		b.WriteString(strconv.FormatBool(v))
	default:
		panic("unexpected policy schema type")
	}
}
