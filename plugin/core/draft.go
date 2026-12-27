package core

import (
	"maps"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// BootID names this run of the plugin; it never changes after New.
func (s *State) BootID() string { return s.bootID }

// DraftRequest names a request a draft is previewed for: its provider and model, whether it is a
// main turn, and the input tokens and answer room it carries (0 when not given).
type DraftRequest struct {
	Provider, Model, Session string
	Main                     bool
	InputTokens, MaxOutput   int
}

// Simulation is a read-only main or side request, with no payer authority.
// Only management readers can supply a session or see the comparison.
type Simulation struct {
	RoutesEnding    int           `json:"routes_ending"`
	RoutesSuspended int           `json:"routes_suspended"`
	RoutesResuming  int           `json:"routes_resuming"`
	Shared          []string      `json:"shared,omitempty"`
	ContextFallback *ContextLimit `json:"context_fallback,omitempty"`
	Events          Events        `json:"events"`
	Decision        Decision      `json:"decision"`
	Replacement     Replacement   `json:"replacement"`
	Context         ContextLimit  `json:"context"`
	Need            int           `json:"-"`
}

func (s *State) PreviewDraft(cfg Config, req DraftRequest) (Decision, Replacement, time.Time) {
	draft, _, at := s.CompareDraft(cfg, req)
	return draft.Decision, draft.Replacement, at
}

// CompareDraft freezes both inventory and clock across the two simulations.
// No reload, host request or change to a session is involved.
func (s *State) CompareDraft(cfg Config, req DraftRequest) (Simulation, Simulation, time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	running := s.cfg
	live := s.simulateLocked(req, now)
	live.Events = s.eventsLocked(now)
	s.cfg = cfg.Normalized()
	defer func() { s.cfg = running }()
	draft := s.simulateLocked(req, now)
	draft.Events = s.eventsLocked(now)
	for root, r := range s.routes {
		if r.Auto && r.Provider == req.Provider && r.From == modelKey(req.Model) && !r.current(s.cfg) {
			draft.RoutesEnding++
		}
		if sess := s.sessions[root]; r.episode != "" && sess != nil && sess.offer != nil {
			q := sess.offer
			if q.Status != "accepted" || q.revision != s.cfg.offerRevision(q.Source, &q.FallbackOffer) {
				if req.Provider == "claude" && modelKey(q.Source) == modelKey(req.Model) {
					draft.RoutesEnding++
				}
				continue
			}
		}
		if running.Transfer != TransferOff && s.transferOffLocked(root, r) {
			draft.RoutesSuspended++
		}
		if running.Transfer == TransferOff && s.cfg.Transfer != TransferOff && s.crossesLocked(root, r) {
			draft.RoutesResuming++
		}
	}
	if source := draft.Replacement.Source; source != "" {
		for _, m := range s.registeredLocked()[req.Provider] {
			if key, _, _ := policy.Rule(s.cfg.ReplacementOrder, req.Provider, m); key == source && m != modelKey(req.Model) {
				draft.Shared = append(draft.Shared, m)
			}
		}
	}
	if draft.Context.Source == "exact" || draft.Context.Source == "normalized" {
		without := s.cfg
		without.ContextLengths = maps.Clone(without.ContextLengths)
		delete(without.ContextLengths, draft.Context.Key)
		fallback := without.ContextLimit(req.Model)
		draft.ContextFallback = &fallback
	}
	return draft, live, now
}

func (s *State) simulateLocked(req DraftRequest, now time.Time) Simulation {
	var last Tokens
	if req.Session != "" {
		if sess := s.sessions[rootFromRaw(req.Session)]; sess != nil {
			last = sess.Last
		}
	}
	need := estimate(last, req.InputTokens, RouteInput{MaxOutput: req.MaxOutput})
	in := walkInput{provider: req.Provider, model: req.Model, need: need}
	if !req.Main {
		in.notMain = PurposeSide
	}
	root := rootFromRaw(req.Session)
	if req.Session == "" {
		root = ""
	}
	plan := s.preRouteLocked(root, in, false, now)
	w := plan.walk
	w.Uncertain = []string{UncertainCaller}
	provider, model := req.Provider, req.Model
	if w.chosen != nil {
		provider, model = w.chosen.Provider, w.chosen.Model
	}
	if r := plan.held; r.Model != "" && !(r.Provider == provider && strings.EqualFold(r.Model, model)) {
		provider, model = r.Provider, r.Model
		if cause, note := s.heldRouteLocked(root, r, s.providerAvailableLocked(r.Provider), need); cause != "" {
			d := routeStop(req.Session, leaveOf(clientOfRoot(root)), r, cause, note)
			return Simulation{Decision: d, Replacement: w, Context: s.cfg.ContextLimit(req.Model), Need: need}
		}
	}
	v := s.servingLocked(provider, model, now)
	d := s.previewLocked(provider, model, req.Session, v, now)
	for _, r := range s.cfg.ClaudeExtraUsage {
		if req.Main && req.Provider == "claude" && r.Automatic && r.Mode == ModeStandard && r.Model == modelKey(req.Model) && d.Outcome != OutcomeHost {
			d.AssumesNoPayer = true
			break
		}
	}
	return Simulation{Decision: *d, Replacement: w, Context: s.cfg.ContextLimit(req.Model), Need: need}
}

// routeStop is the decision of a turn on a held route that cannot run it: stopped, as Intercept
// stops it, with no model and no account, and how the session leaves the route (leaveOf).
func routeStop(session, leave string, r Route, cause, note string) Decision {
	code := StopRouteUnfit
	if cause == RouteSuspended {
		code = StopRouteSuspended
	}
	return Decision{Session: session, Outcome: OutcomeStop, ReasonCode: cause, Reason: note,
		Params: map[string]string{"provider": r.Provider, "model": r.Model, "leave": leave}, Offer: "assumed",
		ExtraUsagePermission: ExtraUsageUnavailable, Rows: []DecisionRow{},
		Stop: &StopReason{Code: code, Reason: note, Provider: r.Provider, Model: r.Model}}
}

// providerAvailableLocked says whether the proxy holds an enabled account of provider, as the
// host's available providers do for a real turn.
func (s *State) providerAvailableLocked(provider string) bool {
	for _, c := range s.creds {
		if c.Provider == provider && !c.Disabled {
			return true
		}
	}
	return false
}

// Events reports eligibility on the next request, never a scheduled switch.
// Existing retry and rest deadlines belong to the episode that started them.
type Events struct {
	RestSessions int       `json:"rest_sessions"`
	Move         Deadline  `json:"move"`
	Return       Deadline  `json:"return"`
	Retry        Deadline  `json:"retry"`
	Rest         Deadline  `json:"rest"`
	PollAt       time.Time `json:"poll_at,omitzero"`
	Paused       bool      `json:"paused"`
}

type Deadline struct {
	Count int       `json:"count"`
	At    time.Time `json:"at,omitzero"`
}

func (d *Deadline) add(at time.Time) {
	d.Count++
	if d.At.IsZero() || at.Before(d.At) {
		d.At = at
	}
}

func (s *State) eventsLocked(now time.Time) Events {
	var out Events
	out.Paused = s.lastActivity.IsZero() || now.Sub(s.lastActivity) > idleAfter
	if !out.Paused && !s.lastPoll.IsZero() {
		out.PollAt = s.lastPoll.Add(time.Duration(s.cfg.IdlePollMinutes) * time.Minute)
	}
	for root, sess := range s.sessions {
		if now.Sub(sess.LastSeen) > activeAfter {
			continue
		}
		provider, model := s.nextLocked(root, sess)
		b := s.bindings[provider+"|"+root]
		if b != nil && s.usableLocked(provider, model, now, nil).leaves(b.AuthID, model) {
			b = nil // it leaves with its next request, whatever its rest or its idle time
		}
		if b != nil {
			if c := s.creds[b.AuthID]; c != nil && c.health.resting(now) {
				out.RestSessions++
			}
		}
		if b != nil && b.Reason != switchedReason && s.cfg.moveAfterIdle() > 0 && s.classifyLocked(s.creds[b.AuthID], model, now).Tier == 3 {
			out.Move.add(b.LastUsed.Add(s.cfg.moveAfterIdle()))
		}
		if r, ok := s.routeOfLocked(root, sess.RequestedModel); ok && r.Auto && s.cfg.returnAfterIdle() > 0 && r.current(s.cfg) {
			out.Return.add(r.At.Add(s.cfg.returnAfterIdle()))
		}
	}
	for ek, e := range s.episodes {
		provider, _, _ := strings.Cut(ek.binding, "|")
		if e.tryAt.IsZero() && e.giveUp().After(now) && !s.usableLocked(provider, ek.model, now, nil).leaves(e.account, ek.model) {
			out.Retry.add(e.giveUp())
		}
	}
	for _, c := range s.creds {
		if c.health.resting(now) && s.usableLocked(c.Provider, "", now, nil).has(c.ID) {
			out.Rest.add(c.health.until)
		}
	}
	return out
}
