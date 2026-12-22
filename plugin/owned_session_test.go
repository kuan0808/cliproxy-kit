package main

// Ticket 30 through the whole proxy: synthetic callers send native turns through the host's own
// handlers and executors, and read or command a session through the resource as a client would.
// Only the upstream is a stand-in.

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kuan0808/cliproxy-kit/plugin/core"
	cliproxysession "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/session"
	"github.com/tidwall/gjson"
)

const ownedPath = "/v0/resource/plugins/quota-pilot/session"

// ownedGet reads the session resource with key (none when ""), naming session and sending cmd
// when given, and checks that the answer carries no key, caller scope, account file or email.
func ownedGet(t *testing.T, s *contractService, key, session string, cmd any) (int, gjson.Result) {
	t.Helper()
	h := http.Header{}
	if key != "" {
		h.Set("Authorization", "Bearer "+key)
	}
	if session != "" {
		h.Set("X-Quota-Session", session)
	}
	if cmd != nil {
		raw, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		h.Set("X-Quota-Session-Command", url.PathEscape(string(raw)))
	}
	status, body := resourceGet(t, ownedPath, h, nil)
	secrets := []string{contractKey, secondContractKey, cliproxysession.CallerScope(contractKey),
		cliproxysession.CallerScope(secondContractKey), "@", "sk-"}
	for id := range s.names {
		secrets = append(secrets, id)
	}
	for i, secret := range secrets {
		if strings.Contains(string(body), secret) {
			t.Fatalf("the session resource answered a key, scope, account file or email (secret %d)", i)
		}
	}
	return status, gjson.ParseBytes(body)
}

// switchTo is a switch command to the account named, by its id in the document.
func switchTo(s *contractService, id, name string, generation uint64) core.OwnedCommand {
	return core.OwnedCommand{CommandID: id, Action: "switch", Account: opaqueOf(s.id(name)), Generation: &generation}
}

// serverError fails an attempt without saying anything of the account's quota.
func serverError(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusInternalServerError)
}

// opaqueOf is an account's id as the band and the document show it.
func opaqueOf(authID string) string {
	sum := sha256.Sum256([]byte(authID))
	return hex.EncodeToString(sum[:8])
}

// Only the principal of a correlated main success reads its session: exactly that one row, masked,
// with its generation. Another accepted key, a guessed id, a child, an unknown key and the caller
// scope offered as a key get the pool alone, or nothing.
func TestOnlyTheVerifiedOwnerReadsItsSession(t *testing.T) {
	s := pluginService(t, 0, nil)
	owner := nativeHeaders(messages, contractKey)
	sendIdentity(t, s, messages, mainClaude, owner, false)
	s.servedBy(t, 1)
	sendIdentity(t, s, responses, mainCodex, nativeHeaders(responses, contractKey), false)
	s.servedBy(t, 2)
	acceptKey(secondContractKey)

	status, doc := ownedGet(t, s, contractKey, "claude:same", nil)
	if status != http.StatusOK || doc.Get("schema_version").Int() != 1 || doc.Get("reason").Exists() ||
		doc.Get("session.id").Str != "claude:same" || doc.Get("session.auth_id").Str == "" || !doc.Get("session.generation").Exists() ||
		!doc.Get("pool.claude.credentials.0.windows").Exists() || doc.Get("session.extra_usage").Exists() || doc.Get("session.fallback").Exists() {
		t.Fatalf("the owner's read = %d %s", status, doc.Raw)
	}
	if strings.Contains(doc.Raw, "codex:same") || doc.Get("sessions").Exists() {
		t.Fatalf("the read carries another session: %s", doc.Raw)
	}
	if _, doc := ownedGet(t, s, contractKey, "codex:same", nil); doc.Get("session.id").Str != "codex:same" || doc.Get("session.provider").Str != "codex" {
		t.Fatalf("the owner's Codex thread = %s", doc.Raw)
	}
	for _, c := range []struct{ key, session, reason string }{
		{secondContractKey, "claude:same", core.OwnedNotOwned},
		{secondContractKey, "claude:nobody", core.OwnedNotOwned},
		{contractKey, "", core.OwnedNoSession},
		{contractKey, "same", core.OwnedNoSession}, // the band's raw id: no guess at its protocol
		{contractKey, "claude:same:agent:x", core.OwnedNoSession},
		{contractKey, "pck:same", core.OwnedNoSession},
		{contractKey, "gemini:same", core.OwnedNoSession}, // a Google session has no control to read
		{contractKey, "claude:other", core.OwnedNotOwned},
	} {
		status, doc := ownedGet(t, s, c.key, c.session, nil)
		if status != http.StatusOK || doc.Get("reason").Str != c.reason || doc.Get("session").Type != gjson.Null ||
			!doc.Get("pool.claude").Exists() {
			t.Fatalf("%q as another or an unnamed session = %d %s", c.session, status, doc.Raw)
		}
	}
	for _, key := range []string{"", "never-accepted", cliproxysession.CallerScope(contractKey)} {
		if status, doc := ownedGet(t, s, key, "claude:same", nil); status != http.StatusUnauthorized || doc.Get("session").Exists() {
			t.Fatalf("key %q = %d %s", key, status, doc.Raw)
		}
	}
}

