package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

type refreshReply struct {
	Complete     bool
	LoginTimeout bool `json:"login_timeout"`
	Read         int
	Failed       []pollOutcome
}

func postRefresh(t *testing.T) refreshReply {
	t.Helper()
	raw, err := handleMethod(pluginabi.MethodManagementHandle, []byte(`{"Method":"POST","Path":"/v0/management/quota-pilot/refresh"}`))
	var response struct {
		Result struct {
			StatusCode int
			Body       []byte
		}
	}
	var reply refreshReply
	if err != nil || json.Unmarshal(raw, &response) != nil || response.Result.StatusCode != 200 || json.Unmarshal(response.Result.Body, &reply) != nil {
		t.Fatalf("refresh: %s, %v", raw, err)
	}
	return reply
}

func TestRefreshReportsLoginDeadlineOnlyAfterListing(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		files := h.files
		h.files = nil
		if got := postRefresh(t); got.Complete || got.LoginTimeout {
			t.Fatalf("missing inventory: %+v", got)
		}
		h.files = files
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				time.Sleep(21 * time.Second)
			}
			return h.call(method, payload)
		}
		got := postRefresh(t)
		time.Sleep(2 * time.Second)
		if got.Complete || !got.LoginTimeout || len(got.Failed) != 0 || len(h.reads) != 0 {
			t.Fatalf("login timeout: %+v, reads %v", got, h.reads)
		}
	})
}

func TestRefreshReportsSignInsBehindOneFailedRead(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = append(h.files[1:], pluginapi.HostAuthFileEntry{ID: "codex-y.json", AuthIndex: "3", Provider: "codex", Email: "y@example.com"})
		h.usage["codex-x.json"] = func() (int, string) { return 503, "" }
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				return codexLogin(index, "team", "alice", "team")
			}
			return h.call(method, payload)
		}
		got := postRefresh(t)
		if !got.Complete || got.Read != 0 || len(got.Failed) != 1 ||
			got.Failed[0].Label != "x•••" || !slices.Equal(got.Failed[0].AdditionalLabels, []string{"y•••"}) ||
			h.reads["codex-x.json"] != 1 || h.reads["codex-y.json"] != 0 {
			t.Fatalf("Refresh %+v, reads %v", got, h.reads)
		}
	})
}

func TestBlindPickAndPoolLeaveRefreshRunning(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[:1]
		acceptKey("synthetic")
		cancelled := make(chan struct{}, 1)
		var reads int
		callHost = func(method string, payload any) (json.RawMessage, error) {
			switch method {
			case pluginabi.MethodHostHTTPDo:
				if strings.HasSuffix(payload.(map[string]any)["url"].(string), "/usage") {
					reads++
					select {
					case <-time.After(12 * time.Second):
					case <-cancelled:
						return nil, errors.New("cancelled")
					}
				}
			case pluginabi.MethodHostHTTPCancel:
				cancelled <- struct{}{}
			}
			return h.call(method, payload)
		}
		started := time.Now()
		picked := make(chan time.Duration, 1)
		go func() { pickOf(t, "new", "claude-a.json"); picked <- time.Since(started) }()
		synctest.Wait()
		pooled := make(chan time.Duration, 1)
		go func() { poolGet(t, "synthetic", nil); pooled <- time.Since(started) }()
		synctest.Wait()
		result := postRefresh(t)
		pickWait, poolWait := <-picked, <-pooled
		if reads != 1 || pickWait != 2*time.Second || poolWait != 10*time.Second || time.Since(started) != 12*time.Second || result.Read != 1 || !result.Complete || len(result.Failed) != 0 {
			t.Fatalf("reads=%d pick=%s pool=%s Refresh=%s %+v", reads, pickWait, poolWait, time.Since(started), result)
		}
	})
}

func TestRefreshExtendsQueuedPickBeforeLoginLookup(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[:1]
		for range 4 {
			quotaPolls.workers <- struct{}{}
		}
		start := time.Now()
		picked := make(chan time.Duration, 1)
		go func() { pickOf(t, "new", "claude-a.json"); picked <- time.Since(start) }()
		synctest.Wait()
		time.Sleep(1900 * time.Millisecond)
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				time.Sleep(200 * time.Millisecond)
				<-quotaPolls.workers
				time.Sleep(100 * time.Millisecond)
			}
			return h.call(method, payload)
		}
		got := postRefresh(t)
		wait := <-picked
		a := credOf(t, state.Build(), "claude-a.json")
		if wait != 2*time.Second || !got.Complete || got.Read != 1 || len(got.Failed) != 0 ||
			h.reads[a.ID] != 1 || a.ReadFailure != "" || len(a.Windows) != 2 ||
			!a.Windows[0].ObservedAt.Equal(start.Add(2100*time.Millisecond)) {
			t.Fatalf("pick waited %s, Refresh %+v, reads %v, account %+v", wait, got, h.reads, a)
		}
	})
}

