package core

import "time"

// BootID names this run of the plugin; it never changes after New.
func (s *State) BootID() string { return s.bootID }

// DraftRequest names a request a draft is previewed for: its provider and model, whether it is a
// main turn, and the input tokens it carries (0 when not given).
type DraftRequest struct {
	Provider, Model string
	Main            bool
	InputTokens     int
}

// PreviewDraft is what a request from a new session would meet now if cfg ran instead of the
// running settings: the walk of the requested model's replacement order, and the decision of the
// pick of the model that would run, the replacement when the walk chooses one. It is the evaluator
// a route and a pick use, on the inventory and readings held now, with every enabled account the
// proxy serves the model with taken as offered. It changes nothing: no reading, binding, route,
// counter, timer or log line, and the running settings are back before the lock is let go. It also
// answers the clock it read.
func (s *State) PreviewDraft(cfg Config, req DraftRequest) (Decision, Replacement, time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// The draft runs as if adopted now: with the legacy alert record adopting it would keep.
	running, record := s.cfg, s.legacyAlert
	s.keepLegacyAlertLocked(cfg.Policy.Mode)
	s.cfg = cfg.Normalized()
	defer func() { s.cfg, s.legacyAlert = running, record }()
	now := s.now()
	in := walkInput{provider: req.Provider, model: req.Model, need: ContextNeed(req.InputTokens)}
	if !req.Main {
		in.notMain = PurposeSide
	}
	w := s.replacementLocked(in, now)
	w.Uncertain = []string{UncertainCaller}
	provider, model := req.Provider, req.Model
	if w.chosen != nil {
		provider, model = w.chosen.Provider, w.chosen.Model
	}
	rows, _, _ := s.servingRowsLocked(provider, modelKey(model))
	return *s.previewLocked(provider, model, "", ServingView{Rows: rows}, now), w, now
}