// Ownership comes from a successful main turn alone: a failed first turn, a side request, a child,
// a cache key and conflicting thread signals give none, and neither does the session header a
// client sends with a read.
func TestNoRightBeforeAVerifiedMainSuccess(t *testing.T) {
	s := pluginService(t, 0, map[string][]upstreamReply{"A": {serverError}})
	s.scheduler.answer = s.declineWithoutA
	owner := nativeHeaders(messages, contractKey)
	if postIdentity(t.Context(), s.url+messages, mainClaude, owner) == nil {
		t.Fatal("the first turn did not fail")
	}
	if !s.records(t, 1)[0].Failed {
		t.Fatal("the first turn did not fail")
	}
	if _, doc := ownedGet(t, s, contractKey, "claude:same", nil); doc.Get("reason").Str != core.OwnedNotOwned {
		t.Fatalf("a failed first turn gave a right: %s", doc.Raw)
	}
	s.scheduler.answer = s.pickA // A cools down after its failure; the rest of the test runs on B
	side := `{"model":"` + contractModel + `","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"title"}]}`
	sendIdentity(t, s, messages, side, owner, false)
	s.servedBy(t, 2)
	if _, doc := ownedGet(t, s, contractKey, "claude:same", nil); doc.Get("reason").Str != core.OwnedUnverified {
		t.Fatalf("a side request verified the session: %s", doc.Raw)
	}
	cacheOnly := http.Header{"Authorization": {"Bearer " + contractKey}}
	sendIdentity(t, s, responses, mainCodex, cacheOnly, false)
	s.servedBy(t, 3)
	conflict := nativeHeaders(responses, contractKey)
	conflict.Set("Thread-Id", "elsewhere")
	sendIdentity(t, s, responses, mainCodex, conflict, false)
	s.servedBy(t, 4)
	for _, session := range []string{"codex:same", "codex:elsewhere"} {
		if _, doc := ownedGet(t, s, contractKey, session, nil); doc.Get("session").Type != gjson.Null {
			t.Fatalf("a cache key or conflicting thread gave %s: %s", session, doc.Raw)
		}
	}
	sendIdentity(t, s, messages, mainClaude, owner, false)
	s.servedBy(t, 5)
	if _, doc := ownedGet(t, s, contractKey, "claude:same", nil); doc.Get("session.id").Str != "claude:same" {
		t.Fatalf("the main success gave no right: %s", doc.Raw)
	}
}

// One key is one principal, whoever sends it. Another key served under the same session makes it
// ambiguous, and then nobody reads or commands it.
func TestASessionServedUnderTwoKeysIsNobodys(t *testing.T) {
	s := pluginService(t, 0, nil)
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	shared := nativeHeaders(messages, contractKey)
	shared.Set("X-Forwarded-For", "192.0.2.7")
	sendIdentity(t, s, messages, mainClaude, shared, false)
	s.servedBy(t, 2)
	_, doc := ownedGet(t, s, contractKey, "claude:same", nil)
	if doc.Get("session.id").Str != "claude:same" {
		t.Fatalf("a shared key lost its own session: %s", doc.Raw)
	}
	generation := uint64(doc.Get("session.generation").Uint())
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, secondContractKey), false)
	s.servedBy(t, 3)
	for i, key := range []string{contractKey, secondContractKey} {
		_, doc := ownedGet(t, s, key, "claude:same", switchTo(s, "after", "B", generation))
		if doc.Get("session").Type != gjson.Null || doc.Get("ack.status").Str != "rejected" {
			t.Fatalf("key %d read or commanded an ambiguous session: %s", i, doc.Raw)
		}
	}
	if _, doc := ownedGet(t, s, contractKey, "claude:same", nil); doc.Get("reason").Str != core.OwnedAmbiguous {
		t.Fatalf("the owner = %s", doc.Raw)
	}
}

