package main

import (
	"encoding/json"
	"net/http"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// Converting the four legacy fields to a policy (docs/architecture.md, "Converting the legacy
// settings"), driven through the convert and validate operations, the loader and the band as the
// page, the file and a band reach them. Every value here is made up.

const convertPath = "/v0/management/quota-pilot/convert"

func convert(t *testing.T, body string) (int, gjson.Result) {
	t.Helper()
	return operation(t, http.MethodPost, convertPath, body, nil)
}

// convertedYAML is the plugin settings a conversion writes: the policy alone, the four fields gone.
func convertedYAML(t *testing.T, policy gjson.Result) string {
	t.Helper()
	if !policy.IsObject() {
		t.Fatalf("no converted policy: %s", policy.Raw)
	}
	return "policy: " + policy.Raw + "\n"
}

// The shipped example from the panel's own description (claude: codex:<model>) with the three other
// fields, on a session that has a live route to Codex from the menu.
const shippedLegacy = "min_five_hour_left_percent: 31\nidle_poll_minutes: 12\ncontext_lengths: {gpt-6.3-astra: 272000}\n" + oldRule

func TestConvertTheShippedExample(t *testing.T) {
	f := newTransferFixture(t, shippedLegacy)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("legacy alert %q", got)
	}
	if ack := f.route(transferMenu); ack.Status != "applied" {
		t.Fatalf("menu route: %+v", ack)
	}
	// What the page reads: the running fields as a draft, beside each model's outcome.
	status, doc := convert(t, `{"schema_version":1}`)
	if status != 200 || !doc.Get("running").Bool() {
		t.Fatalf("convert %d %s", status, doc.Raw)
	}
	p := doc.Get("policy")
	if p.Get("version").Int() != 1 || p.Get("min_five_hour_left_percent").Float() != 31 || p.Get("idle_poll_minutes").Int() != 12 ||
		p.Get(`context_lengths.gpt-6\.3-astra`).Int() != 272000 || p.Get("transfer.mode").Str != "suggest" ||
		p.Get(`fallback_map.claude:\*`).Raw != `[{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]` || len(p.Get("fallback_map").Map()) != 1 {
		t.Fatalf("converted policy %s", p.Raw)
	}
	if got := doc.Get("flags").Raw; got != `[{"code":"covers","key":"claude","source":"claude:*","models":["claude-opus-5-5"]}]` {
		t.Fatalf("flags %s", got)
	}
	opus := doc.Get(`outcomes.#(model=="claude-opus-5-5")`)
	if !opus.Get("same").Bool() || opus.Get("legacy").Raw != `[{"provider":"codex","model":"gpt-5-sol","kind":"alert"}]` ||
		opus.Get("policy").Raw != opus.Get("legacy").Raw || opus.Get("source").Str != "claude:*" || opus.Get("legacy_key").Str != "claude" {
		t.Fatalf("outcome %s", opus.Raw)
	}
	if doc.Get(`outcomes.#(provider=="codex")`).Exists() {
		t.Fatalf("a model the map does not decide: %s", doc.Get("outcomes").Raw)
	}
	if status, v := validate(t, p.Raw); status != 200 || !v.Get("valid").Bool() {
		t.Fatalf("converted policy does not validate: %d %s", status, v.Raw)
	}
	// Converting, comparing, validating and previewing write nothing: the legacy fields still run.
	if status, _ := previewDraft(t, p.Raw, opusRequest); status != 200 {
		t.Fatal(status)
	}
	if mode := state.Config().Policy.Mode; mode != "legacy" || f.session().Route == nil || f.session().Route.Model != transferMenu {
		t.Fatalf("a conversion changed what runs: %s", mode)
	}
	// Explicit off in the draft: the outcome says so, before anything runs.
	off, _ := json.Marshal(map[string]any{"version": 1, "transfer": map[string]string{"mode": "off"}, "fallback_map": p.Get("fallback_map").Value()})
	_, offDoc := convert(t, `{"schema_version":1,"policy":`+string(off)+`}`)
	if got := offDoc.Get(`outcomes.#(model=="claude-opus-5-5")`); got.Get("same").Bool() || got.Get("policy.0.kind").Str != "off" {
		t.Fatalf("off outcome %s", got.Raw)
	}
	// Adopted as the conversion writes it: the equivalent alert stays, the live route goes on, and
	// the panel no longer edits the four fields.
	f.load(convertedYAML(t, p))
	if st := state.Config().Policy; st.Mode != "policy" || len(legacyFields()) != 0 {
		t.Fatalf("after conversion %+v", st)
	}
	if v := f.session(); v.Route == nil || v.Route.Model != transferMenu || v.RouteNote != "" {
		t.Fatalf("conversion changed the live route: %+v", v)
	}
	manualRequest(t, "s1", transferSource, transferMain, transferMenu, "")
	if ack := f.send(map[string]string{"action": "unroute"}); ack.Status != "applied" {
		t.Fatalf("back: %+v", ack)
	}
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("conversion lost the equivalent alert: %q", got)
	}
	if ack := f.route(transferAlert); ack.Status != "applied" {
		t.Fatalf("alert route after conversion: %+v", ack)
	}
	digest := state.Config().Policy.Digest
	// A cached panel form saves a flat field beside the policy: ignored, the policy still runs.
	f.load("min_five_hour_left_percent: 40\n" + convertedYAML(t, p))
	if st := state.Config(); st.Policy.Mode != "policy" || st.Policy.Digest != digest || st.MinFiveHourLeftPercent != 31 ||
		!slices.Equal(st.Policy.IgnoredFields, []string{"min_five_hour_left_percent"}) {
		t.Fatalf("a stale form overrode the policy: %+v", st.Policy)
	}
	// The backup put back: every original field, the old alert, the menu route and the four controls.
	f.load(shippedLegacy)
	if st := state.Config(); st.Policy.Mode != "legacy" || len(legacyFields()) != 4 || st.MinFiveHourLeftPercent != 31 || st.IdlePollMinutes != 12 {
		t.Fatalf("restore %+v", st.Policy)
	}
	if ack := f.send(map[string]string{"action": "unroute"}); ack.Status != "applied" {
		t.Fatalf("back after restore: %+v", ack)
	}
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("restored alert %q", got)
	}
}

