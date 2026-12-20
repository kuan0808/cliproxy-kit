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
		{"policy: {}", "7521a448333072559cdeac0f25b43df9140c4809eb5d8ab9d75f93f4490435dc", true},
		{"policy: {claude_extra_usage: []}", "7521a448333072559cdeac0f25b43df9140c4809eb5d8ab9d75f93f4490435dc", true},
		{"policy: {claude_extra_usage: [{account_reference: acc_SyntheticPayer, model: 'claude-opus-5-5[1m]', mode: standard, payer_scope: sel-0123456789abcdef01234567}]}", "policy.claude_extra_usage[0].model: invalid_name", false},
		{"policy: {idle_poll_minutes: 15, idle_poll_minutes: 20}", "duplicate_key", false},
		{"plugins: {configs: {quota-pilot: {policy: null}}}", "required", false},
		{"policy: {secret_key: secret_value}", "unknown_field", false},
		{"policy: {min_five_hour_left_percent: 0, idle_poll_minutes: 90}",
			"policy.min_five_hour_left_percent: out_of_range\n", false},
	} {
		var out bytes.Buffer
		ok := check(strings.NewReader(tc.input), &out)
		if ok != tc.valid || !strings.Contains(out.String(), tc.want) || strings.Contains(out.String(), "secret") ||
			!tc.valid && strings.Count(out.String(), "\n") != 1 {
			t.Fatal(ok, out.String())
		}
	}
}
