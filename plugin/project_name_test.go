package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

// A tool that keeps its own copy of a repository as a bare repository in a folder named by a hash,
// with its worktrees beside it, and a person's clone of the same remote. Made-up names only.
const (
	widgetRemote = "github.com/owner/widget-kit"
	widgetHash   = "3fa9c2d81b07"
)

// namedReport is each session's project as the usage report and the session view name it, read
// back from the log after the band and the folders said where the sessions ran.
func namedReport(t *testing.T, sessions map[string]namedSession) (table, detail map[string]string) {
	t.Helper()
	resetNamed()
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	t.Cleanup(func() { state = saved })
	state = core.New(newBootID(), nil)
	state.UpdateInventory([]core.CredInfo{{ID: "claude-stand-in", Provider: "claude", Email: "dana@example.com"}})
	now := time.Now()
	used := 0.1
	lines := []core.LogEntry{{T: now.Add(-3 * time.Hour).UnixMilli(), Account: "claude-stand-in", Provider: "claude", Poll: true, Used7d: &used,
		Reset7: now.Add(4 * 24 * time.Hour).UnixMilli()}}
	ids := make([]string, 0, len(sessions))
	for id := range sessions {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for i, id := range ids {
		noteSession(id, sessions[id], now)
		lines = append(lines, core.LogEntry{T: now.Add(time.Duration(i-30) * time.Minute).UnixMilli(), Account: "claude-stand-in", Provider: "claude",
			Session: id, Model: "claude-opus-5-5", Output: 100})
	}
	appendLines(lines)
	resetLogIndex()
	read := func(fn func(url.Values) ([]byte, error), q url.Values) map[string]any {
		raw, err := fn(q)
		if err != nil {
			t.Fatal(err)
		}
		var envelope struct{ Result struct{ Body []byte } }
		var doc map[string]any
		if json.Unmarshal(raw, &envelope) != nil || json.Unmarshal(envelope.Result.Body, &doc) != nil {
			t.Fatalf("unreadable: %s", raw)
		}
		return doc
	}
	table, detail = map[string]string{}, map[string]string{}
	for _, p := range read(usageResponse, url.Values{"tz": {"UTC"}})["projects"].([]any) {
		for _, s := range p.(map[string]any)["sessions"].([]any) {
			table[s.(map[string]any)["id"].(string)] = p.(map[string]any)["name"].(string)
		}
	}
	for _, id := range ids {
		detail[id], _ = read(usageSessionResponse, url.Values{"id": {id}, "tz": {"UTC"}})["project"].(string)
	}
	return table, detail
}

// toolCopy makes the tool's bare repository and one worktree of it under root, and a person's
// clone of the same remote; it returns the worktree, the folder the bare repository is placed by
// and the clone.
func toolCopy(t *testing.T, root string) (worktree, bare, clone string) {
	t.Helper()
	gitdir := filepath.Join(root, ".tool", "repos", widgetHash+".git")
	worktree = filepath.Join(root, ".tool", "worktrees", widgetHash, "run-1")
	clone = filepath.Join(root, "dev", "widget-kit")
	for _, d := range []string{filepath.Join(gitdir, "worktrees", "run-1"), worktree, filepath.Join(clone, ".git")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	os.WriteFile(filepath.Join(gitdir, "worktrees", "run-1", "commondir"), []byte("../..\n"), 0o600)
	os.WriteFile(filepath.Join(worktree, ".git"), []byte("gitdir: "+filepath.Join(gitdir, "worktrees", "run-1")+"\n"), 0o600)
	return cleanPath(worktree), cleanPath(strings.TrimSuffix(gitdir, ".git")), cleanPath(clone) // as a band names them
}

// A repository known by its remote is shown by its remote's name, whichever of its folders, here
// or on another device, the report shows it by: a tool's copy in a folder named by a hash is the
// repository a person recognises, alone and beside the person's clone, in the table and the
// session view.
func TestARepositoryKnownByItsRemoteIsShownByItsName(t *testing.T) {
	home := t.TempDir()
	setHome(t, home)
	saved := lookupAddr
	lookupAddr = func(context.Context, string, string) ([]string, error) { return nil, fmt.Errorf("no name") }
	t.Cleanup(func() { lookupAddr = saved })
	worktree, bare, clone := toolCopy(t, home)
	far := "/home/me/.tool/repos/" + widgetHash
	laptop := namedSession{Remote: true, Addr: "192.0.2.9", Device: "laptop"}
	on := func(s namedSession, where namedSession) namedSession {
		s.Remote, s.Addr, s.Device = where.Remote, where.Addr, where.Device
		return s
	}
	// The band in the tool's worktree names the repository root and its remote; a run there with
	// no band is placed by its folder, and joins the repository the band named at that folder.
	toolBand := namedSession{Title: "Review round 1", Cwd: worktree, Root: bare, Repo: widgetRemote, Placed: true}
	toolRun := namedSession{Title: "Fix round 1", Cwd: worktree}
	person := namedSession{Title: "Ship it", Cwd: clone, Root: clone, Repo: widgetRemote, Placed: true}
	farBand := on(namedSession{Title: "Review round 2", Cwd: far + "/run-2", Root: far, Repo: widgetRemote, Placed: true}, laptop)
	farClone := on(namedSession{Title: "Ship it there", Cwd: "/home/me/dev/widget-kit", Root: "/home/me/dev/widget-kit", Repo: widgetRemote, Placed: true}, laptop)
	for name, sessions := range map[string]map[string]namedSession{
		"the tool's copy alone, here":                 {"tool-band": toolBand, "tool-run": toolRun},
		"the tool's copy alone, on another device":    {"far-band": farBand},
		"the tool's copy and a clone, here":           {"tool-band": toolBand, "tool-run": toolRun, "person": person},
		"the tool's copy here, a clone elsewhere":     {"tool-band": toolBand, "far-clone": farClone},
		"the tool's copy elsewhere, a clone here":     {"far-band": farBand, "person": person},
		"the tool's copy and a clone, both elsewhere": {"far-band": farBand, "far-clone": farClone},
	} {
		t.Run(name, func(t *testing.T) {
			table, detail := namedReport(t, sessions)
			for id, s := range sessions {
				if table[id] != "widget-kit" {
					t.Errorf("%s: the table shows %q, want widget-kit", id, table[id])
				}
				// The page opens a session under its table row's name; its own answer names the
				// project as the session alone places it, which a run with no band cannot know.
				if s.Repo != "" && detail[id] != "widget-kit" {
					t.Errorf("%s: the session view shows %q, want widget-kit", id, detail[id])
				}
			}
		})
	}
}

// Only a project known by its remote takes the remote's name; every other project keeps its
// folder's. Two repositories of one name stay apart, by their folders where those are named after
// them, else by their remotes.
func TestOnlyARemoteRenamesAProject(t *testing.T) {
	hash := "/Users/me/.tool/repos/" + widgetHash
	for name, c := range map[string]struct {
		infos map[string]sessionInfo
		want  map[string]string
	}{
		"a clone in a folder of another name": {
			map[string]sessionInfo{"s": {Project: "work", Path: "/Users/me/dev/work", Repo: true, Repository: widgetRemote}},
			map[string]string{"s": "widget-kit"},
		},
		"a repository with no remote known": {
			map[string]sessionInfo{"s": {Project: widgetHash, Path: hash, Repo: true}},
			map[string]string{"s": widgetHash},
		},
		"a folder outside any repository": {
			map[string]sessionInfo{"s": {Project: "notes", Path: "/Users/me/notes"}},
			map[string]string{"s": "notes"},
		},
		"a repository with no remote on another device": {
			map[string]sessionInfo{"s": {Project: "app", Path: "/home/me/app", Repo: true, Remote: true, Device: "laptop"}},
			map[string]string{"s": "app"},
		},
		"a companion's name for a repository it gives no remote": {
			map[string]sessionInfo{"s": {Project: "app", Remote: true, named: true}},
			map[string]string{"s": "app"},
		},
		"two owners' repositories of one name, in folders named after them": {
			map[string]sessionInfo{
				"a": {Project: "widget-kit", Path: "/Users/me/dev/widget-kit", Repo: true, Repository: widgetRemote},
				"b": {Project: "widget-kit", Path: "/Users/me/forks/widget-kit", Repo: true, Repository: "github.com/other/widget-kit"},
			},
			map[string]string{"a": "dev/widget-kit", "b": "forks/widget-kit"},
		},
		"two owners' repositories of one name, one in a folder named by a hash": {
			map[string]sessionInfo{
				"a": {Project: widgetHash, Path: hash, Repo: true, Repository: widgetRemote},
				"b": {Project: "widget-kit", Path: "/Users/me/forks/widget-kit", Repo: true, Repository: "github.com/other/widget-kit"},
			},
			map[string]string{"a": widgetRemote, "b": "forks/widget-kit"},
		},
		"two owners' copies of one name, both in folders named by a hash": {
			map[string]sessionInfo{
				"a": {Project: widgetHash, Path: hash, Repo: true, Repository: widgetRemote},
				"b": {Project: "9e1d0c4b7a26", Path: "/Users/me/.tool/repos/9e1d0c4b7a26", Repo: true, Repository: "github.com/other/widget-kit"},
			},
			map[string]string{"a": widgetRemote, "b": "github.com/other/widget-kit"},
		},
	} {
		refs := mergeProjects(c.infos, "/Users/me")
		for id, want := range c.want {
			if refs[id].Name != want {
				t.Errorf("%s: %s is shown as %q, want %q", name, id, refs[id].Name, want)
			}
		}
	}
}
