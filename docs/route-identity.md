# Native request identity at model routing

An authenticated HTTP request can identify a caller and a candidate session before the pick.
A header alone cannot prove who received a reply. On a reused Codex WebSocket, even two separate
successful executions can have the same trace. Keep personal controls unavailable on that evidence.

This is an assessment for [ADR-0017](adr/0017-client-companions-and-session-ownership.md).
The tests add no resolver, storage, command or permission to 0.4.1.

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
      go test -count=1 -v -run 'TestNativeRouteIdentity|TestLegacy(HeaderOnly|ManualRoute)|TestAPickCarries' .
      go test -count=1 -v -run 'Continuation|Thread' ./hostcontract
    )
  done
)
```

[The host tests](../plugin/route_identity_test.go) use the [in-process service](../plugin/contract_service_test.go)
with synthetic client keys, native access middleware, real SDK handlers and executors, test plugin
callbacks and a loopback upstream. The missing-scope control omits the middleware. The replacement
cases script a same-provider model response from the router. They exercise attribution, without
testing exhaustion, fit, policy activation or the choice of replacement. The separate
[legacy tests](../plugin/route_legacy_identity_test.go) exercise the running code's plugin entry
points in memory.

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

| Native input | Observed through successful service | Design outcome |
| --- | --- | --- |
| Claude Messages HTTP, session header `same`, tools, no child or conflict | `claude:same`. Fable requested, Opus served in the scripted replacement. | Candidate, including the first turn. |
| Claude title without tools, agent, or conflicting `metadata.user_id` session | The title and conflict still yield `claude:same`. The agent gets `claude:same:agent:child` with parent `claude:same`. | Withhold. Root equality misses the title and conflict. |
| Codex Responses HTTP, agreeing `Session-Id`, `Thread-Id` and `prompt_cache_key`, tools | `codex:same`. Astra requested, Sol served in the scripted replacement. | Candidate, including the first turn. |
| Codex review, compact or unknown purpose | Same ID as main. Review sets the extractor's subagent flag. Compact uses `/v1/responses/compact`. | Withhold even on success. |
| Two Codex children and a fork | Children have distinct IDs with parent `codex:same`. The fork names `codex:old` as parent. | Withhold. Grouping usage under a parent cannot authorize a child or the parent. |
| Cache only, cache override, conflicting turn metadata or mixed protocols | Cache alone gives `pck:same`. A differing session can become the thread's parent. A conflicting cache or turn thread can be ignored. A Claude header can win on Responses. | Withhold. Never guess an alias from a cache key or a reported thread. |
| Two Codex creates on one downstream WebSocket | Both reach the hooks with the upgrade header, same session, scope and trace. Each gets distinct intercept and usage IDs without a proven per-frame join. | Withhold. A connection trace cannot attribute a turn. |
| No accepted principal, raw authorization and session headers still present | Both native HTTP handlers can extract the session without a caller scope. | Withhold under active policy v1. |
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

## What remains unqualified

The tests know which requests they scripted. A live plugin cannot assume a tool list always
means main, pair calls by position or distinguish identical concurrent requests without more
evidence. The route callback has no unique join to interception. Reject ambiguous matches.
No live clients, native Claude continuation or WebSocket path for Claude, upstream WebSocket,
reconnects, third-party authentication, translated requests or other host builds were qualified.

For policy v1, isolate provisional choices by caller scope, protocol, canonical root, requested
provider and model, and generation. No prior success, failed source attempt or trusted build
match is needed for a local first turn. It still requires verified main purpose, fresh complete
source exhaustion, usable distinct target quota, context fit and compatible protocol. Withhold
on uncertainty and explain why. Ordinary dispatch must not bypass a suspended choice.

The fixture observes caller scopes and successful usage. It does not test policy v1 ownership
or invalidation. ADR-0017 requires a unique, correlated main success in the current generation
before establishing a binding, durable alias or session owner for new controls. Discard provisional
choices on failure, mismatch, cancellation, timeout or a stale generation. Recheck the owner
at dispatch. Existing pool access keeps its own checks.

## Compatibility boundary

| State | Header-only Claude first turn |
| --- | --- |
| 0.4.1, measured | The flat map can run Opus for a used-up Fable on a main turn. A band command before successful service is rejected. |
| Upgrade in legacy mode, draft, export, pending or failed first adoption, verified rollback | Preserve that same behavior. These transitions are expectations only. |
| Active policy v1, including file adoption | Require accepted caller scope. Invalid settings cannot reactivate ignored flat fields. This restriction is pending. |

The [two manual paths](adr/0015-ordered-replacements-and-confirmation.md) use the same
`route` command. Tests exercise the mapped exhaustion alert and a menu choice with quota left
and no map separately. An unknown key cannot read the band. After successful service another
accepted key cannot see or change the owned session. The owner can route the whole session,
including side requests, and use Back. These are plugin-side checks. They do not establish
which models a particular band displayed, client confirmation behavior or safe translation.

**Legacy limitation.** The current model router looks up a standing route by the Claude
session header alone. A separate caller reusing that ID can receive the same route decision.
The band's command check does not isolate this lookup. Do not use that lookup or a legacy
ownership record as proof for new controls. No new cross-provider action is enabled.