// Without the evidence of the legacy settings running before the policy (the policy loaded first,
// or the saved record lost), the converted step stays inactive and says so; the backup brings the
// alert back.
func TestConvertWithLostEvidence(t *testing.T) {
	f := newTransferFixture(t, oldRule)
	_, doc := convert(t, `{"schema_version":1}`)
	converted := convertedYAML(t, doc.Get("policy"))
	f.load("")
	f.load(converted)
	if got := f.alert(); got != "" {
		t.Fatalf("a policy minted the alert without the legacy record: %q", got)
	}
	if got := f.step(doc.Get("policy").Raw); got != core.StepCrossing {
		t.Fatalf("step %q", got)
	}
	f.load(oldRule)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("restored alert %q", got)
	}
}

// Each key's chain is written out on its own, up to the first model on another provider, and what
// cannot be said the same way is named. Every registered model ends where it did.
func TestConvertExpandsEachChain(t *testing.T) {
	f := newTransferFixture(t, `fallback_map:
  claude-fable: claude-opus-5-5
  claude-opus: claude-sonnet-5-1
  claude-sonnet: codex:gpt-5-sol
  codex: gpt-6.1-sol
  claude-haiku: gemini-3-pro
`)
	state.UpdateRegistry([]core.Registered{
		{ID: "a", Provider: "claude", Models: []string{"claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-1", "claude-haiku-4-5"}},
		{ID: "b", Provider: "codex", Models: []string{"gpt-5-sol", "gpt-6.1-sol"}},
	})
	status, doc := convert(t, `{"schema_version":1}`)
	if status != 200 {
		t.Fatalf("%d %s", status, doc.Raw)
	}
	want := map[string]string{
		`claude:claude-fable\*`:  `[{"provider":"claude","model":"claude-opus-5-5","mode":"auto"},{"provider":"claude","model":"claude-sonnet-5-1","mode":"auto"},{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]`,
		`claude:claude-opus\*`:   `[{"provider":"claude","model":"claude-sonnet-5-1","mode":"auto"},{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]`,
		`claude:claude-sonnet\*`: `[{"provider":"codex","model":"gpt-5-sol","mode":"ask"}]`,
		`codex:\*`:               `[{"provider":"codex","model":"gpt-6.1-sol","mode":"auto"}]`,
		`codex:gpt-6\.1-sol`:     `[]`,
		`claude:claude-haiku\*`:  `[]`,
	}
	rules := doc.Get("policy.fallback_map")
	for key, order := range want {
		if got := rules.Get(key).Raw; got != order {
			t.Errorf("%s: %s, want %s", key, got, order)
		}
	}
	if len(rules.Map()) != len(want) {
		t.Errorf("rules %s", rules.Raw)
	}
	// A step that asks only ever ends an order, so a second step that does not ask is automatic.
	for source, order := range rules.Map() {
		for at, step := range order.Array() {
			if step.Get("mode").Str == "ask" && at != len(order.Array())-1 {
				t.Errorf("%s: a step that asks before the end: %s", source, order.Raw)
			}
		}
	}
	flags := map[string]bool{}
	for _, flag := range doc.Get("flags").Array() {
		flags[flag.Get("code").Str+" "+flag.Get("key").Str+" "+flag.Get("models").Raw] = true
		if flag.Get("blocking").Bool() != (flag.Get("code").Str == "skips_unserved") {
			t.Errorf("blocking flag %s", flag.Raw)
		}
	}
	for _, flag := range []string{
		`covers claude-fable ["claude-fable-5-2"]`,
		`covers codex ["gpt-5-sol","gpt-6.1-sol"]`,
		`beyond_crossing claude-fable ["gpt-6.1-sol"]`,
		`beyond_crossing claude-sonnet ["gpt-6.1-sol"]`,
		`skips_unserved claude-fable ["claude-opus-5-5","claude-sonnet-5-1"]`,
		`loop codex ["gpt-6.1-sol"]`,
		`own_key codex ["gpt-6.1-sol"]`,
		`unresolved_target claude-haiku ["gemini-3-pro"]`,
	} {
		if !flags[flag] {
			t.Errorf("missing flag %s in %s", flag, doc.Get("flags").Raw)
		}
	}
	if flags[`skips_unserved claude-opus ["claude-sonnet-5-1","gpt-5-sol"]`] {
		t.Errorf("one automatic step before a crossing blocks: %s", doc.Get("flags").Raw)
	}
	// With every step served each model ends where it did; with the first of two automatic steps
	// served by no account, the legacy settings stop there and the policy goes on to the second.
	differ := []string{}
	for _, o := range doc.Get("outcomes").Array() {
		if !o.Get("same").Bool() {
			differ = append(differ, o.Get("model").Str+" "+o.Get("unserved").Str)
		}
	}
	if want := []string{"claude-fable-5-2 claude-opus-5-5"}; !slices.Equal(differ, want) {
		t.Errorf("differing outcomes %q, want %q", differ, want)
	}
	if !doc.Get(`outcomes.#(model=="claude-fable-5-2").legacy.2`).Exists() {
		t.Fatalf("Fable's chain: %s", doc.Get("outcomes").Raw)
	}
	if status, v := validate(t, doc.Get("policy").Raw); status != 200 {
		t.Fatalf("converted chains do not validate: %d %s", status, v.Raw)
	}
	// A reciprocal pair has no policy spelling: the draft keeps both and the plugin turns it away.
	f.load("fallback_map:\n  claude-fable: claude-opus-5-5\n  claude-opus: claude-fable-5-2\n")
	_, doc = convert(t, `{"schema_version":1}`)
	if status, v := validate(t, doc.Get("policy").Raw); status != 422 || !strings.Contains(v.Get("errors").Raw, "automatic_cycle") {
		t.Fatalf("reciprocal pair: %d %s", status, v.Raw)
	}
	// Keys that cannot be told apart, or that no prefix can say, block the conversion.
	f.load("fallback_map:\n  Claude-Fable: claude-opus-5-5\n  claude-fable: claude-sonnet-5-1\n  cl: claude-opus-5-5\n  zz: claude-opus-5-5\n")
	_, doc = convert(t, `{"schema_version":1}`)
	for _, flag := range []string{"ambiguous_key claude-fable", "ambiguous_key cl", "unknown_provider zz"} {
		code, key, _ := strings.Cut(flag, " ")
		if !doc.Get(`flags.#(key=="`+key+`")`).Get("blocking").Bool() || doc.Get(`flags.#(key=="`+key+`").code`).Str != code {
			t.Errorf("%s: %s", flag, doc.Get("flags").Raw)
		}
	}
	if n := len(doc.Get("policy.fallback_map").Map()); n != 0 {
		t.Errorf("a blocked key was converted: %s", doc.Get("policy.fallback_map").Raw)
	}
}

