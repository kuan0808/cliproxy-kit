package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// Reading quota through the host: before a blind pick, to confirm a reset, and what follows one.
// Every figure and token here is made up.

// twoClaudeAccounts puts two Claude accounts on the fake host, a's week resetting in six days and
// b's tomorrow, each 70% left.
func twoClaudeAccounts(h *poolHost) {
	h.files = []pluginapi.HostAuthFileEntry{
		{ID: "claude-a.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
		{ID: "claude-b.json", AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
	}
	h.usage = map[string]func() (int, string){
		"claude-a.json": usageResetting("claude", "", 6*24*time.Hour),
		"claude-b.json": usageResetting("claude", "", 24*time.Hour),
	}
}

// pickOf is the account the plugin's scheduler picks for a Claude session's main turn among the
// accounts offered, as the host asks it.
func pickOf(t *testing.T, session string, offered ...string) string {
	t.Helper()
	cands := make([]pluginapi.SchedulerAuthCandidate, 0, len(offered))
	for _, id := range offered {
		cands = append(cands, pluginapi.SchedulerAuthCandidate{ID: id, Provider: "claude"})
	}
	raw, _ := json.Marshal(pluginapi.SchedulerPickRequest{Provider: "claude", Model: "claude-opus-5-5", Candidates: cands,
		Options: pluginapi.SchedulerOptions{Metadata: map[string]any{"canonical_session_id": "claude:" + session}}})
	out, err := pick(raw)
	if err != nil {
		t.Fatal(err)
	}
	var env struct {
		Result pluginapi.SchedulerPickResponse
	}
	if err := json.Unmarshal(out, &env); err != nil {
		t.Fatal(err)
	}
	return env.Result.AuthID
}

// credOf is the account as the page's snapshot shows it.
func credOf(t *testing.T, snap core.Snapshot, id string) *core.CredView {
	t.Helper()
	for _, pv := range snap.Providers {
		for _, c := range pv.Credentials {
			if c.ID == id {
				return c
			}
		}
	}
	t.Fatalf("%s is not in the snapshot", id)
	return nil
}

// A failed quota read is its account's, not the plugin's: the account says why until it is read
// again, and the plugin's own error line stays clear.
func TestAFailedReadSaysWhyOnItsAccountUntilItReadsAgain(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		h.usage["claude-a.json"] = func() (int, string) { return http.StatusForbidden, `{}` }
		pollOnce(t.Context(), 0, false)
		snap := state.Build()
		if a := credOf(t, snap, "claude-a.json"); a.ReadFailure != "refused" || a.ReadStatus != http.StatusForbidden {
			t.Fatalf("a's read failure = %q %d, want refused 403", a.ReadFailure, a.ReadStatus)
		}
		if b := credOf(t, snap, "claude-b.json"); b.ReadFailure != "" {
			t.Fatalf("b read, yet says %q", b.ReadFailure)
		}
		if snap.LastError != "" {
			t.Fatalf("an account's failed read became the plugin's error: %q", snap.LastError)
		}
		h.usage["claude-a.json"] = usageOK("claude", "")
		time.Sleep(14 * time.Hour)
		pollOnce(t.Context(), 0, false)
		if a := credOf(t, state.Build(), "claude-a.json"); a.ReadFailure != "" || a.ReadStatus != 0 {
			t.Fatalf("a read again, yet says %q %d", a.ReadFailure, a.ReadStatus)
		}
	})
}

// The plugin's own error says when it happened, and goes once the read that failed works again.
func TestThePluginsErrorGoesOnceTheSameReadWorks(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		failing := true
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if failing && method == pluginabi.MethodHostAuthList {
				return nil, errors.New("host busy")
			}
			return h.call(method, payload)
		}
		failedAt := time.Now()
		pollOnce(t.Context(), 0, false)
		snap := state.Build()
		if snap.LastError != "auth list: host busy" || !snap.LastErrorAt.Equal(failedAt) {
			t.Fatalf("error = %q at %v, want auth list: host busy at %v", snap.LastError, snap.LastErrorAt, failedAt)
		}
		failing = false
		time.Sleep(time.Minute)
		pollOnce(t.Context(), 0, false)
		if snap := state.Build(); snap.LastError != "" || !snap.LastErrorAt.IsZero() {
			t.Fatalf("the list read works again, yet the error stays: %q at %v", snap.LastError, snap.LastErrorAt)
		}
	})
}

