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
	{"claude-haiku-4-5", 200000},
	{"gpt-", 272000},
}

// outputReserveTokens keeps room for the answer when a request does not say how long it may be.
const outputReserveTokens = 32000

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
	// Turn lets the legacy router establish or reconsider an automatic route.
	// It does not prove that the request came from the main conversation.
	Turn bool
	// Identity is who sent the request and why. Under policy v1 it alone decides a main turn.
	Identity RouteIdentity
	// Facts is what the request asks of the models it names, read as its interception reads them:
	// under policy v1 an automatic payer rule may serve the requested model before any replacement.
	Facts RequestFacts
}

// RouteDecision sends a request to another model when Handled. Recheck asks for a fresh host
// account list before establishing, ending or replacing an automatic route. Refresh asks for
// quota to be read before deciding whether an idle automatic route can end.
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

// routeActiveLocked is whether the session's route runs: not an automatic one policy v1 did not
// commit, nor one to another provider the policy turned off (transfer.go), nor one to a Google
// product, which an earlier version could save and this one does not verify (observed.go).
func (s *State) routeActiveLocked(root string, r Route) bool {
	return (!r.Auto || r.qualified || !s.scopedLocked()) && !s.transferOffLocked(root, r) && !Observed(r.Provider)
}

// scopedLocked is policy v1 in effect: an automatic replacement then needs a verified caller.
func (s *State) scopedLocked() bool {
	return s.cfg.Policy.Mode == "policy" || s.cfg.Policy.Mode == "safe"
}

// unverifiedCaller is the route note of a turn policy v1 cannot replace automatically: the session
// header alone does not say who sent it.
const unverifiedCaller = "automatic fallback needs a caller the proxy accepted; a session header alone is not enough under policy v1"

const suspendedFallback = "Automatic fallback is suspended. The old route has no verified caller scope. Use back in the band or restore the previous settings."

