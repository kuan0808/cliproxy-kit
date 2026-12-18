package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
)

// Every figure and token here is made up.

const poolV2Path = "/v0/resource/plugins/quota-pilot/pool-v2"

func poolV2Get(t *testing.T, key string, query url.Values) (int, []byte) {
	t.Helper()
	h := http.Header{}
	if key != "" {
		h.Set("Authorization", "Bearer "+key)
	}
	return resourceGet(t, poolV2Path, h, query)
}

// Schema 2 answers on its own path, behind the band's key rule, with the window asked judged.
func TestPoolV2AnswersOnItsOwnPath(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		if status, body := poolV2Get(t, "sk-made-up", url.Values{"model": {"claude-opus-5-5"}}); status != http.StatusUnauthorized || !strings.Contains(string(body), "accepted in the last week") {
			t.Fatalf("unknown key = %d %s", status, body)
		}
		acceptKey("sk-made-up")
		status, body := poolV2Get(t, "sk-made-up", url.Values{"model": {"claude-opus-5-5", "gpt-6-sol"}, "window": {"7d"}, "floor": {"15"}})
		var doc core.PoolV2
		if status != http.StatusOK || json.Unmarshal(body, &doc) != nil || doc.SchemaVersion != 2 || doc.Window == nil || *doc.Window != "7d" || *doc.Floor != 15 {
			t.Fatalf("pool-v2 = %d %s", status, body)
		}
		if strings.Contains(string(body), "@example.com") || strings.Contains(string(body), ".json") || strings.Contains(string(body), `"weekly_`) {
			t.Fatalf("pool-v2 names an email, a file or a weekly field: %s", body)
		}
		for _, m := range doc.Models {
			if m.WindowStatus == nil || *m.WindowStatus != core.WindowKnown || m.Verdict == nil || *m.Verdict != "enough" {
				t.Fatalf("model %s = %s", m.Model, body)
			}
		}
	})
}

// A request schema 2 cannot take is a typed schema 2 error, and reads nothing.
func TestPoolV2RejectsWhatItCannotTake(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		acceptKey("sk-made-up")
		model := []string{"claude-opus-5-5"}
		for _, tc := range []struct {
			query url.Values
			code  string
		}{
			{url.Values{"model": model, "window": {"secondary"}}, "invalid_window"},
			{url.Values{"model": model, "window": {"168h"}}, "invalid_window"},
			{url.Values{"model": model, "window": {"07d"}}, "invalid_window"},
			{url.Values{"model": model, "window": {""}}, "invalid_window"},
			{url.Values{"model": model, "window": {"7d", "30d"}}, "invalid_window"},
			{url.Values{"window": {"7d"}}, "window_needs_model"},
			{url.Values{"model": model, "floor": {"15"}}, "floor_needs_window"},
			{url.Values{"model": model, "window": {"7d"}, "floor": {"101"}}, "invalid_floor"},
			{url.Values{"model": model, "window": {"7d"}, "floor": {"15", "15"}}, "invalid_floor"},
		} {
			status, body := poolV2Get(t, "sk-made-up", tc.query)
			var doc struct {
				SchemaVersion int `json:"schema_version"`
				Error         struct{ Code, Message string }
			}
			if status != http.StatusBadRequest || json.Unmarshal(body, &doc) != nil || doc.SchemaVersion != 2 || doc.Error.Code != tc.code || doc.Error.Message == "" {
				t.Fatalf("%v = %d %s", tc.query, status, body)
			}
		}
		if len(h.reads) != 0 {
			t.Fatalf("a rejected call read the providers: %v", h.reads)
		}
		// A well-formed name the model's accounts do not hold is an answer, with no verdict.
		status, body := poolV2Get(t, "sk-made-up", url.Values{"model": model, "window": {"30d@unknown"}, "floor": {"15"}})
		var doc core.PoolV2
		if status != http.StatusOK || json.Unmarshal(body, &doc) != nil || *doc.Models[0].WindowStatus != core.WindowUnknownTo || doc.Models[0].Verdict != nil {
			t.Fatalf("unknown window = %d %s", status, body)
		}
	})
}

// The two schemas share one read: callers of both at once poll each account once.
func TestPoolV2SharesTheRead(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		acceptKey("sk-made-up")
		var wg sync.WaitGroup
		for i := range 8 {
			wg.Go(func() {
				if i%2 == 0 {
					poolGet(t, "sk-made-up", url.Values{"model": {"claude-opus-5-5"}})
				} else {
					poolV2Get(t, "sk-made-up", url.Values{"model": {"claude-opus-5-5"}, "window": {"30d"}})
				}
			})
		}
		wg.Wait()
		if len(h.reads) != 2 {
			t.Fatalf("concurrent calls read %v, want both accounts", h.reads)
		}
		for account, n := range h.reads {
			if n != 1 {
				t.Fatalf("concurrent calls read %s %d times, want once", account, n)
			}
		}
	})
}

// Only the two pool paths answer; a path beside them gets no snapshot, and the plugin registers both.
func TestPoolV2PathsBesideItStayClosed(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		acceptKey("sk-made-up")
		state.UpdateInventory([]core.CredInfo{{ID: "claude-made-up.json", Provider: "claude", Email: "ada@example.com"}})
		auth := http.Header{"Authorization": {"Bearer sk-made-up"}}
		for _, path := range []string{poolV2Path + "/more", "/v0/resource/plugins/quota-pilot/pool-v3", poolV2Path + "x", "/v0/resource/plugins/quota-pilot/xpool-v2/x"} {
			if status, body := resourceGet(t, path, auth, nil); status != http.StatusNotFound || strings.Contains(string(body), "example.com") {
				t.Fatalf("%s = %d %s", path, status, body)
			}
		}
	})
	out, err := handleMethod(pluginabi.MethodManagementRegister, nil)
	if err != nil || !strings.Contains(string(out), `"Path":"/pool-v2"`) || !strings.Contains(string(out), `"Path":"/pool"`) {
		t.Fatalf("register = %s %v", out, err)
	}
}
