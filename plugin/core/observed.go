package core

import (
	"maps"
	"slices"
	"strings"
	"time"
)

// ObservedProvider describes inventory, never scheduler candidates. Only the
// management view can carry a separately qualified project observation.
type ObservedProvider struct {
	Accounts int `json:"accounts"` // enabled sign-ins the proxy holds; no identity groups them
	Disabled int `json:"disabled"`
	// Unchecked are enabled sign-ins whose registration the proxy has not listed: which models
	// they serve is not known.
	Unchecked int `json:"unchecked"`
	// Projects counts the distinct projects the enabled sign-ins report, each once however many
	// keys share it; NoProject the enabled sign-ins that report none, whose project is not known.
	Projects  int            `json:"projects"`
	NoProject int            `json:"no_project"`
	Quota     []ProjectQuota `json:"quota,omitempty"`
}

// An empty adapter means usage only. Host names are independent even for
// products with the same project, model name or email.
const BusinessQuota = "antigravity_business"

var googleAdapters = map[string]string{
	"gemini":              "",
	"gemini-interactions": "",
	"vertex":              "",
	"aistudio":            "",
	"gemini-cli":          "",
	"antigravity":         BusinessQuota,
}

func Observed(provider string) bool {
	_, ok := googleAdapters[provider]
	return ok
}

func GoogleAdapter(provider string) string { return googleAdapters[provider] }

type ProjectQuota struct {
	Project int             `json:"project"`
	Source  string          `json:"source"`
	State   string          `json:"state"`
	ReadAt  time.Time       `json:"read_at"`
	Buckets []ProjectBucket `json:"buckets,omitempty"`
}

type ProjectBucket struct {
	Bucket    string    `json:"bucket"`
	Metric    string    `json:"metric"`
	Window    string    `json:"window"`
	Remaining float64   `json:"remaining"`
	Reset     time.Time `json:"reset_at"`
}

// ProjectAccess binds in-flight observations to a verified login. An
// inventory or proof change invalidates even a response still on the wire.
type ProjectAccess struct {
	login         CredInfo
	authenticated bool
}

func (s *State) VerifyProjects(logins map[string]CredInfo, authenticated map[string]bool) map[string]*ProjectAccess {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := map[string]*ProjectAccess{}
	for project, login := range logins {
		if login.Disabled || project == "" || project != login.ProjectID || googleAdapters[login.Provider] != BusinessQuota || s.inventory[login.ID] != login {
			continue
		}
		access := s.projectAccess[project]
		if access == nil || access.login != login || access.authenticated != authenticated[project] {
			access = &ProjectAccess{login, authenticated[project]}
		}
		next[project] = access
	}
	for project, prev := range s.projectAccess {
		if next[project] != prev {
			delete(s.projects, project)
		}
	}
	s.projectAccess = next
	return maps.Clone(next)
}

// ObserveProject keeps a result in memory only, while its exact sign-in is held.
func (s *State) ObserveProject(access *ProjectAccess, q ProjectQuota) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if access == nil || s.projectAccess[access.login.ProjectID] != access {
		return
	}
	login := access.login
	if s.projects == nil {
		s.projects = make(map[string]ProjectQuota)
	}
	q.Project = s.projects[login.ProjectID].Project
	if q.Project == 0 {
		s.projectNumber++
		q.Project = s.projectNumber
	}
	q.Source = BusinessQuota
	s.projects[login.ProjectID] = q
}

// observedLocked is each observed provider the proxy holds a sign-in of, from its inventory and
// registry with any management-only readings. Nil before an inventory was read.
func (s *State) observedLocked() map[string]*ObservedProvider {
	if s.inventory == nil {
		return nil
	}
	out := map[string]*ObservedProvider{}
	projects := map[string]map[string]bool{}
	for id, info := range s.inventory {
		provider := info.Provider
		if !Observed(provider) {
			continue
		}
		o := out[provider]
		if o == nil {
			o = &ObservedProvider{}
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
		if googleAdapters[provider] != BusinessQuota {
			continue
		}
		now := s.now()
		for _, entry := range s.projects {
			q := entry
			q.Buckets = slices.Clone(q.Buckets)
			if len(q.Buckets) > 0 && (now.Before(q.ReadAt) || now.Sub(q.ReadAt) >= 5*time.Minute) {
				q.State, q.Buckets = "stale", nil
			} else {
				q.Buckets = slices.DeleteFunc(q.Buckets, func(b ProjectBucket) bool { return !now.Before(b.Reset) })
				if len(q.Buckets) != len(entry.Buckets) {
					q.State = "partial"
					if len(q.Buckets) == 0 {
						q.State = "stale"
					}
				}
			}
			o.Quota = append(o.Quota, q)
		}
		slices.SortFunc(o.Quota, func(a, b ProjectQuota) int { return a.Project - b.Project })
	}
	return out
}

// HeldObserved are the enabled sign-ins the proxy holds of every observed provider, by id.
func (s *State) HeldObserved() []CredInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []CredInfo
	for _, info := range s.inventory {
		if Observed(info.Provider) && !info.Disabled {
			out = append(out, info)
		}
	}
	slices.SortFunc(out, func(a, b CredInfo) int { return strings.Compare(a.ID, b.ID) })
	return out
}

// ObservedHeld is the host's listing of a sign-in of an observed provider the proxy holds now.
func (s *State) ObservedHeld(id string) (CredInfo, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	info, ok := s.inventory[id]
	return info, ok && Observed(info.Provider)
}