// The legacy settings stop at a fallback no account serves (fallbackLocked); a policy skips such a
// step and tries the next (stepLocked). A chain that goes on past its first automatic step is
// compared in that state too and blocks the conversion; ended at that step, it converts, and the two
// agree with every step served and with it unserved.
func TestConvertComparesAnUnservedStep(t *testing.T) {
	f := newTransferFixture(t, "fallback_map:\n  claude-fable: claude-opus-5-5\n  claude-opus: claude-sonnet-5-1\n")
	state.UpdateRegistry([]core.Registered{{ID: "a", Provider: "claude", Models: []string{"claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-1"}}})
	_, doc := convert(t, `{"schema_version":1}`)
	flag := doc.Get(`flags.#(code=="skips_unserved")#`)
	if len(flag.Array()) != 1 || flag.Get("0.key").Str != "claude-fable" || flag.Get("0.models").Raw != `["claude-opus-5-5","claude-sonnet-5-1"]` || !flag.Get("0.blocking").Bool() {
		t.Fatalf("flags %s", doc.Get("flags").Raw)
	}
	rows := doc.Get(`outcomes.#(model=="claude-fable-5-2")#`).Array()
	if len(rows) != 3 || rows[0].Get("unserved").Exists() || !rows[0].Get("same").Bool() {
		t.Fatalf("Fable's rows %s", doc.Get("outcomes").Raw)
	}
	for at, want := range map[int][2]string{
		1: {`[{"provider":"claude","model":"claude-opus-5-5","kind":"unserved"}]`,
			`[{"provider":"claude","model":"claude-opus-5-5","kind":"unserved"},{"provider":"claude","model":"claude-sonnet-5-1","kind":"auto"}]`},
		2: {`[{"provider":"claude","model":"claude-opus-5-5","kind":"auto"},{"provider":"claude","model":"claude-sonnet-5-1","kind":"unserved"}]`,
			`[{"provider":"claude","model":"claude-opus-5-5","kind":"auto"},{"provider":"claude","model":"claude-sonnet-5-1","kind":"unserved"}]`},
	} {
		row := rows[at]
		if row.Get("legacy").Raw != want[0] || row.Get("policy").Raw != want[1] || row.Get("same").Bool() != (at == 2) {
			t.Errorf("row %d: %s", at, row.Raw)
		}
	}
	if opus := doc.Get(`outcomes.#(model=="claude-opus-5-5")#`).Array(); len(opus) != 2 || !opus[0].Get("same").Bool() || !opus[1].Get("same").Bool() {
		t.Errorf("Opus's one-step chain: %s", doc.Get("outcomes").Raw)
	}
	// The owner ends Fable's chain at its first fallback: nothing blocks, and every row agrees.
	f.load("fallback_map:\n  claude-fable: claude-opus-5-5\n")
	_, doc = convert(t, `{"schema_version":1}`)
	if doc.Get(`flags.#(blocking==true)`).Exists() || doc.Get(`flags.#(code=="skips_unserved")`).Exists() {
		t.Fatalf("flags %s", doc.Get("flags").Raw)
	}
	rows = doc.Get(`outcomes.#(model=="claude-fable-5-2")#`).Array()
	if len(rows) != 2 || rows[1].Get("unserved").Str != "claude-opus-5-5" || rows[1].Get("legacy").Raw != `[{"provider":"claude","model":"claude-opus-5-5","kind":"unserved"}]` {
		t.Fatalf("Fable's rows %s", doc.Get("outcomes").Raw)
	}
	for _, o := range doc.Get("outcomes").Array() {
		if !o.Get("same").Bool() {
			t.Errorf("outcome differs: %s", o.Raw)
		}
	}
	if status, v := validate(t, doc.Get("policy").Raw); status != 200 {
		t.Fatalf("%d %s", status, v.Raw)
	}
}

