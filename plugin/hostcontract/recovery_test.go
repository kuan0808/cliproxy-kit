package hostcontract

import (
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
	"gopkg.in/yaml.v3"
)

// edit writes quota-pilot's settings into the proxy's configuration as an owner edits config.yaml,
// and has the proxy reload it as its file watcher does: the running plugin gets them through the
// proxy's own plugin host. Nil leaves only the stanza's enabled and store keys.
func edit(t *testing.T, quotaPilot map[string]any) {
	t.Helper()
	stanza := map[string]any{"enabled": true, "store": map[string]any{"id": "quota-pilot", "version": "0.0.1"}}
	maps.Copy(stanza, quotaPilot)
	settings := maps.Clone(proxy.settings)
	plugins := maps.Clone(settings["plugins"].(map[string]any))
	plugins["configs"] = map[string]any{"quota-pilot": stanza}
	settings["plugins"] = plugins
	raw, err := yaml.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	var cfg sdkconfig.Config
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	proxy.reload(&cfg)
}

// active is what quota-pilot runs, as its schema operation reports it to the management key.
func active(t *testing.T) map[string]any {
	t.Helper()
	status, doc := call(t, http.MethodGet, "/v0/management/quota-pilot/schema", "", "X-Management-Key", managementKey)
	running, _ := doc["active"].(map[string]any)
	if status != http.StatusOK || running == nil {
		t.Fatalf("schema %d %v", status, doc)
	}
	return running
}

// The owner's retry window reaches the running plugin through the proxy's reload: at zero
// quota-pilot holds no request for its account, so a dropped connection on the bound account is
// answered by another account inside the same request, and the client sees one whole answer.
func TestARetryWindowOfZeroMovesADroppedConnectionAtOnce(t *testing.T) {
	defer edit(t, nil)
	edit(t, map[string]any{"policy": map[string]any{"version": 1, "recovery": map[string]any{"retry_window_seconds": 0}}})
	if running := active(t); running["mode"] != "policy" || running["rejection"] != nil {
		t.Fatalf("the plugin runs %v", running)
	}
	proxy.manager.SetRetryConfig(3, 30*time.Second, 0)
	session := fmt.Sprintf("host-contract-%d", sessions.Add(1))
	if status, body := post(t, session); status != http.StatusOK || !strings.Contains(body, "message_stop") {
		t.Fatalf("first request: %d %s", status, body)
	}
	first := proxy.upstream.take()
	if len(first) != 1 {
		t.Fatalf("first request's attempts %v", first)
	}
	bound := first[0]
	proxy.upstream.fail(bound, dropped)
	status, body := post(t, session)
	attempts := proxy.upstream.take()
	if len(attempts) != 2 || attempts[0] != bound || slices.Contains(attempts[1:], bound) {
		t.Fatalf("attempts %v, want %s, then another account", attempts, bound)
	}
	if status != http.StatusOK || !strings.Contains(body, "message_stop") {
		t.Fatalf("the client got %d %s", status, body)
	}
}
