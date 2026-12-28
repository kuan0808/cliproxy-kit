package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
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
