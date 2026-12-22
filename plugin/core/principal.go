package core

import (
	"strings"
	"time"
)

// Purposes of a request, as its native signals tell them apart (docs/route-identity.md). Only a
// main turn can take a local automatic replacement or establish a session's principal.
const (
	PurposeMain    = "main"    // a turn of the session's own conversation
	PurposeChild   = "child"   // a subagent or a child thread: it names a parent
	PurposeFork    = "fork"    // a conversation forked from another thread
	PurposeReview  = "review"  // a Codex review run in the session's thread
	PurposeSide    = "side"    // a title, a check, a summary or a memory beside the conversation
	PurposeCompact = "compact" // a Codex compact of the thread it names
	PurposeUnknown = "unknown" // anything the plugin cannot tell; Reason says why
)

// Why a request is not a qualified main turn, beside its purpose: bounded codes, never the request.
// A child, fork, review, side or compact request's reason is its purpose's name instead.
const (
	ReasonNoScope       = "no_scope"       // no caller scope: the host accepted no principal
	ReasonNoSession     = "no_session"     // no native session the plugin can name
	ReasonUnknownFormat = "unknown_format" // a client protocol other than Claude Messages or Codex Responses
	ReasonSocket        = "socket"         // a WebSocket frame that does not say what it is, or whose reply cannot be told from another's
	ReasonConflict      = "conflict"       // the native session signals disagree, or only a cache key names it
	ReasonNoTools       = "no_tools"       // a Codex request that neither says what it is nor offers tools
	ReasonMismatch      = "caller_mismatch"
)

// RouteIdentity is who sent a request and why, read from what the host authenticated and what the
// native protocol says. Scope is the host's opaque caller scope: compared, never shown or kept.
type RouteIdentity struct {
	Scope    string
	Protocol string // "claude" or "codex"; "" for another client protocol
	Root     string // the session's canonical root ("claude:…", "codex:…"); "" when unknown
	Purpose  string
	Reason   string // why it is not a main turn, or not a qualified one; "" for a qualified main turn
}

// Main is a turn of the session's own conversation from an accepted principal: the only request a
// local automatic replacement may act on before the session has a principal.
func (id RouteIdentity) Main() bool {
	return id.Scope != "" && id.Root != "" && id.Purpose == PurposeMain && id.Reason == ""
}

// compact is a Codex compact of the thread it names. It proves no owner, and follows only a route its
// thread already has (compactRouteLocked).
func (id RouteIdentity) compact() bool {
	return id.Protocol == "codex" && id.Purpose == PurposeCompact
}

// mismatchLocked tells whether a request comes from a caller other than the session's principal:
// the scope verified by a correlated main success, else the one that started its standing route.
// An automatic route always requires proof of its caller.
func (s *State) mismatchLocked(root, scope string) bool {
	if scope == "" {
		return s.routes[root].Auto
	}
	principal := ""
	if sess := s.sessions[root]; sess != nil {
		principal = sess.Principal
	}
	if principal == "" {
		principal = s.routes[root].scope
	}
	return principal != "" && principal != scope
}

// provisionalKey keeps local automatic replacements of callers apart: two callers sending the same
// thread string never share one, nor does a turn sent before the session's next turn went elsewhere.
type provisionalKey struct {
	scope, protocol, root, requested string
	generation                       uint64
}

// provisional is a local automatic replacement chosen for a qualified main turn before the session
// has a principal or a route. It grants nothing: it becomes the session's route only once a turn
// it served succeeds under the same principal, root, purpose and generation (commitLocked).
type provisional struct {
	route Route
	at    time.Time
}

// provisionalTTL bounds how long a replacement waits for the success of a turn it served.
const provisionalTTL = 15 * time.Minute

func provisionalOf(id RouteIdentity, requested string, generation uint64) provisionalKey {
	return provisionalKey{id.Scope, id.Protocol, id.Root, modelKey(requested), generation}
}

// generationLocked is where a session's next turn goes, as Generation counts it; 0 before it exists.
func (s *State) generationLocked(root string) uint64 {
	if sess := s.sessions[root]; sess != nil {
		return sess.Generation
	}
	return 0
}

// verifyPrincipalLocked keeps the caller scope of a correlated main success as the session's
// principal: the turn Intercept saw as a qualified main turn succeeded for the same root, purpose
// and generation, under the key that owns the session (Client), which the host authenticated as
// that same scope. It then commits the turn's provisional replacement, if any.
func (s *State) verifyPrincipalLocked(sess *session, tr trace, u Usage, root string, now time.Time) {
	if !tr.Identity.Main() || u.Scope == "" || u.Scope != tr.Identity.Scope || root != tr.Identity.Root ||
		u.SessionID != root || tr.Generation != sess.Generation || clientID(u.ClientKey) != sess.Client {
		return
	}
	if sess.Principal == "" {
		sess.Principal = u.Scope
		if sess.RequestedModel == "" {
			sess.RequestedModel = tr.Requested
		}
	}
	if sess.Principal != u.Scope {
		return
	}
	if tr.Identity.Protocol == "claude" && !sess.ambiguous && !sess.unattributed && s.selectors.Seen(u.Scope, now) {
		s.dirty = true
	}
	key := provisionalOf(tr.Identity, tr.Requested, tr.Generation)
	p, ok := s.provisional[key]
	if !ok || !tr.Provisional {
		return
	}
	delete(s.provisional, key)
	if now.Sub(p.at) >= provisionalTTL || !p.route.current(s.cfg) || !strings.EqualFold(tr.Model, p.route.Model) {
		return
	}
	if old, routed := s.routes[root]; routed && (!old.Auto || old.From == p.route.From) {
		return
	}
	r := p.route
	r.At, r.scope = now, u.Scope
	s.startRouteLocked(root, r, "auto", r.From, now)
	sess.Generation++
	sess.GenerationAt = now
	s.dirty = true
}