// After a quiet spell every reading is stale, so a new session's pick would go by account id: it
// reads the accounts first, within its short deadline, and goes by what it read. A session in use
// on its account picks at once, reading nothing.
func TestAPickAfterAQuietSpellReadsTheQuotaFirst(t *testing.T) {
	pickReads := func() []core.LogEntry {
		var out []core.LogEntry
		for _, e := range state.TakeLog() {
			if e.Ev == core.EventPickRead {
				out = append(out, e)
			}
		}
		return out
	}
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		if pollOnce(t.Context(), 0, false); h.reads["claude-a.json"] != 1 || h.reads["claude-b.json"] != 1 {
			t.Fatalf("first poll read %v", h.reads)
		}
		if got := pickOf(t, "busy", "claude-a.json", "claude-b.json"); got != "claude-b.json" {
			t.Fatalf("fresh pick = %s, want claude-b.json, whose week resets first", got)
		}
		state.Observe(core.Usage{Provider: "claude", Model: "claude-opus-5-5", SessionID: "claude:busy", AuthID: "claude-b.json", RequestedAt: time.Now()})

		time.Sleep(26 * time.Minute) // no request, so no reading: both go stale
		state.TakeLog()
		if got := pickOf(t, "after-lunch", "claude-a.json", "claude-b.json"); got != "claude-b.json" {
			t.Fatalf("pick after a quiet spell = %s, want claude-b.json", got)
		}
		if reads := pickReads(); len(reads) != 1 || !reads[0].OK || reads[0].Session != "after-lunch" {
			t.Fatalf("pick-read lines %+v", reads)
		}
		if h.reads["claude-a.json"] != 2 || h.reads["claude-b.json"] != 2 {
			t.Fatalf("the pick after a quiet spell read %v, want each account read again", h.reads)
		}

		time.Sleep(26 * time.Minute)
		state.Observe(core.Usage{Provider: "claude", Model: "claude-opus-5-5", SessionID: "claude:busy", AuthID: "claude-b.json", RequestedAt: time.Now()})
		if got := pickOf(t, "busy", "claude-a.json", "claude-b.json"); got != "claude-b.json" {
			t.Fatalf("a session in use moved to %s", got)
		}
		if h.reads["claude-a.json"] != 2 || h.reads["claude-b.json"] != 2 || len(pickReads()) != 0 {
			t.Fatalf("a session in use waited for a read: %v", h.reads)
		}
	})
}

// While the proxy sees traffic the poll loop reads every account each idle_poll_minutes: a read
// for /pool between its polls, which reads only the accounts due, does not put its poll off.
func TestAReadForThePoolDoesNotPutTheLoopsPollOff(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		acceptKey("sk-made-up")
		reads := func() map[string]int {
			h.mu.Lock()
			defer h.mu.Unlock()
			return maps.Clone(h.reads)
		}
		busy := func() {
			state.Observe(core.Usage{Provider: "claude", Model: "claude-opus-5-5", SessionID: "claude:busy", AuthID: "claude-b.json", RequestedAt: time.Now()})
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer synctest.Wait()
		defer cancel()
		busy()
		go pollLoop(ctx)
		time.Sleep(6 * time.Second) // the loop's first poll
		synctest.Wait()
		if got := reads(); got["claude-a.json"] != 1 || got["claude-b.json"] != 1 {
			t.Fatalf("first poll read %v", got)
		}
		time.Sleep(9 * time.Minute)
		busy()
		if status, body := poolGet(t, "sk-made-up", url.Values{"model": {"claude-opus-5-5"}}); status != http.StatusOK {
			t.Fatalf("pool = %d %s", status, body)
		}
		if got := reads(); got["claude-a.json"] != 1 || got["claude-b.json"] != 1 {
			t.Fatalf("the pool read accounts read 9 minutes ago: %v", got)
		}
		time.Sleep(90 * time.Second) // the loop's poll falls due 10 minutes after its last
		synctest.Wait()
		if got := reads(); got["claude-a.json"] != 2 || got["claude-b.json"] != 2 {
			t.Fatalf("10 minutes on, the loop read %v, want each account again", got)
		}
	})
}

