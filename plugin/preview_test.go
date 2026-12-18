package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// usageWithOpus is a Claude usage answer with a week resetting in weekly and Opus's own week, as
// much of it used as opusUsed percent.
func usageWithOpus(weekly time.Duration, opusUsed int) func() (int, string) {
	return func() (int, string) {
		now := time.Now().UTC()
		reset := now.Add(weekly).Format(time.RFC3339)
		return http.StatusOK, fmt.Sprintf(`{"five_hour":{"utilization":10,"resets_at":%q},"seven_day":{"utilization":30,"resets_at":%q},`+
			`"limits":[{"kind":"weekly_scoped","percent":%d,"resets_at":%q,"scope":{"model":{"display_name":"Opus"}}}]}`,
			now.Add(time.Hour).Format(time.RFC3339), reset, opusUsed, reset)
	}
}

// The management snapshot for one model previews the pick a request for it would meet, from the
// same decision the scheduler takes: what the real pick then does on the same clock and offer,
// with the account each reason is about, and with no host call and no change to the state.
func TestTheModelSnapshotPreviewsThePick(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		h.files = []pluginapi.HostAuthFileEntry{
			{ID: "claude-a.json", AuthIndex: "1", Provider: "claude", Email: "ada@example.com"},
			{ID: "claude-b.json", AuthIndex: "2", Provider: "claude", Email: "bea@example.com"},
			{ID: "claude-c.json", AuthIndex: "3", Provider: "claude", Email: "cy@example.com"},
		}
		h.usage = map[string]func() (int, string){
			"claude-a.json": usageWithOpus(24*time.Hour, 100), // its week resets first, but Opus's is used up
			"claude-b.json": usageWithOpus(3*24*time.Hour, 20),
			"claude-c.json": usageWithOpus(2*24*time.Hour, 20),
		}
		pollOnce(t.Context(), 0, false)
		readServed()
		calls, host := 0, callHost
		callHost = func(method string, payload any) (json.RawMessage, error) {
			calls++
			return host(method, payload)
		}
		preview := func(q url.Values) *core.Decision {
			t.Helper()
			before, made := state.Export(), calls
			status, body := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, q)
			var snap core.Snapshot
			if status != http.StatusOK || json.Unmarshal(body, &snap) != nil || snap.Preview == nil {
				t.Fatalf("snapshot %d %s", status, body)
			}
			if calls != made || !reflect.DeepEqual(state.Export(), before) {
				t.Fatalf("the preview called the host %d times or changed the state", calls-made)
			}
			return snap.Preview
		}
		q := url.Values{"provider": {"claude"}, "model": {"claude-opus-5-5"}}
		d := preview(q)
		if d.Outcome != core.OutcomePick || d.AuthID != "claude-c.json" || d.Label == "" || d.Offer != "assumed" || d.Uncertain[0] != core.UncertainOffer ||
			d.ExtraUsagePermission != core.ExtraUsageUnavailable || len(d.Rows) != 3 {
			t.Fatalf("new session %+v", d)
		}
		if a := d.Rows[2]; a.AuthID != "claude-a.json" || a.ReasonCode != core.RankUsedUp || a.Params["window"] != "7d_opus" || a.ReadAt.IsZero() || a.ExtraUsage == nil {
			t.Fatalf("the used-up row %+v", a)
		}
		if got := pickOf(t, "s-new", "claude-a.json", "claude-b.json", "claude-c.json"); got != d.AuthID {
			t.Fatalf("the pick took %s where the preview said %s", got, d.AuthID)
		}

		// A session on C keeps it while it is offered, and the preview says so.
		pickOf(t, "s1", "claude-c.json")
		state.Observe(core.Usage{Provider: "claude", Model: "claude-opus-5-5", SessionID: "claude:s1", AuthID: "claude-c.json", RequestedAt: time.Now()})
		q.Set("session", "s1")
		d = preview(q)
		if d.Outcome != core.OutcomeKeep || d.AuthID != "claude-c.json" || d.Bound != "claude-c.json" || d.Takeover != "claude-b.json" || d.Session != "s1" {
			t.Fatalf("bound session %+v", d)
		}
		if got := pickOf(t, "s1", "claude-a.json", "claude-b.json", "claude-c.json"); got != d.AuthID {
			t.Fatalf("the pick took %s where the preview said %s", got, d.AuthID)
		}
		for _, bad := range []url.Values{{"session": {"s1", "s2"}}, {"session": {" "}}} {
			bad.Set("provider", "claude")
			bad.Set("model", "claude-opus-5-5")
			if status, _ := resourceGet(t, "/v0/management/quota-pilot/snapshot", nil, bad); status != http.StatusBadRequest {
				t.Fatalf("session %q: %d", bad["session"], status)
			}
		}
	})
}