func claudeSeatLogin(index string) (json.RawMessage, error) {
	return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: json.RawMessage(`{"access_token":"made-up-` + index + `","account_uuid":"00000000-0000-4000-8000-000000000001","organization_uuid":"00000000-0000-4000-8000-000000000002"}`)})
}

func TestRefreshSeparatesRefusedSeatUntilSignInRecovers(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, tc := range []struct {
		provider string
		status   int
	}{{"claude", 401}, {"codex", 403}} {
		t.Run(tc.provider, func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				h.files = []pluginapi.HostAuthFileEntry{
					{ID: "old.json", AuthIndex: "1", Provider: tc.provider},
					{ID: "new.json", AuthIndex: "2", Provider: tc.provider},
				}
				h.usage["old.json"] = func() (int, string) { return tc.status, "" }
				h.usage["new.json"] = usageOK(tc.provider, "")
				callHost = func(method string, payload any) (json.RawMessage, error) {
					if method == pluginabi.MethodHostAuthGet {
						index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
						if tc.provider == "claude" {
							return claudeSeatLogin(index)
						}
						return codexLogin(index, "team", "alice", "team")
					}
					return h.call(method, payload)
				}
				got := postRefresh(t)
				if !got.Complete || got.Read != 0 || len(got.Failed) != 1 || got.Failed[0].ID != "old.json" ||
					len(got.Failed[0].AdditionalLabels) != 0 || got.Failed[0].Failure != "refused" || got.Failed[0].Status != tc.status || h.reads["new.json"] != 0 {
					t.Fatalf("first Refresh %+v, reads %v", got, h.reads)
				}
				snap := state.Build()
				if credOf(t, snap, "old.json").ReadFailure != "refused" || credOf(t, snap, "new.json").ReadFailure != "" {
					t.Fatalf("shared refusal affected the wrong sign-in: %+v", snap.Providers[tc.provider])
				}
				for i := 1; i <= 2; i++ {
					time.Sleep(26 * time.Minute)
					got = postRefresh(t)
					snap = state.Build()
					old, next := credOf(t, snap, "old.json"), credOf(t, snap, "new.json")
					if !got.Complete || got.Read != 1 || len(got.Failed) != 1 || got.Failed[0].ID != old.ID ||
						got.Failed[0].Status != tc.status || old.ReadFailure != "refused" || old.ReadStatus != tc.status ||
						len(old.Windows) != 0 || next.ReadFailure != "" || len(next.Windows) != 2 ||
						next.Windows[0].Stale || !next.Windows[0].ObservedAt.Equal(time.Now()) ||
						h.reads[old.ID] != i+1 || h.reads[next.ID] != i {
						t.Fatalf("Refresh %+v, reads %v, old %+v, new %+v", got, h.reads, old, next)
					}
				}
				h.files[0], h.files[1] = h.files[1], h.files[0]
				time.Sleep(time.Minute)
				h.usage["new.json"] = func() (int, string) { return 429, "" }
				got = postRefresh(t)
				snap = state.Build()
				if got.Read != 0 || len(got.Failed) != 2 || h.reads["old.json"] != 4 || h.reads["new.json"] != 3 ||
					credOf(t, snap, "old.json").ReadFailure != "refused" || credOf(t, snap, "new.json").ReadFailure != "limited" {
					t.Fatalf("independent refusals: Refresh %+v, reads %v", got, h.reads)
				}

				h.files[1].AuthIndex = "3"
				h.usage["old.json"] = usageOK(tc.provider, "")
				got = postRefresh(t)
				snap = state.Build()
				old := credOf(t, snap, "old.json")
				if !got.Complete || got.Read != 1 || len(got.Failed) != 0 || h.reads[old.ID] != 5 ||
					h.reads["new.json"] != 3 || old.ReadFailure != "" || old.ReadStatus != 0 || len(old.Windows) != 2 ||
					credOf(t, snap, "new.json").ReadFailure != "limited" {
					t.Fatalf("renewed token: Refresh %+v, reads %v, old %+v", got, h.reads, old)
				}
				h.usage["new.json"] = usageOK(tc.provider, "")
				if got = postRefresh(t); got.Read != 0 || len(got.Failed) != 0 || h.reads[old.ID]+h.reads["new.json"] != 8 {
					t.Fatalf("rejoining bypassed the minute wait: %+v, reads %v", got, h.reads)
				}
				time.Sleep(time.Minute)
				got = postRefresh(t)
				snap = state.Build()
				if !got.Complete || got.Read != 1 || len(got.Failed) != 0 || h.reads[old.ID]+h.reads["new.json"] != 9 {
					t.Fatalf("sharing did not resume: %+v, reads %v", got, h.reads)
				}
				for _, file := range h.files {
					a := credOf(t, snap, file.ID)
					if a.ReadFailure != "" || len(a.Windows) != 2 || !a.Windows[0].ObservedAt.Equal(time.Now()) {
						t.Fatalf("missing shared reading after recovery: %+v", a)
					}
				}
			})
		})
	}
}

