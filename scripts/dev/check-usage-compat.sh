#!/usr/bin/env bash
# Reopen the usage log this build writes with the actual 0.4.1 report, then let 0.4.1 write its own
# lines and reopen everything with this build: a downgrade and the upgrade after it.
set -euo pipefail
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
scratch=$(mktemp -d)
trap 'rm -r "$scratch"' EXIT
export GOWORK=off GOPROXY=off GOTOOLCHAIN=local
mkdir "$scratch/old" "$scratch/home"
git -C "$root" archive 22e6d95e7ef92c7ae66d83f565414e725a2dc830 plugin | tar -x -C "$scratch/old" --strip-components=1
cp -R "$root/plugin" "$scratch/new"
cat > "$scratch/new/zz_usage_compat_test.go" <<'GO'
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

// compatSummary is what one build reads of the usage log: its report's totals, and each line's
// readings, events and failures as its own decoder takes them.
type compatSummary struct {
	Requests int
	Tokens   map[string]int64
	Attempts struct {
		Paths []map[string]any `json:"paths"`
	}
	Readings []string
	Events   map[string]int
	Failures int
	Lines    int
}

// compatWrite hands this build the records of one request, synthetic throughout: an attempt that
// failed before a token, the one that answered with a weekly reading in its headers and whose
// record the host hands over twice, its image tool's own record, and another client's request to
// a provider that counts reasoning beside the output.
func compatWrite(t *testing.T, tag string) {
	const opus = "claude-opus-5-5"
	state.UpdateInventory([]core.CredInfo{{ID: "compat-claude", Provider: "claude"}})
	call := func(method string, v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := handleMethod(method, raw); err != nil {
			t.Fatal(err)
		}
	}
	at := time.Now().Add(-10 * time.Minute)
	record := func(id, model string, second int) pluginapi.UsageRecord {
		return pluginapi.UsageRecord{RequestID: tag + id, TraceID: tag + "-trace", Provider: "claude", Model: model, Alias: opus,
			AuthID: "compat-claude", SessionID: "claude:compat", RequestedAt: at.Add(time.Duration(second) * time.Second)}
	}
	call(pluginabi.MethodRequestInterceptBefore, pluginapi.RequestInterceptRequest{TraceID: tag + "-trace", SourceFormat: "claude",
		Model: opus, RequestedModel: opus, Headers: http.Header{"X-Claude-Code-Session-Id": {"compat"}}, Body: []byte(`{"tools":[{"name":"Read"}]}`)})
	failed := record("-1", opus, 1)
	failed.Failed, failed.Failure.StatusCode = true, 503
	call(pluginabi.MethodUsageHandle, failed)
	answered := record("-2", opus, 2)
	answered.ResponseModel = opus
	answered.Detail = pluginapi.UsageDetail{InputTokens: 100, CacheReadTokens: 1000, CacheCreationTokens: 50, OutputTokens: 400, ReasoningTokens: 150}
	answered.ResponseHeaders = http.Header{}
	answered.ResponseHeaders.Set("anthropic-ratelimit-unified-7d-utilization", "0.25")
	answered.ResponseHeaders.Set("anthropic-ratelimit-unified-7d-reset", fmt.Sprint(at.Add(3*24*time.Hour).Unix()))
	answered.ResponseHeaders.Set("anthropic-ratelimit-unified-5h-utilization", "0.5")
	answered.ResponseHeaders.Set("anthropic-ratelimit-unified-5h-reset", fmt.Sprint(at.Add(2*time.Hour).Unix()))
	call(pluginabi.MethodUsageHandle, answered)
	call(pluginabi.MethodUsageHandle, answered)
	tool := record("-3", "claude-image-1", 2)
	tool.Detail = pluginapi.UsageDetail{InputTokens: 200, OutputTokens: 1000}
	call(pluginabi.MethodUsageHandle, tool)
	thought := pluginapi.UsageRecord{RequestID: tag + "-4", TraceID: tag + "-other", Provider: "gemini", Model: "gemini-3-pro",
		AuthID: "compat-gemini", RequestedAt: at.Add(3 * time.Second)}
	thought.Detail = pluginapi.UsageDetail{InputTokens: 300, CachedTokens: 100, CacheReadTokens: 100, OutputTokens: 50, ReasoningTokens: 80}
	call(pluginabi.MethodUsageHandle, thought)
	// A move and a counter, as this build writes its event lines.
	state.Note(core.LogEntry{T: at.UnixMilli(), Account: "compat-claude", Provider: "claude", Session: "compat", Ev: core.EventMove,
		From: "compat-other", Move: core.MoveFailed})
	state.Note(core.LogEntry{T: at.UnixMilli(), Provider: "claude", Session: "compat", Ev: core.EventRoute, Note: "user"})
	var pass time.Time
	storePass(&pass)
}

