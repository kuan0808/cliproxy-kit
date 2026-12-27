package core

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// contextFamilies are the context windows of the model families the proxy serves, from its catalogs
// (internal/registry/models: models.json for Claude, codex_client_models.json for Codex): a family's
// later versions and effort variants keep its size.
var contextFamilies = []struct {
	prefix string
	tokens int
}{
	{"claude-opus-5", 1000000},
	{"claude-sonnet-5", 1000000},
	{"claude-fable-5", 1000000},
	{"claude-haiku-5", 1000000},
	{"claude-haiku-4-5", 200000},
	{"gpt-", 272000},
}

// outputReserveTokens keeps room for the answer when a request does not say how long it may be.
const outputReserveTokens = 32000

// compactReserveTokens keeps room for the summary a Codex compact writes. Codex fills at most 95% of a
// model's window (its effective_context_window_percent), 258,400 tokens of 272,000: this is the rest.
const compactReserveTokens = 13600

// attachmentTokens is what an image or a document counts for: its encoded bytes are not text.
const attachmentTokens = 1600

// ProviderOfModel guesses the provider that serves a model id.
func ProviderOfModel(model string) string {
	m := strings.ToLower(model)
	switch {
	case strings.Contains(m, "claude"):
		return "claude"
	case strings.HasPrefix(m, "gpt-") || strings.Contains(m, "codex"):
		return "codex"
	}
	return ""
}

// RouteInput is the part of a model-route request the core needs.
type RouteInput struct {
	Session        string // Claude Code's own session id
	RequestedModel string
	BodyBytes      int // the request's size, its attachments' encoded data left out
	Attachments    int // images and documents it carries
	MaxOutput      int // the answer it allows (max_tokens); 0 when it does not say
	Available      []string
	InventoryRead  string
	QuotaRead      string
	Identity       RouteIdentity
	Socket         bool // the request is a frame of a WebSocket
	// Facts is what the request asks of the models it names, read as its interception reads them:
	// an automatic payer rule may serve the requested model before any replacement.
	Facts RequestFacts
}

// RouteDecision sends a request to another model when Handled, or to its own model's provider with
// every account on offer. Recheck asks for a fresh host account list before establishing, ending or
// replacing an automatic route. Refresh asks for quota to be read before deciding whether an idle
// automatic route can end.
type RouteDecision struct {
	Handled  bool
	Provider string
	Model    string
	Reason   string
	Recheck  bool
	Refresh  bool
}

// inventoryFresh is how old the host's account list may be when a takeover acts on it: an account
// added or enabled since is not in it.
const inventoryFresh = 30 * time.Second

func (s *State) routeOfLocked(root, requested string) (Route, bool) {
	r, ok := s.routes[root]
	return r, ok && (r.From == "" || r.From == modelKey(requested))
}

func (s *State) routeActiveLocked(root string, r Route) bool {
	return !s.transferOffLocked(root, r)
}

const unverifiedCaller = "automatic fallback needs a caller the proxy accepted"

func (r Route) current(cfg Config) bool {
	if !r.Auto {
		return true
	}
	order := policy.AutomaticOrder(cfg.ReplacementOrder, r.Provider, r.From, r.Provider, r.Model)
	return order != "" && r.order == order
}

// autoReviewLocked is shared by the router and the read-only simulation.
// Only the router can initiate a refresh or commit an end.
func (s *State) autoReviewLocked(r Route, provider, model string, now time.Time) (end, refresh bool) {
	target := s.servingLocked(r.Provider, r.Model, now)
	if target.Health == "exhausted" || target.Status == StopUnserved {
		return true, false
	}
	idle := s.cfg.returnAfterIdle()
	if idle == 0 || now.Sub(r.At) < idle {
		return false, false
	}
	health := s.servingLocked(provider, model, now).Health
	return health == "healthy", health == "unknown"
}

