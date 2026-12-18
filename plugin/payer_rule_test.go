package main

import (
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"
	"github.com/tidwall/gjson"
)

// Every account reference, caller and key here is made up.

// madeUpPrincipal mints the selector a made-up caller's first authenticated request would get, as
// ticket 20's association does. The scope is a canary: it may appear in no policy, answer or file.
func madeUpPrincipal(t *testing.T) (selector, scope string) {
	t.Helper()
	scope = "scope-canary-payer-rule"
	x := core.NewSelectors()
	x.Seen(scope, "claude:made-up-session", time.Now())
	return x.List()[0].Selector, scope
}

func payerRuleYAML(selector, flags string) string {
	return "{account_reference: acc_SyntheticPayer, model: claude-opus-5-5, mode: standard, payer_scope: " + selector + flags + "}"
}

// activeRules is what the running settings hand the payer rule's consumers.
func activeRules() []policy.PayerRule { return state.Config().ClaudeExtraUsage }

func checkedDigest(t *testing.T, settings string) string {
	t.Helper()
	got, problem := policy.Read([]byte(settings))
	if problem != nil {
		t.Fatal(problem)
	}
	return got.Status.Digest
}

// The rules that run are the active policy's, after a cold invalid load, a rejected hot reload, a
// revocation, a restart and a rollback alike. A rejected reload keeps the last good policy but
// suspends its rules: the file that was turned away may have meant to revoke one.
func TestPayerRulesFollowTheActivePolicy(t *testing.T) {
	p := newPanel(t)
	sel, _ := madeUpPrincipal(t)
	want := []policy.PayerRule{{AccountReference: "acc_SyntheticPayer", Model: "claude-opus-5-5", Mode: "standard", PayerScope: sel, Automatic: true}}
	withRule := "policy: {version: 1, idle_poll_minutes: 12, claude_extra_usage: [" + payerRuleYAML(sel, ", automatic: true") + "]}\n"
	revoked := "policy: {version: 1, idle_poll_minutes: 12}\n"
	check := func(snap gjson.Result, mode, digest string, rules []policy.PayerRule, rejection string) {
		t.Helper()
		if snap.Get("policy.mode").Str != mode || snap.Get("policy.digest").Str != digest || !reflect.DeepEqual(activeRules(), rules) ||
			snap.Get("policy.rejection.path").Str != rejection {
			t.Fatalf("want %s %s %v rejected at %q: %s, rules %v", mode, digest, rules, rejection, snap.Get("policy").Raw, activeRules())
		}
	}

	cold := p.load(strings.Replace(withRule, "mode: standard", "mode: fast", 1), true)
	check(cold, "safe", "", nil, "policy.claude_extra_usage[0].mode")

	good := checkedDigest(t, withRule)
	check(p.load(withRule, true), "policy", good, want, "")

	hot := p.load(strings.Replace(withRule, sel, "team-laptop", 1), false)
	check(hot, "policy", good, nil, "policy.claude_extra_usage[0].payer_scope")
	if hot.Get("config.idle_poll_minutes").Int() != 12 || strings.Contains(hot.Raw, "team-laptop") {
		t.Fatal(hot.Raw)
	}
	check(p.load(withRule, false), "policy", good, want, "")

	check(p.load(revoked, false), "policy", checkedDigest(t, revoked), nil, "")
	check(p.load(revoked, true), "policy", checkedDigest(t, revoked), nil, "")
	check(p.load(withRule, true), "policy", good, want, "")

	legacy := p.load("idle_poll_minutes: 90\n", false)
	check(legacy, "legacy", "", nil, "")
	if len(p.fields) != 4 {
		t.Fatal(p.fields)
	}
	// A rejected edit over legacy settings has no rule to keep.
	check(p.load("policy: {version: 1, claude_extra_usage: {}}\n", false), "legacy", "", nil, "policy.claude_extra_usage")
}