// The owner's switch is checked against the generation it read, answers the same acknowledgement
// however often it is sent, and moves the session's next turn. A stale, reused, other-key or
// cross-provider command changes nothing.
func TestTheOwnersSwitchIsIdempotentAndGenerationChecked(t *testing.T) {
	s := pluginService(t, 0, nil)
	s.scheduler.answer = pluginPick
	owner := nativeHeaders(messages, contractKey)
	sendIdentity(t, s, messages, mainClaude, owner, false)
	first := s.servedBy(t, 1)
	to := "B"
	if first == "B" {
		to = "C"
	}
	acceptKey(secondContractKey)
	_, doc := ownedGet(t, s, contractKey, "claude:same", nil)
	generation := uint64(doc.Get("session.generation").Uint())

	if _, doc := ownedGet(t, s, secondContractKey, "claude:same", switchTo(s, "other", to, generation)); doc.Get("ack.status").Str != "rejected" || doc.Get("ack.reason").Str != core.OwnedNotOwned {
		t.Fatalf("another key's command = %s", doc.Raw)
	}
	wrongBoot := switchTo(s, "restart", to, generation)
	wrongBoot.BootID, wrongBoot.Session = "previous", "claude:same"
	stale := generation + 1
	for _, c := range []struct {
		cmd    core.OwnedCommand
		reason string
	}{
		{wrongBoot, core.OwnedStale},
		{switchTo(s, "stale", to, stale), core.OwnedStale},
		{switchTo(s, "codex", "X", generation), core.OwnedOtherSide},
		{core.OwnedCommand{CommandID: "nobody", Action: "switch", Account: "0000000000000000", Generation: &generation}, core.OwnedNoAccount},
		{core.OwnedCommand{CommandID: "route", Action: "route", Account: opaqueOf(s.id(to)), Generation: &generation}, core.OwnedAction},
		{core.OwnedCommand{CommandID: "no-generation", Action: "switch", Account: opaqueOf(s.id(to))}, core.OwnedInvalid},
	} {
		_, doc := ownedGet(t, s, contractKey, "claude:same", c.cmd)
		if doc.Get("ack.status").Str != "rejected" || doc.Get("ack.reason").Str != c.reason || doc.Get("session.generation").Uint() != generation {
			t.Fatalf("%s = %s", c.cmd.CommandID, doc.Raw)
		}
	}
	cmd := switchTo(s, "move", to, generation)
	_, doc = ownedGet(t, s, contractKey, "claude:same", cmd)
	if doc.Get("ack.status").Str != "applied" || doc.Get("ack.generation").Uint() != generation+1 ||
		doc.Get("session.generation").Uint() != generation+1 || doc.Get("session.auth_id").Str != cmd.Account {
		t.Fatalf("the owner's switch = %s", doc.Raw)
	}
	ack := doc.Get("ack").Raw
	_, again := ownedGet(t, s, contractKey, "claude:same", cmd)
	if again.Get("ack").Raw != ack || again.Get("session.generation").Uint() != generation+1 {
		t.Fatalf("the same command again = %s, first %s", again.Raw, ack)
	}
	reused := switchTo(s, "move", first, generation+1)
	if _, doc := ownedGet(t, s, contractKey, "claude:same", reused); doc.Get("ack.reason").Str != core.OwnedReused || doc.Get("session.auth_id").Str != cmd.Account {
		t.Fatalf("a reused command id = %s", doc.Raw)
	}
	sendIdentity(t, s, messages, mainClaude, owner, false)
	if got := s.servedBy(t, 2); got != to {
		t.Fatalf("the next turn ran on %s, not %s", got, to)
	}
}

