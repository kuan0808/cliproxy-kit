package main

// Ticket 20 through the whole proxy: the host authenticates synthetic callers and runs its own
// handlers and executors, and every route, interception, pick and usage record reaches the plugin
// through handleMethod, as the plugin ABI hands them over. Only the upstream is a stand-in.

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	cliusage "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// pluginCall runs one plugin method as the host does and decodes its result.
func pluginCall[T any](method string, req any) (T, bool) {
	var out T
	raw, err := json.Marshal(req)
	if err != nil {
		return out, false
	}
	reply, err := handleMethod(method, raw)
	if err != nil {
		return out, false
	}
	var env struct {
		OK     bool
		Result T
	}
	if json.Unmarshal(reply, &env) != nil || !env.OK {
		return out, false
	}
	return env.Result, true
}

// abiMetadata is request metadata as it crosses the plugin ABI: the host keeps what JSON can carry
// (pluginhost's sanitizePluginMetadata) and drops the rest, such as its callbacks.
func abiMetadata(m map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range m {
		if raw, err := json.Marshal(v); err == nil {
			var decoded any
			if json.Unmarshal(raw, &decoded) == nil {
				out[k] = decoded
			}
		}
	}
	return out
}

// pluginHooks hands the host's route and interception calls to the plugin, filled in as the host's
// plugin adapter fills them (pluginhost/model_router.go).
type pluginHooks struct {
	stubHooks
	manager *coreauth.Manager
	// executions is what the plugin read of each request at interception, beside its ids: the
	// records a pick's optional request id is tried against (joinPick), never by the plugin.
	executions []execution
	// stops are the plugin's answers that ended a request before its account was chosen.
	stops []pluginapi.RequestInterceptResponse
}

// execution is one intercepted execution, as the plugin read it.
type execution struct {
	request, trace, model string
	identity              core.RouteIdentity
	mode                  core.RequestFacts
}

func (h *pluginHooks) HasModelRouters() bool { return true }

func (h *pluginHooks) RouteModel(_ context.Context, r pluginapi.ModelRouteRequest) (pluginapi.ModelRouteResponse, bool) {
	r.Metadata = abiMetadata(r.Metadata)
	r.AvailableProviders = h.manager.AvailableProviders()
	resp, ok := pluginCall[pluginapi.ModelRouteResponse](pluginabi.MethodModelRoute, r)
	return resp, ok && resp.Handled
}

func (h *pluginHooks) InterceptRequestBeforeAuth(_ context.Context, r pluginapi.RequestInterceptRequest) pluginapi.RequestInterceptResponse {
	r.Metadata = abiMetadata(r.Metadata)
	h.mu.Lock()
	h.executions = append(h.executions, execution{request: r.RequestID, trace: r.TraceID, model: r.Model,
		identity: identityOf(r.SourceFormat, r.CallerScope, r.Headers, r.Body, r.Metadata),
		mode:     requestMode(r.SourceFormat, r.Headers, r.Body)})
	h.mu.Unlock()
	resp, _ := pluginCall[pluginapi.RequestInterceptResponse](pluginabi.MethodRequestInterceptBefore, r)
	if resp.Terminate {
		h.mu.Lock()
		h.stops = append(h.stops, resp)
		h.mu.Unlock()
	}
	return resp
}

func (h *pluginHooks) InterceptRequestAfterAuth(_ context.Context, r pluginapi.RequestInterceptRequest) pluginapi.RequestInterceptResponse {
	r.Metadata = abiMetadata(r.Metadata)
	resp, _ := pluginCall[pluginapi.RequestInterceptResponse](pluginabi.MethodRequestInterceptAfter, r)
	return resp
}