func TestRefreshKeepsRefusedSeatSeparateAcrossFailures(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, failure := range []string{"network", "late", "queued", "http", "limited", "unreadable", "login"} {
		t.Run(failure, func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				h.files = []pluginapi.HostAuthFileEntry{
					{ID: "a", AuthIndex: "1", Provider: "claude"},
					{ID: "b", AuthIndex: "2", Provider: "claude"},
					{ID: "c", AuthIndex: "3", Provider: "claude"},
				}
				h.usage["a"] = func() (int, string) { return 401, "" }
				h.usage["b"] = usageOK("claude", "")
				h.usage["c"] = usageOK("claude", "")
				transient := false
				callHost = func(method string, payload any) (json.RawMessage, error) {
					switch method {
					case pluginabi.MethodHostAuthGet:
						index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
						if transient && index == "1" && failure == "login" {
							return nil, errors.New("login unavailable")
						}
						return claudeSeatLogin(index)
					case pluginabi.MethodHostHTTPDo:
						req := payload.(map[string]any)
						if strings.HasSuffix(req["url"].(string), "/profile") {
							return json.Marshal(pluginapi.HTTPResponse{StatusCode: 200, Body: []byte(`{"organization":{"plan_display_name":"Pro"}}`)})
						}
						if transient && req["headers"].(map[string][]string)["Authorization"][0] == "Bearer made-up-1" {
							switch failure {
							case "network":
								return nil, errors.New("connection lost")
							case "late":
								time.Sleep(21 * time.Second)
							case "http":
								return json.Marshal(pluginapi.HTTPResponse{StatusCode: 503})
							case "limited":
								return json.Marshal(pluginapi.HTTPResponse{StatusCode: 429})
							case "unreadable":
								return json.Marshal(pluginapi.HTTPResponse{StatusCode: 200, Body: []byte("{}")})
							}
						}
					}
					return h.call(method, payload)
				}
				if got := postRefresh(t); len(got.Failed) != 1 || got.Failed[0].Failure != "refused" || got.Failed[0].ID != "a" {
					t.Fatalf("initial refusal: %+v", got)
				}
				transient = true
				want := failure
				if failure == "queued" {
					want = "late"
					for range pollWorkers {
						quotaPolls.workers <- struct{}{}
					}
				}
				got := postRefresh(t)
				if failure == "queued" {
					for range pollWorkers {
						<-quotaPolls.workers
					}
				}
				time.Sleep(2 * time.Second)
				synctest.Wait()
				if a := credOf(t, state.Build(), "a"); a.ReadFailure != want || len(got.Failed) == 0 || got.Failed[0].Failure != want {
					t.Fatalf("latest failure: Refresh %+v, account %+v", got, a)
				}
				if failure != "queued" && (got.Read != 2 || h.reads["b"] != 1 || h.reads["c"] != 1) {
					t.Fatalf("healthy sign-ins shared during %s: %+v, reads %v", failure, got, h.reads)
				}
				transient = false
				time.Sleep(time.Minute)
				got = postRefresh(t)
				if !got.Complete || got.Read != 2 || len(got.Failed) != 1 || got.Failed[0].ID != "a" || got.Failed[0].Status != 401 {
					t.Fatalf("premature sharing after %s: %+v, reads %v", failure, got, h.reads)
				}
				h.usage["a"] = usageOK("claude", "")
				time.Sleep(time.Minute)
				if got = postRefresh(t); got.Read != 3 || len(got.Failed) != 0 || credOf(t, state.Build(), "a").ReadFailure != "" {
					t.Fatalf("own recovery: %+v, reads %v", got, h.reads)
				}
				time.Sleep(time.Minute)
				if got = postRefresh(t); got.Read != 1 || len(got.Failed) != 0 {
					t.Fatalf("sharing after recovery: %+v, reads %v", got, h.reads)
				}
			})
		})
	}
}

func TestRefreshForgetsRefusalOnRemovalOrAccountChange(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, change := range []string{"removed", "workspace", "user"} {
		t.Run(change, func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				h.files = []pluginapi.HostAuthFileEntry{
					{ID: "a", AuthIndex: "1", Provider: "codex"},
					{ID: "b", AuthIndex: "2", Provider: "codex"},
				}
				h.usage["a"] = func() (int, string) { return 403, "" }
				h.usage["b"] = usageOK("codex", "")
				workspace, user := "team", "alice"
				callHost = func(method string, payload any) (json.RawMessage, error) {
					if method == pluginabi.MethodHostAuthGet {
						return codexLogin(payload.(pluginapi.HostAuthGetRequest).AuthIndex, workspace, user, workspace)
					}
					return h.call(method, payload)
				}
				if got := postRefresh(t); len(got.Failed) != 1 || got.Failed[0].Status != 403 {
					t.Fatalf("initial refusal: %+v", got)
				}
				switch change {
				case "removed":
					files := h.files
					h.files = files[1:]
					postRefresh(t)
					h.files = files
				case "workspace":
					workspace = "other"
				case "user":
					user = "bob"
				}
				time.Sleep(time.Minute)
				h.usage["a"] = usageOK("codex", "")
				if got := postRefresh(t); got.Read != 1 || len(got.Failed) != 0 {
					t.Fatalf("retained refusal after %s: %+v, reads %v", change, got, h.reads)
				}
			})
		})
	}
}

