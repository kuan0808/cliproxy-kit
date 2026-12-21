package policy

import (
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

func sourceKey(name string) string {
	provider, pattern, _ := strings.Cut(name, ":")
	prefix, star := strings.CutSuffix(pattern, "*")
	key := ModelKey(prefix)
	if prefix != "" && key == "" {
		return ""
	}
	if star {
		key += "*"
	}
	return provider + ":" + key
}

// ReplacementSources returns normalized keys in submitted order. Problems
// can name both rows without ever echoing untrusted keys into a log.
func ReplacementSources(node *yaml.Node) []string {
	var keys []string
	for i := 0; i < len(node.Content); i += 2 {
		if node.Content[i].Value == "fallback_map" {
			items := node.Content[i+1].Content
			for j := 0; j < len(items); j += 2 {
				keys = append(keys, sourceKey(items[j].Value))
			}
		}
	}
	return keys
}

// Rule is the replacement order a request for model on provider gets from a fallback_map: the
// source it matches, by its exact name, else the longest prefix before a final star, else the
// provider's own star. found is false when no source matches; an empty order that matches is an explicit "no
// replacement", which keeps a broader source from applying. Only the matched source's order is
// read: a destination's own order never is.
func Rule(rules map[string][]Target, provider, model string) (source string, order []Target, found bool) {
	source, found = match(rules, provider, model)
	return source, rules[source], found
}

// AutomaticOrder identifies the effective order through the chosen automatic
// row. Changes after that row cannot affect its priority. Policy names cannot
// contain a control character.
func AutomaticOrder(rules map[string][]Target, provider, model, toProvider, toModel string) string {
	_, order, _ := Rule(rules, provider, model)
	return orderThrough(order, toProvider, toModel, "auto")
}

// AskOrder binds a mapped choice to the matching rule and its priority.
// An unrelated edit beyond the selected step leaves the choice intact.
func AskOrder(rules map[string][]Target, provider, model, toProvider, toModel string) string {
	source, order, _ := Rule(rules, provider, model)
	prefix := orderThrough(order, toProvider, toModel, "ask")
	if prefix == "" {
		return ""
	}
	return source + "\x00" + prefix
}

func orderThrough(order []Target, toProvider, toModel, mode string) string {
	var prefix strings.Builder
	for _, t := range order {
		prefix.WriteString(t.Provider + "\x00" + t.Model + "\x00" + t.Mode + "\x00")
		if t.Mode == mode && t.Provider == toProvider && t.Model == toModel {
			return prefix.String()
		}
	}
	return ""
}

// Matches returns the requested model's rules in priority order. The
// first one wins even when its list is empty. The rest explain inheritance.
func Matches(rules map[string][]Target, provider, model string) []string {
	id := ModelKey(model)
	var keys []string
	for key := range rules {
		p, pattern, _ := strings.Cut(key, ":")
		prefix, star := strings.CutSuffix(pattern, "*")
		if p == provider && (star && strings.HasPrefix(id, prefix) || !star && id != "" && pattern == id) {
			keys = append(keys, key)
		}
	}
	slices.SortFunc(keys, func(a, b string) int {
		if a == b {
			return 0
		}
		if !strings.HasSuffix(a, "*") {
			return -1
		}
		if !strings.HasSuffix(b, "*") {
			return 1
		}
		return len(b) - len(a)
	})
	return keys
}

func match(rules map[string][]Target, provider, model string) (string, bool) {
	keys := Matches(rules, provider, model)
	if len(keys) == 0 {
		return "", false
	}
	return keys[0], true
}

// Registered aliases can be names without digits. Reject family names and
// floating versions without imposing payer rules on replacement targets.
func ambiguousTarget(model string) bool {
	switch model {
	case "claude", "claude-opus", "claude-fable", "claude-sonnet", "claude-haiku",
		"opus", "sonnet", "fable", "haiku", "gpt", "codex":
		return true
	}
	return strings.HasSuffix(model, "-latest")
}

// unqualified tells a name that names no one model of its own: no version in it, or a -latest
// alias, either of which the host can resolve to another model later.
func unqualified(model string) bool {
	return !strings.ContainsAny(model, "0123456789") || strings.HasSuffix(model, "-latest")
}

// automaticCycle is the position, in its source's order, of an automatic step that leads back to
// that source through the sources automatic steps resolve to, wildcards included; (-1, -1) when none does.
func automaticCycle(rules map[string][]Target, sources []string) (int, int) {
	next := map[string][]string{}
	for source, order := range rules {
		for _, t := range order {
			to := ""
			if t.Mode == "auto" {
				to, _ = match(rules, t.Provider, t.Model)
			}
			next[source] = append(next[source], to)
		}
	}
	for index, source := range sources {
		for i, first := range next[source] {
			seen := map[string]bool{}
			for queue := []string{first}; len(queue) > 0; queue = queue[1:] {
				at := queue[0]
				if at == "" || seen[at] {
					continue
				}
				if at == source {
					return index, i
				}
				seen[at] = true
				queue = append(queue, next[at]...)
			}
		}
	}
	return -1, -1
}
