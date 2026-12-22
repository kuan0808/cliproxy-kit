package main

import (
	"cmp"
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
	if id.Protocol == "claude" {
		id.Purpose, id.Reason = claudePurpose(h, body, info)
	} else {
		id.Purpose, id.Reason = codexPurpose(path, h, body, info)
	}
	if id.Reason == "" && id.Purpose != core.PurposeMain {
		id.Reason = id.Purpose
	}
	if id.Reason == "" && id.Scope == "" {
		id.Reason = core.ReasonNoScope
	}
	return id
}

// overSocket tells whether a request reached the proxy as a frame of a WebSocket, whose headers are
// those of the connection's upgrade: they say nothing of the frame.
func overSocket(h http.Header) bool {
	return strings.EqualFold(strings.TrimSpace(h.Get("Upgrade")), "websocket")
}

func claudePurpose(h http.Header, body []byte, info cliproxysession.SessionInfo) (purpose, reason string) {
	switch {
	case overSocket(h):
		return core.PurposeUnknown, core.ReasonSocket
	case info.IsFork:
		return core.PurposeFork, ""
	case info.IsSubagent || info.ParentSessionID != "" || fromSubagent(body):
		return core.PurposeChild, ""
	}
	// Claude Code names its session in its own header; nothing else may name another one.
	header := strings.TrimSpace(h.Get("X-Claude-Code-Session-Id"))
	meta := cliproxysession.ClaudeMetadataSessionID(body)
	session, _ := codexID(h, "Session-Id", "Session_id")
	thread, _ := codexID(h, "Thread-Id", "Thread_id")
	if header == "" || info.SessionID != "claude:"+header || meta != "" && meta != header || session != "" || thread != "" {
		return core.PurposeUnknown, core.ReasonConflict
	}
	if offersTools(body) || gjson.GetBytes(body, "thread.type").String() == "continue" {
		return core.PurposeMain, ""
	}
	return core.PurposeSide, ""
}

func offersTools(body []byte) bool { return len(gjson.GetBytes(body, "tools").Array()) > 0 }

// codexPurpose tells a turn the person sent from everything else Codex sends under the same thread
// id, by what Codex says of the request itself (codexTurn). Tools are no proof either way: models
// Codex talks to in its lite form carry none, and a compact or a title request can carry them all.
// Only a request that does not say what it is for falls back to them, as it did before Codex said.
func codexPurpose(path string, h http.Header, body []byte, info cliproxysession.SessionInfo) (purpose, reason string) {
	socket := overSocket(h)
	turn, agrees := codexTurnOf(h, body, socket)
	session, sessionAgrees := codexID(h, "Session-Id", "Session_id")
	thread, threadAgrees := codexID(h, "Thread-Id", "Thread_id")
	cacheKey, compactPath := gjson.GetBytes(body, "prompt_cache_key").String(), path == "/v1/responses/compact"
	switch {
	case info.IsFork || turn.Fork != "":
		return core.PurposeFork, ""
	case strings.EqualFold(strings.TrimSpace(h.Get("X-Openai-Subagent")), "review") || turn.Subagent == "review":
		return core.PurposeReview, ""
	case info.IsSubagent || info.ParentSessionID != "" || turn.Subagent != "" || turn.Parent != "":
		return core.PurposeChild, ""
	// Codex names its thread in the session and thread headers, the cache key and its metadata. A
	// session named by one alone, or by two that differ, could be another caller's. A request to the
	// compact path may leave out the cache key.
	case strings.TrimSpace(h.Get("X-Claude-Code-Session-Id")) != "" || !agrees || !sessionAgrees || !threadAgrees ||
		session == "" || thread != session || info.SessionID != "codex:"+thread ||
		cacheKey != thread && !(cacheKey == "" && compactPath) ||
		turn.Thread != "" && turn.Thread != thread || turn.Session != "" && turn.Session != session:
		return core.PurposeUnknown, core.ReasonConflict
	case turn.Source != "" && turn.Source != "user":
		return core.PurposeSide, ""
	case compactPath || turn.Kind == "compaction":
		return core.PurposeCompact, ""
	case turn.Kind != "" && turn.Kind != "turn":
		return core.PurposeSide, ""
	case turn.Kind == "turn" && turn.Source == "user" && turn.Thread == thread && turn.Session == session:
		return core.PurposeMain, ""
	case socket:
		return core.PurposeUnknown, core.ReasonSocket
	case !offersTools(body):
		return core.PurposeUnknown, core.ReasonNoTools
	}
	return core.PurposeMain, ""
}

// codexTurn is what Codex says of one request in its turn metadata: what it is (Kind: a turn, a
// prewarm, a compaction or a memory request), who its thread is for (Source: the user, a subagent, a
// review or a named feature such as a title), and the threads it belongs to. Codex alone writes
// these keys: it drops them from the metadata a client of its app server adds to a turn.
type codexTurn struct{ Kind, Source, Session, Thread, Subagent, Parent, Fork string }

// codexTurnOf reads the two copies Codex sends of its turn metadata, in a header and in the body, and
// reports whether they agree. A WebSocket's header was written when the connection opened, so there
// only the frame's own copy says what it is; the header still says whose thread the connection is for.
func codexTurnOf(h http.Header, body []byte, socket bool) (codexTurn, bool) {
	header, headerOK := parseCodexTurn(h.Get("X-Codex-Turn-Metadata"))
	own, ownOK := parseCodexTurn(gjson.GetBytes(body, "client_metadata.x-codex-turn-metadata").String())
	if socket {
		header.Kind = ""
	}
	agrees := headerOK && ownOK
	one := func(a, b string) string {
		agrees = agrees && (a == "" || b == "" || a == b)
		return cmp.Or(a, b)
	}
	return codexTurn{
		Kind: one(own.Kind, header.Kind), Source: one(own.Source, header.Source),
		Session: one(own.Session, header.Session), Thread: one(own.Thread, header.Thread),
		Subagent: one(own.Subagent, header.Subagent), Parent: one(own.Parent, header.Parent), Fork: one(own.Fork, header.Fork),
	}, agrees
}

// parseCodexTurn reads one copy, and reports whether it could be read; a missing one says nothing.
func parseCodexTurn(raw string) (codexTurn, bool) {
	if strings.TrimSpace(raw) == "" {
		return codexTurn{}, true
	}
	if !gjson.Valid(raw) {
		return codexTurn{}, false
	}
	text := func(key string) string { return strings.TrimSpace(gjson.Get(raw, key).String()) }
	return codexTurn{
		Kind: text("request_kind"), Source: text("thread_source"), Session: text("session_id"), Thread: text("thread_id"),
		Subagent: text("subagent_kind"), Parent: text("parent_thread_id"), Fork: text("forked_from_thread_id"),
	}, true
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
