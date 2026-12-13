# Retry on the bound account before any failover, by declining the pick

A failover's move stands (ADR-0001), so it costs a cold write every time, and the retry is the only
way to avoid it: before another account may take a failed request, quota-pilot has the bound account
tried again, within the limits in [When an account fails](../architecture.md#when-an-account-fails),
by declining the proxy's pick of any other account. We chose declining because a scheduler cannot
pick an account the proxy did not offer; the proxy's own request-retry round and Claude Code's own
retries carry the retry.

## Considered Options

- Fail over at once (the old behaviour): fastest turn, a cold write every time an account fails.
- Retry only fast failures, quietly: would not help the failures that keep the account out for a minute.
- Hold the request inside the pick: the proxy builds the candidate list before the pick, so waiting
  there cannot bring the bound account back.
- Never retry after a hang: the fastest move, but a stuck connection would cost a cold write every time.

## Consequences

The retry relies on the [proxy contract](../architecture.md#upstream-behaviour-it-relies-on) of
CLIProxyAPI 8.0.66 and later ([ADR-0010](0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md))
and Claude Code's retries. Codex sessions
are never declined, as quota-pilot cannot see the proxy's `request-retry` setting. A hang gets one retry, as a
hang may come from one stuck connection, which a hang that ends at the connection leaves unusable, so
the retry gets another (one that ends with a late status may reuse it). A wait shows in the band and as
Claude Code's own `API error · Retrying` line. Nothing cuts a hang's retry short if it hangs too:
through a proxy Claude Code has no first-byte limit, only its request timeout (`API_TIMEOUT_MS`, 10
minutes), so the band counts the retry's seconds and offers `switch to k•••`
([ADR-0005](0005-switch-now-stops-the-waiting-turn.md)). The
[band's press contract](../architecture.md#quota-band) defines when the switch stops the waiting
turn. Esc during that retry, then sending again, also moves the session on.

Note, 0.3.0: one retry, and only after a failure with no status (a lost connection, a hang, a
timeout), starting within 10 seconds; after a failure with a status the proxy cools the account and
the request fails over at once. On the owner's proxy over 55 days a second retry on the same account
worked 1 time in 74, and waiting through the proxy's pause after a status kept 17 requests, about
0.03% of the quota. `switch to k•••` went with [ADR-0005](0005-switch-now-stops-the-waiting-turn.md);
Esc, then sending again, still moves a session off a retry that hangs.

## Accepted design, implementation pending

[ADR-0014](0014-picks-without-a-resting-last-resort.md) retains at most one bound Claude Code
retry after a qualifying failure without a status. Policy could shorten its ten-second window
or disable it with zero. A retryable scheduler refusal serves only that retry. Stopping a new
session when all accounts rest would require separate proof at the client boundary, including
streaming, retries and transport fallback. Never assume Codex or Gemini resends as Claude Code
does.
