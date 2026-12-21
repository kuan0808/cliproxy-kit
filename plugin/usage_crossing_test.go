package main

import (
	"encoding/json"
	"math"
	"net/url"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

// A session that crossed providers, through the usage route as the page asks it. Accounts,
// sessions and every figure are made up.

const (
	crossClaude = "claude-cross@example.com.json"
	crossCodex  = "codex-cross@example.com.json"
	crossOpus   = "claude-opus-5-5"
	crossAstra  = "gpt-6.3-astra"
)

type crossLeg struct {
	Client            string        `json:"client"`
	RequestedProvider string        `json:"requested_provider"`
	RequestedModel    string        `json:"requested_model"`
	Provider          string        `json:"provider"`
	Model             string        `json:"model"`
	Route             string        `json:"route"`
	Attempts          int           `json:"attempts"`
	Failed            int           `json:"failed"`
	Tokens            attemptTokens `json:"tokens"`
	First             int64         `json:"first"`
	Last              int64         `json:"last"`
}

type crossSession struct {
	ID        string             `json:"id"`
	Requests  int                `json:"requests"`
	Tokens    attemptTokens      `json:"tokens"`
	UsedBy    map[string]float64 `json:"used_by"`
	Metered   bool               `json:"metered"`
	Providers []string           `json:"providers"`
	Legs      []crossLeg         `json:"legs"`
}

type crossReport struct {
	Mode   string `json:"mode"`
	Totals map[string]struct {
		Used      float64 `json:"used"`
		Known     bool    `json:"known"`
		BeforeLog float64 `json:"before_log"`
		Outside   float64 `json:"outside"`
	} `json:"totals"`
	Projects []struct {
		Sessions []crossSession `json:"sessions"`
	} `json:"projects"`
}

// crossLog is the two-provider scenario: a Claude Code session asks for Opus, two replies come from
// Claude, then the user routes it to Astra, whose account answers four and fails once while its weekly
// reading stays flat. Beside it a Codex session and a Claude session each keep to one provider, a
// session from before lines named what was asked crosses too, and one Claude rise no request explains.
func crossLog(now time.Time) []core.LogEntry {
	at := func(d time.Duration) int64 { return now.Add(d).UnixMilli() }
	used := func(f float64) *float64 { return &f }
	resetClaude, resetCodex := at(70*time.Hour), at(100*time.Hour)
	poll := func(d time.Duration, account, provider string, u float64, reset int64) core.LogEntry {
		return core.LogEntry{T: at(d), Account: account, Provider: provider, Poll: true, Used7d: used(u), Reset7: reset}
	}
	reply := func(d time.Duration, session, account, provider, model, requested, client, route string) core.LogEntry {
		return core.LogEntry{T: at(d), Session: session, Account: account, Provider: provider, Model: model,
			Requested: requested, Client: client, Route: route, Method: core.AccountingMethod,
			Input: 500, Output: 2000, CacheRead: 8000, CacheWrite: 300}
	}
	opus := func(d time.Duration) core.LogEntry {
		return reply(d, "s-cross", crossClaude, "claude", crossOpus, crossOpus, core.ClientClaude, core.RouteNone)
	}
	astra := func(d time.Duration) core.LogEntry {
		return reply(d, "s-cross", crossCodex, "codex", crossAstra, crossOpus, core.ClientClaude, core.RouteUser)
	}
	fastConfirmed, fastUnknown := astra(-2*time.Hour), astra(-110*time.Minute)
	fastConfirmed.TierAsked, fastConfirmed.TierServed = "priority", "priority"
	fastUnknown.TierAsked = "priority"
	failed := core.LogEntry{T: at(-105 * time.Minute), Session: "s-cross", Account: crossCodex, Provider: "codex", Model: crossAstra,
		Requested: crossOpus, Client: core.ClientClaude, Route: core.RouteUser, Method: core.AccountingMethod, Poll: true, F: core.FailServer, St: 502}
	old := func(d time.Duration, account, provider, model string) core.LogEntry {
		return core.LogEntry{T: at(d), Session: "s-old", Account: account, Provider: provider, Model: model, Output: 1000}
	}
	return []core.LogEntry{
		poll(-3*time.Hour, crossClaude, "claude", 0.10, resetClaude),
		poll(-3*time.Hour, crossCodex, "codex", 0.30, resetCodex),
		opus(-170 * time.Minute),
		opus(-165 * time.Minute),
		poll(-160*time.Minute, crossClaude, "claude", 0.12, resetClaude),
		astra(-140 * time.Minute),
		astra(-130 * time.Minute),
		fastConfirmed,
		fastUnknown,
		failed,
		poll(-100*time.Minute, crossCodex, "codex", 0.30, resetCodex),
		reply(-90*time.Minute, "x-solo", crossCodex, "codex", crossAstra, crossAstra, core.ClientCodex, core.RouteNone),
		poll(-85*time.Minute, crossCodex, "codex", 0.30, resetCodex),
		reply(-80*time.Minute, "s-solo", crossClaude, "claude", crossOpus, crossOpus, core.ClientClaude, core.RouteNone),
		poll(-70*time.Minute, crossClaude, "claude", 0.13, resetClaude),
		old(-60*time.Minute, crossClaude, "claude", crossOpus),
		old(-55*time.Minute, crossCodex, "codex", crossAstra),
		poll(-50*time.Minute, crossClaude, "claude", 0.14, resetClaude),
		poll(-30*time.Minute, crossClaude, "claude", 0.16, resetClaude),
	}
}

// crossUsage answers the usage route over crossLog for one scope and range.
func crossUsage(t *testing.T, now time.Time, scope, rng string) (crossReport, map[string]json.RawMessage) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	t.Cleanup(func() { state = saved })
	state = core.New(newBootID(), nil)
	state.UpdateInventory([]core.CredInfo{
		{ID: crossClaude, Provider: "claude", Email: "dana@example.com"},
		{ID: crossCodex, Provider: "codex", Email: "eli@example.com"},
	})
	appendLines(crossLog(now))
	raw, err := usageResponse(url.Values{"account": {scope}, "range": {rng}, "tz": {"UTC"}})
	if err != nil {
		t.Fatal(err)
	}
	var envelope struct{ Result struct{ Body []byte } }
	var doc crossReport
	if json.Unmarshal(raw, &envelope) != nil || json.Unmarshal(envelope.Result.Body, &doc) != nil {
		t.Fatalf("unreadable: %s", raw)
	}
	// Each session row as it was written, to tell an absent key from an empty one.
	var rows struct {
		Projects []struct {
			Sessions []json.RawMessage `json:"sessions"`
		} `json:"projects"`
	}
	_ = json.Unmarshal(envelope.Result.Body, &rows)
	written := map[string]json.RawMessage{}
	for _, p := range rows.Projects {
		for _, s := range p.Sessions {
			var id struct{ ID string }
			_ = json.Unmarshal(s, &id)
			written[id.ID] = s
		}
	}
	return doc, written
}

