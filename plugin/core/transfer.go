package core

// Transfer modes (policy.transfer.mode).
const (
	TransferSuggest = "suggest"
	TransferManual  = "manual"
	TransferOff     = "off"
)

// transferOffNote is the route note, and the stop, of a session whose route to another provider the
// policy turned off: Back still ends it.
const transferOffNote = transferOffCause + " Use back in the band to return to the model this session asks for."

const transferOffCause = "Routes to another provider are off in the policy."

// ownProviderLocked is the provider a session asks for: its requested model's, else the one that
// last served it.
func (s *State) ownProviderLocked(root string) string {
	sess := s.sessions[root]
	if sess == nil {
		return ""
	}
	if p := ProviderOfModel(sess.RequestedModel); p != "" {
		return p
	}
	return sess.Provider
}

// transferOffLocked is whether transfer mode off suspends the session's route r.
func (s *State) transferOffLocked(root string, r Route) bool {
	return s.cfg.Transfer == TransferOff && s.crossesLocked(root, r)
}

// crossesLocked reports a route the user chose to another provider than the requested model's.
func (s *State) crossesLocked(root string, r Route) bool {
	return !r.Auto && s.ownProviderLocked(root) != r.Provider
}
