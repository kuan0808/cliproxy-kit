package policy

import (
	"maps"
	"slices"
	"strings"
)

// Rule is the replacement order a request for model on provider gets from a fallback_map: the
// source it matches, by its exact name, else the longest prefix before a final star, else the
// provider's own star. found is false when no source matches; an empty order that matches is an explicit "no
// replacement", which keeps a broader source from applying. Only the matched source's order is
// read: a destination's own order never is.
func Rule(rules map[string][]Target, provider, model string) (source string, order []Target, found bool) {
	source, found = match(rules, provider, model)
	return source, rules[source], found
}

// Automatic is whether the order a request for model on provider matches still names the
// destination toProvider:toModel as an automatic step: what a running automatic replacement needs
// to go on.
func Automatic(rules map[string][]Target, provider, model, toProvider, toModel string) bool {
	_, order, _ := Rule(rules, provider, model)
	return slices.ContainsFunc(order, func(t Target) bool {
		return t.Mode == "auto" && t.Provider == toProvider && strings.EqualFold(t.Model, toModel)
	})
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

// unqualified tells a name that names no one model of its own: no version in it, or a -latest
// alias, either of which the host can resolve to another model later.
func unqualified(model string) bool {
	return !strings.ContainsAny(model, "0123456789") || strings.HasSuffix(model, "-latest")
}

// automaticCycle is the position, in its source's order, of an automatic step that leads back to
// that source through the sources automatic steps resolve to, wildcards included; -1 when none
// does. A step that asks is a confirmed choice and closes no cycle, so reciprocal offers stay legal.
func automaticCycle(rules map[string][]Target) int {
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
	for _, source := range slices.Sorted(maps.Keys(rules)) {
		for i, first := range next[source] {
			seen := map[string]bool{}
			for queue := []string{first}; len(queue) > 0; queue = queue[1:] {
				at := queue[0]
				if at == "" || seen[at] {
					continue
				}
				if at == source {
					return i
				}
				seen[at] = true
				queue = append(queue, next[at]...)
			}
		}
	}
	return -1
}