func (r crossReport) session(t *testing.T, id string) crossSession {
	t.Helper()
	for _, p := range r.Projects {
		for _, s := range p.Sessions {
			if s.ID == id {
				return s
			}
		}
	}
	t.Fatalf("no session %s in %+v", id, r.Projects)
	return crossSession{}
}

func sumLegTokens(legs []crossLeg) attemptTokens {
	var sum attemptTokens
	for _, l := range legs {
		sum.Input += l.Tokens.Input
		sum.Output += l.Tokens.Output
		sum.CacheRead += l.Tokens.CacheRead
		sum.CacheWrite += l.Tokens.CacheWrite
	}
	return sum
}

// Among all providers a session that crossed lists each way it was served, first first: two Opus
// replies on Claude, then four Astra replies and a failure on Codex that the user's route sent there
// for an Opus request. Each attempt counts once, on the leg that served it, so the legs add up to the
// session's own requests and tokens.
func TestASessionThatCrossedProvidersListsEachServingLegOnce(t *testing.T) {
	now := time.Now().Truncate(time.Minute)
	doc, _ := crossUsage(t, now, "all", "week")
	if doc.Mode != "all" {
		t.Fatalf("mode %q", doc.Mode)
	}
	s := doc.session(t, "s-cross")
	if len(s.Legs) != 2 {
		t.Fatalf("legs = %+v", s.Legs)
	}
	claude, codex := s.Legs[0], s.Legs[1]
	if claude.Provider != "claude" || claude.Model != crossOpus || claude.RequestedModel != crossOpus || claude.RequestedProvider != "claude" ||
		claude.Route != core.RouteNone || claude.Client != core.ClientClaude || claude.Attempts != 2 || claude.Failed != 0 {
		t.Errorf("first leg = %+v, want two Opus replies on Claude", claude)
	}
	if codex.Provider != "codex" || codex.Model != crossAstra || codex.RequestedModel != crossOpus || codex.RequestedProvider != "claude" ||
		codex.Route != core.RouteUser || codex.Attempts-codex.Failed != 4 || codex.Failed != 1 {
		t.Errorf("second leg = %+v, want four Astra replies and one failure routed by the user", codex)
	}
	if claude.First != now.Add(-170*time.Minute).UnixMilli() || claude.Last != now.Add(-165*time.Minute).UnixMilli() ||
		codex.First != now.Add(-140*time.Minute).UnixMilli() || codex.Last != now.Add(-105*time.Minute).UnixMilli() {
		t.Errorf("legs run %d..%d and %d..%d", claude.First, claude.Last, codex.First, codex.Last)
	}
	if s.Requests != 6 || sumLegTokens(s.Legs) != s.Tokens {
		t.Errorf("session has %d requests and %+v tokens; its legs add %+v", s.Requests, s.Tokens, sumLegTokens(s.Legs))
	}
	if want := []string{"claude", "codex"}; len(s.Providers) != 2 || s.Providers[0] != want[0] || s.Providers[1] != want[1] {
		t.Errorf("providers = %v", s.Providers)
	}
}

