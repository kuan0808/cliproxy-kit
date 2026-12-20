package hostcontract

import (
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// The policy operations through the proxy's own management middleware and plugin host. Every key
// and figure is made up.

// call sends method to path with body and the header named key set to value, and answers the
// status and the decoded body.
func call(t *testing.T, method, path, body, header, value string) (int, map[string]any) {
	t.Helper()
	req, _ := http.NewRequest(method, proxy.url+path, strings.NewReader(body))
	if header != "" {
		req.Header.Set(header, value)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	return resp.StatusCode, doc
}

// The management key reaches schema, validate and preview; a client key reaches none of them,
// under the management prefix or as a resource. A preview sends nothing upstream.
func TestThePolicyOperationsAnswerTheManagementKeyOnly(t *testing.T) {
	const prefix = "/v0/management/quota-pilot/"
	draft := `{"schema_version":1,"policy":{},"request":{"provider":"claude","model":"` + model + `","client":"claude","format":"claude","purpose":"main"}}`
	proxy.upstream.take()

	status, doc := call(t, http.MethodGet, prefix+"schema", "", "X-Management-Key", managementKey)
	caps, _ := doc["capabilities"].(map[string]any)
	if status != http.StatusOK || caps == nil || caps["preview"] != true || doc["schema_version"] != float64(1) {
		t.Fatalf("schema %d %v", status, doc)
	}
	status, doc = call(t, http.MethodPost, prefix+"validate", `{"schema_version":1,"policy":{"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}}}`, "X-Management-Key", managementKey)
	if status != http.StatusUnprocessableEntity || doc["valid"] != false || doc["digest"] != nil {
		t.Fatalf("validate %d %v", status, doc)
	}
	status, doc = call(t, http.MethodPost, prefix+"preview", draft, "Authorization", "Bearer "+managementKey)
	preview, _ := doc["preview"].(map[string]any)
	decision, _ := preview["decision"].(map[string]any)
	if status != http.StatusOK || decision == nil || decision["offer"] != "assumed" || !slices.Contains([]any{"pick", "host"}, decision["outcome"]) {
		t.Fatalf("preview %d %v", status, doc)
	}
	if sent := proxy.upstream.take(); len(sent) != 0 {
		t.Fatalf("the preview sent %v upstream", sent)
	}

	// One refused management attempt, then a good one, so the proxy never bans this address.
	if status, _ := call(t, http.MethodGet, prefix+"schema", "", "Authorization", "Bearer "+clientKey); status != http.StatusUnauthorized {
		t.Fatalf("a client key on schema = %d", status)
	}
	if status, _ := call(t, http.MethodGet, prefix+"schema", "", "X-Management-Key", managementKey); status != http.StatusOK {
		t.Fatalf("schema after a refusal = %d", status)
	}
	for _, name := range []string{"schema", "validate", "preview"} {
		for _, method := range []string{http.MethodGet, http.MethodPost} {
			if status, _ := call(t, method, "/v0/resource/plugins/quota-pilot/"+name, draft, "Authorization", "Bearer "+clientKey); status != http.StatusNotFound {
				t.Fatalf("%s resource %s = %d", method, name, status)
			}
		}
	}
}

// Exercise the panel's actual path write against the temporary SDK host.
// The plugin store and the host's port must survive.
func TestSettingsWritePreservesSiblings(t *testing.T) {
	const path = "/v8/management/config/plugins/configs/quota-pilot"
	get := func(path string) map[string]any {
		code, out := call(t, http.MethodGet, path, "", "X-Management-Key", managementKey)
		if code != 200 {
			t.Fatalf("GET %s returned %d", path, code)
		}
		return out
	}
	before := get(path)
	port := get("/v8/management/config/server")["port"]
	defer edit(t, nil)
	code, _ := call(t, http.MethodPut, path+"/policy", `{"idle_poll_minutes":90}`, "X-Management-Key", managementKey)
	if code != 200 {
		t.Fatalf("PUT policy returned %d", code)
	}
	after := get(path)
	saved, _ := after["policy"].(map[string]any)
	if saved["idle_poll_minutes"] != float64(90) {
		t.Fatal("policy not saved")
	}
	// Deliver the saved stanza as the SDK watcher would, and compare the
	// revision the plugin reports with the one the editor checked.
	const prefix = "/v0/management/quota-pilot/"
	code, checked := call(t, http.MethodPost, prefix+"validate", `{"schema_version":1,"policy":{"idle_poll_minutes":90}}`, "X-Management-Key", managementKey)
	if code != http.StatusOK || checked["digest"] == nil {
		t.Fatal("validation did not produce a digest")
	}
	edit(t, after)
	if running := active(t); running["digest"] != checked["digest"] || running["rejection"] != nil {
		t.Fatal("saved revision did not become active")
	}
	delete(after, "policy")
	if !reflect.DeepEqual(after, before) || after["enabled"] != true || after["store"] == nil {
		t.Fatal("plugin siblings changed")
	}
	if port != float64(proxy.settings["port"].(int)) || get("/v8/management/config/server")["port"] != port {
		t.Fatal("host port changed")
	}
}
