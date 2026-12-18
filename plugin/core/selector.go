package core

import (
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"
)

// Selectors bind each caller scope seen on authenticated native service to a random local name, a
// selector, one to one: a setting can then name a principal without holding anything derived from
// its key. A selector grants nothing by itself, never follows a key that changes, and is never
// bound again. This is the association proof P3 of the extra usage plan needs: nothing calls it
// yet and nothing of it is written, so a restart loses it like any lost store (ticket 20b keeps it).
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
