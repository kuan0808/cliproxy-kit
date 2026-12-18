package core

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"
)

// Selectors bind each caller scope seen on authenticated native service to a random local name, a
// selector, one to one: a payer rule then names a principal without holding anything derived from
// its key. A selector grants nothing by itself, never follows a key that changes, and is never
// bound again. Only the state file keeps the association, by a hash of the host's caller scope, in
// a versioned side field an older plugin drops (SavedSelectors); management lists the selectors
// alone, and nothing else shows or writes the scope or its hash.
type Selectors struct {
	mu       sync.Mutex
	byScope  map[string]*selectorEntry // by scopeHash
	names    map[string]string         // selector to scopeHash
	sessions map[string]sessionSelector
}

type selectorEntry struct {
	name string
	last time.Time
}

// sessionSelector is the caller scope of a session's authenticated requests, or contested once
// requests under another scope used it too. In memory only.
type sessionSelector struct {
	scope     string
	contested bool
	at        time.Time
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

// scopeHash is what the state file keeps of a caller scope: never the scope or anything of a key.
func scopeHash(scope string) string {
	sum := sha256.Sum256([]byte("quota-pilot/selector/v1\x00" + scope))
	return hex.EncodeToString(sum[:])
}

// Seen records an authenticated native request under scope, for its session when it names one: the
// first one under a scope mints its selector. It tells whether the store changed.
func (x *Selectors) Seen(scope, root string, at time.Time) bool {
	if scope == "" {
		return false
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	h := scopeHash(scope)
	e := x.byScope[h]
	changed := e == nil
	if e == nil {
		e = &selectorEntry{name: mintSelector()}
		x.byScope[h] = e
		x.names[e.name] = h
	}
	if at.After(e.last) {
		e.last, changed = at, true
	}
	if root == "" {
		return changed
	}
	if s, ok := x.sessions[root]; !ok {
		x.sessions[root] = sessionSelector{scope: h, at: at}
	} else {
		s.contested = s.contested || s.scope != h
		s.at = at
		x.sessions[root] = s
	}
	return changed
}

// Match checks a selector a rule names against the verified caller scope of the request at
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
	case bound != scopeHash(scope):
		return false, SelectorMismatch
	}
	return true, ""
}

// Session is the selector of the principal whose authenticated requests used a session, for that
// session's owner to tell which selector is theirs; "" where requests under more than one caller
// scope have used it, or none.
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
		out = append(out, SelectorListing{Selector: e.name, LastRequest: e.last.UTC()})
	}
	slices.SortFunc(out, func(a, b SelectorListing) int {
		if c := b.LastRequest.Compare(a.LastRequest); c != 0 {
			return c
		}
		return strings.Compare(a.Selector, b.Selector)
	})
	return out
}

// forget drops the sessions not seen since before.
func (x *Selectors) forget(before time.Time) {
	x.mu.Lock()
	defer x.mu.Unlock()
	for root, s := range x.sessions {
		if s.at.Before(before) {
			delete(x.sessions, root)
		}
	}
}

// SavedSelectors is the association in the state file: each selector with the hash of the caller
// scope it was minted for and its last request. A downgrade rewrites the state without this field,
// so every selector is lost with it and its rows stay inactive until a new one is written in.
type SavedSelectors struct {
	Version int             `json:"version"`
	Entries []SavedSelector `json:"entries"`
}

type SavedSelector struct {
	Selector  string    `json:"selector"`
	ScopeHash string    `json:"scope_hash"`
	Last      time.Time `json:"last"`
}

func (x *Selectors) saved() *SavedSelectors {
	x.mu.Lock()
	defer x.mu.Unlock()
	if len(x.byScope) == 0 {
		return nil
	}
	out := &SavedSelectors{Version: 1}
	for h, e := range x.byScope {
		out.Entries = append(out.Entries, SavedSelector{Selector: e.name, ScopeHash: h, Last: e.last})
	}
	slices.SortFunc(out.Entries, func(a, b SavedSelector) int { return strings.Compare(a.Selector, b.Selector) })
	return out
}

// restore takes the saved association, version 1 only, each selector and scope once.
func (x *Selectors) restore(saved *SavedSelectors) {
	if saved == nil || saved.Version != 1 {
		return
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	for _, e := range saved.Entries {
		if !validSelector(e.Selector) || len(e.ScopeHash) != 64 || x.byScope[e.ScopeHash] != nil || x.names[e.Selector] != "" {
			continue
		}
		x.byScope[e.ScopeHash] = &selectorEntry{name: e.Selector, last: e.Last}
		x.names[e.Selector] = e.ScopeHash
	}
}

// mintSelector is a new random name: nothing of a key or a scope is in it.
func mintSelector() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "sel-" + hex.EncodeToString(b)
}

func validSelector(s string) bool {
	hexPart, ok := strings.CutPrefix(s, "sel-")
	_, err := hex.DecodeString(hexPart)
	return ok && len(hexPart) == 24 && err == nil && strings.ToLower(hexPart) == hexPart
}

// Selectors lists the selectors a payer rule can name (Selectors.List).
func (s *State) Selectors() []SelectorListing {
	return s.selectors.List()
}