// At runtime, with the automatic step before a crossing served by no account, the legacy settings and
// the converted policy both stop there and the band offers neither the step nor the mapped alert;
// with it served and used up, both offer the alert. Ending a longer chain at its first automatic
// step by pointing that step's own entry at the crossing keeps the step's alert too.
func TestConvertedUnservedStepOffersNoAlert(t *testing.T) {
	const legacy = "fallback_map:\n  claude-opus: claude-sonnet-5-1\n  claude-sonnet: codex:gpt-5-sol\n"
	f := newTransferFixture(t, legacy)
	_, doc := convert(t, `{"schema_version":1}`)
	if doc.Get(`flags.#(blocking==true)`).Exists() {
		t.Fatalf("flags %s", doc.Get("flags").Raw)
	}
	row := doc.Get(`outcomes.#(unserved=="claude-sonnet-5-1")`)
	if !row.Get("same").Bool() || row.Get("policy").Raw != `[{"provider":"claude","model":"claude-sonnet-5-1","kind":"unserved"}]` {
		t.Fatalf("unserved row %s", doc.Get("outcomes").Raw)
	}
	converted := convertedYAML(t, doc.Get("policy"))
	if got := f.alert(); got != "" {
		t.Fatalf("legacy offered %q past an unserved step", got)
	}
	f.load(converted)
	if got := f.alert(); got != "" {
		t.Fatalf("the converted policy offered %q past an unserved step", got)
	}
	_, preview := previewDraft(t, doc.Get("policy").Raw, opusRequest)
	if r := preview.Get("preview.replacement"); r.Get("outcome").Str == "replace" || r.Get("steps.0.outcome").Str != "skipped" {
		t.Fatalf("replacement %s", r.Raw)
	}
	// A draft the reader edited to ask for the crossing at once: with Sonnet unserved the record's
	// alert stops at Sonnet all the same, so neither the comparison nor the band offers it.
	opusAsks := map[string]any{"version": 1, "fallback_map": map[string]any{
		"claude:claude-opus*": []map[string]string{{"provider": "codex", "model": transferAlert, "mode": "ask"}}}}
	draft, _ := json.Marshal(opusAsks)
	f.load(legacy)
	_, doc = convert(t, `{"schema_version":1,"policy":`+string(draft)+`}`)
	row = doc.Get(`outcomes.#(unserved=="claude-sonnet-5-1")`)
	if !row.Exists() || strings.Contains(row.Get("policy").Raw, `"alert"`) {
		t.Fatalf("edited draft's unserved row %s", doc.Get("outcomes").Raw)
	}
	f.load("policy: " + string(draft) + "\n")
	if got := f.alert(); got != "" {
		t.Fatalf("the edited draft offered %q past an unserved step", got)
	}
	// Served and used up on every account: both go on to the crossing and offer its alert.
	state.UpdateRegistry([]core.Registered{{ID: "a", Provider: "claude", Models: []string{transferSource, "claude-sonnet-5-1"}},
		{ID: "a2", Provider: "claude", Models: []string{transferSource, "claude-sonnet-5-1"}},
		{ID: "b", Provider: "codex", Models: []string{transferAlert, transferMenu}}})
	f.load(legacy)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("legacy alert %q", got)
	}
	f.load(converted)
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("converted alert %q", got)
	}
	// A longer chain through Opus blocks; pointing Opus's own entry at the crossing ends it at its
	// first step, and Opus keeps its alert once converted.
	f.load("fallback_map:\n  claude-fable: claude-opus-5-5\n" + strings.TrimPrefix(legacy, "fallback_map:\n"))
	_, doc = convert(t, `{"schema_version":1}`)
	if !doc.Get(`flags.#(code=="skips_unserved").blocking`).Bool() {
		t.Fatalf("flags %s", doc.Get("flags").Raw)
	}
	edited := "fallback_map:\n  claude-fable: claude-opus-5-5\n  claude-opus: codex:gpt-5-sol\n  claude-sonnet: codex:gpt-5-sol\n"
	f.load(edited)
	_, doc = convert(t, `{"schema_version":1}`)
	if doc.Get(`flags.#(blocking==true)`).Exists() {
		t.Fatalf("flags %s", doc.Get("flags").Raw)
	}
	for _, o := range doc.Get("outcomes").Array() {
		if !o.Get("same").Bool() {
			t.Errorf("outcome differs: %s", o.Raw)
		}
	}
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("edited legacy alert %q", got)
	}
	f.load(convertedYAML(t, doc.Get("policy")))
	if got := f.alert(); got != "codex:"+transferAlert {
		t.Fatalf("the conversion lost Opus's alert: %q", got)
	}
}

