package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"golang.org/x/sys/windows"
)

// holdOpen opens a file as a program that shares it with nobody who would replace it.
func holdOpen(t *testing.T, path string) (release func()) {
	t.Helper()
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	return func() { _ = syscall.CloseHandle(h) }
}

// A virus scanner, a backup or the search index opens a file for a moment: a save waits for it. One
// that keeps it open fails the save, which leaves what was there and nothing beside it.
func TestAFileAnotherProgramHasOpenIsReplacedOnceItIsClosed(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	if err := writeAtomic(path, []byte("one")); err != nil {
		t.Fatal(err)
	}
	release := holdOpen(t, path)
	go func() { time.Sleep(300 * time.Millisecond); release() }()
	if err := writeAtomic(path, []byte("two")); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(path); string(raw) != "two" {
		t.Fatalf("the file holds %q", raw)
	}
	defer holdOpen(t, path)()
	if err := writeAtomic(path, []byte("three")); err == nil {
		t.Fatal("a file held open was replaced")
	}
	if raw, _ := os.ReadFile(path); string(raw) != "two" {
		t.Fatalf("after a refused save the file holds %q", raw)
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("a refused save left its copy: %v", err)
	}
}

// Only this computer's drives are looked up: another system's path, as a session in WSL names it, is
// not a folder of this drive, and a share would be asked over the network.
func TestOnlyFoldersOfThisComputerAreLookedUp(t *testing.T) {
	for folder, want := range map[string]bool{
		slashed(t.TempDir()): true, "C:/": true, "/home/me/app": false, "//server/share/app": false, "": false,
	} {
		if onThisMachine(folder) != want {
			t.Errorf("onThisMachine(%q) = %v", folder, !want)
		}
	}
}

