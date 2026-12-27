# Native request identity at model routing

An authenticated request can identify a caller and a candidate session before the pick.
A header alone cannot prove who received a reply. Every execution on a reused Codex WebSocket has
the same trace, so there a reply is joined by the [pick it ran on](#over-websocket) instead. Keep
personal controls unavailable without such a join.

This is an assessment for [ADR-0017](adr/0017-client-companions-and-session-ownership.md).
[ADR-0020](adr/0020-codex-says-which-request-is-a-main-turn.md) decides what proves a Codex main turn.
The plugin now acts on it as [the route principal](#route-principal) describes. [Session reads and switches](architecture.md#the-owned-session) require a verified owner.

## Reproduce the observations

Run this block from the repository root with Go and a C compiler. With `GOPROXY=off`, the
Go module cache must already contain all five CLIProxyAPI versions and their dependencies,
including those needed by `go mod tidy`. The block keeps the existing Go caches, uses
temporary homes and changes only scratch copies of `go.mod` and `go.sum`.

As in [CI](../.github/workflows/ci.yml), build the plugin once against the pinned v8.0.69.
The identity tests compile against each SDK. Each continuation test host loads the same
plugin through `QUOTA_PILOT_LIBRARY`.

```sh
(
  set -eu
  export GOPROXY=off GOWORK=off
  export GOMODCACHE="$(go env GOMODCACHE)" GOCACHE="$(go env GOCACHE)"
  scratch=$(mktemp -d "$PWD/.route-identity.XXXXXXXX")
  trap 'rm -r "$scratch"' EXIT
  export QUOTA_PILOT_LIBRARY="$scratch/quota-pilot.so"
  sdk=github.com/router-for-me/CLIProxyAPI/v8
  for version in v8.0.69 v8.0.66 v8.0.67 v8.0.68 v8.1.23; do
    cp -R plugin "$scratch/$version"
    export HOME="$scratch/home-$version"
    mkdir "$HOME"
    (
      cd "$scratch/$version"
      if [ "$version" = v8.0.69 ]; then
        go build -buildmode=c-shared -o "$QUOTA_PILOT_LIBRARY" .
      else
        go mod edit -require="$sdk@$version"
        go mod tidy
      fi
      test "$(go list -m -f '{{.Version}}' "$sdk")" = "$version"
      go test -count=1 -v -run 'TestNativeRouteIdentity|TestOnlyAnAuthenticatedFirstTurn|TestAFirstMainTurn|TestACodexFirstMainTurn|TestAPickCarries|TestASecondCaller|TestP2|TestP3|TestASelector|TestRequestFacts|TestAnAutomaticPayerRule|TestWhereNoRule|TestAnUnauthenticatedTurn|TestOnlyTheVerifiedOwner|TestNoRightBefore|TestASessionServedUnderTwoKeys|TestTheOwnersSwitch|TestCodexSays|TestAnUnprovenCodex|TestAWebSocketFrame|TestOnlyAMainTurnGives|TestASwitchTakes|TestAReplacementTakes|TestACompactFollows|TestALongThreadCompacts|TestATurnLeaves|TestATurnWithNowhere|TestATurnThatFinds|TestAStoppedCodex' .
      go test -count=1 -v -run 'Continuation|Thread' ./hostcontract
    )
  done
)
```

[The host tests](../plugin/route_identity_test.go) use the [in-process service](../plugin/contract_service_test.go)
with synthetic client keys, native access middleware, real SDK handlers and executors, test plugin
callbacks and a loopback upstream. The missing-scope control calls the handlers directly with
stub executors and no access middleware. The replacement cases script a same-provider
model response from the router. They exercise attribution without
testing exhaustion, fit or the choice of replacement.
[The owned-session tests](../plugin/owned_session_test.go) read and command a session
through the plugin's resource on the same service.
[The Codex request tests](../plugin/codex_requests_test.go) and
[the socket tests](../plugin/codex_socket_test.go) replay
[requests captured from Codex](#what-codex-says-of-a-request) on it.

### Observed host fields

| Host SDK | Route and before-auth hook | Pick and after-auth hook | Successful usage |
| --- | --- | --- | --- |
| 8.0.66, support floor | Caller scope, format, path, headers and body. No canonical ID yet. | Scope, canonical ID and parent when present. No pick request or trace IDs. | Native principal, session, parent, account, provider, model, alias and trace. |
| 8.0.69, build dependency | Same | Same | Same |
| 8.1.23 | Same | Same, plus optional pick request and trace IDs. | Same |

1. At route time read `caller_scope` from host metadata. The SDK's
   `session.ExtractSessionInfo` can read the native signals then. Its precedence can hide a
   conflict. Compare the independent fields before treating the result as a main turn.
2. The router receives the requested model but neither execution ID nor trace ID. Reconcile
   the scope, native signals, purpose and requested substitution at interception. Both intercepts
   share a request ID and a trace. The pick supplies the canonical ID. Neither optional pick ID
   participates in the comparison.
3. The usage record has its own request ID. Its trace matches interception. The tests derive
   `session.CallerScope` transiently from the accepted native principal and discard the raw value.
   The band's client hash has a different meaning. Compare the usage scope and root,
   requested alias and served model against the same execution. Neither time nor arrival order
   proves a match.
4. On all three the after-auth hook also gets `selection_id`, the id of the pick it follows, and the
   usage record names the same one. Only the socket join below reads it.

### Qualification matrix

The three SDK versions in the table above gave the following results. **Candidate** means
the scripted main turn has enough identity evidence for a provisional local choice. It grants
no private access. **Withhold** means the fixture permits no new route, inherited choice, owner
or alias. These are test expectations for later work. The ordinary requests in the harness
still reach the fake upstream so their resulting identities can be compared.

| Native input | Observed identity and service evidence | Design outcome |
| --- | --- | --- |
| Claude Messages HTTP, session header `same`, tools, no child or conflict | `claude:same`. Fable requested, Opus served in the scripted replacement. | Candidate, including the first turn. |
| Claude title without tools, agent, or conflicting `metadata.user_id` session | The title and conflict still yield `claude:same`. The agent gets `claude:same:agent:child` with parent `claude:same`. | Withhold. Root equality misses the title and conflict. |
| Codex Responses HTTP, agreeing `Session-Id`, `Thread-Id` and `prompt_cache_key`, tools | `codex:same`. Astra requested, Sol served in the scripted replacement. | Candidate, including the first turn. |
| Codex Responses without `tools` whose turn metadata proves a main turn | `codex:same`, as the row above. | Candidate, including the first turn. |
| Codex review or unknown purpose | Same ID as main. Review sets the extractor's subagent flag. | Withhold even on success. |
| Codex compact | Same ID as main. It uses `/v1/responses/compact`, or `/v1/responses` with the kind `compaction`. | Withhold even on success. It follows only [the route its thread already has](#route-principal). |
| Two Codex children and a fork | Children have distinct IDs with parent `codex:same`. The fork names `codex:old` as parent. | Withhold. Grouping usage under a parent cannot authorize a child or the parent. |
| Cache only, cache override, conflicting turn metadata or mixed protocols | Cache alone gives `pck:same`. A differing session can become the thread's parent. A conflicting cache or turn thread can be ignored. A Claude header can win on Responses. | Withhold. Never guess an alias from a cache key or a reported thread. |
| Two Codex creates on one downstream WebSocket, without turn metadata of their own | Both reach the hooks with the upgrade header, same session, scope and trace. Each gets distinct intercept and usage IDs. | Withhold. A connection's trace and headers cannot say what a frame is. |
| A Codex create whose own turn metadata proves a main turn, on a WebSocket | The same, and the metadata arrives in the frame. Its pick's `selection_id` is in the usage record. | Candidate, including the first turn. |
| No accepted principal, raw authorization and session headers still present | Both native HTTP handlers extract the session. Scope is empty at routing, before auth and at the pick. No usage record is checked. | Withhold. |
| Two callers with the same thread, first answer held until the second succeeds | Same canonical ID, different scopes. Reusing the first key gives its original scope and a new HTTP trace. | Keep the callers separate. A shared key identifies one principal, never a particular human or their intent. |

### Support floor control

The [Claude continuation tests](../plugin/hostcontract/thread_test.go) in the
[version loop](#reproduce-the-observations) separate default retry behavior from handling
a turn that actually failed. Versions 8.0.67 and 8.0.68 bracket the change in retry behavior.

* With default retries, 8.0.66 and 8.0.67 tried a second account after a scripted 529.
  The second account answered with HTTP 200 and became the session binding. On 8.0.68,
  8.0.69 and 8.1.23 the host pinned the continuation to the original account and returned
  its 529 after one attempt.
* To exercise a failed turn on 8.0.66 and 8.0.67, the fixture sets `max-retry-credentials`
  to 1 for that turn alone. Newer hosts keep their defaults. The bound, child and
  other-session cases all require a single attempt, rejection of the affected continuation
  before any further upstream attempt, and successful replay without the thread.

An upstream account binding does not establish the caller's identity. Continuations remain
unqualified for new personal controls.

## What Codex says of a request

Codex sends almost everything on `/v1/responses` under the thread's own id: turns, compaction, title
requests, memory extraction. Tools do not tell them apart. For the models its catalog marks
`use_responses_lite`, every gpt-6 and gpt-5.6 model today, no request carries a top-level `tools`
field; for the others a compact and a title request carry all of them.

What tells them apart is Codex's turn metadata, one JSON object it sends with every request, as the
`X-Codex-Turn-Metadata` header and again as `client_metadata["x-codex-turn-metadata"]` in the body:

| Request | `request_kind` | `thread_source` | Also |
| --- | --- | --- | --- |
| Main turn: first, after a tool result, later, after a model change, in `exec` and `exec resume` | `turn` | `user` | |
| Prewarm of a WebSocket | `prewarm` | `user` | `generate: false` |
| Compact, by hand or automatic | `compaction` | `user` | |
| Review, sub-agent | `turn` | `subagent` | `subagent_kind`, `parent_thread_id` |
| Fork | `turn` | `user` | `forked_from_thread_id` |
| Side chat (`/side`) | `turn` | `tui_side_chat` | `forked_from_thread_id` |
| Title | `turn` | `thread_title` | |
| Memory extraction, under the main thread's own ids | `memory` | `memory_consolidation` | |
| Memory consolidation | `turn` | `memory_consolidation` | |
| A thread its client opened without naming a source | `turn` | absent | |

Captured on 2026-12-23 from Codex 0.177.3 and 0.179.0, its terminal, `exec` and app server, against
a loopback stand-in, over HTTP and WebSocket. The two versions agree in every row. The
[captured requests](../plugin/testdata/codex-requests.jsonl), without their text, are the tests'
fixtures. Codex writes these keys itself: it drops them from the metadata a client of its app server
adds to a turn (`RESERVED_METADATA_KEYS` in its `core/src/responses_metadata.rs`).

A Codex request is a main turn when that metadata says `turn` and `user` and names the same thread
and session as the request's own headers, with no parent, sub-agent or fork. Every copy present must
be readable and agree, and the cache key must name the thread too. Any other kind or source names the
request's purpose. A compact is held to the same ids, so one of a sub-agent, a fork or a side chat is
never read as its parent's; on `/v1/responses/compact` the path says what it is, and the cache key may
be absent. A request that leaves out its kind, source, thread or session is not proven. Over
HTTP it is then a main turn only if it offers tools and nothing it says speaks against it, the rule
for a Codex that sends no metadata; otherwise it is withheld.

### Over WebSocket

The host hands every frame to the router and the interceptors by itself, with the connection's
headers. Those were written when the socket opened, on a prewarm, and never change, so only the copy
in the frame says what the frame is. Without one a frame is withheld as `socket`.

All frames of a connection share one trace. A frame's reply is joined by its pick: the before-auth
and after-auth hooks share the frame's request id, the after-auth hook names the pick's
`selection_id`, and the usage record names it again. With `upstream.codex.response-steering` on (off
by default) the host runs the later turns of a stream under the first one's request id and pick, so a
request id seen on a second frame proves nothing and both are withheld.

An account the host reaches over WebSocket (`websockets: true` on it, off by default) keeps the
client's socket: later picks offer that account alone. So after its owner switches the thread's
account, the router names the provider, with the model unchanged, for the thread's main turns and for
its verified owner's [compacts](#compacts) that follow no route, until the new account has answered
either, and the host offers every account again. It does the same while the account that last served
the thread is [not in use](architecture.md#the-accounts-a-pick-may-use), or is used up while the ones that
are off take over. Any other request leaves the socket where it is. The
host closes the socket with code 1012 when the request continues one it holds, and Codex sends it whole
on a new socket without telling the reader. A request on a replacement does the same each time, because
its route always names the provider.

A compact ties the socket too, on every account, however the host reaches it. Its reply carries a
`compaction` item, and while the turns after it ask for the same model by the same route, the host
offers them the account that ran it alone. Naming the provider does not free a thread on a
replacement, because its route named the same one for the compact. So the plugin keeps the account of
the last compact of each connection. It answers a main turn of the thread's verified owner 503, before
any account is picked, when the turn should run on another account:

- the thread is bound to another account that can take the turn, as after its owner's switch;
- its own account is disabled, resting, used up for the model, failed the thread since it last
  answered it, or turned a request for the model away since it was last offered, and another account
  is known to be ready; or
- its own account is [not in use](architecture.md#the-accounts-a-pick-may-use), or is used up while the
  accounts that are off take over, whether another is known to be ready or not.

An idle move or a better rank is no reason, and a turn that is stopped anyway keeps its own reason. The
host passes on no status: it closes the socket, and Codex sends the turn whole on a new one, which is
tied to nothing. This happens at most once for each connection. The 503 counts against no account,
writes nothing to the log and leaves the binding as it was, so a switch still counts as served only
when the new account answers. No other request is answered so. A compact held to the account its
owner left runs there and leaves the switch in place for the next main turn.

The memory is lost when the plugin restarts, and a connection with no frame for 24 hours is forgotten.
When the plugin learns that the account is used up only from that turn's own refusal, that turn fails,
and the next one goes to the other account.

## Route principal

[`identityOf`](../plugin/identity.go) reads each request at routing and again before auth:
the caller scope, protocol, canonical root and purpose. The purpose is `main`, `child`, `fork`,
`review`, `side`, `compact` or `unknown`. Anything other than a qualified main turn also gets a
bounded reason. For a child, fork, review, side or compact request it is the purpose's name.
Otherwise it is `no_scope`, `no_session`, `unknown_format`, `socket`, `conflict` or `no_tools`.
A request from another caller than the session's principal gets `caller_mismatch`.
Of these, `socket` is a WebSocket frame that does not prove what it is and `no_tools` an HTTP request
that neither proves it nor offers tools.
Only the **Candidate** rows of the matrix give a qualified main turn. On Claude Messages,
Claude Code's session header names the session and must agree with the other session signals.
It proves nothing by itself: ownership comes from the caller scope. Codex Responses needs no
Claude header. No client ownership claim is needed, and a pick's id only [over WebSocket](#over-websocket).

* **Principal.** A session's principal is the caller scope of a correlated main success. The
  successful usage record must join a qualified main intercept by trace, or by pick
  [over WebSocket](#over-websocket), with the same scope, root and generation, under the key that
  owns the session. The plugin derives that scope from the accepted native key and keeps it in
  memory only. It never writes or shows it.
* **Standing routes.** A route belongs to the session's principal. Before one is verified, a
  route belongs to the caller whose request started it. Another accepted caller sending the same
  session id gets the model it asked for. Its decision carries the reason `caller_mismatch`, and
  interception neither redirects nor stops its request.
* **Local automatic replacement.** A qualified main turn gets a provisional
  choice for that caller alone. It is keyed by caller scope, protocol, root, requested model and
  the session's generation. It needs no earlier success. A thread continuation on it is replayed
  without the thread. The choice becomes the session's route only once a turn it served succeeds
  under the same caller, root, purpose and generation. Otherwise it expires after 15 minutes.
  Any other request gets the model it asked for. On a Codex session the committed route serves
  its main turns and its [compacts](#compacts): a side, review or child request, or one that proves
  nothing, goes on the ordinary host path, and interception does not stop it. A Codex main turn the
  route cannot send is stopped with the routed model and the reason. Codex has no band, so the
  explanation points to a new session, which the route does not follow. Over WebSocket the host
  passes on the status alone (`Bad Request`); the thread's owner reads `Route paused` in the footer
  and `quota-session`.
  The policy's [replacement orders](architecture.md#replacement-orders) decide what it runs.

A [low-quota reminder](architecture.md#low-quota-reminders) requires the same verified owner. A personal action needs a verified successful owner: the
[owned session](architecture.md#the-owned-session) reads one session and switches its account
only for its principal, and only while no other caller was served under it. Use and Back keep
their owner and session checks.

### Compacts

A Codex compact follows the route its thread already has, over HTTP and WebSocket alike. The thread
must have a verified principal, the compact must come from that same caller, and a main turn asking
for the same model would have to keep the route now. A provisional choice is not a route yet.

A compact only reads the route. It never starts, reviews, renews or ends one, writes no route note,
and its success verifies nobody. Where the route cannot run it (suspended, no account, too long for
the replacement, context size unknown) or does not apply to it, it goes on the ordinary host path to
the model it asked for, and is not stopped. There it takes its owner's account switch as a main turn
does ([Over WebSocket](#over-websocket)). As for a main turn, one already sent to the replacement
is stopped if the route changes before dispatch.

A compact is measured by its own rule. When the size of the thread's last reply is known, the compact
needs that size and 13,600 tokens for the summary, whatever its body weighs. When it is not known, as
right after another compact, the estimate of an ordinary turn applies: a third of the body's bytes and
32,000 tokens for the answer. The window is the one [`context_lengths`](configuration.md#policy) gives
the replacement, else its family's. Codex fills at most 95% of a model's window, so on 272,000 tokens
a compact runs up to 258,400.

On such a replacement an ordinary turn is stopped above 240,000 tokens and Codex compacts by itself
only from 244,800 (90%). A thread between the two is stopped first and continues after `/compact` by
hand, and the note says `compact first`. It says so only where the compact would fit. A conversation
longer than the window cannot be compacted on the replacement: raise `context_lengths` for a larger
model, or wait for the quota.

A compact reads the conversation it replaces, so its usage is not kept as the thread's size. The size
is unknown until the next main turn is answered, and that turn is measured by its body.

### Proof gate for extra usage

| Proof | Result | Test |
| --- | --- | --- |
| P2: each pick joins exactly one intercept record and its mode | Pass on 8.1.23, through the pick's optional request ID, root and model. Fail on 8.0.66 to 8.0.69, whose picks carry no request ID. | [`TestP2EveryPickJoinsItsOwnInterceptRecord`, `TestP2NoJoinWithoutOneLiveRecord`](../plugin/proof_gate_test.go) |
| P3: a selector bound to exactly one verified caller | Pass on 8.0.66, 8.0.69 and 8.1.23 | [`TestP3ASelectorFollowsOneVerifiedPrincipal`](../plugin/proof_gate_test.go), [`TestASelectorIsBoundToExactlyOnePrincipal`](../plugin/selector_test.go) |

The plugin now ships both for the automatic extra usage preference
([Payer rules](architecture.md#payer-rules)). A pick joins the request it serves by the P2 rule,
with the same caller scope and generation too, and carries the request facts interception read;
the selector is minted at interception and its association saved as a hash in the
[saved state](architecture.md#files). The
P3 test checks that no caller scope or key appears in any snapshot, usage view, timeline, band,
pool, export, listing, error or file, and
[the core tests](../plugin/core/extra_test.go) that the hash appears in the saved state alone.
[The preference's acceptance tests](../plugin/extra_preference_test.go) run through the same
service: on 8.1.23 an automatic rule serves the turn on its account alone, and on 8.0.66 to 8.0.69
every pick is unjoined and the turn runs as before.

## What remains unqualified

The service fixture pairs route, intercept and pick observations by scripted order. For N HTTP
executions, [the recorder](../plugin/contract_service_test.go) returns the first N usage records
for the test accounts. Each intercept trace must match exactly one of those records. This check
cannot rule out a later duplicate. A live plugin cannot rely on order, infer main purpose from
tools alone or uniquely match identical concurrent requests to their route callbacks. Reject
ambiguous matches.

The continuation tests check retry and replay only. They do not qualify caller identity.
The matrix also excludes live accounts, Claude WebSockets, response steering,
third-party authentication, translated requests and other host builds. The metadata is what Codex
says, not what the host proves: a program that holds a client key can send anything, and gains by it
only the sessions of its own key.

The plugin reads the Codex session and thread headers in the spellings the host's extractor
accepts: `Session-Id`, else `Session_id`, and `Thread-Id`, else `Thread_id`. Two spellings of one
header that name different ids are a conflict. Codex 0.177.3 and 0.179.0 send the hyphenated ones.

[The replacement host tests](../plugin/replacement_test.go) cover a first Fable turn on
Opus, a Codex Astra turn on Sol and a header-only turn left on its requested model.
[Core tests](../plugin/core/principal_test.go) check provisional choices and caller isolation.
[ADR-0017](adr/0017-client-companions-and-session-ownership.md) defines the first-turn,
generation and ownership checks. A local first turn needs no trusted build match.
Existing pool access keeps its own checks.

## Route ownership

An authenticated first main turn can use a configured local replacement. A session header
without an authenticated caller can neither start nor inherit an automatic route. After
a restart the plugin decides again. The band checks ownership for its explicit actions.
[Manual route tests](../scripts/test_manual_routes.py) exercise the mapped alert,
independent menu and Back with synthetic accounts.
