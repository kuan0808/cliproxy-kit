package core

import (
	"strings"
	"time"
)

// OwnedSchemaVersion is the version of the owned-session document (State.Owned).
const OwnedSchemaVersion = 1

// Why an owned-session read shows no session, or a command was not applied: bounded codes, never
// the request.
const (
	OwnedNoSession   = "no_session"      // no canonical session named
	OwnedNoScope     = "no_caller_scope" // the key gives no caller scope: a proxy without api-keys
	OwnedNotOwned    = "not_owned"       // no session by that name is this principal's
	OwnedUnverified  = "not_verified"    // the key's session has no correlated main success since the proxy started
	OwnedAmbiguous   = "ambiguous"       // another caller, or an unscoped one, was also served under it
	OwnedInvalid     = "invalid_command" // a command without an id, an account or a generation
	OwnedAction      = "unsupported_action"
	OwnedReused      = "command_id_reused" // the id was taken by a different command
	OwnedStale       = "stale_generation"  // the session moved since the command was written
	OwnedNoAccount   = "unknown_account"
	OwnedOtherSide   = "other_provider"      // the account serves another provider: no crossing here
	OwnedUnavailable = "account_unavailable" // the account cannot serve the session's model now
)

// OwnedCommand is a between-turn command a client sends for the session it owns, with a read of it.
// Generation is the session's generation the client saw: a command written before the session
// moved is refused. A command id answers the same acknowledgement however often it is sent.
type OwnedCommand struct {
	CommandID  string  `json:"command_id"`
	Action     string  `json:"action"`  // switch: the account the session's next turn goes to
	Account    string  `json:"account"` // an account's id as the document shows it
	Generation *uint64 `json:"generation"`
	Session    string  `json:"session,omitempty"`
	BootID     string  `json:"boot_id,omitempty"`
	Model      string  `json:"model,omitempty"`
	ChoiceID   string  `json:"choice_id,omitempty"`
	// Only the authenticated band can answer a mapped question.
	source, provider, episode string
	unread                    bool
}

// OwnedAck is the outcome of one command.
type OwnedAck struct {
	Account    string    `json:"account,omitempty"`
	Model      string    `json:"model,omitempty"`
	ChoiceID   string    `json:"choice_id,omitempty"`
	Action     string    `json:"action,omitempty"`
	CommandID  string    `json:"command_id"`
	Status     string    `json:"status"` // applied or rejected
	Reason     string    `json:"reason,omitempty"`
	Generation uint64    `json:"generation"` // the session's generation after it
	At         time.Time `json:"at"`
	ExpiresAt  time.Time `json:"expires_at,omitzero"`
}

// OwnedDoc is what a client key reads of the one session its principal owns: that session alone,
// masked as the band sees it, and the pool every accepted key reads. Without an owned session it is
// the pool alone with the reason.
type OwnedDoc struct {
	SchemaVersion int        `json:"schema_version"`
	BootID        string     `json:"boot_id"`
	GeneratedAt   time.Time  `json:"generated_at"`
	Reason        string     `json:"reason,omitempty"`
	Session       *OwnedView `json:"session"`
	Ack           *OwnedAck  `json:"ack,omitempty"`
	// Stop is the stop reason the session's next request meets (stop.go), absent when none applies
	// or no session is read.
	Stop *StopReason              `json:"stop,omitempty"`
	Pool map[string]*ProviderView `json:"pool"`
	// AccountsUnread is the snapshot's.
	AccountsUnread bool `json:"accounts_unread,omitempty"`
}

// OwnedView is the owned session: where its next turn goes (the pick and the takeover), what
// served the last one, its context and cache, and its notices. Account ids are the document's own.
type OwnedView struct {
	ID            string `json:"id"` // its canonical id
	Generation    uint64 `json:"generation"`
	ContextLength int    `json:"context_length,omitempty"` // of its model, when known
	*SessionView
}

// ownedCommand is a command taken for a session, kept to answer it again.
type ownedCommand struct {
	cmd       OwnedCommand
	ack       OwnedAck
	choice    *ExtraChoice
	execution *execution
	reference string
}

// ownedKept is how many commands a session keeps to answer again.
const ownedKept = 32