// Route checks saved routes before consulting the fallback map. A new automatic route
// needs fresh evidence of exhaustion and a target that fits the request. Keep suspended
// routes for Back. Intercept rechecks the policy because it can change after routing.
func (s *State) Route(in RouteInput) RouteDecision {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.lastActivity = now
	from := ProviderOfModel(in.RequestedModel)
	if in.Identity.compact() {
		sess := s.ownerLocked(in.Identity)
		if sess == nil {
			return RouteDecision{}
		}
		r, ok := s.compactRouteLocked(in, now)
		if ok && slices.ContainsFunc(in.Available, func(p string) bool { return strings.EqualFold(p, r.Provider) }) {
			return RouteDecision{Handled: true, Provider: r.Provider, Model: r.Model, Reason: "session routed to " + r.Model}
		}
		return s.switchDecisionLocked(sess, in, from, in.Identity.Root)
	}
	root := ""
	switch {
	case in.Session != "":
		root = rootFromRaw(in.Session)
	case in.Identity.Main():
		root = in.Identity.Root // a native session without Claude Code's header
	}
	if root == "" || from == "" {
		return RouteDecision{}
	}
	// Another caller sending the session's id gets the model it asked for: the session's route, and
	// any route it would start, are its principal's. Nothing is kept of the request.
	if s.mismatchLocked(root, in.Identity.Scope) {
		return RouteDecision{Reason: ReasonMismatch}
	}
	turn := in.Identity.Purpose == PurposeMain
	sess := s.sessionLocked(root, now)
	if turn && sess.RequestedModel != in.RequestedModel {
		if sess.offer != nil && sess.offer.Status == "pending" {
			sess.offer.Status, sess.offer.Reason = "expired", OfferModelChanged
		}
		sess.RequestedModel = in.RequestedModel
		s.dirty = true
	}
	available := map[string]bool{}
	for _, p := range in.Available {
		available[strings.ToLower(p)] = true
	}

	input := walkInput{provider: from, model: in.RequestedModel, need: needOf(sess, in), identity: in.Identity, facts: in.Facts}
	if !turn {
		input.notMain = in.Identity.Purpose
		if input.notMain == "" {
			input.notMain = PurposeUnknown
		}
	}
	plan := s.preRouteLocked(root, input, in.InventoryRead == "failed" || in.QuotaRead == "failed", now)
	if plan.refresh && in.QuotaRead == "" {
		return RouteDecision{Refresh: true}
	}
	if plan.end == "auto" && now.Sub(s.inventoryAt) > inventoryFresh {
		if in.InventoryRead == "" {
			return RouteDecision{Recheck: true}
		}
		plan = s.preRouteLocked(root, input, true, now)
	}
	if plan.end != "" {
		s.routeLineLocked(EventRouteEnd, root, s.routes[root], plan.end, "", now)
		delete(s.routes, root)
		sess.Generation++
		sess.GenerationAt = now
		s.dirty = true
	}
	if active, ok := s.routes[root]; ok && active.Auto && turn {
		active.yielded = plan.walk.ReasonCode == ReplaceExtraServes
		s.routes[root] = active
		plan.held.yielded = active.yielded
	}
	r := plan.held
	if r.Model != "" && !s.routeActiveLocked(root, r) {
		return RouteDecision{}
	}
	// An established route that cannot run is not handled here: the router cannot fail a
	// request, so Intercept stops it instead of letting it fall back to the original model.
	if r.Model != "" {
		if r.episode != "" {
			if reason := s.checkOfferLocked(root, r, in.Identity, in.RequestedModel, input.need, in.Facts, s.registryUnread, now); reason != "" && reason != offerUnread {
				if reason == StepTooLong {
					_, note := s.heldRouteLocked(root, r, true, input.need)
					s.noteLocked(sess, note)
				}
				return RouteDecision{Reason: reason}
			}
		}
		if turn {
			r.At = now
			s.routes[root] = r
			s.dirty = true
		}
		if r.Provider == from && strings.EqualFold(r.Model, in.RequestedModel) {
			return RouteDecision{}
		}
		_, note := s.heldRouteLocked(root, r, available[r.Provider], needOf(sess, in))
		if turn {
			s.noteLocked(sess, note)
		}
		if note != "" {
			return RouteDecision{}
		}
		return RouteDecision{Handled: true, Provider: r.Provider, Model: r.Model, Reason: "session routed to " + r.Model}
	}

	if !turn {
		return RouteDecision{}
	}
	w := plan.walk
	if w.chosen == nil {
		s.noteLocked(sess, w.note())
		return s.switchDecisionLocked(sess, in, from, root)
	}
	if !in.Identity.Main() || in.Identity.Root != root || in.Identity.Protocol != from {
		s.noteLocked(sess, unverifiedCaller)
		return RouteDecision{Reason: in.Identity.Reason}
	}
	if now.Sub(s.inventoryAt) > inventoryFresh {
		return RouteDecision{Recheck: in.InventoryRead == ""}
	}
	to := Route{Provider: w.chosen.Provider, Model: w.chosen.Model, From: modelKey(in.RequestedModel), At: now, Auto: true}
	s.noteLocked(sess, "")
	to.order = policy.AutomaticOrder(s.cfg.ReplacementOrder, from, in.RequestedModel, to.Provider, to.Model)
	// Only this caller's correlated main success commits the route.
	s.provisional[provisionalOf(in.Identity, in.RequestedModel, sess.Generation)] = provisional{route: to, at: now}
	return RouteDecision{Handled: true, Provider: to.Provider, Model: to.Model, Reason: to.From + " used up; automatic fallback"}
}