// Route checks saved routes before consulting the fallback map. A new automatic route
// needs fresh evidence of exhaustion and a target that fits the request. Keep suspended
// routes for Back. Intercept rechecks the policy because it can change after routing.
func (s *State) Route(in RouteInput) RouteDecision {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.lastActivity = now
	from := ProviderOfModel(in.RequestedModel)
	scoped := s.scopedLocked()
	root := ""
	switch {
	case in.Session != "":
		root = rootFromRaw(in.Session)
	case scoped && in.Identity.Main():
		root = in.Identity.Root // a native session without Claude Code's header, under policy v1
	}
	if root == "" || from == "" {
		return RouteDecision{}
	}
	// Another caller sending the session's id gets the model it asked for: the session's route, and
	// any route it would start, are its principal's. Nothing is kept of the request.
	if s.mismatchLocked(root, in.Identity.Scope) {
		return RouteDecision{Reason: ReasonMismatch}
	}
	// Under policy v1 only the native signals and the caller decide a main turn.
	turn := in.Turn
	if scoped {
		turn = in.Identity.Purpose == PurposeMain
	}
	in.Turn = turn
	sess := s.sessionLocked(root, now)
	if in.Turn && sess.RequestedModel != in.RequestedModel {
		sess.RequestedModel = in.RequestedModel
		s.dirty = true
	}
	available := map[string]bool{}
	for _, p := range in.Available {
		available[strings.ToLower(p)] = true
	}

	// A route to a Google product counts as none: the session's turns go where they would without it.
	r, routed := s.routeOfLocked(root, in.RequestedModel)
	routed = routed && !Observed(r.Provider)
	if routed && !s.routeActiveLocked(root, r) {
		return RouteDecision{}
	}
	// Under policy v1 an automatic route runs only while the requested model's order names its
	// target as an automatic step: once an edit drops it, the route ends before this request is
	// sent, and the request decides again from that order.
	if routed && r.Auto && scoped && !policy.Automatic(s.cfg.ReplacementOrder, from, in.RequestedModel, r.Provider, r.Model) {
		delete(s.routes, root)
		s.routeLineLocked(EventRouteEnd, root, r, "policy", "", now)
		s.dirty = true
		routed = false
	}
	// An automatic route is decided again when going back costs nothing (what it stood in for can
	// serve, and the session has rested past its cache), or when its own target has run out. Under
	// policy v1 both read the model's exact serving set, as the walk does, and a target no enabled
	// account serves is decided again too.
	if routed && r.Auto && in.Turn && in.InventoryRead != "failed" && in.QuotaRead != "failed" {
		var health string
		var gone bool
		if scoped {
			health = s.servingLocked(from, in.RequestedModel, now).Health
			v := s.servingLocked(r.Provider, r.Model, now)
			gone = v.Health == "exhausted" || v.Status == StopUnserved
		} else {
			health = s.healthLocked(from, in.RequestedModel, now)
			gone = s.healthLocked(r.Provider, r.Model, now) == "exhausted"
		}
		rested := s.cfg.returnAfterIdle() > 0 && now.Sub(r.At) >= s.cfg.returnAfterIdle()
		free := rested && health == "healthy"
		if free || gone {
			if now.Sub(s.inventoryAt) > inventoryFresh {
				if in.InventoryRead == "" {
					return RouteDecision{Recheck: true}
				}
			} else {
				delete(s.routes, root)
				s.routeLineLocked(EventRouteEnd, root, r, "auto", "", now)
				s.dirty = true
				routed = false
			}
		} else if rested && health == "unknown" && in.QuotaRead == "" {
			return RouteDecision{Refresh: true}
		}
	}
	// An established route that cannot run is not handled here: the router cannot fail a
	// request, so Intercept stops it instead of letting it fall back to the original model.
	if routed {
		r.At = now
		s.routes[root] = r
		s.dirty = true
		if r.Provider == from && strings.EqualFold(r.Model, in.RequestedModel) {
			return RouteDecision{}
		}
		note := ""
		if !available[r.Provider] {
			note = r.Provider + " has no account on the proxy"
		} else {
			note = s.fitsLocked(r.Model, needOf(sess, in))
		}
		if in.Turn {
			s.noteLocked(sess, note)
		}
		if note != "" {
			return RouteDecision{}
		}
		return RouteDecision{Handled: true, Provider: r.Provider, Model: r.Model, Reason: "session routed to " + r.Model}
	}

	// Without a route, the note says why the fallback could not run; each turn of the conversation
	// decides it afresh, so it clears once the reason is gone. Under policy v1 the requested model's
	// own order decides (replacement.go); the flat map is legacy settings' alone.
	to, note := Route{}, ""
	switch {
	case scoped:
		w := s.replacementLocked(walkInput{provider: from, model: in.RequestedModel, need: needOf(sess, in), identity: in.Identity,
			facts: in.Facts}, now)
		if w.chosen != nil {
			to = Route{Provider: w.chosen.Provider, Model: w.chosen.Model, From: modelKey(in.RequestedModel)}
		}
		note = w.note()
	case s.healthLocked(from, in.RequestedModel, now) == "exhausted":
		to, note = s.fallbackLocked(s.cfg.FallbackMap, from, in.RequestedModel, available, now, true)
		if to.Model != "" {
			if note = s.fitsLocked(to.Model, needOf(sess, in)); note != "" {
				to = Route{}
			}
		}
	}
	if to.Model == "" || !in.Turn {
		if in.Turn {
			s.noteLocked(sess, note)
		}
		return RouteDecision{}
	}
	if scoped && !in.Identity.Main() {
		s.noteLocked(sess, unverifiedCaller)
		return RouteDecision{Reason: in.Identity.Reason}
	}
	if now.Sub(s.inventoryAt) > inventoryFresh {
		return RouteDecision{Recheck: in.InventoryRead == ""}
	}
	to.At, to.Auto = now, true
	reason := modelKey(in.RequestedModel) + " used up; automatic fallback"
	s.noteLocked(sess, "")
	if scoped {
		// Chosen for this caller's turn alone: it becomes the session's route once a turn it served
		// succeeds (verifyPrincipalLocked), and is never another caller's.
		s.provisional[provisionalOf(in.Identity, in.RequestedModel, sess.Generation)] = provisional{route: to, at: now}
		return RouteDecision{Handled: true, Provider: to.Provider, Model: to.Model, Reason: reason}
	}
	to.scope = in.Identity.Scope
	s.startRouteLocked(root, to, "auto", modelKey(in.RequestedModel), now)
	s.dirty = true
	return RouteDecision{Handled: true, Provider: to.Provider, Model: to.Model, Reason: reason}
}

// fallbackOf is what a fallback map names for a model: the entry of the longest key its id starts
// with, else its provider's, and that key. A value is a model, or provider:model.
func fallbackOf(m map[string]string, source, model string) (key, provider, target string) {
	id, key := modelKey(model), source
	for k := range m {
		if k != "" && strings.HasPrefix(id, k) && (len(k) > len(key) || !strings.HasPrefix(id, key)) {
			key = k
		}
	}
	provider, target = fallbackTarget(m[key])
	return key, provider, target
}

// fallbackTarget reads a fallback map value: "provider:model", or a model of the provider its id
// names.
func fallbackTarget(value string) (provider, model string) {
	if p, m, ok := strings.Cut(value, ":"); ok {
		return strings.ToLower(strings.TrimSpace(p)), strings.TrimSpace(m)
	}
	return ProviderOfModel(value), strings.TrimSpace(value)
}

