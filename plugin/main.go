// quota-pilot is a CLIProxyAPI plugin: it chooses the account for each Claude Code session by
// quota and reset time, keeps sessions on their account, moves a session to another model or
// provider when the one it asks for is used up, and publishes its state for the Claude Code band
// and the management panel.
package main

/*
#include <stdint.h>
#include <stdlib.h>

typedef struct {
	void* ptr;
	size_t len;
} cliproxy_buffer;

typedef int (*cliproxy_host_call_fn)(void*, const char*, const uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_host_free_fn)(void*, size_t);

typedef struct {
	uint32_t abi_version;
	void* host_ctx;
	cliproxy_host_call_fn call;
	cliproxy_host_free_fn free_buffer;
} cliproxy_host_api;

typedef int (*cliproxy_plugin_call_fn)(char*, uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_plugin_free_fn)(void*, size_t);
typedef void (*cliproxy_plugin_shutdown_fn)(void);

typedef struct {
	uint32_t abi_version;
	cliproxy_plugin_call_fn call;
	cliproxy_plugin_free_fn free_buffer;
	cliproxy_plugin_shutdown_fn shutdown;
} cliproxy_plugin_api;

extern int cliproxyPluginCall(char*, uint8_t*, size_t, cliproxy_buffer*);
extern void cliproxyPluginFree(void*, size_t);
extern void cliproxyPluginShutdown(void);

static const cliproxy_host_api* stored_host;

static void store_host_api(const cliproxy_host_api* host) {
	stored_host = host;
}

static int call_host_api(const char* method, const uint8_t* request, size_t request_len, cliproxy_buffer* response) {
	if (stored_host == NULL || stored_host->call == NULL) {
		return 1;
	}
	return stored_host->call(stored_host->host_ctx, method, request, request_len, response);
}

static void free_host_buffer(void* ptr, size_t len) {
	if (stored_host != NULL && stored_host->free_buffer != NULL && ptr != NULL) {
		stored_host->free_buffer(ptr, len);
	}
}
*/
import "C"

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
	"unsafe"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/kuan0808/cliproxy-kit/plugin/policy"

	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// version is set by release builds (-ldflags "-X main.version=1.2.3"); a source build says dev.
var version = "dev"

var (
	state      = core.New(newBootID(), nil)
	hostClosed atomic.Bool
	// lifeMu serializes starting and stopping the background loops, so a reconfigure that
	// arrives during a shutdown never starts loops the shutdown does not wait for.
	lifeMu sync.Mutex
	loops  *loopSet
	loaded sync.Once
)

type loopSet struct {
	cancel context.CancelFunc
	done   sync.WaitGroup
}

type envelope struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *envelopeError  `json:"error,omitempty"`
}

type envelopeError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func main() {}

//export cliproxy_plugin_init
func cliproxy_plugin_init(host *C.cliproxy_host_api, plugin *C.cliproxy_plugin_api) C.int {
	if plugin == nil {
		return 1
	}
	C.store_host_api(host)
	hostClosed.Store(false)
	plugin.abi_version = C.uint32_t(pluginabi.ABIVersion)
	plugin.call = C.cliproxy_plugin_call_fn(C.cliproxyPluginCall)
	plugin.free_buffer = C.cliproxy_plugin_free_fn(C.cliproxyPluginFree)
	plugin.shutdown = C.cliproxy_plugin_shutdown_fn(C.cliproxyPluginShutdown)
	return 0
}

//export cliproxyPluginCall
func cliproxyPluginCall(method *C.char, request *C.uint8_t, requestLen C.size_t, response *C.cliproxy_buffer) C.int {
	if response != nil {
		response.ptr = nil
		response.len = 0
	}
	if method == nil {
		writeResponse(response, errorEnvelope("invalid_method", "method is required"))
		return 1
	}
	var requestBytes []byte
	if request != nil && requestLen > 0 {
		requestBytes = C.GoBytes(unsafe.Pointer(request), C.int(requestLen))
	}
	raw, errHandle := handleMethod(C.GoString(method), requestBytes)
	if errHandle != nil {
		state.NoteError(C.GoString(method) + ": " + errHandle.Error())
		writeResponse(response, errorEnvelope("plugin_error", errHandle.Error()))
		return 1
	}
	writeResponse(response, raw)
	return 0
}

//export cliproxyPluginFree
func cliproxyPluginFree(ptr unsafe.Pointer, _ C.size_t) {
	if ptr != nil {
		C.free(ptr)
	}
}

//export cliproxyPluginShutdown
func cliproxyPluginShutdown() {
	stopLoops()
	hostClosed.Store(true)
}

func handleMethod(method string, request []byte) (out []byte, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	switch method {
	case pluginabi.MethodPluginRegister, pluginabi.MethodPluginReconfigure:
		if errConfigure := configure(request); errConfigure != nil {
			return nil, errConfigure
		}
		startLoops()
		return okEnvelope(registration())
	case pluginabi.MethodPluginQuiesce, pluginabi.MethodPluginShutdown:
		stopLoops()
		return okEnvelope(map[string]any{})
	case pluginabi.MethodSchedulerPick:
		return pick(request)
	case pluginabi.MethodUsageHandle:
		return usage(request)
	case pluginabi.MethodModelRoute:
		return route(request)
	case pluginabi.MethodRequestInterceptBefore:
		return intercept(request)
	case pluginabi.MethodRequestInterceptAfter:
		return interceptAfter(request)
	case pluginabi.MethodManagementRegister:
		return okEnvelope(map[string]any{
			"routes": []map[string]string{
				{"Method": http.MethodGet, "Path": "/quota-pilot/snapshot"},
				{"Method": http.MethodGet, "Path": "/quota-pilot/usage"},
				{"Method": http.MethodGet, "Path": "/quota-pilot/usage/session"},
				{"Method": http.MethodGet, "Path": "/quota-pilot/timeline"},
				{"Method": http.MethodPost, "Path": "/quota-pilot/refresh"},
			},
			"resources": []map[string]string{
				{"Path": "/band", "Description": "Snapshot for quota-band, and its commands; needs a client key the proxy accepted"},
				{"Path": "/pool", "Description": "Pooled quota per model for agents, read by quota-pool; needs a client key the proxy accepted"},
				pageResource,
			},
		})
	case pluginabi.MethodManagementHandle:
		return managementResponse(request)
	default:
		return errorEnvelope("unknown_method", "unknown method: "+method), nil
	}
}

func configure(raw []byte) error {
	var req struct {
		ConfigYAML []byte `json:"config_yaml"`
	}
	if len(raw) > 0 {
		if errUnmarshal := json.Unmarshal(raw, &req); errUnmarshal != nil {
			return errUnmarshal
		}
	}
	settings, problem := policy.Read(req.ConfigYAML)
	if problem != nil {
		state.RejectConfig(settings.Status, problem)
		return nil
	}
	cfg := settings.Legacy
	if settings.Status.Mode != "legacy" {
		effective := settings.Revision.Effective
		cfg = policy.Legacy{
			MinFiveHourLeftPercent: effective.MinFiveHourLeftPercent,
			IdlePollMinutes:        effective.IdlePollMinutes,
			ContextLengths:         effective.ContextLengths,
		}
	}
	state.SetConfig(core.Config{
		Policy:                 settings.Status,
		FallbackMap:            cfg.FallbackMap,
		MinFiveHourLeftPercent: cfg.MinFiveHourLeftPercent,
		IdlePollMinutes:        cfg.IdlePollMinutes,
		ContextLengths:         cfg.ContextLengths,
	})
	return nil
}