// ownerLocked is the session of the thread a request names, for the thread's verified owner alone; nil
// for any other caller.
func (s *State) ownerLocked(id RouteIdentity) *session {
	sess := s.sessions[id.Root]
	if sess == nil || sess.Principal == "" || sess.Principal != id.Scope {
		return nil
	}
	return sess
}

// compactRouteLocked is the route a Codex compact follows: the one its thread already has, for the
// thread's verified owner alone, while a main turn asking for the same model would keep it and the
// compact fits it by its own measure (compactNeedOf). It only reads: a compact starts, reviews, renews
// and ends no route. Without one the compact goes to the model it asks for.
func (s *State) compactRouteLocked(in RouteInput, now time.Time) (Route, bool) {
	root := in.Identity.Root
	sess := s.ownerLocked(in.Identity)
	if sess == nil {
		return Route{}, false
	}
	from := ProviderOfModel(in.RequestedModel)
	r, ok := s.routeOfLocked(root, in.RequestedModel)
	if !ok || from == "" || !r.current(s.cfg) || r.Provider == from && strings.EqualFold(r.Model, in.RequestedModel) {
		return Route{}, false
	}
	if r.Auto {
		if end, _ := s.autoReviewLocked(r, from, in.RequestedModel, now); end {
			return Route{}, false
		}
	}
	cause, _ := s.heldRouteLocked(root, r, true, compactNeedOf(sess.Last, needOf(sess, in)))
	return r, cause == ""
}

// switchDecisionLocked is where a request of the thread's owner with no route to follow goes: on the
// ordinary host path, unless it comes over a socket after the owner switched the thread's account and
// before a reply has come from the new one. Where the host reaches an account over a WebSocket of its
// own, it keeps a client's socket on the account of its last reply and offers no other: the pick would
// undo the switch. Naming the provider, with the model unchanged, frees it to offer them all, on a new
// socket when the request continues one it holds. The same frees a socket whose account is not in use, or
// is used up while others take over.
func (s *State) switchDecisionLocked(sess *session, in RouteInput, provider, root string) RouteDecision {
	b := s.bindings[provider+"|"+root]
	if !in.Socket {
		return RouteDecision{}
	}
	if c := s.creds[sess.ServedAuth]; c != nil && c.Provider == provider {
		if pool := s.usableLocked(provider, in.RequestedModel, s.now(), nil); pool.leaves(c.ID, in.RequestedModel) {
			reason := "account used up"
			if !pool.has(c.ID) {
				reason = "account " + notInUse
			}
			return RouteDecision{Handled: true, Provider: provider, Model: in.RequestedModel, Reason: reason}
		}
	}
	if b == nil || b.Reason != switchedReason || b.AuthID == sess.ServedAuth {
		return RouteDecision{}
	}
	return RouteDecision{Handled: true, Provider: provider, Model: in.RequestedModel, Reason: "account " + switchedReason}
}

// The two stops a fallback rule can carry: no enabled account of its provider serves the target,
// or the host's registry does not say (it lists an enabled account with no models or not at all).
const (
	StopUnserved  = "unserved"
	StopUnchecked = "unchecked"
)

// UpdateRegistry keeps host.auth.models' answer: the models each account serves.
func (s *State) UpdateRegistry(list []Registered) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.installRegistryLocked(list)
	s.dirty = true
}

// RegistryUnanswered empties the registry after a refresh got no host.auth.models answer: every
// consumer fails closed, and the offer walk leaves a pending question as it was.
func (s *State) RegistryUnanswered() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.registry, s.registryUnread = registrations(nil), true
	s.dirty = true
}

func (s *State) installRegistryLocked(list []Registered) {
	s.registry, s.registryUnread = registrations(list), false
}

// startRouteLocked sets a session's route and writes its start, after the end of the route it
// replaces.
func (s *State) startRouteLocked(root string, r Route, note, standsIn string, now time.Time) {
	if old, ok := s.routes[root]; ok {
		s.endOfferLocked(root, old, "replaced")
		s.routeLineLocked(EventRouteEnd, root, old, "replaced", "", now)
	}
	s.routes[root] = r
	s.routeLineLocked(EventRoute, root, r, note, standsIn, now)
}

// routeLineLocked writes a route's start or end: who did it (note), the route, and the model a
// fallback stands in for ("" for none).
func (s *State) routeLineLocked(ev, root string, r Route, note, standsIn string, now time.Time) {
	line := LogEntry{T: now.UnixMilli(), Session: RawSession(root), Provider: r.Provider, Model: r.Model, Poll: true, Ev: ev, Note: note}
	if standsIn != "" {
		line.Cause = &Cause{Model: standsIn}
	}
	s.log = append(s.log, line)
}

