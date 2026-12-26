package policy_test

import (
	"encoding/json"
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
		`policy: {context_lengths: {"\uE000": 3, gpt: 4, "a<>&": 2, "\U00010000": 1}, min_five_hour_left_percent: 25.01}`,
		`policy:
  context_lengths: {"GPT(high)": 4, "\U00010000": 1, "\uE000": 3, "a<>&": 2}
  recovery: {first_rest_minutes: 5}
  min_five_hour_left_percent: 2501e-2
enabled: true`,
	} {
		got, err := policy.Read([]byte(input))
		if err != nil || got.Revision.Digest != "6cf4fb526587f9a4117c3779e5cf8bc9c88ffb43b26123bbcc84b8c777096db9" || got.Revision.ContextLengths["gpt"] != 4 {
			t.Fatalf("%+v %v", got, err)
		}
	}
}

func TestPollingRangeAndFractionalFloor(t *testing.T) {
	for _, minutes := range []int{90, 1440} {
		doc := fmt.Sprintf("policy: {idle_poll_minutes: %d, min_five_hour_left_percent: 31.25}", minutes)
		got, problem := policy.Read([]byte(doc))
		if problem != nil || got.Revision.IdlePollMinutes != minutes || got.Revision.MinFiveHourLeftPercent != 31.25 {
			t.Fatalf("settings: %+v, %v", got, problem)
		}
	}
}

// A rejected policy comes with a draft an editor can hold: every value as written, the rejected
// ones included, a listed account order with a repeated or malformed reference among them, and the
// default for a field left out. A policy holding anything the editor cannot hold, which a save from
// it would drop, has none.
func TestRejectedPolicyDraft(t *testing.T) {
	got, problem := policy.Read([]byte(`policy:
  min_five_hour_left_percent: 0
  idle_poll_minutes: 2.5
  context_lengths: {m-1: 0}
  account_order: {claude: {by: listed, accounts: [acc_a1, acc_b2, acc_b2]}, codex: {by: listed, accounts: [acc_x]}}
  claude_extra_usage: [{model: claude-opus-5-5, account_reference: acc_x, mode: fast, payer_scope: team-laptop}]
`))
	want := `{"account_order":{"claude":{"accounts":["acc_a1","acc_b2","acc_b2"],"by":"listed"},"codex":{"accounts":["acc_x"],"by":"listed"}},` +
		`"claude_extra_usage":[{"account_reference":"acc_x","automatic":false,"manual":false,"mode":"fast","model":"claude-opus-5-5","payer_scope":"team-laptop"}],` +
		`"context_lengths":{"m-1":0},"idle_poll_minutes":2.5,"max_rest_minutes":60,"min_five_hour_left_percent":0}`
	var draft map[string]any
	if problem == nil || problem.Path != "policy.min_five_hour_left_percent" || json.Unmarshal(got.Draft, &draft) != nil {
		t.Fatalf("%v %s", problem, got.Draft)
	}
	recovery, _ := draft["recovery"].(map[string]any)
	view, _ := json.Marshal(map[string]any{
		"min_five_hour_left_percent": draft["min_five_hour_left_percent"], "idle_poll_minutes": draft["idle_poll_minutes"],
		"context_lengths": draft["context_lengths"], "account_order": draft["account_order"],
		"claude_extra_usage": draft["claude_extra_usage"], "max_rest_minutes": recovery["max_rest_minutes"],
	})
	if string(view) != want {
		t.Fatalf("draft %s, read as %s", got.Draft, view)
	}
	for _, doc := range []string{
		"policy: [1]",
		"policy: {}\npolicy: {}",
		"a: [",
		"policy: {idle_poll_minutes: 5, version: 1}",
		"policy: {idle_poll_minutes: 5, recovery: {secret: 1}}",
		"policy: {idle_poll_minutes: 0, idle_poll_minutes: 5}",
		"policy: {idle_poll_minutes: \"x\"}",
		"policy: {context_lengths: {m-1: null}}",
		"policy: {account_order: {claude: {by: newest}}}",
		"policy: {account_order: {claude: {by: listed, accounts: [acc_a1], extra: 1}}}",
		"policy: {claude_extra_usage: [5]}",
		"policy: {claude_extra_usage: [{model: claude-opus-5-5, account_reference: acc_x, mode: standard}]}",
		"policy: {account_order: {claude: {by: listed}}}",
		"policy: {fallback_map: {'claude:m-1': [{model: m-2, mode: ask}]}}",
		"policy: {transfer: {mode: suggest, remind_below_percent: 5}, switching: {refill_soon_minutes: yes}}",
	} {
		if got, problem := policy.Read([]byte(doc)); problem == nil || got.Draft != nil {
			t.Fatalf("%q: %v, draft %s", doc, problem, got.Draft)
		}
	}
}