func registration() map[string]any {
	return map[string]any{
		"schema_version": pluginabi.SchemaVersion,
		"metadata": pluginapi.Metadata{
			Name:             "Quota Pilot",
			Version:          version,
			Author:           "kuan0808",
			GitHubRepository: "https://github.com/kuan0808/cliproxy-kit",
			Logo:             logo,
			ConfigFields:     legacyFields(),
		},
		"capabilities": map[string]any{
			"scheduler":                   true,
			"scheduler_across_priorities": true,
			"usage_plugin":                true,
			"model_router":                true,
			"request_interceptor":         true,
			"management_api":              true,
		},
	}
}

func legacyFields() []pluginapi.ConfigField {
	if state.Config().Policy.Present {
		return nil
	}
	// Descriptions are shown as written in the management panel, which has no translations
	// for plugin fields, so each is in English, then Chinese; no quotes, apostrophes,
	// ampersands or angle brackets, which the panel would show escaped.
	return []pluginapi.ConfigField{
		{Name: "fallback_map", Type: pluginapi.ConfigFieldTypeObject,
			Description: "What runs when a model is used up on every account, as key: target. The key is a provider or the start of a model id, the longest match wins; the target is a model, or provider:model. For example claude-fable: claude-opus-5-5 and claude: codex:gpt-6.1-sol. A target of the same provider is used by itself, and the session returns once the model is back and it has rested an hour; the band offers a target from another provider and may ask you to confirm the switch. / 模型在所有帳號都用完時改用什麼，寫成 鍵: 目標。鍵是供應商，或模型 id 的開頭，取最長相符者；目標是模型，或 供應商:模型。例如 claude-fable: claude-opus-5-5 以及 claude: codex:gpt-6.1-sol。同一個供應商的目標會自動套用，等原模型恢復且 session 閒置滿一小時後自動換回；額度列會顯示其他供應商的目標，切換前可能會請你確認。"},
		{Name: "min_five_hour_left_percent", Type: pluginapi.ConfigFieldTypeNumber,
			Description: "New sessions prefer accounts with at least this percentage of their 5-hour quota left or a reset within 30 minutes. Default 25. / 新 session 優先使用 5 小時額度剩餘比例達到此門檻，或額度將在 30 分鐘內重置的帳號。預設 25。"},
		{Name: "idle_poll_minutes", Type: pluginapi.ConfigFieldTypeInteger,
			Description: "Minutes between background quota checks for eligible Claude and Codex accounts only. Default 10. / 背景查詢額度的間隔，單位為分鐘。只查詢符合條件的 Claude 和 Codex 帳號。預設 10。"},
		{Name: "context_lengths", Type: pluginapi.ConfigFieldTypeObject,
			Description: "Context window per model, to tell whether a conversation fits another model. Empty uses the built-in table. / 各模型的 context 大小，用來判斷對話能不能改送到另一個模型。不填就用內建表。"},
	}
}

func pick(raw []byte) (out []byte, err error) {
	var req pluginapi.SchedulerPickRequest
	if errUnmarshal := json.Unmarshal(raw, &req); errUnmarshal != nil {
		return nil, errUnmarshal
	}
	cands := make([]core.Candidate, 0, len(req.Candidates))
	for _, c := range req.Candidates {
		cands = append(cands, core.Candidate{ID: c.ID, Provider: c.Provider})
	}
	canonical, _ := req.Options.Metadata["canonical_session_id"].(string)
	parent, _ := req.Options.Metadata["parent_session_id"].(string)
	defer func() {
		// A failed decision still answers with a candidate, so the session is never handed
		// back to the native selector mid-way.
		if r := recover(); r != nil {
			state.NoteError(fmt.Sprintf("pick panic: %v", r))
			if id := core.FallbackPick(cands); id != "" && canonical != "" {
				out, err = okEnvelope(pluginapi.SchedulerPickResponse{AuthID: id, Handled: true})
				return
			}
			out, err = okEnvelope(pluginapi.SchedulerPickResponse{Handled: false})
		}
	}()
	in := core.PickInput{
		Provider: req.Provider, Providers: req.Providers, Model: req.Model,
		Canonical: canonical, Parent: parent, Candidates: cands,
	}
	// While the binding's retry waits for its account, the account list is read again when old,
	// so an account removed or disabled meanwhile ends the wait.
	if state.NeedsAccountList(in) {
		if infos, ok := readInventory(); ok && len(infos) > 0 {
			state.UpdateInventory(infos)
		}
	}
	// After a quiet spell every reading is stale: a pick that would choose blind reads them first.
	if state.NeedsQuotaRead(in) {
		readForPick(in)
	}
	result := state.Pick(in)
	switch {
	case !result.Handled:
		return okEnvelope(pluginapi.SchedulerPickResponse{Handled: false})
	case result.Reject:
		// Kept for the retry on its own account: the reason reaches Claude Code's retry line.
		return okEnvelope(pluginapi.SchedulerPickResponse{Handled: true, Reject: true, RejectReason: result.Reason})
	}
	return okEnvelope(pluginapi.SchedulerPickResponse{AuthID: result.AuthID, Handled: true})
}

func usage(raw []byte) ([]byte, error) {
	var r pluginapi.UsageRecord
	if errUnmarshal := json.Unmarshal(raw, &r); errUnmarshal != nil {
		return nil, errUnmarshal
	}
	state.Observe(core.Usage{
		Provider: strings.ToLower(r.Provider), Model: r.Model, SessionID: r.SessionID, ParentID: r.ParentSessionID,
		TraceID: r.TraceID, AuthID: r.AuthID, AuthIndex: r.AuthIndex, Failed: r.Failed, StatusCode: r.Failure.StatusCode,
		RequestedAt: r.RequestedAt, Input: r.Detail.InputTokens, Output: r.Detail.OutputTokens,
		CacheRead: r.Detail.CacheReadTokens, CacheCreation: r.Detail.CacheCreationTokens,
		ResponseHeader: r.ResponseHeaders, TierAsked: tierOf(r.ServiceTier), TierServed: servedTier(r), ClientKey: r.APIKey,
		ErrorText: r.Failure.Body, Latency: r.Latency, TTFT: r.TTFT,
	})
	return okEnvelope(map[string]any{})
}

// tierOf is a service tier as the log keeps it.
func tierOf(tier string) string {
	return strings.ToLower(strings.TrimSpace(tier))
}

// servedTier is the tier the provider reported serving a request at, "" when it does not say. The
// ChatGPT backend that answers a Codex account signed in with ChatGPT, at its default address, names
// "default" whatever tier served it (Fast runs half again as fast and still reads "default"), so it
// says none.
func servedTier(r pluginapi.UsageRecord) string {
	chatgpt := r.BaseURL == "" || strings.Contains(r.BaseURL, "chatgpt.com")
	if strings.EqualFold(r.Provider, "codex") && r.AuthType == "oauth" && chatgpt {
		return ""
	}
	return tierOf(r.ResponseServiceTier)
}