// replayLineLocked writes a thread continuation answered thread_unsupported_request, and why: the
// session runs on a route, or its thread stays on an account it should not use.
func (s *State) replayLineLocked(in InterceptInput, root, why string, now time.Time) {
	s.log = append(s.log, LogEntry{T: now.UnixMilli(), Session: RawSession(root), Agent: in.Canonical != "" && in.Canonical != root,
		Provider: "claude", Model: in.Model, Poll: true, Ev: EventReplay, Note: why})
}

func (s *State) noteLocked(sess *session, note string) {
	if sess.RouteNote != note {
		sess.RouteNote = note
		s.dirty = true
	}
}

// needOf estimates the tokens a turn needs on another model: the conversation as its last turn read
// it, or the request when that is larger (a turn that continues a thread carries only what is new;
// bytes over three over-estimate text, the safe side), and room for the answer.
func needOf(sess *session, in RouteInput) int {
	return estimate(sess.Last, 0, in)
}

func estimate(last Tokens, input int, in RouteInput) int {
	need := max(input, last.size(), in.BodyBytes/3+in.Attachments*attachmentTokens)
	if in.MaxOutput > 0 {
		return need + in.MaxOutput
	}
	return ContextNeed(need)
}

// compactNeedOf is the tokens a Codex compact needs on another model: the conversation as its last
// reply measured it and room for the summary, or need, the estimate of a turn, when no reply has.
func compactNeedOf(last Tokens, need int) int {
	if size := last.size(); size > 0 {
		return size + compactReserveTokens
	}
	return need
}

// Why a session's held route cannot run its next turn (Decision.ReasonCode beside StopRouteSuspended
// or StopRouteUnfit): the transfer setting suspends a route the user chose to another provider, its
// provider has no account on the proxy, the conversation does not fit its model, or that model's
// context size is unknown.
const (
	RouteSuspended      = "route_suspended"
	RouteNoAccount      = "route_no_account"
	RouteTooLong        = "route_too_long"
	RouteContextUnknown = "route_context_unknown"
)

// How a session leaves its route, by its client (a route stop's params.leave): the band's
// “Back to requested model” for Claude Code, a new session for Codex, which has no band.
const (
	LeaveBack       = "back"
	LeaveNewSession = "new_session"
)

const (
	leaveBackNote       = "Press “Back to requested model” in the band to leave the route."
	leaveNewSessionNote = "Start a new session to leave the route."
)

// leaveOf is how a session of client leaves its route.
func leaveOf(client string) string {
	if client == ClientCodex {
		return LeaveNewSession
	}
	return LeaveBack
}

// transferOffNoteFor is the stop of a turn on a route transfer off suspends, for a session that
// leaves its route as leave says.
func transferOffNoteFor(leave string) string {
	if leave == LeaveNewSession {
		return transferOffCause + " " + leaveNewSessionNote
	}
	return transferOffNote
}

// clientOfRoot is the client a session's canonical root names: Codex for a Codex thread, else
// Claude Code.
func clientOfRoot(root string) string {
	if strings.HasPrefix(root, "codex:") {
		return ClientCodex
	}
	return ClientClaude
}

// heldRouteLocked is why the session's held route r cannot run a turn needing need tokens, with
// available saying whether r's provider has an account on the proxy: "" when it runs, else the
// cause and its note. The router and the read-only simulation decide a held route by it, and
// Intercept stops a turn the router did not send there with that note. The note tells a session what
// it can do: Claude Code compacts or hands off. Codex has no band to write a handoff, and is told to
// compact only when the route can run that compact.
func (s *State) heldRouteLocked(root string, r Route, available bool, need int) (cause, note string) {
	client := clientOfRoot(root)
	if s.transferOffLocked(root, r) {
		return RouteSuspended, transferOffNoteFor(leaveOf(client))
	}
	if !available {
		return RouteNoAccount, r.Provider + " has no account on the proxy"
	}
	switch limit := s.contextLengthLocked(r.Model); {
	case limit == 0:
		cause, note = RouteContextUnknown, "context size of "+r.Model+" unknown"
		if client == ClientClaude {
			note += "; hand off first"
		}
	case need > limit:
		cause, note = RouteTooLong, "conversation too long for "+r.Model
		if client == ClientClaude {
			note += "; compact or hand off first"
		} else if sess := s.sessions[root]; sess != nil && compactNeedOf(sess.Last, need) <= limit {
			note += "; compact first"
		}
	}
	return cause, note
}

// contextLengthLocked is a model's context window: as configured, else its family's. A context or
// thinking suffix ("[1m]", "(high)") names the same model.
func (s *State) contextLengthLocked(model string) int {
	return s.cfg.ContextLimit(model).Tokens
}

