package core

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

// SchemaVersion is the snapshot and command format version.
const SchemaVersion = 1

// Command is a switch, route or back the band sends with a read of its snapshot.
type Command struct {
	ChoiceID   string    `json:"choice_id,omitempty"`
	Episode    string    `json:"episode,omitempty"`
	Source     string    `json:"source,omitempty"`
	CommandID  string    `json:"command_id"`
	Session    string    `json:"session"` // Claude Code's own session id
	BootID     string    `json:"boot_id"`
	Generation *uint64   `json:"generation,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
	Action     string    `json:"action"` // switch, route, unroute
	AuthID     string    `json:"auth_id,omitempty"`
	Provider   string    `json:"provider,omitempty"`
	Model      string    `json:"model,omitempty"`
	// Client is who sent it, as the proxy knows its key (see State.Client); never the band's say.
	Client        string       `json:"-"`
	OfferRegistry []Registered `json:"-"` // from the host, never the wire
	OfferUnread   bool         `json:"-"` // the host did not answer that read
}

// Ack is the outcome of one command, published in the snapshot.
type Ack struct {
	Account    string    `json:"account,omitempty"`
	Model      string    `json:"model,omitempty"`
	ChoiceID   string    `json:"choice_id,omitempty"`
	Action     string    `json:"action,omitempty"`
	CommandID  string    `json:"command_id"`
	Session    string    `json:"session,omitempty"`
	Status     string    `json:"status"` // applied or rejected
	Reason     string    `json:"reason,omitempty"`
	At         time.Time `json:"at"`
	Generation *uint64   `json:"generation,omitempty"`
	ExpiresAt  time.Time `json:"expires_at,omitzero"`
}

// Apply runs one command and records its acknowledgement.
func (s *State) Apply(cmd Command) Ack {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	ack := Ack{CommandID: cmd.CommandID, Session: cmd.Session, Status: "rejected", At: now}
	root := rootFromRaw(cmd.Session)
	switch {
	case cmd.CommandID == "" || cmd.Session == "":
		ack.Reason = "missing command id or session"
	case cmd.BootID != s.bootID:
		ack.Reason = "proxy restarted since the command was written"
	case now.Sub(cmd.CreatedAt) > 10*time.Minute:
		ack.Reason = "command too old"
	case s.sessions[root] == nil:
		ack.Reason = "the proxy has not seen this session"
	case !Supported(strings.SplitN(root, ":", 2)[0]):
		// A Google client's session shows usage only: nothing proves its tools and conversation
		// carry over to another account or provider (observed.go).
		ack.Reason = "quota-pilot moves Claude Code and Codex sessions only"
	case !s.sessions[root].Owned || !s.mayNameLocked(cmd.Session, cmd.Client):
		ack.Reason = "the session runs on another client key"
	case cmd.CreatedAt.Before(s.sessions[root].LastCommandAt):
		ack.Reason = "superseded by a newer command"
	default:
		sess := s.sessionLocked(root, now)
		ack.Reason = s.applyLocked(cmd, root, sess, now)
		if ack.Reason == "" {
			ack.Status = "applied"
			sess.LastCommandAt = cmd.CreatedAt
		}
	}
	if ack.Status == "rejected" {
		s.log = append(s.log, LogEntry{T: now.UnixMilli(), Session: cmd.Session, Poll: true, Ev: EventRefused, Note: cmd.Action + ": " + ack.Reason})
	}
	s.addAckLocked(ack)
	return ack
}

func (s *State) applyLocked(cmd Command, root string, sess *session, now time.Time) string {
	switch cmd.Action {
	case "switch":
		// A switch leaves the message thread behind: Intercept requests a stateless replay before
		// the host can pin a continuation to its old account. Subagents with their own bindings
		// keep them.
		c := s.creds[cmd.AuthID]
		if c == nil {
			return "unknown account"
		}
		provider, model := s.nextLocked(root, sess.forSelection(selectedModel(cmd.Model)))
		if provider != "" && c.Provider != provider {
			return "account belongs to another provider"
		}
		if s.excludesLocked(c.ID, model) {
			return "account does not serve this model"
		}
		if !s.usableLocked(c.Provider, model, now, nil).has(c.ID) {
			return "account is " + notInUse
		}
		if r := s.classifyLocked(c, model, now); r.Blocked {
			return "account cannot serve now: " + r.Reason
		}
		key := c.Provider + "|" + root
		from := ""
		if b := s.bindings[key]; b != nil {
			from = b.AuthID
		} else if served := s.creds[sess.ServedAuth]; served != nil && served.Provider == c.Provider {
			from = served.ID
		}
		thread := from
		if b := s.bindings[key]; b != nil {
			thread = b.threadAuth()
		}
		next := &Binding{AuthID: c.ID, Reason: switchedReason, LastUsed: now, At: now, Kind: MoveUser, ThreadAuth: thread}
		if b := s.bindings[key]; b != nil && b.AuthID == c.ID {
			// A switch to the account the session is on keeps the binding's origin (extra.go).
			next.extra, next.manualOrigin, next.confirmed = b.extra, b.manualOrigin, b.confirmed
		}
		s.bindings[key] = next
		delete(s.failures, key)
		// A switch ends any retry episode and mark, and a record sent before it says nothing of them.
		s.endEpisodesOfLocked(root)
		sess.GenerationAt = now
		// The switch record is written when the switch is applied, not at the new account's first
		// answer, so it says when and why it was made.
		if from != "" && from != c.ID {
			s.movedLocked(c.Provider, root, root, from, c.ID, model, MoveUser, nil, now)
		} else if from == "" {
			s.advanceBindingLocked(root, sess, now)
		}
	case "route":
		if cmd.Provider == "" || cmd.Model == "" {
			return "route needs provider and model"
		}
		r := Route{Provider: strings.ToLower(cmd.Provider), Model: cmd.Model, At: now}
		// Project readings cannot prove that tools and conversation carry over.
		if Observed(r.Provider) {
			return "a route to " + r.Provider + " is not verified"
		}
		// The independent menu still obeys the transfer mode.
		if s.transferOffLocked(root, r) {
			return "routes to another provider are off in the policy"
		}
		// No account is chosen until the first routed reply, so a route writes no switch record.
		s.startRouteLocked(root, r, "user", "", now)
		sess.Generation++
		sess.GenerationAt = now
		s.endEpisodesOfLocked(root)
	case "unroute":
		if r, ok := s.routes[root]; ok {
			s.endOfferLocked(root, r, "user")
			delete(s.routes, root)
			s.routeLineLocked(EventRouteEnd, root, r, "user", "", now)
		}
		if sess != nil {
			s.noteLocked(sess, "")
			sess.Generation++
			sess.GenerationAt = now
			s.endEpisodesOfLocked(root)
		}
	default:
		return "unknown action " + cmd.Action
	}
	sess.closeChoice("superseded")
	s.dirty = true
	return ""
}

// switchedReason marks a binding the user chose.
const switchedReason = "switched by user"

func (s *State) addAckLocked(a Ack) {
	s.acks = append(s.acks, a)
	if len(s.acks) > maxAcks {
		s.acks = s.acks[len(s.acks)-maxAcks:]
	}
	s.dirty = true
}

// Snapshot is the document the band and the panel read.
type Snapshot struct {
	Policy  *policy.Status `json:"policy,omitempty"`
	Serving *ServingView   `json:"serving,omitempty"`
	// Preview is, beside Serving, the decision a request for its model would meet now (decision.go).
	Preview       *Decision                `json:"preview,omitempty"`
	SchemaVersion int                      `json:"schema_version"`
	BootID        string                   `json:"boot_id"`
	Sequence      uint64                   `json:"sequence"`
	GeneratedAt   time.Time                `json:"generated_at"`
	Config        SnapshotConfig           `json:"config"`
	Providers     map[string]*ProviderView `json:"providers"`
	// Observed lists Google products and any verified project readings
	// (observed.go), by host provider name; management only.
	Observed    map[string]*ObservedProvider `json:"observed,omitempty"`
	Sessions    map[string]*SessionView      `json:"sessions"`
	Acks        []Ack                        `json:"acks"`
	Contexts    map[string]int               `json:"context_lengths"`
	LastError   string                       `json:"last_error,omitempty"`
	LastErrorAt time.Time                    `json:"last_error_at,omitzero"`
	// Expected is, for a band, the account a new session of each provider gets for the model it
	// names ("" for none), as a pick ranks them.
	Expected map[string]string `json:"expected,omitempty"`
	// Stop is, for a band, the stop reason the band's next request meets (stop.go): its session's
	// when the proxy has seen it, else a new session's for the model it names; absent when none.
	Stop *StopReason `json:"stop,omitempty"`
	// AccountsUnread says that every account is used only because the choice could not be read.
	AccountsUnread bool `json:"accounts_unread,omitempty"`
	// roots are the sessions by their canonical root, which Sessions' raw ids can merge.
	roots map[string]*SessionView
}

// SnapshotConfig exposes the settings the band and panel display.
type SnapshotConfig struct {
	ReturnAfterIdleHours   int                       `json:"return_after_idle_hours"`
	FallbackMap            map[string][]FallbackStep `json:"fallback_map"`
	MinFiveHourLeftPercent float64                   `json:"min_five_hour_left_percent"`
	IdlePollMinutes        int                       `json:"idle_poll_minutes"`
	Transfer               string                    `json:"transfer,omitempty"`
}

// FallbackStep is one step of an order as the surfaces show it. Offer is what the band does with a
// step it can offer for the owner to choose: "offered" while it shows the choice, "used_up" while
// every account serving the target is used up. Stop records the current check. After is the step,
// counted from 1, that stops the walk before this one, so this one does not run; 0 while it can.
type FallbackStep struct {
	policy.Target
	Stop  string `json:"stop,omitempty"`
	Offer string `json:"offer,omitempty"`
	After int    `json:"after,omitempty"`
}

// Offer values of a FallbackStep.
const (
	OfferShown  = "offered"
	OfferUsedUp = "used_up"
)

func (s *State) fallbacksLocked(now time.Time) map[string][]FallbackStep {
	rules := make(map[string][]FallbackStep, len(s.cfg.ReplacementOrder))
	for source, order := range s.cfg.ReplacementOrder {
		provider, _, _ := strings.Cut(source, ":")
		steps := make([]FallbackStep, len(order))
		stop := s.walkStopLocked(walkInput{provider: provider}, order, now)
		for i, step := range order {
			if after := stop.after(i); after > 0 {
				steps[i] = FallbackStep{Target: step, After: after}
				continue
			}
			outcome, reason, _ := s.stepLocked(walkInput{provider: provider}, step, now)
			offer, stop := "", ""
			switch reason {
			case StepMappedAlert:
				offer = OfferShown
			case StepUsedUp:
				offer = OfferUsedUp
			case StepUnserved:
				stop = StopUnserved
			case StepUnchecked:
				stop = StopUnchecked
			default:
				if outcome != StepChosen {
					stop = reason
				}
			}
			steps[i] = FallbackStep{Target: step, Stop: stop, Offer: offer}
		}
		rules[source] = steps
	}
	return rules
}

// ProviderView lists a provider's credentials in routing order.
type ProviderView struct {
	Health      string      `json:"health"` // healthy, exhausted, unknown
	Credentials []*CredView `json:"credentials"`
	// Fallbacks are the models of the provider that sessions in use run in place of one used up on
	// every account, by the fallback map.
	Fallbacks []FallbackView `json:"fallbacks,omitempty"`
	// Models are the models its held accounts are registered for, as model snapshots match them,
	// for a page to preview a pick for one; management only.
	Models []string `json:"models,omitempty"`
	// Choice is which accounts are in use, while one is not or one it names is gone (accounts.go).
	Choice *ChoiceView `json:"choice,omitempty"`
	// ContextBuiltIn is the context window of the family of each of Models, whatever the settings say
	// of it; one of no known family is left out. Management only.
	ContextBuiltIn map[string]int `json:"context_built_in,omitempty"`
}

// FallbackView is how many sessions in use run Model in place of From.
type FallbackView struct {
	From     string `json:"from"`
	Model    string `json:"model"`
	Sessions int    `json:"sessions"`
}

// CredView is one credential as displayed.
type CredView struct {
	// LimitingWindow is the tightest reported share for the client model.
	LimitingWindow string       `json:"limiting_window,omitempty"`
	Incomplete     bool         `json:"incomplete,omitempty"`
	StaleCoverage  bool         `json:"stale_coverage,omitempty"`
	ID             string       `json:"id"`
	Index          string       `json:"auth_index"`
	Label          string       `json:"label"`
	Email          string       `json:"email,omitempty"`
	Plan           string       `json:"plan,omitempty"`
	Order          int          `json:"order"`
	Tier           int          `json:"tier"`
	Reason         string       `json:"reason"`
	Sessions       int          `json:"sessions"`
	Unavailable    bool         `json:"unavailable,omitempty"` // disabled, or known unable to serve now
	Disabled       bool         `json:"disabled,omitempty"`
	ExtraUsage     *ExtraUsage  `json:"extra_usage,omitempty"` // Live management Ledger only.
	Credits        *PoolCredits `json:"credits,omitempty"`
	BackAt         time.Time    `json:"back_at,omitzero"` // when the window that limits it resets
	Windows        []WindowView `json:"windows"`
	// Absent names the window kinds the provider said the account does not have, apart from
	// those not read yet.
	Absent []string `json:"absent,omitempty"`
	// unread names the limits, by wordKeys, that the account's newest answer lost and no stale
	// figure here shows as such.
	unread []string
	// SameAs names the representative for counting. It cannot establish a shared read.
	SameAs string `json:"same_as,omitempty"`
	// Rest is its rest and trial (rest.go), while it has one.
	Rest *RestView `json:"rest,omitempty"`
	// ReadFailure is why its last quota read failed (pollOutcome's codes), with the HTTP status;
	// absent once a read worked.
	ReadFailure string `json:"read_failure,omitempty"`
	ReadStatus  int    `json:"read_status,omitempty"`
	// Use is how the choice of accounts sees it now (accounts.go), and UseUntil when that ends by
	// itself, where it does and the time is known.
	Use      string    `json:"use"`
	UseUntil time.Time `json:"use_until,omitzero"`
	// Reference names it in the settings, as last verified; management only, left out when it never was.
	Reference string `json:"reference,omitempty"`
	// HeldUntil is when the proxy's own hold on it ends, while that is what limits it; management only.
	HeldUntil time.Time `json:"held_until,omitzero"`
}

// WindowView is one window as displayed.
type WindowView struct {
	Kind            string    `json:"kind"`
	Label           string    `json:"label"`
	Remaining       float64   `json:"remaining"`
	ResetAt         time.Time `json:"reset_at,omitzero"`
	ObservedAt      time.Time `json:"observed_at,omitzero"`
	Scope           string    `json:"scope"`
	Metric          string    `json:"metric"`
	DurationSeconds int       `json:"duration_seconds"`
	Slot            string    `json:"slot,omitempty"`
	Family          string    `json:"family,omitempty"`
	Source          string    `json:"source"`
	Coverage        string    `json:"coverage"`
	Stale           bool      `json:"stale"`
	Rolled          bool      `json:"rolled,omitempty"`
	// Confirming is a fall of the window that waits for the readings after it (window.go): a reset
	// in place, or a late reading. Remaining stays the figure in force until it is taken.
	Confirming *Confirming `json:"confirming,omitempty"`
}

// Confirming is a fall waiting to be taken: what it reads, and when it is decided at the latest.
type Confirming struct {
	Remaining float64   `json:"remaining"`
	By        time.Time `json:"by"`
}

type FallbackOffer struct {
	Status   string `json:"status,omitempty"`
	Reason   string `json:"reason,omitempty"`
	Source   string `json:"source,omitempty"`
	Episode  string `json:"episode,omitempty"`
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

// SessionView is one Claude Code session as displayed, keyed by its raw id. Provider, Model
// and AuthID reflect only active routes. A suspended route stays in Route for Back.
// ServedAuthID answered the last turn and can differ from AuthID after a switch.
type SessionView struct {
	OwnerUnverified bool `json:"owner_unverified,omitempty"`
	// Only for the verified owner reading the band.
	Generation  *uint64         `json:"generation,omitempty"`
	ExtraChoice *ExtraChoice    `json:"extra_choice,omitempty"`
	ExtraOffer  *BandExtraOffer `json:"extra_offer,omitempty"`

	Provider       string  `json:"provider"`
	Model          string  `json:"model"`
	RequestedModel string  `json:"requested_model,omitempty"`
	RouteNote      string  `json:"route_note,omitempty"`
	AuthID         string  `json:"auth_id"`
	ServedModel    string  `json:"served_model,omitempty"`
	ServedAuthID   string  `json:"served_auth_id,omitempty"`
	AuthLabel      string  `json:"auth_label"`
	BindingReason  string  `json:"binding_reason"`
	Switched       bool    `json:"switched,omitempty"` // the user chose this account
	Route          *Route  `json:"route,omitempty"`
	LastSwitch     *Switch `json:"last_switch,omitempty"`

	Reminder *Reminder      `json:"reminder,omitempty"`
	Fallback *FallbackOffer `json:"fallback,omitempty"`

	// SwitchBack is the account the session last moved off, while it can take the session's model
	// again (State.canTakeLocked); absent after the user's own switch.
	SwitchBack string `json:"switch_back,omitempty"`
	// Takeover is the account a failover of the session would take now, by evidence only
	// (State.takeoverLocked). Retry is its retry episode while one runs, RetryOutcome the last that
	// kept it on its account (retry.go).
	Takeover       string        `json:"takeover,omitempty"`
	Retry          *RetryView    `json:"retry,omitempty"`
	RetryOutcome   *RetryOutcome `json:"retry_outcome,omitempty"`
	SwitchImminent bool          `json:"switch_imminent"`
	SwitchReason   string        `json:"switch_reason,omitempty"`
	NextAuthID     string        `json:"next_auth_id,omitempty"`
	// Blocked names the accounts of its provider that cannot serve its next model (used up, also
	// on a model's own window, or disabled): the band does not offer a switch to them.
	Blocked []string `json:"blocked,omitempty"`
	// ExtraUsage is what its last main pick made of the extra usage preference, while a payer rule
	// was in effect or its binding was extra-derived; a main pick without either clears it.
	ExtraUsage *SessionExtra `json:"extra_usage,omitempty"`
	Totals     Tokens        `json:"totals"`
	Last       Tokens        `json:"last"`
	LastSeen   time.Time     `json:"last_seen"`
}

// MaskEmail turns "dana@example.com" into "d•••".
func MaskEmail(email string) string {
	local, _, _ := strings.Cut(email, "@")
	if local == "" {
		return "•••"
	}
	return string([]rune(local)[:1]) + "•••"
}

// UniqueLabels masks each email as MaskEmail does, showing as many leading characters (up to four)
// as it takes to tell it from the others given; ones still alike are numbered, in id order. Keyed
// as given.
func UniqueLabels(emails map[string]string) map[string]string {
	locals := map[string][]rune{}
	ids := make([]string, 0, len(emails))
	for id, email := range emails {
		local, _, _ := strings.Cut(email, "@")
		locals[id] = []rune(local)
		ids = append(ids, id)
	}
	sort.Strings(ids)
	prefix := func(id string, n int) string { return string(locals[id][:min(n, len(locals[id]))]) }
	out, taken := map[string]string{}, map[string]int{}
	for _, id := range ids {
		n := 1
		for ; n < 4; n++ {
			alone := true
			for _, other := range ids {
				if other != id && prefix(other, n) == prefix(id, n) {
					alone = false
					break
				}
			}
			if alone {
				break
			}
		}
		label := prefix(id, n) + "•••"
		if taken[label]++; taken[label] > 1 {
			label = fmt.Sprintf("%s%d", label, taken[label])
		}
		out[id] = label
	}
	return out
}

// MaskedLabels returns a consistent set of sign-in labels for a Refresh response.
func (s *State) MaskedLabels() map[string]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.labelsLocked()
}

// labelsLocked names each account of each provider apart from the others (UniqueLabels).
func (s *State) labelsLocked() map[string]string {
	return labelsOf(s.creds)
}

// labelsOf is labelsLocked over creds.
func labelsOf(creds map[string]*Cred) map[string]string {
	byProvider := map[string]map[string]string{}
	for id, c := range creds {
		if byProvider[c.Provider] == nil {
			byProvider[c.Provider] = map[string]string{}
		}
		byProvider[c.Provider][id] = c.Email
	}
	out := map[string]string{}
	for _, emails := range byProvider {
		for id, label := range UniqueLabels(emails) {
			out[id] = label
		}
	}
	return out
}

// Build renders the snapshot and advances the sequence.
func (s *State) Build() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.managementSnapshotLocked()
}

func (s *State) managementSnapshotLocked() Snapshot {
	snap := s.buildLocked("", "")
	status := s.cfg.Policy
	snap.Policy = &status
	snap.Observed = s.observedLocked()
	models := s.registeredLocked()
	for provider, view := range snap.Providers {
		view.Models = models[provider]
		for _, model := range view.Models {
			if n := (Config{}).ContextLimit(model).Tokens; n > 0 {
				if view.ContextBuiltIn == nil {
					view.ContextBuiltIn = map[string]int{}
				}
				view.ContextBuiltIn[model] = n
			}
		}
	}
	return snap
}

// registeredLocked is, by provider, the models the held accounts are registered for, sorted, as
// model snapshots match them.
func (s *State) registeredLocked() map[string][]string {
	models := map[string]map[string]bool{}
	for id, info := range s.inventory {
		r := s.registry[id]
		if !r.matches(info) {
			continue
		}
		for _, m := range r.Models {
			if key := modelKey(m); key != "" {
				if models[r.Provider] == nil {
					models[r.Provider] = map[string]bool{}
				}
				models[r.Provider][key] = true
			}
		}
	}
	out := map[string][]string{}
	for provider, set := range models {
		out[provider] = slices.Sorted(maps.Keys(set))
	}
	return out
}

// BuildWithCanonical is the snapshot with the credentials counted under another (see Canonical),
// read together, so a report counts each account once while polls go on.
func (s *State) BuildWithCanonical() (Snapshot, map[string]string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buildLocked("", ""), s.canonicalLocked()
}

func (s *State) buildLocked(bandRoot, selection string) Snapshot {
	now := s.now()
	s.sweepLocked(now)
	s.sequence++
	snap := Snapshot{
		SchemaVersion: SchemaVersion,
		BootID:        s.bootID,
		Sequence:      s.sequence,
		GeneratedAt:   now.UTC(),
		Config: SnapshotConfig{
			ReturnAfterIdleHours:   s.cfg.Switching.ReturnAfterIdleHours,
			FallbackMap:            s.fallbacksLocked(now),
			MinFiveHourLeftPercent: s.cfg.MinFiveHourLeftPercent,
			IdlePollMinutes:        s.cfg.IdlePollMinutes,
			Transfer:               s.cfg.Transfer,
		},
		Providers:      map[string]*ProviderView{},
		Sessions:       map[string]*SessionView{},
		Acks:           append([]Ack{}, s.acks...),
		Contexts:       s.contextsLocked(),
		LastError:      s.lastError,
		LastErrorAt:    s.lastErrorAt,
		AccountsUnread: s.cfg.AccountsUnread,
	}
	if snap.LastError == "" && s.folderWarning != "" {
		snap.LastError, snap.LastErrorAt = s.folderWarning, s.folderWarningAt
	}
	// Each session first, so the accounts can count the sessions whose next turn they serve.
	sessions := map[string]*SessionView{}
	sessionsPerCred := map[string]int{}
	fallbacks := map[FallbackView]int{}
	for root, sess := range s.sessions {
		if ViewSession(RawSession(root)) == "" {
			continue // a conversation the proxy named by its content: no Claude Code session to show
		}
		served := sess.Model
		if root == bandRoot {
			sess = sess.forSelection(selection)
		}
		v := s.sessionViewLocked(root, sess)
		v.ServedModel = served
		if v.AuthID != "" && now.Sub(sess.LastSeen) <= activeAfter {
			sessionsPerCred[v.AuthID]++
		}
		if r := v.Route; r != nil && r.Auto && r.From != "" && s.routeActiveLocked(root, *r) && now.Sub(sess.LastSeen) <= activeAfter {
			fallbacks[FallbackView{From: r.From, Model: r.Model}]++
		}
		s.fillImminentLocked(v, root, sess, now)
		sessions[root] = v
	}
	byProvider := map[string][]Candidate{}
	for _, c := range s.creds {
		if c.Provider == "" || c.Provider == "unknown" {
			continue
		}
		byProvider[c.Provider] = append(byProvider[c.Provider], Candidate{ID: c.ID, Provider: c.Provider})
	}
	labels, masked, same := map[string]string{}, s.labelsLocked(), s.canonicalLocked()
	for provider, cands := range byProvider {
		uses := s.usesLocked(provider, now)
		ranked := s.rankLocked(cands, "", now, false)
		sort.SliceStable(ranked, func(i, j int) bool { return uses[ranked[i].ID].InUse() && !uses[ranked[j].ID].InUse() })
		kinds := make(map[string]Window)
		for _, cand := range cands {
			for kind, w := range s.creds[cand.ID].Windows {
				kinds[kind] = w
			}
		}
		pv := &ProviderView{Health: s.healthLocked(provider, "", now), Choice: s.choiceLocked(provider, uses, same, now)}
		for i, r := range ranked {
			c := s.creds[r.ID]
			v := &CredView{ID: c.ID, Index: c.Index, Label: masked[c.ID], Email: c.Email, Plan: c.Plan, Order: i + 1,
				Tier: r.Tier, Reason: r.Reason, Sessions: sessionsPerCred[c.ID],
				Unavailable: c.Disabled || r.Blocked, Disabled: c.Disabled, BackAt: r.BackAt, Rest: c.health.view(now),
				ReadFailure: c.readFailure, ReadStatus: c.readStatus,
				Reference: s.identities[c.ID].Reference, Use: uses[c.ID].Use, UseUntil: uses[c.ID].Until.UTC()}
			if r.Code == RankCooling {
				v.HeldUntil = c.NextRetryAfter.UTC()
			}
			v.Windows = s.windowViewsLocked(c, now)
			v.Credits = s.creditView(c, now)
			v.Absent = c.absences()
			v.unread = s.unreadLocked(c, now)
			if c.coverage != nil {
				for kind, w := range kinds {
					if _, held := c.Windows[kind]; !held && !c.ruledOut[kind] && !c.mayHave(kind) && c.coverage.covers(w) {
						v.Absent = append(v.Absent, kind)
					}
				}
			}
			sort.Strings(v.Absent)
			if to := same[c.ID]; s.creds[to] != nil {
				v.SameAs = to
			}
			pv.Credentials = append(pv.Credentials, v)
			labels[c.ID] = v.Label
		}
		for f, n := range fallbacks {
			if ProviderOfModel(f.From) == provider {
				f.Sessions = n
				pv.Fallbacks = append(pv.Fallbacks, f)
			}
		}
		sort.Slice(pv.Fallbacks, func(i, j int) bool { return pv.Fallbacks[i].From < pv.Fallbacks[j].From })
		snap.Providers[provider] = pv
	}
	for root, v := range sessions {
		v.AuthLabel = labels[v.AuthID]
		snap.Sessions[RawSession(root)] = v
	}
	snap.roots = sessions
	return snap
}

func (sess *session) forSelection(selection string) *session {
	requested := sess.RequestedModel
	if requested == "" {
		requested = sess.Model
	}
	if selection == "" || bandSelectionMatches(selection, requested) {
		return sess
	}
	selected := *sess
	selected.RequestedModel, selected.Model = modelKey(selection), modelKey(selection)
	selected.RoutedModel, selected.RouteNote = "", ""
	selected.Provider = "claude"
	return &selected
}

// nextLocked prefers an active route, then the requested model if its provider is known,
// then the last turn's provider and model.
func (s *State) nextLocked(root string, sess *session) (provider, model string) {
	provider, model = sess.Provider, sess.Model
	if p := ProviderOfModel(sess.RequestedModel); p != "" {
		provider, model = p, sess.RequestedModel
	}
	if r, ok := s.routeOfLocked(root, sess.RequestedModel); ok && s.routeActiveLocked(root, r) {
		provider, model = r.Provider, r.Model
	}
	return provider, model
}

// sessionViewLocked says where a session's next turn goes.
func (s *State) sessionViewLocked(root string, sess *session) *SessionView {
	v := &SessionView{ServedAuthID: sess.ServedAuth,
		RequestedModel: sess.RequestedModel, RouteNote: sess.RouteNote,
		LastSwitch: sess.LastSwitch, Totals: sess.Totals, Last: sess.Last, LastSeen: sess.LastSeen, ExtraUsage: sess.extraPick}
	v.Provider, v.Model = s.nextLocked(root, sess)
	if r, ok := s.routeOfLocked(root, sess.RequestedModel); ok {
		v.Route = &r
		if s.transferOffLocked(root, r) {
			v.RouteNote = transferOffNoteFor(leaveOf(clientOfRoot(root)))
		}
	}
	now := s.now()
	model := s.lookupModelLocked(root, sess, v.Route, v.Model)
	if sw := sess.LastSwitch; sw != nil && sw.Kind != "" && sw.Kind != MoveUser && s.canTakeLocked(sw.From, model, now) {
		v.SwitchBack = sw.From
	}
	v.Retry, v.RetryOutcome = s.retryViewLocked(v.Provider, root, model, now), sess.RetryOutcome
	if v.Provider == "claude" && s.cfg.Transfer == TransferSuggest && len(s.cfg.ReplacementOrder) > 0 {
		requested := sess.RequestedModel
		if requested == "" {
			requested = v.Model
		}
		v.Fallback = s.offerWalkLocked(root, sess, requested, now).offer()
	}
	if b := s.bindings[v.Provider+"|"+root]; b != nil {
		v.AuthID, v.BindingReason, v.Switched = b.AuthID, b.Reason, b.Reason == switchedReason
	} else if c := s.creds[sess.ServedAuth]; c != nil && c.Provider == v.Provider {
		v.AuthID = sess.ServedAuth
	}
	if c := s.creds[v.AuthID]; c != nil {
		v.Takeover = s.takeoverLocked(c, model, now)
	}
	pool := s.usableLocked(v.Provider, v.Model, now, nil)
	for _, c := range s.creds {
		if c.Provider == v.Provider && (!pool.has(c.ID) || s.excludesLocked(c.ID, v.Model) || s.classifyLocked(c, v.Model, now).Blocked) {
			v.Blocked = append(v.Blocked, c.ID)
		}
	}
	sort.Strings(v.Blocked)
	return v
}

// lookupModelLocked is the model the proxy's picks name for a session's next turn: the one its last
// turn was picked for (an alias as the client named it), else where its next turn goes.
func (s *State) lookupModelLocked(root string, sess *session, route *Route, next string) string {
	if sess.RoutedModel != "" && (route == nil || s.routeActiveLocked(root, *route)) {
		return sess.RoutedModel
	}
	return next
}

// fillImminentLocked flags a session whose account is read as unable to serve it, and names the
// account it will most likely land on. An account read as used up often answers a while longer:
// the session stays until it turns a request away, then moves; while others take over it moves
// at once (usable.sheds). An account that is only running low keeps serving the session it holds.
func (s *State) fillImminentLocked(v *SessionView, root string, sess *session, now time.Time) {
	c := s.creds[v.AuthID]
	if c == nil {
		return
	}
	model := v.Model
	if v.Route == nil && v.RequestedModel != "" {
		model = v.RequestedModel
	}
	r := s.classifyLocked(c, model, now)
	pool := s.usableLocked(c.Provider, model, now, nil)
	away := !pool.has(c.ID)
	leaves := pool.leaves(c.ID, model)
	switch {
	case away:
		// It leaves with its next request, resting or not.
		r.Blocked, r.Resting, r.Reason = true, false, notInUse
	case s.excludesLocked(c.ID, model):
		r.Blocked, r.Reason = true, "model unavailable"
	}
	hung := !leaves && s.hung[episodeKey{v.Provider + "|" + root, modelKey(s.lookupModelLocked(root, sess, v.Route, model))}]
	if r.Resting || hung {
		// Its next turn goes to the account a failover would take now, when one is known to be
		// offered: no warning without it.
		if v.Takeover != "" {
			v.SwitchImminent, v.SwitchReason, v.NextAuthID = true, r.Reason, v.Takeover
			if !r.Resting {
				v.SwitchReason = "got no answer"
			}
		}
		return
	}
	if !r.Blocked {
		return
	}
	v.SwitchImminent, v.SwitchReason = true, r.Reason
	var cands []Candidate
	for _, other := range s.creds {
		if other.Provider == c.Provider && other.ID != c.ID && pool.has(other.ID) && !s.excludesLocked(other.ID, model) {
			cands = append(cands, Candidate{ID: other.ID, Provider: other.Provider})
		}
	}
	if len(cands) > 0 {
		// A low account serves such a session too: nothing keeps it where it is.
		if next := s.rankLocked(cands, model, now, false)[0]; next.Tier < 3 || leaves && !next.Blocked {
			v.NextAuthID = next.ID
		}
	}
}

// takeoverLocked is the account a failover off from would take now, by evidence only: the
// best-ranked other account of its provider's pool, not resting, that can take the model by its listings
// (canTakeLocked); "" when none is known.
func (s *State) takeoverLocked(from *Cred, model string, now time.Time) string {
	return s.takeoverAt(from.ID, model, now, nil)
}

// offerViewLocked is the accounts as a pick of offer holds them once it has listed it: each offered
// one as the pick reads it (candidateLocked). It changes nothing.
func (s *State) offerViewLocked(offer []Candidate) map[string]*Cred {
	view := maps.Clone(s.creds)
	for _, cand := range offer {
		view[cand.ID] = s.candidateLocked(cand)
	}
	return view
}

// takeoverAt is takeoverLocked as a pick of offer finds the accounts (offerViewLocked), the offered
// ones listed now.
func (s *State) takeoverAt(fromID, model string, now time.Time, offer []Candidate) string {
	view := s.offerViewLocked(offer)
	listedNow := map[string]bool{}
	for _, cand := range offer {
		listedNow[cand.ID] = true
	}
	from := view[fromID]
	if from == nil {
		return ""
	}
	var cands []Candidate
	pool := s.usableLocked(from.Provider, model, now, offer)
	for _, other := range view {
		if other.Provider == from.Provider && other.ID != from.ID && pool.has(other.ID) {
			cands = append(cands, Candidate{ID: other.ID, Provider: other.Provider})
		}
	}
	for _, r := range s.rankLocked(cands, model, now, false) {
		if !r.Resting && s.canTakeAt(view[r.ID], model, now, listedNow[r.ID]) {
			return r.ID
		}
	}
	return ""
}

// unreadLocked lists the limits the newest answer to any sign-in of c's account lost, except those
// c holds a stale figure of.
func (s *State) unreadLocked(c *Cred, now time.Time) []string {
	account := joined(s.sameAccountLocked(c))
	return slices.DeleteFunc(slices.Clone(wordKeys[c.Provider]), func(key string) bool {
		if !account.lost(key) {
			return true
		}
		for kind, w := range c.Windows {
			if _, _, _, fresh := s.effective(c, kind, now); w.wordKey() == key && !fresh {
				return true
			}
		}
		return false
	})
}

func (s *State) windowViewsLocked(c *Cred, now time.Time) []WindowView {
	kinds := make([]string, 0, len(c.Windows))
	for k := range c.Windows {
		kinds = append(kinds, k)
	}
	sort.Slice(kinds, func(i, j int) bool {
		return kindOrder(kinds[i]) < kindOrder(kinds[j]) || (kindOrder(kinds[i]) == kindOrder(kinds[j]) && kinds[i] < kinds[j])
	})
	out := make([]WindowView, 0, len(kinds))
	for _, k := range kinds {
		c.settle(k, now) // the snapshot shows a fall as confirming only until it is due
		rem, reset, _, fresh := s.effective(c, k, now)
		w := c.Windows[k]
		v := WindowView{Kind: k, Label: windowLabel(k), Remaining: rem, ResetAt: reset, ObservedAt: w.ObservedAt, Stale: !fresh}
		v.Rolled = !reset.Equal(w.ResetAt)
		v.DurationSeconds, v.Family, v.Slot, v.Source = w.DurationSeconds, w.Family, w.Slot, w.Source
		v.Metric = "share"
		account := s.identities[c.ID].Account
		if account == "" {
			account = c.ID
		}
		if v.DurationSeconds == 0 {
			if k == KindFiveHour {
				v.DurationSeconds = 18000
			} else if weeklyViewKind(k) {
				v.DurationSeconds = 604800
			}
		}
		if family, ok := strings.CutPrefix(k, "7d_"); ok {
			v.Family = family
		}
		v.Scope = opaqueID(c.Provider + "/" + account + "/" + v.Family)
		v.ObservedAt = v.ObservedAt.UTC()
		v.ResetAt = v.ResetAt.UTC()
		v.Coverage = "measured"
		if !fresh {
			v.Coverage = "stale"
		}
		if f, ok := c.waiting(k); ok {
			v.Coverage = "confirming"
			v.Confirming = &Confirming{Remaining: f.Remaining, By: f.ObservedAt.Add(lateReading * time.Millisecond)}
		}
		out = append(out, v)
	}
	return out
}

func kindOrder(kind string) int {
	switch kind {
	case KindFiveHour:
		return 0
	case KindWeekly:
		return 1
	}
	return 2
}

// Health reports quota for the model's serving accounts. A healthy account
// can still be resting or absent from the host's offer.
func (s *State) Health(provider, model string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.servingLocked(provider, model, s.now()).Health
}

// healthLocked is exhausted only when every credential of the pool is known to be unable to serve.
func (s *State) healthLocked(provider, model string, now time.Time) string {
	if !s.inventoryLoaded {
		return "unknown"
	}
	any := false
	unknown := false
	pool := s.usableLocked(provider, model, now, nil)
	for _, c := range s.creds {
		if c.Provider != provider || !pool.has(c.ID) {
			continue
		}
		any = true
		r := s.classifyLocked(c, model, now)
		switch {
		case r.Tier == 2 && r.Reason != nonweeklyMeasured:
			unknown = true
		case !r.Blocked:
			return "healthy"
		}
	}
	if !any || unknown {
		return "unknown"
	}
	return "exhausted"
}

// contextsLocked are the context windows of the models sessions run on through a route, configured
// or by family, for the band to show a routed session's context against.
func (s *State) contextsLocked() map[string]int {
	out := map[string]int{}
	for k, v := range s.cfg.ContextLengths {
		out[k] = v
	}
	var models []string
	for root, r := range s.routes {
		if s.routeActiveLocked(root, r) {
			models = append(models, r.Model)
		}
	}
	for _, order := range s.cfg.ReplacementOrder {
		for _, step := range order {
			models = append(models, step.Model)
		}
	}
	for _, model := range models {
		if n := s.contextLengthLocked(model); n > 0 && model != "" {
			out[model] = n
		}
	}
	return out
}

// BuildForBand is the snapshot for a band, read over the network with a client key the proxy
// accepted, and for the session it names when that key may speak of it (see MayName). Credential ids are file names that contain the account's email, so every reference
// becomes an opaque id, and internal errors (which may hold paths) are left out. Only the asking band's own session is in it, with the acknowledgements of its own
// commands (see FromOpaque for the ids they name).
func (s *State) BuildForBand(session, model, client string) Snapshot {
	return s.Band(session, model, client, "", nil)
}

// Band takes a conditional command with the same owner check as Owned. Its acknowledgement
// belongs to that read alone.
func (s *State) Band(session, model, client, scope string, cmd *Command) Snapshot {
	s.mu.Lock()
	root, reason := s.ownedLocked("claude:"+session, client, scope)
	if reason == "" && rootFromRaw(session) != root {
		reason = OwnedNoSession
	}
	now := s.now()
	var answer *Ack
	if cmd != nil {
		a := OwnedAck{CommandID: cmd.CommandID, Status: "rejected", Reason: reason, At: now.UTC()}
		if cmd.preference() {
			a.Action, a.Model, a.Account, a.ChoiceID = cmd.Action, cmd.Model, cmd.AuthID, cmd.ChoiceID
		}
		if reason == "" && (cmd.Session != session || !cmd.preference() && cmd.Action != UseOffer && cmd.Action != KeepModel) {
			a.Reason = OwnedInvalid
		} else if reason == "" && !cmd.preference() && !bandSelectionMatches(model, cmd.Source) {
			a.Reason = OfferModelChanged
		} else if reason == "" {
			if cmd.OfferRegistry != nil {
				s.installRegistryLocked(cmd.OfferRegistry)
			}
			a = s.ownedCommandLocked(root, OwnedCommand{CommandID: cmd.CommandID, Action: cmd.Action,
				Account: cmd.AuthID, Generation: cmd.Generation, Session: root, ChoiceID: cmd.ChoiceID, BootID: cmd.BootID, Model: cmd.Model, provider: cmd.Provider, source: cmd.Source, episode: cmd.Episode,
				unread: cmd.OfferUnread}, now)
		}
		answer = &Ack{Account: a.Account, Model: a.Model, ChoiceID: a.ChoiceID, Action: a.Action, CommandID: a.CommandID, Session: session, Status: a.Status, Reason: a.Reason, At: a.At,
			Generation: &a.Generation, ExpiresAt: a.ExpiresAt}
	}
	held := s.sessions[rootFromRaw(session)]
	if !s.mayNameLocked(session, client) || scope != "" && held != nil && held.Principal != "" && held.Principal != scope {
		session = ""
	}
	next := selectedModel(model)
	snap := s.buildLocked(rootFromRaw(session), next)
	own := snap.roots[rootFromRaw(session)]
	if own != nil {
		own.OwnerUnverified = reason != "" && own.Fallback != nil
		own.Fallback = nil
		if reason == "" {
			same := own.RequestedModel == held.RequestedModel
			if same {
				own.Reminder = s.reminderLocked(root, now)
			}
			// A route held for another model says nothing of this selection. An ended one stays
			// until dismissed, whatever is selected (bandOfferLocked).
			if _, routed := s.routes[root]; !routed || own.Route != nil || same {
				own.Fallback = s.bandOfferLocked(root, model, now)
			}
			s.preferenceViewLocked(root, own, now)
		}
		next = own.Model
	}
	snap.Expected = s.expectedLocked(next, now)
	snap.Stop = s.nextStopLocked(session, next, own, now)
	s.mu.Unlock()
	for p, id := range snap.Expected {
		snap.Expected[p] = opaqueID(id)
	}
	snap.LastError, snap.LastErrorAt = "", time.Time{}
	acks := []Ack{}
	for _, a := range snap.Acks {
		if own != nil && a.Session == session {
			acks = append(acks, a)
		}
	}
	if answer != nil {
		acks = append(acks, *answer)
	}
	snap.Acks = acks
	snap.Sessions = map[string]*SessionView{}
	if own != nil {
		snap.Sessions[session] = own
	}
	maskProviders(snap.Providers, next)
	for _, v := range snap.Sessions {
		maskSession(v)
	}
	return snap
}

// maskProviders makes the accounts what a client key may read: opaque ids, no email, no reference, no
// account the proxy no longer holds, no end of the proxy's hold on one, no credits and no other
// sessions' fallbacks. Who is in use stays.
func maskProviders(providers map[string]*ProviderView, model string) {
	scoped := ModelBucket(model)
	for provider, pv := range providers {
		pv.Fallbacks, pv.ContextBuiltIn = nil, nil
		if c := pv.Choice; c != nil && c.Limited {
			c.Removed = nil
		} else {
			pv.Choice = nil // it was there for the removed ones alone
		}
		required := provider == "claude" && scoped != "" && slices.ContainsFunc(pv.Credentials, func(c *CredView) bool {
			return slices.ContainsFunc(c.Windows, func(w WindowView) bool { return w.Kind == scoped })
		})
		for _, c := range pv.Credentials {
			c.Credits, c.HeldUntil = nil, time.Time{}
			// Keep the actual kind (including the slot), age and coverage together.
			var limit *WindowView
			covered := !required || slices.Contains(c.Absent, scoped)
			unread := slices.ContainsFunc(c.unread, func(key string) bool { return appliesTo(key, model) })
			five, week := slices.Contains(c.Absent, KindFiveHour), slices.Contains(c.Absent, KindWeekly)
			for i := range c.Windows {
				w := &c.Windows[i]
				if !appliesTo(w.Kind, model) {
					continue
				}
				covered = covered || w.Kind == scoped
				five = five || w.Kind == KindFiveHour
				week = week || w.Kind == KindWeekly || provider == "codex" && !weeklyViewKind(w.Kind) && w.Family == "" && w.DurationSeconds > 0 && w.Slot != ""
				c.StaleCoverage = c.StaleCoverage || w.Stale
				c.Incomplete = c.Incomplete || w.Confirming != nil
				if limit == nil || w.Remaining < limit.Remaining ||
					(w.Remaining == limit.Remaining && (w.Stale && !limit.Stale || w.Stale == limit.Stale && w.ObservedAt.Before(limit.ObservedAt))) {
					limit = w
					c.LimitingWindow = w.Kind
				}
			}
			c.Incomplete = c.Incomplete || unread || !covered || !week || provider == "claude" && !five
			c.ID, c.Email, c.Reference, c.SameAs = opaqueID(c.ID), "", "", opaqueID(c.SameAs)
		}
	}
}

// maskSession names every account of a session view by its opaque id.
func maskSession(v *SessionView) {
	v.AuthID, v.ServedAuthID, v.NextAuthID, v.SwitchBack = opaqueID(v.AuthID), opaqueID(v.ServedAuthID), opaqueID(v.NextAuthID), opaqueID(v.SwitchBack)
	v.Takeover = opaqueID(v.Takeover)
	if v.Retry != nil {
		r := *v.Retry
		r.Account = opaqueID(r.Account)
		v.Retry = &r
	}
	if v.RetryOutcome != nil {
		o := *v.RetryOutcome
		o.Account = opaqueID(o.Account)
		v.RetryOutcome = &o
	}
	if v.ExtraUsage != nil {
		x := *v.ExtraUsage
		x.AuthID = opaqueID(x.AuthID)
		v.ExtraUsage = &x
	}
	for i, id := range v.Blocked {
		v.Blocked[i] = opaqueID(id)
	}
	if v.LastSwitch != nil {
		sw := *v.LastSwitch
		sw.From, sw.To = opaqueID(sw.From), opaqueID(sw.To)
		v.LastSwitch = &sw
	}
}

// nextStopLocked is the stop reason the next request of the session raw names meets: for the model
// the session's next turn asks for when the proxy has seen it, else for model as a new session's.
// Nil when none applies or the model's provider is not one Quota Pilot picks for.
func (s *State) nextStopLocked(raw, model string, own *SessionView, now time.Time) *StopReason {
	provider := ProviderOfModel(model)
	if own != nil {
		provider, model = own.Provider, own.Model
	} else {
		raw = ""
	}
	model = modelKey(model)
	if model == "" || familySelector(model) || !Supported(provider) {
		return nil
	}
	return maskStop(s.previewLocked(provider, model, raw, s.servingLocked(provider, model, now), now).Stop)
}

// maskStop is stop for a reader with a client key: an account's id is a file name with its email.
func maskStop(stop *StopReason) *StopReason {
	if stop == nil {
		return nil
	}
	masked := *stop
	masked.Account = opaqueID(stop.Account)
	return &masked
}

// expectedLocked is the account a new session of each provider gets for model: the first a pick
// ranks among those the host offers, taken to be every enabled one of the pool. The host also leaves out one
// that does not serve the model or cools down on it, which the plugin does not see: an estimate.
func (s *State) expectedLocked(model string, now time.Time) map[string]string {
	byProvider := map[string][]Candidate{}
	pools := map[string]usable{}
	for _, c := range s.creds {
		p, ok := pools[c.Provider]
		if !ok {
			p = s.usableLocked(c.Provider, model, now, nil)
			pools[c.Provider] = p
		}
		if Supported(c.Provider) && !c.Disabled && p.has(c.ID) && !s.excludesLocked(c.ID, model) {
			byProvider[c.Provider] = append(byProvider[c.Provider], Candidate{ID: c.ID, Provider: c.Provider})
		}
	}
	out := map[string]string{}
	for provider, cands := range byProvider {
		if first := s.rankLocked(cands, model, now, true)[0]; !first.Blocked {
			out[provider] = first.ID
		}
	}
	return out
}

// FromOpaque is the account a band names by its opaque id; "" for none the proxy holds.
func (s *State) FromOpaque(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	for real := range s.creds {
		if opaqueID(real) == id {
			return real
		}
	}
	return ""
}

func opaqueID(id string) string {
	if id == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:8])
}

// clientTTL is how long a client key the proxy accepted keeps reading the quota: one removed from
// the proxy stops within it.
const clientTTL = 7 * 24 * time.Hour

// noteClientLocked remembers the client of a request the proxy accepted, sent at at: its key's
// hash, or "" for a request with no key, which only a proxy without api-keys lets in. A keyed
// request means the proxy asks for keys now, which ends the keyless entry; a keyless one sent
// before it, answered late, does not bring it back. The time moves on at most hourly, so a busy
// client does not rewrite the state with every request.
func (s *State) noteClientLocked(key string, at, now time.Time) {
	id := clientID(key)
	switch {
	case id != "":
		if at.After(s.keyedAt) {
			s.keyedAt = at
			s.dirty = true
		}
		if _, open := s.clients[""]; open {
			delete(s.clients, "")
			s.dirty = true
		}
	case !at.After(s.keyedAt):
		return
	}
	if seen, ok := s.clients[id]; !ok || now.Sub(seen) > time.Hour {
		s.clients[id] = now
		s.dirty = true
	}
}

// Client is who key is to the proxy, when it accepted that key for a request within clientTTL:
// the band on any device reads the quota with the key its client already sends. While the proxy
// asks for no api-keys every key is the keyless client "", as the requests it serves are, a key it
// accepted before included.
func (s *State) Client(key string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for _, id := range []string{"", clientID(key)} {
		if seen, ok := s.clients[id]; ok && now.Sub(seen) <= clientTTL {
			return id, true
		}
	}
	return "", false
}

// MayName permits reads and naming until Observe records an owner, then only for that
// owner. An empty client ID can own a session too. Apply always requires ownership.
func (s *State) MayName(session, client string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mayNameLocked(session, client)
}

func (s *State) mayNameLocked(session, client string) bool {
	sess := s.sessions[rootFromRaw(session)]
	return sess == nil || !sess.ambiguous && (!sess.Owned || sess.Client == client)
}

// clientID is a client key as the state keeps it: its hash, never the key; "" for none.
func clientID(key string) string {
	if key == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}
