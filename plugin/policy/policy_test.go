package policy_test

import (
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	"gopkg.in/yaml.v3"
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
		{"policy: {version: 1, fallback_map: {'claude:M-1': [], 'claude:m-1[1m]': []}}", "duplicate_key"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: claude, model: N-2, mode: auto}, {provider: claude, model: 'n-2(high)', mode: auto}]}}", "duplicate_target"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: codex, model: N-2, mode: auto}]}}", "cross_provider_auto"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: claude, model: M-1, mode: auto}]}}", "self_replacement"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: claude, model: M-1, mode: ask}]}}", "self_replacement"},
		{"policy: {version: 1, fallback_map: {'gemini:m-1': [{provider: gemini, model: n-2, mode: auto}]}}", "unsupported_provider"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: claude, model: claude-opus-latest, mode: auto}]}}", "unqualified_alias"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: codex, model: gpt, mode: ask}]}}", "unqualified_alias"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: claude, model: n-2, mode: auto}], 'claude:n-2': [{provider: claude, model: m-1, mode: auto}]}}", "automatic_cycle"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': [{provider: claude, model: n-2, mode: auto}], 'claude:n*': [{provider: claude, model: o-3, mode: auto}], 'claude:o-3': [{provider: claude, model: m-1, mode: auto}]}}", "automatic_cycle"},
		{"policy: {version: 1, fallback_map: {'claude:*': [{provider: claude, model: claude-opus-5-5, mode: auto}]}}", "automatic_cycle"},
		{"policy: {version: 1, fallback_map: {'claude:a*b': []}}", "invalid_name"},
		{"policy: {version: 1, fallback_map: {'claude:**': []}}", "invalid_name"},
		{"policy: {version: 1, fallback_map: {'claude': []}}", "invalid_name"},
		{"policy: {version: 1, fallback_map: {'claude:m-1': " + manyTargets(9) + "}}", "array_size"},
		{"policy: {version: 1, fallback_map: {" + manySources(257) + "}}", "too_many_keys"},
		{"policy: {version: 1, account_order: {claude: {by: listed, accounts: []}}}", "invalid_order"},
		{"policy: {version: 1, account_order: {gemini: {by: reset_first}}}", "unsupported_provider"},
		{"policy: {version: 1, account_order: {claude: {by: listed, accounts: [acc_B2, acc_B2]}}}", "invalid_order"},
		{"policy: {version: 1, account_order: {claude: {by: listed, accounts: [label-b]}}}", "invalid_order"},
		{"policy: {version: 1, account_order: {claude: {by: most_left, accounts: [acc_B2]}}}", "invalid_order"},
		{"policy: {version: 1, switching: {refill_soon_minutes: 61}}", "out_of_range"},
		{"policy: {version: 1, switching: {move_after_idle_hours: 24}}", "out_of_range"},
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

func manyTargets(n int) string {
	var targets []string
	for i := range n {
		targets = append(targets, fmt.Sprintf("{provider: claude, model: t-%d, mode: auto}", i))
	}
	return "[" + strings.Join(targets, ", ") + "]"
}

func manySources(n int) string {
	var sources []string
	for i := range n {
		sources = append(sources, fmt.Sprintf("'claude:m-%d': []", i))
	}
	return strings.Join(sources, ", ")
}