// ContextLimit is the context window a fit check holds a model to, and where it comes from: the
// model's own override (`exact`), the override of its name without case, context or thinking
// suffix (`normalized`), its family's built-in size (`family`, Key the family's prefix), or none
// known (`unknown`, Tokens 0).
type ContextLimit struct {
	Tokens int    `json:"tokens"`
	Source string `json:"source"`
	Key    string `json:"key,omitempty"`
}

// ContextLimit is the model's context window under these settings: the exact name before the
// normalized name before the built-in family.
func (c Config) ContextLimit(model string) ContextLimit {
	if n := c.ContextLengths[model]; n > 0 {
		return ContextLimit{n, "exact", model}
	}
	key := modelKey(model)
	if n := c.ContextLengths[key]; n > 0 {
		return ContextLimit{n, "normalized", key}
	}
	for _, f := range contextFamilies {
		if strings.HasPrefix(key, f.prefix) {
			return ContextLimit{f.tokens, "family", f.prefix}
		}
	}
	return ContextLimit{Source: "unknown"}
}

// ContextNeed is what a fit check counts for a conversation of input tokens when the request does
// not say how long the answer may be: the conversation and room for the answer.
func ContextNeed(input int) int { return input + outputReserveTokens }

// InterceptInput is the part of a request about to run upstream that the core needs.
type InterceptInput struct {
	OfferRegistry                     []Registered // host registrations read for this crossing
	OfferUnread                       bool         // the host did not answer that read
	Session                           string       // Claude Code's own session id
	Canonical                         string       // the proxy's id of the request's thread of the session, "" when not known
	TraceID                           string       // id of the inbound HTTP request, shared with its usage records
	Socket                            bool         // a WebSocket's frame, whose TraceID is its whole connection's
	Format                            string       // the client's protocol: "claude" for Claude Code, "openai-response" for Codex
	Model                             string       // the model about to run, after any route
	RequestedModel                    string       // the model the client asked for
	BodyBytes, Attachments, MaxOutput int
	Thread                            string // the request's message-thread type, "" when it carries none
	Tools                             int    // tools the request offers the model
	Tier                              string // the speed the request asked for: a service tier, "fast" for Claude's fast mode, "auto" for none
	Remote                            bool   // it reached the proxy from another device
	Path                              string // the request's path, as the proxy names it in the request's metadata
	Identity                          RouteIdentity
	// RequestID is the host's id of the execution, which a pick's metadata carries from CLIProxyAPI
	// 8.1; Facts what the request asks of the models it names (extra.go).
	RequestID string
	Facts     RequestFacts
}

// traceKey names the request to its usage records: by the trace they share, and for a WebSocket's
// frame by its own request id, which NoteSelection joins to the pick its records name.
func (in InterceptInput) traceKey() string {
	switch {
	case !in.Socket:
		return in.TraceID
	case in.RequestID == "":
		return ""
	}
	return frameKey(in.RequestID)
}

func frameKey(requestID string) string { return "frame|" + requestID }

// NoteSelection takes the pick a request runs on, as the host names both once the pick is made. Only
// a WebSocket's frame needs it: its usage record carries the pick's id and its connection's trace.
func (s *State) NoteSelection(requestID, selectionID string) {
	if requestID == "" || selectionID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := frameKey(requestID)
	if _, ok := s.traces[key]; ok {
		s.selections[selectionID] = key
	}
}

// traceKeyLocked is the key of the request a usage record tells of: the frame its pick served, else
// its trace.
func (s *State) traceKeyLocked(u Usage) string {
	if key, ok := s.selections[u.SelectionID]; ok {
		return key
	}
	return u.TraceID
}

// noteOnRouteLocked marks the request of in as one the session's route r sent to its model.
func (s *State) noteOnRouteLocked(in InterceptInput, r Route) {
	key := in.traceKey()
	if tr, ok := s.traces[key]; ok {
		tr.Route = RouteUser
		if r.Auto {
			tr.Route = RouteAuto
		}
		s.traces[key] = tr
	}
	s.noteRoutedLocked(in)
}

