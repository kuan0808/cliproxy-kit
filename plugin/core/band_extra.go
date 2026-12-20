package core

import (
	"slices"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// BandExtraOffer is a read of what the owner can choose between turns. Targets
// use the same opaque ids as the band. Only the next pick can know its offer.
type BandExtraOffer struct {
	Selector   string   `json:"selector,omitempty"`
	Chosen     string   `json:"chosen,omitempty"`
	Targets    []string `json:"targets,omitempty"`
	ReasonCode string   `json:"reason_code,omitempty"`
}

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

func (s *State) bandExtraLocked(sess *session, v *SessionView, now time.Time) *BandExtraOffer {
	if sess.selectorContested || sess.selectorScope != "" && sess.selectorScope != sess.Principal {
		return &BandExtraOffer{ReasonCode: OwnedAmbiguous}
	}
	out := &BandExtraOffer{Selector: s.selectors.forScope(sess.Principal)}
	if c := sess.lastChoice(); c != nil && c.choice.Status == "pending" && now.Before(c.ack.ExpiresAt) {
		out.Chosen = c.cmd.Account
	}
	x := sess.extraRequest
	if x == nil || x.shared || x.identity.Scope != sess.Principal {
		out.ReasonCode = ExtraUnjoined
		return out
	}
	if check := sess.extraPick.Manual.ExtraCheck; check != nil && (check.ReasonCode == ExtraVariant || check.ReasonCode == ExtraUnverified) {
		out.ReasonCode = check.ReasonCode
		return out
	}
	if v.Provider != "claude" || v.Model != x.model || x.routed {
		out.ReasonCode = ExtraVariant
		return out
	}
	var rules []policy.PayerRule
	for _, r := range s.cfg.ClaudeExtraUsage {
		if r.Manual && r.Mode == ModeStandard {
			rules = append(rules, r)
		}
	}
	e := extraEval{exec: x, qualified: true, models: x.models()}
	e.rules, e.check = s.coverLocked(rules, e)
	if e.check != nil {
		out.ReasonCode = e.check.ReasonCode
		if out.ReasonCode == ExtraUncovered && e.check.Params["role"] == "main" {
			out.ReasonCode = "extra_main_uncovered"
		}
		return out
	}
	// Before dispatch the host offer is unknown. Even a low or resting
	// account can take the turn. Require fresh exhaustion on every seat.
	included := ""
	for _, c := range s.creds {
		if c.Provider != "claude" || c.Disabled {
			continue
		}
		r := s.quotaRank(c, v.Model, now, true)
		if r.Code != RankUsedUp {
			if r.Code == RankUnknown {
				included = "included_unknown"
			} else if included == "" {
				included = manualIncluded
			}
			continue
		}

		if s.authorizedLocked(e, c, now) && c.refusedAt.IsZero() {
			out.Targets = append(out.Targets, opaqueID(c.ID))
		}
	}
	if included != "" {
		out.Targets = nil
		out.ReasonCode = included
	} else if len(out.Targets) == 0 {
		out.ReasonCode = "extra_unavailable"
	} else {
		out.ReasonCode = "conditional"
	}
	slices.Sort(out.Targets)
	return out
}
