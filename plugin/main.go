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
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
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
				{"Method": http.MethodGet, "Path": "/quota-pilot/schema"},
				{"Method": http.MethodPost, "Path": "/quota-pilot/validate"},
				{"Method": http.MethodPost, "Path": "/quota-pilot/preview"},
				{"Method": http.MethodGet, "Path": "/quota-pilot/selectors"},
			},
			"resources": []map[string]string{
				{"Path": "/band", "Description": "Snapshot for quota-band, and its commands; needs a client key the proxy accepted"},
				{"Path": "/pool", "Description": "Pooled quota per model for agents, read by quota-pool; needs a client key the proxy accepted"},
				{"Path": "/pool-v2", "Description": "Pooled quota per model and window for agents (schema 2), read by quota-pool --schema-version 2; needs a client key the proxy accepted"},
				{"Path": "/session", "Description": "The one session a client key owns, and its between-turn commands; needs the key the session was served under"},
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
		state.RejectConfig(settings.Status, problem, settings.Draft, settings.Accounts)
		return nil
	}
	state.SetConfig(revisionConfig(settings.Status, settings.Revision))
	return nil
}

// revisionConfig is what a revision runs, for a load and a preview alike.
func revisionConfig(status policy.Status, rev policy.Revision) core.Config {
	return core.Config{
		Policy:                 status,
		Effective:              &rev.Effective,
		MinFiveHourLeftPercent: rev.MinFiveHourLeftPercent,
		IdlePollMinutes:        rev.IdlePollMinutes,
		ContextLengths:         rev.ContextLengths,
		Recovery:               &rev.Recovery,
		ClaudeExtraUsage:       rev.ClaudeExtraUsage,
		AccountOrder:           rev.AccountOrder,
		AccountsInUse:          rev.AccountsInUse,
		Switching:              &rev.Switching,
		ReplacementOrder:       rev.FallbackMap,
		Transfer:               rev.Transfer.Mode,
	}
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
	// Only a request id carried by this pick can join it (proven on 8.1.23).
	requestID, _ := req.Options.Metadata["request_id"].(string)
	scope, _ := req.Options.Metadata[cliproxyexecutor.CallerScopeMetadataKey].(string)
	in := core.PickInput{
		Provider: req.Provider, Providers: req.Providers, Model: req.Model,
		Canonical: canonical, Parent: parent, Candidates: cands, RequestID: requestID, Scope: scope,
	}
	defer func() {
		// A failed decision still answers with a candidate, so the session is never handed
		// back to the native selector mid-way, and never with an account that is not in use.
		if r := recover(); r != nil {
			state.NoteError(fmt.Sprintf("pick panic: %v", r))
			out, err = pickAnswer(state.PanicPick(in), in)
		}
	}()
	// While the binding's retry waits for its account, the account list is read again when old,
	// so an account removed or disabled meanwhile ends the wait.
	if state.NeedsAccountList(in) {
		if infos, ok := readInventory(); ok && len(infos) > 0 {
			quotaPolls.updateInventory(infos)
		}
	}
	// After a quiet spell every reading is stale: a pick that would choose blind reads them first.
	if state.NeedsQuotaRead(in) {
		readForPick(in, state.StaleStop(in))
	}
	return pickAnswer(state.Pick(in), in)
}

// pickAnswer is a pick's result as the proxy takes it.
func pickAnswer(result core.PickResult, in core.PickInput) ([]byte, error) {
	switch {
	case !result.Handled:
		return okEnvelope(pluginapi.SchedulerPickResponse{Handled: false})
	case result.Reject && result.Status != 0:
		// Stopped by the choice of accounts. A proxy from 8.1 answers with the status and the body; one
		// before knows neither field and answers 503 with the reason (TestStopAtInterceptAndFirstPick).
		body, err := json.Marshal(stopError(clientOfPick(in), result.Status, result.Code, result.Reason))
		if err != nil {
			return nil, err
		}
		return okEnvelope(struct {
			pluginapi.SchedulerPickResponse
			RejectHTTPStatus int
			RejectBody       json.RawMessage
		}{pluginapi.SchedulerPickResponse{Handled: true, Reject: true, RejectReason: result.Reason}, result.Status, body})
	case result.Reject:
		// Kept for the retry on its own account: the reason reaches Claude Code's retry line.
		return okEnvelope(pluginapi.SchedulerPickResponse{Handled: true, Reject: true, RejectReason: result.Reason})
	}
	return okEnvelope(pluginapi.SchedulerPickResponse{AuthID: result.AuthID, Handled: true})
}

