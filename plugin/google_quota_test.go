package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

const businessBucket = `{"groups":[{"buckets":[{"bucketId":"pro","window":"5h","remainingFraction":0,"resetTime":"2000-01-01T03:00:00Z"}]}]}`

type projectStatus struct {
	State, Source string
	Buckets       []struct {
		Bucket, Window, Metric string
		Remaining              *float64
		Reset                  time.Time `json:"reset_at"`
	}
}

func projectSnapshot(t *testing.T) []projectStatus {
	t.Helper()
	status, body := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, nil)
	var doc struct {
		Observed map[string]struct{ Quota []projectStatus }
	}
	if status != 200 || json.Unmarshal(body, &doc) != nil || strings.Contains(string(body), "lab-project") || strings.Contains(string(body), "fixture-bearer") {
		t.Fatal("invalid or identifying snapshot")
	}
	for product, value := range doc.Observed {
		if product != "antigravity" && len(value.Quota) > 0 {
			t.Fatalf("shared quota with %s", product)
		}
	}
	return doc.Observed["antigravity"].Quota
}

func businessHost(t *testing.T, h *poolHost, reply func() (int, string)) *atomic.Int32 {
	var calls atomic.Int32
	h.files = append([]pluginapi.HostAuthFileEntry{}, googleFiles...)
	h.files[0].ProjectID = "lab-project-a" // A shared name never shares access across products.
	for i, project := range []string{"lab-project-a", "lab-project-a", "lab-project-b", "lab-project-c"} {
		h.files = append(h.files, pluginapi.HostAuthFileEntry{ID: fmt.Sprint("business", i), AuthIndex: fmt.Sprint("b", i), Provider: "antigravity", ProjectID: project, Disabled: i == 3})
	}
	callHost = func(method string, payload any) (json.RawMessage, error) {
		switch method {
		case pluginabi.MethodHostAuthGet:
			idx := payload.(pluginapi.HostAuthGetRequest).AuthIndex
			for _, f := range h.files {
				if f.AuthIndex != idx {
					continue
				}
				if f.Provider != "antigravity" || f.Disabled || f.ProjectID == "" {
					t.Errorf("unexpected sign-in lookup %s", idx)
				}
				data, _ := json.Marshal(map[string]string{"type": f.Provider, "project_id": f.ProjectID, "auth_mode": "business_licensed_enterprise", "access_token": "fixture-bearer-" + idx})
				return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: idx, Name: f.ID, JSON: data})
			}
		case pluginabi.MethodHostHTTPDo:
			calls.Add(1)
			req := payload.(map[string]any)
			headers := http.Header(req["headers"].(map[string][]string))
			project := headers.Get("X-Goog-User-Project")
			token := headers.Get("Authorization")
			if req["method"] != "GET" || req["url"] != "https://businessaicode.googleapis.com/v1alpha:fetchQuotaStatus?parent=projects%2F"+project ||
				!(project == "lab-project-a" && (token == "Bearer fixture-bearer-b0" || token == "Bearer fixture-bearer-b1") || project == "lab-project-b" && token == "Bearer fixture-bearer-b2") {
				t.Error("wrong operation or project authorization")
			}
			code, body := reply()
			return json.Marshal(pluginapi.HTTPResponse{StatusCode: code, Body: []byte(body)})
		}
		return h.call(method, payload)
	}
	return &calls
}

func concurrentRefresh(t *testing.T) {
	raw, err := handleMethod(pluginabi.MethodManagementHandle, []byte(`{"Method":"POST","Path":"/v0/management/quota-pilot/refresh"}`))
	var response struct{ Result struct{ StatusCode int } }
	if err != nil || json.Unmarshal(raw, &response) != nil || response.Result.StatusCode != 200 {
		t.Errorf("refresh failed: %v", err)
	}
}

func TestGoogleProjectRefresh(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func() (int, string) { time.Sleep(time.Second); return 200, businessBucket })
		pollOnce(t.Context(), 0, false)
		if calls.Load() != 0 || len(projectSnapshot(t)) != 0 {
			t.Fatal("background read")
		}
		for range 3 {
			go concurrentRefresh(t)
		}
		synctest.Wait()
		time.Sleep(2 * time.Second)
		synctest.Wait()
		got := projectSnapshot(t)
		if len(got) != 2 || calls.Load() != 2 {
			t.Fatalf("%d reads, projects %+v", calls.Load(), got)
		}
		for _, q := range got {
			if q.State != "fresh" || q.Source != "antigravity_business" || len(q.Buckets) != 1 {
				t.Fatalf("incomplete project %+v", q)
			}
			b := q.Buckets[0]
			if b.Bucket != "pro" || b.Metric != "share" || b.Window != "5h" || b.Remaining == nil || *b.Remaining != 0 || b.Reset.Hour() != 3 {
				t.Fatalf("bad bucket %+v", b)
			}
		}
	})
}

