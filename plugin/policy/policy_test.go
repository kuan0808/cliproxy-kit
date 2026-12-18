package policy_test

import (
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
)

func TestCanonicalRevision(t *testing.T) {
	// Independent SHA-256 fixture. U+10000 precedes U+E000 in UTF-16 order.
	for _, input := range []string{
		`policy: {version: 1, context_lengths: {"\uE000": 3, gpt: 4, "a<>&": 2, "\U00010000": 1}, min_five_hour_left_percent: 25.01}`,
		`policy:
  context_lengths: {"GPT(high)": 4, "\U00010000": 1, "\uE000": 3, "a<>&": 2}
  recovery: {first_rest_minutes: 5}
  min_five_hour_left_percent: 2501e-2
  version: 1
idle_poll_minutes: 90`,
	} {
		got, err := policy.Read([]byte(input))
		if err != nil || got.Revision.Digest != "f337cee1770574d417d475e6b2e27d2412af2ff3287fe2e62511399fb0c7b492" || got.Revision.ContextLengths["gpt"] != 4 {
			t.Fatalf("%+v %v", got, err)
		}
	}
}

func TestRejectedSettingsOnlyIgnoreFieldsBesidePolicy(t *testing.T) {
	const duplicate = "idle_poll_minutes: 90\nidle_poll_minutes: 91\n"
	for _, tc := range []struct {
		doc     string
		present bool
		ignored []string
	}{
		{duplicate, false, nil},
		{duplicate + "fallback_map: {}\npolicy: {version: 1}", true, []string{"fallback_map", "idle_poll_minutes"}},
	} {
		got, problem := policy.Read([]byte(tc.doc))
		if problem == nil || problem.Code != "duplicate_key" || got.Status.Present != tc.present ||
			!reflect.DeepEqual(got.Status.IgnoredFields, tc.ignored) {
			t.Errorf("%q: got %+v, %v, want duplicate_key, present=%t, ignored=%v", tc.doc, got.Status, problem, tc.present, tc.ignored)
		}
	}
}

func TestPolicyFileChecks(t *testing.T) {
	for _, tc := range []struct{ doc, code string }{
		{"policy: null", "expected_object"}, {"policy: {}", "required"}, {"policy: {version: 2}", "unsupported_version"},
		{"policy: {version: '1'}", "expected_number"},
		{"policy: {version: 1}\npolicy: {}", "duplicate_key"},
		{"policy: {version: 1, version: 1}", "duplicate_key"},
		{"policy: {version: 1, recovery: {secret: value}}", "unknown_field"},
		{"policy: {version: 1, recovery: null}", "expected_object"},
		{"policy: {version: 1, idle_poll_minutes: 0}", "out_of_range"},
		{"policy: {version: 1, idle_poll_minutes: 61}", "out_of_range"},
		{"policy: {version: 1, idle_poll_minutes: 1.1}", "expected_integer"},
		{"policy: {version: 1, min_five_hour_left_percent: .nan}", "expected_number"},
		{"policy: {version: 1, min_five_hour_left_percent: .Inf}", "expected_number"},
		{"policy: {version: 1, min_five_hour_left_percent: 1.00000000000000001}", "precision"},
		{"policy: {version: 1, min_five_hour_left_percent: 100}", "out_of_range"},
		{"policy: {version: 1, min_five_hour_left_percent: 0}", "out_of_range"},
		{"policy: {version: 1, context_lengths: {M: 2, 'm[1m]': 3}}", "duplicate_key"},
		{"policy: {version: 1, context_lengths: {m: 2147483648}}", "out_of_range"},
		{"policy: {version: 1, context_lengths: {m: true}}", "expected_number"},
		{"policy: {version: 1, fallback_map: {'claude:M*': [], 'claude:m*': []}}", "duplicate_key"},
		{"policy: {version: 1, fallback_map: {'claude:m': [{provider: claude, model: N, mode: auto}, {provider: claude, model: 'n(high)', mode: auto}]}}", "duplicate_target"},
		{"policy: {version: 1, fallback_map: {'claude:m': [{provider: codex, model: N, mode: auto}]}}", "cross_provider_auto"},
		{"policy: {version: 1, fallback_map: {'claude:m': [{provider: claude, model: M, mode: auto}]}}", "self_replacement"},
		{"policy: {version: 1, fallback_map: {'claude:m': [{provider: claude, model: N, mode: auto}]}}", "unsupported"},
		{"policy: {version: 1, account_order: {claude: {by: listed, accounts: []}}}", "invalid_order"},
		{"policy: {version: 1, switching: {return_after_idle_hours: 0}}", "unsupported"},
		{"policy: {version: 1, recovery: {retry_window_seconds: -1}}", "out_of_range"},
		{"policy: {version: 1, recovery: {retry_window_seconds: 11}}", "out_of_range"},
		{"policy: {version: 1, recovery: {rest_window_minutes: 0}}", "out_of_range"},
		{"policy: {version: 1, recovery: {first_rest_minutes: 61}}", "out_of_range"},
		{"policy: {version: 1, recovery: {max_rest_minutes: 61}}", "out_of_range"},
		{"policy: {version: 1, recovery: {retry_window_seconds: 2.5}}", "expected_integer"},
		{"policy: {version: 1, transfer: {mode: off, remind_below_percent: 10}}", "incompatible_mode"},
		{"policy: {version: 1, transfer: {remind_below_percent: 10}}", "unsupported"},
		{"policy: {version: 1, recovery: {first_rest_minutes: 40, max_rest_minutes: 20}}", "above_max_rest"},
		{"policy: [", "invalid_document"},
		{"policy: {version: 1}\n---\n{}", "invalid_document"},
		{strings.Repeat(" ", policy.MaxBytes+1), "too_large"},
		{"policy: {version: 1, context_lengths: {" + manyNames() + "}}", "too_many_keys"},
	} {
		got, err := policy.Read([]byte(tc.doc))
		if err == nil || err.Code != tc.code || got.Revision.Digest != "" || strings.Contains(err.Error(), "secret") {
			t.Errorf("%.120s: %v, want %s", tc.doc, err, tc.code)
		}
	}
}

