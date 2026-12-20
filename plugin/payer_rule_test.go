package main

import (
	"net/http"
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
	x.Seen(scope, time.Now())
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
// revocation, a restart alike. A rejected reload keeps the last good policy but
// suspends its rules: the file that was turned away may have meant to revoke one.
func TestPayerRulesFollowTheActivePolicy(t *testing.T) {
	p := newPanel(t)
	sel, _ := madeUpPrincipal(t)
	want := []policy.PayerRule{{AccountReference: "acc_SyntheticPayer", Model: "claude-opus-5-5", Mode: "standard", PayerScope: sel, Automatic: true}}
	withRule := "policy: {idle_poll_minutes: 12, claude_extra_usage: [" + payerRuleYAML(sel, ", automatic: true") + "]}\n"
	revoked := "policy: {idle_poll_minutes: 12}\n"
	check := func(snap gjson.Result, digest string, rules []policy.PayerRule, rejection string) {
		t.Helper()
		if snap.Get("policy.digest").Str != digest || !reflect.DeepEqual(activeRules(), rules) ||
			snap.Get("policy.rejection.path").Str != rejection {
			t.Fatalf("want %s %v rejected at %q: %s, rules %v", digest, rules, rejection, snap.Get("policy").Raw, activeRules())
		}
	}

	cold := p.load(strings.Replace(withRule, "mode: standard", "mode: fast", 1), true)
	check(cold, "", nil, "policy.claude_extra_usage[0].mode")

	good := checkedDigest(t, withRule)
	check(p.load(withRule, true), good, want, "")

	hot := p.load(strings.Replace(withRule, sel, "team-laptop", 1), false)
	check(hot, good, nil, "policy.claude_extra_usage[0].payer_scope")
	if hot.Get("config.idle_poll_minutes").Int() != 12 || strings.Contains(hot.Raw, "team-laptop") {
		t.Fatal(hot.Raw)
	}
	check(p.load(withRule, false), good, want, "")

	check(p.load(revoked, false), checkedDigest(t, revoked), nil, "")
	check(p.load(revoked, true), checkedDigest(t, revoked), nil, "")
	check(p.load(withRule, true), good, want, "")

}
func TestPreviewingAPayerRuleGrantsNothing(t *testing.T) {
	p := newPanel(t)
	p.load("policy: {}", true)
	sel, scope := madeUpPrincipal(t)
	digest := checkedDigest(t, "policy: {claude_extra_usage: ["+payerRuleYAML(sel, ", automatic: true")+"]}")
	_, schema := operation(t, http.MethodGet, schemaPath, "", nil)
	if !schema.Get("capabilities.options.claude_extra_usage").Bool() ||
		schema.Get("schema.$defs.payer_rule.properties.payer_scope.pattern").Str != "^sel-[0-9a-f]{24}$" {
		t.Fatal(schema.Get("capabilities").Raw)
	}
	draft := `{"claude_extra_usage":[{"account_reference":"acc_SyntheticPayer","model":"claude-opus-5-5","mode":"standard","payer_scope":"` + sel + `","automatic":true}]}`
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
	if len(activeRules()) != 0 {
		t.Fatal("preview activated a payer rule")
	}
}