// A policy with several bad fields names each at its own path, each field's own in the order of
// the document and then the checks across fields, the first being the one a file's rejection
// names; a check across fields skips a field already turned away rather than judge the default
// that stands in for it.
func TestEveryProblemAtOnce(t *testing.T) {
	for _, tc := range []struct{ doc, want string }{
		{"policy: {version: 1, min_five_hour_left_percent: 0, idle_poll_minutes: 90, recovery: {first_rest_minutes: 40, max_rest_minutes: 20}, context_lengths: {m: 0, n: 5}}",
			"policy.min_five_hour_left_percent: out_of_range|policy.idle_poll_minutes: out_of_range|policy.context_lengths[0]: out_of_range|policy.recovery.first_rest_minutes: above_max_rest"},
		{"policy: {version: 1, recovery: {first_rest_minutes: 61, max_rest_minutes: 20}}", "policy.recovery.first_rest_minutes: out_of_range"},
		{"policy: {version: 1, recovery: {first_rest_minutes: 40, max_rest_minutes: x}, switching: {refill_soon_minutes: 1.5, move_after_idle_hours: 24}}",
			"policy.recovery.max_rest_minutes: expected_number|policy.switching.refill_soon_minutes: expected_integer|policy.switching.move_after_idle_hours: out_of_range"},
		{"policy: {version: 1, idle_poll_minutes: null, bogus: 1}", "policy.idle_poll_minutes: expected_number|policy: unknown_field"},
	} {
		var doc yaml.Node
		if err := yaml.Unmarshal([]byte(tc.doc), &doc); err != nil {
			t.Fatal(err)
		}
		rev, problems := policy.Compile(doc.Content[0].Content[1])
		var all []string
		for _, p := range problems {
			all = append(all, p.Error())
		}
		got, problem := policy.Read([]byte(tc.doc))
		if strings.Join(all, "|") != tc.want || rev.Digest != "" || problem == nil ||
			problem.Error() != all[0] || got.Revision.Digest != "" {
			t.Errorf("%s:\n got %v (file names %v)\nwant %s", tc.doc, all, problem, tc.want)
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
			if problem != nil || !reflect.DeepEqual(got.Revision, policy.Defaults()) || got.Revision.Digest != defaultDigest {
				t.Fatalf("defaults %+v %v", got, problem)
			}
		} else if problem != nil || len(got.Revision.FallbackMap) != 3 || got.Revision.Transfer.Mode != "suggest" {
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
		"switching: {refill_soon_minutes: 0, move_after_idle_hours: 0, return_after_idle_hours: 0}",
		"switching: {refill_soon_minutes: 60, move_after_idle_hours: 23, return_after_idle_hours: 23}",
		"account_order: {claude: {by: most_left}, codex: {by: reset_first}}",
		"account_order: {claude: {by: listed, accounts: [acc_B2, acc_A1]}}",
	} {
		if _, err := policy.Read([]byte("policy: {version: 1, " + fields + "}")); err != nil {
			t.Fatal(fields, err)
		}
	}
	// An explicit rule without targets must not collapse into the empty map.
	empty, err := policy.Read([]byte("policy: {version: 1, fallback_map: {'claude:m': []}}"))
	if order, found := empty.Revision.FallbackMap["claude:m"]; err != nil || !found || len(order) != 0 || empty.Revision.Digest == policy.Defaults().Digest {
		t.Fatal(empty.Revision, err)
	}
	// An account order is kept as written: the listed references in their order, each method by name.
	got, err := policy.Read([]byte("policy: {version: 1, account_order: {claude: {by: listed, accounts: [acc_B2, acc_A1]}, codex: {by: most_left}}}"))
	if err != nil || !reflect.DeepEqual(got.Revision.AccountOrder, map[string]policy.Order{
		"claude": {By: "listed", Accounts: []string{"acc_B2", "acc_A1"}}, "codex": {By: "most_left"}}) {
		t.Fatal(got.Revision.AccountOrder, err)
	}
	// Zero is a value of its own, not a missing one: it turns the retry off.
	got, err = policy.Read([]byte("policy: {version: 1, recovery: {retry_window_seconds: 0}}"))
	if err != nil || got.Revision.Recovery != (policy.Recovery{RetryWindowSeconds: 0, RestWindowMinutes: 15, FirstRestMinutes: 5, MaxRestMinutes: 60}) ||
		got.Revision.Digest == policy.Defaults().Digest {
		t.Fatal(got.Revision, err)
	}
}

// The default digest is pinned: adding the payer rule list leaves it, and every policy that does
// not use the list, unchanged. Independent fixture: SHA-256 of the default effective object.
const defaultDigest = "af019a3d32314160a5e1d3cc0d44c0556f85a9849a728c6cd907783083277fa2"

func TestOmittedAndEmptyPayerRulesAreOnePolicy(t *testing.T) {
	var revisions []policy.Revision
	for _, doc := range []string{
		"policy: {version: 1}",
		"policy: {version: 1, claude_extra_usage: []}",
	} {
		got, problem := policy.Read([]byte(doc))
		if problem != nil || got.Revision.Digest != defaultDigest || len(got.Revision.ClaudeExtraUsage) != 0 {
			t.Fatalf("%s: %+v %v", doc, got.Revision, problem)
		}
		revisions = append(revisions, got.Revision)
	}
	if !reflect.DeepEqual(revisions[0], revisions[1]) || !reflect.DeepEqual(revisions[0], policy.Defaults()) {
		t.Fatal(revisions)
	}
}

const (
	payerA     = "acc_SyntheticPayerA"
	payerB     = "acc_SyntheticPayerB"
	selector   = "sel-0123456789abcdef01234567"
	ruleA      = "{account_reference: " + payerA + ", model: claude-opus-5-5, mode: standard, payer_scope: " + selector
	ruleB      = "{account_reference: " + payerB + ", model: claude-opus-5-5, mode: standard, payer_scope: " + selector
	oneDigest  = "f2be8c92d67ba70915281936183ec98c0f3747e82ef30255ec448402dab85b71" // ruleA, automatic only
	twoDigests = "97b8502d81ec567b53578d58a53d489103af6acc671648a3ec82372b5f54a1bc" // then ruleB, manual only
)

// A payer rule's flags are independent and default false; written-out defaults and key order do not
// change the digest, row order does. Independent fixtures: SHA-256 of each effective object.
func TestPayerRuleRevision(t *testing.T) {
	for _, tc := range []struct{ doc, digest string }{
		{"policy: {version: 1, claude_extra_usage: [" + ruleA + ", automatic: true}]}", oneDigest},
		{"policy: {claude_extra_usage: [{automatic: true, manual: false, payer_scope: " + selector + ", mode: standard, model: claude-opus-5-5, account_reference: " + payerA + "}], version: 1}", oneDigest},
		{"policy: {version: 1, claude_extra_usage: [" + ruleA + ", automatic: true}, " + ruleB + ", manual: true}]}", twoDigests},
	} {
		got, problem := policy.Read([]byte(tc.doc))
		if problem != nil || got.Revision.Digest != tc.digest {
			t.Fatalf("%s: %+v %v", tc.doc, got.Revision, problem)
		}
	}
	got, _ := policy.Read([]byte("policy: {version: 1, claude_extra_usage: [" + ruleA + ", automatic: true}]}"))
	want := []policy.PayerRule{{AccountReference: payerA, Model: "claude-opus-5-5", Mode: "standard", PayerScope: selector, Automatic: true}}
	if !reflect.DeepEqual(got.Revision.ClaudeExtraUsage, want) {
		t.Fatal(got.Revision.ClaudeExtraUsage)
	}
	swapped, problem := policy.Read([]byte("policy: {version: 1, claude_extra_usage: [" + ruleB + ", manual: true}, " + ruleA + ", automatic: true}]}"))
	if problem != nil || swapped.Revision.Digest == twoDigests {
		t.Fatal("row order must count", problem)
	}
	neither, problem := policy.Read([]byte("policy: {version: 1, claude_extra_usage: [" + ruleA + "}]}"))
	if problem != nil || neither.Revision.ClaudeExtraUsage[0].Manual || neither.Revision.ClaudeExtraUsage[0].Automatic || neither.Revision.Digest == defaultDigest {
		t.Fatal(neither.Revision, problem)
	}
}

// Every way a payer rule is turned away names the row and field, never what was written.
func TestPayerRuleChecks(t *testing.T) {
	const list = "policy: {version: 1, claude_extra_usage: "
	row := func(fields string) string { return list + "[{" + fields + "}]}" }
	const ref, model, mode, scope = "account_reference: " + payerA, "model: claude-opus-5-5", "mode: standard", "payer_scope: " + selector
	all := ref + ", " + model + ", " + mode + ", " + scope
	for _, tc := range []struct{ doc, path, code string }{
		{list + "null}", "policy.claude_extra_usage", "expected_array"},
		{list + "{}}", "policy.claude_extra_usage", "expected_array"},
		{list + "[" + strings.Repeat("{"+all+"}, ", 257) + "]}", "policy.claude_extra_usage", "array_size"},
		{row(model + ", " + mode + ", " + scope), "policy.claude_extra_usage[0].account_reference", "required"},
		{row(ref + ", " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "required"},
		{row(ref + ", " + model + ", " + scope), "policy.claude_extra_usage[0].mode", "required"},
		{row(ref + ", " + model + ", " + mode), "policy.claude_extra_usage[0].payer_scope", "required"},
		{row(all + ", inherit: true"), "policy.claude_extra_usage[0]", "unknown_field"},
		{row(all + ", api_key: secret-canary"), "policy.claude_extra_usage[0]", "unknown_field"},
		// Fast and unknown cannot be configured.
		{row(ref + ", " + model + ", mode: fast, " + scope), "policy.claude_extra_usage[0].mode", "invalid_choice"},
		{row(ref + ", " + model + ", mode: unknown, " + scope), "policy.claude_extra_usage[0].mode", "invalid_choice"},
		// The literal model alone: no wildcard, variant, rewritten spelling or alias.
		{row(ref + ", model: '*', " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "invalid_name"},
		{row(ref + ", model: 'claude-opus-*', " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "invalid_name"},
		{row(ref + ", model: 'claude-opus-5-5[1m]', " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "invalid_name"},
		{row(ref + ", model: 'claude-opus-5-5(high)', " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "invalid_name"},
		{row(ref + ", model: Claude-Opus-5-5, " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "invalid_name"},
		{row(ref + ", model: claude_opus_5_5, " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "invalid_name"},
		{row(ref + ", model: opus, " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "invalid_name"},
		{row(ref + ", model: claude-opus, " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "unqualified_alias"},
		{row(ref + ", model: claude-opus-latest, " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "unqualified_alias"},
		{row(ref + ", model: claude-opus-5-5-latest, " + mode + ", " + scope), "policy.claude_extra_usage[0].model", "unqualified_alias"},
		// An account reference and a selector, never a wildcard, a raw account, a label or a key.
		{row("account_reference: '*', " + model + ", " + mode + ", " + scope), "policy.claude_extra_usage[0].account_reference", "invalid_name"},
		{row("account_reference: 'acc_*', " + model + ", " + mode + ", " + scope), "policy.claude_extra_usage[0].account_reference", "invalid_name"},
		{row("account_reference: 'claude:made-up/made-up', " + model + ", " + mode + ", " + scope), "policy.claude_extra_usage[0].account_reference", "invalid_name"},
		{row(ref + ", " + model + ", " + mode + ", payer_scope: '*'"), "policy.claude_extra_usage[0].payer_scope", "invalid_name"},
		{row(ref + ", " + model + ", " + mode + ", payer_scope: team-laptop"), "policy.claude_extra_usage[0].payer_scope", "invalid_name"},
		{row(ref + ", " + model + ", " + mode + ", payer_scope: sk-secret-canary"), "policy.claude_extra_usage[0].payer_scope", "invalid_name"},
		{row(ref + ", " + model + ", " + mode + ", payer_scope: SEL-0123456789ABCDEF01234567"), "policy.claude_extra_usage[0].payer_scope", "invalid_name"},
		// Strict booleans.
		{row(all + ", manual: 'true'"), "policy.claude_extra_usage[0].manual", "expected_boolean"},
		{row(all + ", manual: yes"), "policy.claude_extra_usage[0].manual", "expected_boolean"},
		{row(all + ", automatic: 1"), "policy.claude_extra_usage[0].automatic", "expected_boolean"},
		{row(all + ", automatic: True"), "policy.claude_extra_usage[0].automatic", "expected_boolean"},
		{row(all + ", automatic: null"), "policy.claude_extra_usage[0].automatic", "expected_boolean"},
		// One rule per tuple, whatever its flags say.
		{list + "[{" + all + "}, {" + all + "}]}", "policy.claude_extra_usage", "duplicate_item"},
		{list + "[{" + all + ", manual: true}, {" + all + ", automatic: true}]}", "policy.claude_extra_usage[1]", "duplicate_rule"},
		{list + "[{" + all + "}, {" + all + ", manual: false}]}", "policy.claude_extra_usage", "duplicate_item"},
	} {
		got, problem := policy.Read([]byte(tc.doc))
		if problem == nil || problem.Path != tc.path || problem.Code != tc.code || got.Revision.Digest != "" || strings.Contains(problem.Error(), "canary") {
			t.Errorf("%.160s: %v, want %s: %s", tc.doc, problem, tc.path, tc.code)
		}
	}
	// Rules for another account, model or caller are separate tuples.
	other := "{account_reference: " + payerA + ", model: claude-fable-5-2, mode: standard, payer_scope: sel-00000000000000000000000f}"
	if _, problem := policy.Read([]byte(list + "[{" + all + "}, {" + strings.Replace(all, payerA, payerB, 1) + "}, " + other + "]}")); problem != nil {
		t.Fatal(problem)
	}
}

// Rules open no guard this build keeps closed: transfer stays default-only.
func TestPayerRulesKeepOldGuardsClosed(t *testing.T) {
	rules := "claude_extra_usage: [" + ruleA + ", manual: true, automatic: true}]"
	for _, tc := range []struct{ fields, path string }{
		{"transfer: {mode: off}", "policy.transfer.mode"},
	} {
		_, problem := policy.Read([]byte("policy: {version: 1, " + rules + ", " + tc.fields + "}"))
		if problem == nil || problem.Code != "unsupported" || problem.Path != tc.path {
			t.Errorf("%s: %v", tc.fields, problem)
		}
	}
	caps := policy.Capabilities()
	if !caps["claude_extra_usage"] || caps["transfer"] || !caps["fallback_map"] {
		t.Fatal(caps)
	}
}

// Each requested model owns its order: an exact source, else the longest prefix before a final
// star, else the provider's star. An empty order keeps a broader source away; deleting it lets the
// broader one apply again. Reciprocal steps that ask are legal; a destination's order is never read.
func TestReplacementOrderMatchesOneSource(t *testing.T) {
	const base = `policy:
  version: 1
  fallback_map:
    'claude:*': [{provider: claude, model: claude-sonnet-5-5, mode: auto}]
    'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]
    'claude:claude-fable-5-2[1m]': [{provider: claude, model: 'claude-opus-5-5[1m]', mode: auto}, {provider: codex, model: gpt-6.3-astra, mode: ask}]
    'claude:claude-sonnet-5-5': []
    'claude:claude-opus*': []
    'codex:gpt-6.3-astra': [{provider: codex, model: gpt-6.1-sol, mode: auto}, {provider: claude, model: claude-opus-5-5, mode: ask}]
    'codex:gpt-6.1-sol': [{provider: claude, model: claude-sonnet-5-5, mode: ask}]
`
	got, err := policy.Read([]byte(base))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		provider, model, source string
		found                   bool
		first                   string
		steps                   int
	}{
		{"claude", "claude-fable-5-2", "claude:claude-fable-5-2", true, "claude-opus-5-5[1m]", 2},
		{"claude", "Claude-Fable-5-2(high)", "claude:claude-fable-5-2", true, "claude-opus-5-5[1m]", 2},
		{"claude", "claude-fable-6-0", "claude:claude-fable*", true, "claude-opus-5-5", 1},
		{"claude", "claude-haiku-4-5", "claude:*", true, "claude-sonnet-5-5", 1},
		{"claude", "claude-sonnet-5-5", "claude:claude-sonnet-5-5", true, "", 0},
		{"claude", "claude-opus-5-5", "claude:claude-opus*", true, "", 0},
		{"codex", "gpt-6.3-astra", "codex:gpt-6.3-astra", true, "gpt-6.1-sol", 2},
		{"codex", "gpt-6.2-nova", "", false, "", 0},
		{"gemini", "gemini-3-pro", "", false, "", 0},
	} {
		source, order, found := policy.Rule(got.Revision.FallbackMap, tc.provider, tc.model)
		if source != tc.source || found != tc.found || len(order) != tc.steps || tc.steps > 0 && order[0].Model != tc.first {
			t.Errorf("%s:%s matched %q %v %+v", tc.provider, tc.model, source, found, order)
		}
	}
	// Deleting the empty Opus order lets the provider's star apply to Opus again.
	inherited, err := policy.Read([]byte(strings.Replace(base, "    'claude:claude-opus*': []\n", "", 1)))
	if err != nil {
		t.Fatal(err)
	}
	if source, order, _ := policy.Rule(inherited.Revision.FallbackMap, "claude", "claude-opus-5-5"); source != "claude:*" || len(order) != 1 || order[0].Model != "claude-sonnet-5-5" {
		t.Fatalf("deleted override did not inherit: %q %+v", source, order)
	}
	// The destination literal survives normalization.
	if got.Revision.FallbackMap["claude:claude-fable-5-2"][0].Model != "claude-opus-5-5[1m]" {
		t.Fatal(got.Revision.FallbackMap)
	}
}