// trace is what Intercept saw of an inbound request, kept for its usage records.
type trace struct {
	// At is when the request reached the proxy, from which the client's wait is measured.
	At time.Time
	// Model is the model it runs, after routing: the one its picks name, by which every per-model
	// state is kept, where its usage records name the model the executor ran.
	Model string
	// Compact marks a request to Codex's compact path, after whose failure the proxy leaves the account
	// alone. A compact sent as an ordinary request is told by Identity, and fails as a turn does.
	Compact bool
	// Thread marks a request whose conversation lives on the account that answers: an Anthropic
	// message thread, and every Codex request but a side one, which continues its conversation
	// where it ran.
	Thread bool
	// Side marks a request beside the conversation: a permission check, a title or a summary, often
	// on a smaller model. Claude Code's carry no tools, where its turns offer them, except a thread
	// continuation, which inherits them. Codex says it of the request (RouteIdentity.Purpose).
	Side   bool
	Tier   string
	Remote bool
	// What the request asked for and how it reached Model, for its attempts' lines: the model the
	// client named, the client by its protocol, and whether a route sent it there.
	Requested string
	Client    string
	Route     string
	// Served is what answered the request, once an attempt did: a later record of the same request
	// that tells a tool's own tokens is then known from another attempt (State.Observe).
	Served servedBy
	// Identity is who sent it and why, and Generation where its session's next turn went when it
	// arrived: its success establishes the session's principal only for the same of both.
	// Provisional marks a turn a local automatic replacement not yet committed served.
	Identity    RouteIdentity
	Generation  uint64
	Provisional bool
	// Request is the host's id of its execution, whose record a success finishes.
	Request string
	// Connection is the trace all frames of a client's WebSocket share; "" for a request over HTTP.
	Connection string
}

// servedBy is the attempt that answered a request: its account, the model its record named and the
// session it ran for.
type servedBy struct{ Account, Model, Root string }

// InterceptDecision stops a request with an Anthropic-style 400 when Terminate is set, or with a 503
// when Reconnect is set too: Codex then sends the turn again on a new connection.
type InterceptDecision struct {
	Terminate bool
	Reconnect bool
	ErrorCode string // error.details.error_code, read by Claude Code
	StopCode  string // the stop reason's code, for a stop because of the choice of accounts
	Message   string
}

// threadUnsupported is the error code that makes Claude Code resend the turn without a message
// thread and keep the session stateless on that model.
const threadUnsupported = "thread_unsupported_request"

func (s *State) NeedsThreadAccountList(in InterceptInput) bool {
	if in.Format != "claude" || in.Thread != "continue" || in.Session == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, b := s.boundLocked([]string{"claude"}, in.Canonical, rootFromRaw(in.Session))
	return b != nil && s.now().Sub(s.inventoryAt) > inventoryAge
}

// NeedsOfferRegistry keeps live host reads off ordinary requests and
// independent menu routes. The decision itself is made at interception.
func (s *State) NeedsOfferRegistry(in InterceptInput) bool {
	if in.Format != "claude" {
		return false
	}
	root := in.Identity.Root
	if in.Session != "" {
		root = rootFromRaw(in.Session)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.routes[root]
	return r.episode != "" && r.scope == in.Identity.Scope && !s.transferOffLocked(root, r)
}

// NeedsStopRead names the accounts whose old readings would stop the request at Intercept, so they are
// worth reading first: a reset that came early ends the stop. None when it would not stop on one.
func (s *State) NeedsStopRead(in InterceptInput) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if stop := s.frontStopLocked(in.Model, now); stop != nil {
		return stop.stale(now)
	}
	return nil
}

// frontStopLocked is the stop of a request for model before an account is picked: no account in use
// can serve it, for a cause that stays. What can end within minutes, or only an offer can tell, is the
// pick's to decide. So is a model whose provider its name does not say, one that a payer rule may
// serve, and one that another provider on the proxy serves too.
func (s *State) frontStopLocked(model string, now time.Time) *chosenStop {
	provider := ProviderOfModel(model)
	if provider == "" || !s.limitedLocked(provider, now) {
		return nil
	}
	stop := s.chosenStopLocked(provider, model, nil, now)
	if stop == nil || stop.passing || stop.Code == StopNoAccount || s.mayPayLocked(provider, model, now) {
		return nil
	}
	key := modelKey(model)
	for id, r := range s.registry {
		if r.Provider != provider && !s.inventory[id].Disabled && registers(r.Models, key) {
			return nil
		}
	}
	return stop
}

// mayPayLocked tells whether a payer rule names the model and an account that is on and only used up,
// on a proxy whose picks can use one.
func (s *State) mayPayLocked(provider, model string, now time.Time) bool {
	if provider != "claude" || s.pickIDs == pickIDsMissing {
		return false
	}
	for _, rule := range s.cfg.ClaudeExtraUsage {
		if modelKey(rule.Model) != modelKey(model) {
			continue
		}
		for id, c := range s.creds {
			if s.identities[id].Reference == rule.AccountReference && c.Provider == provider &&
				s.standingLocked(provider, id, now).Use == UseOn && s.heldLocked(c, model, now, false).code == RankUsedUp {
				return true
			}
		}
	}
	return false
}

