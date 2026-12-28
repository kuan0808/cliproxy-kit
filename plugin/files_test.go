package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// What differs between systems in the files the plugin keeps and the folders it reads.

func TestATornAppendIsCutBack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "2026-01.jsonl")
	if err := appendFile(path, []byte("{\"whole\":1}\n"), true); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	info, _ := f.Stat()
	if _, err := f.WriteString(`{"torn`); err != nil {
		t.Fatal(err)
	}
	if err := cutBack(f, info.Size()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("{\"next\":2}\n"); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(path); string(raw) != "{\"whole\":1}\n{\"next\":2}\n" {
		t.Fatalf("the file holds %q", raw)
	}
}

// Two proxies of one user share the data folder. A file the other one replaced is written whole next,
// even one of the same size and time: changes of ours would follow a document that is gone.
func TestAFileAnotherProcessReplacedIsWrittenWhole(t *testing.T) {
	path := filepath.Join(t.TempDir(), "kept.json")
	f := &keptFile{path: func() string { return path }}
	doc := madeUp(50)
	store(t, f, doc)
	info, _ := os.Stat(path)
	other := path + ".other"
	body, _ := os.ReadFile(path)
	body[len(body)-3] ^= 1
	if os.WriteFile(other, body, 0o600) != nil || os.Chtimes(other, info.ModTime(), info.ModTime()) != nil || os.Rename(other, path) != nil {
		t.Fatal("cannot replace the file")
	}
	if now, _ := os.Stat(path); now.Size() != info.Size() || !now.ModTime().Equal(info.ModTime()) {
		t.Fatalf("the fixture shows its change: %v %v", now, info)
	}
	if f.asLeft() {
		t.Fatal("the other process's file was taken for ours")
	}
	doc["mine"] = map[string]any{"at": 1.0}
	store(t, f, doc)
	if size(path+changesSuffix) != -1 {
		t.Error("changes follow a file they were not made from")
	}
}

// A folder in no repository is its own project, however far up nothing is found: the walk ends at the
// top on every system.
func TestAFolderInNoRepositoryIsItsOwnProject(t *testing.T) {
	home := t.TempDir()
	setHome(t, home)
	plain := filepath.Join(home, "Notes and drafts", "2026")
	app := filepath.Join(home, "dev", "web-app")
	for _, dir := range []string{plain, filepath.Join(app, ".git"), filepath.Join(app, "src", "ui")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	worktree := filepath.Join(home, "trees", "fix-1")
	gitdir := filepath.Join(app, ".git", "worktrees", "fix-1")
	if os.MkdirAll(worktree, 0o700) != nil || os.MkdirAll(gitdir, 0o700) != nil ||
		os.WriteFile(filepath.Join(worktree, ".git"), []byte("gitdir: "+filepath.ToSlash(gitdir)+"\n"), 0o600) != nil ||
		os.WriteFile(filepath.Join(gitdir, "commondir"), []byte("../..\n"), 0o600) != nil {
		t.Fatal("cannot make the worktree")
	}
	type place struct {
		root, name string
		repo       bool
	}
	places := map[string]place{
		plain:                           {plain, "2026", false},
		filepath.Join(app, "src", "ui"): {app, "web-app", true},
		worktree:                        {app, "web-app", true},
		home:                            {home, "~", false},
	}
	if runtime.GOOS != "windows" { // where no folder's name ends so but a drive's
		notes := filepath.Join(app, "drafts:", "notes")
		if err := os.MkdirAll(notes, 0o700); err != nil {
			t.Fatal(err)
		}
		places[notes] = place{app, "web-app", true}
	}
	for cwd, want := range places {
		done := make(chan struct{})
		go func() {
			defer close(done)
			said := cleanPath(cwd) // as a client names it: on Windows with backslashes
			if !onThisMachine(said) {
				t.Errorf("%s is not looked up here", said)
			}
			root, repo, here := folderRoot(said)
			if root != slashed(want.root) || repo != want.repo || !here || projectName(root) != want.name {
				t.Errorf("%s = %q, %v, %v, named %q; want %+v", said, root, repo, here, projectName(root), want)
			}
		}()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatalf("looking up %s does not end", cwd)
		}
	}
}

// Folders of a Windows computer, whichever system the proxy runs on.
func TestProjectsInWindowsFolders(t *testing.T) {
	for said, want := range map[string]string{
		`c:\Users\me\app`:     "C:/Users/me/app",
		`C:/Users/me/app`:     "C:/Users/me/app",
		`\\server\share\app`:  "//server/share/app",
		`C:relative`:          "",
		`Users\me\app`:        "",
		"C:\\Users\\me\x00\\": "",
	} {
		if got := cleanPath(said); got != want {
			t.Errorf("cleanPath(%q) = %q, want %q", said, got, want)
		}
	}
	refs := mergeProjects(map[string]sessionInfo{
		"one":    {Project: "app", Path: "C:/work/one/app", Repo: true},
		"two":    {Project: "app", Path: "D:/work/two/app", Repo: true},
		"docs":   {Project: "docs", Path: "C:/work/one/app/docs"},
		"atHome": {Project: "notes", Path: "C:/Users/me/notes"},
		"home":   {Project: "~", Path: "C:/Users/me"},
		"drive":  {Project: "tools", Path: "C:/tools"},
	}, "C:/Users/me")
	for id, want := range map[string]string{"one": "one/app", "two": "two/app", "docs": "app/docs", "atHome": "notes", "home": "~", "drive": "tools"} {
		if refs[id].Name != want {
			t.Errorf("%s is shown as %q, want %q", id, refs[id].Name, want)
		}
	}
}