// A value the legacy settings run but a policy cannot hold is kept as written, so the draft stays
// turned away at that field until the reader changes it; nothing is rounded or clamped.
func TestConvertKeepsOutOfRangeValues(t *testing.T) {
	newTransferFixture(t, "idle_poll_minutes: 90\nmin_five_hour_left_percent: 31.125\ncontext_lengths: {claude-opus-5-5: 0}\n")
	if cfg := state.Config(); cfg.IdlePollMinutes != 90 || cfg.MinFiveHourLeftPercent != 31.125 {
		t.Fatalf("legacy runs %+v", cfg)
	}
	_, doc := convert(t, `{"schema_version":1}`)
	p := doc.Get("policy")
	if p.Get("idle_poll_minutes").Raw != "90" || p.Get("min_five_hour_left_percent").Raw != "31.125" || p.Get(`context_lengths.claude-opus-5-5`).Raw != "0" {
		t.Fatalf("converted %s", p.Raw)
	}
	status, v := validate(t, p.Raw)
	errs := v.Get("errors").Raw
	if status != 422 || !strings.Contains(errs, "policy.idle_poll_minutes") || !strings.Contains(errs, "policy.min_five_hour_left_percent") ||
		!strings.Contains(errs, "policy.context_lengths") {
		t.Fatalf("%d %s", status, errs)
	}
	var edited map[string]any
	_ = json.Unmarshal([]byte(p.Raw), &edited)
	edited["idle_poll_minutes"] = 60
	edited["min_five_hour_left_percent"] = 31.13
	edited["context_lengths"] = map[string]any{}
	body, _ := json.Marshal(edited)
	if status, v := validate(t, string(body)); status != 200 {
		t.Fatalf("edited %d %s", status, v.Raw)
	}
	// A field left out runs its default and stays out; an explicit zero is kept to be changed.
	newTransferFixture(t, "min_five_hour_left_percent: 0\n")
	_, doc = convert(t, `{"schema_version":1}`)
	if doc.Get("policy.min_five_hour_left_percent").Raw != "0" || doc.Get("policy.idle_poll_minutes").Raw != "10" {
		t.Fatalf("converted %s", doc.Get("policy").Raw)
	}
}

