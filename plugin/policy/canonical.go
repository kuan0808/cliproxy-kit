package policy

import (
	"bytes"
	"encoding/json"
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

// RFC 8785 for validated settings. Go's JSON encoder uses ECMAScript number formatting.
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
		number, _ := json.Marshal(v)
		b.Write(number)
	case bool:
		b.WriteString(strconv.FormatBool(v))
	default:
		panic("unexpected policy schema type")
	}
}
