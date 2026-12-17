#!/usr/bin/env bash
# Exercise the actual 0.4.1 state and log decoders, including an old writer's rewrite.
set -euo pipefail
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
scratch=$(mktemp -d)
trap 'rm -r "$scratch"' EXIT
export GOWORK=off GOPROXY=off GOTOOLCHAIN=local
mkdir "$scratch/old"
git -C "$root" archive 22e6d95e7ef92c7ae66d83f565414e725a2dc830 plugin/core | tar -x -C "$scratch/old" --strip-components=2
cp -R "$root/plugin/core" "$root/plugin/policy" "$scratch/"
cp "$root/plugin/go.mod" "$root/plugin/go.sum" "$scratch/"
cat > "$scratch/main.go" <<'GO'
package main

import (
    "github.com/kuan0808/cliproxy-kit/plugin/core"
    old "github.com/kuan0808/cliproxy-kit/plugin/old"
    "encoding/json"
    "fmt"
    "time"
)

func must(err error) {
    if err != nil { panic(err) }
}

func main() {
    now := func() time.Time { return time.Unix(1800000000, 0).UTC() }
    s := core.New("new", now)
    body := []byte(`{"rate_limit":{
        "primary_window":{"limit_window_seconds":604800,"used_percent":25},
        "secondary_window":{"limit_window_seconds":2592000,"used_percent":90}},
        "additional_rate_limits":[{"limit_name":"Astra","rate_limit":{
        "primary_window":{"limit_window_seconds":604800,"used_percent":40}}}]}`)
    if !s.ReadUsage("a", "codex", body, now()) { panic("poll failed") }
    data, err := json.Marshal(s.Export())
    must(err)
    var disk old.Persisted
    must(json.Unmarshal(data, &disk))
    prior := old.New("old", now)
    prior.Import(disk)
    view := prior.Build()
    windows := view.Providers["codex"].Credentials[0].Windows
    if view.LastError != "" || len(windows) != 1 || windows[0].Kind != "7d" || windows[0].Remaining != 0.75 {
        panic("old snapshot misread a limit")
    }
    entries := s.TakeLog()
    if len(entries) != 1 { panic("expected one weekly log entry") }
    line, err := json.Marshal(entries[0])
    must(err)
    var entry old.LogEntry
    must(json.Unmarshal(line, &entry))
    if entry.Used7d == nil || *entry.Used7d != 0.25 || len(entry.X) > 0 || entry.Used5h != nil {
        panic("old log misread a limit")
    }
    rewritten, err := json.Marshal(prior.Export())
    must(err)
    var upgraded core.Persisted
    must(json.Unmarshal(rewritten, &upgraded))
    resumed := core.New("again", now)
    resumed.Import(upgraded)
    if len(resumed.Build().Providers["codex"].Credentials[0].Windows) != 1 {
        panic("upgrade resurrected obsolete readings")
    }
    fmt.Println("0.4.1 read one genuine week, 25% used, no extra log windows. Old rewrite removed scoped data.")
}
GO
( cd "$scratch" && go run . )