func TestRefreshJoinsIndividualReadsDuringSeatRecovery(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "a", AuthIndex: "1", Provider: "codex"},
			{ID: "b", AuthIndex: "2", Provider: "codex"},
			{ID: "c", AuthIndex: "3", Provider: "codex"},
		}
		h.usage["a"] = func() (int, string) { return 401, "" }
		h.usage["b"] = usageOK("codex", "")
		h.usage["c"] = func() (int, string) { return 503, "" }
		callHost = func(method string, payload any) (json.RawMessage, error) {
			switch method {
			case pluginabi.MethodHostAuthGet:
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				return codexLogin(index, "team", "alice", "team")
			case pluginabi.MethodHostHTTPDo:
				headers := payload.(map[string]any)["headers"].(map[string][]string)
				if headers["Authorization"][0] == "Bearer made-up-3" {
					time.Sleep(time.Second)
				}
			}
			return h.call(method, payload)
		}
		if got := postRefresh(t); len(got.Failed) != 1 || got.Failed[0].ID != "a" {
			t.Fatalf("expected initial refusal: %+v", got)
		}
		h.usage["a"] = usageOK("codex", "")
		first := make(chan refreshReply, 1)
		go func() { first <- postRefresh(t) }()
		synctest.Wait()
		second := postRefresh(t)
		one := <-first
		if one.Read != 2 || second.Read != 0 || h.reads["a"] != 2 || h.reads["b"] != 1 || h.reads["c"] != 1 {
			t.Fatalf("overlapping recovery: %+v, %+v, reads %v", one, second, h.reads)
		}
		for _, got := range []refreshReply{one, second} {
			if !got.Complete || len(got.Failed) != 1 || got.Failed[0].ID != "c" || got.Failed[0].Status != 503 {
				t.Fatalf("lost individual failure: %+v", got)
			}
		}
		snap := state.Build()
		if credOf(t, snap, "a").ReadFailure != "" || credOf(t, snap, "b").ReadFailure != "" ||
			credOf(t, snap, "c").ReadFailure != "http" {
			t.Fatalf("late failure crossed sign-ins: %+v", snap.Providers["codex"])
		}
	})
}

func TestRefreshReadsOneSeatOnceAndClearsEachConfirmedCredential(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		reset := time.Now().Add(3 * 24 * time.Hour).UTC().Format(time.RFC3339)
		used := 100
		for _, f := range h.files {
			h.usage[f.ID] = func() (int, string) {
				return 200, fmt.Sprintf(`{"seven_day":{"utilization":%d,"resets_at":%q}}`, used, reset)
			}
		}
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				return claudeSeatLogin(index)
			}
			if method == pluginabi.MethodHostHTTPDo {
				time.Sleep(time.Second)
			}
			return h.call(method, payload)
		}
		for i := 1; i <= 4; i++ {
			if i > 1 {
				time.Sleep(time.Minute)
				used = 0
			}
			other := make(chan refreshReply, 1)
			go func() { other <- postRefresh(t) }()
			synctest.Wait()
			one, two := postRefresh(t), <-other
			if one.Read != 1 || two.Read != 1 || len(one.Failed)+len(two.Failed) > 0 || h.reads["claude-a.json"]+h.reads["claude-b.json"] != i {
				t.Fatalf("round %d: reads %v, results %+v %+v", i, h.reads, one, two)
			}
			for _, f := range h.files {
				w := credOf(t, state.Build(), f.ID).Windows
				if len(w) != 1 || i < 3 && w[0].Remaining != 0 || i >= 3 && w[0].Remaining != 1 {
					t.Fatalf("round %d: %s windows %+v", i, f.ID, w)
				}
			}
			if i < 3 && len(h.cleared) > 0 || i >= 3 && !slices.Equal(h.cleared, []string{"1", "2"}) {
				t.Fatalf("round %d: clears %v", i, h.cleared)
			}
		}
	})
}

func codexLogin(index, workspace, user, claim string) (json.RawMessage, error) {
	auth := map[string]string{"chatgpt_account_id": claim}
	if user != "" {
		auth["chatgpt_user_id"] = user
	}
	payload, _ := json.Marshal(map[string]any{"https://api.openai.com/auth": auth, "jti": index})
	file, _ := json.Marshal(map[string]string{
		"access_token": "made-up-" + index,
		"account_id":   workspace,
		"id_token":     syntheticIDToken(string(payload)),
	})
	return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: file})
}

