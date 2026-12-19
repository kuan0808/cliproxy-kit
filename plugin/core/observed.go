package core

import (
	"slices"
	"strings"
)

// ObservedProvider is a provider whose sign-ins the proxy holds and whose quota quota-pilot reads
// none of, as the Gemini API, native Interactions, Vertex, AI Studio, Antigravity and Code Assist
// (Gemini CLI) are. Each keeps its own host provider name, so no two are ever added together. The
// proxy's own records of the requests it sent are all a surface can show of one, in the usage
// report; this view says what the proxy holds and why each control stays off. Nothing here ranks,
// binds, retries, rests, clears a cooldown or forecasts anything.
type ObservedProvider struct {
	Accounts int `json:"accounts"` // enabled sign-ins the proxy holds; no identity groups them
	Disabled int `json:"disabled"`
	// Unchecked are enabled sign-ins whose registration the proxy has not listed: which models
	// they serve is not known.
	Unchecked int `json:"unchecked"`
	// Projects counts the distinct projects the enabled sign-ins report, each once however many
	// keys share it; NoProject the enabled sign-ins that report none, whose project is not known.
	Projects  int `json:"projects"`
	NoProject int `json:"no_project"`
	// Controls are the controls quota-pilot gives a provider it reads, each with what it would
	// need proven first.
	Controls []ObservedControl `json:"controls"`
}

// ObservedControl is one control and the proof it waits for. Status is always "unavailable" for
// an observed provider: counts of what the proxy sent prove none of it.
type ObservedControl struct {
	Control string   `json:"control"` // quota, account or replacement
	Status  string   `json:"status"`
	Needs   []string `json:"needs"`
}

// The proof each control needs, as codes a surface words:
//   - quota: a provider reading of each limit with its window (quota_window), and the project,
//     account or model group the limit is shared by (quota_scope);
//   - account: a verified identity for each sign-in (account_identity) and the session a request
//     belongs to (session_identity);
//   - replacement: that tools (tool_continuity) and the conversation (conversation_continuity)
//     carry over safely.
var observedControls = []ObservedControl{
	{Control: "quota", Status: "unavailable", Needs: []string{"quota_window", "quota_scope"}},
	{Control: "account", Status: "unavailable", Needs: []string{"account_identity", "session_identity"}},
	{Control: "replacement", Status: "unavailable", Needs: []string{"tool_continuity", "conversation_continuity"}},
}

// observedLocked is each observed provider the proxy holds a sign-in of, from its inventory and
// registry alone; nil before an inventory was read.
func (s *State) observedLocked() map[string]*ObservedProvider {
	if s.inventory == nil {
		return nil
	}
	out := map[string]*ObservedProvider{}
	projects := map[string]map[string]bool{}
	for id, info := range s.inventory {
		provider := info.Provider
		if Supported(provider) || provider == "unknown" {
			continue
		}
		o := out[provider]
		if o == nil {
			o = &ObservedProvider{Controls: make([]ObservedControl, len(observedControls))}
			for i, c := range observedControls {
				o.Controls[i] = ObservedControl{Control: c.Control, Status: c.Status, Needs: slices.Clone(c.Needs)}
			}
			out[provider], projects[provider] = o, map[string]bool{}
		}
		if info.Disabled {
			o.Disabled++
			continue
		}
		o.Accounts++
		if r := s.registry[id]; !r.matches(info) || len(r.Models) == 0 {
			o.Unchecked++
		}
		if project := strings.TrimSpace(info.ProjectID); project != "" {
			projects[provider][project] = true
		} else {
			o.NoProject++
		}
	}
	for provider, o := range out {
		o.Projects = len(projects[provider])
	}
	return out
}

// HeldObserved are the enabled sign-ins the proxy holds of every observed provider, by id.
func (s *State) HeldObserved() []CredInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []CredInfo
	for _, info := range s.inventory {
		if !Supported(info.Provider) && info.Provider != "unknown" && !info.Disabled {
			out = append(out, info)
		}
	}
	slices.SortFunc(out, func(a, b CredInfo) int { return strings.Compare(a.ID, b.ID) })
	return out
}

// Held is the host's listing of a credential the proxy holds now, whatever its provider.
func (s *State) Held(id string) (CredInfo, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	info, ok := s.inventory[id]
	return info, ok
}
