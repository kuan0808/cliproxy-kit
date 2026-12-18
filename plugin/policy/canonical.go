package policy

import (
	"bytes"
	"maps"
	"slices"
	"strconv"
	"strings"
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

// RFC 8785 for the validated v1 value domain. Names and enum literals contain
// no controls. Booleans are the JSON literals. All numbers are bounded integers or hundredths in (0,100), so
// their shortest ECMAScript representation always uses fixed notation.
func canonical(value any) []byte {
	var b bytes.Buffer
	appendValue(&b, value)
	return b.Bytes()
}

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