// askedTier is the speed a request asks for: Claude's fast mode as "fast", else its service tier
// (Codex sends Fast as "priority"), "auto" when it names none, as the host does.
func askedTier(format string, body []byte) string {
	if format == "claude" && tierOf(gjson.GetBytes(body, "speed").String()) == "fast" {
		return "fast"
	}
	if tier := tierOf(gjson.GetBytes(body, "service_tier").String()); tier != "" {
		return tier
	}
	return "auto"
}

// otherDevice is the address of the other device a request reached the proxy from; "" for this
// machine, or where it cannot be told. A reverse proxy in front of the proxy (Tailscale Serve)
// appends the client's address to X-Forwarded-For, so the last entry is the one a client cannot
// forge; a client on this machine has one of its own addresses. A client reaching the port
// directly, with no reverse proxy between, is not told apart.
func otherDevice(headers http.Header) string {
	forwarded := headers.Values("X-Forwarded-For")
	if len(forwarded) == 0 {
		return ""
	}
	list := strings.Split(forwarded[len(forwarded)-1], ",")
	ip := net.ParseIP(strings.TrimSpace(list[len(list)-1]))
	if ip == nil || ip.IsLoopback() || ownAddress(ip) {
		return ""
	}
	return ip.String()
}

// deviceName is the name DNS gives a device's address, its first label ("laptop" for MagicDNS's
// "laptop.tail1234.ts.net."); "" while it is looked up, or where there is none. An address is
// looked up apart from the request that brings it, again at most hourly, and only so many are.
func deviceName(addr string) string {
	devices.Lock()
	defer devices.Unlock()
	d, ok := devices.names[addr]
	if (!ok && len(devices.names) < 256) || (ok && time.Since(d.at) > time.Hour) {
		devices.names[addr] = deviceLookup{name: d.name, at: time.Now()}
		go lookupDevice(lookupAddr, addr, d.name)
	}
	return d.name
}

var devices = struct {
	sync.Mutex
	names map[string]deviceLookup
}{names: map[string]deviceLookup{}}

type deviceLookup struct {
	name string
	at   time.Time
}

var tailnetRange = netip.MustParsePrefix("100.64.0.0/10")

var lookupAddr = reverseLookup

func reverseLookup(ctx context.Context, addr, server string) ([]string, error) {
	if server == "" {
		return net.DefaultResolver.LookupAddr(ctx, addr)
	}
	resolver := net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, server)
		},
	}
	return resolver.LookupAddr(ctx, addr)
}

func lookupDevice(lookup func(context.Context, string, string) ([]string, error), addr, known string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	label := func(ctx context.Context, server string) string {
		names, err := lookup(ctx, addr, server)
		if err != nil || len(names) == 0 {
			return ""
		}
		first, _, _ := strings.Cut(names[0], ".")
		return first
	}

	// The system resolver may not send reverse lookups to MagicDNS even on a tailnet.
	// Leave the rest of the five seconds for the system if Tailscale has no answer.
	var name string
	if ip, err := netip.ParseAddr(addr); err == nil && tailnetRange.Contains(ip) {
		short, stop := context.WithTimeout(ctx, time.Second)
		name = label(short, "100.100.100.100:53")
		stop()
	}
	if name == "" {
		name = label(ctx, "")
	}
	if name == "" {
		name = known
	}
	devices.Lock()
	devices.names[addr] = deviceLookup{name: name, at: time.Now()}
	devices.Unlock()
}

// ownAddresses are this machine's addresses, read again at most once a minute: a VPN can change
// them.
var ownAddresses struct {
	sync.Mutex
	at   time.Time
	list []net.IP
}

func ownAddress(ip net.IP) bool {
	ownAddresses.Lock()
	defer ownAddresses.Unlock()
	if time.Since(ownAddresses.at) > time.Minute {
		ownAddresses.at, ownAddresses.list = time.Now(), nil
		if addrs, err := net.InterfaceAddrs(); err == nil {
			for _, a := range addrs {
				if n, ok := a.(*net.IPNet); ok {
					ownAddresses.list = append(ownAddresses.list, n.IP)
				}
			}
		}
	}
	for _, own := range ownAddresses.list {
		if own.Equal(ip) {
			return true
		}
	}
	return false
}

func route(raw []byte) ([]byte, error) {
	var req pluginapi.ModelRouteRequest
	if errUnmarshal := json.Unmarshal(raw, &req); errUnmarshal != nil {
		return nil, errUnmarshal
	}
	attachments, encoded := attachmentsOf(req.Body)
	in := core.RouteInput{
		// Fallback routing is for Claude Code sessions, which name themselves in this
		// header: the host names a request's session only after routing.
		Session:        strings.TrimSpace(req.Headers.Get("X-Claude-Code-Session-Id")),
		RequestedModel: req.RequestedModel,
		BodyBytes:      len(req.Body) - encoded,
		Attachments:    attachments,
		MaxOutput:      int(gjson.GetBytes(req.Body, "max_tokens").Int()),
		Available:      req.AvailableProviders,
		Turn:           conversationTurn(req.Body),
	}
	d := state.Route(in)
	for {
		if d.Recheck && in.InventoryRead == "" {
			in.InventoryRead = "failed"
			infos, ok := readInventory()
			if ok && len(infos) > 0 {
				state.UpdateInventory(infos)
				in.InventoryRead = "done"
			}
		} else if d.Refresh && in.QuotaRead == "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			done := make(chan bool, 1)
			go func() {
				complete, outcomes := pollOnce(ctx, minRepoll, false)
				for _, outcome := range outcomes {
					complete = complete && outcome.Failure == ""
				}
				done <- complete
			}()
			in.QuotaRead = "failed"
			select {
			case complete := <-done:
				if complete && ctx.Err() == nil {
					in.QuotaRead = "done"
				}
			case <-ctx.Done():
			}
		} else {
			break
		}
		d = state.Route(in)
	}
	if !d.Handled {
		return okEnvelope(pluginapi.ModelRouteResponse{Handled: false})
	}
	return okEnvelope(pluginapi.ModelRouteResponse{
		Handled: true, TargetKind: pluginapi.ModelRouteTargetProvider,
		Target: d.Provider, TargetModel: d.Model, Reason: d.Reason,
	})
}

// attachmentsOf counts the images and documents a Claude request carries, in its messages and in
// the tool results within them, and the bytes their encoded data takes, which is not text.
func attachmentsOf(body []byte) (count, encoded int) {
	var walk func(parts gjson.Result)
	walk = func(parts gjson.Result) {
		parts.ForEach(func(_, part gjson.Result) bool {
			if data := part.Get("source.data"); part.Get("source.type").String() == "base64" && data.Exists() {
				count++
				encoded += len(data.Raw)
			}
			if inner := part.Get("content"); inner.IsArray() {
				walk(inner)
			}
			return true
		})
	}
	gjson.GetBytes(body, "messages").ForEach(func(_, m gjson.Result) bool {
		walk(m.Get("content"))
		return true
	})
	return count, encoded
}

// conversationTurn is the legacy fallback heuristic. It cannot see an agent identified
// only by a header or establish who owns the session (docs/route-identity.md).
func conversationTurn(body []byte) bool {
	if len(gjson.GetBytes(body, "tools").Array()) == 0 && gjson.GetBytes(body, "thread.type").String() != "continue" {
		return false
	}
	return !fromSubagent(body)
}

