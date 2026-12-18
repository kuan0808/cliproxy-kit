package core

import "time"

// Purposes of a request, as its native signals tell them apart (docs/route-identity.md). Only a
// main turn can take a local automatic replacement or establish a session's principal.
const (
	PurposeMain    = "main"    // a turn of the session's own conversation
	PurposeChild   = "child"   // a subagent or a child thread: it names a parent
	PurposeFork    = "fork"    // a conversation forked from another thread
	PurposeReview  = "review"  // a Codex review run in the session's thread
	PurposeSide    = "side"    // a title, a check or a summary beside the conversation: no tools
	PurposeCompact = "compact" // a Codex compact request
	PurposeUnknown = "unknown" // anything the plugin cannot tell; Reason says why
)

// Why a request is not a qualified main turn, beside its purpose: bounded codes, never the request.
const (
	ReasonNoScope       = "no_scope"       // no caller scope: the host accepted no principal
	ReasonNoSession     = "no_session"     // no native session the plugin can name
	ReasonUnknownFormat = "unknown_format" // a client protocol other than Claude Messages or Codex Responses
	ReasonSocket        = "socket"         // a WebSocket: its frames share one trace
	ReasonConflict      = "conflict"       // the native session signals disagree, or only a cache key names it
	ReasonNoTools       = "no_tools"       // a Codex request offering no tools: its purpose is unknown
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

// mismatchLocked tells whether a request comes from a caller other than the session's principal:
// the scope verified by a correlated main success, else the one that started its standing route.
// A request or a session with no known principal is not a mismatch: the plugin cannot tell.
func (s *State) mismatchLocked(root, scope string) bool {
	if scope == "" {
		return false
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
	}
	if sess.Principal != u.Scope {
		return
	}
	key := provisionalOf(tr.Identity, tr.Requested, tr.Generation)
	p, ok := s.provisional[key]
	if !ok || !tr.Provisional {
		return
	}
	delete(s.provisional, key)
	if _, routed := s.routes[root]; routed {
		return
	}
	r := p.route
	r.At, r.scope, r.qualified = now, u.Scope, true
	s.startRouteLocked(root, r, "auto", r.From, now)
	sess.Generation++
	sess.GenerationAt = now
	s.dirty = true
}

// Request modes: how a Claude request asks to be served, read from the request as the client sent
// it. Standard only for an encoding known to mean it; anything else is unknown.
const (
	ModeStandard = "standard"
	ModeFast     = "fast"
	ModeUnknown  = "unknown"
)

// RequestMode is what one execution asks of the models it names, beside its main model: its mode,
// whether it asks for a variant of the main model (a 1M context, by a suffix or a beta), and the
// models its advisor tools and fallbacks name, each of which it may draw on.
type RequestMode struct {
	Mode      string
	Variant   bool
	Advisors  []string
	Fallbacks []string
}
