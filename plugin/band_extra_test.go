package main

import (
	"net/http"
	"strings"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy"
)

// The manual offer and Ledger must agree about the same native request.
// No choice has been made, so the ordinary order still sends all three attempts.
func TestManualOfferOnTheBand(t *testing.T) {
	ids := joinable(t)
	for _, tc := range []struct{ name, reason string }{
		{"literal", "conditional"}, {"suffix", core.ExtraVariant}, {"beta", core.ExtraVariant}, {"advisor", core.ExtraUncovered},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, rule := mainClaude, opusRule(", manual: true")
			var h http.Header
			switch tc.name {
			case "suffix":
				body = strings.ReplaceAll(body, contractModel, contractModel+"[1m]")
			case "beta":
				h = nativeHeaders(messages, contractKey)
				h.Set("Anthropic-Beta", "context-1m-2025-08-07")
			case "advisor":
				body = claudeCode2321(contractOtherModel, "")
				rule = strings.Replace(rule, contractModel, contractOtherModel, 1)
			}
			r := startExtraRun(t, extraSetup{carrier: "C", extra: scoutExtra, rules: []string{rule}})
			if tc.name == "suffix" {
				// The fixture host refuses an unregistered literal before the plugin can pick.
				for _, seat := range []string{"A", "B", "C"} {
					cliproxy.GlobalModelRegistry().RegisterClient(r.s.id(seat), "claude", []*cliproxy.ModelInfo{{ID: contractModel}, {ID: contractModel + "[1m]"}})
				}
			}
			if attempts, _ := r.turn(t, "s1", body, h); attempts != "ABC" {
				t.Fatal("preference before a press")
			}
			row := extraBand(t, contractKey, nil).Get("sessions.s1.extra_offer")
			want := tc.reason
			if !ids {
				want = core.ExtraUnjoined
			}
			if row.Get("selector").Str != r.selector || row.Get("reason_code").Str != want {
				t.Fatalf("band reason %q, want %q, selector matched %t", row.Get("reason_code").Str, want, row.Get("selector").Str == r.selector)
			}
			if want == "conditional" {
				if row.Get("targets.#").Int() != 1 || row.Get("targets.0").Str != opaqueOf(r.s.id("C")) {
					t.Fatal("expected one opaque choice")
				}
			} else if row.Get("targets").Exists() || sessionExtra(t, "s1").Get("manual.reason_code").Str != want {
				t.Fatal("expected the same skip reason and no target")
			}
		})
	}
}