// usageOf is a host usage record as the plugin ABI hands it over (pluginhost's usage adapter).
func usageOf(r cliusage.Record) pluginapi.UsageRecord {
	return pluginapi.UsageRecord{
		RequestID: r.RequestID, TraceID: r.TraceID, SelectionID: r.SelectionID, Provider: r.Provider, ExecutorType: r.ExecutorType,
		Model: r.Model, Alias: r.Alias, APIKey: r.APIKey, IsNativeKey: r.IsNativeKey, AccessProvider: r.AccessProvider,
		SessionID: r.SessionID, ParentSessionID: r.ParentSessionID, AuthID: r.AuthID, AuthIndex: r.AuthIndex,
		ServiceTier: r.ServiceTier, ResponseModel: r.ResponseModel, RequestedAt: r.RequestedAt, Latency: r.Latency,
		TTFT: r.TTFT, Failed: r.Failed, Failure: pluginapi.UsageFailure{StatusCode: r.Fail.StatusCode},
		Detail: pluginapi.UsageDetail{InputTokens: r.Detail.InputTokens, OutputTokens: r.Detail.OutputTokens,
			CacheReadTokens: r.Detail.CacheReadTokens, CacheCreationTokens: r.Detail.CacheCreationTokens},
	}
}

// pluginService is the shared proxy with this test's accounts, handing every host call to a fresh
// plugin state that knows those accounts. Picks still go to the service's own scheduler stub, so a
// test chooses the account; set s.scheduler.answer to pluginPick to let the plugin choose.
func pluginService(t *testing.T, retry int, script map[string][]upstreamReply) *contractService {
	s, _ := pluginServiceHooks(t, retry, script)
	return s
}

func pluginServiceHooks(t *testing.T, retry int, script map[string][]upstreamReply) (*contractService, *pluginHooks) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	resetNamed()
	t.Cleanup(resetNamed)
	saved := state
	t.Cleanup(func() { state = saved })
	state = core.New("route-principal", nil)
	s := startContractService(t, retry, script)
	var infos []core.CredInfo
	for id, name := range s.names {
		provider := "claude"
		if name == "X" {
			provider = "codex"
		}
		infos = append(infos, core.CredInfo{ID: id, Provider: provider})
	}
	state.UpdateInventory(infos)
	base := sharedProxy.handlers
	oldRouter, oldHooks := base.ModelRouterHostSnapshot(), base.PluginHost
	h := &pluginHooks{manager: s.manager}
	base.SetModelRouterHost(h)
	base.SetPluginHost(h)
	sharedProxy.usage.mu.Lock()
	sharedProxy.usage.forward = func(r cliusage.Record) {
		if _, ours := s.names[r.AuthID]; ours {
			pluginCall[map[string]any](pluginabi.MethodUsageHandle, usageOf(r))
		}
	}
	sharedProxy.usage.mu.Unlock()
	t.Cleanup(func() {
		sharedProxy.usage.mu.Lock()
		sharedProxy.usage.forward = nil
		sharedProxy.usage.mu.Unlock()
		base.SetPluginHost(oldHooks)
		base.SetModelRouterHost(oldRouter)
	})
	return s, h
}

// servedBy is the account that answered the n-th usage record of this test.
func (s *contractService) servedBy(t *testing.T, n int) string {
	t.Helper()
	r := s.records(t, n)[n-1]
	if r.Failed {
		t.Fatalf("request %d failed", n)
	}
	return s.names[r.AuthID]
}

// A standing route belongs to the session's principal: another accepted caller sending the same
// Claude session header gets the model it asked for, not the owner's route.
func TestASecondCallerReusingASessionIDDoesNotGetItsRoute(t *testing.T) {
	s := pluginService(t, 0, nil)
	owner, other := nativeHeaders(messages, contractKey), nativeHeaders(messages, secondContractKey)
	sendIdentity(t, s, messages, mainClaude, owner, false)
	if got := s.servedBy(t, 1); got != "A" {
		t.Fatalf("the owner's first turn ran on %s", got)
	}
	snap := bandCommand(t, contractKey, "same", "choose", "route")
	if sess := snap.Sessions["same"]; sess == nil || sess.Route == nil || sess.Route.Provider != "codex" {
		t.Fatalf("the owner could not route the session: %+v", snap.Acks)
	}
	sendIdentity(t, s, messages, mainClaude, owner, false)
	if got := s.servedBy(t, 2); got != "X" {
		t.Fatalf("the owner's routed turn ran on %s", got)
	}
	sendIdentity(t, s, messages, mainClaude, other, false)
	if got := s.servedBy(t, 3); got != "A" {
		t.Fatalf("another caller with the same session header ran on %s, the owner's route", got)
	}
	sendIdentity(t, s, messages, mainClaude, owner, false)
	if got := s.servedBy(t, 4); got != "X" {
		t.Fatalf("the owner's route ended for another caller: ran on %s", got)
	}
}
