package core

import "time"

// connection is a client's WebSocket on which a Codex compact ran. While the turns after it ask for
// the same model, the proxy offers them the compact's account alone (docs/route-identity.md, "Over
// WebSocket"). In memory only: nothing tells when a connection closes, so one is dropped when no frame
// has come over it for as long as a session is kept.
type connection struct {
	tie   compactTie
	asked bool // the client was asked for a new connection, once
	at    time.Time
}

// compactTie is what ran a connection's last compact: the account, the model the client named and the
// one it ran. The zero value is no tie.
type compactTie struct{ account, asked, model string }

// noteTieLocked takes a frame's success on account: a compact ties its connection to it, and a reply
// from another account or model ends the tie.
func (s *State) noteTieLocked(tr trace, account string, now time.Time) {
	if tr.Connection == "" || account == "" {
		return
	}
	ran := compactTie{account, modelKey(tr.Requested), modelKey(tr.Model)}
	c := s.connections[tr.Connection]
	switch {
	case tr.Identity.compact():
		if c == nil {
			c = &connection{at: now}
			s.connections[tr.Connection] = c
		}
		c.tie = ran
	case c != nil && c.tie != ran:
		c.tie = compactTie{}
	}
}

// reconnectLocked tells whether a turn about to be picked needs a new connection: a main turn of the
// thread's verified owner, on a connection tied to an account the turn should not run on. It is said
// once for each connection, and the frame leaves nothing a later reply could be joined to.
func (s *State) reconnectLocked(in InterceptInput, now time.Time) bool {
	key := in.traceKey()
	tr, known := s.traces[key]
	c := s.connections[tr.Connection]
	if !known || c == nil || c.asked || !tr.Identity.Main() || s.ownerLocked(tr.Identity) == nil ||
		c.tie != (compactTie{c.tie.account, modelKey(tr.Requested), modelKey(tr.Model)}) ||
		!s.runsElsewhereLocked(c.tie.account, tr, now) {
		return false
	}
	c.asked = true
	delete(s.traces, key)
	delete(s.executions, in.RequestID)
	if tr.Provisional {
		delete(s.provisional, provisionalOf(tr.Identity, tr.Requested, tr.Generation))
	}
	return true
}

// runsElsewhereLocked tells whether the next turn of a Codex thread should run on another account than
// the one named: the thread is bound to another that can take it, or its own cannot and one is known
// to be ready. An idle move or a better rank is no reason. An account that is not in use is one, whoever
// takes its place, and so is one that is used up while others take over (usable.sheds).
func (s *State) runsElsewhereLocked(account string, tr trace, now time.Time) bool {
	if held := s.creds[account]; held != nil && s.usableLocked(held.Provider, tr.Model, now, nil).leaves(account, tr.Model) {
		return true
	}
	key, b := s.boundLocked([]string{tr.Identity.Protocol}, tr.Identity.Root, tr.Identity.Root)
	if b == nil {
		return false
	}
	c := s.creds[b.AuthID]
	switch {
	case c == nil:
		return false
	case b.AuthID != account && s.offerableLocked(c, tr.Model, now) && s.canTakeAt(c, tr.Model, now, true):
		return true
	case b.AuthID == account && !s.unfitLocked(key, b, tr.Model, now) && !s.refusedSinceLocked(account, tr.Model):
		return false
	}
	other := s.takeoverLocked(c, tr.Model, now)
	return other != "" && other != account
}

// refusedSinceLocked tells whether an account turned a request for model away, in any session, since a
// pick last listed it for that model.
func (s *State) refusedSinceLocked(id, model string) bool {
	r, ok := s.refusals[id]
	return ok && modelKey(r.model) == modelKey(model) && !r.at.Before(s.listed[id][modelKey(model)])
}