// A resource request reaches the resources alone: a resource path named like a management route,
// or the session resource under the management prefix, gets nothing.
func TestResourcePathsNeverReachManagement(t *testing.T) {
	withPoolHost(t, func(t *testing.T, h *poolHost) {
		acceptKey("sk-made-up")
		state.UpdateInventory([]core.CredInfo{{ID: "claude-made-up-owned.json", Provider: "claude", Email: "ada@example.com"}})
		auth := http.Header{"Authorization": {"Bearer sk-made-up"}}
		for _, name := range []string{"usage", "usage/session", "timeline", "selectors", "snapshot", "refresh", "schema",
			"session/x", "band/usage", "x/session"} {
			path := "/v0/resource/plugins/quota-pilot/" + name
			if status, body := resourceGet(t, path, auth, url.Values{"id": {"same"}}); status != http.StatusNotFound || strings.Contains(string(body), "example.com") {
				t.Fatalf("%s = %d %s", path, status, body)
			}
		}
		for _, path := range []string{"/v0/management/quota-pilot/session", "/v0/management/quota-pilot/band",
			"/v0/management/quota-pilot/pool", "/band", "/session", "/plugins/quota-pilot/band"} {
			if status, _ := resourceGet(t, path, auth, nil); status != http.StatusNotFound {
				t.Fatalf("%s = %d", path, status)
			}
		}
	})
}

// quota-pool --session, as a client runs it, after a turn the proxy really served: the owner gets
// its session, another accepted key the pool alone, and a proxy without the resource an error,
// with no other path asked.
func TestQuotaPoolReadsOnlyItsOwnSession(t *testing.T) {
	for _, tool := range []string{"bash", "curl"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " is not installed")
		}
	}
	s := pluginService(t, 0, nil)
	sendIdentity(t, s, messages, mainClaude, nativeHeaders(messages, contractKey), false)
	s.servedBy(t, 1)
	acceptKey(secondContractKey)
	proxy := &cliProxy{}
	server := httptest.NewServer(proxy)
	defer server.Close()

	exit, out, errOut := quotaPool(t, server.URL, contractKey, "--session", "claude:same")
	if doc := gjson.Parse(out); exit != 0 || doc.Get("session.id").Str != "claude:same" || !doc.Get("pool.claude").Exists() {
		t.Fatalf("the owner = %d %s %s", exit, out, errOut)
	}
	exit, out, errOut = quotaPool(t, server.URL, secondContractKey, "--session", "claude:same")
	if doc := gjson.Parse(out); exit != 0 || doc.Get("session").Type != gjson.Null || doc.Get("reason").Str != core.OwnedNotOwned {
		t.Fatalf("another key = %d %s %s", exit, out, errOut)
	}
	proxy.mu.Lock()
	proxy.paths, proxy.drop = nil, func(path string) (int, []byte, bool) {
		return http.StatusNotFound, []byte(`{"error":"not found"}`), strings.HasSuffix(path, "/session")
	}
	proxy.mu.Unlock()
	exit, out, errOut = quotaPool(t, server.URL, contractKey, "--session", "claude:same")
	if exit != 3 || !strings.Contains(out, `"SESSION_NOT_SUPPORTED"`) || strings.Join(proxy.paths, ",") != ownedPath {
		t.Fatalf("missing endpoint = %d %s %s, asked %v", exit, out, errOut, proxy.paths)
	}
}

// quotaSession is the quota-session command as the owner runs it, in the locale named.
func quotaSession(t *testing.T, url, locale string, args ...string) *exec.Cmd {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "python3", append([]string{filepath.Join("..", "scripts", "quota-session.py")}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir(), "LC_ALL=" + locale, "PYTHONIOENCODING=utf-8",
		"QUOTA_POOL_URL=" + url, "QUOTA_POOL_KEY=" + contractKey}
	return cmd
}

