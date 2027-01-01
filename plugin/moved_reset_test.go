package main

import (
	"fmt"
	"slices"
	"testing"
	"time"
)

func TestRefreshClearsCooldownOnceWhenAnUnusedWeekMoves(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		time.Sleep(time.Until(time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)))
		h.files = h.files[1:]
		used := 100
		h.usage["codex-x.json"] = func() (int, string) {
			reset := time.Date(2027, 1, 6, 0, 0, 0, 0, time.UTC)
			if used == 0 {
				reset = time.Now().Add(7 * 24 * time.Hour)
			}
			return 200, fmt.Sprintf(`{"rate_limit":{"primary_window":{"used_percent":%d,"limit_window_seconds":604800,"reset_at":%d},"secondary_window":null}}`, used, reset.Unix())
		}
		for i, want := range [][]string{nil, nil, {"2"}, {"2"}} {
			if got := postRefresh(t); got.Read != 1 || len(got.Failed) > 0 {
				t.Fatalf("refresh %d: %+v", i, got)
			}
			if !slices.Equal(h.cleared, want) {
				t.Fatalf("refresh %d: reset_cooldown calls %v, want %v", i, h.cleared, want)
			}
			used = 0
			time.Sleep(10 * time.Minute)
		}
	})
}
