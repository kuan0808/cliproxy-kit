package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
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

// Inject real traffic, including a write before the first inference and sends
// unrelated to inference. One separate endpoint carries concurrent background work.
func TestStopCausalLeaks(t *testing.T) {
	for _, kind := range []string{"quiet", "independent", "title", "child", "compact", "side", "refresh", "telemetry", "prewarm", "account", "token-count", "quota", "unknown", "blocked", "early", "blind"} {
		t.Run(kind, func(t *testing.T) {
			tr := newStopTrace()
			sink := newStopSink(t, tr)
			start := time.Now()
			tr.add("intent", "control", "")
			if kind != "early" {
				tr.frame("/v1/messages", []byte(`{"model":"claude-opus-5-5"}`))
			}
			if kind == "independent" {
				bg := newStopTrace()
				bg.add("intent", "background", "")
				other := newStopSink(t, bg)
				done := make(chan error, 1)
				go func() { done <- other.send(context.Background(), "refresh") }()
				tr.add("visible", stopReason, "")
				if err := <-done; err != nil || bg.turn == tr.turn || bg.counts()["call"] != 1 {
					t.Fatal("missing independent trace")
				}
			} else {
				if kind != "quiet" {
					sink.block = kind == "blocked"
					if err := sink.send(context.Background(), kind); (err != nil) != sink.block {
						t.Fatal(err)
					}
					if tr.traffic()[kind] != 1 {
						t.Fatalf("traffic %v", tr.traffic())
					}
				}
				if kind == "early" {
					tr.frame("/v1/messages", []byte(`{"model":"claude-opus-5-5"}`))
				}
				tr.add("visible", stopReason, "")
			}
			tr.add("terminal", "error", "")
			if got := tr.cleanWindow(start.Add(180*time.Second), time.Time{}, start, start.Add(181*time.Second)); got != (kind == "quiet" || kind == "independent") {
				t.Fatalf("%s accepted: %t", kind, got)
			}
		})
	}
}
