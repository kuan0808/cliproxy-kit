---
status: accepted
---

# A new session can stop only on a proven client path

A scheduler refusal can make a client send the request again. No path yet
qualifies for a terminal stop. Keep the [current ranking](../architecture.md#when-an-account-fails)
on every unqualified path. A new session may still get a resting account when nothing else can
serve. Verify that outcome and say so in the model preview and help. The stop can stay disabled
everywhere without blocking other features or raising the CLIProxyAPI minimum of 8.0.66.
[ADR-0021](0021-accounts-in-use.md) changes this for a provider with an account that is off.

## Account order and recovery

[Policy](0013-policy-in-the-plugin-settings.md) orders only equally ready accounts of the
same provider. Default to the soonest applicable reset. Alternatives are most quota left and
a list of verified account references. Keep unlisted peers in default order after listed peers.
Derive references from verified provider identities so they survive re-login and local state loss.
Keep [full references](../panel.md#serving-accounts) private to management. An order cannot override the
host's offers, a rest or a healthy binding. Keep the
[move on successful failover](0001-failover-moves-the-session.md) and never move back
automatically. A safe, offered resting binding can continue when no viable non-resting peer
exists. Leave in-flight work alone.

Keep the failure classes, ten-second grouping and trial in
[ADR-0002](0002-quota-pilot-rests-failing-accounts.md). Policy may set the observation interval,
first rest and maximum rest to 1 through 60 minutes each, initially 15, 5 and 60 respectively.
The first rest cannot exceed the maximum. Allow 0 through 10 seconds to start the single eligible
[Claude Code retry](0003-retry-on-the-bound-account-first.md), with 10 the default and 0 disabling
it. A retryable scheduler refusal serves only that retry. Edits leave scheduled deadlines and the
host's and client's own retry budgets intact.

## Read-only preflight

Before a new session, check the chosen model in the [Settings preview](../panel.md#in-the-management-panel)
or the pool. Use the same [advisory](../architecture.md#stop-reasons) in the preview, band and
owned session. The check submits no inference request and cannot stop other clients.

When every otherwise eligible account rests, or some rest beside accounts held for other causes
(`mixed`, which counts each cause), warn that starting now may still use a resting one. Include an earliest retry only when the applicable rest, cooldown and exhausted
windows support it. A ready account clears this warning. A running turn, binding
or manual recovery follows its existing rules. No global stop setting exists.

## What would qualify a stop

Consider only a new, unbound main turn before any attempt or blind read. The guard and the
inventory evidence must apply to that same turn. Require a fresh, complete local inventory
that stays unchanged through the decision. At least one account must otherwise be viable for
the exact provider and model, and every such account must still be resting. Use the earliest
rest expiry only if every viable account has a reliable deadline. Otherwise explain how to
retry without giving a time.

The running path must be distinguishable before any work from every untested or failing path,
even one with the same ABI. A version claim or a passing test on a similar host cannot do this.

1. In isolation with external traffic denied, use synthetic sessions and loopback fakes. Trace
   intent, all ingress frames, attempted connections and writes at an independent fake-provider
   sink, and the rendered client result. Correlate distinct turn, frame, pick, attempt and wire
   write IDs. Count blocked attempts and host and executor retries within a pick.
2. For one resting account and for several, require one initial inference submission, zero
   automatic resends and zero related provider attempts or writes from before warm-up through
   observed termination and past every retry deadline and rest expiry. Verify the reason in
   the client's own output before exit and within two seconds of intent on an idle fixture. Include the
   earliest reliable retry time and delay, or explain recovery when unknown.
   Expiry sends nothing. A fresh manual retry after recovery must serve once.
3. Exercise each host, plugin and client combination independently with controlled time. Cover
   HTTP, SSE with and without keep-alives, cold and warm WebSockets, prewarm, duplex, disconnect,
   reconnect, HTTP fallback, watchdogs, zero, default and nonzero retries, cancellation, missing
   or forged capabilities, reload, panic and inventory races. Include at least 180 seconds for
   the historical Claude retry control. Silence alone cannot establish termination.
4. Detect resends after a 503, replay-specific 400, SSE error under 200 or retryable socket event.
   Catch duplicate creates even during a title, alternate models, plain or compressed replay,
   early writes and blocked connections. Count title, child, compact, telemetry, refresh,
   warm-up, account, token-count, quota and other side traffic. Test both a quiet run and
   concurrency with independently traced background work. Never subtract unexplained sends.
   A missing reason, swallowed error or generic reconnect also fails.
5. One ready account must serve once. Unknown, stale, partial or empty inventory, cooldown or
   quota alone, a prior attempt, a bound retry and an unrelated session cannot qualify. Once a
   protected turn is accepted, losing a guard must never let it dispatch.

The release maintainer must repeat qualification at each release candidate and after observed
client, ABI, protocol or transport changes before enabling the path again. A stop grants no
permission to cross providers.

## Shared preview

Only ready accounts within one provider can trade places. Compare readings before rounding,
including equality at the low threshold. A list cannot override a binding or add to the host
offer. Keep elapsed idle time and existing retry and rest deadlines across harmless saves.
