package main

import (
	"os"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
)

// labGoogle adds, with LAB_GOOGLE set, invented Google sign-ins and the attempts the proxy
// observed on them to the stand-in lab: two Gemini API keys reporting one project, a native
// Interactions key, a Vertex credential whose registration the proxy has not listed, an AI Studio
// key, an Antigravity sign-in and a Code Assist (Gemini CLI) sign-in with no email or project.
// Every id, project and session is made up; no amount comes from a provider. It returns the
// usage scopes the page can ask for about them.
func labGoogle(t *testing.T, now time.Time, held []core.CredInfo, served []core.Registered) []string {
	if os.Getenv("LAB_GOOGLE") == "" {
		return nil
	}
	t.Helper()
	const pro, flash = "gemini-pro", "gemini-flash"
	type cred struct {
		info       core.CredInfo
		registered []string // nil: the proxy's registry does not list it
	}
	creds := []cred{
		{core.CredInfo{ID: "gemini-key-lab-1", Index: "g1", Provider: "gemini", ProjectID: "lab-shared-project"}, []string{pro, flash}},
		{core.CredInfo{ID: "gemini-key-lab-2", Index: "g2", Provider: "gemini", ProjectID: "lab-shared-project"}, []string{pro, flash}},
		{core.CredInfo{ID: "interactions-key-lab-1", Index: "g3", Provider: "gemini-interactions"}, []string{pro}},
		{core.CredInfo{ID: "vertex-lab-1.json", Index: "g4", Provider: "vertex", ProjectID: "lab-vertex-project"}, nil},
		{core.CredInfo{ID: "aistudio-lab-1", Index: "g5", Provider: "aistudio"}, []string{flash}},
		{core.CredInfo{ID: "antigravity-lab-1.json", Index: "g6", Provider: "antigravity", Email: "gil@example.com"}, []string{pro}},
		{core.CredInfo{ID: "gemini-cli-lab-1.json", Index: "g7", Provider: "gemini-cli"}, []string{pro, flash}},
	}
	for _, c := range creds {
		held = append(held, c.info)
		if c.registered != nil {
			served = append(served, core.Registered{ID: c.info.ID, Provider: c.info.Provider, Models: c.registered})
		}
	}
	state.UpdateInventory(held)
	state.UpdateRegistry(served)
	noteSession("g-forecast", namedSession{Title: "Summarise the forecast feed", Cwd: "/work/weather-app", Root: "/work/weather-app",
		Repo: "github.com/acme/weather-app", Placed: true}, now)
	noteSession("g-tiles", namedSession{Title: "Draw the radar tiles", Cwd: "/work/weather-app", Root: "/work/weather-app",
		Repo: "github.com/acme/weather-app", Placed: true}, now)
	attempt := func(ago time.Duration, c cred, session, model string, in, out int64) core.Usage {
		return core.Usage{Provider: c.info.Provider, Model: model, SessionID: session, AuthID: c.info.ID, AuthIndex: c.info.Index,
			RequestedAt: now.Add(-ago), Input: in, Output: out, Latency: 2 * time.Second, TTFT: 900 * time.Millisecond}
	}
	var observed []core.Usage
	for i := range 6 {
		ago := time.Duration(30+i*50) * time.Minute
		observed = append(observed,
			attempt(ago, creds[i%2], "g-forecast", pro, 4200, 900),
			attempt(ago+3*time.Minute, creds[6], "g-tiles", flash, 2600, 700))
	}
	observed = append(observed,
		attempt(40*time.Minute, creds[2], "g-forecast", pro, 3100, 800),
		attempt(70*time.Minute, creds[4], "", flash, 1500, 300),
		attempt(26*time.Hour, creds[5], "g-tiles", pro, 5200, 1400))
	// Failures the proxy saw: a 429 on a shared key and a 503 from AI Studio. Neither says
	// which limit, so neither is a reading.
	refused := attempt(90*time.Minute, creds[1], "g-forecast", pro, 0, 0)
	refused.Failed, refused.StatusCode, refused.ErrorText = true, 429, `{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}`
	busy := attempt(75*time.Minute, creds[4], "", flash, 0, 0)
	busy.Failed, busy.StatusCode = true, 503
	observed = append(observed, refused, busy)
	for _, u := range observed {
		state.Observe(u)
	}
	appendLog(state.TakeLog())
	scopes := []string{}
	for _, p := range []string{"gemini", "gemini-interactions", "vertex", "aistudio", "antigravity", "gemini-cli"} {
		scopes = append(scopes, "provider:"+p)
	}
	return scopes
}