// Intercept runs after the route decision and before credential selection. A request routed to
// another model must send its whole history, because a message thread keeps the model and the
// provider it began on; and a routed request that could not be sent there is stopped rather than
// quietly served by the original model.
func (s *State) Intercept(in InterceptInput) (out InterceptDecision) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	root := in.Identity.Root
	if in.Session != "" {
		root = rootFromRaw(in.Session)
	}
	generation := s.generationLocked(root)
	key := in.traceKey()
	if key != "" {
		claude := in.Format == "claude"
		side := claude && in.Tools == 0 && in.Thread == "" || !claude && in.Identity.Purpose == PurposeSide
		tr := trace{At: now, Model: in.Model, Compact: strings.HasSuffix(in.Path, "/responses/compact"),
			Thread: in.Thread != "" || !claude && !side, Side: side, Tier: in.Tier, Remote: in.Remote,
			Requested: in.RequestedModel, Client: ClientOf(in.Format), Route: RouteNone, Identity: in.Identity, Generation: generation,
			Request: in.RequestID}
		if in.Socket {
			tr.Connection = in.TraceID
		}
		if _, carried := s.traces[key]; carried && in.Socket {
			tr.Identity.Reason = ReasonSocket // two frames under one id: a reply to it is neither's for sure
		}
		s.traces[key] = tr
	}
	s.noteExecutionLocked(in, generation, now)
	if c := s.connections[in.TraceID]; c != nil {
		c.at = now
	}
	defer func() {
		switch {
		case out.Terminate:
		case s.reconnectLocked(in, now):
			out = InterceptDecision{Terminate: true, Reconnect: true,
				Message: "quota-pilot: this connection stays on the account that compacted the conversation. Send the turn again on a new connection."}
		default:
			s.reserveChoiceLocked(root, in, now)
		}
	}()
	if in.Identity.Protocol == "claude" {
		s.sessions[in.Identity.Root].noteBandScope(in.Identity.Scope)
	}
	// Whatever the request is for: a turn, a subagent, a title, a compact or a token count.
	if stop := s.frontStopLocked(in.Model, now); stop != nil {
		return InterceptDecision{Terminate: true, StopCode: stop.Code, Message: stop.Reason}
	}
	size := RouteInput{BodyBytes: in.BodyBytes, Attachments: in.Attachments, MaxOutput: in.MaxOutput}
	changed := InterceptDecision{Terminate: true, Message: "quota-pilot: the replacement changed before dispatch. Check the model and try again."}
	// A compact the router left alone is not the route's to stop. One it sent to the route's model runs
	// there only while the route still takes it.
	if in.Identity.compact() {
		r, routed := s.routeOfLocked(in.Identity.Root, in.RequestedModel)
		if !routed || !strings.EqualFold(in.Model, r.Model) || strings.EqualFold(in.Model, in.RequestedModel) {
			return InterceptDecision{}
		}
		size.Identity, size.RequestedModel = in.Identity, in.RequestedModel
		if _, runs := s.compactRouteLocked(size, now); !runs {
			return changed
		}
		s.noteOnRouteLocked(in, r)
		return InterceptDecision{}
	}
	// Route roots any other Codex request only for a scoped main turn, so one that is not was never the
	// route's to send and is not its to stop.
	if root == "" || in.Format == "openai-response" && !in.Identity.Main() {
		return InterceptDecision{}
	}
	var last Tokens
	if sess := s.sessions[root]; sess != nil {
		last = sess.Last
	}
	need := estimate(last, 0, size)
	// A turn a local automatic replacement chosen for this caller sent to its target: a route in all
	// but name until it succeeds, so a thread it carries cannot run there either.
	if in.Identity.Main() {
		if p, ok := s.provisional[provisionalOf(in.Identity, in.RequestedModel, generation)]; ok && strings.EqualFold(in.Model, p.route.Model) {
			if root != in.Identity.Root || now.Sub(p.at) >= provisionalTTL ||
				!p.route.current(s.cfg) || s.mismatchLocked(root, in.Identity.Scope) {
				return changed
			}
			plan := s.preRouteLocked(root, walkInput{
				provider: p.route.Provider, model: in.RequestedModel, need: need,
				identity: in.Identity, facts: in.Facts,
			}, false, now)
			if plan.walk.chosen == nil || plan.walk.chosen.Model != p.route.Model {
				return changed
			}
			if in.Thread != "" {
				s.replayLineLocked(in, root, "route", now)
				return InterceptDecision{Terminate: true, ErrorCode: threadUnsupported,
					Message: "message threads are off while this session runs on " + p.route.Model}
			}
			if tr, ok := s.traces[key]; ok {
				tr.Route, tr.Provisional = RouteAuto, true
				s.traces[key] = tr
			}
			s.noteRoutedLocked(in)
			return InterceptDecision{}
		}
	}
	from := ProviderOfModel(in.RequestedModel)
	r, routed := s.routeOfLocked(root, in.RequestedModel)
	// Another caller's request is not the route's to stop or to send elsewhere (see Route).
	routed = routed && !s.mismatchLocked(root, in.Identity.Scope)
	// Back or an ownership change can land after routing but before
	// interception. Never dispatch a previously rewritten crossing then.
	if from == "claude" && in.Model != "" && ProviderOfModel(in.Model) == "codex" &&
		(!routed || r.Provider != "codex" || r.Model != in.Model) {
		return changed
	}
	if routed && r.episode != "" {
		if in.OfferRegistry != nil {
			s.installRegistryLocked(in.OfferRegistry)
		}
		reason := s.checkOfferLocked(root, r, in.Identity, in.RequestedModel, need, in.Facts, in.OfferUnread || s.registryUnread, now)
		if (reason == StepTransferOff || reason == offerUnread) && s.transferOffLocked(root, r) {
			reason = ""
		}
		if reason == offerUnread {
			return InterceptDecision{Terminate: true, Message: "quota-pilot: cannot read the Codex model registrations now. Try again."}
		}
		if reason != "" {
			if reason == StepTooLong {
				return InterceptDecision{Terminate: true, Message: "quota-pilot: conversation too long for " + r.Model + ". " + leaveBackNote}
			}
			if reason != OwnedNotOwned {
				s.endOfferLocked(root, r, reason)
				s.routeLineLocked(EventRouteEnd, root, r, reason, "", now)
				delete(s.routes, root)
				s.sessions[root].Generation++
				s.sessions[root].GenerationAt = now
				s.dirty = true
			}
			if !strings.EqualFold(in.Model, r.Model) {
				routed = false
			} else if reason == StepUnchecked || reason == StepUnserved {
				return InterceptDecision{Terminate: true, Message: "quota-pilot: cannot verify the Codex model registration. Check the model before trying again."}
			} else {
				return changed
			}
		}
	}
	// The router left this native turn on its own model. A withheld
	// automatic fallback must not block service if permission has since changed.
	if routed && r.Auto && r.yielded && in.Identity.Main() && in.Model == in.RequestedModel {
		routed = false
	}
	redirect := routed && from != "" && !(r.Provider == from && strings.EqualFold(r.Model, in.RequestedModel))

	// A route the user chose to another provider, which the policy now turns off: suspended, so the
	// request goes neither there nor, unasked, back to the model the session asks for.
	if redirect && s.transferOffLocked(root, r) {
		return InterceptDecision{Terminate: true, Message: "quota-pilot: " + transferOffNoteFor(leaveOf(ClientOf(in.Format)))}
	}
	if redirect && s.routeActiveLocked(root, r) {
		if strings.EqualFold(in.Model, r.Model) {
			if !r.current(s.cfg) {
				return changed
			}
			if cause, _ := s.heldRouteLocked(root, r, true, need); cause != "" {
				return changed
			}
			if r.Auto && !r.unreviewed && in.Identity.Main() {
				if end, _ := s.autoReviewLocked(r, from, in.RequestedModel, now); end {
					return changed
				}
			}
		}
		// A thread keeps one model, on one provider: its continuation cannot run on another.
		if in.Thread != "" {
			s.replayLineLocked(in, root, "route", now)
			return InterceptDecision{Terminate: true, ErrorCode: threadUnsupported,
				Message: "message threads are off while this session runs on " + r.Model}
		}
		// The router did not send it there (the conversation does not fit, or the provider has no
		// account): stopped, rather than served by the original model unasked.
		sent := strings.EqualFold(in.Model, r.Model)
		if !sent {
			note := "the request could not be sent there"
			if sess := s.sessions[root]; sess != nil && sess.RouteNote != "" {
				note = sess.RouteNote
			}
			out := leaveBackNote
			if leaveOf(ClientOf(in.Format)) == LeaveNewSession {
				out = leaveNewSessionNote
			}
			return InterceptDecision{Terminate: true, Message: fmt.Sprintf(
				"quota-pilot: this session is routed to %s (%s), but %s. %s", r.Provider, r.Model, note, out)}
		}
		s.noteOnRouteLocked(in, r)
	}
	// A thread continuation the proxy would hold on the thread's account, where the session should
	// no longer run: Claude Code sends it again without the thread, and the pick decides.
	if in.Format == "claude" && in.Thread == "continue" {
		canonical := in.Canonical
		if canonical == "" {
			canonical = root
		}
		if !s.threadStaysLocked(canonical, root, in.Model, now) {
			s.replayLineLocked(in, root, "account", now)
			return InterceptDecision{Terminate: true, ErrorCode: threadUnsupported,
				Message: "quota-pilot: this session runs on another account now; its message thread stays on the one it left"}
		}
	}
	return InterceptDecision{}
}
