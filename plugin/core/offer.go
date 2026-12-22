package core

import (
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// Only a verified band read opens an offer. The session owns the episode,
// its commands own the replies, and the route alone can change dispatch.
const (
	UseOffer  = "use"
	KeepModel = "keep"

	OfferModelChanged = "model_changed"
	OfferRuleChanged  = "rule_changed"

	offerUnread = "registry_unread"
)

type mappedOffer struct {
	FallbackOffer
	generation uint64
	revision   string
	reset      time.Time
	lapsed     bool
}

func (s *State) offerWalkLocked(root string, sess *session, model string, now time.Time) Replacement {
	in := walkInput{provider: "claude", model: model, need: estimate(sess.Last, 0, RouteInput{})}
	if x := sess.extraRequest; x != nil && x.identity.Scope == sess.Principal && x.requested == in.model && !x.shared {
		in.identity, in.facts = x.identity, x.facts
	}
	return s.preRouteLocked(root, in, false, now).walk
}

func (cfg Config) offerRevision(source string, target *FallbackOffer) string {
	return opaqueID(policy.AskOrder(cfg.ReplacementOrder, "claude", source, target.Provider, target.Model))
}

func (s *State) offerResetLocked(model string, now time.Time) time.Time {
	groups := map[string]*Cred{}
	s.servingLimitsLocked("claude", model, now, groups)
	var reset time.Time
	for _, c := range groups {
		at := s.quotaRank(c, model, now, true).BackAt
		if !at.IsZero() && (reset.IsZero() || at.Before(reset)) {
			reset = at
		}
	}
	return reset
}

// A refusal or the owner's own end answers an episode. Quota that comes
// back forgets only such an answer; every other outcome stays until OK or
// a new episode.
func (q *mappedOffer) answered() bool {
	return !q.lapsed && (q.Status == "refused" || q.Status == "ended" && (q.Reason == "user" || q.Reason == "replaced"))
}

func (q *mappedOffer) outcome() *FallbackOffer {
	if q == nil || q.Status == "pending" || q.Status == "accepted" {
		return nil
	}
	view := q.FallbackOffer
	return &view
}

// A refill between turns ends even an accepted episode. Keep its route
// until interception so a request already rewritten cannot slip through.
func (s *State) recoverOffersLocked(now time.Time) {
	recovered := map[string]bool{}
	for _, sess := range s.sessions {
		q := sess.offer
		if q == nil || q.Status != "pending" && q.Status != "accepted" && !q.answered() {
			continue
		}
		if _, seen := recovered[q.Source]; !seen {
			recovered[q.Source] = s.servingLocked("claude", q.Source, now).Health == "healthy"
		}
		if !recovered[q.Source] {
			continue
		}
		switch q.Status {
		case "pending":
			q.Status, q.Reason = "expired", ReplaceSourceAvailable
		case "accepted":
			q.Status, q.Reason = "ended", ReplaceSourceAvailable
		default:
			q.lapsed = true
		}
		s.dirty = true
	}
}

// Claude Code can report a family selector such as opus[1m]. It can
// corroborate a known source, never select the model for a route.
func bandSelectionMatches(selection, source string) bool {
	selected, requested := modelKey(selection), modelKey(source)
	if selected == requested {
		return selected != ""
	}
	return familySelector(selected) && strings.HasPrefix(requested, "claude-"+selected+"-")
}

func familySelector(key string) bool {
	switch key {
	case "opus", "sonnet", "haiku", "fable":
		return true
	}
	return false
}

func selectedModel(selection string) string {
	switch modelKey(selection) {
	case "default", "best", "opusplan":
		return ""
	}
	return selection
}

func (s *State) bandOfferLocked(root, model string, now time.Time) *FallbackOffer {
	sess := s.sessions[root]
	q := sess.offer
	if r, held := s.routes[root]; held {
		if r.episode == "" || q == nil || r.episode != q.Episode {
			return nil
		}
		view := q.FallbackOffer
		if q.Status == "accepted" && s.transferOffLocked(root, r) {
			view.Status = "suspended"
		}
		return &view
	}
	if s.cfg.Transfer != TransferSuggest || ProviderOfModel(sess.RequestedModel) != "claude" || model != "" && !bandSelectionMatches(model, sess.RequestedModel) {
		return q.outcome()
	}
	if s.registryUnread && q != nil && q.Status == "pending" && q.Source == sess.RequestedModel {
		if newWindow(q.reset, time.Time{}, now) {
			q.Status = "expired"
			s.dirty = true
		}
		view := q.FallbackOffer
		return &view
	}
	w := s.offerWalkLocked(root, sess, sess.RequestedModel, now)
	target := w.offer()
	if target == nil {
		if q == nil || q.Source != sess.RequestedModel {
			return q.outcome()
		}
		if q.Status == "pending" {
			q.Status = "expired"
			q.Reason = w.offerReason()
		}
		if w.ReasonCode == ReplaceExtraServes {
			return nil
		}
		if w.ReasonCode == ReplaceSourceAvailable && q.answered() {
			q.lapsed = true
			s.dirty = true
		}
	} else {
		reset := s.offerResetLocked(sess.RequestedModel, now)
		revision := s.cfg.offerRevision(sess.RequestedModel, target)
		if q == nil || q.Source != sess.RequestedModel || q.revision != revision || q.Status != "pending" && q.Status != "accepted" && !q.answered() ||
			q.Status == "pending" && q.generation != sess.Generation || newWindow(q.reset, reset, now) {
			target.Source, target.Status = sess.RequestedModel, "pending"
			target.Episode = s.newEpisodeLocked(root, sess, reminderKey{"claude", target.Source}, reset)
			q = &mappedOffer{FallbackOffer: *target, generation: sess.Generation, revision: revision, reset: reset}
			sess.offer = q
		}
	}
	view := q.FallbackOffer
	return &view
}

func (w Replacement) offerReason() string {
	for _, step := range w.Steps {
		if step.Outcome == StepStopped || step.Outcome == StepSkipped && step.Mode == "ask" {
			return step.ReasonCode
		}
	}
	return w.ReasonCode
}

func (s *State) answerOfferLocked(root string, sess *session, cmd OwnedCommand, now time.Time) string {
	q := sess.offer
	switch {
	case cmd.Account != "" || cmd.episode == "":
		return OwnedInvalid
	case cmd.BootID != s.bootID:
		return "restarted"
	case s.cfg.Transfer != TransferSuggest:
		return "transfer_" + s.cfg.Transfer
	case *cmd.Generation != sess.Generation:
		return OwnedStale
	case q != nil && q.Episode == cmd.episode && q.Status == "expired" && q.Reason != "":
		return q.Reason
	case q == nil || q.Status != "pending" || q.Episode != cmd.episode || q.generation != sess.Generation:
		return "expired"
	case cmd.source != sess.RequestedModel || cmd.source != q.Source || cmd.provider != q.Provider || cmd.Model != q.Model:
		return OfferModelChanged
	case cmd.Action == UseOffer && cmd.unread:
		return StepUnchecked
	}
	if !cmd.unread {
		if current := s.bandOfferLocked(root, cmd.source, now); current == nil || current.Status != "pending" || current.Episode != cmd.episode {
			if q.Reason != "" {
				return q.Reason
			}
			return "expired"
		}
	}
	if cmd.Action == KeepModel {
		q.Status = "refused"
		s.dirty = true
		return ""
	}
	q.Status = "accepted"
	r := Route{Provider: q.Provider, Model: q.Model, At: now, episode: q.Episode, scope: sess.Principal}
	s.startRouteLocked(root, r, "user", q.Source, now)
	sess.Generation++
	q.generation = sess.Generation
	sess.GenerationAt = now
	sess.closeChoice("superseded")
	s.endEpisodesOfLocked(root)
	s.noteLocked(sess, "")
	s.dirty = true
	return ""
}

// Recheck the same walk for an already chosen route. Manual mode keeps a
// previous explicit choice but cannot make a new offer. Side requests use
// the main model's rule, with their own actual context requirement.
func (s *State) checkOfferLocked(root string, r Route, id RouteIdentity, requested string, need int, facts RequestFacts, unread bool, now time.Time) string {
	sess := s.sessions[root]
	if sess == nil || id.Protocol != "claude" || id.Root != root || id.Scope != r.scope || !(id.Main() || id.Purpose == PurposeSide || id.Purpose == PurposeChild) {
		return OwnedNotOwned
	}
	if _, reason := s.ownedLocked(root, sess.Client, id.Scope); reason != "" {
		return reason
	}
	q := sess.offer
	switch {
	case q == nil || q.Episode != r.episode || q.Provider != r.Provider || q.Model != r.Model:
		return "expired"
	case q.Status != "accepted" && q.Reason != "":
		return q.Reason
	case q.Status != "accepted" || q.generation != sess.Generation:
		return "expired"
	case q.Source != sess.RequestedModel || id.Main() && requested != q.Source:
		return OfferModelChanged
	case unread:
		return offerUnread
	}
	in := walkInput{provider: "claude", model: q.Source, need: need, identity: id, facts: facts, accepted: true}
	w := s.replacementLocked(in, now)
	target := w.offer()
	if target == nil {
		return w.offerReason()
	}
	if target.Provider != r.Provider || target.Model != r.Model || q.revision != s.cfg.offerRevision(q.Source, target) {
		return OfferRuleChanged
	}
	if newWindow(q.reset, s.offerResetLocked(q.Source, now), now) {
		return "expired"
	}
	return ""
}

func (s *State) endOfferLocked(root string, r Route, reason string) {
	if r.episode == "" {
		return
	}
	sess := s.sessions[root]
	if sess == nil {
		return
	}
	if q := sess.offer; q != nil && q.Episode == r.episode {
		q.Status, q.Reason = "ended", reason
	}
	s.noteLocked(sess, "")
}

// Only a negative answer survives restart. No pending action, accepted
// route, caller scope or command can be reconstructed from this record.
type SavedDismissal struct {
	Source   string    `json:"source"`
	Model    string    `json:"model"`
	Revision string    `json:"revision"`
	Reset    time.Time `json:"reset"`
	Episode  string    `json:"episode"`
	Status   string    `json:"status"`
	Reason   string    `json:"reason,omitempty"`
}

func (sess *session) dismissal() *SavedDismissal {
	q := sess.offer
	if q == nil || !q.answered() {
		return nil
	}
	return &SavedDismissal{q.Source, q.Model, q.revision, q.reset, q.Episode, q.Status, q.Reason}
}

func (sess *session) restoreDismissal(d *SavedDismissal) {
	if d == nil {
		return
	}
	q := &mappedOffer{FallbackOffer: FallbackOffer{Source: d.Source, Provider: "codex", Model: d.Model, Status: d.Status, Reason: d.Reason, Episode: d.Episode}, revision: d.Revision, reset: d.Reset}
	if q.answered() {
		sess.offer = q
	}
}