// Owned reads the session named for the client key the proxy accepted (client) and the caller
// scope the host derives from that key (scope), running cmd first when one is sent. Only the
// session's principal, the scope of a correlated main success under that same key, reads or commands
// it, and only while no other caller is known to have been served under it: a session restored
// without the ambiguous mark counts as its saved key's alone (ADR-0017). A failed, provisional,
// child, fork or cache-named request never made one. Nothing is guessed: no session named reads
// none.
func (s *State) Owned(id, client, scope string, cmd *OwnedCommand) OwnedDoc {
	s.mu.Lock()
	now := s.now()
	root, reason := s.ownedLocked(id, client, scope)
	var ack *OwnedAck
	if cmd != nil {
		a := OwnedAck{CommandID: cmd.CommandID, Status: "rejected", Reason: reason, At: now.UTC()}
		if cmd.Action == ExtraUsageAction || cmd.Action == CancelPreference || cmd.Action == "switch" {
			a.Action, a.Model, a.Account, a.ChoiceID = cmd.Action, cmd.Model, cmd.Account, cmd.ChoiceID
		}
		if reason == "" && cmd.Action != ExtraUsageAction && cmd.Action != CancelPreference && cmd.Action != "switch" {
			a.Reason = OwnedAction
		} else if reason == "" {
			a = s.ownedCommandLocked(root, *cmd, now)
		}
		ack = &a
	}
	snap, generation := s.buildLocked("", ""), s.generationLocked(root)
	var stop *StopReason
	if reason == "" {
		if v := snap.roots[root]; v != nil {
			stop = s.nextStopLocked(root, "", v, now)
			v.Reminder = s.reminderLocked(root, now)
			s.preferenceViewLocked(root, v, now)
		}
	}
	s.mu.Unlock()
	model := ""
	if v := snap.roots[root]; reason == "" && v != nil {
		model = v.Model
	}
	maskProviders(snap.Providers, model)
	doc := OwnedDoc{SchemaVersion: OwnedSchemaVersion, BootID: snap.BootID, GeneratedAt: snap.GeneratedAt,
		Reason: reason, Ack: ack, AccountsUnread: snap.AccountsUnread, Pool: snap.Providers}
	if v := snap.roots[root]; reason == "" && v != nil {
		maskSession(v)
		// Keep provider transfers and management pick diagnostics out of this view.
		v.Fallback, v.ExtraUsage = nil, nil
		doc.Session = &OwnedView{ID: root, Generation: generation, ContextLength: snap.Contexts[v.Model], SessionView: v}
		doc.Stop = stop
	} else if reason == "" {
		doc.Reason = OwnedNotOwned
	}
	return doc
}

// ownedLocked is the root of the session id names and "" when scope's principal owns it under
// client, else the reason it does not. The reason tells a key nothing of another key's session.
func (s *State) ownedLocked(id, client, scope string) (string, string) {
	id = strings.TrimSpace(id)
	if !canonicalRoot(id) {
		return "", OwnedNoSession
	}
	if scope == "" {
		return "", OwnedNoScope
	}
	sess := s.sessions[id]
	switch {
	case sess == nil || !sess.Owned || sess.Client != client:
		return "", OwnedNotOwned
	case sess.Principal == "":
		return "", OwnedUnverified
	case sess.Principal != scope:
		return "", OwnedNotOwned
	case sess.ambiguous:
		return "", OwnedAmbiguous
	}
	return id, ""
}

// canonicalRoot tells whether id is a native session's canonical root: a Claude Code session or a
// Codex thread, never a child, a cache key or a content name.
func canonicalRoot(id string) bool {
	rest, ok := strings.CutPrefix(id, "claude:")
	if !ok {
		rest, ok = strings.CutPrefix(id, "codex:")
	}
	return ok && rest != "" && len(id) <= 256 && rootOnly(id) == id && strings.TrimSpace(id) == id
}

