package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestStopWitnessCountsBlockedConnectionsAndExecutorRetries(t *testing.T) {
	for _, block := range []bool{true, false} {
		h := newStopHost(t, "dispatch", 0)
		h.sink.block = block
		if !block {
			h.sink.repeats = 2
		}
		w := h.send("messages", false)
		c := h.trace.counts()
		if block {
			if c["dial"] == 0 || c["blocked"] != c["dial"] || c["write"] != 0 || c["call"] != 0 || w.Code == 200 {
				t.Fatalf("blocked: %d %v", w.Code, c)
			}
		} else if w.Code != 200 || c["pick"] != 1 || c["dial"] != 2 || c["write"] < 2 || c["call"] != 2 {
			t.Fatalf("executor retry: %d %v", w.Code, c)
		}
	}
}

// Observe the boundary independently of scheduling, executor bookkeeping and usage.
// One new connection per synthetic provider attempt. Count even a failed dial or Write.
type stopSink struct {
	trace   *stopTrace
	url     string
	block   bool
	repeats int
}

func newStopSink(t *testing.T, tr *stopTrace) *stopSink {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, _ := strconv.Atoi(r.Header.Get("Attempt"))
		tr.record(id, "call", r.URL.Path, "")
		w.WriteHeader(204)
	}))
	t.Cleanup(s.Close)
	return &stopSink{trace: tr, url: s.URL, repeats: 1}
}

type stopConn struct {
	net.Conn
	trace *stopTrace
	dial  int
}

func (c stopConn) Write(b []byte) (int, error) {
	c.trace.record(c.dial, "write", strconv.Itoa(len(b)), "")
	return c.Conn.Write(b)
}
func (s *stopSink) send(ctx context.Context, account string) error {
	for range s.repeats {
		id := s.trace.add("attempt", account, "")
		transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			dial := s.trace.record(id, "dial", account, "")
			if s.block {
				s.trace.record(dial, "blocked", account, "")
				return nil, errors.New("blocked by fixture")
			}
			conn, err := new(net.Dialer).DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return stopConn{conn, s.trace, dial}, nil
		}}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.url+"/"+account, nil)
		if err != nil {
			return err
		}
		req.Header.Set("Attempt", strconv.Itoa(id))
		resp, err := (&http.Client{Transport: transport, Timeout: 2 * time.Second}).Do(req)
		if err != nil {
			return err
		}
		resp.Body.Close()
	}
	return nil
}

// Inject real traffic through the proxy around a stopped turn, including a side request before
// the first inference: none reaches an account. One separate endpoint carries concurrent
// background work, and the witness's own send is the positive control.
func TestStopCausalLeaks(t *testing.T) {
	side := map[string][3]string{
		"title":       {"/fixture/title", `{}`, "title"},
		"child":       {"/v1/messages", fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"child"}]}`, contractOtherModel), "submit"},
		"compact":     {"/v1/responses/compact", fmt.Sprintf(`{"model":%q,"input":"fixture"}`, contractCodexModel), "compact"},
		"side":        {"/v1/responses", fmt.Sprintf(`{"model":%q,"input":"side"}`, contractCodexModel), "submit"},
		"token-count": {"/v1/messages/count_tokens", fmt.Sprintf(`{"model":%q,"messages":[]}`, contractModel), "token-count"},
		"unknown":     {"/fixture/unknown", `{}`, "unknown"},
		"early":       {"/fixture/title", `{}`, "title"},
	}
	for _, kind := range []string{"quiet", "independent", "witness", "title", "child", "compact", "side", "token-count", "unknown", "early"} {
		t.Run(kind, func(t *testing.T) {
			h := newStopHost(t, "intercept", 0)
			url := h.listen(t)
			post := func(path, body string) int {
				resp, err := http.Post(url+path, "application/json", strings.NewReader(body))
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				return resp.StatusCode
			}
			submit := func() {
				if code := post("/v1/messages", `{"model":"claude-opus-5-5","messages":[{"role":"user","content":"fixture"}]}`); code != http.StatusBadRequest {
					t.Fatalf("status %d, events %v", code, h.trace.counts())
				}
			}
			req, sends := side[kind]
			switch {
			case kind == "independent":
				bg := newStopTrace()
				bg.add("intent", "background", "")
				other := newStopSink(t, bg)
				done := make(chan error, 1)
				go func() { done <- other.send(context.Background(), "refresh") }()
				submit()
				if err := <-done; err != nil || bg.turn == h.trace.turn || bg.counts()["call"] != 1 {
					t.Fatal("missing independent trace")
				}
			case kind == "witness":
				submit()
				if err := h.sink.send(context.Background(), kind); err != nil {
					t.Fatal(err)
				}
				if c := h.trace.counts(); c["attempt"] != 1 || c["write"] == 0 || c["call"] != 1 || h.trace.traffic()[kind] != 1 {
					t.Fatalf("traffic %v, events %v", h.trace.traffic(), c)
				}
				return
			case kind == "early":
				post(req[0], req[1])
				submit()
			default:
				submit()
				if sends {
					post(req[0], req[1])
				}
			}
			c := h.trace.counts()
			if c["attempt"] != 0 || c["write"] != 0 || c["call"] != 0 {
				t.Fatalf("leaked: %v", c)
			}
			if sends && (req[2] == "submit" && c["submit"] != 2 || req[2] != "submit" && (c[req[2]] != 1 || c["submit"] != 1)) {
				t.Fatalf("the %s request did not pass the proxy: %v", kind, c)
			}
		})
	}
}
