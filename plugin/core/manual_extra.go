package core

import (
	"cmp"
	"slices"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

const (
	CancelPreference = "cancel_preference"
	ExtraUsageAction = "extra_usage"
	ExtraUsageManual = "manual"
	manualIncluded   = "included_service"
	manualMove       = "manual extra usage"
)

// ExtraChoice is the owner's view of the last conditional command. The immutable
// acknowledgement answers duplicates even after the choice closes.
type ExtraChoice struct {
	Account    string    `json:"account"`
	Model      string    `json:"model"`
	CommandID  string    `json:"command_id"`
	Status     string    `json:"status"`
	ExpiresAt  time.Time `json:"expires_at"`
	ReasonCode string    `json:"reason_code,omitempty"`
}

func (cmd Command) preference() bool {
	return cmd.Action == ExtraUsageAction || cmd.Action == CancelPreference
}

// Cancellation competes with reservation under the same state lock. Never
// cancel a newer choice, even one for the exact same model and account.
func (sess *session) cancelPreference(cmd OwnedCommand, now time.Time) string {
	sess.expireChoice(now)
	c := sess.lastChoice()
	if c == nil || c.choice.Status != "pending" || cmd.ChoiceID != c.cmd.CommandID ||
		cmd.Account != c.cmd.Account || cmd.Model != c.cmd.Model ||
		*cmd.Generation != sess.Generation || *cmd.Generation != *c.cmd.Generation {
		return OwnedStale
	}
	sess.closeChoice("cancelled")
	return ""
}

func (sess *session) lastChoice() *ownedCommand {
	if sess != nil {
		for i := len(sess.commands) - 1; i >= 0; i-- {
			if c := &sess.commands[i]; c.choice != nil {
				return c
			}
		}
	}
	return nil
}

func (sess *session) expireChoice(now time.Time) {
	if c := sess.lastChoice(); c != nil && !now.Before(c.ack.ExpiresAt) {
		sess.closeChoice("expired")
	}
}

// A later restoration cannot revive a revoked choice.
func (s *State) revalidateChoicesLocked() {
	for _, sess := range s.sessions {
		c := sess.lastChoice()
		if c == nil || c.choice.Status != "pending" && c.execution == nil {
			continue
		}
		e := extraEval{exec: &execution{identity: RouteIdentity{Scope: sess.Principal}}, models: []string{c.cmd.Model}}
		if c.execution != nil {
			e.exec = c.execution
			e.models = e.exec.models()
		}
		if _, check := s.coverLocked(s.manualRules(c.reference), e); check != nil {
			sess.closeChoice(check.ReasonCode)
		} else if standingAt(s.cfg.AccountsInUse["claude"], c.reference, s.now()).Use != UseOn {
			sess.closeChoice(OwnedUnavailable) // only an account that is on pays
		}
	}
}

func (sess *session) closeChoice(reason string) {
	if c := sess.lastChoice(); c != nil && (c.choice.Status == "pending" || c.execution != nil) {
		c.choice.Status, c.choice.ReasonCode, c.execution = "closed", reason, nil
		c.reference = ""
	}
}

// Only rules for this particular account can cover a manual choice. Check the
// verified reference again at dispatch, even if the sign-in kept its name.
func (s *State) manualRules(reference string) []policy.PayerRule {
	var rules []policy.PayerRule
	for _, r := range s.cfg.ClaudeExtraUsage {
		if r.Mode == ModeStandard && r.Manual && r.AccountReference == reference {
			rules = append(rules, r)
		}
	}
	return rules
}

func (s *State) acceptExtraLocked(root string, sess *session, c *ownedCommand, now time.Time) string {
	cmd := c.cmd
	provider, model := s.nextLocked(root, sess)
	v := &SessionView{Provider: provider, Model: model, RequestedModel: sess.RequestedModel}
	if route, ok := s.routeOfLocked(root, sess.RequestedModel); ok {
		v.Route = &route
	}
	offer := s.bandExtraLocked(sess, v, now)
	switch {
	case cmd.BootID != s.bootID || *cmd.Generation != sess.Generation:
		return OwnedStale
	case cmd.ChoiceID != "" || cmd.Account == "" || offer.Model != "" && cmd.Model != offer.Model:
		return OwnedInvalid
	case offer.ReasonCode != "conditional":
		return cmp.Or(offer.ReasonCode, extraMainUncovered)
	case !slices.Contains(offer.Targets, cmd.Account):
		return OwnedUnavailable
	}
	for id := range s.creds {
		if opaqueID(id) != cmd.Account {
			continue
		}
		c.reference = s.servingIDs[id].reference
		sess.closeChoice("superseded")
		return ""
	}
	return OwnedNoAccount
}

// pendingPayerLocked is conditional on the host offering the chosen account.
// It grants no authority to a pick. The first joined pick checks again.
func (s *State) pendingPayerLocked(in walkInput, seats []Ranked, now time.Time) bool {
	id := in.identity
	sess := s.sessions[id.Root]
	c := sess.lastChoice()
	if c == nil || c.choice.Status != "pending" || !now.Before(c.ack.ExpiresAt) ||
		!id.Main() || id.Protocol != "claude" || id.Scope != sess.Principal || sess.ambiguous ||
		*c.cmd.Generation != sess.Generation || c.cmd.Model != in.model {
		return false
	}
	x := &execution{identity: id, requested: in.model, model: in.model, facts: in.facts}
	e := extraEval{exec: x}
	if s.requestCheckLocked(&e, PickInput{Canonical: id.Root}, id.Root) != nil {
		return false
	}
	e.rules, e.check = s.coverLocked(s.manualRules(c.reference), e)
	for _, seat := range seats {
		if c.cmd.Account == opaqueID(seat.ID) && s.servingIDs[seat.ID].reference == c.reference {
			return s.authorizedLocked(e, seat.cred, now) && seat.cred.refusedAt.IsZero()
		}
	}
	return false
}

// Reserve the choice for exactly one execution. The host can answer without a
// pick, so it is already closed to later requests. Only this execution's first
// pick can use it. A continuation we end ourselves never reaches this point.
func (s *State) reserveChoiceLocked(root string, in InterceptInput, now time.Time) {
	sess := s.sessions[root]
	c := sess.lastChoice()
	if c == nil || c.choice.Status != "pending" && c.execution == nil {
		return
	}
	id := in.Identity
	switch id.Purpose {
	case PurposeChild, PurposeSide, PurposeFork, PurposeCompact, PurposeReview:
		return
	}
	x := s.executions[in.RequestID]
	switch {
	case !now.Before(c.ack.ExpiresAt):
		sess.closeChoice("expired")
	case !id.Main() || id.Root != root || id.Protocol != "claude" || id.Scope != sess.Principal || sess.ambiguous || c.execution != nil:
		sess.closeChoice(OwnedAmbiguous)
	case x == nil || x.shared:
		sess.closeChoice(ExtraUnjoined)
	case *c.cmd.Generation != sess.Generation:
		sess.closeChoice(OwnedStale)
	case x.routed:
		sess.closeChoice(ExtraVariant)
	case c.cmd.Model != in.Model && c.cmd.Model != in.RequestedModel:
		sess.closeChoice(ExtraUncovered)
	default:
		// Without a joined pick we know nothing about the host offer.
		c.choice.Status, c.choice.ReasonCode, c.execution = "closed", ExtraUnjoined, x
	}
}

// manualPickLocked reads the reserved choice without spending it (Explain also
// calls decideLocked). Only Pick closes it. The ordinary order settles a turn
// with included service, including a low or unknown reading.
func (s *State) manualPickLocked(sess *session, e extraEval, ranked []Ranked, now time.Time) (*Ranked, string) {
	c := sess.lastChoice()
	if c == nil || c.execution == nil || c.execution != e.exec {
		return nil, ""
	}
	if !now.Before(c.ack.ExpiresAt) {
		return nil, "expired"
	}
	if sess.ambiguous || sess.Principal != e.exec.identity.Scope || *c.cmd.Generation != sess.Generation {
		return nil, OwnedAmbiguous
	}
	if e.manual.ExtraCheck != nil {
		return nil, e.manual.ReasonCode
	}
	if e.exec.model != c.cmd.Model || e.exec.routed {
		return nil, ExtraVariant
	}
	e.rules, e.check = s.coverLocked(s.manualRules(c.reference), e)
	if e.check != nil {
		return nil, e.check.ReasonCode
	}
	for i, r := range ranked {
		if opaqueID(r.ID) != c.cmd.Account {
			continue
		}
		if s.servingIDs[r.ID].reference != c.reference || !s.authorizedLocked(e, r.cred, now) || !r.cred.refusedAt.IsZero() {
			return nil, OwnedUnavailable
		}
		if why := includedReason(ranked, now); why != "" {
			return nil, why
		}
		return &ranked[i], "claimed"
	}
	return nil, DecisionUnseen
}