func TestAResetInPlaceSettlesBetweenDefaultPolls(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		reset := time.Now().Add(72 * time.Hour).UTC().Format(time.RFC3339)
		h.usage["claude-a.json"] = func() (int, string) {
			used := 0
			if h.reads["claude-a.json"] == 1 {
				used = 100
			}
			return http.StatusOK, fmt.Sprintf(`{"seven_day":{"utilization":%d,"resets_at":%q}}`, used, reset)
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer synctest.Wait()
		defer cancel()
		state.Observe(core.Usage{Provider: "claude", SessionID: "claude:busy", AuthID: "claude-b.json", RequestedAt: time.Now()})
		go pollLoop(ctx)
		time.Sleep(10*time.Minute + 40*time.Second)
		synctest.Wait()
		if h.reads["claude-a.json"] != 2 || len(h.cleared) != 0 {
			t.Fatalf("before settlement: reads %v, clears %v", h.reads, h.cleared)
		}
		time.Sleep(6 * time.Minute)
		synctest.Wait()
		if h.reads["claude-a.json"] != 2 || !slices.Equal(h.cleared, []string{"1"}) {
			t.Fatalf("want one clear without a third poll: reads %v, clears %v", h.reads, h.cleared)
		}
	})
}

// A reset in place that Refresh reads waits for a reading that agrees, a minute on. While the
// proxy is quiet the poll loop reads nothing for it: Refresh a minute on confirms it, and with no
// reading the wait takes it.
func TestAResetInPlaceIsConfirmedByTheNextReadingAMinuteOn(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		reset := time.Now().Add(3 * 24 * time.Hour).UTC().Format(time.RFC3339)
		used := 100
		h.usage["claude-a.json"] = func() (int, string) {
			return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":10,"resets_at":%q},"seven_day":{"utilization":%d,"resets_at":%q}}`,
				time.Now().Add(time.Hour).UTC().Format(time.RFC3339), used, reset)
		}
		setUsed := func(u int) {
			h.mu.Lock()
			defer h.mu.Unlock()
			used = u
		}
		weekly := func() core.WindowView {
			t.Helper()
			for _, w := range credOf(t, state.Build(), "claude-a.json").Windows {
				if w.Kind == core.KindWeekly {
					return w
				}
			}
			t.Fatal("a has no weekly window")
			return core.WindowView{}
		}
		readsOfA := func() int {
			h.mu.Lock()
			defer h.mu.Unlock()
			return h.reads["claude-a.json"]
		}
		cleared := func() []string {
			h.mu.Lock()
			defer h.mu.Unlock()
			return slices.Clone(h.cleared)
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer synctest.Wait()
		defer cancel()
		go pollLoop(ctx)
		time.Sleep(6 * time.Second) // the loop's first read
		synctest.Wait()
		if w := weekly(); w.Remaining != 0 {
			t.Fatalf("a's week before the reset: %+v", w)
		}
		time.Sleep(10 * time.Minute)   // no request: the loop rests
		setUsed(0)                     // the owner reset it in place: the provider keeps the reset time
		pollOnce(ctx, minRepoll, true) // Refresh
		if w := weekly(); w.Remaining != 0 || w.Confirming == nil || w.Confirming.Remaining != 1 {
			t.Fatalf("right after Refresh: %+v confirming %+v", w, w.Confirming)
		}
		before := readsOfA()
		time.Sleep(90 * time.Second)
		synctest.Wait()
		if got := readsOfA() - before; got != 0 {
			t.Fatalf("the loop read a %d times while the proxy was quiet", got)
		}
		if w := weekly(); w.Remaining != 0 || w.Confirming == nil || len(cleared()) != 0 {
			t.Fatalf("90 s on with no reading: %+v confirming %+v, cleared %v", w, w.Confirming, cleared())
		}
		pollOnce(ctx, minRepoll, true) // Refresh again confirms it
		if w := weekly(); w.Remaining != 1 || w.Confirming != nil || !slices.Equal(cleared(), []string{"1"}) {
			t.Fatalf("after the second Refresh: %+v confirming %+v, cleared %v", w, w.Confirming, cleared())
		}

		// The week is used again, then reset in place again, and no reading follows the fall.
		setUsed(30)
		time.Sleep(time.Minute)
		pollOnce(ctx, minRepoll, true)
		time.Sleep(time.Minute)
		setUsed(0)
		pollOnce(ctx, minRepoll, true)
		before = readsOfA()
		time.Sleep(6 * time.Minute)
		synctest.Wait()
		if got := readsOfA() - before; got != 0 {
			t.Fatalf("the loop read a %d times while the proxy was quiet", got)
		}
		if w := weekly(); w.Remaining != 1 || w.Confirming != nil || !slices.Equal(cleared(), []string{"1", "1"}) {
			t.Fatalf("after the wait: %+v confirming %+v, cleared %v", w, w.Confirming, cleared())
		}
	})
}