// fromSubagent reads the fields the proxy's session.ClaudeMetadataIdentities reads for a parent
// or an agent: in the JSON form of metadata.user_id, or beside the legacy form.
func fromSubagent(body []byte) bool {
	meta := gjson.GetBytes(body, "metadata")
	fields := []string{"agent_id", "subagent_id", "parent_session_id", "parent_agent_id", "parent_id"}
	if user := strings.TrimSpace(meta.Get("user_id").String()); strings.HasPrefix(user, "{") {
		meta = gjson.Parse(user)
	}
	for _, f := range fields {
		if v := strings.TrimSpace(meta.Get(f).String()); v != "" && v != "main" {
			return true
		}
	}
	return false
}

// intercept runs before credential selection: it stops continuations that need a stateless replay
// and routes that cannot run, and marks requests carrying a message thread for the usage record.
func intercept(raw []byte) ([]byte, error) {
	var req pluginapi.RequestInterceptRequest
	if errUnmarshal := json.Unmarshal(raw, &req); errUnmarshal != nil {
		return nil, errUnmarshal
	}
	canonical, _ := req.Metadata["canonical_session_id"].(string)
	sessionID := sessionOf(req.Headers, req.Metadata)
	if req.SourceFormat == "claude" {
		parent, _ := req.Metadata["parent_session_id"].(string)
		if canonical == "" {
			// The before-auth hook can run before the host populates canonical session metadata.
			if info, ok := cliproxysession.ExtractSessionInfo(req.Headers, req.Body, req.Metadata); ok && info.ClientType == "claude" {
				canonical, parent = info.SessionID, info.ParentSessionID
			}
		}
		if canonical != "" {
			sessionID = core.RawSession(core.RootSession(canonical, parent))
		}
	}
	in := core.InterceptInput{
		Session:        sessionID,
		Canonical:      canonical,
		TraceID:        req.TraceID,
		Format:         req.SourceFormat,
		Model:          req.Model,
		RequestedModel: req.RequestedModel,
		Thread:         gjson.GetBytes(req.Body, "thread.type").String(),
		Tools:          len(gjson.GetBytes(req.Body, "tools").Array()),
		Tier:           askedTier(req.SourceFormat, req.Body),
		Remote:         otherDevice(req.Headers) != "",
		Path:           pathOf(req.Metadata),
	}
	if state.NeedsThreadAccountList(in) {
		if infos, ok := readInventory(); ok {
			state.UpdateInventory(infos)
		}
	}
	d := state.Intercept(in)
	if !d.Terminate {
		return okEnvelope(pluginapi.RequestInterceptResponse{})
	}
	detail := map[string]any{"type": "invalid_request_error", "message": d.Message}
	if d.ErrorCode != "" {
		detail["details"] = map[string]any{"error_code": d.ErrorCode}
	}
	body, errMarshal := json.Marshal(map[string]any{"type": "error", "error": detail})
	if errMarshal != nil {
		return nil, errMarshal
	}
	return okEnvelope(pluginapi.RequestInterceptResponse{
		Terminate:       true,
		StatusCode:      http.StatusBadRequest,
		ResponseHeaders: http.Header{"Content-Type": {"application/json"}},
		ResponseBody:    body,
	})
}

// pathOf is a request's path as the proxy puts it in the request's metadata.
func pathOf(metadata map[string]any) string {
	path, _ := metadata[cliproxyexecutor.RequestPathMetadataKey].(string)
	return path
}

// interceptAfter runs once the account is chosen, when the host has named the request's session:
// every session is named by what its requests say (see noteRequestSession), from whatever machine.
func interceptAfter(raw []byte) ([]byte, error) {
	var req pluginapi.RequestInterceptRequest
	if errUnmarshal := json.Unmarshal(raw, &req); errUnmarshal != nil {
		return nil, errUnmarshal
	}
	// What the session itself asked: not a Claude Code subagent's task, nor a side request (a title,
	// a check), which carries no tools.
	canonical, _ := req.Metadata["canonical_session_id"].(string)
	parent, _ := req.Metadata["parent_session_id"].(string)
	subagent := core.RootSession(canonical, parent) != canonical
	if req.SourceFormat != "claude" || !subagent && gjson.GetBytes(req.Body, "tools.#").Int() > 0 {
		noteRequestSession(sessionOf(req.Headers, req.Metadata), req.SourceFormat, req.Headers, req.Body, time.Now())
	}
	return okEnvelope(pluginapi.RequestInterceptResponse{})
}

// sessionOf returns Claude Code's own session id: its header, else the host's canonical id.
func sessionOf(headers http.Header, metadata map[string]any) string {
	if id := strings.TrimSpace(headers.Get("X-Claude-Code-Session-Id")); id != "" {
		return id
	}
	canonical, _ := metadata["canonical_session_id"].(string)
	parent, _ := metadata["parent_session_id"].(string)
	if canonical == "" {
		return ""
	}
	return core.RawSession(core.RootSession(canonical, parent))
}

// managementResponse serves the full snapshot on the management route (management key checked
// by the host), and on the resource routes, which the host does not authenticate, the email-free
// band snapshot and the pool, each behind a client key the proxy accepted. A path it does not know
// gets no snapshot.
func managementResponse(raw []byte) ([]byte, error) {
	var req pluginapi.ManagementRequest
	if len(raw) > 0 {
		if errUnmarshal := json.Unmarshal(raw, &req); errUnmarshal != nil {
			return nil, errUnmarshal
		}
	}
	if strings.HasSuffix(req.Path, "/refresh") && req.Method == http.MethodPost {
		return refreshResponse()
	}
	if strings.HasSuffix(req.Path, "/usage/session") {
		return usageSessionResponse(req.Query)
	}
	if strings.HasSuffix(req.Path, "/usage") {
		return usageResponse(req.Query)
	}
	if strings.HasSuffix(req.Path, "/timeline") {
		return timelineResponse(req.Query)
	}
	if strings.HasSuffix(req.Path, pageResource["Path"]) {
		return pageResponse()
	}
	if strings.HasSuffix(req.Path, "/pool") {
		return poolResponse(req)
	}
	var doc any
	switch {
	case strings.HasSuffix(req.Path, "/band"):
		client, known := requestClient(req.Headers)
		if !known {
			return httpResponse(http.StatusUnauthorized, keyRequired)
		}
		// The session header selects a session, but another caller can reuse it. MayName
		// allows unowned sessions. Apply requires the key recorded on successful service.
		// Commands travel with a read because resources only accept GET.
		session := headerText(req.Headers, "X-Band-Session")
		if state.MayName(session, client) {
			noteBandSession(req.Headers, time.Now())
		}
		var cmd core.Command
		if raw := headerText(req.Headers, "X-Band-Command"); raw != "" && json.Unmarshal([]byte(raw), &cmd) == nil && cmd.Session == session {
			cmd.CreatedAt, cmd.AuthID, cmd.Client = time.Now(), state.FromOpaque(cmd.AuthID), client
			state.Apply(cmd)
		}
		doc = state.BuildForBand(session, headerText(req.Headers, "X-Band-Model"), client)
	case req.Path == "/v0/management/quota-pilot/snapshot":
		if !req.Query.Has("model") && !req.Query.Has("provider") {
			doc = state.Build()
			break
		}
		provider, model := strings.TrimSpace(req.Query.Get("provider")), strings.TrimSpace(req.Query.Get("model"))
		if len(req.Query["provider"]) != 1 || len(req.Query["model"]) != 1 || provider == "" || model == "" {
			return httpResponse(http.StatusBadRequest, []byte(`{"error":"give one provider and one model"}`))
		}
		doc = state.BuildForModel(strings.ToLower(provider), model)
	default:
		return httpResponse(http.StatusNotFound, []byte(`{"error":"not found"}`))
	}
	body, errMarshal := json.Marshal(doc)
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(http.StatusOK, body)
}