func TestRefreshKeepsCodexSeatsSeparate(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, tc := range []struct{ name, workspaceA, workspaceB, userA, userB, claimB string }{
		{"two users in one workspace", "team", "team", "alice", "bob", "team"},
		{"one user in two workspaces", "team", "personal", "alice", "alice", "personal"},
		{"missing user claims", "team", "team", "", "", "team"},
		{"missing workspace IDs", "", "", "alice", "alice", ""},
		{"invalid user claims", "team", "team", "alice ", "alice", "team"},
		{"workspace claim mismatch", "team", "team", "alice", "alice", "other"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				h.files = []pluginapi.HostAuthFileEntry{
					{ID: "a", AuthIndex: "1", Provider: "codex"},
					{ID: "b", AuthIndex: "2", Provider: "codex"},
				}
				h.usage["a"] = func() (int, string) {
					return 200, `{"plan_type":"edu_plus","rate_limit":{"primary_window":{"used_percent":100,"limit_window_seconds":604800},"secondary_window":null}}`
				}
				h.usage["b"] = func() (int, string) {
					return 200, `{"plan_type":"plus","rate_limit":{"primary_window":{"used_percent":25,"limit_window_seconds":604800},"secondary_window":null}}`
				}
				callHost = func(method string, payload any) (json.RawMessage, error) {
					if method == pluginabi.MethodHostAuthGet {
						index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
						if index == "1" {
							return codexLogin(index, tc.workspaceA, tc.userA, tc.workspaceA)
						}
						return codexLogin(index, tc.workspaceB, tc.userB, tc.claimB)
					}
					return h.call(method, payload)
				}
				reply := postRefresh(t)
				if !reply.Complete || reply.Read != 2 || len(reply.Failed) != 0 || h.reads["a"] != 1 || h.reads["b"] != 1 {
					t.Fatalf("expected one usage call per token, got %v, refresh %+v", h.reads, reply)
				}
				snap := state.Build()
				a, b := credOf(t, snap, "a"), credOf(t, snap, "b")
				if a.Plan != "Edu_plus" || len(a.Windows) != 1 || a.Windows[0].Remaining != 0 ||
					b.Plan != "Plus" || len(b.Windows) != 1 || b.Windows[0].Remaining != .75 {
					t.Fatalf("wrong seat readings: a=%+v b=%+v", a, b)
				}
			})
		})
	}
}

// One demand check per minute. Even callers of the same resource have
// independent deadlines, and a local timeout never ages a reading forward.
func TestPoolTimeoutLeavesTheReadingForTheNextCaller(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = append(h.files[1:], pluginapi.HostAuthFileEntry{ID: "codex-y.json", AuthIndex: "3", Provider: "codex"})
		h.usage["codex-y.json"] = h.usage["codex-x.json"]
		acceptKey("synthetic")
		before := time.Now()
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				return codexLogin(index, "same", "alice", "same")
			}
			if method == pluginabi.MethodHostHTTPDo && time.Since(before) >= 26*time.Minute {
				time.Sleep(12 * time.Second)
			}
			return h.call(method, payload)
		}
		postRefresh(t)
		time.Sleep(26 * time.Minute)
		ask := func() []core.PoolAccount {
			status, body := poolGet(t, "synthetic", nil)
			if status != 200 {
				t.Errorf("pool %d: %s", status, body)
			}
			return poolDoc(t, body).Accounts
		}
		first := make(chan []core.PoolAccount, 1)
		start := time.Now()
		go func() { first <- ask() }()
		time.Sleep(3 * time.Second)
		second := ask()
		late := <-first
		if len(late) != 2 || len(second) != 2 || (late[0].SameAs == nil) == (late[1].SameAs == nil) {
			t.Fatalf("want both sign-ins with one counted: %+v, %+v", late, second)
		}
		for _, a := range late {
			if a.ReadFailure == nil || *a.ReadFailure != "late" || len(a.Windows) != 2 || !a.Windows[1].ReadAt.Equal(before) || !a.Windows[1].Stale {
				t.Fatalf("first caller lost the original age or timeout: %+v", a)
			}
		}
		for _, a := range second {
			if a.ReadFailure != nil || len(a.Windows) != 2 || !a.Windows[1].ReadAt.Equal(start) || a.Windows[1].Stale {
				t.Fatalf("second caller lost the shared reading: %+v", a)
			}
		}
		if time.Since(start) != 12*time.Second || h.reads["codex-x.json"]+h.reads["codex-y.json"] != 2 {
			t.Fatalf("second caller after %s: %+v, reads %v", time.Since(start), second, h.reads)
		}
	})
}

