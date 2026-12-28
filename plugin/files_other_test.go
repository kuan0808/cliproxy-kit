//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A failed append is undone in the file it went to, also when another file has its name by then.
func TestATornAppendIsCutBackInTheFileItWentTo(t *testing.T) {
	path := filepath.Join(t.TempDir(), "2026-01.jsonl")
	const whole, torn, theirs = "{\"whole\":1}\n", `{"torn`, "{\"another file\":\"of that name\"}\n"
	if err := os.WriteFile(path, []byte(whole), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(torn); err != nil {
		t.Fatal(err)
	}
	if os.Rename(path, path+".moved") != nil || os.WriteFile(path, []byte(theirs), 0o600) != nil {
		t.Fatal("cannot replace the file")
	}
	if err := cutBack(f, int64(len(whole))); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{path + ".moved": whole, path: theirs} {
		if raw, _ := os.ReadFile(name); string(raw) != want {
			t.Errorf("%s holds %q, want %q", filepath.Base(name), raw, want)
		}
	}
}
