package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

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

func usersMayRead(t *testing.T, path string) bool {
	t.Helper()
	list, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Contains(list.String(), ";BU)")
}

func TestTheDataFolderIsClosedToOthersThoughTheFolderAboveIsNot(t *testing.T) {
	home := t.TempDir()
	setHome(t, home)
	above := filepath.Join(home, ".cache")
	data := filepath.Join(above, "cliproxy-kit")
	if err := os.Mkdir(above, 0o700); err != nil {
		t.Fatal(err)
	}
	allow(t, above, "/grant", "*S-1-5-32-545:(OI)(CI)R")
	usage := filepath.Join(data, "usage")
	if err := os.MkdirAll(usage, 0o700); err != nil {
		t.Fatal(err)
	}
	before := filepath.Join(usage, "2026-01.jsonl")
	if err := os.WriteFile(before, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !usersMayRead(t, before) {
		t.Fatal("the existing file did not inherit read access for Users")
	}
	after := statePath()
	if err := writeAtomic(after, []byte("{}")); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{data, usage, before, after} {
		if usersMayRead(t, path) {
			t.Errorf("Users still have access to %s", path)
		}
	}
	if !usersMayRead(t, above) {
		t.Error("the folder above was changed")
	}
	if got := state.Build().LastError; strings.HasPrefix(got, kitDirOpen) {
		t.Errorf("the plugin says %q", got)
	}
}

// ownerMayOnlyWrite leaves a folder one rule: its owner may write in it and not change its access list.
// An administrator's rules go, and so does the right to change any list whatever it says, which a
// program started from Git Bash has switched on.
func ownerMayOnlyWrite(t *testing.T, folder string) {
	t.Helper()
	only, err := windows.SecurityDescriptorFromString("D:P(A;OICI;0x1301bf;;;OW)")
	if err != nil {
		t.Fatal(err)
	}
	list, _, err := only.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(folder, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, list, nil); err != nil {
		t.Fatal(err)
	}
	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ADJUST_PRIVILEGES|windows.TOKEN_QUERY, &token); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { token.Close() })
	off := windows.Tokenprivileges{PrivilegeCount: 1}
	if err := windows.LookupPrivilegeValue(nil, windows.StringToUTF16Ptr("SeRestorePrivilege"), &off.Privileges[0].Luid); err != nil {
		t.Fatal(err)
	}
	var before windows.Tokenprivileges
	var size uint32
	if err := windows.AdjustTokenPrivileges(token, false, &off, uint32(unsafe.Sizeof(before)), &before, &size); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if before.PrivilegeCount == 0 { // nothing was switched off
			return
		}
		if err := windows.AdjustTokenPrivileges(token, false, &before, 0, nil, nil); err != nil {
			t.Error(err)
		}
	})
}

// A folder whose list the user may not change is used as it is, and the plugin says so.
func TestADataFolderThatCannotBeClosedIsUsedAndSaidSo(t *testing.T) {
	saved := state
	now := time.Now()
	state = core.New("folder", func() time.Time { return now })
	defer func() { state = saved }()
	home := t.TempDir()
	setHome(t, home)
	data := filepath.Join(home, ".cache", "cliproxy-kit")
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	ownerMayOnlyWrite(t, data)
	if err := writeAtomic(statePath(), []byte("{}")); err != nil {
		t.Fatal(err)
	}
	first := state.Build()
	if !strings.HasPrefix(first.LastError, kitDirOpen) || !first.LastErrorAt.Equal(now) {
		t.Fatalf("folder warning = %q at %v", first.LastError, first.LastErrorAt)
	}
	state.TakeDirty()
	now = now.Add(time.Second)
	statePath()
	if state.TakeDirty() {
		t.Error("a repeated state path lookup scheduled another save")
	}
	state.NoteError("usage log: unavailable")
	state.TakeDirty()
	namedPath()
	if got := state.Build().LastError; got != "usage log: unavailable" || state.TakeDirty() {
		t.Errorf("session lookup changed the active error or scheduled a save: %q", got)
	}
	state.ClearError("usage log: ")
	if dir := kitDir(); dir != data {
		t.Fatalf("data folder changed to %q", dir)
	}
	if got := state.Build(); got.LastError != first.LastError || !got.LastErrorAt.Equal(first.LastErrorAt) {
		t.Errorf("expected the original folder warning, got %q at %v", got.LastError, got.LastErrorAt)
	}
}

func TestDataFolderJunctionIsNotUsed(t *testing.T) {
	for _, cached := range []bool{false, true} {
		home := t.TempDir()
		setHome(t, home)
		t.Cleanup(func() { state.SetFolderWarning("") })
		cache := filepath.Join(home, ".cache")
		outside := filepath.Join(cache, "other")
		if err := os.MkdirAll(filepath.Join(outside, "usage"), 0o700); err != nil {
			t.Fatal(err)
		}
		if cached {
			if err := os.Remove(kitDir()); err != nil {
				t.Fatal(err)
			}
		}
		for _, name := range []string{"state.json", "usage/2000-01.jsonl"} {
			if err := os.WriteFile(filepath.Join(outside, name), []byte("private"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		cmd := exec.Command(filepath.Join(os.Getenv("SYSTEMROOT"), "System32", "cmd.exe"),
			"/d", "/c", "mklink", "/J", "cliproxy-kit", "other")
		cmd.Dir = cache
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("create junction: %v %s", err, out)
		}
		if _, err := os.ReadFile(statePath()); err == nil {
			t.Fatal("read state through the junction")
		}
		if err := writeAtomic(statePath(), []byte("{}")); err == nil {
			t.Fatal("wrote state through the junction")
		}
		pruneLog(time.Now())
		if b, err := os.ReadFile(filepath.Join(outside, "usage", "2000-01.jsonl")); err != nil || string(b) != "private" {
			t.Fatalf("pruned outside usage: %v %q", err, b)
		}
	}
}
