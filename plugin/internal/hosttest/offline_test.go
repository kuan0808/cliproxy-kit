package hosttest

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
)

// The guard panics, so each probe runs in its own copy of this test binary.
const probeEnv = "HOSTTEST_PROBE"

func TestMain(m *testing.M) {
	if probe := os.Getenv(probeEnv); probe != "" {
		Offline()
		resp, err := http.Get(probe)
		if err != nil {
			os.Stdout.WriteString("error: " + err.Error())
			os.Exit(3)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		os.Stdout.WriteString(string(body))
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func probe(t *testing.T, url string) (string, error) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^$")
	cmd.Env = append(os.Environ(), probeEnv+"="+url)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func TestTheGrokVersionCheckIsAnsweredWithoutTheNetwork(t *testing.T) {
	out, err := probe(t, "https://registry.npmjs.org/@xai-official/grok/latest")
	if err != nil || !strings.Contains(out, `"version"`) {
		t.Fatalf("npm check: %v\n%s", err, out)
	}
}

func TestADialToAnyOtherHostFailsTheProcessBeforeDNS(t *testing.T) {
	for _, url := range []string{
		"https://registry.npmjs.org/some-other-package",
		"http://example.invalid/",
		"http://192.0.2.1/",
	} {
		out, err := probe(t, url)
		if err == nil || !strings.Contains(out, "outbound dial from proxy lab") {
			t.Errorf("%s: want the guard's panic, got %v\n%s", url, err, out)
		}
		if strings.Contains(out, "no such host") || strings.Contains(out, "lookup ") {
			t.Errorf("%s: a DNS lookup ran before the guard\n%s", url, out)
		}
	}
}

func TestLoopbackStillWorks(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "local")
	}))
	defer srv.Close()
	out, err := probe(t, srv.URL)
	if err != nil || out != "local" {
		t.Fatalf("loopback: %v\n%s", err, out)
	}
}