// File-first adoption on a host whose Settings may only preview and export (8.1.21): validate and
// preview report the rule with the loader's digest and activate nothing, a restart on the old file
// keeps it, and only the plugin YAML the operator edits adopts it. Restoring the backup restores
// the flat editor and the header-only first turn, byte for byte.
func TestPayerRuleFileFirstAdoption(t *testing.T) {
	p := newPanel(t)
	sel, scope := madeUpPrincipal(t)
	legacy := "fallback_map: {claude-fable: claude-opus-5-5}\nidle_poll_minutes: 90\n"
	p.load(legacy, true)
	form := p.fields
	p.firstTurn("before", true)
	backup, err := os.ReadFile(p.file)
	if err != nil {
		t.Fatal(err)
	}
	adopted := legacy + "policy: {version: 1, claude_extra_usage: [" + payerRuleYAML(sel, ", automatic: true") + "]}\n"
	digest := checkedDigest(t, adopted)

	_, schema := operation(t, http.MethodGet, schemaPath, "", nil)
	if schema.Get("capabilities.save").Bool() || !schema.Get("capabilities.options.claude_extra_usage").Bool() ||
		schema.Get("schema.$defs.payer_rule.properties.payer_scope.pattern").Str != "^sel-[0-9a-f]{24}$" {
		t.Fatal(schema.Get("capabilities").Raw)
	}
	draft := `{"version":1,"claude_extra_usage":[{"account_reference":"acc_SyntheticPayer","model":"claude-opus-5-5","mode":"standard","payer_scope":"` + sel + `","automatic":true}]}`
	status, valid := validate(t, draft)
	if status != http.StatusOK || valid.Get("digest").Str != digest ||
		valid.Get("effective.claude_extra_usage").Raw != `[{"account_reference":"acc_SyntheticPayer","model":"claude-opus-5-5","mode":"standard","payer_scope":"`+sel+`","manual":false,"automatic":true}]` {
		t.Fatalf("%d %s", status, valid.Raw)
	}
	status, preview := previewDraft(t, draft, opusRequest)
	if status != http.StatusOK || preview.Get("digest").Str != digest {
		t.Fatalf("%d %s", status, preview.Raw)
	}
	status, label := validate(t, strings.Replace(draft, sel, "team-laptop", 1))
	if status != http.StatusUnprocessableEntity || label.Get("errors").Raw != `[{"path":"policy.claude_extra_usage[0].payer_scope","code":"invalid_name"}]` ||
		strings.Contains(label.Raw, "team-laptop") {
		t.Fatalf("%d %s", status, label.Raw)
	}
	for _, body := range []string{schema.Raw, valid.Raw, preview.Raw} {
		if strings.Contains(body, scope) {
			t.Fatal("the caller scope left the plugin")
		}
	}
	unchanged := func(snap gjson.Result) {
		t.Helper()
		data, err := os.ReadFile(p.file)
		if err != nil || string(data) != string(backup) || snap.Get("policy.mode").Str != "legacy" || len(activeRules()) != 0 ||
			!reflect.DeepEqual(p.fields, form) {
			t.Fatalf("a draft took effect: %s, rules %v", snap.Get("policy").Raw, activeRules())
		}
	}
	_, snap := operation(t, http.MethodGet, "/v0/management/quota-pilot/snapshot", "", nil)
	unchanged(snap)
	unchanged(p.load(string(backup), true))
	p.firstTurn("after-restart", true)

	active := p.load(adopted, false)
	if active.Get("policy.mode").Str != "policy" || active.Get("policy.digest").Str != digest || active.Get("policy.rejection").Exists() ||
		active.Get("policy.ignored_fields").Raw != `["fallback_map","idle_poll_minutes"]` || active.Get("config.idle_poll_minutes").Int() != 10 ||
		len(p.fields) != 0 || len(activeRules()) != 1 || strings.Contains(active.Raw, scope) {
		t.Fatal(active.Raw)
	}
	p.firstTurn("adopted", false)

	restored := p.load(string(backup), false)
	data, err := os.ReadFile(p.file)
	if err != nil || string(data) != string(backup) {
		t.Fatal("the legacy file was not restored byte for byte")
	}
	unchanged(restored)
	p.firstTurn("restored", true)
}
