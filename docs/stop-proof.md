# When every account rests

**No client path qualifies for a stop.** Quota Pilot 0.4.1 keeps the original account order.
A new session can still get a resting account. A safe existing binding can stay on its resting
account when no other account can serve. Requests already running continue. A rest alone
does not mean the model's quota is used up.

## What the clients did

Local arm64 macOS fixtures, 2026-12-14. Each cell below is a separate run. The number counts
inference submissions at ingress for one synthetic intent, including automatic resends.
A visible reason means the exact unknown-time explanation appeared in the CLI output. Times
run from launching the process to reading the line. A generic error fails that check.

| Host source | Claude Code 2.1.346 Messages | Codex 0.177.3 default | Codex explicit HTTP | Codex explicit WebSocket |
| --- | --- | --- | --- | --- |
| 8.0.66, schema 10 | 3, reason at 0.24 s | 1, generic | 1, reason at 0.14 s | 1, generic |
| 8.0.69, schema 10 | 3, reason at 0.13 s | 1, generic | 1, reason at 0.26 s | 1, generic |
| 8.1.21, schema 13 | Untested | Untested | Untested | Untested |
| 8.1.23, schema 13 | 3, reason at 0.17 s | 1, generic | 1, reason at 0.20 s | 1, generic |
| 8.1.24, schema 13 | Untested | Untested | Untested | Untested |

These runs terminated at the pre-auth interceptor with a format-native 400. Default Codex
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

**Legacy checks.** Each of the 12 available host and client pairings above ran three further
cases through the actual plugin pick handler. With one resting account it served once. With
all resting, the resting account with the sooner weekly reset served once. With one ready,
that account served once. Each of the 36 runs recorded one submission, dial, write and
provider request, and displayed `hi`. The Ledger snapshot reported the rests. The READMEs
disclose the last resort. These tests do not add a Ledger or preview notice.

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
3. Claude used `-p --bare --no-session-persistence --tools '' --model claude-opus-5-5`,
   a synthetic API key, `ANTHROPIC_BASE_URL` and nonessential traffic disabled.
   Codex used `exec --ephemeral --skip-git-repo-check --color never -m gpt-6.1-sol` with
   the built-in OpenAI provider at the fixture's `/v1` or a custom Responses provider with
   `supports_websockets` explicitly false or true. Analytics was disabled. The optional
   code-mode helper was absent. The SDK retry count was 3. Only `keepalive` forced pre-token
   heartbeats at one second.
4. Record the first visible reason and terminal exit from the client separately. Observe from
   before warm-up through exit and past every retry deadline and rest expiry. Allow at least
   180 seconds for the historical Claude retry control. Create `stop` to write `trace.json`.
   Join the client record and traffic trace by run directory and turn ID. Each event has a
   distinct ID. Dials link to attempts, writes to dials and received calls to attempts.

For each client path, require one initial inference submission, zero automatic resends and
zero related provider attempts or writes throughout that interval. Count blocked connections
and unexplained traffic. On an idle fixture the client must display the correct reason within
two seconds of the intent and before exit. Include the earliest reliable retry time and delay,
or explain recovery if the time is unknown. A quiet trace cannot establish what the client
displayed or whether it terminated. An unknown retry deadline leaves the path unqualified.

The manual runs record headless output through process exit. Only the long Claude controls
were explicitly held for at least 180 seconds. The fixtures cannot prove every client deadline,
interactive rendering, every frame below the WebSocket message boundary, background traffic
outside the instrumented executor, or fail-closed behaviour across a real reload. A separate
guard-loss control exposes fallthrough. The tests use a synthetic canonical session and
source-linked plugin, without a deployed library or a trusted runtime fingerprint.
No reported version or shared registration distinguishes an untested twin.

The release maintainer must repeat [all five controls](adr/0014-picks-without-a-resting-last-resort.md)
at every release candidate and after client, ABI, protocol or transport drift before enabling
any path. Missing evidence keeps the original ranking. These results grant no permission to
transfer a conversation between providers.