func TestPollLifecycleDrainsBeforeReturningAndResumes(t *testing.T) {
	for _, method := range []string{pluginabi.MethodPluginQuiesce, pluginabi.MethodPluginShutdown, "ABI"} {
		t.Run(method, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			defer hostClosed.Store(hostClosed.Load())
			resetLogIndex()
			defer resetLogIndex()
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				h.files = nil
				for i := range 6 {
					id := fmt.Sprint(i)
					h.files = append(h.files, pluginapi.HostAuthFileEntry{ID: id, AuthIndex: id, Provider: "codex"})
					h.usage[id] = usageOK("codex", "")
				}
				var started, finished atomic.Int32
				cancelled := make(chan struct{}, 6)
				callHost = func(method string, payload any) (json.RawMessage, error) {
					switch method {
					case pluginabi.MethodHostHTTPDo:
						started.Add(1)
						<-cancelled
						time.Sleep(time.Millisecond)
						finished.Add(1)
						return nil, errors.New("cancelled")
					case pluginabi.MethodHostHTTPCancel:
						cancelled <- struct{}{}
					}
					return h.call(method, payload)
				}
				invoke := func(method string) {
					t.Helper()
					if _, err := handleMethod(method, nil); err != nil {
						t.Fatal(err)
					}
				}
				invoke(pluginabi.MethodPluginRegister)
				defer stopLoops()
				time.Sleep(5 * time.Second)
				synctest.Wait()
				stopping := time.Now()
				if method == "ABI" {
					cliproxyPluginShutdown()
				} else {
					invoke(method)
				}
				if started.Load() != 4 || finished.Load() != 4 || time.Since(stopping) >= 20*time.Second {
					t.Fatalf("started %d, finished %d after %s at shutdown", started.Load(), finished.Load(), time.Since(stopping))
				}
				if method != "ABI" {
					callHost = h.call
					invoke(pluginabi.MethodPluginReconfigure)
					if reply := postRefresh(t); !reply.Complete || reply.Read != 6 {
						t.Fatalf("refresh after reconfiguration: %+v", reply)
					}
				}
			})
		})
	}
}

func TestRefreshDeadlineRetainsLastValidReadingAndBoundsWorkers(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = nil
		for i := range 6 {
			id := fmt.Sprint(i)
			h.files = append(h.files, pluginapi.HostAuthFileEntry{ID: id, AuthIndex: id, Provider: "codex"})
			h.usage[id] = usageOK("codex", "")
		}
		initial := time.Now()
		postRefresh(t)
		time.Sleep(26 * time.Minute)
		var active, peak, reads atomic.Int32
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostHTTPDo {
				reads.Add(1)
				n := active.Add(1)
				for old := peak.Load(); old < n && !peak.CompareAndSwap(old, n); old = peak.Load() {
				}
				time.Sleep(21 * time.Second) // host ignores the operation cancel
				active.Add(-1)
			}
			return h.call(method, payload)
		}
		start := time.Now()
		result := postRefresh(t)
		if time.Since(start) != 20*time.Second || !result.Complete || result.Read != 0 || len(result.Failed) != 6 {
			t.Fatalf("Refresh waited %s: %+v", time.Since(start), result)
		}
		for _, f := range result.Failed {
			if f.Failure != "late" {
				t.Fatalf("missing deadline reason: %+v", f)
			}
		}
		time.Sleep(22 * time.Second)
		synctest.Wait()
		if peak.Load() != 4 || reads.Load() != 4 {
			t.Errorf("peak %d, reads %d, want four with no new calls after the deadline", peak.Load(), reads.Load())
		}
		for _, a := range state.Build().Providers["codex"].Credentials {
			if len(a.Windows) != 2 || !a.Windows[1].ObservedAt.Equal(initial) || !a.Windows[1].Stale || a.ReadFailure != "late" {
				t.Errorf("deadline replaced %s reading or lost reason: %+v", a.ID, a)
			}
		}
	})
}

func TestRateLimitFollowsVerifiedScopeAcrossSignIns(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		twoClaudeAccounts(h)
		first, second := h.files[0], h.files[1]
		h.files = []pluginapi.HostAuthFileEntry{first}
		h.usage[first.ID] = func() (int, string) { return 429, "" }
		org := "00000000-0000-4000-8000-000000000002"
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: json.RawMessage(`{"access_token":"made-up-` + index + `","account_uuid":"00000000-0000-4000-8000-000000000001","organization_uuid":"` + org + `"}`)})
			}
			return h.call(method, payload)
		}
		if result := postRefresh(t); len(result.Failed) != 1 || result.Failed[0].Failure != "limited" {
			t.Fatalf("first read: %+v", result)
		}
		time.Sleep(59 * time.Second)
		h.files = []pluginapi.HostAuthFileEntry{second}
		postRefresh(t)
		if h.reads[second.ID] != 0 {
			t.Fatalf("same seat retried before one minute: %v", h.reads)
		}
		time.Sleep(time.Second)
		postRefresh(t)
		if h.reads[second.ID] != 1 {
			t.Fatalf("not retried at the minute: %v", h.reads)
		}
		org = "00000000-0000-4000-8000-000000000003"
		h.files = []pluginapi.HostAuthFileEntry{first}
		postRefresh(t)
		if h.reads[first.ID] != 2 {
			t.Fatalf("another organization was throttled: %v", h.reads)
		}
	})
}