// The page sends the four fields as it read them from the file: the answer says whether they are
// what runs. Anything but the four, or no legacy settings at all, is turned away.
func TestConvertComparesTheFileWithWhatRuns(t *testing.T) {
	newTransferFixture(t, "idle_poll_minutes: 12\n"+oldRule)
	for body, running := range map[string]bool{
		`{"schema_version":1,"settings":{"fallback_map":{"claude":"codex:gpt-5-sol"},"idle_poll_minutes":12}}`: true,
		`{"schema_version":1,"settings":{"fallback_map":{"claude":"codex:gpt-5-sol"},"idle_poll_minutes":13}}`: false,
		`{"schema_version":1,"settings":{"fallback_map":{"claude":"codex:gpt-5-sol"}}}`:                        false,
	} {
		status, doc := convert(t, body)
		if status != 200 || doc.Get("running").Bool() != running {
			t.Errorf("%s: %d %s", body, status, doc.Raw)
		}
	}
	for body, code := range map[string]string{
		`{"schema_version":1,"settings":{"enabled":true,"idle_poll_minutes":12}}`: "unknown_field",
		`{"schema_version":1,"settings":{"policy":{"version":1}}}`:                "unknown_field",
		`{"schema_version":1,"settings":{"api_key":"x"}}`:                         "secret_data",
		`{"schema_version":1,"settings":{}}`:                                      "not_legacy",
		`{"schema_version":2}`:                                                    "unsupported_version",
	} {
		if status, doc := convert(t, body); status != 400 || doc.Get("errors.0.code").Str != code {
			t.Errorf("%s: %d %s", body, status, doc.Raw)
		}
	}
	load(t, "policy: {version: 1}\n")
	if status, doc := convert(t, `{"schema_version":1}`); status != 409 || doc.Get("errors.0.code").Str != "not_legacy" {
		t.Errorf("under a policy: %d %s", status, doc.Raw)
	}
	if status, _ := operation(t, http.MethodGet, convertPath, "", nil); status != http.StatusMethodNotAllowed && status != http.StatusNotFound {
		t.Errorf("GET convert: %d", status)
	}
}

