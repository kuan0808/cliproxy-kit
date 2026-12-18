package main

import (
	"net/http"
	"strings"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// identityOf reads who sent a native request and why, from the caller scope the host authenticated
// and the request's own session signals, which must all agree (docs/route-identity.md). It reads no
// pick or trace id, and no header a client could send to claim a session it does not run.
func identityOf(format, scope string, h http.Header, body []byte, metadata map[string]any) core.RouteIdentity {
	id := core.RouteIdentity{Scope: strings.TrimSpace(scope), Purpose: core.PurposeUnknown}
	path := pathOf(metadata)
	switch {
	case format == "claude" && path == "/v1/messages":
		id.Protocol = "claude"
	case format == "openai-response" && (path == "/v1/responses" || path == "/v1/responses/compact"):
		id.Protocol = "codex"
	default:
		id.Reason = core.ReasonUnknownFormat
		return id
	}
	info, ok := cliproxysession.ExtractSessionInfo(h, body, metadata)
	if !ok || info.SessionID == "" {
		id.Reason = core.ReasonNoSession
		return id
	}
	id.Root = core.RootSession(info.SessionID, info.ParentSessionID)
	claudeHeader := strings.TrimSpace(h.Get("X-Claude-Code-Session-Id"))
	sessionHeader, thread := strings.TrimSpace(h.Get("Session-Id")), strings.TrimSpace(h.Get("Thread-Id"))
	tools := len(gjson.GetBytes(body, "tools").Array()) > 0
	switch {
	case strings.EqualFold(h.Get("Upgrade"), "websocket"):
		id.Reason = core.ReasonSocket
	case info.IsFork:
		id.Purpose = core.PurposeFork
	case id.Protocol == "codex" && strings.EqualFold(strings.TrimSpace(h.Get("X-Openai-Subagent")), "review"):
		id.Purpose = core.PurposeReview
	case path == "/v1/responses/compact":
		id.Purpose = core.PurposeCompact
	case info.IsSubagent || info.ParentSessionID != "" || id.Protocol == "claude" && fromSubagent(body):
		id.Purpose = core.PurposeChild
	case id.Protocol == "claude":
		// Claude Code names its session in its own header; nothing else may name another one.
		meta := cliproxysession.ClaudeMetadataSessionID(body)
		if claudeHeader == "" || info.SessionID != "claude:"+claudeHeader || meta != "" && meta != claudeHeader ||
			sessionHeader != "" || thread != "" {
			id.Reason = core.ReasonConflict
			break
		}
		id.Purpose = core.PurposeSide
		if tools || gjson.GetBytes(body, "thread.type").String() == "continue" {
			id.Purpose = core.PurposeMain
		}
	default:
		// Codex names its thread three times: the session and thread headers and the cache key. A
		// session named by one alone, or by two that differ, could be another caller's.
		turnThread := gjson.Get(h.Get("X-Codex-Turn-Metadata"), "thread_id").String()
		if claudeHeader != "" || sessionHeader == "" || thread != sessionHeader || info.SessionID != "codex:"+thread ||
			gjson.GetBytes(body, "prompt_cache_key").String() != thread || turnThread != "" && turnThread != thread {
			id.Reason = core.ReasonConflict
			break
		}
		if !tools {
			id.Reason = core.ReasonNoTools
			break
		}
		id.Purpose = core.PurposeMain
	}
	if id.Reason == "" && id.Purpose != core.PurposeMain {
		id.Reason = id.Purpose
	}
	if id.Reason == "" && id.Scope == "" {
		id.Reason = core.ReasonNoScope
	}
	return id
}

// usageScope is the caller scope of the principal a usage record was accepted from, derived the
// way the host derives it for the request (handlers.requestCallerScope) and never kept. Only the
// host's own key check vouches for that principal.
func usageScope(r pluginapi.UsageRecord) string {
	if !r.IsNativeKey {
		return ""
	}
	return cliproxysession.CallerScope(r.APIKey)
}

// callerScope is the caller scope the host put in a request's metadata.
func callerScope(metadata map[string]any) string {
	scope, _ := metadata[cliproxyexecutor.CallerScopeMetadataKey].(string)
	return scope
}

// requestMode reads what a Claude request asks of its models, as the client sent it: Fast by its
// `speed`, standard only where neither `speed` nor `service_tier` asks for anything else, a 1M
// context by a `[1m]`-style suffix or a `context-1m-*` beta in the header or the body's `betas`,
// and every model its advisor tools and fallbacks name. A named model that is not one plain
// literal, or a field of another shape, leaves the mode unknown. Other protocols are unknown.
func requestMode(format string, h http.Header, body []byte) core.RequestMode {
	m := core.RequestMode{Mode: core.ModeUnknown}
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