// A worktree here can have its repository on a share. Its .git file is read, and nothing over there: it
// is placed by the path it names.
func TestAWorktreesRepositoryOnAShareIsNotLookedUp(t *testing.T) {
	root := t.TempDir()
	app, tree := filepath.Join(root, "web-app"), filepath.Join(root, "fix-1")
	gitdir := filepath.Join(app, ".git", "worktrees", "fix-1")
	if os.MkdirAll(tree, 0o700) != nil || os.MkdirAll(gitdir, 0o700) != nil ||
		os.WriteFile(filepath.Join(gitdir, "commondir"), []byte("../../../../was-read/.git\n"), 0o600) != nil {
		t.Fatal("cannot make the worktree")
	}
	shared := func(path string) string { return `\\localhost\` + path[:1] + "$" + path[2:] } // this drive, as a share
	if _, err := os.ReadFile(filepath.Join(shared(gitdir), "commondir")); err != nil {
		t.Skipf("this drive is not shared: %v", err)
	}
	for named, want := range map[string]string{
		gitdir:                           slashed(filepath.Join(root, "was-read")),
		shared(gitdir):                   slashed(shared(app)),
		filepath.ToSlash(shared(gitdir)): slashed(shared(app)),
	} {
		if err := os.WriteFile(filepath.Join(tree, ".git"), []byte("gitdir: "+named+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got, repo := gitRoot(slashed(tree)); got != want || !repo {
			t.Errorf("a worktree of %s is placed in %q, %v; want %q", named, got, repo, want)
		}
	}
}

// allow gives a folder's access list more, as icacls writes it.
func allow(t *testing.T, folder string, args ...string) {
	t.Helper()
	icacls := filepath.Join(os.Getenv("SYSTEMROOT"), "System32", "icacls.exe")
	if out, err := exec.Command(icacls, append([]string{folder}, args...)...).CombinedOutput(); err != nil {
		t.Fatalf("icacls %s %v: %v %s", folder, args, err, out)
	}
}

// guestsMayRead tells whether Windows' list of a file or folder names the guests (BG in its notation).
func guestsMayRead(t *testing.T, path string) bool {
	t.Helper()
	list, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Contains(list.String(), ";BG)")
}

const guests = "*S-1-5-32-546"

// Every file the plugin writes is closed to a user whom the folder above lets in, in a new folder and in
// one an earlier version left, whose files are then closed too. The folder above stays as it was.
func TestTheDataFolderIsClosedToOthersThoughTheFolderAboveIsNot(t *testing.T) {
	for _, earlier := range []bool{false, true} {
		home := t.TempDir()
		setHome(t, home)
		above := filepath.Join(home, ".cache")
		data := filepath.Join(above, "cliproxy-kit")
		if err := os.Mkdir(above, 0o700); err != nil {
			t.Fatal(err)
		}
		allow(t, above, "/grant", guests+":(OI)(CI)R")
		var left []string
		if earlier {
			left = []string{data, filepath.Join(data, "usage"), filepath.Join(data, "usage", "2026-01.jsonl")}
			if os.MkdirAll(left[1], 0o700) != nil || os.WriteFile(left[2], []byte("{}\n"), 0o600) != nil || !guestsMayRead(t, left[2]) {
				t.Fatal("cannot leave the folder of an earlier version")
			}
		}
		if earlier {
			// Explicit grants and protected children survive a change to the parent's ACL.
			allow(t, left[1], "/inheritance:d", "/grant", guests+":(OI)(CI)R")
			for _, path := range []string{"state.json", "state.json.changes", "usage/sessions.json", "usage/sessions.json.changes"} {
				file := filepath.Join(data, path)
				if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
					t.Fatal(err)
				}
				left = append(left, file)
			}
			for _, file := range left[2:] {
				allow(t, file, "/inheritance:d", "/grant", guests+":R")
				if !guestsMayRead(t, file) {
					t.Fatalf("missing grant on %s", file)
				}
			}
		}
		if kitDir() != data {
			t.Fatalf("the data folder is %s", kitDir())
		}
		for _, path := range append(left, data) {
			if guestsMayRead(t, path) {
				t.Errorf("earlier folder %v: others may read %s", earlier, path)
			}
		}
		if err := writeAtomic(statePath(), []byte("{}")); err != nil {
			t.Fatal(err)
		}
		if err := writeAtomic(statePath()+changesSuffix, []byte("{}")); err != nil {
			t.Fatal(err)
		}
		if lost := appendLines([]core.LogEntry{{T: time.Now().UnixMilli(), Account: "made-up", Provider: "claude"}}); len(lost) > 0 {
			t.Fatal("the usage log was not written")
		}
		var seen []string
		err := filepath.WalkDir(data, func(path string, _ os.DirEntry, err error) error {
			if err == nil && guestsMayRead(t, path) {
				t.Errorf("earlier folder %v: others may read %s", earlier, path)
			}
			seen = append(seen, filepath.Ext(path))
			return err
		})
		if err != nil || !slices.Contains(seen, ".json") || !slices.Contains(seen, ".jsonl") || !slices.Contains(seen, changesSuffix) {
			t.Fatalf("the folder holds %v, %v", seen, err)
		}
		if !guestsMayRead(t, above) {
			t.Error("the folder above was changed")
		}
		if got := state.Build().LastError; strings.HasPrefix(got, kitDirOpen) {
			t.Errorf("the plugin says %q", got)
		}
	}
}

// A folder whose list the user may not change is used as it is, and the plugin says so.
func TestADataFolderThatCannotBeClosedIsUsedAndSaidSo(t *testing.T) {
	home := t.TempDir()
	setHome(t, home)
	data := filepath.Join(home, ".cache", "cliproxy-kit")
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	allow(t, data, "/inheritance:r", "/grant:r", "*S-1-3-4:(OI)(CI)M") // its owner may write in it, and not change the list
	t.Cleanup(func() { state.ClearError(kitDirOpen) })
	if err := writeAtomic(statePath(), []byte("{}")); err != nil {
		t.Fatal(err)
	}
	if got := state.Build().LastError; !strings.HasPrefix(got, kitDirOpen) {
		t.Errorf("the plugin says %q", got)
	}
}
