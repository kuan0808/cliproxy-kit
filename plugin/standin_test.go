package main

// Stand-in data for the README's Forecast and ledger screenshots, made by the plugin's own code from an
// invented usage log: every identity is fictional, every email @example.com. It runs only when
// STANDIN_OUT names a directory, which gets timeline-7d.json, timeline-14d.json, timeline-38d.json
// and snapshot.json; scripts/dev/serve-standin.ts serves them with the built page (see "Stand-in
// screenshots" in docs/architecture.md). Every time is set from now, so each run draws the same
// picture whatever the hour.

import (
	"encoding/json"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
	"unique"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

func TestStandIn(t *testing.T) {
	out := os.Getenv("STANDIN_OUT")
	if out == "" {
		t.Skip("STANDIN_OUT not set")
	}
	t.Setenv("HOME", t.TempDir())
	resetLogIndex()
	t.Cleanup(resetLogIndex)
	saved := state
	state = core.New(newBootID(), nil)
	t.Cleanup(func() { state = saved })

	now := time.Now().Truncate(time.Minute)
	const day = 24 * time.Hour
	type acct struct {
		id, email, provider, plan string
		rate                      float64       // weekly part used per active hour
		next                      time.Duration // next weekly reset from now
		from, until               time.Duration // first and last line, from now
		fable                     float64       // Fable's part of the week used per active hour, 0 for none
	}
	accounts := []acct{
		{"claude-ada@example.com.json", "ada@example.com", "claude", "max", 0.0105, 58 * time.Hour, -38 * day, 0, 0.012},
		{"claude-bo@example.com.json", "bo@example.com", "claude", "max", 0.0115, 125 * time.Hour, -38 * day, 0, 0.007},
		{"claude-cy@example.com.json", "cy@example.com", "claude", "max", 0.016, 98 * time.Hour, -3 * day, 0, 0.009},
		{"claude-dee@example.com.json", "dee@example.com", "claude", "max", 0.009, 77 * time.Hour, -38 * day, -5 * day, 0},
		{"codex-eve@example.com.json", "eve@example.com", "codex", "pro", 0.007, 70 * time.Hour, -38 * day, 0, 0},
		{"codex-fay@example.com.json", "fay@example.com", "codex", "pro", 0.0095, 140 * time.Hour, -38 * day, 0, 0},
	}
	var held []core.CredInfo
	for i, a := range accounts {
		if a.until == 0 {
			held = append(held, core.CredInfo{ID: a.id, Index: strconv.Itoa(i + 1), Provider: a.provider, Email: a.email})
		}
	}
	state.UpdateInventory(held)
	// A fallback to another provider, whose target the Codex accounts serve: the ledger's footer
	// names it with the band's offer.
	state.SetConfig(core.Config{FallbackMap: map[string]string{"claude": "codex:gpt-6.2-sol"}})
	var served []core.Registered
	for _, c := range held {
		models := []string{"claude-fable-5-2", "claude-opus-5-5"}
		if c.Provider == "codex" {
			models = []string{"gpt-6.2-sol", "gpt-6.3-astra"}
		}
		served = append(served, core.Registered{ID: c.ID, Provider: c.Provider, Models: models})
	}
	state.UpdateRegistry(served)

	var lines []core.LogEntry
	last := map[string][2]float64{} // weekly and 5-hour used at the last reading
	for _, a := range accounts {
		lines = append(lines, core.LogEntry{T: now.Add(a.from).UnixMilli(), Account: a.id, Provider: a.provider, Poll: true, Plan: a.plan})
		used, fableUsed, five := 0.0, 0.0, 0.0
		reset0, limited := false, false
		var fiveEnd time.Time
		reset := now.Add(a.next)
		for reset.After(now.Add(a.from)) {
			reset = reset.Add(-7 * day)
		}
		// Read every ten minutes while in use, as the plugin polls; the hour's use spread over them.
		const step = 10 * time.Minute
		for h := now.Add(a.from); !h.After(now.Add(a.until)); h = h.Add(step) {
			if !h.Before(reset) {
				reset, used, fableUsed = reset.Add(7*day), 0, 0
			}
			// Each day the 8 hours ending 10 hours before now go unread, as a night does: nothing is
			// used and nothing polls.
			ago := now.Sub(h)
			if ago%day >= 10*time.Hour && ago%day < 18*time.Hour {
				continue
			}
			wave := (1 + 0.6*math.Sin(ago.Seconds()/9000)) * step.Hours()
			used = math.Round(math.Min(1, used+a.rate*wave)*1e4) / 1e4
			fableUsed = math.Round(math.Min(1, fableUsed+a.fable*wave)*1e4) / 1e4
			if !h.Before(fiveEnd) {
				fiveEnd, five = h.Add(5*time.Hour), 0
			}
			five = math.Round(math.Min(1, five+0.07*wave)*1e4) / 1e4
			// ada was reset by hand at the first reading from 26 hours ago, confirmed two minutes on; bo's
			// limit changed at the first from 90 hours ago.
			if a.id == "claude-ada@example.com.json" && !reset0 && !h.Before(now.Add(-26*time.Hour)) {
				used, reset0 = 0, true
				u, u5 := used, five
				lines = append(lines, core.LogEntry{T: h.Add(2 * time.Minute).UnixMilli(), Account: a.id, Provider: a.provider, Poll: true, Used7d: &u, Reset7: reset.UnixMilli(), Used5h: &u5, Reset5: fiveEnd.UnixMilli()})
			}
			if a.id == "claude-bo@example.com.json" && !limited && !h.Before(now.Add(-90*time.Hour)) {
				used, limited = math.Round(used*0.55*1e4)/1e4, true
			}
			u, u5 := used, five
			e := core.LogEntry{T: h.UnixMilli(), Account: a.id, Provider: a.provider, Poll: true, Used7d: &u, Reset7: reset.UnixMilli(), Used5h: &u5, Reset5: fiveEnd.UnixMilli()}
			if a.provider == "codex" {
				e.Used5h, e.Reset5 = nil, 0
			}
			// Fable's own week is read from two days ago, as from the release that logs it.
			if a.fable > 0 && h.After(now.Add(-2*day)) {
				e.X = core.ModelWeeks{{Kind: unique.Make("7d_fable"), Used: fableUsed, Reset: reset.UnixMilli()}}
			}
			lines = append(lines, e)
			if a.fable > 0 {
				lines = append(lines, core.LogEntry{T: h.Add(5 * time.Minute).UnixMilli(), Account: a.id, Provider: a.provider, Session: "s-" + a.email, Model: "claude-fable-5-2", Output: int64(24000 * wave)})
			}
			last[a.id] = [2]float64{used, five}
		}
	}
	appendLines(lines)

	// The live readings the snapshot shows, the same as each held account's last line.
	for _, a := range accounts {
		if a.until != 0 {
			continue
		}
		reset := now.Add(a.next)
		h := http.Header{}
		if a.provider == "claude" {
			h.Set("anthropic-ratelimit-unified-7d-utilization", strconv.FormatFloat(last[a.id][0], 'f', 4, 64))
			h.Set("anthropic-ratelimit-unified-7d-reset", strconv.FormatInt(reset.Unix(), 10))
			h.Set("anthropic-ratelimit-unified-5h-utilization", strconv.FormatFloat(last[a.id][1], 'f', 4, 64))
			h.Set("anthropic-ratelimit-unified-5h-reset", strconv.FormatInt(now.Add(3*time.Hour).Unix(), 10))
		} else {
			h.Set("x-codex-secondary-window-minutes", "10080")
			h.Set("x-codex-secondary-used-percent", strconv.FormatFloat(last[a.id][0]*100, 'f', 2, 64))
			h.Set("x-codex-secondary-reset-at", strconv.FormatInt(reset.Unix(), 10))
		}
		state.Observe(core.Usage{Provider: a.provider, Model: "m", SessionID: a.provider + ":s", AuthID: a.id, RequestedAt: now.Add(-time.Minute), ResponseHeader: h})
	}

	write := func(name string, doc any) {
		body, err := json.MarshalIndent(doc, "", " ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(out, name), body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, rng := range []string{"7d", "14d", "38d"} {
		write("timeline-"+rng+".json", buildTimeline(now.UnixMilli(), rng))
	}
	write("snapshot.json", state.Build())
}
