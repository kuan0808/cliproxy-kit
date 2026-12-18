package main

import (
	"net/http"
	"strings"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/tidwall/gjson"
)

// requestMode reads what a Claude request asks of its models, as the client sent it: Fast by its
// `speed`, standard only where neither `speed` nor `service_tier` asks for anything else, a 1M
// context by a `[1m]`-style suffix or a `context-1m-*` beta in the header or the body's `betas`,
// and every model its advisor tools and fallbacks name. A named model that is not one plain
// literal, or a field of another shape, leaves the mode unknown. Other protocols are unknown. It
// is read at interception, for that execution alone (core.RequestFacts).
func requestMode(format string, h http.Header, body []byte) core.RequestFacts {
	m := core.RequestFacts{Mode: core.ModeUnknown}
	if format != "claude" || !gjson.ValidBytes(body) {
		return m
	}
	plain := true
	literal := func(v gjson.Result) string {
		model := v.String()
		if v.Type != gjson.String || model == "" || strings.ContainsAny(model, " \t\r\n") {
			plain = false
		}
		return model
	}
	main := literal(gjson.GetBytes(body, "model"))
	if base, _, cut := strings.Cut(main, "["); cut && base != "" && strings.HasSuffix(main, "]") {
		m.Variant = true
	} else if base, _, cut := strings.Cut(main, "("); cut && base != "" && strings.HasSuffix(main, ")") {
		m.Variant = true
	} else if strings.ContainsAny(main, "[]()") {
		plain = false
	}
	betas := strings.Split(strings.Join(h.Values("Anthropic-Beta"), ","), ",")
	gjson.GetBytes(body, "betas").ForEach(func(_, b gjson.Result) bool {
		betas = append(betas, b.String())
		return true
	})
	for _, b := range betas {
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(b)), "context-1m-") {
			m.Variant = true
		}
	}
	gjson.GetBytes(body, "tools").ForEach(func(_, tool gjson.Result) bool {
		if strings.HasPrefix(tool.Get("type").String(), "advisor_") {
			m.Advisors = append(m.Advisors, literal(tool.Get("model")))
		}
		return true
	})
	if f := gjson.GetBytes(body, "fallbacks"); f.Exists() {
		if !f.IsArray() {
			plain = false
		}
		f.ForEach(func(_, entry gjson.Result) bool {
			m.Fallbacks = append(m.Fallbacks, literal(entry.Get("model")))
			return true
		})
	}
	speed, tier := gjson.GetBytes(body, "speed"), gjson.GetBytes(body, "service_tier")
	switch {
	case speed.Type == gjson.String && speed.String() == "fast":
		m.Mode = core.ModeFast
	case !plain:
	case speed.Exists() && !(speed.Type == gjson.String && speed.String() == "standard"):
	case tier.Exists() && !(tier.Type == gjson.String && tier.String() == "standard_only"):
	default:
		m.Mode = core.ModeStandard
	}
	return m
}
