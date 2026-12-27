# When every account rests

**No client path qualifies for a stop.** This holds for resting accounts: the
[existing ranking](architecture.md#when-an-account-fails) still allows one as a last resort on every
path, also while other accounts are switched off.

It does not cover the [stops of the choice](architecture.md#stops-of-the-choice). While an account of
a provider is not in use, a request that no account in use can take stops on every path, because the
owner asked for that ([ADR-0021](adr/0021-accounts-in-use.md)). What the clients show then is in the
table below: the reason in Claude Code and in Codex over HTTP, `Bad Request` in Codex over WebSocket.
`plugin/accounts_in_use_test.go` proves the server's side through the real proxy handlers: nothing is
dispatched, the front door answers 400, the pick 400 on 8.1.23 and 503 on 8.0.69, each with the
reason in the body. No real client has met these stops yet; the runs below used a stop of the fixture.

## Recovery controls

On 2026-12-21 all 12 top-level `TestStop` controls passed against the pinned 8.0.69 SDK
on macOS with synthetic loopback traffic only and external sockets denied. These cover
interception, first pick, retries, streaming, concurrent requests, guard loss, cancellation,
expiry and manual recovery. A separate model [preflight](architecture.md#stop-reasons)
warns before a session without submitting it. These controls add no client qualification.
The real-client observations below retain their original dates.

## What the clients did

Local arm64 macOS fixtures, 2026-12-14, repeated on 2026-12-19 for the same hosts and clients
with the same counts; the times are from the first runs. Each numbered result is a separate run.
The number counts inference submissions at ingress for one synthetic intent, including automatic
resends. A visible reason means the exact unknown-time explanation appeared in the CLI output.
Times run from launching the process to reading the line. A generic error fails that check.

| Host source | Claude Code 2.1.346 Messages | Codex 0.177.3 default | Codex explicit HTTP | Codex explicit WebSocket |
| --- | --- | --- | --- | --- |
| 8.0.66, schema 10 | 3, reason at 0.24 s | 1, generic | 1, reason at 0.14 s | 1, generic |
| 8.0.69, schema 10 | 3, reason at 0.13 s | 1, generic | 1, reason at 0.26 s | 1, generic |
| 8.1.21, schema 13 | Untested | Untested | Untested | Untested |
| 8.1.23, schema 13 | 3, reason at 0.17 s | 1, generic | 1, reason at 0.20 s | 1, generic |
| 8.1.24, schema 13 | Untested | Untested | Untested | Untested |

The pre-auth interceptor returned a format-native 400 for each submission. Default Codex
negotiated WebSocket. Both socket modes sent a prewarm and received `Bad Request` in place
of the explanation. No candidate run reached the fixture executor's transport. The missing
host sources and Claude Code 2.1.323 were unavailable offline. The [historical observations](architecture.md#upstream-behaviour-it-relies-on)
for 2.1.323 do not constitute a new run. The local 2.1.346 pin is not a future release pin.

**The interceptor lacks the offer.** Removing accounts changed the first pick's candidates
without changing the plugin-visible intercept input apart from request identifiers.
At first pick the same JSON rejection requesting 400 produced 503 on 8.0.66 and 8.0.69.
On 8.1.23 it produced 400. In separate 8.1.23 pick runs Claude submitted three times.
Codex submitted once in each mode. All four displayed the reason within 0.55 s. The offer
alone cannot establish a complete fresh inventory or protect the rest of the turn.

**Additional checks.** Each of the 12 available host and client pairings above ran three further
cases through the actual plugin pick handler. With one resting account it served once. With
all resting, the resting account with the sooner weekly reset served once. With one ready,
that account served once. Each of the 36 runs recorded one submission, dial, write and
provider request, and displayed `hi`. The Ledger snapshot reported the rests. The READMEs
disclose the last resort. The [stop reasons](architecture.md#stop-reasons) explain what Ledger and preview now show.

## Negative controls on 8.0.69

| Input | Observed result |
| --- | --- |
| Claude, retryable 503 | 11 submissions, exit at 181.47 s |
| Claude, forced heartbeat before the first token | One SSE error under 200, then ten HTTP 503s. Exit at 162.83 s, observed for 181 s. |
| Claude, replay-specific 400 | Two submissions. This response is reserved for the replay control. |
| Codex HTTP, retryable 503 | 30 submissions, exit at 24.86 s |
| Codex WebSocket, retryable event or disconnect | Each run made seven upgrades, one prewarm, six creates and one HTTP submission. |
| Codex WebSocket, upgrade refused with 426 | One HTTP submission after the failed upgrade. |

## Repeating the checks

Use only a disposable home with external traffic denied and verified. Reserve a separate
loopback endpoint and output directory per intent. Deny client access to other ports,
installed profiles and keychains. Use synthetic keys and input. Keep the client and SDK
source pins with each trace. The fixture never launches a client or proxy binary.

1. From `plugin/`, run `go test -count=1 -run '^TestStop' .` with the selected cached host
   module and downloads disabled. These tests use the SDK handlers, an in-process manager,
   stub executors and an instrumented loopback transport. They cover streaming and non-streaming
   requests, 0, 1 and 3 retry rounds, compressed and plain duplicates, side traffic, blocked
   dials and early writes. The expiry test advances the account clock, runs the
   idle cooldown check and observes Trial before a manual retry. It does not run a client timer.
2. For one external client run set `QUOTA_PILOT_HARNESS` to a fresh private directory and
   `QUOTA_PILOT_HARNESS_CASE` to `stop-` plus one of `intercept`, `pick`, `503`, `keepalive`,
   `replay`, `event`, `disconnect`, `fallback`, `alone`, `all` or `ready`. Run
   `go test -count=1 -run '^TestARealClientAgainstTheHarness$' -timeout 16m .`.
   Start recording output before launching the client against the origin in `url`.
   The `stop-*` cases use a separate listener and write `trace.json` only when signalled.
   The shared proxy's `requests.jsonl` belongs to the older retry cases.
3. Claude used `-p --bare --no-session-persistence --tools '' --model claude-opus-5-5`,
   a synthetic API key, `ANTHROPIC_BASE_URL` and nonessential traffic disabled.
   Codex used `exec --ephemeral --skip-git-repo-check --color never -m gpt-6.1-sol` with
   the built-in OpenAI provider at the fixture's `/v1` or a custom Responses provider with
   `supports_websockets` explicitly false or true. Analytics was disabled. The optional
   code-mode helper was absent. The SDK retry count was 3. Only `keepalive` forced pre-token
   heartbeats at one second.
4. Record client launch, the first visible reason and terminal exit separately. The trace's
   `intent` marks fixture setup before the listener starts. It cannot time the client's output.
   Observe from before warm-up through exit and past every retry deadline and rest expiry.
   Allow at least 180 seconds for the historical Claude retry control. Create `stop` in the run
   directory after observation. The listener waits up to 15 minutes for that file. An unknown
   deadline or an incomplete observation leaves the path unqualified.
5. Join the client record and traffic trace by run directory and turn ID. Each event has a
   distinct ID. Dials link to attempts, writes to dials and received calls to attempts.
   Apply [ADR-0014's five controls](adr/0014-picks-without-a-resting-last-resort.md#what-would-qualify-a-stop)
   to each path. A quiet trace cannot establish what the client displayed or whether it terminated.

The manual runs record headless output through process exit. Only the long Claude controls
were explicitly held for at least 180 seconds. The fixtures cannot prove every client deadline,
interactive rendering, every frame below the WebSocket message boundary, background traffic
outside the instrumented executor, or fail-closed behaviour across a real reload. A separate
guard-loss control exposes fallthrough. The tests use a synthetic canonical session and
source-linked plugin, without a deployed library or a trusted runtime fingerprint.
No reported version or shared registration distinguishes an untested twin.