// codexFooter is what Codex's footer shows for a thread and the model Codex shows it on: it asks
// about once a second, and the first answers can say only that the reading is on its way, so it asks
// until done accepts one.
func codexFooter(t *testing.T, url, locale, thread, model string, done func(string) bool) string {
	t.Helper()
	cmd := quotaSession(t, url, locale, "statusline")
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		in.Close()
		_ = cmd.Wait()
	}()
	lines, shown := bufio.NewScanner(out), ""
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if _, err := in.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"ui://quota-pilot/statusline",` +
			`"_meta":{"com.openai/codex-statusline-state":{"thread":{"id":"` + thread + `","model":{"id":"` + model + `"}}}}}}` + "\n")); err != nil {
			t.Fatal(err)
		}
		if !lines.Scan() {
			t.Fatalf("the status line ended: %v", lines.Err())
		}
		var text strings.Builder
		var leaves func(gjson.Result)
		leaves = func(node gjson.Result) {
			if node.Type == gjson.String {
				text.WriteString(node.Str)
			}
			for _, child := range node.Get("children").Array() {
				leaves(child)
			}
		}
		leaves(gjson.Parse(gjson.Get(lines.Text(), "result.contents.0.text").Str))
		if shown = text.String(); done(shown) {
			break
		}
	}
	return shown
}

// The Codex footer and quota-session show the account that answered a thread's main turn, whether
// the model takes tools or not and over HTTP and WebSocket alike. They never tell a reader to wait
// for a reply that came: a read cannot tell a thread without a reply from one whose reply links
// nothing, so both say the same true words.
func TestAReplyThatCannotBeLinkedIsNotAwaited(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	captured := func(transport, model, name string) *codexRequest {
		r := capturedRequest(t, "0.179.0", transport, model, name)
		return &r
	}
	for _, c := range []struct {
		name    string
		request *codexRequest
		linked  bool
	}{
		{name: "no reply"},
		{name: "no source", request: captured("http", "gpt-6-astra", "no thread source")},
		{name: "no source over WebSocket", request: captured("ws", "gpt-6-astra", "no thread source")},
		{name: "a model with tools", request: captured("http", "gpt-5.5", "first turn"), linked: true},
		{name: "a model without", request: captured("http", "gpt-6-astra", "first turn"), linked: true},
		{name: "WebSocket", request: captured("ws", "gpt-6-astra", "first turn"), linked: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := pluginService(t, 0, nil)
			acceptKey(contractKey)
			thread, model := "same", contractCodexModel
			if r := c.request; r != nil {
				thread, model = r.header().Get("Thread-Id"), gjson.GetBytes(r.Body, "model").Str
				serveCodexModels(s, "X", model)
				if h := r.header(); r.Transport == "ws" {
					dialCodex(t, s, h, contractKey).send(t, r.Body)
				} else {
					h.Set("Authorization", "Bearer "+contractKey)
					sendIdentity(t, s, responses, string(r.Body), h, false)
				}
				s.servedBy(t, 1)
			}
			server := httptest.NewServer(&cliProxy{})
			defer server.Close()
			for locale, said := range map[string]string{"en_US.UTF-8": "No linked reply yet", "zh_TW.UTF-8": "尚無已連結的回覆"} {
				raw, err := quotaSession(t, server.URL, locale, "show", "--session", "codex:"+thread).Output()
				show := strings.TrimSpace(string(raw))
				if err != nil {
					t.Fatalf("%s show: %v", locale, err)
				}
				if !c.linked {
					if show != said {
						t.Errorf("%s show = %q, want %q", locale, show, said)
					}
					if got := codexFooter(t, server.URL, locale, thread, model, func(got string) bool { return strings.Contains(got, said) }); got != "Quota Pilot  "+said {
						t.Errorf("%s footer = %q, want %q", locale, got, said)
					}
					continue
				}
				account, rest, _ := strings.Cut(show, " · ")
				if account == "" || !strings.HasPrefix(rest, model) || strings.Contains(show, said) {
					t.Fatalf("%s show of a linked thread = %q", locale, show)
				}
				want := "Quota Pilot  " + account + "  " + model
				if got := codexFooter(t, server.URL, locale, thread, model, func(got string) bool { return strings.HasPrefix(got, want) }); !strings.HasPrefix(got, want) {
					t.Errorf("%s footer of a linked thread = %q, want %q", locale, got, want)
				}
			}
		})
	}
}