func TestPoolAndRefreshKeepUsageResultWhileProfileRuns(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, status := range []int{http.StatusOK, http.StatusTooManyRequests} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				h.files = h.files[:1]
				id := h.files[0].ID
				acceptKey("synthetic")
				if status == http.StatusTooManyRequests {
					h.usage[id] = func() (int, string) { return status, "" }
				}
				callHost = func(method string, payload any) (json.RawMessage, error) {
					if method == pluginabi.MethodHostHTTPDo {
						if strings.HasSuffix(payload.(map[string]any)["url"].(string), "/profile") {
							time.Sleep(19 * time.Second)
							body := []byte(`{"organization":{"plan_display_name":"Pro"}}`)
							return json.Marshal(pluginapi.HTTPResponse{StatusCode: 200, Body: body})
						}
						time.Sleep(2 * time.Second)
					}
					return h.call(method, payload)
				}
				start := time.Now()
				refresh := make(chan refreshReply, 1)
				go func() { refresh <- postRefresh(t) }()
				synctest.Wait()
				_, body := poolGet(t, "synthetic", nil)
				account := poolDoc(t, body).Accounts[0]
				poolWait := time.Since(start)
				got := <-refresh
				if poolWait != 10*time.Second || time.Since(start) != 20*time.Second || !got.Complete {
					t.Fatalf("pool waited %s, Refresh waited %s: %+v", poolWait, time.Since(start), got)
				}
				if status == http.StatusOK {
					if account.ReadFailure != nil || len(account.Windows) != 2 || got.Read != 1 || len(got.Failed) != 0 {
						t.Fatalf("completed usage lost: pool %s, Refresh %+v", body, got)
					}
				} else if account.ReadFailure == nil || *account.ReadFailure != "limited" || got.Read != 0 ||
					len(got.Failed) != 1 || got.Failed[0].Failure != "limited" || got.Failed[0].Status != status {
					t.Fatalf("rate limit lost: pool %s, Refresh %+v", body, got)
				}
				time.Sleep(time.Second)
				synctest.Wait()
				if a := credOf(t, state.Build(), id); a.Plan != "Pro" || h.reads[id] != 1 {
					t.Fatalf("plan %q, usage reads %v", a.Plan, h.reads)
				}
			})
		})
	}
}

func TestRefreshDoesNotMistakeAProfileReadForQuota(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[:1]
		acceptKey("synthetic")
		postRefresh(t)
		time.Sleep(time.Minute)
		profiles := 0
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostHTTPDo && strings.HasSuffix(payload.(map[string]any)["url"].(string), "/profile") {
				profiles++
				time.Sleep(time.Second)
			}
			return h.call(method, payload)
		}
		// The pool's usage is fresh, but the stand-in profile returned 404.
		done := make(chan struct{})
		go func() { defer close(done); poolGet(t, "synthetic", nil) }()
		synctest.Wait()
		got := postRefresh(t)
		<-done
		if got.Read != 1 || h.reads["claude-a.json"] != 2 || profiles != 1 {
			t.Fatalf("refresh %+v, usage %v, profiles %d", got, h.reads, profiles)
		}
	})
}

func TestRefreshDoesNotClearCooldownOnUnrelatedChanges(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, change := range []string{"duration", "natural reset", "credits", "slot reorder", "late reply"} {
		t.Run(change, func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				h.files = h.files[1:]
				id := h.files[0].ID
				reset := time.Now().Add(time.Hour)
				seconds, used, balance := 604800, 100, 1
				slot, other := "primary_window", "secondary_window"
				h.usage[id] = func() (int, string) {
					return 200, fmt.Sprintf(`{"rate_limit":{%q:{"limit_window_seconds":%d,"used_percent":%d,"reset_at":%d},%q:null},"credits":{"balance":%d,"unlimited":false}}`, slot, seconds, used, reset.Unix(), other, balance)
				}
				postRefresh(t)
				time.Sleep(time.Minute)
				used = 0
				switch change {
				case "duration":
					seconds = 2592000
				case "natural reset":
					time.Sleep(59 * time.Minute)
					reset = reset.Add(7 * 24 * time.Hour)
				case "credits":
					used = 100
					balance = 800
				case "slot reorder":
					slot, other = other, slot
				case "late reply":
					callHost = func(method string, payload any) (json.RawMessage, error) {
						if method == pluginabi.MethodHostHTTPDo {
							time.Sleep(time.Second)
							header := http.Header{}
							header.Set("X-Codex-Primary-Window-Minutes", "10080")
							header.Set("X-Codex-Primary-Used-Percent", "100")
							header.Set("X-Codex-Primary-Reset-At", fmt.Sprint(reset.Unix()))
							state.Observe(core.Usage{AuthID: id, Provider: "codex", RequestedAt: time.Now(), ResponseHeader: header})
						}
						return h.call(method, payload)
					}
				}
				for range 2 {
					if got := postRefresh(t); got.Read != 1 || len(got.Failed) > 0 {
						t.Fatalf("refresh: %+v", got)
					}
					time.Sleep(time.Minute)
				}
				if len(h.cleared) != 0 {
					t.Fatalf("%s cleared cooldowns %v", change, h.cleared)
				}
				if change == "late reply" {
					w := credOf(t, state.Build(), id).Windows
					if len(w) != 1 || w[0].Remaining != 0 || w[0].Confirming != nil {
						t.Fatalf("late answer replaced a newer header: %+v", w)
					}
				}
			})
		})
	}
}

