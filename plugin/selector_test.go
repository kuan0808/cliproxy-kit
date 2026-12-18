package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// Selectors bind each caller scope seen on authenticated native service to a random local name, a
// selector, one to one: a setting can then name a principal without holding anything derived from
// its key. A selector grants nothing by itself, never follows a key that changes, and is never
// bound again. This is the association proof P3 of the extra usage plan needs: only its tests use
// it and nothing of it is written, so a restart loses it like any lost store (ticket 20b keeps it).
type Selectors struct {
	mu       sync.Mutex
	byScope  map[string]*selectorEntry
	names    map[string]string // selector to scope
	sessions map[string]sessionSelector
}

type selectorEntry struct {
	name string
	last time.Time
}

// sessionSelector is the caller scope of a session's authenticated requests, or contested once
// requests under another scope used it too.
type sessionSelector struct {
	scope     string
	contested bool
}

// SelectorListing is what management may show of a selector: the selector itself, its trusted
// label where the host has one ("" for none: never an invented name) and when it last served an
// authenticated request, a hint that identifies nothing.
type SelectorListing struct {
	Selector    string    `json:"selector"`
	Label       string    `json:"label,omitempty"`
	LastRequest time.Time `json:"last_request"`
}

// Why a selector does not match the request at dispatch.
const (
	SelectorUnknown  = "unknown_selector" // not this store's: lost, imported or never minted here
	SelectorMismatch = "scope_mismatch"   // another principal's, as after a key rotation
	SelectorNoScope  = "no_scope"         // the request has no verified caller
)

func NewSelectors() *Selectors {
	return &Selectors{byScope: map[string]*selectorEntry{}, names: map[string]string{}, sessions: map[string]sessionSelector{}}
}

// Seen records an authenticated native request under scope, for its session when it names one: the
// first one under a scope mints its selector.
func (x *Selectors) Seen(scope, root string, at time.Time) {
	if scope == "" {
		return
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	e := x.byScope[scope]
	if e == nil {
		e = &selectorEntry{name: mintSelector()}
		x.byScope[scope] = e
		x.names[e.name] = scope
	}
	if at.After(e.last) {
		e.last = at
	}
	if root == "" {
		return
	}
	if s, ok := x.sessions[root]; !ok {
		x.sessions[root] = sessionSelector{scope: scope}
	} else if s.scope != scope {
		x.sessions[root] = sessionSelector{scope: s.scope, contested: true}
	}
}

// Match checks a selector a setting names against the verified caller scope of the request at
// dispatch: true only for the scope it was minted for.
func (x *Selectors) Match(selector, scope string) (bool, string) {
	x.mu.Lock()
	defer x.mu.Unlock()
	bound, ok := x.names[selector]
	switch {
	case !ok:
		return false, SelectorUnknown
	case scope == "":
		return false, SelectorNoScope
	case bound != scope:
		return false, SelectorMismatch
	}
	return true, ""
}

// Session is the selector of the principal whose authenticated requests used a session, shown to
// that session's owner so an operator can tell which selector is theirs; "" where requests under
// more than one caller scope have used it, or none.
func (x *Selectors) Session(root string) string {
	x.mu.Lock()
	defer x.mu.Unlock()
	s, ok := x.sessions[root]
	if !ok || s.contested {
		return ""
	}
	return x.byScope[s.scope].name
}

// List is every selector for management, newest request first. The host's client keys carry no
// label, so none has one.
func (x *Selectors) List() []SelectorListing {
	x.mu.Lock()
	defer x.mu.Unlock()
	out := make([]SelectorListing, 0, len(x.byScope))
	for _, e := range x.byScope {
		out = append(out, SelectorListing{Selector: e.name, LastRequest: e.last})
	}
	slices.SortFunc(out, func(a, b SelectorListing) int {
		if c := b.LastRequest.Compare(a.LastRequest); c != 0 {
			return c
		}
		return strings.Compare(a.Selector, b.Selector)
	})
	return out
}

// mintSelector is a new random name: nothing of a key or a scope is in it.
func mintSelector() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "sel-" + hex.EncodeToString(b)
}