// The draft keeps each mapping in the file's order, so the compiler's check of the draft names the
// rejected entry at the same place the file's rejection does, out-of-order names included.
func TestRejectedPolicyDraftKeepsTheFileOrder(t *testing.T) {
	for _, doc := range []string{
		"policy: {context_lengths: {claude-sonnet-4-5: 200000, claude-haiku-4-5: 0}}",
		"policy: {account_order: {codex: {by: most_left}, claude: {by: listed, accounts: [acc_a1, acc_a1]}}}",
		"policy: {fallback_map: {'claude:z-1': [{provider: claude, model: y-1, mode: auto}], 'claude:a-1': [{provider: claude, model: a-1, mode: auto}]}}",
	} {
		got, problem := policy.Read([]byte(doc))
		var node yaml.Node
		if problem == nil || yaml.Unmarshal(got.Draft, &node) != nil {
			t.Fatalf("%q: %v, draft %s", doc, problem, got.Draft)
		}
		if _, problems := policy.Compile(node.Content[0]); len(problems) == 0 || *problems[0] != *problem {
			t.Fatalf("%q rejected at %v, its draft %s at %v", doc, problem, got.Draft, problems)
		}
	}
}

func TestPolicyFileChecks(t *testing.T) {
	for _, tc := range []struct{ doc, code string }{
		{"policy: null", "expected_object"},
		{"policy: {}\npolicy: {}", "duplicate_key"},
		{"policy: {idle_poll_minutes: 1, idle_poll_minutes: 2}", "duplicate_key"},
		{"policy: {recovery: {secret: value}}", "unknown_field"},
		{"policy: {recovery: null}", "expected_object"},
		{"policy: {idle_poll_minutes: 0}", "out_of_range"},
		{"policy: {idle_poll_minutes: 1441}", "out_of_range"},
		{"policy: {idle_poll_minutes: 1.1}", "expected_integer"},
		{"policy: {min_five_hour_left_percent: .nan}", "expected_number"},
		{"policy: {min_five_hour_left_percent: .Inf}", "expected_number"},
		{"policy: {min_five_hour_left_percent: 31.125}", "precision"},
		{"policy: {min_five_hour_left_percent: 1.00000000000000001}", "precision"},
		{"policy: {min_five_hour_left_percent: 100}", "out_of_range"},
		{"policy: {min_five_hour_left_percent: 0}", "out_of_range"},
		{"policy: {context_lengths: {M: 2, 'm[1m]': 3}}", "duplicate_key"},
		{"policy: {context_lengths: {m: 2147483648}}", "out_of_range"},
		{"policy: {context_lengths: {m: true}}", "expected_number"},
		{"policy: {fallback_map: {'claude:M*': [], 'claude:m*': []}}", "duplicate_key"},
		{"policy: {fallback_map: {'claude:M-1': [], 'claude:m-1[1m]': []}}", "duplicate_key"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: claude, model: N-2, mode: auto}, {provider: claude, model: 'n-2(high)', mode: auto}]}}", "duplicate_target"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: codex, model: N-2, mode: auto}]}}", "cross_provider_auto"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: claude, model: M-1, mode: auto}]}}", "self_replacement"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: claude, model: M-1, mode: ask}]}}", "self_replacement"},
		{"policy: {fallback_map: {'gemini:m-1': [{provider: gemini, model: n-2, mode: auto}]}}", "unsupported_provider"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: claude, model: claude-opus-latest, mode: auto}]}}", "unqualified_alias"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: codex, model: gpt, mode: ask}]}}", "unqualified_alias"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: claude, model: n-2, mode: auto}], 'claude:n-2': [{provider: claude, model: m-1, mode: auto}]}}", "automatic_cycle"},
		{"policy: {fallback_map: {'claude:m-1': [{provider: claude, model: n-2, mode: auto}], 'claude:n*': [{provider: claude, model: o-3, mode: auto}], 'claude:o-3': [{provider: claude, model: m-1, mode: auto}]}}", "automatic_cycle"},
		{"policy: {fallback_map: {'claude:*': [{provider: claude, model: claude-opus-5-5, mode: auto}]}}", "automatic_cycle"},
		{"policy: {fallback_map: {'claude:a*b': []}}", "invalid_name"},
		{"policy: {fallback_map: {'claude:**': []}}", "invalid_name"},
		{"policy: {fallback_map: {'claude': []}}", "invalid_name"},
		{"policy: {fallback_map: {'claude:m-1': " + manyTargets(9) + "}}", "array_size"},
		{"policy: {fallback_map: {" + manySources(257) + "}}", "too_many_keys"},
		{"policy: {account_order: {claude: {by: listed, accounts: []}}}", "array_size"},
		{"policy: {account_order: {claude: {by: listed}}}", "required"},
		{"policy: {account_order: {claude: {by: sometimes}}}", "invalid_order"},
		{"policy: {account_order: {gemini: {by: reset_first}}}", "unsupported_provider"},
		{"policy: {account_order: {claude: {by: listed, accounts: [acc_B2, acc_B2]}}}", "duplicate_item"},
		{"policy: {account_order: {claude: {by: listed, accounts: [label-b]}}}", "invalid_name"},
		{"policy: {account_order: {claude: {by: most_left, accounts: [acc_B2]}}}", "invalid_order"},
		{"policy: {switching: {refill_soon_minutes: 61}}", "out_of_range"},
		{"policy: {switching: {move_after_idle_hours: 24}}", "out_of_range"},
		{"policy: {recovery: {retry_window_seconds: -1}}", "out_of_range"},
		{"policy: {recovery: {retry_window_seconds: 11}}", "out_of_range"},
		{"policy: {recovery: {rest_window_minutes: 0}}", "out_of_range"},
		{"policy: {recovery: {first_rest_minutes: 61}}", "out_of_range"},
		{"policy: {recovery: {max_rest_minutes: 61}}", "out_of_range"},
		{"policy: {recovery: {retry_window_seconds: 2.5}}", "expected_integer"},
		{"policy: {transfer: {mode: off, remind_below_percent: 10}}", "incompatible_mode"},
		{"policy: {recovery: {first_rest_minutes: 40, max_rest_minutes: 20}}", "above_max_rest"},
		{"policy: [", "invalid_document"},
		{"policy: {}\n---\n{}", "invalid_document"},
		{strings.Repeat(" ", policy.MaxBytes+1), "too_large"},
		{"policy: {context_lengths: {" + manyNames() + "}}", "too_many_keys"},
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
		{"policy: {min_five_hour_left_percent: 0, idle_poll_minutes: 1441, recovery: {first_rest_minutes: 40, max_rest_minutes: 20}, context_lengths: {m: 0, n: 5}}",
			"policy.min_five_hour_left_percent: out_of_range|policy.idle_poll_minutes: out_of_range|policy.context_lengths[0]: out_of_range|policy.recovery.first_rest_minutes: above_max_rest"},
		{"policy: {recovery: {first_rest_minutes: 61, max_rest_minutes: 20}}", "policy.recovery.first_rest_minutes: out_of_range"},
		{"policy: {recovery: {first_rest_minutes: 40, max_rest_minutes: x}, switching: {refill_soon_minutes: 1.5, move_after_idle_hours: 24}}",
			"policy.recovery.max_rest_minutes: expected_number|policy.switching.refill_soon_minutes: expected_integer|policy.switching.move_after_idle_hours: out_of_range"},
		{"policy: {idle_poll_minutes: null, bogus: 1}", "policy.idle_poll_minutes: expected_number|policy: unknown_field"},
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
		} else if problem != nil || len(got.Revision.FallbackMap) != 2 || got.Revision.Transfer.Mode != "suggest" {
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
		if _, err := policy.Read([]byte("policy: {" + fields + "}")); err != nil {
			t.Fatal(fields, err)
		}
	}
	// An explicit rule without targets must not collapse into the empty map.
	empty, err := policy.Read([]byte("policy: {fallback_map: {'claude:m': []}}"))
	if order, found := empty.Revision.FallbackMap["claude:m"]; err != nil || !found || len(order) != 0 || empty.Revision.Digest == policy.Defaults().Digest {
		t.Fatal(empty.Revision, err)
	}
	// An account order is kept as written: the listed references in their order, each method by name.
	got, err := policy.Read([]byte("policy: {account_order: {claude: {by: listed, accounts: [acc_B2, acc_A1]}, codex: {by: most_left}}}"))
	if err != nil || !reflect.DeepEqual(got.Revision.AccountOrder, map[string]policy.Order{
		"claude": {By: "listed", Accounts: []string{"acc_B2", "acc_A1"}}, "codex": {By: "most_left"}}) {
		t.Fatal(got.Revision.AccountOrder, err)
	}
	// Zero is a value of its own, not a missing one: it turns the retry off.
	got, err = policy.Read([]byte("policy: {recovery: {retry_window_seconds: 0}}"))
	if err != nil || got.Revision.Recovery != (policy.Recovery{RetryWindowSeconds: 0, RestWindowMinutes: 15, FirstRestMinutes: 5, MaxRestMinutes: 60}) ||
		got.Revision.Digest == policy.Defaults().Digest {
		t.Fatal(got.Revision, err)
	}
}

