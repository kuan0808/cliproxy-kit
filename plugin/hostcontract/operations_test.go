package hostcontract

import (
	"encoding/json"
	"io"
	"net/http"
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
	draft := `{"schema_version":1,"policy":{"version":1},"request":{"provider":"claude","model":"` + model + `","client":"claude","format":"claude","purpose":"main"}}`
	proxy.upstream.take()

	status, doc := call(t, http.MethodGet, prefix+"schema", "", "X-Management-Key", managementKey)
	caps, _ := doc["capabilities"].(map[string]any)
	if status != http.StatusOK || caps == nil || caps["save"] != false || doc["schema_version"] != float64(1) {
		t.Fatalf("schema %d %v", status, doc)
	}
	status, doc = call(t, http.MethodPost, prefix+"validate", `{"schema_version":1,"policy":{"version":1,"recovery":{"first_rest_minutes":40,"max_rest_minutes":20}}}`, "X-Management-Key", managementKey)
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