// P3, the association: one selector per scope minted on its first authenticated request, a rotated
// key a new one, and every loss leaving a row inactive with its reason until a new selector is
// written into it. Nothing binds by label or by time.
func TestASelectorIsBoundToExactlyOnePrincipal(t *testing.T) {
	at := time.Date(2026, 12, 19, 9, 0, 0, 0, time.UTC)
	x := NewSelectors()
	x.Seen("scope-a", "claude:s1", at)
	x.Seen("scope-a", "claude:s1", at.Add(time.Minute))
	x.Seen("scope-b", "claude:s2", at.Add(time.Minute))
	a, b := x.Session("claude:s1"), x.Session("claude:s2")
	if a == "" || b == "" || a == b || len(x.List()) != 2 {
		t.Fatalf("two keys active in one interval: selectors %q and %q", a, b)
	}
	if ok, _ := x.Match(a, "scope-a"); !ok {
		t.Fatal("bound: a selector did not match its own principal")
	}
	for _, c := range []struct {
		name, selector, scope, reason string
		store                         *Selectors
	}{
		{"another principal", a, "scope-b", SelectorMismatch, x},
		{"no verified caller", a, "", SelectorNoScope, x},
		{"lost store", a, "scope-a", SelectorUnknown, NewSelectors()},
		{"imported onto another state file", a, "scope-a", SelectorUnknown, NewSelectors()},
		{"a label for a name", "laptop", "scope-a", SelectorUnknown, x},
	} {
		if ok, reason := c.store.Match(c.selector, c.scope); ok || reason != c.reason {
			t.Fatalf("%s: active %t, reason %q", c.name, ok, reason)
		}
	}

	// A rotated key is a new principal: it gets a new selector, and the old one matches nothing
	// it sends, whatever its label.
	x.Seen("scope-rotated", "claude:s1", at.Add(2*time.Minute))
	rotated := ""
	for _, l := range x.List() {
		if l.Selector != a && l.Selector != b {
			rotated = l.Selector
		}
	}
	if rotated == "" {
		t.Fatal("a rotated key minted no selector")
	}
	if ok, reason := x.Match(a, "scope-rotated"); ok || reason != SelectorMismatch {
		t.Fatalf("the old selector matched the rotated key: %q", reason)
	}
	if ok, _ := x.Match(rotated, "scope-rotated"); !ok {
		t.Fatal("the new selector written into the row did not match")
	}
	// A lost association is repaired only by a new selector: the next request mints one.
	lost := NewSelectors()
	lost.Seen("scope-a", "claude:s1", at.Add(3*time.Minute))
	fresh := lost.Session("claude:s1")
	if fresh == "" || fresh == a {
		t.Fatal("a lost store re-bound the old selector")
	}
	if ok, _ := lost.Match(a, "scope-a"); ok {
		t.Fatal("the old selector matched after its store was lost")
	}

	// A session used under two caller scopes shows no selector.
	if got := x.Session("claude:s1"); got != "" {
		t.Fatalf("a session two principals used shows %q", got)
	}
	if got := x.Session("claude:s2"); got != b {
		t.Fatal("an uncontested session lost its selector")
	}

	// Management lists each selector unlabeled, with its last authenticated request, newest first.
	list := x.List()
	if list[0].Selector != rotated || !list[0].LastRequest.Equal(at.Add(2*time.Minute)) {
		t.Fatalf("listing %+v", list)
	}
	for _, l := range list {
		if l.Label != "" {
			t.Fatalf("an invented label %q", l.Label)
		}
	}
	raw, err := json.Marshal(list)
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range []string{"scope-a", "scope-b", "scope-rotated"} {
		if strings.Contains(string(raw), scope) || strings.Contains(a+b+rotated, scope) {
			t.Fatal("a selector or the listing carries a caller scope")
		}
	}
}