func TestPoolCannotClearDuringAPlanChange(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[:1]
		acceptKey("synthetic")
		reset := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)
		used, plan := 100, "Max"
		h.usage["claude-a.json"] = func() (int, string) {
			return 200, fmt.Sprintf(`{"seven_day":{"utilization":%d,"resets_at":%q}}`, used, reset)
		}
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostHTTPDo && strings.HasSuffix(payload.(map[string]any)["url"].(string), "/profile") {
				if plan == "Pro" {
					time.Sleep(12 * time.Second)
				}
				body := fmt.Sprintf(`{"organization":{"plan_display_name":%q}}`, plan)
				return json.Marshal(pluginapi.HTTPResponse{StatusCode: 200, Body: []byte(body)})
			}
			return h.call(method, payload)
		}
		postRefresh(t)
		time.Sleep(time.Minute)
		used = 0
		postRefresh(t)
		time.Sleep(time.Minute)
		plan = "Pro"
		done := make(chan struct{})
		go func() { defer close(done); postRefresh(t) }()
		synctest.Wait()
		poolGet(t, "synthetic", nil)
		<-done
		if got := credOf(t, state.Build(), "claude-a.json"); got.Plan != "Pro" || len(h.cleared) != 0 {
			t.Fatalf("plan %q, clears %v", got.Plan, h.cleared)
		}
	})
}

// The profile that tells a new plan is read right after the usage: that usage is the new plan's.
func TestAPlanChangeKeepsTheUsageReadJustBeforeIt(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[:1]
		id := h.files[0].ID
		reset := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)
		used, plan := 80, "Pro"
		h.usage[id] = func() (int, string) {
			return 200, fmt.Sprintf(`{"five_hour":null,"seven_day":{"utilization":%d,"resets_at":%q},"limits":[{"kind":"weekly_scoped","percent":%d,"scope":{"model":{"display_name":"Fable"}}}]}`, used, reset, used)
		}
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostHTTPDo && strings.HasSuffix(payload.(map[string]any)["url"].(string), "/profile") {
				time.Sleep(time.Second)
				return json.Marshal(pluginapi.HTTPResponse{StatusCode: 200, Body: fmt.Appendf(nil, `{"organization":{"plan_display_name":%q}}`, plan)})
			}
			return h.call(method, payload)
		}
		postRefresh(t)
		time.Sleep(time.Minute)
		used, plan = 20, "Max 20x"
		read := time.Now()
		postRefresh(t)
		a := credOf(t, state.Build(), id)
		if a.Plan != "Max 20x" || len(a.Windows) != 2 || !slices.Contains(a.Absent, "5h") {
			t.Fatalf("the new plan's account: %+v", a)
		}
		for _, w := range a.Windows {
			if w.Stale || w.Confirming != nil || w.Remaining != .8 || !w.ObservedAt.Equal(read) {
				t.Errorf("the usage read with the plan: %+v", w)
			}
		}
		if len(h.cleared) != 0 {
			t.Errorf("a plan change cleared cooldowns %v", h.cleared)
		}
	})
}

func TestSuccessfulRefreshReplacesAnEarlierPoolTimeout(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = h.files[1:]
		acceptKey("synthetic")
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostHTTPDo {
				time.Sleep(21 * time.Second)
			}
			return h.call(method, payload)
		}
		poolGet(t, "synthetic", nil)
		time.Sleep(12 * time.Second)
		synctest.Wait()
		callHost = h.call
		if got := postRefresh(t); got.Read != 1 {
			t.Fatalf("retry %+v", got)
		}
		_, body := poolGet(t, "synthetic", nil)
		if a := poolDoc(t, body).Accounts[0]; a.ReadFailure != nil || len(a.Windows) != 2 || h.reads["codex-x.json"] != 2 {
			t.Fatalf("old timeout resurfaced: %s, reads %v", body, h.reads)
		}
	})
}
