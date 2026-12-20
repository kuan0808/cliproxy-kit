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

Since 0.3.0, [the retry rule](../architecture.md#when-an-account-fails) applies only to a lost
connection, hang or timeout without a status. Whether the host tries another account after a
529 on a Claude continuation [depends on the proxy version](../route-identity.md#support-floor-control).
`switch to k•••` went with [ADR-0005](0005-switch-now-stops-the-waiting-turn.md).
Esc, then sending again, still moves a session off a retry that hangs.

## Current policy

The bound Claude Code retry window defaults to 10 seconds. Setting it to zero disables
new same-account retries. This does not change the ten-second failure grouping interval
or a retry already in progress. See [ADR-0014](0014-picks-without-a-resting-last-resort.md).
