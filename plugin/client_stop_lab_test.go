package main

// The client-stop lab (docs/architecture.md, "Stop reasons"): the shared in-process proxy, with one
// verified owner's Claude session served through the host's own handlers, put in the stop state
// STOP_LAB_CASE names, its client resources answered live at STOP_LAB_SERVE (host:port) on this
// machine alone, so the real quota-pool, quota-session and a band's read see what a caller sees.
// Synthetic accounts, key and session only; skipped without STOP_LAB_SERVE.

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

func TestClientStopLab(t *testing.T) {
	addr := os.Getenv("STOP_LAB_SERVE")
	if addr == "" {
		t.Skip("STOP_LAB_SERVE not set")
	}
	s := pluginService(t, 0, nil)
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	served := s.servedBy(t, 1)
	if served == "" {
		t.Fatal("the owner's turn was not served")
	}
	ids := []string{s.id("A"), s.id("B"), s.id("C")}
	now := time.Now()
	// held puts the proxy's own cooldown on every Claude account until `for` from now, as its account
	// list says it (unavailable, next_retry_after).
	held := func(until time.Duration) {
		infos := []core.CredInfo{{ID: s.id("X"), Provider: "codex"}}
		for _, id := range ids {
			infos = append(infos, core.CredInfo{ID: id, Provider: "claude", Unavailable: true, NextRetryAfter: now.Add(until)})
		}
		state.UpdateInventory(infos)
	}
	// left takes the session's own account out of the proxy's account list: the session is no longer
	// bound, so its next request is a new pick among the others.
	left := func() {
		infos := []core.CredInfo{{ID: s.id("X"), Provider: "codex"}}
		for _, id := range ids {
			if id != s.id(served) {
				infos = append(infos, core.CredInfo{ID: id, Provider: "claude"})
			}
		}
		state.UpdateInventory(infos)
	}
	failed := func(status int, ago ...time.Duration) {
		for _, id := range ids {
			for _, a := range ago {
				state.Observe(core.Usage{Provider: "claude", Model: contractModel, SessionID: "claude:lab-other", AuthID: id,
					RequestedAt: now.Add(-a), Failed: true, StatusCode: status, Latency: time.Second})
			}
		}
	}
	switch c := os.Getenv("STOP_LAB_CASE"); c {
	case "", "ready":
	case "resting":
		// Two server failures a few seconds apart on each account: each rests for the first rest.
		failed(529, 90*time.Second, 60*time.Second)
	case "left-resting":
		failed(529, 90*time.Second, 60*time.Second)
		left()
	case "left-unknown":
		for _, id := range ids {
			state.ReadUsage(id, "claude", []byte(`{"five_hour":{"utilization":10},"seven_day":{"utilization":100}}`), now.Add(-time.Minute))
		}
		left()
	case "rate":
		failed(429, 30*time.Second)
		held(time.Minute)
	case "cooling":
		held(3 * time.Minute)
	case "unknown":
		// Every account's week read as used up, with no reset given.
		for _, id := range ids {
			state.ReadUsage(id, "claude", []byte(`{"five_hour":{"utilization":10},"seven_day":{"utilization":100}}`), now.Add(-time.Minute))
		}
	case "unserved":
		// The proxy's model list: no account serves the session's model any more.
		var list []core.Registered
		for _, id := range ids {
			list = append(list, core.Registered{ID: id, Provider: "claude", Models: []string{contractOtherModel}})
		}
		state.UpdateRegistry(list)
	default:
		t.Fatalf("STOP_LAB_CASE %q: ready, resting, left-resting, rate, cooling, unknown, left-unknown or unserved", c)
	}
	t.Logf("client resources at http://%s, key %s, session claude:same", addr, contractKey)
	err := http.ListenAndServe(addr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		request, _ := json.Marshal(pluginapi.ManagementRequest{Method: r.Method, Path: r.URL.Path, Query: r.URL.Query(), Headers: r.Header, Body: body})
		out, err := handleMethod(pluginabi.MethodManagementHandle, request)
		var reply struct{ Result pluginapi.ManagementResponse }
		if err != nil || json.Unmarshal(out, &reply) != nil {
			http.Error(w, fmt.Sprintf(`{"error":%q}`, "stand-in failed"), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(reply.Result.StatusCode)
		_, _ = w.Write(reply.Result.Body)
	}))
	t.Fatal(err)
}