func manyNames() string {
	var names []string
	for i := range 257 {
		names = append(names, fmt.Sprintf("m%d: 1", i))
	}
	return strings.Join(names, ", ")
}

func TestShippedFiles(t *testing.T) {
	for _, file := range []string{"default.yaml", "example.yaml"} {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		got, problem := policy.Read(data)
		if file == "default.yaml" {
			if problem != nil || !reflect.DeepEqual(got.Revision, policy.Defaults()) {
				t.Fatalf("defaults %+v %v", got, problem)
			}
		} else if problem == nil || problem.Code != "unsupported" || got.Status.Digest != "" {
			t.Fatalf("example %+v %v", got, problem)
		}
	}
}

func TestPolicyBoundariesAndExplicitOverrides(t *testing.T) {
	for _, fields := range []string{
		"idle_poll_minutes: 1, min_five_hour_left_percent: 0.01, context_lengths: {m: 1}",
		"idle_poll_minutes: 60, min_five_hour_left_percent: 99.99, context_lengths: {m: 2147483647}",
		"transfer: {remind_below_percent: 0}, switching: {}, fallback_map: {}",
		"recovery: {retry_window_seconds: 0, rest_window_minutes: 1, first_rest_minutes: 1, max_rest_minutes: 1}",
		"recovery: {retry_window_seconds: 10, rest_window_minutes: 60, first_rest_minutes: 60, max_rest_minutes: 60}",
	} {
		if _, err := policy.Read([]byte("policy: {version: 1, " + fields + "}")); err != nil {
			t.Fatal(fields, err)
		}
	}
	// An explicit rule without targets must not collapse into the empty map.
	if _, err := policy.Read([]byte("policy: {version: 1, fallback_map: {'claude:m': []}}")); err == nil || err.Code != "unsupported" {
		t.Fatal(err)
	}
	// Zero is a value of its own, not a missing one: it turns the retry off.
	got, err := policy.Read([]byte("policy: {version: 1, recovery: {retry_window_seconds: 0}}"))
	if err != nil || got.Revision.Recovery != (policy.Recovery{RetryWindowSeconds: 0, RestWindowMinutes: 15, FirstRestMinutes: 5, MaxRestMinutes: 60}) ||
		got.Revision.Digest == policy.Defaults().Digest {
		t.Fatal(got.Revision, err)
	}
}