// The default digest is pinned: adding the payer rule list or the choice of accounts leaves it, and
// every policy that does not use them, unchanged. Independent fixture: SHA-256 of the default effective object.
const defaultDigest = "7521a448333072559cdeac0f25b43df9140c4809eb5d8ab9d75f93f4490435dc"

func TestOmittedAndEmptyPartsAreOnePolicy(t *testing.T) {
	var revisions []policy.Revision
	for _, doc := range []string{
		"policy: {}",
		"policy: {claude_extra_usage: []}",
		"policy: {accounts_in_use: {}}",
	} {
		got, problem := policy.Read([]byte(doc))
		if problem != nil || got.Revision.Digest != defaultDigest || len(got.Revision.ClaudeExtraUsage) != 0 || len(got.Revision.AccountsInUse) != 0 {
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
	oneDigest  = "64b6836b5c0ff2d75ff7679b570621011085d28bde03ab96b6667cbe8ec63702" // ruleA, automatic only
	twoDigests = "5722f3c927970bfccd063d96f19e8cb627138c05e34db92469bbb1d5e9278881" // then ruleB, manual only
)

// A payer rule's flags are independent and default false; written-out defaults and key order do not
// change the digest, row order does. Independent fixtures: SHA-256 of each effective object.
func TestPayerRuleRevision(t *testing.T) {
	for _, tc := range []struct{ doc, digest string }{
		{"policy: {claude_extra_usage: [" + ruleA + ", automatic: true}]}", oneDigest},
		{"policy: {claude_extra_usage: [{automatic: true, manual: false, payer_scope: " + selector + ", mode: standard, model: claude-opus-5-5, account_reference: " + payerA + "}]}", oneDigest},
		{"policy: {claude_extra_usage: [" + ruleA + ", automatic: true}, " + ruleB + ", manual: true}]}", twoDigests},
	} {
		got, problem := policy.Read([]byte(tc.doc))
		if problem != nil || got.Revision.Digest != tc.digest {
			t.Fatalf("%s: %+v %v", tc.doc, got.Revision, problem)
		}
	}
	got, _ := policy.Read([]byte("policy: {claude_extra_usage: [" + ruleA + ", automatic: true}]}"))
	want := []policy.PayerRule{{AccountReference: payerA, Model: "claude-opus-5-5", Mode: "standard", PayerScope: selector, Automatic: true}}
	if !reflect.DeepEqual(got.Revision.ClaudeExtraUsage, want) {
		t.Fatal(got.Revision.ClaudeExtraUsage)
	}
	swapped, problem := policy.Read([]byte("policy: {claude_extra_usage: [" + ruleB + ", manual: true}, " + ruleA + ", automatic: true}]}"))
	if problem != nil || swapped.Revision.Digest == twoDigests {
		t.Fatal("row order must count", problem)
	}
	neither, problem := policy.Read([]byte("policy: {claude_extra_usage: [" + ruleA + "}]}"))
	if problem != nil || neither.Revision.ClaudeExtraUsage[0].Manual || neither.Revision.ClaudeExtraUsage[0].Automatic || neither.Revision.Digest == defaultDigest {
		t.Fatal(neither.Revision, problem)
	}
}

// Every way a payer rule is turned away names the row and field, never what was written.
func TestPayerRuleChecks(t *testing.T) {
	const list = "policy: {claude_extra_usage: "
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

// Every option takes a value other than its default: transfer restricts the existing manual
// routes, and a reminder in suggest mode can use the full range.
func TestEveryOptionTakesANondefaultValue(t *testing.T) {
	rules := "claude_extra_usage: [" + ruleA + ", manual: true, automatic: true}]"
	for _, transfer := range []string{"{mode: off}", "{mode: manual}", "{mode: suggest, remind_below_percent: 50}"} {
		got, problem := policy.Read([]byte("policy: {" + rules + ", transfer: " + transfer + "}"))
		if problem != nil || got.Revision.Transfer.Mode == "" {
			t.Errorf("%s: %v", transfer, problem)
		}
	}
	for name, on := range policy.Capabilities() {
		if !on {
			t.Errorf("%s runs only at its default", name)
		}
	}
}

// Each requested model owns its order: an exact source, else the longest prefix before a final
// star, else the provider's star. An empty order keeps a broader source away; deleting it lets the
// broader one apply again. A destination's order is never read.
func TestReplacementOrderMatchesOneSource(t *testing.T) {
	const base = `policy:
  fallback_map:
    'claude:*': [{provider: claude, model: claude-sonnet-5-5, mode: auto}]
    'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]
    'claude:claude-fable-5-2[1m]': [{provider: claude, model: 'claude-opus-5-5[1m]', mode: auto}, {provider: codex, model: gpt-6.3-astra, mode: ask}]
    'claude:claude-sonnet-5-5': []
    'claude:claude-opus*': []
    'codex:gpt-6.3-astra': [{provider: codex, model: gpt-6.1-sol, mode: auto}]
    'codex:gpt-6.1-sol': []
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
		{"codex", "gpt-6.3-astra", "codex:gpt-6.3-astra", true, "gpt-6.1-sol", 1},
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

// fourSpellings is a provider's choice with each way to write an account, and its digest in an
// otherwise default policy. Independent fixture: SHA-256 of the effective object.
const (
	fourSpellings = `{claude: {accounts: {acc_aa: {in_use: true}, acc_bb: {in_use: false}, ` +
		`acc_cc: {in_use: false, back_at: "2026-12-25T08:00:00Z"}, acc_dd: {in_use: false, used_until: "2026-12-23T14:30:00Z"}}, when_used_up: stop}}`
	fourDigest = "6c7042dc5aaa62030ff869836c17e3f2a22ab11e7642c3b809b445fa226d869c"
)

// A choice of accounts is one policy, whichever way its plain times and defaults are spelled: a plain
// YAML timestamp is held as the proxy's JSON gives it, and a time not given stays out of the
// effective policy.
func TestAccountsInUseRevision(t *testing.T) {
	for _, choice := range []string{
		fourSpellings,
		strings.ReplaceAll(fourSpellings, `"`, ""),
		strings.NewReplacer(`"`, "", "00Z", "00.000Z").Replace(fourSpellings),
		strings.NewReplacer(`"`, "", "00Z", "00+00:00").Replace(fourSpellings),
		strings.Replace(fourSpellings, ", when_used_up: stop", "", 1),
		`{claude: {when_used_up: stop, accounts: {acc_dd: {used_until: 2026-12-23T14:30:00Z, in_use: false}, acc_cc: {back_at: '2026-12-25T08:00:00Z', in_use: false}, acc_bb: {in_use: false}, acc_aa: {in_use: true}}}}`,
	} {
		got, problem := policy.Read([]byte("policy: {accounts_in_use: " + choice + "}"))
		if problem != nil || got.Revision.Digest != fourDigest {
			t.Fatalf("%s: %+v %v", choice, got.Revision, problem)
		}
		effective, _ := json.Marshal(got.Revision.AccountsInUse)
		if want := `{"claude":{"accounts":{"acc_aa":{"in_use":true},"acc_bb":{"in_use":false},"acc_cc":{"in_use":false,"back_at":"2026-12-25T08:00:00Z"},` +
			`"acc_dd":{"in_use":false,"used_until":"2026-12-23T14:30:00Z"}},"when_used_up":"stop"}}`; string(effective) != want {
			t.Fatalf("effective %s", effective)
		}
	}
	for _, choice := range []string{
		"{codex: {accounts: {acc_aa: {in_use: true}}, when_used_up: others}}", // kept for later
		"{claude: {accounts: {}}}",
		"{claude: {accounts: {acc_aa: {in_use: false, back_at: 2020-01-01T00:00:00Z, used_until: '2020-01-01T09:30:00.5+08:00'}}}}",
		"{claude: {accounts: {" + manyAccounts(512) + "}}}",
	} {
		got, problem := policy.Read([]byte("policy: {accounts_in_use: " + choice + "}"))
		if problem != nil || got.Revision.Digest == defaultDigest {
			t.Errorf("%.120s: %v", choice, problem)
		}
	}
}

// A quoted time is kept as written. A plain one is held as encoding/json writes the time it parses
// to, which is what the proxy answers Settings with, in a policy that runs and in a refused one's
// draft alike.
func TestAccountsInUseTimes(t *testing.T) {
	for _, tc := range []struct{ written, want string }{
		{"'2026-12-25T08:00:00.000Z'", "2026-12-25T08:00:00.000Z"},
		{"'2026-12-25T08:00:00+00:00'", "2026-12-25T08:00:00+00:00"},
		{"2026-12-25T08:00:00Z", "2026-12-25T08:00:00Z"},
		{"2026-12-25T08:00:00.000Z", "2026-12-25T08:00:00Z"},
		{"2026-12-25T08:00:00+00:00", "2026-12-25T08:00:00Z"},
		{"2026-12-25T08:00:00.500+08:00", "2026-12-25T08:00:00.5+08:00"},
	} {
		for _, name := range []string{"back_at", "used_until"} {
			choice := "accounts_in_use: {claude: {accounts: {acc_aa: {in_use: false, " + name + ": " + tc.written + "}}}}"
			want := `"` + name + `":"` + tc.want + `"`
			doc := []byte("policy: {" + choice + "}")
			got, problem := policy.Read(doc)
			if effective, _ := json.Marshal(got.Revision.AccountsInUse); problem != nil || !strings.Contains(string(effective), want) {
				t.Errorf("%s %s: %v, effective %s", name, tc.written, problem, effective)
			}
			var file any
			if err := yaml.Unmarshal(doc, &file); err != nil {
				t.Fatal(err)
			}
			answered, _ := json.Marshal(file)
			if page, problem := policy.Read(answered); problem != nil || page.Revision.Digest != got.Revision.Digest {
				t.Errorf("%s %s: the proxy's %s is another policy: %v", name, tc.written, answered, problem)
			}
			got, problem = policy.Read([]byte("policy: {idle_poll_minutes: 0, " + choice + "}"))
			if problem == nil || !strings.Contains(string(got.Draft), want) {
				t.Errorf("%s %s: %v, draft %s", name, tc.written, problem, got.Draft)
			}
		}
	}
}

// The proxy hands the plugin its settings written anew by yaml.v3, which quotes a plain timestamp that
// stands inside braces, while its JSON config route answers Settings with the time itself. Both are
// one policy, whichever way the file is written, and another moment is another policy.
func TestAccountsInUseTimesThroughTheProxy(t *testing.T) {
	for _, layout := range []string{
		"policy: {accounts_in_use: {claude: {accounts: {acc_aa: {in_use: false, %s: %s}}}}}",
		"policy:\n  accounts_in_use:\n    claude:\n      accounts:\n        acc_aa:\n          in_use: false\n          %s: %s\n",
	} {
		for _, name := range []string{"back_at", "used_until"} {
			digests := map[string]string{}
			for _, written := range []string{
				"2099-01-04T08:00:00Z", "2099-01-04T08:00:00.000Z", "2099-01-04T08:00:00+00:00",
				"2099-01-04T16:00:00.500+08:00", "2099-01-04T08:00:01Z",
				"'2099-01-04T08:00:00.000Z'", "'2099-01-04T08:00:00+00:00'",
			} {
				doc := []byte(fmt.Sprintf(layout, name, written))
				var node yaml.Node
				var file any
				if yaml.Unmarshal(doc, &node) != nil || yaml.Unmarshal(doc, &file) != nil {
					t.Fatalf("%s: unreadable", doc)
				}
				delivered, _ := yaml.Marshal(&node)
				answered, _ := json.Marshal(file)
				running, problem := policy.Read(delivered)
				page, pageProblem := policy.Read(answered)
				if problem != nil || pageProblem != nil || running.Revision.Digest != page.Revision.Digest {
					t.Errorf("delivered %s: %v, answered %s: %v, not one policy", delivered, problem, answered, pageProblem)
				}
				digests[written] = running.Revision.Digest
			}
			if digests["2099-01-04T08:00:00Z"] == digests["2099-01-04T08:00:01Z"] {
				t.Errorf("%s: two moments share a digest", name)
			}
		}
	}
}

func manyAccounts(n int) string {
	var accounts []string
	for i := range n {
		accounts = append(accounts, fmt.Sprintf("acc_%03d: {in_use: true}", i))
	}
	return strings.Join(accounts, ", ")
}

// Every way a choice of accounts is turned away names the place, never what was written. Half a
// choice is no choice: the part is then not handed out on its own either.
func TestAccountsInUseChecks(t *testing.T) {
	const at = "policy.accounts_in_use"
	entry := func(fields string) string {
		return "{claude: {accounts: {acc_aa: {in_use: false}, acc_bb: " + fields + "}}}"
	}
	for _, tc := range []struct{ choice, path, code string }{
		{"null", at, "expected_object"},
		{"[claude]", at, "expected_object"},
		{"{gemini: {accounts: {acc_aa: {in_use: true}}}}", at + "[0]", "unsupported_provider"},
		{"{claude: {accounts: {}}, claude: {accounts: {}}}", at + "[1]", "duplicate_key"},
		{"{claude: {when_used_up: others}}", at + "[0].accounts", "required"},
		{"{claude: {accounts: {}, when_used_up: wait}}", at + "[0].when_used_up", "invalid_choice"},
		{"{claude: {accounts: {}, until: secret-canary}}", at + "[0]", "unknown_field"},
		{"{claude: {accounts: {canary: {in_use: true}}}}", at + "[0].accounts[0]", "invalid_name"},
		{"{claude: {accounts: {acc_aa: {in_use: true}, acc_aa: {in_use: false}}}}", at + "[0].accounts[1]", "duplicate_key"},
		{"{claude: {accounts: {" + manyAccounts(513) + "}}}", at + "[0].accounts", "too_many_keys"},
		{entry("true"), at + "[0].accounts[1]", "invalid_value"},
		{entry("{in_use: true, back_at: 2026-12-25T08:00:00Z}"), at + "[0].accounts[1]", "invalid_value"},
		{entry("{in_use: false, note: canary}"), at + "[0].accounts[1]", "invalid_value"},
		{entry("{in_use: maybe}"), at + "[0].accounts[1]", "invalid_value"},
		{entry("{in_use: 'false'}"), at + "[0].accounts[1].in_use", "expected_boolean"},
		{entry("{back_at: 2026-12-25T08:00:00Z}"), at + "[0].accounts[1].in_use", "required"},
		{entry("{in_use: false, back_at: '2026-12-25T08:00:00'}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, back_at: 2026-12-25}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, back_at: '2026-12-25 08:00:00Z'}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, back_at: '2026-12-25T8:00:00Z'}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, back_at: '2026-12-25T08:00:00,5Z'}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, back_at: '2026-12-25T08:00:00+24:00'}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, back_at: '2026-02-30T08:00:00Z'}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, back_at: null}"), at + "[0].accounts[1].back_at", "invalid_time"},
		{entry("{in_use: false, used_until: 1798273055}"), at + "[0].accounts[1].used_until", "invalid_time"},
		{entry("{in_use: false, used_until: tomorrow}"), at + "[0].accounts[1].used_until", "invalid_time"},
	} {
		got, problem := policy.Read([]byte("policy: {accounts_in_use: " + tc.choice + "}"))
		if problem == nil || problem.Path != tc.path || problem.Code != tc.code || got.Revision.Digest != "" || strings.Contains(problem.Error(), "canary") {
			t.Errorf("%.160s: %v, want %s: %s", tc.choice, problem, tc.path, tc.code)
		}
		if got.Accounts != nil {
			t.Errorf("%.160s: half a choice %v", tc.choice, got.Accounts)
		}
	}
}

// A refused file still gives its choice of accounts when that part can be told by itself: empty when
// it names none, nil when anything about it is in doubt.
func TestARefusedPolicyStillGivesItsAccounts(t *testing.T) {
	good, _ := policy.Read([]byte("policy: {accounts_in_use: " + fourSpellings + "}"))
	for _, tc := range []struct {
		doc  string
		want map[string]policy.AccountsInUse
	}{
		{"policy: {idle_poll_minutes: 0, accounts_in_use: " + fourSpellings + "}", good.Revision.AccountsInUse},
		{"policy: {bogus: 1, accounts_in_use: " + fourSpellings + ", bogus: 2}", good.Revision.AccountsInUse},
		{"policy: {idle_poll_minutes: 0}", map[string]policy.AccountsInUse{}},
		{"policy: {idle_poll_minutes: 0, accounts_in_use: {}}", map[string]policy.AccountsInUse{}},
		{"policy: {idle_poll_minutes: 0, accounts_in_use: {claude: {accounts: {acc_aa: {in_use: 1}}}}}", nil},
		{"policy: {accounts_in_use: {}, accounts_in_use: " + fourSpellings + "}", nil},
		{"policy: {accounts_in_use: " + fourSpellings + "}\npolicy: {}", nil},
		{"policy: {idle_poll_minutes: 0, <<: {accounts_in_use: " + fourSpellings + "}}", nil},
		{"policy: null", nil},
		{"policy: [", nil},
	} {
		got, problem := policy.Read([]byte(tc.doc))
		if problem == nil || !reflect.DeepEqual(got.Accounts, tc.want) {
			t.Errorf("%.120s: %v, accounts %+v", tc.doc, problem, got.Accounts)
		}
	}
	// The editor's draft of a refused policy holds a wrong time too, a plain date as the proxy's JSON
	// gives it.
	for written, want := range map[string]string{"tomorrow": "tomorrow", "'2026-12-25'": "2026-12-25", "2026-12-25": "2026-12-25T00:00:00Z"} {
		got, _ := policy.Read([]byte("policy: {accounts_in_use: {claude: {accounts: {acc_aa: {in_use: false, back_at: " + written + ", used_until: 2026-12-23T14:30:00.000Z}, acc_bb: {in_use: false}}}}}"))
		if draft := string(got.Draft); !strings.Contains(draft, `"acc_aa":{"in_use":false,"back_at":"`+want+`","used_until":"2026-12-23T14:30:00Z"},"acc_bb":{"in_use":false}`) {
			t.Errorf("%s: draft %s", written, draft)
		}
	}
}