// fallbackLocked follows the fallback map from a model that is used up on every account to the
// first model that can serve: what the map names for it, and for that in turn when it is used up
// too. An automatic lookup stops silently at a provider boundary. Only a manual route command
// can authorize crossing it.
func (s *State) fallbackLocked(m map[string]string, from, requested string, available map[string]bool, now time.Time, automatic bool) (Route, string) {
	seen := map[string]bool{from + ":" + modelKey(requested): true}
	for source, model := from, requested; ; {
		_, provider, target := fallbackOf(m, source, model)
		crossing := provider != from
		switch {
		case automatic && crossing:
			return Route{}, ""
		case target == "" || provider == "" || seen[provider+":"+modelKey(target)]:
			if model == requested {
				return Route{}, from + " is used up and no fallback is configured"
			}
			return Route{}, from + " is used up, and so is what it falls back to"
		case !available[provider]:
			return Route{}, from + " is used up and its fallback " + provider + " has no account on the proxy"
		case s.targetLocked(provider, target) == StopUnserved:
			return Route{}, from + " is used up and no account serves its fallback " + target
		}
		seen[provider+":"+modelKey(target)] = true
		if s.healthLocked(provider, target, now) == "exhausted" {
			source, model = provider, target
			continue
		}
		to := Route{Provider: provider, Model: target}
		if !crossing {
			to.From = modelKey(requested) // it stands in for the model asked alone
		}
		return to, ""
	}
}

// The two stops a fallback rule can carry: no enabled account of its provider serves the target,
// or the host's registry does not say (the provider has no account, or an enabled one the registry
// lists with no models or not at all).
const (
	StopUnserved  = "unserved"
	StopUnchecked = "unchecked"
)

// UpdateRegistry keeps host.auth.models' answer: the models each account serves.
func (s *State) UpdateRegistry(list []Registered) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.registry = registrations(list)
	s.dirty = true
}

// targetLocked is the stop a fallback to model on provider carries: "" when an enabled account
// serves it.
func (s *State) targetLocked(provider, model string) string {
	key, seen, unknown := modelKey(model), false, false
	for _, c := range s.creds {
		if c.Provider != provider {
			continue
		}
		seen = true
		models := s.registry[c.ID].Models
		switch {
		case c.Disabled:
		case slices.ContainsFunc(models, func(m string) bool { return modelKey(m) == key }):
			return ""
		case len(models) == 0:
			unknown = true
		}
	}
	if !seen || unknown {
		return StopUnchecked
	}
	return StopUnserved
}

// stopsLocked is, per fallback map entry, the stop its target carries; nil when none does.
func (s *State) stopsLocked() map[string]string {
	var stops map[string]string
	for key, value := range s.cfg.FallbackMap {
		provider, target := fallbackTarget(value)
		if target == "" {
			continue
		}
		if stop := s.targetLocked(provider, target); stop != "" {
			if stops == nil {
				stops = map[string]string{}
			}
			stops[key] = stop
		}
	}
	return stops
}