func TestBusinessQuotaEvidence(t *testing.T) {
	for _, tc := range []struct {
		name        string
		code        int
		body, state string
	}{
		{"missing", 200, strings.Replace(businessBucket, `"remainingFraction":0,`, "", 1), "partial"},
		{"null", 200, strings.Replace(businessBucket, ":0,", ":null,", 1), "partial"},
		{"invalid", 200, strings.Replace(businessBucket, ":0,", ":1.1,", 1), "partial"},
		{"duplicate", 200, strings.Replace(businessBucket, ":0,", `:0,"remainingFraction":1,`, 1), "partial"},
		{"disabled", 200, strings.Replace(businessBucket, ":0,", `:0,"disabled":true,`, 1), "partial"},
		{"expired", 200, strings.Replace(businessBucket, "03:00", "00:00", 1), "stale"},
		{"malformed", 200, "{", "temporary"},
		{"sign-in", 401, businessBucket, "unauthenticated"},
		{"in-band", 200, `{"error":{"status":"PERMISSION_DENIED"}}`, "denied"},
		{"permission", 403, businessBucket, "denied"},
		{"unsupported", 404, businessBucket, "unsupported"},
		{"rate", 429, businessBucket, "temporary"},
		{"timeout", 0, businessBucket, "temporary"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				businessHost(t, h, func() (int, string) {
					if tc.code == 0 {
						time.Sleep(21 * time.Second)
					}
					return tc.code, tc.body
				})
				postRefresh(t)
				time.Sleep(2 * time.Second)
				synctest.Wait()
				got := projectSnapshot(t)
				if len(got) != 2 {
					t.Fatalf("projects %v", got)
				}
				for _, q := range got {
					if q.State != tc.state || len(q.Buckets) != 0 {
						t.Fatalf("expected %s, got %+v", tc.state, q)
					}
				}
			})
		})
	}
}

func TestBusinessQuotaBoundary(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		// Pacific standard time jumps from 01:59 to 03:00 on this date.
		at, _ := time.Parse(time.RFC3339, "2000-04-02T01:59:00-08:00")
		time.Sleep(time.Until(at))
		calls := businessHost(t, h, func() (int, string) {
			return 200, strings.Replace(businessBucket, "2000-01-01T03:00:00Z", "2000-04-02T03:00:00-07:00", 1)
		})
		postRefresh(t)
		time.Sleep(59 * time.Second)
		got := projectSnapshot(t)
		if len(got) != 2 || len(got[0].Buckets) != 1 || got[0].Buckets[0].Reset.Format(time.RFC3339) != "2000-04-02T03:00:00-07:00" {
			t.Fatalf("lost the provider's offset: %+v", got)
		}
		time.Sleep(time.Second)
		got = projectSnapshot(t)
		if len(got) != 2 || got[0].State != "stale" || len(got[0].Buckets) != 0 || calls.Load() != 2 {
			t.Fatalf("reset triggered reads or kept a value: %+v", got)
		}
	})
}

func TestBusinessQuotaCannotSelectOrAuthorize(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func() (int, string) { return 200, strings.Replace(businessBucket, ":0,", ":0.85,", 1) })
		postRefresh(t)
		got := projectSnapshot(t)
		if len(got) != 2 || len(got[0].Buckets) != 1 || *got[0].Buckets[0].Remaining != .85 {
			t.Fatal("expected a fresh reading")
		}
		pick := manualCall[pluginapi.SchedulerPickResponse](t, pluginabi.MethodSchedulerPick, pluginapi.SchedulerPickRequest{
			Provider: "antigravity", Providers: []string{"antigravity"}, Model: "pro",
			Candidates: []pluginapi.SchedulerAuthCandidate{{ID: "business0", Provider: "antigravity"}, {ID: "business2", Provider: "antigravity"}},
			Options:    pluginapi.SchedulerOptions{Metadata: map[string]any{"canonical_session_id": "gemini:test"}},
		})
		if pick.Handled || pick.AuthID != "" {
			t.Fatal("observation chose a payer")
		}
		route := manualCall[pluginapi.ModelRouteResponse](t, pluginabi.MethodModelRoute, pluginapi.ModelRouteRequest{RequestedModel: "pro", AvailableProviders: []string{"antigravity", "claude"}})
		if route.Handled || len(h.cleared) != 0 || calls.Load() != 2 {
			t.Fatal("observation changed dispatch")
		}
		time.Sleep(5 * time.Minute)
		if got := projectSnapshot(t); len(got) != 2 || got[0].State != "stale" || len(got[0].Buckets) != 0 {
			t.Fatal("stale share visible")
		}
	})
}

