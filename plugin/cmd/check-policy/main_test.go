package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestOfflineCheck(t *testing.T) {
	for _, tc := range []struct {
		input, want string
		valid       bool
	}{
		{"policy: {version: 1}", "af019a3d32314160a5e1d3cc0d44c0556f85a9849a728c6cd907783083277fa2", true},
		{"policy: {version: 1, idle_poll_minutes: 15, idle_poll_minutes: 20}", "duplicate_key", false},
		{"plugins: {configs: {quota-pilot: {policy: null}}}", "required", false},
		{"policy: {version: 1, secret_key: secret_value}", "unknown_field", false},
	} {
		var out bytes.Buffer
		ok := check(strings.NewReader(tc.input), &out)
		if ok != tc.valid || !strings.Contains(out.String(), tc.want) || strings.Contains(out.String(), "secret") {
			t.Fatal(ok, out.String())
		}
	}
}
