package main

// Ticket 31 through the whole proxy: a session's title, project and device come from its own
// requests, its band and a companion its key owns, never from a client's files. Synthetic callers,
// keys and folders only; the upstream is a stand-in.

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"github.com/tidwall/gjson"
)

// companionRead reads the session resource as quota-session does with the project opt-in: the
// session named and the project its folder belongs to, plus any other headers given.
func companionRead(t *testing.T, key, session string, more http.Header) gjson.Result {
	t.Helper()
	h := http.Header{"Authorization": {"Bearer " + key}, "X-Quota-Session": {session}}
	for k, v := range more {
		h[k] = v
	}
	_, body := resourceGet(t, ownedPath, h, nil)
	return gjson.ParseBytes(body)
}

func projectHeaders(project, repo string) http.Header {
	return http.Header{"X-Quota-Project": {url.PathEscape(project)}, "X-Quota-Repo": {url.PathEscape(repo)}}
}

// sessionDetail is what the page's session detail shows of a session.
func sessionDetail(t *testing.T, id string) gjson.Result {
	t.Helper()
	var pass time.Time
	storePass(&pass)
	status, body := resourceGet(t, "/v0/management/quota-pilot/usage/session", nil, url.Values{"id": {id}, "tz": {"UTC"}})
	if status != http.StatusOK {
		t.Fatalf("session detail = %d %s", status, body)
	}
	return gjson.ParseBytes(body)
}

func withFirstMessage(body, text string) string {
	return strings.Replace(body, `"content":"hi"`, `"content":"`+text+`"`, 1)
}

