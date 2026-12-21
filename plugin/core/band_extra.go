package core

import (
	"slices"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// BandExtraOffer is a read of what the owner can choose between turns. Targets
// use the same opaque ids as the band. Only the next pick can know its offer.
type BandExtraOffer struct {
	Model      string   `json:"model,omitempty"`
	Selector   string   `json:"selector,omitempty"`
	Chosen     string   `json:"chosen,omitempty"`
	Targets    []string `json:"targets,omitempty"`
	ReasonCode string   `json:"reason_code,omitempty"`
}

const (
	// extraMainUncovered: no manual rule allows the conversation's own model.
	extraMainUncovered = "extra_main_uncovered"
	// extraOtherProvider: the conversation's next turn goes to another provider.
	extraOtherProvider = "extra_other_provider"
)

func (x *Selectors) forScope(scope string) string {
	x.mu.Lock()
	defer x.mu.Unlock()
	if entry := x.byScope[scopeHash(scope)]; entry != nil {
		return entry.name
	}
	return ""
}

func (sess *session) noteBandScope(scope string) {
	if sess == nil || scope == "" {
		return
	}
	if sess.selectorScope != "" && sess.selectorScope != scope {
		sess.selectorContested = true
	}
	sess.selectorScope = scope
}

// Only the two owned views expose a client reference and the last choice.
func (s *State) preferenceViewLocked(root string, v *SessionView, now time.Time) {
	if !strings.HasPrefix(root, "claude:") {
		return
	}
	sess := s.sessions[root]
	sess.expireChoice(now)
	if c := sess.lastChoice(); c != nil {
		choice := *c.choice
		v.ExtraChoice = &choice
	}
	g := sess.Generation
	v.Generation = &g
	v.ExtraOffer = s.bandExtraLocked(sess, v, now)
}

func (s *State) bandExtraLocked(sess *session, v *SessionView, now time.Time) *BandExtraOffer {
	if sess.selectorContested || sess.selectorScope != "" && sess.selectorScope != sess.Principal {
		return &BandExtraOffer{ReasonCode: OwnedAmbiguous}
	}
	out := &BandExtraOffer{Selector: s.selectors.forScope(sess.Principal)}
	if c := sess.lastChoice(); c != nil && c.choice.Status == "pending" && now.Before(c.ack.ExpiresAt) {
		out.Chosen = c.cmd.Account
	}
	if !slices.ContainsFunc(s.cfg.ClaudeExtraUsage, func(r policy.PayerRule) bool { return r.Manual }) {
		return out
	}
	if v.Provider != "claude" {
		out.ReasonCode = extraOtherProvider
		return out
	}
	x := sess.extraRequest
	if x == nil || x.shared || x.identity.Scope != sess.Principal {
		out.ReasonCode = ExtraUnjoined
		return out
	}
	// An automatic replacement observed the original literal too, as does a
	// turn it yielded. Only that literal can be reserved, never the rewritten pick.
	model := v.Model
	if v.Route != nil && v.Route.Auto && x.requested == v.RequestedModel &&
		(x.routed && x.model == v.Route.Model || !x.routed && x.model == x.requested) {
		original := *x
		original.model, original.routed = x.requested, false
		x = &original
		model = x.model
	}
	out.Model = model
	e := extraEval{exec: x}
	if check := s.requestCheckLocked(&e, PickInput{Canonical: x.identity.Root}, x.identity.Root); check != nil {
		out.ReasonCode = check.ReasonCode
		return out
	}
	if model != x.model || x.routed {
		out.ReasonCode = ExtraVariant
		return out
	}
	var rules []policy.PayerRule
	for _, r := range s.cfg.ClaudeExtraUsage {
		if r.Manual && r.Mode == ModeStandard {
			rules = append(rules, r)
		}
	}

	e.rules, e.check = s.coverLocked(rules, e)
	if e.check != nil {
		out.ReasonCode = e.check.ReasonCode
		if out.ReasonCode == ExtraUncovered && e.check.Params["role"] == "main" {
			out.ReasonCode = extraMainUncovered
		}
		return out
	}
	seats, reason := s.payerSeatsLocked(model, now)
	if reason != "" {
		out.ReasonCode = reason
		return out
	}
	for _, r := range seats {
		if s.authorizedLocked(e, r.cred, now) && r.cred.refusedAt.IsZero() {
			out.Targets = append(out.Targets, opaqueID(r.ID))
		}
	}
	if len(out.Targets) == 0 {
		out.ReasonCode = "extra_unavailable"
	} else {
		out.ReasonCode = "conditional"
	}
	slices.Sort(out.Targets)
	return out
}