func TestBusinessQuotaLostProof(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func() (int, string) { return 200, businessBucket })
		postRefresh(t)
		host := callHost
		callHost = func(method string, payload any) (json.RawMessage, error) {
			if method == pluginabi.MethodHostAuthGet {
				index := payload.(pluginapi.HostAuthGetRequest).AuthIndex
				return json.Marshal(pluginapi.HostAuthGetResponse{AuthIndex: index, JSON: json.RawMessage(`{"type":"gemini","auth_mode":"business_licensed_enterprise","project_id":"lab-project-a","access_token":"fixture"}`)})
			}
			return host(method, payload)
		}
		time.Sleep(61 * time.Second)
		postRefresh(t)
		if calls.Load() != 2 || len(projectSnapshot(t)) != 0 {
			t.Fatal("prior project proof outlived sign-in replacement")
		}
	})
}

func TestBusinessQuotaWithdrawnDuringRead(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func() (int, string) { time.Sleep(time.Second); return 200, businessBucket })
		host := callHost
		var loggedOut atomic.Bool
		callHost = func(method string, payload any) (json.RawMessage, error) {
			raw, err := host(method, payload)
			if method == pluginabi.MethodHostAuthGet && loggedOut.Load() {
				var got pluginapi.HostAuthGetResponse
				if json.Unmarshal(raw, &got) != nil {
					t.Error("bad synthetic login")
				}
				var file map[string]string
				if json.Unmarshal(got.JSON, &file) != nil {
					t.Error("bad synthetic file")
				}
				delete(file, "access_token")
				got.JSON, _ = json.Marshal(file)
				return json.Marshal(got)
			}
			return raw, err
		}
		go concurrentRefresh(t)
		synctest.Wait()
		loggedOut.Store(true)
		postRefresh(t)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		got := projectSnapshot(t)
		if len(got) != 2 || calls.Load() != 2 {
			t.Fatalf("unexpected reads or projects %v", got)
		}
		for _, q := range got {
			if q.State != "unauthenticated" || len(q.Buckets) > 0 {
				t.Fatal("late answer survived logout")
			}
		}
	})
}

func TestBusinessQuotaLastSignInRemoved(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func() (int, string) { return 200, businessBucket })
		postRefresh(t)
		if len(projectSnapshot(t)) != 2 {
			t.Fatal("no initial reading")
		}
		h.files = []pluginapi.HostAuthFileEntry{}
		pollOnce(t.Context(), 0, false)
		if len(projectSnapshot(t)) != 0 || calls.Load() != 2 {
			t.Fatal("project reading outlived an empty inventory")
		}
	})
}

func TestGoogleUsageOnlyHasNoProbe(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func() (int, string) { return 200, businessBucket })
		host := callHost
		callHost = func(method string, payload any) (json.RawMessage, error) {
			raw, err := host(method, payload)
			if method != pluginabi.MethodHostAuthGet {
				return raw, err
			}
			var got pluginapi.HostAuthGetResponse
			if json.Unmarshal(raw, &got) != nil {
				t.Error("missing synthetic login")
			}
			var file map[string]string
			if json.Unmarshal(got.JSON, &file) != nil {
				t.Error("bad synthetic login")
			}
			switch got.AuthIndex {
			case "b0":
				file["auth_mode"] = "personal_consumer"
			case "b1":
				file["quota_project"] = "other-project"
			case "b2":
				delete(file, "auth_mode")
			}
			got.JSON, _ = json.Marshal(file)
			return json.Marshal(got)
		}
		postRefresh(t)
		if calls.Load() != 0 || len(projectSnapshot(t)) != 0 {
			t.Fatal("Google sign-ins without a verified project received a quota probe")
		}
	})
}
