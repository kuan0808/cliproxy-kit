package main

// Requests the real Codex 0.177.3 and 0.179.0 sent to a loopback stand-in, one per line in
// testdata/codex-requests.jsonl: its terminal, exec and app-server, over HTTP and WebSocket, with
// models that send `tools` and models that move them into the input ("responses lite"). Ids are
// renamed, every text is removed, and everything a purpose could be read from is as Codex sent it.
// docs/route-identity.md, "What Codex says of a request", has the table.

import (
	"bufio"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/tidwall/gjson"
)

const codexMetadata = "x-codex-turn-metadata"

type codexRequest struct {
	Codex, Transport, Name string
	Headers                map[string]string
	Body                   json.RawMessage
}

func (r codexRequest) title() string {
	return r.Codex + " " + r.Transport + " " + gjson.GetBytes(r.Body, "model").Str + " " + r.Name
}

func (r codexRequest) header() http.Header {
	h := http.Header{}
	for name, value := range r.Headers {
		h.Set(name, value)
	}
	return h
}

func (r codexRequest) identity(h http.Header, body []byte) core.RouteIdentity {
	return identityOf("openai-response", "scope", h, body, map[string]any{"request_path": responses})
}

func capturedRequests(t *testing.T) []codexRequest {
	t.Helper()
	f, err := os.Open("testdata/codex-requests.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out []codexRequest
	lines := bufio.NewScanner(f)
	lines.Buffer(nil, 1<<20)
	for lines.Scan() {
		var r codexRequest
		if err := json.Unmarshal(lines.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	if lines.Err() != nil || len(out) == 0 {
		t.Fatalf("%d captured requests, %v", len(out), lines.Err())
	}
	return out
}

func capturedRequest(t *testing.T, codex, transport, model, name string) codexRequest {
	t.Helper()
	for _, r := range capturedRequests(t) {
		if r.Codex == codex && r.Transport == transport && r.Name == name && gjson.GetBytes(r.Body, "model").Str == model {
			return r
		}
	}
	t.Fatalf("no captured %s %s %s %q", codex, transport, model, name)
	return codexRequest{}
}

// purposeOf is what each captured request is, by the step that made Codex send it.
func (r codexRequest) purposeOf(t *testing.T) (purpose, reason string) {
	t.Helper()
	switch r.Name {
	case "first turn", "tool result", "second turn", "turn after a model change", "turn with an output schema":
		return core.PurposeMain, ""
	case "compact", "compact on a model change":
		return core.PurposeCompact, core.PurposeCompact
	case "review", "prewarm of a review":
		return core.PurposeReview, core.PurposeReview
	case "sub-agent", "memory consolidation":
		return core.PurposeChild, core.PurposeChild
	case "fork", "side chat":
		return core.PurposeFork, core.PurposeFork
	case "title", "memory extraction", "prewarm":
		return core.PurposeSide, core.PurposeSide
	case "no thread source":
		// The client that opened the thread did not say who it is for: withheld without tools and
		// over WebSocket, and a turn with tools counts as it did before Codex said any of this.
		switch {
		case r.Transport == "ws":
			return core.PurposeUnknown, core.ReasonSocket
		case !gjson.GetBytes(r.Body, "tools").Exists():
			return core.PurposeUnknown, core.ReasonNoTools
		}
		return core.PurposeMain, ""
	}
	t.Fatalf("no purpose for %q", r.Name)
	return "", ""
}

func TestCodexSaysWhatEachRequestIsFor(t *testing.T) {
	for _, r := range capturedRequests(t) {
		t.Run(r.title(), func(t *testing.T) {
			purpose, reason := r.purposeOf(t)
			got := r.identity(r.header(), r.Body)
			if got.Purpose != purpose || got.Reason != reason || got.Main() != (purpose == core.PurposeMain) {
				t.Errorf("read as %q, reason %q, main %t; want %q, %q", got.Purpose, got.Reason, got.Main(), purpose, reason)
			}
		})
	}
}

// saying returns the request with its turn metadata rewritten: in the header, in the body or in
// both. A nil change removes the copy, and an empty value removes the key.
func (r codexRequest) saying(t *testing.T, header, body map[string]string) (http.Header, []byte) {
	t.Helper()
	rewrite := func(raw string, change map[string]string) string {
		var m map[string]any
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatal(err)
		}
		for key, value := range change {
			if m[key] = value; value == "" {
				delete(m, key)
			}
		}
		out, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	h := r.header()
	var b map[string]any
	if err := json.Unmarshal(r.Body, &b); err != nil {
		t.Fatal(err)
	}
	meta := b["client_metadata"].(map[string]any)
	if raw := h.Get(codexMetadata); header == nil {
		h.Del(codexMetadata)
	} else {
		h.Set(codexMetadata, rewrite(raw, header))
	}
	if raw := meta[codexMetadata].(string); body == nil {
		delete(meta, codexMetadata)
	} else {
		meta[codexMetadata] = rewrite(raw, body)
	}
	out, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	return h, out
}

// A lite turn is the person's own only when its metadata says all of it: a turn, of a thread the
// user opened, the thread the request names. Anything less leaves it unknown, and two copies that
// say different things never make a proof.
func TestAnUnprovenCodexTurnIsWithheld(t *testing.T) {
	type change = map[string]string
	same, compaction := change{}, change{"request_kind": "compaction"}
	compacting := func(key, value string) change { return change{"request_kind": "compaction", key: value} }
	for _, c := range []struct {
		name            string
		header, body    change
		purpose, reason string
	}{
		{"both copies", same, same, core.PurposeMain, ""},
		{"the header alone", same, nil, core.PurposeMain, ""},
		{"the body alone", nil, same, core.PurposeMain, ""},
		{"nothing", nil, nil, core.PurposeUnknown, core.ReasonNoTools},
		{"no kind", change{"request_kind": ""}, change{"request_kind": ""}, core.PurposeUnknown, core.ReasonNoTools},
		{"no source", change{"thread_source": ""}, change{"thread_source": ""}, core.PurposeUnknown, core.ReasonNoTools},
		{"no thread", change{"thread_id": ""}, change{"thread_id": ""}, core.PurposeUnknown, core.ReasonNoTools},
		{"no session", change{"session_id": ""}, change{"session_id": ""}, core.PurposeUnknown, core.ReasonNoTools},
		{"copies of two kinds", change{"request_kind": "memory"}, same, core.PurposeUnknown, core.ReasonConflict},
		{"copies of two sources", same, change{"thread_source": "thread_title"}, core.PurposeUnknown, core.ReasonConflict},
		{"copies of two threads", same, change{"thread_id": "other"}, core.PurposeUnknown, core.ReasonConflict},
		{"another thread's", change{"thread_id": "other"}, change{"thread_id": "other"}, core.PurposeUnknown, core.ReasonConflict},
		{"another session's", change{"session_id": "other"}, change{"session_id": "other"}, core.PurposeUnknown, core.ReasonConflict},
		{"a kind not known", change{"request_kind": "later"}, change{"request_kind": "later"}, core.PurposeSide, core.PurposeSide},
		{"a source not known", change{"thread_source": "later"}, change{"thread_source": "later"}, core.PurposeSide, core.PurposeSide},
		{"one copy names a parent", same, change{"parent_thread_id": "other"}, core.PurposeChild, core.PurposeChild},
		{"one copy names a subagent", same, change{"subagent_kind": "later"}, core.PurposeChild, core.PurposeChild},
		{"one copy names a fork", same, change{"forked_from_thread_id": "other"}, core.PurposeFork, core.PurposeFork},
		{"one copy says compaction", same, change{"request_kind": "compaction"}, core.PurposeUnknown, core.ReasonConflict},
		{"a compact", compaction, compaction, core.PurposeCompact, core.PurposeCompact},
		{"another thread's compact", compacting("thread_id", "other"), compacting("thread_id", "other"), core.PurposeUnknown, core.ReasonConflict},
		{"a subagent's compact", compacting("subagent_kind", "thread_spawn"), compacting("subagent_kind", "thread_spawn"), core.PurposeChild, core.PurposeChild},
		{"a fork's compact", compacting("forked_from_thread_id", "other"), compacting("forked_from_thread_id", "other"), core.PurposeFork, core.PurposeFork},
		{"a title's compact", compacting("thread_source", "thread_title"), compacting("thread_source", "thread_title"), core.PurposeSide, core.PurposeSide},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := capturedRequest(t, "0.179.0", "http", "gpt-6-astra", "first turn")
			h, body := r.saying(t, c.header, c.body)
			if got := r.identity(h, body); got.Purpose != c.purpose || got.Reason != c.reason {
				t.Errorf("read as %q, reason %q; want %q, %q", got.Purpose, got.Reason, c.purpose, c.reason)
			}
		})
	}
	t.Run("unreadable metadata", func(t *testing.T) {
		r := capturedRequest(t, "0.179.0", "http", "gpt-6-astra", "first turn")
		h := r.header()
		h.Set(codexMetadata, h.Get(codexMetadata)[:40])
		if got := r.identity(h, r.Body); got.Reason != core.ReasonConflict {
			t.Errorf("read as %q, reason %q", got.Purpose, got.Reason)
		}
	})
	// The same fields beside Codex's metadata are anyone's: a client of its app server can add them.
	t.Run("fields beside the metadata", func(t *testing.T) {
		r := capturedRequest(t, "0.179.0", "http", "gpt-6-astra", "first turn")
		h, body := r.saying(t, nil, nil)
		loose := strings.Replace(string(body), `"client_metadata":{`, `"client_metadata":{"request_kind":"turn","thread_source":"user",`, 1)
		if got := r.identity(h, []byte(loose)); got.Reason != core.ReasonNoTools {
			t.Errorf("read as %q, reason %q", got.Purpose, got.Reason)
		}
	})
}

// A WebSocket's headers are those of the upgrade: what they say of its kind is old, so only the
// frame's own metadata proves a turn, and it must be of the thread the connection was opened for.
func TestAWebSocketFrameProvesItselfAlone(t *testing.T) {
	type change = map[string]string
	r := capturedRequest(t, "0.179.0", "ws", "gpt-6-astra", "first turn")
	if kind := gjson.Get(r.header().Get(codexMetadata), "request_kind").Str; kind != "prewarm" {
		t.Fatalf("the upgrade said %q", kind)
	}
	for _, c := range []struct {
		name         string
		header, body change
		reason       string
	}{
		{"its own metadata", change{}, change{}, ""},
		{"the connection's kind alone", change{"request_kind": "turn"}, nil, core.ReasonSocket},
		{"the connection's kind, not its own", change{"request_kind": "turn"}, change{"request_kind": ""}, core.ReasonSocket},
		{"another thread's frame", change{}, change{"thread_id": "other"}, core.ReasonConflict},
		{"a connection opened for a title", change{"thread_source": "thread_title"}, change{}, core.ReasonConflict},
	} {
		t.Run(c.name, func(t *testing.T) {
			h, body := r.saying(t, c.header, c.body)
			if got := r.identity(h, body); got.Reason != c.reason || got.Main() != (c.reason == "") {
				t.Errorf("read as %q, reason %q; want reason %q", got.Purpose, got.Reason, c.reason)
			}
		})
	}
}