// startRouteLocked sets a session's route and writes its start, after the end of the route it
// replaces.
func (s *State) startRouteLocked(root string, r Route, note, standsIn string, now time.Time) {
	if old, ok := s.routes[root]; ok {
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
	last := sess.Last
	need := max(int(last.Input+last.CacheRead+last.CacheCreation+last.Output), in.BodyBytes/3+in.Attachments*attachmentTokens)
	if in.MaxOutput > 0 {
		return need + in.MaxOutput
	}
	return ContextNeed(need)
}

// fitsLocked returns "" when a turn needing need tokens fits the model, otherwise the reason.
func (s *State) fitsLocked(model string, need int) string {
	limit := s.contextLengthLocked(model)
	if limit == 0 {
		return "context size of " + model + " unknown; hand off first"
	}
	if need > limit {
		return "conversation too long for " + model + "; compact or hand off first"
	}
	return ""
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
	Session        string // Claude Code's own session id
	Canonical      string // the proxy's id of the request's thread of the session, "" when not known
	TraceID        string // id of the inbound HTTP request, shared with its usage records
	Format         string // the client's protocol: "claude" for Claude Code, "openai-response" for Codex
	Model          string // the model about to run, after any route
	RequestedModel string // the model the client asked for
	Thread         string // the request's message-thread type, "" when it carries none
	Tools          int    // tools the request offers the model
	Tier           string // the speed the request asked for: a service tier, "fast" for Claude's fast mode, "auto" for none
	Remote         bool   // it reached the proxy from another device
	Path           string // the request's path, as the proxy names it in the request's metadata
	Identity       RouteIdentity
	// RequestID is the host's id of the execution, which a pick's metadata carries from CLIProxyAPI
	// 8.1; Facts what the request asks of the models it names (extra.go).
	RequestID string
	Facts     RequestFacts
}

// trace is what Intercept saw of an inbound request, kept for its usage records.
type trace struct {
	// At is when the request reached the proxy, from which the client's wait is measured.
	At time.Time
	// Model is the model it runs, after routing: the one its picks name, by which every per-model
	// state is kept, where its usage records name the model the executor ran.
	Model string
	// Compact marks a Codex compact request, after whose failure the proxy leaves the account alone.
	Compact bool
	// Thread marks a request whose conversation lives on the account that answers: an Anthropic
	// message thread, and every Codex request, which continues its conversation where it ran.
	Thread bool
	// Side marks a Claude Code request without tools beside the conversation: a permission check,
	// a title or a summary, often on a smaller model. Its turns offer tools, except a thread
	// continuation, which inherits them.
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
}

// servedBy is the attempt that answered a request: its account, the model its record named and the
// session it ran for.
type servedBy struct{ Account, Model, Root string }

// InterceptDecision stops a request with an Anthropic-style 400 when Terminate is set.
type InterceptDecision struct {
	Terminate bool
	ErrorCode string // error.details.error_code, read by Claude Code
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
	if in.TraceID != "" {
		claude := in.Format == "claude"
		s.traces[in.TraceID] = trace{At: now, Model: in.Model, Compact: strings.HasSuffix(in.Path, "/responses/compact"),
			Thread: in.Thread != "" || !claude, Side: claude && in.Tools == 0 && in.Thread == "", Tier: in.Tier, Remote: in.Remote,
			Requested: in.RequestedModel, Client: ClientOf(in.Format), Route: RouteNone, Identity: in.Identity, Generation: generation,
			Request: in.RequestID}
	}
	s.noteExecutionLocked(in, generation, now)
	defer func() {
		if out.ErrorCode != threadUnsupported {
			s.reserveChoiceLocked(root, in, now)
		}
	}()
	if in.Identity.Protocol == "claude" {
		s.sessions[in.Identity.Root].noteBandScope(in.Identity.Scope)
	}
	if in.Identity.Protocol != "" && s.selectors.Seen(in.Identity.Scope, now) {
		s.dirty = true
	}
	// Route roots a Codex request only for a scoped main turn, so any other Codex request was never
	// the route's to send and is not its to stop.
	if root == "" || in.Format == "openai-response" && !(s.scopedLocked() && in.Identity.Main()) {
		return InterceptDecision{}
	}
	// A turn a local automatic replacement chosen for this caller sent to its target: a route in all
	// but name until it succeeds, so a thread it carries cannot run there either.
	if s.scopedLocked() && in.Identity.Main() {
		if p, ok := s.provisional[provisionalOf(in.Identity, in.RequestedModel, generation)]; ok && strings.EqualFold(in.Model, p.route.Model) {
			if in.Thread != "" {
				s.replayLineLocked(in, root, "route", now)
				return InterceptDecision{Terminate: true, ErrorCode: threadUnsupported,
					Message: "message threads are off while this session runs on " + p.route.Model}
			}
			if tr, ok := s.traces[in.TraceID]; ok {
				tr.Route, tr.Provisional = RouteAuto, true
				s.traces[in.TraceID] = tr
			}
			s.noteRoutedLocked(in)
			return InterceptDecision{}
		}
	}
	from := ProviderOfModel(in.RequestedModel)
	r, routed := s.routeOfLocked(root, in.RequestedModel)
	// Another caller's request is not the route's to stop or to send elsewhere (see Route), and a
	// route to a Google product is not followed: the request goes on as if there were none.
	routed = routed && !s.mismatchLocked(root, in.Identity.Scope) && !Observed(r.Provider)
	redirect := routed && from != "" && !(r.Provider == from && strings.EqualFold(r.Model, in.RequestedModel))
	if redirect && r.Auto && !r.qualified && s.cfg.Policy.Mode == "policy" {
		return InterceptDecision{Terminate: true, Message: suspendedFallback}
	}
	// A route the user chose to another provider, which the policy now turns off: suspended, so the
	// request goes neither there nor, unasked, back to the model the session asks for.
	if redirect && s.transferOffLocked(root, r) {
		return InterceptDecision{Terminate: true, Message: "quota-pilot: " + transferOffNote}
	}
	if redirect && s.routeActiveLocked(root, r) {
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
			out := fmt.Sprintf("Use back to %s in the band to leave the route.", from)
			if in.Format == "openai-response" {
				out = "Start a new session to leave the route."
			}
			return InterceptDecision{Terminate: true, Message: fmt.Sprintf(
				"quota-pilot: this session is routed to %s (%s), but %s. %s", r.Provider, r.Model, note, out)}
		}
		if tr, ok := s.traces[in.TraceID]; ok {
			tr.Route = RouteUser
			if r.Auto {
				tr.Route = RouteAuto
			}
			s.traces[in.TraceID] = tr
		}
		s.noteRoutedLocked(in)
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
