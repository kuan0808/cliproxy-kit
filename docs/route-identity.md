# Native request identity at model routing

An authenticated HTTP request can identify a caller and a candidate session before the pick.
A header alone cannot prove who received a reply. On a reused Codex WebSocket, even two separate
successful executions can have the same trace. Keep personal controls unavailable on that evidence.

This is an assessment for [ADR-0017](adr/0017-client-companions-and-session-ownership.md).
The plugin now acts on it as [the route principal](#route-principal) describes. In 0.5.0, [session reads and switches](architecture.md#the-owned-session) require a verified owner.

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
      go test -count=1 -v -run 'TestNativeRouteIdentity|TestLegacy(HeaderOnly|ManualRoute)|TestAPickCarries|TestASecondCaller|TestP2|TestP3|TestASelector|TestRequestFacts|TestAnAutomaticPayerRule|TestWhereNoRule|TestAnUnauthenticatedTurn|TestOnlyTheVerifiedOwner|TestNoRightBefore|TestASessionServedUnderTwoKeys|TestTheOwnersSwitch' .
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
testing exhaustion, fit, policy activation or the choice of replacement. The separate
[legacy tests](../plugin/route_legacy_identity_test.go) exercise the running code's plugin entry
points in memory. [The owned-session tests](../plugin/owned_session_test.go) read and command a session
through the plugin's resource on the same service.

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
   The band's legacy client hash has a different meaning. Compare the usage scope and root,
   requested alias and served model against the same execution. Neither time nor arrival order
   proves a match.

### Qualification matrix

The three SDK versions in the table above gave the following results. **Candidate** means
the scripted HTTP main turn has enough identity evidence for a provisional local choice. It grants
no private access. **Withhold** means the fixture permits no new route, inherited choice, owner
or alias. These are test expectations for later work. The ordinary requests in the harness
still reach the fake upstream so their resulting identities can be compared.

| Native input | Observed identity and service evidence | Design outcome |
| --- | --- | --- |
| Claude Messages HTTP, session header `same`, tools, no child or conflict | `claude:same`. Fable requested, Opus served in the scripted replacement. | Candidate, including the first turn. |
| Claude title without tools, agent, or conflicting `metadata.user_id` session | The title and conflict still yield `claude:same`. The agent gets `claude:same:agent:child` with parent `claude:same`. | Withhold. Root equality misses the title and conflict. |
| Codex Responses HTTP, agreeing `Session-Id`, `Thread-Id` and `prompt_cache_key`, tools | `codex:same`. Astra requested, Sol served in the scripted replacement. | Candidate, including the first turn. |
| Codex review, compact or unknown purpose | Same ID as main. Review sets the extractor's subagent flag. Compact uses `/v1/responses/compact`. | Withhold even on success. |
| Two Codex children and a fork | Children have distinct IDs with parent `codex:same`. The fork names `codex:old` as parent. | Withhold. Grouping usage under a parent cannot authorize a child or the parent. |
| Cache only, cache override, conflicting turn metadata or mixed protocols | Cache alone gives `pck:same`. A differing session can become the thread's parent. A conflicting cache or turn thread can be ignored. A Claude header can win on Responses. | Withhold. Never guess an alias from a cache key or a reported thread. |
| Two Codex creates on one downstream WebSocket | Both reach the hooks with the upgrade header, same session, scope and trace. Each gets distinct intercept and usage IDs without a proven per-frame join. | Withhold. A connection trace cannot attribute a turn. |
| No accepted principal, raw authorization and session headers still present | Both native HTTP handlers extract the session. Scope is empty at routing, before auth and at the pick. No usage record is checked. | Withhold under active policy v1. |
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

## Route principal

[`identityOf`](../plugin/identity.go) reads each request at routing and again before auth:
the caller scope, protocol, canonical root and purpose. The purpose is `main`, `child`, `fork`,
`review`, `side`, `compact` or `unknown`. Anything other than a qualified main turn also gets a
bounded reason. For a child, fork, review, side or compact request it is the purpose's name.
Otherwise it is `no_scope`, `no_session`, `unknown_format`, `socket`, `conflict` or `no_tools`.
A request from another caller than the session's principal gets `caller_mismatch`.
Only the **Candidate** rows of the matrix give a qualified main turn. On Claude Messages,
Claude Code's session header names the session and must agree with the other session signals.
It proves nothing by itself: ownership comes from the caller scope. Codex Responses needs no
Claude header. No client ownership claim or pick ID is needed.

* **Principal.** A session's principal is the caller scope of a correlated main success. The
  successful usage record must join a qualified main intercept by trace, with the same scope,
  root and generation, under the key that owns the session. The plugin derives that scope from
  the accepted native key and keeps it in memory only. It never writes or shows it.
* **Standing routes.** A route belongs to the session's principal. Before one is verified, a
  route belongs to the caller whose request started it. Another accepted caller sending the same
  session id gets the model it asked for. Its decision carries the reason `caller_mismatch`, and
  interception neither redirects nor stops its request.
* **Local automatic replacement under policy v1.** A qualified main turn gets a provisional
  choice for that caller alone. It is keyed by caller scope, protocol, root, requested model and
  the session's generation. It needs no earlier success. A thread continuation on it is replayed
  without the thread. The choice becomes the session's route only once a turn it served succeeds
  under the same caller, root, purpose and generation. Otherwise it expires after 15 minutes.
  Any other request gets the model it asked for. On a Codex session the committed route serves
  only its main turns: a compact, review, child thread or request without tools goes on the
  ordinary host path, and interception does not stop it. A Codex main turn the route cannot send
  is stopped with the routed model and the reason. Codex has no band, so the explanation points
  to a new session, which the route does not follow. The policy's
  [replacement orders](architecture.md#replacement-orders) decide what it runs.
* **Legacy mode.** The header-only first turn is unchanged. A route it starts belongs to the
  caller scope that started it, when the host supplied one.

This adds no crossing or reminder. A personal action needs a verified successful owner: the
[owned session](architecture.md#the-owned-session) reads one session and switches its account
only for its principal, and only while no other caller was served under it. Use and Back keep
their 0.4.1 owner and session checks.

### Proof gate for extra usage

| Proof | Result | Test |
| --- | --- | --- |
| P2: each pick joins exactly one intercept record and its mode | Pass on 8.1.23, through the pick's optional request ID, root and model. Fail on 8.0.66 to 8.0.69, whose picks carry no request ID. | [`TestP2EveryPickJoinsItsOwnInterceptRecord`, `TestP2NoJoinWithoutOneLiveRecord`](../plugin/proof_gate_test.go) |
| P3: a selector bound to exactly one verified caller | Pass on 8.0.66, 8.0.69 and 8.1.23 | [`TestP3ASelectorFollowsOneVerifiedPrincipal`](../plugin/proof_gate_test.go), [`TestASelectorIsBoundToExactlyOnePrincipal`](../plugin/selector_test.go) |

The plugin now ships both for the automatic extra usage preference
([Payer rules](architecture.md#payer-rules)). A pick joins the request it serves by the P2 rule,
with the same caller scope and generation too, and carries the request facts interception read;
the selector is minted at interception and its association saved as a hash in `state.json`. The
P3 test checks that no caller scope or key appears in any snapshot, usage view, timeline, band,
pool, export, listing, error or file, and
[the core tests](../plugin/core/extra_test.go) that the hash appears in the state file alone.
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
The matrix also excludes live clients, Claude WebSockets, upstream WebSockets, reconnects,
third-party authentication, translated requests and other host builds.

The plugin reads the Codex session and thread headers in the spellings the host's extractor
accepts: `Session-Id`, else `Session_id`, and `Thread-Id`, else `Thread_id`. Two spellings of one
header that name different ids are a conflict. The fixture sends both spellings, but no live trace
has yet shown which one a Codex client sends.

[The replacement host tests](../plugin/replacement_test.go) activate policy v1 on the same
service fixture: a first Fable turn on Opus, a Codex Astra turn on Sol and a header-only first
turn across activation. [Core tests](../plugin/core/principal_test.go)
cover the provisional choice, the principal and the legacy fallback across activation.
[ADR-0017](adr/0017-client-companions-and-session-ownership.md) defines the first-turn,
generation and ownership checks. A local first turn needs no trusted build match.
Existing pool access keeps its own checks.

## Compatibility boundary

| State | Header-only Claude first turn |
| --- | --- |
| Tagged 0.4.1 behavior | The flat map can run Opus for a used-up Fable on a main turn. A band command before successful service is rejected. |
| Upgrade in legacy mode, draft, export, pending or failed first adoption, verified rollback | Keep the legacy resolver until a valid policy takes effect. The [upgrade rehearsal](architecture.md#upgrading-and-rolling-back) exercises activation and rollback. |
| Active policy v1, including file adoption | Require a qualified main turn with accepted caller scope. A header-only turn gets the model it asked for. Invalid settings cannot reactivate ignored flat fields. |

The [two manual paths](adr/0015-ordered-replacements-and-confirmation.md) use the same
`route` command. Tests exercise the mapped exhaustion alert and a menu choice with quota left
and no map separately. An unknown key cannot read the band. After successful service another
accepted key cannot see or change the owned session. The owner can route the whole session,
including side requests, and use Back. These are plugin-side checks. They do not establish
which models a particular band displayed, client confirmation behavior or safe translation.
The [mixed-version checks](architecture.md#existing-manual-routes) separately compare the
band and plugin with the tagged 0.4.1 versions.

**Legacy limitation.** The router still finds a standing route by session id. A caller the host
accepted under another scope does not receive it. The principal and the route's caller live in
memory only. After a restart, an active legacy route restored from disk follows the session header until the
owner's next correlated main success. A route a verified main turn committed under policy v1 is
not saved: after a restart the owner's next main turn decides it afresh. A request without
caller scope, such as one to a proxy that asks for no key, is never a mismatch. Do not use the
lookup or a legacy ownership record as proof for new controls. No new cross-provider action is
enabled.