// The schema answer carries the running fields as a draft while they run, and nothing else then.
func TestSchemaCarriesTheConversion(t *testing.T) {
	newTransferFixture(t, "idle_poll_minutes: 90\n")
	_, doc := operation(t, http.MethodGet, schemaPath, "", nil)
	if doc.Get("active.mode").Str != "legacy" || doc.Get("active.converted.policy.idle_poll_minutes").Int() != 90 || doc.Get("active.effective").Exists() {
		t.Fatalf("legacy schema %s", doc.Get("active").Raw)
	}
	load(t, "policy: {version: 1}\n")
	_, doc = operation(t, http.MethodGet, schemaPath, "", nil)
	if doc.Get("active.converted").Exists() {
		t.Fatalf("policy schema %s", doc.Get("active").Raw)
	}
}

// S4 across a conversion: the legacy header-only first turn keeps its same-provider fallback through
// a conversion's draft, its comparison and a rejected activation; the adopted conversion requires
// the caller's scope; putting the four fields back restores the header-only turn.
func TestConvertedFirstTurnAndRollback(t *testing.T) {
	up := &sent{}
	s := pluginService(t, 0, map[string][]upstreamReply{"A": up.replies("A", 8, false)})
	headerOnly := func(session string) string {
		t.Helper()
		raw, _ := json.Marshal(pluginapi.ModelRouteRequest{SourceFormat: "claude", RequestedModel: fableModel, AvailableProviders: []string{"claude", "codex"},
			Headers: http.Header{"X-Claude-Code-Session-Id": {session}}, Body: []byte(fableTurn())})
		out, err := route(raw)
		var env struct{ Result pluginapi.ModelRouteResponse }
		if err != nil || json.Unmarshal(out, &env) != nil {
			t.Fatal(err)
		}
		return env.Result.TargetModel
	}
	load(t, legacyYAML)
	fableUsedUp(t, s)
	status, doc := convert(t, `{"schema_version":1}`)
	fable := doc.Get(`outcomes.#(model=="` + fableModel + `")`)
	if status != 200 || !fable.Get("same").Bool() || fable.Get("policy.0.kind").Str != "auto" || fable.Get("policy.0.model").Str != contractModel {
		t.Fatalf("convert %d %s", status, doc.Raw)
	}
	if status, _ := previewDraft(t, doc.Get("policy").Raw, `{"provider":"claude","model":"`+fableModel+`","client":"claude","format":"claude","purpose":"main"}`); status != 200 {
		t.Fatal(status)
	}
	if got := headerOnly("draft"); got != contractModel {
		t.Fatalf("legacy after a conversion draft: %q", got)
	}
	raw, _ := json.Marshal(map[string][]byte{"config_yaml": []byte("policy: {version: 2}\n")})
	if err := configure(raw); err != nil || state.Config().Policy.Rejection == nil {
		t.Fatalf("activation not rejected: %v", err)
	}
	if got := headerOnly("rejected"); got != contractModel {
		t.Fatalf("legacy after a rejected activation: %q", got)
	}
	load(t, convertedYAML(t, doc.Get("policy")))
	if got := headerOnly("policy"); got != "" {
		t.Fatalf("the adopted conversion replaced a header-only turn with %q", got)
	}
	sendIdentity(t, s, messages, fableTurn(), nativeHeaders(messages, contractKey), false)
	if got := up.list(); got != "A "+contractModel {
		t.Fatalf("a scoped main turn under the conversion: upstream saw %q", got)
	}
	load(t, legacyYAML)
	if got := headerOnly("restored"); got != contractModel {
		t.Fatalf("restored legacy: %q", got)
	}
}