// ownedCommandLocked runs a command of the session's principal: the same command id answers the
// same acknowledgement, and a command written before the session's last move is refused. A switch
// stays on the session's provider and takes effect at its next request; a request in flight is
// neither stopped nor sent again.
func (s *State) ownedCommandLocked(root string, cmd OwnedCommand, now time.Time) OwnedAck {
	sess := s.sessions[root]
	ack := OwnedAck{CommandID: cmd.CommandID, Status: "rejected", Generation: sess.Generation, At: now.UTC()}
	if cmd.Action == "switch" {
		ack.Action, ack.Account, ack.Model = cmd.Action, cmd.Account, cmd.Model
		if cmd.BootID != "" && cmd.BootID != s.bootID || cmd.Session != "" && cmd.Session != root {
			ack.Reason = OwnedStale
			return ack
		}
	}
	if cmd.Action == ExtraUsageAction || cmd.Action == CancelPreference {
		ack.Action, ack.Model, ack.Account, ack.ChoiceID = cmd.Action, cmd.Model, cmd.Account, cmd.ChoiceID
		if cmd.Session != root || !strings.HasPrefix(root, "claude:") || cmd.BootID == "" || cmd.BootID != s.bootID {
			ack.Reason = OwnedStale
			return ack
		}
	}
	if cmd.CommandID == "" || len(cmd.CommandID) > 128 || cmd.Generation == nil {
		ack.Reason = OwnedInvalid
		return ack
	}
	for _, taken := range sess.commands {
		if taken.cmd.CommandID != cmd.CommandID {
			continue
		}
		if taken.cmd.Session == cmd.Session && taken.cmd.ChoiceID == cmd.ChoiceID && taken.cmd.Action == cmd.Action && taken.cmd.Account == cmd.Account &&
			taken.cmd.episode == cmd.episode && taken.cmd.source == cmd.source && taken.cmd.provider == cmd.provider &&
			taken.cmd.BootID == cmd.BootID && taken.cmd.Model == cmd.Model && *taken.cmd.Generation == *cmd.Generation {
			return taken.ack
		}
		ack.Reason = OwnedReused
		return ack
	}
	generation := *cmd.Generation
	cmd.Generation = &generation
	taken := ownedCommand{cmd: cmd}
	if (cmd.Action == UseOffer || cmd.Action == KeepModel) && cmd.BootID != "" {
		ack.Reason = s.answerOfferLocked(root, sess, cmd, now)
		if ack.Reason == "" {
			ack.Status = "applied"
		}
	} else if cmd.Action == CancelPreference {
		ack.Reason = sess.cancelPreference(cmd, now)
		if ack.Reason == "" {
			ack.Status = "applied"
		}
	} else if cmd.Action == ExtraUsageAction {
		ack.Reason = s.acceptExtraLocked(root, sess, &taken, now)
		if ack.Reason == "" {
			ack.Status, ack.Reason, ack.ExpiresAt = "applied", "conditional", now.UTC().Add(10*time.Minute)
			taken.choice = &ExtraChoice{CommandID: cmd.CommandID, Status: "pending", Account: cmd.Account, Model: cmd.Model, ExpiresAt: ack.ExpiresAt}
		}
	} else {
		ack.Reason = s.ownedSwitchLocked(root, sess, cmd, now)
		if ack.Reason == "" {
			ack.Status = "applied"
		}
	}
	ack.Generation = sess.Generation
	taken.ack = ack
	sess.commands = append(sess.commands, taken)
	if len(sess.commands) > ownedKept {
		// Rejected commands must not evict a live reservation or renew its
		// deadline on replay. Keep the most recent choice in the same history.
		if first := &sess.commands[0]; first.choice != nil && first == sess.lastChoice() {
			sess.commands[1] = *first
		}
		sess.commands = sess.commands[1:]
	}
	return ack
}

func (s *State) ownedSwitchLocked(root string, sess *session, cmd OwnedCommand, now time.Time) string {
	switch {
	case cmd.Action != "switch":
		return OwnedAction
	case cmd.Account == "":
		return OwnedInvalid
	case *cmd.Generation != sess.Generation:
		return OwnedStale
	}
	var c *Cred
	for id, held := range s.creds {
		if opaqueID(id) == cmd.Account {
			c = held
		}
	}
	if c == nil {
		return OwnedNoAccount
	}
	provider, model := s.nextLocked(root, sess)
	switch {
	case cmd.Model != "" && cmd.Model != model:
		return OwnedStale
	case provider == "" || c.Provider != provider:
		return OwnedOtherSide
	}
	if reason := s.applyLocked(Command{Action: "switch", AuthID: c.ID}, root, sess, now); reason != "" {
		return OwnedUnavailable
	}
	return ""
}