// A transcript Claude Code left on the proxy's machine names nothing: a session without a band is
// titled by its first request and placed where its requests say, as from any other device.
func TestTheReportReadsNoClaudeCodeTranscript(t *testing.T) {
	s := pluginService(t, 0, nil)
	resetLogIndex()
	dir := filepath.Join(os.Getenv("HOME"), ".claude", "projects", "synthetic-project")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript := `{"type":"user","cwd":"/synthetic/elsewhere","entrypoint":"sdk-py","aiTitle":"Transcript title","message":{"role":"user","content":"Transcript prompt"}}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, "same.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}
	sendIdentity(t, s, messages, withFirstMessage(mainClaude, "Fix the flaky test"), nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	d := sessionDetail(t, "same")
	if d.Get("title").Str != "Fix the flaky test" || d.Get("project").Str != "" || d.Get("path").Str != "" || d.Get("origin").Str != "" {
		t.Fatalf("a session without a band = %s", d.Raw)
	}
}

// A companion the user asked to send its project names the session its key owns: by name and by
// its repository's remote, so the project reads the same from every device.
func TestACompanionNamesTheProjectOfTheSessionItOwns(t *testing.T) {
	s := pluginService(t, 0, nil)
	resetLogIndex()
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	sendIdentity(t, s, responses, mainCodex, nativeHeaders(responses, contractKey), false)
	s.servedBy(t, 2)
	if doc := companionRead(t, contractKey, "claude:same", projectHeaders("web-app", "github.com/me/web-app")); doc.Get("session.id").Str != "claude:same" {
		t.Fatalf("the owner's read = %s", doc.Raw)
	}
	companionRead(t, contractKey, "codex:same", projectHeaders("web-app", ""))
	if d := sessionDetail(t, "same"); d.Get("project").Str != "web-app" || d.Get("title").Str != "hi" {
		t.Fatalf("the Claude Code session = %s", d.Raw)
	}
	if d := sessionDetail(t, "codex:same"); d.Get("project").Str != "web-app" {
		t.Fatalf("the Codex thread = %s", d.Raw)
	}
	// Without the opt-in a read sends nothing, and what was said stays.
	companionRead(t, contractKey, "claude:same", nil)
	if info := sessionMeta("same"); info.Project != "web-app" || info.Repository != "github.com/me/web-app" {
		t.Fatalf("after a read without the project = %+v", info)
	}
}

// No key names a session it does not own: another accepted key, a key that never made a request,
// an unowned or ambiguous session, and a Claude Code session id shaped as a Codex thread's.
func TestACompanionNeverNamesAnotherOwnersSession(t *testing.T) {
	s := pluginService(t, 0, nil)
	resetLogIndex()
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	sendIdentity(t, s, responses, mainCodex, nativeHeaders(responses, contractKey), false)
	s.servedBy(t, 2)
	companionRead(t, contractKey, "claude:same", projectHeaders("mine", "github.com/me/mine"))
	acceptKey(secondContractKey)
	evil := projectHeaders("evil", "github.com/evil/evil")
	for _, c := range []struct{ key, session string }{
		{secondContractKey, "claude:same"},
		{secondContractKey, "codex:same"},
		{"never-accepted", "claude:same"},
		{secondContractKey, "claude:nobody"},
	} {
		if doc := companionRead(t, c.key, c.session, evil); doc.Get("session").Exists() && doc.Get("session").Type != gjson.Null {
			t.Fatalf("%s read by another key: %s", c.session, doc.Raw)
		}
	}
	// The other key's own Claude Code session, named as the owner's Codex thread is kept: the key
	// owns it, and its companion still names nothing under the thread's id.
	shaped := nativeHeaders(messages, secondContractKey)
	shaped.Set("X-Claude-Code-Session-Id", "codex:same")
	sendIdentity(t, s, messages, mainClaude, shaped, false)
	s.servedBy(t, 3)
	if doc := companionRead(t, secondContractKey, "claude:codex:same", evil); doc.Get("session.id").Str != "claude:codex:same" {
		t.Fatalf("the other key's own session = %s", doc.Raw)
	}
	if info := sessionMeta("same"); info.Project != "mine" || info.Repository != "github.com/me/mine" {
		t.Fatalf("the owner's session after another key's reads = %+v", info)
	}
	if info := sessionMeta("codex:same"); info.Project == "evil" || info.Repository != "" {
		t.Fatalf("the owner's Codex thread after another key's reads = %+v", info)
	}
	// Served under the other key too, the session is nobody's: not even its first owner names it.
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, secondContractKey), false)
	s.servedBy(t, 4)
	for key, reason := range map[string]string{contractKey: core.OwnedAmbiguous, secondContractKey: core.OwnedNotOwned} {
		if doc := companionRead(t, key, "claude:same", evil); doc.Get("reason").Str != reason || doc.Get("session").Type != gjson.Null {
			t.Fatalf("an ambiguous session read = %s", doc.Raw)
		}
	}
	if info := sessionMeta("same"); info.Project != "mine" {
		t.Fatalf("an ambiguous session was named: %+v", info)
	}
}

// A companion fills in only where nothing else places its session. With QUOTA_SESSION_PROJECT=1 in
// a shell profile, quota-session run from repository B names B, while the session runs in A with
// its band: the band's A is shown, whichever reads first, and the two alternating write nothing.
func TestTheBandPlacesItsSessionBeforeACompanion(t *testing.T) {
	bandA := url.Values{"session": {"same"}, "cwd": {"/Users/me/dev/repo-a/web"}, "root": {"/Users/me/dev/repo-a"}, "repo": {"github.com/me/repo-a"}}
	fromB := projectHeaders("repo-b", "github.com/me/repo-b")
	for _, companionFirst := range []bool{true, false} {
		t.Run(fmt.Sprintf("companion first %v", companionFirst), func(t *testing.T) {
			s := pluginService(t, 0, nil)
			resetLogIndex()
			sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
			s.servedBy(t, 1)
			if companionFirst {
				companionRead(t, contractKey, "claude:same", fromB)
				if info := sessionMeta("same"); info.Project != "repo-b" || info.Repository != "github.com/me/repo-b" {
					t.Fatalf("before the band = %+v", info)
				}
			}
			band(t, contractKey, bandA)
			companionRead(t, contractKey, "claude:same", fromB)
			writes := 0
			pass := func() {
				namedMu.Lock()
				if namedDirty {
					writes++
				}
				namedMu.Unlock()
				saveNamed(false)
			}
			pass()
			writes = 0
			for range 3 {
				band(t, contractKey, bandA)
				pass()
				companionRead(t, contractKey, "claude:same", fromB)
				pass()
				info := sessionMeta("same")
				if info.Project != "repo-a" || info.Repository != "github.com/me/repo-a" || info.Path != "/Users/me/dev/repo-a" {
					t.Fatalf("the band's session = %+v", info)
				}
				project := mergeProjects(map[string]sessionInfo{"same": info}, os.Getenv("HOME"))["same"]
				if project.Name != "repo-a" {
					t.Fatalf("filed under %+v", project)
				}
			}
			if writes != 0 {
				t.Fatalf("the alternating reads wrote the store %d times", writes)
			}
		})
	}
}

// A session that ran here in a folder of this machine is placed by that folder, not by what a
// companion run elsewhere says.
func TestAFolderHerePlacesItsSessionBeforeACompanion(t *testing.T) {
	s := pluginService(t, 0, nil)
	resetLogIndex()
	repo := filepath.Join(os.Getenv("HOME"), "dev", "repo-a")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	system := `"system":[{"type":"text","text":"You are Claude Code."},{"type":"text","text":"# Environment\n - Primary working directory: ` + strings.ReplaceAll(repo, `\`, `\\`) + `\n"}],"messages":`
	sendIdentity(t, s, messages, strings.Replace(mainClaude, `"messages":`, system, 1), nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	companionRead(t, contractKey, "claude:same", projectHeaders("repo-b", "github.com/me/repo-b"))
	if info := sessionMeta("same"); info.Project != "repo-a" || info.Path != cleanPath(repo) || info.Repository != "" {
		t.Fatalf("a session in a folder here = %+v", info)
	}
}

// Without a band, a session its companion named and one it did not, in one folder of another
// device, are one project under the companion's name, the main repository's, in every report: not
// under the folder's name in some.
func TestACompanionsNameShowsInEveryReport(t *testing.T) {
	tempHome(t)
	resetNamed()
	t.Cleanup(resetNamed)
	request := func(id string) {
		raw, _ := json.Marshal(map[string]any{
			"system":   []map[string]string{{"type": "text", "text": "You are Claude Code."}, {"type": "text", "text": "# Environment\n - Primary working directory: /Users/me/app/web\n"}},
			"messages": []any{map[string]any{"role": "user", "content": "Fix the build"}},
			"tools":    make([]map[string]string, 3),
		})
		request, _ := json.Marshal(pluginapi.RequestInterceptRequest{
			SourceFormat: "claude", Body: raw, Metadata: map[string]any{"canonical_session_id": "claude:" + id},
			Headers: http.Header{"X-Claude-Code-Session-Id": {id}, "User-Agent": {"claude-cli/2.1.288 (external, cli)"}, "X-Forwarded-For": {"100.64.0.9"}},
		})
		if _, errHandle := handleMethod(pluginabi.MethodRequestInterceptAfter, request); errHandle != nil {
			t.Fatal(errHandle)
		}
	}
	watched, other := "7e0a1b2c-0000-4000-8000-000000000001", "7e0a1b2c-0000-4000-8000-000000000002"
	request(watched)
	request(other)
	noteCompanionSession(watched, projectHeaders("app", "github.com/me/app"), time.Now())
	infos := map[string]sessionInfo{watched: sessionMeta(watched), other: sessionMeta(other)}
	if infos[watched].Project != "app" || infos[other].Project != "web" || !infos[other].Remote {
		t.Fatalf("the sessions = %+v", infos)
	}
	for range 50 {
		refs := mergeProjects(infos, os.Getenv("HOME"))
		if refs[watched].Name != "app" || refs[other].Name != "app" {
			t.Fatalf("a report shows %+v", refs)
		}
	}
}

// A companion says a project's name and its remote, and nothing else is taken from it: no path, no
// title, no folder, no device. Where it reads from is not where the session runs.
func TestACompanionSaysOnlyAProjectName(t *testing.T) {
	s := pluginService(t, 0, nil)
	resetLogIndex()
	sendIdentity(t, s, messages, withFirstMessage(mainClaude, "Ship it"), nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	for _, project := range []string{"/Users/me/secret/app", `C:\work\app`, "app/sub", "..", "."} {
		companionRead(t, contractKey, "claude:same", projectHeaders(project, "file:///Users/me/app"))
		if info := sessionMeta("same"); info.Project != "" || info.Repository != "" {
			t.Fatalf("%q was taken as a project: %+v", project, info)
		}
	}
	more := projectHeaders("web\x07-app\u202e", "")
	for name, v := range map[string]string{"X-Band-Title": "A title", "X-Band-Cwd": "/Users/me/app", "X-Band-Root": "/Users/me/app",
		"X-Band-Repo": "github.com/me/other", "X-Forwarded-For": "100.64.0.9"} {
		more.Set(name, url.PathEscape(v))
	}
	companionRead(t, contractKey, "claude:same", more)
	info := sessionMeta("same")
	if info.Project != "web-app" || info.Title != "Ship it" || info.Path != "" || info.Repository != "" || info.Remote || info.Device != "" {
		t.Fatalf("after a companion said more = %+v", info)
	}
}

// What a session says of itself stays in its record: the usage log and the state hold no title,
// first request or project, and its record holds no path a companion gave.
func TestNoTitleOrProjectReachesTheLog(t *testing.T) {
	s := pluginService(t, 0, nil)
	resetLogIndex()
	sendIdentity(t, s, messages, withFirstMessage(mainClaude, "Private first line 7f3a"), nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	companionRead(t, contractKey, "claude:same", projectHeaders("private-project-9c1d", "github.com/me/private-repo-5e2b"))
	sessionDetail(t, "same")
	saveNamed(false)
	saveState(false)
	var record string
	err := filepath.WalkDir(kitDir(), func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		body, errRead := os.ReadFile(path)
		if errRead != nil {
			return errRead
		}
		if path == namedPath() || path == namedPath()+changesSuffix {
			record += string(body)
			return nil
		}
		for _, private := range []string{"Private first line", "private-project", "private-repo"} {
			if strings.Contains(string(body), private) {
				t.Errorf("%s holds %q", filepath.Base(path), private)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(record, "Private first line 7f3a") || !strings.Contains(record, "private-project-9c1d") {
		t.Fatalf("the session's record = %s", record)
	}
}

// A first request names its session by its opening line alone, without control or invisible
// characters, cut short.
func TestARequestTitleIsMinimal(t *testing.T) {
	long := strings.Repeat("word ", 40)
	for in, want := range map[string]string{
		"Fix\x07 the\x1b[31m tests\u200b\nsecond line": "Fix the[31m tests",
		long: strings.Repeat("word ", 11) + "word…",
	} {
		if got := requestTitle([]string{in}); got != want {
			t.Errorf("requestTitle(%q) = %q, want %q", in, got, want)
		}
	}
}
