package main

import (
	"os/exec"
	"runtime"
	"testing"
)

// tempHome gives the test a home of its own.
func tempHome(t *testing.T) { t.Helper(); setHome(t, t.TempDir()) }

// setHome names the user's folder as each system does.
func setHome(t *testing.T, home string) {
	t.Helper()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home) // Windows
}

// need skips a test where a tool is missing: on Windows Python is python, and python3 often only
// opens the Microsoft Store.
func need(t *testing.T, tools ...string) {
	t.Helper()
	for _, tool := range tools {
		if tool == "python3" {
			tool = python()
		}
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " is not installed")
		}
	}
}

func python() string {
	if runtime.GOOS == "windows" {
		return "python"
	}
	return "python3"
}
