package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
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
	Project       int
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

func businessHost(t *testing.T, h *poolHost, reply func(project string) (int, string)) *atomic.Int32 {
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
			code, body := reply(project)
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
		calls := businessHost(t, h, func(string) (int, string) { time.Sleep(time.Second); return 200, businessBucket })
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
		{"fraction and amount", 200, strings.Replace(businessBucket, ":0,", `:0,"disabled":false,"remainingAmount":"3",`, 1), "partial"},
		{"neither", 200, strings.Replace(businessBucket, `"remainingFraction":0,`, `"disabled":false,`, 1), "partial"},
		{"fractional amount", 200, strings.Replace(businessBucket, `"remainingFraction":0,`, `"remainingAmount":"2.5",`, 1), "partial"},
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
				businessHost(t, h, func(string) (int, string) {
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

// The Business reply CLIProxyAPI 8.1.23 replays in sdk/auth/antigravity_aicode_probes_test.go,
// with its reset times moved onto the test clock: a fraction bucket, a provider-disabled bucket
// and a count bucket. Every bucket is a known shape, so the reading is complete.
const businessFixture = `{
	"groups": [{
		"displayName": "Enterprise Models",
		"description": "Shared enterprise pool",
		"buckets": [
			{"bucketId": "biz-frac", "displayName": "Pro Rolling", "description": "5h rolling window", "window": "5h", "remainingFraction": 0.625, "disabled": false, "resetTime": "2000-01-01T05:00:00Z"},
			{"bucketId": "biz-zero-frac", "displayName": "Exhausted Pool", "window": "1h", "remainingFraction": 0, "disabled": true, "resetTime": "2000-01-01T01:00:00Z"},
			{"bucketId": "biz-amount", "displayName": "Daily Allowance", "description": "Fixed count bucket", "window": "24h", "remainingAmount": "1250", "disabled": false, "resetTime": "2000-01-02T00:00:00Z"}
		]
	}],
	"description": "Business organization quota",
	"overageInfo": {"enabled": true}
}`

func TestBusinessQuotaProviderFixture(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		businessHost(t, h, func(string) (int, string) { return 200, businessFixture })
		postRefresh(t)
		got := projectSnapshot(t)
		if len(got) != 2 {
			t.Fatalf("projects %+v", got)
		}
		for _, q := range got {
			if q.State != "fresh" || len(q.Buckets) != 3 {
				t.Fatalf("a complete provider answer read as %+v", q)
			}
			share, count := .625, 1250.0
			want := []struct {
				bucket, window, metric string
				remaining              *float64
				hour                   int
			}{{"biz-frac", "5h", "share", &share, 5}, {"biz-zero-frac", "1h", "disabled", nil, 1}, {"biz-amount", "24h", "amount", &count, 0}}
			for i, w := range want {
				b := q.Buckets[i]
				if b.Bucket != w.bucket || b.Window != w.window || b.Metric != w.metric || (b.Remaining == nil) != (w.remaining == nil) ||
					w.remaining != nil && *b.Remaining != *w.remaining || b.Reset.Hour() != w.hour {
					t.Fatalf("bucket %d: %+v, want %+v", i, b, w)
				}
			}
		}
	})
}

func TestBusinessQuotaUnsupportedProject(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		businessHost(t, h, func(project string) (int, string) {
			if project == "lab-project-a" {
				return 404, `{"error":{"code":404,"status":"NOT_FOUND"}}`
			}
			return 200, businessBucket
		})
		postRefresh(t)
		states := map[string]int{}
		for _, q := range projectSnapshot(t) {
			states[q.State]++
			if q.State == "unsupported" && len(q.Buckets) != 0 || q.State == "fresh" && len(q.Buckets) != 1 {
				t.Fatalf("bad project %+v", q)
			}
		}
		if len(states) != 2 || states["unsupported"] != 1 || states["fresh"] != 1 {
			t.Fatalf("an unsupported project hid or spread: %v", states)
		}
	})
}

// The host stamps a sign-in on every request it serves and lists its cooldown. Neither changes the
// login a reading belongs to, so a later inventory read keeps the reading and its project number.
func TestBusinessQuotaSurvivesHostStatus(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func(string) (int, string) { return 200, businessBucket })
		postRefresh(t)
		before := projectSnapshot(t)
		if len(before) != 2 {
			t.Fatalf("no initial reading: %+v", before)
		}
		for i := range h.files {
			if h.files[i].Provider == "antigravity" {
				h.files[i].UpdatedAt = time.Now()
				h.files[i].Unavailable = true
				h.files[i].NextRetryAfter = time.Now().Add(time.Minute)
			}
		}
		pollOnce(t.Context(), 0, false)
		after := projectSnapshot(t)
		if len(after) != 2 || calls.Load() != 2 {
			t.Fatalf("host status dropped the reading: %+v", after)
		}
		for i, q := range after {
			if q.State != "fresh" || q.Project != before[i].Project {
				t.Fatalf("reading changed after a served request: %+v, was %+v", q, before[i])
			}
		}
	})
}

