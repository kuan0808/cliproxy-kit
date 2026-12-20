// Package hosttest keeps the in-process proxy tests on loopback.
package hosttest

import (
	"context"
	"io"
	"net"
	"net/http"
	"strings"
)

// Offline runs once before the host starts in each test process. Keep a
// *http.Transport so the SDK's clones inherit the same dial guard.
func Offline() {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	dial := tr.DialContext
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(addr)
		if err != nil || !net.ParseIP(host).IsLoopback() {
			// The host logs and ignores updater errors. Fail the test even
			// when the dial comes from a background goroutine.
			panic("outbound dial from proxy lab: " + addr)
		}
		return dial(ctx, network, addr)
	}
	// The HTTPS handler owns that protocol. Disable automatic HTTP/2
	// registration so it cannot compete for the same slot on the first dial.
	tr.Protocols = new(http.Protocols)
	tr.Protocols.SetHTTP1(true)
	tr.RegisterProtocol("https", versionChecks{})
	http.DefaultTransport = tr
}

// The SDK starts these updaters even with local model catalogs. Answer only
// their version checks in memory, using the SDKs' fallback versions.
type versionChecks struct{}

func (versionChecks) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Method != http.MethodGet || req.Body != nil {
		return nil, http.ErrSkipAltProtocol
	}
	var body string
	switch req.URL.String() {
	case "https://registry.npmjs.org/@xai-official/grok/latest":
		body = `{"version":"1.0.46"}`
	case "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml":
		body = "version: 2.39.0\n"
	default:
		return nil, http.ErrSkipAltProtocol
	}
	return &http.Response{
		StatusCode: http.StatusOK,
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    req,
	}, nil
}