// Each provider's quota stays in its own unit. Claude's measured rise went to the two Opus replies
// alone; Codex's reading never rose after the Astra replies, so the session has no Codex part, not a
// zero one. Claude's first reading stays apart as used before it and its unexplained rise as
// unmatched.
func TestACrossingSessionsQuotaStaysWithEachProvider(t *testing.T) {
	doc, _ := crossUsage(t, time.Now().Truncate(time.Minute), "all", "week")
	s := doc.session(t, "s-cross")
	if math.Abs(s.UsedBy["claude"]-0.02) > 1e-9 {
		t.Errorf("Claude part %v, want the 0.02 rise", s.UsedBy["claude"])
	}
	if _, ok := s.UsedBy["codex"]; ok {
		t.Errorf("Codex part %v from a flat reading; want none", s.UsedBy["codex"])
	}
	claude, codex := doc.Totals["claude"], doc.Totals["codex"]
	if math.Abs(claude.BeforeLog-0.10) > 1e-9 || math.Abs(claude.Outside-0.02) > 1e-9 || math.Abs(claude.Used-0.16) > 1e-9 {
		t.Errorf("Claude totals %+v, want 0.16 used, 0.10 before the first reading, 0.02 unmatched", claude)
	}
	if !codex.Known || math.Abs(codex.Used-0.30) > 1e-9 || math.Abs(codex.BeforeLog-0.30) > 1e-9 {
		t.Errorf("Codex totals %+v, want the flat 0.30, all of it from before the first reading", codex)
	}
}

// A session that kept to one provider is written as it always was, with no legs; a line from before
// lines named what was asked still shows where it was served, and the request as not known.
func TestOnlySessionsThatCrossedCarryLegs(t *testing.T) {
	doc, written := crossUsage(t, time.Now().Truncate(time.Minute), "all", "week")
	for _, id := range []string{"x-solo", "s-solo"} {
		var keys map[string]json.RawMessage
		if err := json.Unmarshal(written[id], &keys); err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if _, ok := keys["legs"]; ok {
			t.Errorf("%s kept to one provider and has legs: %s", id, written[id])
		}
	}
	old := doc.session(t, "s-old")
	if len(old.Legs) != 2 || old.Legs[0].Provider != "claude" || old.Legs[1].Provider != "codex" ||
		old.Legs[0].RequestedModel != "" || old.Legs[1].Route != "" || old.Legs[0].Attempts != 1 {
		t.Errorf("s-old legs = %+v", old.Legs)
	}
}