// A bucket already past its reset when the reply is decoded is out of date, not malformed: the
// same reply read at 10:02:01 gives the picture it gives when read at 10:01:59 and shown at
// 10:02:01. A complete reply with every bucket past its reset stays fresh.
func TestBusinessQuotaPastResetAtRead(t *testing.T) {
	const pastA = `{"groups":[{"buckets":[` +
		`{"bucketId":"a","window":"5h","remainingFraction":0.4,"resetTime":"2000-01-01T10:02:00Z"},` +
		`{"bucketId":"b","window":"5h","remainingFraction":0.5,"resetTime":"%s"}]}]}`
	view := func(name, reply, read, shown string) (got []projectStatus) {
		t.Run(name, func(t *testing.T) {
			withPoolHost(t, func(t *testing.T, h *poolHost) {
				at, _ := time.Parse(time.RFC3339, read)
				time.Sleep(time.Until(at))
				businessHost(t, h, func(string) (int, string) { return 200, reply })
				postRefresh(t)
				at, _ = time.Parse(time.RFC3339, shown)
				time.Sleep(time.Until(at))
				got = projectSnapshot(t)
			})
		})
		return got
	}
	reply := fmt.Sprintf(pastA, "2000-01-01T15:00:00Z")
	atRead := view("decoded", reply, "2000-01-01T10:02:01Z", "2000-01-01T10:02:01Z")
	afterRead := view("after read", reply, "2000-01-01T10:01:59Z", "2000-01-01T10:02:01Z")
	if len(atRead) != 2 || !reflect.DeepEqual(atRead, afterRead) {
		t.Fatalf("one reply, two pictures:\n%+v\n%+v", atRead, afterRead)
	}
	for _, q := range atRead {
		if q.State != "fresh" || len(q.Buckets) != 2 {
			t.Fatalf("a past reset read as an incomplete reply: %+v", q)
		}
		a, b := q.Buckets[0], q.Buckets[1]
		if a.Bucket != "a" || a.Metric != "reset" || a.Remaining != nil ||
			b.Bucket != "b" || b.Metric != "share" || b.Remaining == nil || *b.Remaining != .5 {
			t.Fatalf("a past reset read as an incomplete reply: %+v", q)
		}
	}
	allPast := view("all past", fmt.Sprintf(pastA, "2000-01-01T10:01:00Z"), "2000-01-01T10:02:01Z", "2000-01-01T10:02:01Z")
	for _, q := range allPast {
		if q.State != "fresh" || len(q.Buckets) != 2 || q.Buckets[0].Metric != "reset" || q.Buckets[1].Metric != "reset" {
			t.Fatalf("a complete reply past every reset: %+v", q)
		}
	}
	if len(allPast) != 2 {
		t.Fatalf("projects %+v", allPast)
	}
}

func TestBusinessQuotaBoundary(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		// Pacific standard time jumps from 01:59 to 03:00 on this date.
		at, _ := time.Parse(time.RFC3339, "2000-04-02T01:59:00-08:00")
		time.Sleep(time.Until(at))
		calls := businessHost(t, h, func(string) (int, string) {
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
		if len(got) != 2 || got[0].State != "fresh" || len(got[0].Buckets) != 1 || got[0].Buckets[0].Metric != "reset" || got[0].Buckets[0].Remaining != nil || calls.Load() != 2 {
			t.Fatalf("reset triggered reads or kept a value: %+v", got)
		}
	})
}

// A complete reply read at 10:00 with bucket A resetting at 10:02 and B at 15:00. At 10:03, inside
// the five minutes a reading holds, A is out of date and carries no value; B and the project's own
// state are as read. Nothing in the reply was incomplete.
func TestBusinessQuotaBucketReset(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		at, _ := time.Parse(time.RFC3339, "2000-01-01T10:00:00Z")
		time.Sleep(time.Until(at))
		businessHost(t, h, func(string) (int, string) {
			return 200, `{"groups":[{"buckets":[` +
				`{"bucketId":"a","window":"5h","remainingFraction":0.4,"resetTime":"2000-01-01T10:02:00Z"},` +
				`{"bucketId":"b","window":"5h","remainingFraction":0.5,"resetTime":"2000-01-01T15:00:00Z"}]}]}`
		})
		postRefresh(t)
		time.Sleep(3 * time.Minute)
		got := projectSnapshot(t)
		if len(got) != 2 {
			t.Fatalf("projects %+v", got)
		}
		for _, q := range got {
			if q.State != "fresh" || len(q.Buckets) != 2 {
				t.Fatalf("a bucket reset changed the reading: %+v", q)
			}
			a, b := q.Buckets[0], q.Buckets[1]
			if a.Bucket != "a" || a.Metric != "reset" || a.Remaining != nil || a.Reset.Minute() != 2 {
				t.Fatalf("bucket a after its reset: %+v", a)
			}
			if b.Bucket != "b" || b.Metric != "share" || b.Remaining == nil || *b.Remaining != .5 || b.Reset.Hour() != 15 {
				t.Fatalf("bucket b changed: %+v", b)
			}
		}
	})
}

func TestBusinessQuotaCannotSelectOrAuthorize(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		calls := businessHost(t, h, func(string) (int, string) { return 200, strings.Replace(businessBucket, ":0,", ":0.85,", 1) })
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
		calls := businessHost(t, h, func(string) (int, string) { return 200, businessBucket })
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
		calls := businessHost(t, h, func(string) (int, string) { time.Sleep(time.Second); return 200, businessBucket })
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
		calls := businessHost(t, h, func(string) (int, string) { return 200, businessBucket })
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
		calls := businessHost(t, h, func(string) (int, string) { return 200, businessBucket })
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
