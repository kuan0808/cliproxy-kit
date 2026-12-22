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

// Selectors bind each caller scope verified by a Claude main success to a random local name, a
// selector, one to one: a payer rule then names a principal without holding anything derived from
// its key. A selector grants nothing by itself, never follows a key that changes, and is never
// bound again. Only the saved state keeps the association, by a hash of the host's caller scope, in
// SavedSelectors. Management lists the selectors
// alone, and nothing else shows or writes the scope or its hash.
type Selectors struct {
	mu      sync.Mutex
	byScope map[string]*selectorEntry // by scopeHash
	names   map[string]string         // selector to scopeHash
}

type selectorEntry struct {
	name  string
	last  time.Time
	saved time.Time // last as the state is given it (see Seen)
}

// selectorSavedEvery is how far the saved last request of a selector may fall behind.
const selectorSavedEvery = time.Hour

// SelectorListing is what management may show of a selector: the selector itself, its trusted
// label where the host has one ("" for none: never an invented name) and when it last served an
// successful main turn, a hint that identifies nothing.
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
	return &Selectors{byScope: map[string]*selectorEntry{}, names: map[string]string{}}
}

// scopeHash is what the saved state keeps of a caller scope: never the scope or anything of a key.
func scopeHash(scope string) string {
	sum := sha256.Sum256([]byte("quota-pilot/selector/v1\x00" + scope))
	return hex.EncodeToString(sum[:])
}

// Seen records a verified Claude main success under scope: the first one under a scope mints its
// selector. It tells whether what is saved changed: at once for a new selector, at most hourly for
// a last request, since the state keeps the list as one array, written whole each time.
func (x *Selectors) Seen(scope string, at time.Time) bool {
	if scope == "" {
		return false
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	h := scopeHash(scope)
	e := x.byScope[h]
	if e == nil {
		e = &selectorEntry{name: mintSelector()}
		x.byScope[h] = e
		x.names[e.name] = h
	}
	if at.After(e.last) {
		e.last = at
	}
	if e.last.Sub(e.saved) < selectorSavedEvery {
		return false
	}
	x.settleLocked()
	return true
}

// settleLocked has the state given every last request as it is.
func (x *Selectors) settleLocked() {
	for _, e := range x.byScope {
		e.saved = e.last
	}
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

// SavedSelectors is the association in the saved state: each selector with the hash of the caller
// scope it was minted for and its last request, up to an hour behind while the plugin runs.
type SavedSelectors struct {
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
	out := &SavedSelectors{}
	for h, e := range x.byScope {
		out.Entries = append(out.Entries, SavedSelector{Selector: e.name, ScopeHash: h, Last: e.saved})
	}
	slices.SortFunc(out.Entries, func(a, b SavedSelector) int { return strings.Compare(a.Selector, b.Selector) })
	return out
}

// restore takes the saved association, each selector and scope once.
func (x *Selectors) restore(saved *SavedSelectors) {
	if saved == nil {
		return
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	for _, e := range saved.Entries {
		if !validSelector(e.Selector) || len(e.ScopeHash) != 64 || x.byScope[e.ScopeHash] != nil || x.names[e.Selector] != "" {
			continue
		}
		x.byScope[e.ScopeHash] = &selectorEntry{name: e.Selector, last: e.Last, saved: e.Last}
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

// SettleSelectors has the next Export hold each selector's last request as it is, for a normal stop.
func (s *State) SettleSelectors() {
	s.selectors.mu.Lock()
	defer s.selectors.mu.Unlock()
	s.selectors.settleLocked()
}