// Once a reset in place is taken, the plugin asks the proxy to clear its own cooldown on that
// account, once, and writes no line of it to the usage log. A failed clear is the plugin's error
// until a clear of that account works.
func TestAResetInPlaceClearsTheProxysCooldownOnThatAccount(t *testing.T) {
	for _, fails := range []bool{false, true} {
		withPoolHost(t, func(t *testing.T, h *poolHost) {
			twoClaudeAccounts(h)
			h.clearFails = fails
			reset := time.Now().Add(3 * 24 * time.Hour).UTC().Format(time.RFC3339)
			used := 100
			h.usage["claude-a.json"] = func() (int, string) {
				return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":10,"resets_at":%q},"seven_day":{"utilization":%d,"resets_at":%q}}`,
					time.Now().Add(time.Hour).UTC().Format(time.RFC3339), used, reset)
			}
			setUsed := func(u int) {
				h.mu.Lock()
				defer h.mu.Unlock()
				used = u
			}
			cleared := func() []string {
				h.mu.Lock()
				defer h.mu.Unlock()
				return slices.Clone(h.cleared)
			}
			pollOnce(t.Context(), 0, false)
			time.Sleep(10 * time.Minute)
			setUsed(0)                             // the owner reset it in place
			pollOnce(t.Context(), minRepoll, true) // Refresh reads the fall
			if got := cleared(); len(got) != 0 {
				t.Fatalf("cleared %v before the reset was confirmed", got)
			}
			state.TakeLog()
			time.Sleep(61 * time.Second)
			pollOnce(t.Context(), minRepoll, true) // and confirms it a minute on
			if got := cleared(); !slices.Equal(got, []string{"1"}) {
				t.Fatalf("cleared %v, want a's index 1", got)
			}
			var lines []core.LogEntry
			for _, e := range state.TakeLog() {
				if e.Ev != "" {
					lines = append(lines, e)
				}
			}
			if len(lines) != 1 || lines[0].Ev != core.EventCooldownClear || lines[0].Account != "claude-a.json" || lines[0].OK == fails || lines[0].Counts() {
				t.Fatalf("event lines %+v, want one cooldown-clear of claude-a.json, ok %v", lines, !fails)
			}
			if lastError := state.Build().LastError; fails != strings.HasPrefix(lastError, "reset cooldown 1: ") {
				t.Fatalf("fails %v, last error %q", fails, lastError)
			}
			time.Sleep(61 * time.Second)
			pollOnce(t.Context(), minRepoll, true)
			if got := cleared(); len(got) != 1 {
				t.Fatalf("cleared again: %v", got)
			}

			// The next clear of that account works: the error of the failed one goes.
			h.mu.Lock()
			h.clearFails = false
			h.mu.Unlock()
			setUsed(30)
			time.Sleep(61 * time.Second)
			pollOnce(t.Context(), minRepoll, true)
			setUsed(0)
			time.Sleep(61 * time.Second)
			pollOnce(t.Context(), minRepoll, true)
			time.Sleep(61 * time.Second)
			pollOnce(t.Context(), minRepoll, true)
			if got := cleared(); !slices.Equal(got, []string{"1", "1"}) {
				t.Fatalf("cleared %v after the second reset, want a's index twice", got)
			}
			if lastError := state.Build().LastError; lastError != "" {
				t.Fatalf("a clear of a worked, yet the error stays: %q", lastError)
			}
		})
	}
}

func must(b []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return b
}
