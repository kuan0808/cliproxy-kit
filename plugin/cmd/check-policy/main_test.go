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
		{"policy: {version: 1, claude_extra_usage: []}", "af019a3d32314160a5e1d3cc0d44c0556f85a9849a728c6cd907783083277fa2", true},
		{"policy: {version: 1, claude_extra_usage: [{account_reference: acc_SyntheticPayer, model: 'claude-opus-5-5[1m]', mode: standard, payer_scope: sel-0123456789abcdef01234567}]}", "policy.claude_extra_usage[0].model: invalid_name", false},
		{"policy: {version: 1, idle_poll_minutes: 15, idle_poll_minutes: 20}", "duplicate_key", false},
		{"plugins: {configs: {quota-pilot: {policy: null}}}", "required", false},
		{"policy: {version: 1, secret_key: secret_value}", "unknown_field", false},
		// Every bad field, one a line.
		{"policy: {version: 1, min_five_hour_left_percent: 0, idle_poll_minutes: 90}",
			"policy.min_five_hour_left_percent: out_of_range\npolicy.idle_poll_minutes: out_of_range\n", false},
	} {
		var out bytes.Buffer
		ok := check(strings.NewReader(tc.input), &out)
		if ok != tc.valid || !strings.Contains(out.String(), tc.want) || strings.Contains(out.String(), "secret") {
			t.Fatal(ok, out.String())
		}
	}
}