// clientOfPick is the protocol a pick's client reads errors in: its session's, else its provider's own.
func clientOfPick(in core.PickInput) string {
	client, _, named := strings.Cut(in.Canonical, ":")
	if named && (client == "claude" || client == "codex") {
		return client
	}
	providers := append([]string{in.Provider}, in.Providers...)
	if slices.ContainsFunc(providers, func(p string) bool { return strings.EqualFold(p, "claude") }) {
		return "claude"
	}
	return "codex"
}

// stopError is the error of a request the choice of accounts stops, in the client's own form.
func stopError(client string, status int, code, message string) map[string]any {
	detail := map[string]any{"type": "invalid_request_error", "message": message}
	if status >= http.StatusInternalServerError {
		detail["type"] = "server_error"
		if client == "claude" {
			detail["type"] = "api_error"
		}
	}
	if client == "claude" {
		return map[string]any{"type": "error", "error": detail}
	}
	detail["code"] = code
	return map[string]any{"error": detail}
}

func usage(raw []byte) ([]byte, error) {
	var r pluginapi.UsageRecord
	if errUnmarshal := json.Unmarshal(raw, &r); errUnmarshal != nil {
		return nil, errUnmarshal
	}
	state.Observe(core.Usage{
		RequestID: r.RequestID, Provider: strings.ToLower(r.Provider), Executor: r.ExecutorType, Model: r.Model, ResponseModel: r.ResponseModel,
		SessionID: r.SessionID, ParentID: r.ParentSessionID,
		TraceID: r.TraceID, SelectionID: r.SelectionID, AuthID: r.AuthID, AuthIndex: r.AuthIndex, Failed: r.Failed, StatusCode: r.Failure.StatusCode,
		RequestedAt: r.RequestedAt, Input: r.Detail.InputTokens, Output: r.Detail.OutputTokens, Reasoning: r.Detail.ReasoningTokens,
		CacheRead: r.Detail.CacheReadTokens, CacheCreation: r.Detail.CacheCreationTokens,
		ResponseHeader: r.ResponseHeaders, TierAsked: tierOf(r.ServiceTier), TierServed: servedTier(r), ClientKey: r.APIKey, Scope: usageScope(r),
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
		MaxOutput:      requestedOutput(req.SourceFormat, req.Body),
		Available:      req.AvailableProviders,
		Identity:       identityOf(req.SourceFormat, callerScope(req.Metadata), req.Headers, req.Body, req.Metadata),
		Socket:         overSocket(req.Headers),
		Facts:          requestMode(req.SourceFormat, req.Headers, req.Body),
	}
	d := state.Route(in)
	for {
		if d.Recheck && in.InventoryRead == "" {
			in.InventoryRead = "failed"
			infos, ok := readInventory()
			if ok && len(infos) > 0 {
				quotaPolls.updateInventory(infos)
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

func requestedOutput(format string, body []byte) int {
	if format == "openai-response" {
		return int(gjson.GetBytes(body, "max_output_tokens").Int())
	}
	return int(gjson.GetBytes(body, "max_tokens").Int())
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

// fromSubagent reads the fields the proxy's session.ClaudeMetadataIdentities reads for a parent
// or an agent: in the JSON form of metadata.user_id, or beside a plain user id.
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
	attachments, encoded := attachmentsOf(req.Body)
	in := core.InterceptInput{
		BodyBytes: len(req.Body) - encoded, Attachments: attachments, MaxOutput: requestedOutput(req.SourceFormat, req.Body),
		Session:        sessionID,
		Canonical:      canonical,
		TraceID:        req.TraceID,
		Socket:         overSocket(req.Headers),
		Format:         req.SourceFormat,
		Model:          req.Model,
		RequestedModel: req.RequestedModel,
		Thread:         gjson.GetBytes(req.Body, "thread.type").String(),
		Tools:          len(gjson.GetBytes(req.Body, "tools").Array()),
		Tier:           askedTier(req.SourceFormat, req.Body),
		Remote:         otherDevice(req.Headers) != "",
		Path:           pathOf(req.Metadata),
		Identity:       identityOf(req.SourceFormat, req.CallerScope, req.Headers, req.Body, req.Metadata),
		RequestID:      req.RequestID,
		Facts:          requestMode(req.SourceFormat, req.Headers, req.Body),
	}
	if state.NeedsOfferRegistry(in) {
		var read bool
		in.OfferRegistry, read = readRegistry()
		in.OfferUnread = !read
	}
	if state.NeedsThreadAccountList(in) {
		if infos, ok := readInventory(); ok {
			quotaPolls.updateInventory(infos)
		}
	}
	// What would stop the request is read again when it is old, so a reset that came early ends it.
	if stale := state.NeedsStopRead(in); len(stale) > 0 {
		readForPick(core.PickInput{Provider: core.ProviderOfModel(in.Model), Model: in.Model, Canonical: canonical}, stale)
	}
	d := state.Intercept(in)
	if !d.Terminate {
		return okEnvelope(pluginapi.RequestInterceptResponse{})
	}
	status, detail := http.StatusBadRequest, map[string]any{"type": "invalid_request_error", "message": d.Message}
	if d.Reconnect {
		status, detail["type"] = http.StatusServiceUnavailable, "server_error"
	}
	if d.ErrorCode != "" {
		detail["details"] = map[string]any{"error_code": d.ErrorCode}
	}
	answer := map[string]any{"type": "error", "error": detail}
	if d.StopCode != "" {
		client := "codex"
		if req.SourceFormat == "claude" {
			client = "claude"
		}
		answer = stopError(client, status, d.StopCode, d.Message)
	}
	body, errMarshal := json.Marshal(answer)
	if errMarshal != nil {
		return nil, errMarshal
	}
	return okEnvelope(pluginapi.RequestInterceptResponse{
		Terminate:       true,
		StatusCode:      status,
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
	selection, _ := req.Metadata[pluginapi.SelectionIDMetadataKey].(string)
	state.NoteSelection(req.RequestID, selection)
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

// managementResponse serves the full snapshot on the management routes (management key checked
// by the host). A request on any other path is a resource request, which the host does not
// authenticate: it reaches the resources alone, never a management route.
func managementResponse(raw []byte) ([]byte, error) {
	var req pluginapi.ManagementRequest
	if len(raw) > 0 {
		if errUnmarshal := json.Unmarshal(raw, &req); errUnmarshal != nil {
			return nil, errUnmarshal
		}
	}
	if !strings.HasPrefix(req.Path, "/v0/management/") {
		return resourceResponse(req)
	}
	if op, ok := policyOperations[req.Path]; ok {
		if req.Method != op.method {
			return httpResponse(http.StatusMethodNotAllowed, []byte(`{"error":"method not allowed"}`))
		}
		return op.handle(req.Body)
	}
	if strings.HasSuffix(req.Path, "/refresh") && req.Method == http.MethodPost {
		return refreshResponse()
	}
	// The selectors a payer rule can name, for management alone: never a scope, a key or a session.
	if req.Path == "/v0/management/quota-pilot/selectors" {
		return jsonResponse(http.StatusOK, map[string]any{"selectors": state.Selectors()})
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
	if req.Path != "/v0/management/quota-pilot/snapshot" {
		return httpResponse(http.StatusNotFound, []byte(`{"error":"not found"}`))
	}
	if !req.Query.Has("model") && !req.Query.Has("provider") {
		if req.Query.Get("ledger") == "1" {
			return jsonResponse(http.StatusOK, state.LiveLedger("", "", ""))
		}
		return jsonResponse(http.StatusOK, state.Build())
	}
	provider, model := strings.TrimSpace(req.Query.Get("provider")), strings.TrimSpace(req.Query.Get("model"))
	if len(req.Query["provider"]) != 1 || len(req.Query["model"]) != 1 || provider == "" || model == "" {
		return httpResponse(http.StatusBadRequest, []byte(`{"error":"give one provider and one model"}`))
	}
	// The preview is for a new session, or for the one named, as its pick would meet it now.
	session := strings.TrimSpace(req.Query.Get("session"))
	if len(req.Query["session"]) > 1 || req.Query.Has("session") && session == "" {
		return httpResponse(http.StatusBadRequest, []byte(`{"error":"give at most one session"}`))
	}
	return jsonResponse(http.StatusOK, state.LiveLedger(strings.ToLower(provider), model, session))
}

// resourceResponse serves the resources: the page, and behind a client key the proxy accepted the
// email-free band snapshot, the pool and the owned session. A path it does not know, a path below
// one, or one of another plugin gets nothing.
func resourceResponse(req pluginapi.ManagementRequest) ([]byte, error) {
	rest, resource := strings.CutPrefix(req.Path, "/v0/resource/plugins/")
	_, name, _ := strings.Cut(rest, "/")
	if !resource {
		name = ""
	}
	switch "/" + name {
	case pageResource["Path"]:
		return pageResponse()
	case "/pool":
		return poolResponse(req)
	case "/pool-v2":
		return poolV2Response(req)
	case "/session":
		return ownedResponse(req)
	case "/band":
	default:
		return httpResponse(http.StatusNotFound, []byte(`{"error":"not found"}`))
	}
	client, known := requestClient(req.Headers)
	if !known {
		return httpResponse(http.StatusUnauthorized, keyRequired)
	}
	// The session header selects a session, but another caller can reuse it. MayName
	// allows unowned sessions. Apply requires the key recorded on successful service.
	// Commands travel with a read because resources only accept GET.
	session := headerText(req.Headers, "X-Band-Session")
	model := headerText(req.Headers, "X-Band-Model")
	mayName := state.MayName(session, client)
	if mayName {
		noteBandSession(req.Headers, time.Now())
	}
	var cmd core.Command
	var choice *core.Command
	if raw := headerText(req.Headers, "X-Band-Command"); raw != "" && json.Unmarshal([]byte(raw), &cmd) == nil && cmd.Session == session {
		if cmd.Action == core.ExtraUsageAction || cmd.Action == core.CancelPreference || cmd.Action == core.UseOffer || cmd.Action == core.KeepModel {
			if mayName && (cmd.Action == core.UseOffer || cmd.Action == core.KeepModel) {
				var read bool
				cmd.OfferRegistry, read = readRegistry()
				cmd.OfferUnread = !read
			}
			choice = &cmd
		} else {
			cmd.CreatedAt, cmd.AuthID, cmd.Client = time.Now(), state.FromOpaque(cmd.AuthID), client
			if cmd.Action == "switch" {
				cmd.Model = model
			}
			state.Apply(cmd)
		}
	}
	token, _ := strings.CutPrefix(req.Headers.Get("Authorization"), "Bearer ")
	return jsonResponse(http.StatusOK, state.Band(session, model, client, cliproxysession.CallerScope(token), choice))
}

// ownedResponse answers /session: the one session the caller owns, named by X-Quota-Session, and
// a between-turn command for it in X-Quota-Session-Command (core.State.Owned). The caller is its
// client key, which the proxy accepted in the last week, and the caller scope the host derives from
// that key; neither header can name another.
func ownedResponse(req pluginapi.ManagementRequest) ([]byte, error) {
	client, known := requestClient(req.Headers)
	if !known {
		return httpResponse(http.StatusUnauthorized, keyRequired)
	}
	var cmd *core.OwnedCommand
	if raw := headerText(req.Headers, "X-Quota-Session-Command"); raw != "" {
		cmd = &core.OwnedCommand{}
		if json.Unmarshal([]byte(raw), cmd) != nil {
			cmd = &core.OwnedCommand{}
		}
	}
	token, _ := strings.CutPrefix(req.Headers.Get("Authorization"), "Bearer ")
	doc := state.Owned(headerText(req.Headers, "X-Quota-Session"), client, cliproxysession.CallerScope(token), cmd)
	// Only the session this key owns takes its companion's project, under the id its requests named
	// it by: a Claude Code id shaped as a Codex thread's ("codex:…") would name that thread instead.
	if doc.Session != nil {
		// The pool and footer read this resource too. Including preference
		// controls is opt-in and never changes the owner check.
		switch headerText(req.Headers, "X-Quota-Preference") {
		case "identify":
		case "view":
			if doc.Session.ExtraOffer != nil {
				doc.Session.ExtraOffer.Selector = ""
			}
		default:
			doc.Session.ExtraOffer, doc.Session.ExtraChoice = nil, nil
		}
		if raw := core.RawSession(doc.Session.ID); !strings.HasPrefix(doc.Session.ID, "claude:") || !strings.Contains(raw, ":") {
			noteCompanionSession(raw, req.Headers, time.Now())
		}
	}
	return jsonResponse(http.StatusOK, doc)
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
		f, ok := parseFloor(floors[0])
		if !ok {
			return httpResponse(http.StatusBadRequest, []byte(`{"error":"floor is a percent from 0 to 100"}`))
		}
		if len(in.Models) == 0 {
			return httpResponse(http.StatusBadRequest, []byte(`{"error":"floor needs a model"}`))
		}
		in.Floor = &f
	}
	readForPool(&in)
	body, errMarshal := json.Marshal(state.Pool(in))
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(http.StatusOK, body)
}

// parseFloor reads a floor as the pool takes it, false for any other form.
func parseFloor(text string) (float64, bool) {
	whole, fraction, _ := strings.Cut(text, ".")
	whole = strings.TrimLeft(whole, "0")
	if !poolFloor.MatchString(text) || len(whole) > 3 || len(whole) == 3 && whole > "100" || whole == "100" && strings.Trim(fraction, "0") != "" {
		return 0, false
	}
	f, _ := strconv.ParseFloat(text, 64)
	return f, true
}

// readForPool has the providers read the accounts that are due, then reads the host's account
// list and registry into in: the one read both schemas share.
func readForPool(in *core.PoolInput) {
	in.TimedOut = readDueForPool()
	in.List, in.ListRead = readInventory()
	if in.ListRead && len(in.List) > 0 {
		quotaPolls.updateInventory(in.List)
	}
	in.Registry, in.RegistryRead = readRegistry()
	if in.RegistryRead {
		state.UpdateRegistry(in.Registry)
	} else {
		state.RegistryUnanswered()
	}
}

// poolV2Response answers /pool-v2, schema 2 of the pool (core/poolv2.go), behind the same key
// check and read as /pool. A request it cannot take answers 400 with a typed schema 2 error and
// reads nothing; it never answers with schema 1.
func poolV2Response(req pluginapi.ManagementRequest) ([]byte, error) {
	if _, known := requestClient(req.Headers); !known {
		return httpResponse(http.StatusUnauthorized, keyRequired)
	}
	in := core.PoolInput{Version: version, Models: req.Query["model"]}
	windows, floors := req.Query["window"], req.Query["floor"]
	window := ""
	switch {
	case len(windows) > 1:
		return poolV2Error("invalid_window", "window is given once")
	case len(windows) == 1 && !core.ValidWindow(windows[0]):
		return poolV2Error("invalid_window", "window is a duration such as 5h, 7d or 30d, in its largest exact unit, with an optional @family, or day@pacific")
	case len(windows) == 1 && len(in.Models) == 0:
		return poolV2Error("window_needs_model", "window needs a model")
	case len(windows) == 1:
		window = windows[0]
	}
	switch {
	case len(floors) > 1:
		return poolV2Error("invalid_floor", "floor is given once")
	case len(floors) == 1:
		f, ok := parseFloor(floors[0])
		if !ok {
			return poolV2Error("invalid_floor", "floor is a percent from 0 to 100")
		}
		if window == "" {
			return poolV2Error("floor_needs_window", "floor needs a window and a model")
		}
		in.Floor = &f
	}
	readForPool(&in)
	body, errMarshal := json.Marshal(state.PoolV2(in, window))
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(http.StatusOK, body)
}

// poolV2Error is a typed schema 2 error: 400 with {schema_version: 2, error: {code, message}}.
func poolV2Error(code, message string) ([]byte, error) {
	body, errMarshal := json.Marshal(map[string]any{"schema_version": core.PoolV2SchemaVersion,
		"error": map[string]string{"code": code, "message": message}})
	if errMarshal != nil {
		return nil, errMarshal
	}
	return httpResponse(http.StatusBadRequest, body)
}

// /pool does not restart idle polling. A timeout is local to this
// response. The shared reading can still succeed for a later caller.
func readDueForPool() map[string]bool {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, outcomes, _ := quotaPolls.poll(ctx, 2*time.Duration(state.Config().IdlePollMinutes)*time.Minute, false, &quotaPolls.pool)
	expired := map[pollScope]bool{}
	for _, o := range outcomes {
		if o.expiredScope != nil {
			expired[*o.expiredScope] = true
		}
	}
	if len(expired) == 0 {
		return nil
	}
	quotaPolls.mu.Lock()
	defer quotaPolls.mu.Unlock()
	late := map[string]bool{}
	for id, scope := range quotaPolls.current {
		if expired[scope] {
			late[id] = true
		}
	}
	return late
}

// pickReadWait is how long a pick waits for the quota it reads first: a usage read answers in well
// under a second, and a request should not wait on a slow one.
const pickReadWait = 2 * time.Second

// readForPick gives each blind pick its own wait. Only the pick that starts
// the shared check logs it, even when other picks wait longer. stale are the accounts whose old
// readings would stop the request; such a read does not share the blind picks' check, which may have
// left them out as too recent.
func readForPick(in core.PickInput, stale []string) {
	ctx, cancel := context.WithTimeout(context.Background(), pickReadWait)
	defer cancel()
	demand := &quotaPolls.pick
	if len(stale) > 0 {
		demand = &quotaPolls.stopped
	}
	complete, _, started := quotaPolls.poll(ctx, minRepoll, false, demand, stale...)
	if started == nil {
		return
	}
	complete = complete && ctx.Err() == nil
	state.Note(core.LogEntry{Session: core.RawSession(core.RootSession(in.Canonical, in.Parent)), Provider: in.Provider, Model: in.Model,
		Ev: core.EventPickRead, OK: complete})
}

// readServed keeps the models each account serves, which a fallback rule is checked against
// (docs/adr/0008).
func readServed() {
	if registry, ok := readRegistry(); ok {
		state.UpdateRegistry(registry)
	} else {
		state.RegistryUnanswered()
	}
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
	quotaPolls.start()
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
	if loops != nil {
		loops.cancel()
	}
	quotaPolls.stop()
	if loops == nil {
		return
	}
	loops.done.Wait()
	loops = nil
	state.SettleSelectors()
	saveState(true)
	appendLog(state.TakeLog())
	saveNamed(true)
}

// The host never tells a plugin when it is disabled, so pollLoop pauses usage polls
// when idle. Keep checking for settled falls between polls even without traffic.
func pollLoop(ctx context.Context) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	// The host loads credentials after plugins register; give it a moment.
	select {
	case <-ctx.Done():
		return
	case <-time.After(5 * time.Second):
	}
	for {
		if state.PollDue() {
			if complete, _ := pollOnce(ctx, minRepoll, false); complete && ctx.Err() == nil {
				state.PollCompleted()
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

// All callers share this limit so concurrent refreshes cannot multiply provider traffic.
const pollWorkers = 4

// planTTL is how long a Claude plan read is trusted when nothing says it changed.
const planTTL = time.Hour

// planDue tells whether a Claude plan read at readAt is read again now: never read since the proxy
// started, read more than planTTL ago, asked for by a refresh, or a window started over since,
// which a plan change does.
func planDue(readAt, startedOver, now time.Time, asked bool) bool {
	return readAt.IsZero() || now.Sub(readAt) >= planTTL || asked || startedOver.After(readAt)
}

// minRepoll protects the usage endpoint even when a seat signs in again under a new ID.
const minRepoll = time.Minute

// due tells whether an account last read at `at` is read again now, given how fresh is enough.
func due(at, now time.Time, fresh time.Duration) bool {
	return at.IsZero() || now.Sub(at) >= fresh
}

// pollOutcome identifies a shared read by the sign-in used to make it.
// expiredScope marks a caller's timeout so /pool can report it without changing shared state.
type pollOutcome struct {
	ID               string   `json:"account"`
	Label            string   `json:"label,omitempty"`
	Failure          string   `json:"failure,omitempty"`
	Status           int      `json:"status,omitempty"`
	AdditionalLabels []string `json:"additional_labels,omitempty"`
	expiredScope     *pollScope
}

// refreshResponse flushes the quota readings before answering so the next report
// includes them.
func refreshResponse() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	complete, outcomes, batch := quotaPolls.poll(ctx, minRepoll, true, nil)
	deadline, _ := ctx.Deadline()
	loginTimeout := !complete && batch != nil && batch.checkingLogins.Load() && !time.Now().Before(deadline)
	readServed()
	appendLog(state.TakeLog())
	read, failed := 0, []pollOutcome{}
	for _, o := range outcomes {
		if o.Failure == "" {
			read++
			continue
		}
		failed = append(failed, o)
	}
	reply := map[string]any{"read": read, "failed": failed, "complete": complete}
	if loginTimeout {
		reply["login_timeout"] = true
	}
	body, errMarshal := json.Marshal(reply)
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

// clearCooldowns makes the only change to proxy state, for resets approved by
// core.State.TakeCooldownClearsExcept. The proxy cannot see a reset in place and would keep
// refusing the account until the cooldown ended. A failed clear remains the plugin's
// error until a clear of that account works. After a clear that works the account list is read
// again, so the report drops the cooldown with it and not at the next poll.
func clearCooldowns() {
	// A shared observation can confirm the same reset for several sign-ins.
	// Consume it only after every member has received that observation.
	quotaPolls.mu.Lock()
	pending := map[string]bool{}
	for id, key := range quotaPolls.current {
		if quotaPolls.active[key] != nil {
			pending[id] = true
		}
	}
	clears := state.TakeCooldownClearsExcept(pending)
	quotaPolls.mu.Unlock()
	cleared := false
	for _, c := range clears {
		failed := "reset cooldown " + c.Index + ": "
		_, err := callHost(pluginabi.MethodHostRoutingResetCooldown, pluginapi.HostRoutingResetCooldownRequest{AuthIndex: c.Index})
		state.Note(core.LogEntry{Account: c.ID, Provider: c.Provider, Ev: core.EventCooldownClear, OK: err == nil})
		if err != nil {
			state.NoteError(failed + err.Error())
			continue
		}
		state.ClearError(failed)
		cleared = true
	}
	if cleared {
		if infos, ok := readInventory(); ok && len(infos) > 0 {
			quotaPolls.updateInventory(infos)
		}
	}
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

// pollScope identifies sign-ins that can share a usage request. Keep reads
// separate when identity is incomplete. A Codex workspace can span several users.
type pollScope struct {
	provider, seat, signIn, account string
}

type pollLogin struct {
	account, user string
	valid         bool
	headers       map[string][]string
}

func readPollLogin(info core.CredInfo) pollLogin {
	raw, errGet := callHost(pluginabi.MethodHostAuthGet, pluginapi.HostAuthGetRequest{AuthIndex: info.Index})
	if errGet != nil {
		return pollLogin{}
	}
	var got pluginapi.HostAuthGetResponse
	var file map[string]any
	if json.Unmarshal(raw, &got) != nil || json.Unmarshal(got.JSON, &file) != nil {
		return pollLogin{}
	}
	// The host echoes the index asked for, so a match does not tell whether the file was replaced.
	if got.AuthIndex != info.Index {
		return pollLogin{}
	}
	for _, key := range []string{"type", "provider"} {
		if value, ok := file[key]; ok {
			name, _ := value.(string)
			if !strings.EqualFold(name, info.Provider) {
				return pollLogin{}
			}
		}
	}
	token, _ := file["access_token"].(string)
	// json.Unmarshal would silently take the last of two account IDs.
	if token == "" || !uniqueFields(gjson.ParseBytes(got.JSON)) {
		return pollLogin{}
	}
	headers := map[string][]string{"Authorization": {"Bearer " + token}}
	login := pollLogin{account: accountOf(info.Provider, file), valid: true, headers: headers}
	if info.Provider == "codex" {
		if accountID, ok := file["account_id"].(string); ok && accountID != "" {
			headers["Chatgpt-Account-Id"] = []string{accountID}
		}
		login.user, login.valid = codexLoginUser(file)
	} else {
		headers["anthropic-beta"] = []string{"oauth-2025-04-20"}
		headers["Content-Type"] = []string{"application/json"}
		// The Claude Code version whose reading of these two endpoints the parsing follows.
		headers["User-Agent"] = []string{"claude-cli/2.1.321 (external, cli)"}
	}
	return login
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
	if callCtx.Err() != nil {
		return nil, 0, callCtx.Err()
	}
	if errDo != nil {
		return nil, 0, errDo
	}
	var resp pluginapi.HTTPResponse
	if errDecode := json.Unmarshal(respRaw, &resp); errDecode != nil {
		return nil, 0, errDecode
	}
	return resp.Body, resp.StatusCode, nil
}

// storeLoop writes what the proxy learned: the usage log as it comes, what changed in the state and
// the session records (at most once a second), and the log's trim once a day. The band reads
// everything over the network (see /band), so nothing else is written for it.
func storeLoop(ctx context.Context) {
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
		saveState(false)
	}
	saveNamed(false)
}

// writeAtomic replaces a file whole. The new one is on the disk before it takes the old one's place,
// as what it takes over (see keptFile) goes right after.
func writeAtomic(path string, body []byte) error {
	tmp := path + ".tmp"
	f, errOpen := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if errOpen != nil {
		return errOpen
	}
	_, errWrite := f.Write(body)
	if errWrite == nil {
		errWrite = f.Sync()
	}
	if errClose := f.Close(); errWrite == nil {
		errWrite = errClose
	}
	if errWrite != nil {
		_ = os.Remove(tmp) // on a full disk, its space is given back
		return errWrite
	}
	return replaceFile(tmp, path)
}

// Bindings and routes are kept across restarts: a restart must not move a session's thread.
func statePath() string { return filepath.Join(kitDir(), "state.json") }

var stateFile = keptFile{path: statePath}

func loadState() {
	var p core.Persisted
	_, errLoad := stateFile.load(&p)
	switch {
	case errors.Is(errLoad, fs.ErrNotExist):
	case errLoad != nil:
		state.NoteError("state file unreadable: " + errLoad.Error())
	default:
		state.Import(p)
	}
}

// saveState writes what changed in the state, or all of it when fold asks (see keptFile).
func saveState(fold bool) {
	body, errMarshal := json.Marshal(state.Export())
	if errMarshal != nil {
		return
	}
	if errWrite := stateFile.save(body, fold); errWrite != nil {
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
	return makeKitDir(dir)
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
