package main

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/tidwall/gjson"
)

// sessionSelectors is the session lookup of the association, which nothing in the plugin calls yet:
// for a session's owner to tell which selector is theirs, the selector of the one caller scope
// whose authenticated requests used the session. The store's own Seen mints and its Match tells.
type sessionSelectors struct {
	*core.Selectors
	scopes    map[string]string
	contested map[string]bool
}

func newSessionSelectors() *sessionSelectors {
	return &sessionSelectors{core.NewSelectors(), map[string]string{}, map[string]bool{}}
}

// Seen records an authenticated request under scope for the session root.
func (x *sessionSelectors) Seen(scope, root string, at time.Time) {
	x.Selectors.Seen(scope, at)
	if scope == "" || root == "" {
		return
	}
	if old, ok := x.scopes[root]; ok && old != scope {
		x.contested[root] = true
	}
	x.scopes[root] = scope
}

// Session is the selector of the principal whose requests used root; "" where requests under more
// than one caller scope have used it, or none.
func (x *sessionSelectors) Session(root string) string {
	scope, ok := x.scopes[root]
	if !ok || x.contested[root] {
		return ""
	}
	for _, l := range x.List() {
		if ok, _ := x.Match(l.Selector, scope); ok {
			return l.Selector
		}
	}
	return ""
}

// P3, the association: one selector per scope minted on its first authenticated request, a rotated
// key a new one, and every loss leaving a row inactive with its reason until a new selector is
// written into it. Nothing binds by label or by time.
func TestASelectorIsBoundToExactlyOnePrincipal(t *testing.T) {
	at := time.Date(2026, 12, 19, 9, 0, 0, 0, time.UTC)
	x := newSessionSelectors()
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
		store                         *sessionSelectors
	}{
		{"another principal", a, "scope-b", core.SelectorMismatch, x},
		{"no verified caller", a, "", core.SelectorNoScope, x},
		{"lost store", a, "scope-a", core.SelectorUnknown, newSessionSelectors()},
		{"imported onto another state file", a, "scope-a", core.SelectorUnknown, newSessionSelectors()},
		{"a label for a name", "laptop", "scope-a", core.SelectorUnknown, x},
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
	if ok, reason := x.Match(a, "scope-rotated"); ok || reason != core.SelectorMismatch {
		t.Fatalf("the old selector matched the rotated key: %q", reason)
	}
	if ok, _ := x.Match(rotated, "scope-rotated"); !ok {
		t.Fatal("the new selector written into the row did not match")
	}
	// A lost association is repaired only by a new selector: the next request mints one.
	lost := newSessionSelectors()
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

// The list of selectors is one array, which a save writes whole, so the time of a key's last
// request is saved at most hourly. What the plugin shows stays exact, a new key is saved at once,
// a crash costs less than an hour of that time and a normal stop none.
func TestAKeysLastRequestIsSavedHourlyAndExactlyAtAStop(t *testing.T) {
	dataFolder(t)
	first := time.Now().UTC().Truncate(time.Second)
	now, served := first, 0
	start := func() {
		t.Helper()
		newProxy(t)
		state = core.New(newBootID(), func() time.Time { return now })
		loadState()
	}
	pass := time.Now()
	serve := func(key int, after time.Duration) {
		t.Helper()
		now = first.Add(after)
		serveOne(t, served, key, fmt.Sprintf("synthetic-key-%d", key), now)
		served++
		storePass(&pass)
	}
	// shown is each selector's last request, as Settings reads it.
	shown := func() map[string]time.Duration {
		t.Helper()
		_, raw := resourceGet(t, "/v0/management/quota-pilot/selectors", nil, nil)
		out := map[string]time.Duration{}
		for _, row := range gjson.GetBytes(raw, "selectors").Array() {
			out[row.Get("selector").Str] = row.Get("last_request").Time().Sub(first)
		}
		return out
	}
	check := func(when string, want map[string]time.Duration) {
		t.Helper()
		if got := shown(); !reflect.DeepEqual(got, want) {
			t.Errorf("%s the last requests are %v, want %v", when, got, want)
		}
	}

	start()
	serve(0, 0)
	a := ""
	for a = range shown() {
	}
	start()
	check("a new key, after a crash:", map[string]time.Duration{a: 0})

	serve(0, 59*time.Minute)
	check("while it runs,", map[string]time.Duration{a: 59 * time.Minute})
	start()
	check("after a crash within the hour,", map[string]time.Duration{a: 0})

	serve(0, 60*time.Minute)
	start()
	check("after a crash once the hour is over,", map[string]time.Duration{a: 60 * time.Minute})

	serve(0, 70*time.Minute)
	serve(1, 80*time.Minute)
	b := ""
	for name := range shown() {
		if name != a {
			b = name
		}
	}
	start()
	check("a second key, after a crash:", map[string]time.Duration{a: 70 * time.Minute, b: 80 * time.Minute})

	serve(0, 90*time.Minute)
	serve(1, 95*time.Minute)
	loops = &loopSet{cancel: func() {}}
	stopLoops()
	start()
	check("after a normal stop,", map[string]time.Duration{a: 90 * time.Minute, b: 95 * time.Minute})
}
