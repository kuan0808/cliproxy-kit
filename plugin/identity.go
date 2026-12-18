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
	sessionHeader, sessionAgrees := codexID(h, "Session-Id", "Session_id")
	thread, threadAgrees := codexID(h, "Thread-Id", "Thread_id")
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
		if claudeHeader != "" || !sessionAgrees || !threadAgrees || sessionHeader == "" || thread != sessionHeader ||
			info.SessionID != "codex:"+thread ||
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

// codexID reads a Codex id header in the spellings the host's session extractor accepts, the
// hyphenated one first, and reports whether every spelling present names the same id.
func codexID(h http.Header, hyphen, underscore string) (string, bool) {
	a, b := headerValue(h, hyphen), headerValue(h, underscore)
	if a == "" {
		return b, true
	}
	return a, b == "" || b == a
}

// headerValue reads a header as the host's session extractor does: the canonical key first, then
// any key equal to it ignoring case.
func headerValue(h http.Header, name string) string {
	if v := cliproxysession.NormalizeExplicitID(h.Get(name)); v != "" {
		return v
	}
	for k, vs := range h {
		if strings.EqualFold(k, name) {
			for _, v := range vs {
				if v = cliproxysession.NormalizeExplicitID(v); v != "" {
					return v
				}
			}
		}
	}
	return ""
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
