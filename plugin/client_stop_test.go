package main

// Ticket 32 through the whole proxy: the stop reason a band and the session resource carry, and a
// switch checked when it is applied, not when the account was offered. Synthetic accounts, key and
// session; only the upstream is a stand-in.

import (
	"net/http"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/tidwall/gjson"
)

// The band and the owner's session read say the same stop reason, with the proxy's own cooldown
// end, never qualified; a ready pool gives neither one.
func TestTheBandAndTheSessionSayTheSameStop(t *testing.T) {
	s := pluginService(t, 0, nil)
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	band := func() gjson.Result {
		h := http.Header{"Authorization": {"Bearer " + contractKey}, "X-Band-Session": {"same"}, "X-Band-Model": {contractModel}}
		status, body := resourceGet(t, "/v0/resource/plugins/quota-pilot/band", h, nil)
		if status != http.StatusOK {
			t.Fatalf("band = %d %s", status, body)
		}
		return gjson.ParseBytes(body)
	}
	if b, doc := band(), func() gjson.Result { _, d := ownedGet(t, s, contractKey, "claude:same", nil); return d }(); b.Get("stop").Exists() || doc.Get("stop").Exists() {
		t.Fatalf("a ready pool: band %s, session %s", b.Get("stop").Raw, doc.Get("stop").Raw)
	}
	until := time.Now().Add(3 * time.Minute).UTC().Truncate(time.Second)
	infos := []core.CredInfo{{ID: s.id("X"), Provider: "codex"}}
	for _, name := range []string{"A", "B", "C"} {
		infos = append(infos, core.CredInfo{ID: s.id(name), Provider: "claude", Unavailable: true, NextRetryAfter: until})
	}
	state.UpdateInventory(infos)
	_, doc := ownedGet(t, s, contractKey, "claude:same", nil)
	b := band()
	for name, stop := range map[string]gjson.Result{"band": b.Get("stop"), "session": doc.Get("stop")} {
		at, err := time.Parse(time.RFC3339, stop.Get("retry_at").Str)
		if stop.Get("code").Str != core.StopCooling || err != nil || !at.Equal(until) || stop.Get("qualified").Bool() ||
			stop.Get("model").Str != contractModel || stop.Get("reason").Str == "" {
			t.Fatalf("%s stop = %s, want cooling until %v", name, stop.Raw, until)
		}
	}
	if b.Get("stop").Raw != doc.Get("stop").Raw {
		t.Fatalf("the band says %s, the session %s", b.Get("stop").Raw, doc.Get("stop").Raw)
	}
}

// An account offered when the session was read and used up before the switch arrives is refused
// when the switch is applied: the binding, its generation and the next turn's account stay.
func TestASwitchIsCheckedWhenApplied(t *testing.T) {
	s := pluginService(t, 0, nil)
	s.scheduler.answer = pluginPick
	owner := nativeHeaders(messages, contractKey)
	sendIdentity(t, s, messages, mainClaude, owner, false)
	first := s.servedBy(t, 1)
	to := "B"
	if first == "B" {
		to = "C"
	}
	_, doc := ownedGet(t, s, contractKey, "claude:same", nil)
	generation, bound := uint64(doc.Get("session.generation").Uint()), doc.Get("session.auth_id").Str
	reset := time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	state.ReadUsage(s.id(to), "claude", []byte(`{"five_hour":{"utilization":10},"seven_day":{"utilization":100,"resets_at":"`+reset+`"}}`), time.Now())
	_, doc = ownedGet(t, s, contractKey, "claude:same", switchTo(s, "late", to, generation))
	if doc.Get("ack.status").Str != "rejected" || doc.Get("ack.reason").Str != core.OwnedUnavailable ||
		doc.Get("session.generation").Uint() != generation || doc.Get("session.auth_id").Str != bound {
		t.Fatalf("a switch to a used-up account = %s", doc.Raw)
	}
	sendIdentity(t, s, messages, mainClaude, owner, false)
	if got := s.servedBy(t, 2); got != first {
		t.Fatalf("the next turn ran on %s, not the kept %s", got, first)
	}
}
