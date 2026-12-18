package core

import "time"

// BootID names this run of the plugin; it never changes after New.
func (s *State) BootID() string { return s.bootID }

// PreviewDraft is the decision a request for model from a new session would meet now if cfg ran
// instead of the running settings: the evaluator a pick uses, on the inventory and readings held
// now, with every enabled account the proxy serves the model with taken as offered. It changes
// nothing: no reading, binding, counter, timer or log line, and the running settings are back
// before the lock is let go. It also answers the clock it read.
func (s *State) PreviewDraft(cfg Config, provider, model string) (Decision, time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	running := s.cfg
	s.cfg = cfg.Normalized()
	defer func() { s.cfg = running }()
	now := s.now()
	rows, _, _ := s.servingRowsLocked(provider, modelKey(model))
	return *s.previewLocked(provider, model, "", ServingView{Rows: rows}, now), now
}