// poolFloor is a floor as /pool takes it: one unsigned decimal number, from 0 to 100.
var poolFloor = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?$`)

// poolResponse answers /pool, the pooled quota an agent decides dispatch on (core/pool.go), behind
// the band's key check. It has the providers read the accounts that are due, then reads the host's
// account list and the models its registry holds for each credential.
func poolResponse(req pluginapi.ManagementRequest) ([]byte, error) {
	if _, known := requestClient(req.Headers); !known {
		return httpResponse(http.StatusUnauthorized, keyRequired)
	}
	in := core.PoolInput{Version: version, Models: req.Query["model"]}
	switch floors := req.Query["floor"]; {
	case len(floors) > 1:
		return httpResponse(http.StatusBadRequest, []byte(`{"error":"floor is given once"}`))
	case len(floors) == 1:
		whole, fraction, _ := strings.Cut(floors[0], ".")
		whole = strings.TrimLeft(whole, "0")
		if !poolFloor.MatchString(floors[0]) || len(whole) > 3 || len(whole) == 3 && whole > "100" || whole == "100" && strings.Trim(fraction, "0") != "" {
			return httpResponse(http.StatusBadRequest, []byte(`{"error":"floor is a percent from 0 to 100"}`))
		}
		if len(in.Models) == 0 {
			return httpResponse(http.StatusBadRequest, []byte(`{"error":"floor needs a model"}`))
		}
		f, _ := strconv.ParseFloat(floors[0], 64)
		in.Floor = &f
	}
	readDueForPool()
	in.List, in.ListRead = readInventory()
	if in.ListRead && len(in.List) > 0 {
		state.UpdateInventory(in.List)
	}
	in.Registry, in.RegistryRead = readRegistry()
	state.UpdateRegistry(in.Registry)
	body, errMarshal := json.Marshal(state.Pool(in))
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(http.StatusOK, body)
}

// poolReadMu holds poolReadAt, when a /pool call last had the providers read: at most once a
// minute however many callers ask, and one asking meanwhile waits for that read.
var (
	poolReadMu sync.Mutex
	poolReadAt time.Time
)

// readDueForPool reads, within 10 seconds, the accounts not read within twice the idle poll
// interval, or holding a weekly window whose reset passed since: the loop pauses while the proxy
// is idle, and a /pool read does not count as activity.
func readDueForPool() {
	poolReadMu.Lock()
	defer poolReadMu.Unlock()
	if now := time.Now(); !poolReadAt.IsZero() && now.Sub(poolReadAt) < minRepoll {
		return
	}
	poolReadAt = time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pollOnce(ctx, 2*time.Duration(state.Config().IdlePollMinutes)*time.Minute, false)
}

// pickReadMu holds pickReadAt, when a pick last had the providers read: at most once a minute
// however many picks ask, and one asking meanwhile waits for that read.
var (
	pickReadMu sync.Mutex
	pickReadAt time.Time
)

// pickReadWait is how long a pick waits for the quota it reads first: a usage read answers in well
// under a second, and a request should not wait on a slow one.
const pickReadWait = 2 * time.Second

// readForPick reads, within pickReadWait, the accounts not read in the last minute, for a pick that
// would otherwise choose blind (core.State.NeedsQuotaRead).
func readForPick(in core.PickInput) {
	pickReadMu.Lock()
	defer pickReadMu.Unlock()
	if !pickReadAt.IsZero() && time.Since(pickReadAt) < minRepoll {
		return
	}
	pickReadAt = time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), pickReadWait)
	defer cancel()
	complete, _ := pollOnce(ctx, minRepoll, false)
	state.Note(core.LogEntry{Session: core.RawSession(core.RootSession(in.Canonical, in.Parent)), Provider: in.Provider, Model: in.Model,
		Ev: core.EventPickRead, OK: complete})
}

// readServed keeps the models each account serves, which a fallback rule is checked against
// (docs/adr/0008).
func readServed() {
	registry, _ := readRegistry()
	state.UpdateRegistry(registry)
}

// readRegistry reads the model names the host's registry holds for every credential it holds;
// false when it did not answer.
func readRegistry() ([]core.Registered, bool) {
	raw, errModels := callHost(pluginabi.MethodHostAuthModels, pluginapi.HostAuthModelsRequest{})
	if errModels != nil {
		state.NoteError("auth models: " + errModels.Error())
		return nil, false
	}
	var answer pluginapi.HostAuthModelsResponse
	if errDecode := json.Unmarshal(raw, &answer); errDecode != nil {
		state.NoteError("auth models decode: " + errDecode.Error())
		return nil, false
	}
	state.ClearError("auth models")
	out := make([]core.Registered, 0, len(answer.Credentials))
	for _, c := range answer.Credentials {
		out = append(out, core.Registered{ID: c.ID, Provider: c.Provider, Index: c.AuthIndex, Models: c.Models})
	}
	return out, true
}

// keyRequired is the answer of a resource to a key the proxy has not accepted in the last week.
var keyRequired = []byte(`{"error":"a client key the proxy accepted in the last week is required"}`)

// requestClient is who a resource request's client key is to the proxy, when it accepted that key
// in the last week (see core.State.Client).
func requestClient(h http.Header) (string, bool) {
	token, _ := strings.CutPrefix(h.Get("Authorization"), "Bearer ")
	return state.Client(strings.TrimSpace(token))
}

func httpResponse(status int, body []byte) ([]byte, error) {
	return okEnvelope(map[string]any{
		"StatusCode": status,
		"Headers":    http.Header{"Content-Type": {"application/json"}, "Cache-Control": {"no-store"}},
		"Body":       body,
	})
}

// ---- background loops: quota polling, command intake, snapshot file ----

func startLoops() {
	lifeMu.Lock()
	defer lifeMu.Unlock()
	if loops != nil {
		return
	}
	loaded.Do(loadState)
	ctx, cancel := context.WithCancel(context.Background())
	l := &loopSet{cancel: cancel}
	l.done.Add(3)
	go func() { defer l.done.Done(); pollLoop(ctx) }()
	go func() { defer l.done.Done(); storeLoop(ctx) }()
	go func() { defer l.done.Done(); warmReport(ctx) }()
	loops = l
}

// stopLoops cancels the loops and returns once they, and every host call they made, have ended.
func stopLoops() {
	lifeMu.Lock()
	defer lifeMu.Unlock()
	if loops == nil {
		return
	}
	loops.cancel()
	loops.done.Wait()
	loops = nil
	saveState()
	appendLog(state.TakeLog())
	saveNamed()
}

// The host never tells a plugin when it is disabled, so pollLoop pauses usage polls
// when idle. Keep checking for settled falls between polls even without traffic.
func pollLoop(ctx context.Context) {
	var last time.Time
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	// The host loads credentials after plugins register; give it a moment.
	select {
	case <-ctx.Done():
		return
	case <-time.After(5 * time.Second):
	}
	for {
		interval := time.Duration(state.Config().IdlePollMinutes) * time.Minute
		if last.IsZero() || (!state.Idle() && time.Since(last) >= interval) {
			if complete, _ := pollOnce(ctx, minRepoll, false); complete {
				last = time.Now()
				readServed()
			}
		} else {
			clearCooldowns()
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// One poll at a time, the loop's or one asked for (a refresh waits for a running one only as long as
// its deadline lets it), when each account's quota and Claude plan were last read, and since when
// the host has listed no account.
var (
	pollTurn     = make(chan struct{}, 1)
	polledAt     = map[string]time.Time{}
	planReadAt   = map[string]time.Time{}
	emptiedSince time.Time
)

// pollWorkers is how many accounts are read at once: a refresh of many accounts fits its deadline,
// and no provider is asked for many at a time.
const pollWorkers = 4

// planTTL is how long a Claude plan read is trusted when nothing says it changed.
const planTTL = time.Hour

// planDue tells whether a Claude plan read at readAt is read again now: never read since the proxy
// started, read more than planTTL ago, asked for by a refresh, or a window started over since,
// which a plan change does.
func planDue(readAt, startedOver, now time.Time, asked bool) bool {
	return readAt.IsZero() || now.Sub(readAt) >= planTTL || asked || startedOver.After(readAt)
}

// minRepoll is how soon an account read already is read again when asked: a refresh clicked
// again and again does not press the provider's usage endpoint.
const minRepoll = time.Minute

// due tells whether an account last read at `at` is read again now, given how fresh is enough.
func due(at, now time.Time, fresh time.Duration) bool {
	return at.IsZero() || now.Sub(at) >= fresh
}

// pollOutcome is what reading an account's quota came to: Failure is "" when it was read, else
// "login" (its login could not be read), "refused" (401 or 403), "limited" (429), "http" (another
// status), "network", "unreadable" (an answer that was no usage reading), or "late" (not reached
// before the deadline).
type pollOutcome struct {
	ID      string `json:"account"`
	Label   string `json:"label,omitempty"`
	Failure string `json:"failure,omitempty"`
	Status  int    `json:"status,omitempty"`
}

// refreshResponse flushes the readings from pollOnce before answering so the next report
// includes them.
func refreshResponse() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	complete, outcomes := pollOnce(ctx, minRepoll, true)
	readServed()
	appendLog(state.TakeLog())
	read, failed := 0, []pollOutcome{}
	for _, o := range outcomes {
		if o.Failure == "" {
			read++
			continue
		}
		if info, ok := state.Account(o.ID); ok {
			o.Label = info.Label
		}
		failed = append(failed, o)
	}
	body, errMarshal := json.Marshal(map[string]any{"read": read, "failed": failed, "complete": complete})
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(http.StatusOK, body)
}

// readInventory reads the host's credential list; false when it could not, or listed one
// incompletely.
func readInventory() (result []core.CredInfo, complete bool) {
	defer func() {
		if !complete || len(result) == 0 {
			state.InvalidateInventory()
		}
	}()
	raw, errList := callHost(pluginabi.MethodHostAuthList, map[string]any{})
	if errList != nil {
		state.NoteError("auth list: " + errList.Error())
		return nil, false
	}
	var list struct {
		Files []pluginapi.HostAuthFileEntry `json:"files"`
	}
	if errDecode := json.Unmarshal(raw, &list); errDecode != nil {
		state.NoteError("auth list decode: " + errDecode.Error())
		return nil, false
	}
	infos := make([]core.CredInfo, 0, len(list.Files))
	seen := map[string]bool{}
	for _, f := range list.Files {
		provider := strings.ToLower(f.Provider)
		if provider == "" {
			provider = strings.ToLower(f.Type)
		}
		if f.ID == "" || f.AuthIndex == "" || provider == "" || seen[f.ID] {
			return nil, false
		}
		seen[f.ID] = true
		email := f.Email
		if email == "" && strings.Contains(f.Label, "@") {
			email = f.Label
		}
		infos = append(infos, core.CredInfo{ID: f.ID, Index: f.AuthIndex, Provider: provider, Email: email, ProjectID: f.ProjectID,
			Disabled: f.Disabled, Unavailable: f.Unavailable, NextRetryAfter: f.NextRetryAfter})
	}
	state.ClearError("auth list")
	return infos, true
}

// pollOnce skips quota read within fresh unless a weekly reset passed and minRepoll elapsed. It
// reports whether the inventory was complete (else retried soon) and each quota read's outcome.
// A refresh asks for each Claude plan too, read within `fresh` of the last plan read only once.
func pollOnce(ctx context.Context, fresh time.Duration, asked bool) (complete bool, outcomes []pollOutcome) {
	select {
	case pollTurn <- struct{}{}:
		defer func() { <-pollTurn }()
	case <-ctx.Done():
		return false, nil
	}
	defer func() {
		if r := recover(); r != nil {
			state.NoteError(fmt.Sprintf("poll panic: %v", r))
			complete = false
		}
	}()
	now := time.Now()
	infos, ok := readInventory()
	if !ok {
		return false, nil
	}
	if len(infos) == 0 {
		// The host lists none before it has loaded its credentials. A list empty for a minute is
		// taken as it is, so accounts kept from before a restart that the proxy no longer holds go.
		if emptiedSince.IsZero() {
			emptiedSince = now
		} else if now.Sub(emptiedSince) >= time.Minute {
			state.UpdateInventory(nil)
		}
		return false, nil
	}
	emptiedSince = time.Time{}
	state.UpdateInventory(infos)
	// What was read of an account the host no longer holds goes with it: one added again under the
	// same id is read afresh.
	held := map[string]bool{}
	for _, info := range infos {
		held[info.ID] = true
	}
	for id := range polledAt {
		if !held[id] {
			delete(polledAt, id)
			delete(planReadAt, id)
		}
	}
	var jobs []pollJob
	for _, info := range infos {
		if info.Disabled || usageEndpoint(info.Provider) == "" {
			continue
		}
		// A weekly window whose reset passed since it was read shows full until it is read again.
		usage := due(polledAt[info.ID], now, fresh) || state.ResetPassed(info.ID) && due(polledAt[info.ID], now, minRepoll)
		j := pollJob{info: info, usage: usage, planReadAt: planReadAt[info.ID], plan: asked && due(planReadAt[info.ID], now, fresh)}
		if j.usage || info.Provider == "claude" && planDue(j.planReadAt, state.StartedOver(info.ID), now, j.plan) {
			jobs = append(jobs, j)
		}
	}
	// The accounts are read a few at a time; the maps above are written once all are back.
	results := make(chan pollResult, len(jobs))
	turns := make(chan struct{}, pollWorkers)
	var wg sync.WaitGroup
	for _, j := range jobs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case turns <- struct{}{}:
				defer func() { <-turns }()
			case <-ctx.Done():
				results <- pollResult{usage: j.usage, outcome: pollOutcome{ID: j.info.ID, Failure: "late"}}
				return
			}
			results <- pollCredential(ctx, j)
		}()
	}
	wg.Wait()
	close(results)
	for r := range results {
		if !r.planAt.IsZero() {
			planReadAt[r.outcome.ID] = r.planAt
		}
		if !r.usage {
			continue
		}
		// A failed read is tried again at the next poll, but a provider that asks to slow down is not.
		if f := r.outcome.Failure; f == "" || f == "limited" {
			polledAt[r.outcome.ID] = r.at
		}
		state.NoteReadAt(r.outcome.ID, r.outcome.Failure, r.outcome.Status, r.at)
		outcomes = append(outcomes, r.outcome)
	}
	clearCooldowns()
	return true, outcomes
}

// clearCooldowns makes the only change to proxy state, for resets approved by
// core.State.TakeCooldownClears. The proxy cannot see a reset in place and would keep
// refusing the account until the cooldown ended. A failed clear remains the plugin's
// error until a clear of that account works.
func clearCooldowns() {
	for _, c := range state.TakeCooldownClears() {
		failed := "reset cooldown " + c.Index + ": "
		_, err := callHost(pluginabi.MethodHostRoutingResetCooldown, pluginapi.HostRoutingResetCooldownRequest{AuthIndex: c.Index})
		state.Note(core.LogEntry{Account: c.ID, Provider: c.Provider, Ev: core.EventCooldownClear, OK: err == nil})
		if err != nil {
			state.NoteError(failed + err.Error())
			continue
		}
		state.ClearError(failed)
	}
}

// pollJob is one account to read: its quota when usage is set, its Claude plan when that is due or
// asked for (plan), given when it was last read.
type pollJob struct {
	info        core.CredInfo
	usage, plan bool
	planReadAt  time.Time
}

// pollResult is what reading one account came to: its quota's outcome when it was read (usage),
// when that was, and when its plan was read, zero when it was not.
type pollResult struct {
	outcome pollOutcome
	usage   bool
	at      time.Time
	planAt  time.Time
}

// accountOf is the provider account a credential logs in to, "" when its login does not say: the
// same account logged in again under a new credential is one account in the report. A Claude
// account's quota is its seat in an organization (a personal one, a Team), so the organization is
// part of it, as the host's own file names keep organizations apart; a Codex account_id is already
// one workspace's.
func accountOf(provider string, file map[string]any) string {
	text := func(key string) string {
		v, _ := file[key].(string)
		if strings.TrimSpace(v) != v {
			return ""
		}
		return v
	}
	switch provider {
	case "claude":
		if account := text("account_uuid"); account != "" && text("organization_uuid") != "" && !strings.Contains(account, "/") {
			return "claude:" + account + "/" + text("organization_uuid")
		}
	case "codex":
		if account := text("account_id"); account != "" {
			return "codex:" + account
		}
	}
	return ""
}

func uniqueFields(obj gjson.Result) bool {
	seen := map[string]bool{}
	unique := true
	obj.ForEach(func(k, _ gjson.Result) bool {
		key := k.String()
		unique = !seen[key]
		seen[key] = true
		return unique
	})
	return unique
}

func tokenObject(part string) gjson.Result {
	data, err := base64.RawURLEncoding.Strict().DecodeString(part)
	if err != nil || !utf8.Valid(data) || !json.Valid(data) {
		return gjson.Result{}
	}
	obj := gjson.ParseBytes(data)
	if !obj.IsObject() || !uniqueFields(obj) {
		return gjson.Result{}
	}
	return obj
}

func codexLoginUser(file map[string]any) (string, bool) {
	raw, present := file["id_token"]
	if !present {
		return "", true
	}
	token, _ := raw.(string)
	parts := strings.SplitN(token, ".", 3)
	if len(parts) != 3 || parts[2] == "" || strings.ContainsAny(token, "\r\n") {
		return "", false
	}
	alg := tokenObject(parts[0]).Get("alg")
	claims := tokenObject(parts[1])
	_, err := base64.RawURLEncoding.Strict().DecodeString(parts[2])
	if alg.Type != gjson.String || alg.Str == "" || strings.EqualFold(alg.Str, "none") || !claims.Exists() || err != nil {
		return "", false
	}
	auth, present := claims.Map()["https://api.openai.com/auth"]
	if !present {
		return "", true
	}
	if !auth.IsObject() || !uniqueFields(auth) {
		return "", false
	}
	fields := auth.Map()
	workspace, hasWorkspace := fields["chatgpt_account_id"]
	user, hasUser := fields["chatgpt_user_id"]
	if hasWorkspace && (workspace.Type != gjson.String || workspace.Str != file["account_id"]) {
		return "", false
	}
	if !hasUser {
		return "", true
	}
	if !hasWorkspace || user.Type != gjson.String || user.Str == "" {
		return "", false
	}
	return user.Str, true
}

// Only an explicit adapter may request a sign-in or send its token. Recognizing a
// provider in inventory or observing its attempts grants neither permission.
func usageEndpoint(provider string) string {
	switch provider {
	case "claude":
		return "https://api.anthropic.com/api/oauth/usage"
	case "codex":
		return "https://chatgpt.com/backend-api/wham/usage"
	}
	return ""
}

func pollCredential(ctx context.Context, j pollJob) (r pollResult) {
	info := j.info
	r.usage, r.outcome.ID = j.usage, info.ID
	defer func() {
		// A panic here would take the proxy down with it: it is this account's failure instead.
		if p := recover(); p != nil {
			state.NoteError(fmt.Sprintf("poll %s panic: %v", info.Index, p))
			r.outcome.Failure = "unreadable"
		}
	}()
	// A failed read is its account's (NoteReadAt), shown on its row until it reads again.
	fail := func(failure string, status int) {
		r.outcome.Failure, r.outcome.Status = failure, status
	}
	url := usageEndpoint(info.Provider)
	if url == "" || info.Disabled {
		fail("login", 0)
		return r
	}
	loginRead := false
	defer func() {
		if !loginRead {
			state.SetLoginIdentity(info, "", "", false)
		}
	}()
	raw, errGet := callHost(pluginabi.MethodHostAuthGet, pluginapi.HostAuthGetRequest{AuthIndex: info.Index})
	if errGet != nil {
		fail("login", 0)
		return r
	}
	var got pluginapi.HostAuthGetResponse
	var file map[string]any
	if json.Unmarshal(raw, &got) != nil || json.Unmarshal(got.JSON, &file) != nil {
		fail("login", 0)
		return r
	}
	// The host may have replaced a file since it listed the account.
	if got.AuthIndex != info.Index {
		fail("login", 0)
		return r
	}
	for _, key := range []string{"type", "provider"} {
		if value, ok := file[key]; ok {
			name, _ := value.(string)
			if !strings.EqualFold(name, info.Provider) {
				fail("login", 0)
				return r
			}
		}
	}

	token, _ := file["access_token"].(string)
	if token == "" {
		fail("login", 0)
		return r
	}
	// json.Unmarshal would silently take the last of two account IDs.
	if !uniqueFields(gjson.ParseBytes(got.JSON)) {
		fail("login", 0)
		return r
	}
	user, valid := "", true
	if info.Provider == "codex" {
		user, valid = codexLoginUser(file)
	}
	state.SetLoginIdentity(info, accountOf(info.Provider, file), user, valid)
	loginRead = true
	headers := map[string][]string{"Authorization": {"Bearer " + token}}
	if info.Provider == "codex" {
		if accountID, ok := file["account_id"].(string); ok && accountID != "" {
			headers["Chatgpt-Account-Id"] = []string{accountID}
		}
	} else {
		headers["anthropic-beta"] = []string{"oauth-2025-04-20"}
		headers["Content-Type"] = []string{"application/json"}
		// The Claude Code version whose reading of these two endpoints the parsing follows.
		headers["User-Agent"] = []string{"claude-cli/2.1.321 (external, cli)"}
	}
	if j.usage {
		r.at = time.Now().UTC()
		body, status, errDo := httpGet(ctx, url, headers)
		switch {
		case errDo != nil:
			fail("network", 0)
		case status == http.StatusUnauthorized || status == http.StatusForbidden:
			fail("refused", status)
		case status == http.StatusTooManyRequests:
			fail("limited", status)
		case status != http.StatusOK:
			fail("http", status)
		default:
			if !state.ReadUsage(info.ID, info.Provider, body, r.at) {
				fail("unreadable", 0)
			}
		}
	}
	// The Claude plan comes from the profile, read when planDue says, whether or not the usage read
	// worked; the plan kept from before a start shows until then.
	if now := time.Now(); info.Provider == "claude" && planDue(j.planReadAt, state.StartedOver(info.ID), now, j.plan) {
		profile, code, errProfile := httpGet(ctx, "https://api.anthropic.com/api/oauth/profile", headers)
		if errProfile == nil && code == http.StatusOK {
			state.SetPlan(info.ID, info.Provider, core.ClaudePlan(profile))
			r.planAt = now
		}
	}
	return r
}

// httpGet runs a host HTTP call that is cancelled after 20 seconds or when ctx ends.
func httpGet(ctx context.Context, url string, headers map[string][]string) ([]byte, int, error) {
	raw, errOpen := callHost(pluginabi.MethodHostHTTPOperationOpen, map[string]any{})
	if errOpen != nil {
		return nil, 0, errOpen
	}
	var opened struct {
		OperationID string `json:"operation_id"`
	}
	_ = json.Unmarshal(raw, &opened)
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	done := make(chan struct{})
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		select {
		case <-callCtx.Done():
			_, _ = callHost(pluginabi.MethodHostHTTPCancel, map[string]any{"operation_id": opened.OperationID})
		case <-done:
		}
	}()
	respRaw, errDo := callHost(pluginabi.MethodHostHTTPDo, map[string]any{
		"method": http.MethodGet, "url": url, "headers": headers, "operation_id": opened.OperationID,
	})
	close(done)
	<-watched // no host call outlives this function, so shutdown can wait for all of them
	if errDo != nil {
		return nil, 0, errDo
	}
	var resp pluginapi.HTTPResponse
	if errDecode := json.Unmarshal(respRaw, &resp); errDecode != nil {
		return nil, 0, errDecode
	}
	return resp.Body, resp.StatusCode, nil
}

// storeLoop writes what the proxy learned: the usage log as it comes, the state on a change (at
// most once a second), and the log's trim once a day. The band reads everything over the network
// (see /band), so nothing else is written for it.
func storeLoop(ctx context.Context) {
	// What 0.1.6 and earlier wrote for a band beside the proxy, and the history its backfill script
	// recovered from transcripts, read by nothing now.
	_ = os.Remove(filepath.Join(kitDir(), "snapshot.json"))
	_ = os.RemoveAll(filepath.Join(kitDir(), "commands"))
	_ = os.Remove(filepath.Join(usageDir(), "history.jsonl"))
	var lastPrune time.Time
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		storePass(&lastPrune)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// storePass is one pass of the store loop.
func storePass(lastPrune *time.Time) {
	defer func() {
		if r := recover(); r != nil {
			state.NoteError(fmt.Sprintf("store loop panic: %v", r))
		}
	}()
	appendLog(state.TakeLog())
	takeLines()
	if time.Since(*lastPrune) >= 24*time.Hour {
		pruneLog(time.Now())
		*lastPrune = time.Now()
	}
	state.Sweep()
	if state.TakeDirty() {
		saveState()
	}
	saveNamed()
}

func writeAtomic(path string, body []byte) error {
	tmp := path + ".tmp"
	if errWrite := os.WriteFile(tmp, body, 0o600); errWrite != nil {
		return errWrite
	}
	return os.Rename(tmp, path)
}

// Bindings and routes are kept across restarts: a restart must not move a session's thread.
func statePath() string { return filepath.Join(kitDir(), "state.json") }

func loadState() {
	raw, errRead := os.ReadFile(statePath())
	if errRead != nil {
		return
	}
	var p core.Persisted
	if errDecode := json.Unmarshal(raw, &p); errDecode != nil {
		state.NoteError("state file unreadable: " + errDecode.Error())
		return
	}
	state.Import(p)
}

func saveState() {
	body, errMarshal := json.Marshal(state.Export())
	if errMarshal != nil {
		return
	}
	if errWrite := writeAtomic(statePath(), body); errWrite != nil {
		state.NoteError("state file: " + errWrite.Error())
		return
	}
	state.ClearError("state file: ")
}

func kitDir() string {
	home, errHome := os.UserHomeDir()
	if errHome != nil {
		home = os.TempDir()
	}
	dir := filepath.Join(home, ".cache", "cliproxy-kit")
	_ = os.MkdirAll(dir, 0o700)
	return dir
}

func newBootID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ---- host calls and envelopes ----

var callHost = func(method string, payload any) (json.RawMessage, error) {
	if hostClosed.Load() {
		return nil, fmt.Errorf("host closed")
	}
	rawPayload, errMarshal := json.Marshal(payload)
	if errMarshal != nil {
		return nil, fmt.Errorf("marshal %s: %w", method, errMarshal)
	}
	cMethod := C.CString(method)
	defer C.free(unsafe.Pointer(cMethod))
	var response C.cliproxy_buffer
	var requestPtr *C.uint8_t
	if len(rawPayload) > 0 {
		cPayload := C.CBytes(rawPayload)
		defer C.free(cPayload)
		requestPtr = (*C.uint8_t)(cPayload)
	}
	callCode := C.call_host_api(cMethod, requestPtr, C.size_t(len(rawPayload)), &response)
	var rawResponse []byte
	if response.ptr != nil && response.len > 0 {
		rawResponse = C.GoBytes(response.ptr, C.int(response.len))
	}
	if response.ptr != nil {
		C.free_host_buffer(response.ptr, response.len)
	}
	if len(rawResponse) == 0 {
		return nil, fmt.Errorf("%s returned no response, code=%d", method, int(callCode))
	}
	var env envelope
	if errUnmarshal := json.Unmarshal(rawResponse, &env); errUnmarshal != nil {
		return nil, fmt.Errorf("decode %s envelope: %w", method, errUnmarshal)
	}
	if !env.OK {
		if env.Error != nil {
			return nil, fmt.Errorf("%s: %s", env.Error.Code, env.Error.Message)
		}
		return nil, fmt.Errorf("%s failed", method)
	}
	return env.Result, nil
}

func okEnvelope(v any) ([]byte, error) {
	raw, errMarshal := json.Marshal(v)
	if errMarshal != nil {
		return nil, errMarshal
	}
	return json.Marshal(envelope{OK: true, Result: raw})
}

func errorEnvelope(code, message string) []byte {
	raw, _ := json.Marshal(envelope{OK: false, Error: &envelopeError{Code: code, Message: message}})
	return raw
}

func writeResponse(response *C.cliproxy_buffer, raw []byte) {
	if response == nil || len(raw) == 0 {
		return
	}
	ptr := C.CBytes(raw)
	if ptr == nil {
		return
	}
	response.ptr = ptr
	response.len = C.size_t(len(raw))
}