// A form the panel drew while the four fields ran cannot override the conversion once it runs, and
// the backup taken before it puts the form and every field back.
func TestStaleFormAfterConversion(t *testing.T) {
	p := newPanel(t)
	p.load(shippedLegacy, true)
	form := p.fields
	backup, err := os.ReadFile(p.file)
	if err != nil {
		t.Fatal(err)
	}
	status, doc := convert(t, `{"schema_version":1}`)
	if status != 200 || !doc.Get("running").Bool() {
		t.Fatalf("convert %d %s", status, doc.Raw)
	}
	active := p.load(convertedYAML(t, doc.Get("policy")), false)
	if active.Get("policy.mode").Str != "policy" || len(p.fields) != 0 {
		t.Fatal(active)
	}
	stale := p.patch(form, "idle_poll_minutes", 44)
	if stale.Get("policy.digest").Str != active.Get("policy.digest").Str || stale.Get("config.idle_poll_minutes").Int() != 12 || stale.Get("policy.ignored_fields.0").Str != "idle_poll_minutes" {
		t.Fatal(stale)
	}
	restored := p.load(string(backup), true)
	if restored.Get("policy.mode").Str != "legacy" || !reflect.DeepEqual(p.fields, form) || restored.Get("config.idle_poll_minutes").Int() != 12 || restored.Get("config.min_five_hour_left_percent").Float() != 31 || restored.Get("context_lengths.gpt-6\\.3-astra").Int() != 272000 {
		t.Fatal(restored)
	}
}