// Legs belong to the view of every provider: a provider's own report keeps to that provider.
func TestAProvidersOwnReportHasNoLegs(t *testing.T) {
	_, written := crossUsage(t, time.Now().Truncate(time.Minute), "provider:codex", "week")
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(written["s-cross"], &keys); err != nil {
		t.Fatal(err)
	}
	if _, ok := keys["legs"]; ok {
		t.Errorf("provider:codex lists legs: %s", written["s-cross"])
	}
}

// Fast is weighed as it was asked, confirmed or not: two Fast requests whose tier the provider did and
// did not confirm draw alike, 2.5 times a standard one, as the method has always said.
func TestConfirmedAndUnknownFastWeighAlike(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	t.Cleanup(func() { state = saved })
	state = core.New(newBootID(), nil)
	state.UpdateInventory([]core.CredInfo{{ID: crossCodex, Provider: "codex", Email: "eli@example.com"}})
	now := time.Now().Truncate(time.Minute)
	at := func(d time.Duration) int64 { return now.Add(d).UnixMilli() }
	used := func(f float64) *float64 { return &f }
	reset := at(100 * time.Hour)
	ask := func(d time.Duration, session, asked, served string) core.LogEntry {
		return core.LogEntry{T: at(d), Session: session, Account: crossCodex, Provider: "codex", Model: crossAstra, Output: 1000, TierAsked: asked, TierServed: served}
	}
	appendLines([]core.LogEntry{
		{T: at(-3 * time.Hour), Account: crossCodex, Provider: "codex", Poll: true, Used7d: used(0.20), Reset7: reset},
		ask(-170*time.Minute, "fast-confirmed", "priority", "priority"),
		ask(-165*time.Minute, "fast-unknown", "priority", ""),
		ask(-160*time.Minute, "standard", "auto", "default"),
		{T: at(-150 * time.Minute), Account: crossCodex, Provider: "codex", Poll: true, Used7d: used(0.26), Reset7: reset},
	})
	raw, err := usageResponse(url.Values{"account": {"all"}, "range": {"week"}, "tz": {"UTC"}})
	if err != nil {
		t.Fatal(err)
	}
	var envelope struct{ Result struct{ Body []byte } }
	var doc crossReport
	if json.Unmarshal(raw, &envelope) != nil || json.Unmarshal(envelope.Result.Body, &doc) != nil {
		t.Fatalf("unreadable: %s", raw)
	}
	for id, want := range map[string]float64{"fast-confirmed": 0.025, "fast-unknown": 0.025, "standard": 0.01} {
		if got := doc.session(t, id).UsedBy["codex"]; math.Abs(got-want) > 1e-9 {
			t.Errorf("%s: Codex part %v, want %v", id, got, want)
		}
	}
}

func TestUsageShowsTheReturnToTheFirstProvider(t *testing.T) {
	now := time.Now()
	crossUsage(t, now, "all", "7d")
	appendLines([]core.LogEntry{{T: now.Add(-time.Minute).UnixMilli(), Session: "s-cross",
		Account: crossClaude, Provider: "claude", Model: crossOpus, Requested: crossOpus,
		Client: core.ClientClaude, Route: core.RouteNone, Output: 123}})
	_, body := resourceGet(t, "/v0/management/quota-pilot/usage", nil, url.Values{"account": {"all"}, "range": {"7d"}})
	var report crossReport
	if err := json.Unmarshal(body, &report); err != nil {
		t.Fatal(err)
	}
	s := report.session(t, "s-cross")
	if len(s.Legs) != 3 || s.Legs[0].Attempts != 2 || s.Legs[1].Attempts != 5 || s.Legs[1].Failed != 1 ||
		s.Legs[2].Provider != "claude" || s.Legs[2].Attempts != 1 || sumLegTokens(s.Legs) != s.Tokens {
		t.Fatalf("expected two Claude attempts, five Codex including a failure, one Claude: %+v", s.Legs)
	}
}