func compatRead(t *testing.T) compatSummary {
	raw, err := usageResponse(url.Values{"range": {"30d"}, "account": {"all"}, "tz": {"UTC"}})
	if err != nil {
		t.Fatal(err)
	}
	var envelope struct{ Result struct{ Body []byte } }
	var doc struct {
		Composition struct {
			Requests int              `json:"requests"`
			Tokens   map[string]int64 `json:"tokens"`
		} `json:"composition"`
		Attempts struct {
			Paths []map[string]any `json:"paths"`
		} `json:"attempts"`
	}
	if json.Unmarshal(raw, &envelope) != nil || json.Unmarshal(envelope.Result.Body, &doc) != nil {
		t.Fatalf("unreadable report: %s", raw)
	}
	out := compatSummary{Requests: doc.Composition.Requests, Tokens: doc.Composition.Tokens, Events: map[string]int{}}
	out.Attempts.Paths = doc.Attempts.Paths
	files, _ := filepath.Glob(filepath.Join(usageDir(), "*.jsonl"))
	for _, f := range files {
		text, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range strings.Split(strings.TrimSpace(string(text)), "\n") {
			var e core.LogEntry
			if err := json.Unmarshal([]byte(row), &e); err != nil {
				t.Fatalf("this build cannot read the line %s: %v", row, err)
			}
			out.Lines++
			if e.Ev != "" {
				out.Events[e.Ev]++
			} else if e.F != "" {
				out.Failures++
			}
			if e.Used5h != nil || e.Used7d != nil || len(e.X) > 0 {
				x, _ := json.Marshal(e.X)
				part := func(p *float64) string {
					if p == nil {
						return "-"
					}
					return fmt.Sprint(*p)
				}
				out.Readings = append(out.Readings, fmt.Sprintf("%d 5h %s %d 7d %s %d x %s", e.T, part(e.Used5h), e.Reset5, part(e.Used7d), e.Reset7, x))
			}
		}
	}
	sort.Strings(out.Readings)
	return out
}

func TestUsageCompat(t *testing.T) {
	home := os.Getenv("QP_HOME")
	if home == "" {
		t.Skip("run by scripts/dev/check-usage-compat.sh")
	}
	t.Setenv("HOME", home)
	if tag := os.Getenv("QP_WRITE"); tag != "" {
		compatWrite(t, tag)
	}
	mine := compatRead(t)
	load := func(name string) (s compatSummary) {
		raw, err := os.ReadFile(os.Getenv(name))
		if err != nil || json.Unmarshal(raw, &s) != nil {
			t.Fatalf("%s: unreadable summary", name)
		}
		return s
	}
	// The other build read the same files: the weekly and 5-hour fields, the events, the failures
	// and the token totals are the same, and the requests differ by what each build calls one.
	if os.Getenv("QP_SAME") != "" {
		theirs := load("QP_SAME")
		for _, kind := range []string{"input", "output", "cache_read", "cache_write"} {
			if mine.Tokens[kind] != theirs.Tokens[kind] {
				t.Errorf("%s tokens: %d here, %d there", kind, mine.Tokens[kind], theirs.Tokens[kind])
			}
		}
		if len(mine.Readings) == 0 || !reflect.DeepEqual(mine.Readings, theirs.Readings) {
			t.Errorf("readings: %v here, %v there", mine.Readings, theirs.Readings)
		}
		if len(mine.Events) == 0 || mine.Failures == 0 {
			t.Errorf("nothing to compare: events %v, failures %d", mine.Events, mine.Failures)
		}
		if !reflect.DeepEqual(mine.Events, theirs.Events) || mine.Failures != theirs.Failures || mine.Lines != theirs.Lines {
			t.Errorf("events %v, failures %d, lines %d here; %v, %d, %d there", mine.Events, mine.Failures, mine.Lines, theirs.Events, theirs.Failures, theirs.Lines)
		}
		if more, _ := strconv.Atoi(os.Getenv("QP_REQUESTS")); mine.Requests-theirs.Requests != more {
			t.Errorf("requests: %d here, %d there, want %d more here", mine.Requests, theirs.Requests, more)
		}
	}
	// What this build knew of its own attempts before the downgrade is still told after it.
	if os.Getenv("QP_KEEPS") != "" {
		known := 0
		for _, want := range load("QP_KEEPS").Attempts.Paths {
			if want["client"] == "" {
				continue
			}
			known++
			found := false
			for _, got := range mine.Attempts.Paths {
				found = found || reflect.DeepEqual(got, want)
			}
			if !found {
				t.Errorf("the path %v is no longer told: %v", want, mine.Attempts.Paths)
			}
		}
		if known == 0 {
			t.Error("no path of a known client was written before the downgrade")
		}
	}
	raw, _ := json.Marshal(mine)
	if err := os.WriteFile(os.Getenv("QP_OUT"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
}
GO
cp "$scratch/new/zz_usage_compat_test.go" "$scratch/old/"
run() { # build directory, summary to write, then the test's settings
    local build=$1 out=$2
    shift 2
    ( cd "$scratch/$build" && env QP_HOME="$scratch/home" QP_OUT="$scratch/$out" "$@" go test -count=1 -run '^TestUsageCompat$' . >"$scratch/log" 2>&1 ) || { cat "$scratch/log"; exit 1; }
}
# This build writes; 0.4.1 reads the same files, and counts the tool's line as one request more.
run new new1.json QP_WRITE=new
run old old1.json QP_SAME="$scratch/new1.json" QP_REQUESTS=1
# The downgrade: 0.4.1 writes its own lines. After the upgrade this build reads everything 0.4.1
# read, counts nothing more than 0.4.1 did and still tells what it knew of its own attempts.
run old old2.json QP_WRITE=old
run new new2.json QP_SAME="$scratch/old2.json" QP_REQUESTS=-1 QP_KEEPS="$scratch/new1.json"
echo "0.4.1 read this build's usage log alike: tokens, readings, events and failures. After a downgrade and an upgrade this build counts nothing more than 0.4.1 did."
