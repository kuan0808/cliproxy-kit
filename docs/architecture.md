# How cliproxy-kit works

Five parts, one version, released together:

| Part | Folder | Language | Runs in |
| --- | --- | --- | --- |
| quota-pilot | `plugin/` | Go, built as a C shared library | CLIProxyAPI, through its plugin C ABI |
| quota-pilot page | `ui/` | React, built into one HTML file | the management panel, served by the plugin |
| quota-band | `mod/` | TypeScript | Claude Code, as a mod (function hooks) |
| quota-pool | `scripts/quota-pool.sh`, `skills/quota-pool/` | bash and curl, with an Agent Skills skill | an agent's shell, wherever it runs |
| quota-session | `scripts/quota-session.py`, `scripts/quota-session-setup.py` | Python 3 | a terminal, and Codex's status line as a stdio server |

```mermaid
flowchart LR
  subgraph proxy["CLIProxyAPI"]
    qp["quota-pilot<br/>scheduler · model router · usage observer<br/>management routes · page"]
  end
  cc["Claude Code<br/>+ quota-band"] -- "requests (session id in headers)" --> proxy
  cx["Codex"] -- "requests" --> proxy
  proxy -- "upstream requests" --> up["Anthropic · OpenAI"]
  qp -- "quota polls" --> up
  cc -. "GET /band (client key)" .-> qp
  ag["an agent<br/>+ quota-pool"] -. "GET /pool, /pool-v2 or /session (client key)" .-> qp
  ts["a terminal or Codex<br/>+ quota-session"] -. "GET /session (client key)" .-> qp
  panel["management panel"] -- "management API (management key)" --> qp
  qp -- "state, log, sessions" --> files[("~/.cache/cliproxy-kit")]
```

## quota-pilot

The plugin declares five capabilities: `scheduler` (across priorities), `model_router`,
`usage_plugin`, `request_interceptor` and `management_api`. It is the only place that chooses an
account and the only producer of quota data; the band and the page only read it.

### Choosing an account

When the proxy offers candidates from supported providers and supplies a canonical session id,
quota-pilot chooses an account unless it
[declines the pick for a retry on the bound account](#when-an-account-fails).
A pick without a session id goes to the native selector. Both hold while every account is in use;
otherwise a pick [sees only some accounts](#the-accounts-a-pick-may-use), and this section describes
the choice among those.

Quota-pilot looks up the binding by provider and canonical id,
falling back to the parent session's binding. A Codex child with a distinct thread id can
acquire its own binding. A [review with the main thread's id](route-identity.md#qualification-matrix)
shares its binding. A side request, such as a title or summary, uses the session's account and never
moves it: in Claude Code one without tools or a thread, in Codex one that
[says it is](route-identity.md#what-codex-says-of-a-request). Quota-pilot chooses a new binding in this order.

1. the account the user switched the session to, when it is offered;
2. accounts with weekly quota left for the model and enough of their 5-hour window: at least
   `min_five_hour_left_percent` (25 by default) left, or a reset within
   `switching.refill_soon_minutes` (30 by default, the boundary included). Claude needs
   a fresh 5-hour reading or confirmation that the plan has no such limit. For Codex the check
   applies only when a 5-hour window is present. The soonest weekly
   reset comes first, so quota that would expire unused is used first, and a window that names no
   reset comes after every one that does; a model with a weekly window of its own (Fable) goes by
   that window's reset. The policy's [account order](#account-order) can rank these accounts
   differently;
3. accounts without a weekly ranking, including unknown quota and Codex accounts with only
   a measured non-weekly limit. Within this tier a last reading showing a spent week or a
   spent or low 5-hour window still puts the account last until reset, even if stale.
4. accounts low on their 5-hour window, or used up.

A fresh zero on any shared Codex slot, including a 30-day limit or a second weekly slot, counts
as used up for new destinations, switches, provider health, fallback offers and 429 refusals.
When every offered account is used up, a new session still gets the highest ranked offer, unless
an account is off: then the request [stops](#stops-of-the-choice).
Existing sessions keep the binding and move rules below. A measured month without a
week stays outside the weekly ordering and needs no extra read before a pick. Named Codex
family limits do not affect picks.

Within each, an account that can serve the model comes before one that cannot (its own weekly
window used up, as Opus's), and ties break by account id. The 5-hour threshold compares the unrounded
remaining fraction. Equality qualifies. A pick that would choose blind reads quota first: when
the ranking decides it (a new binding, or one idle past its cache that the user did not choose) and
the top offer has the reason `quota unknown`, as after a quiet spell in which every reading went
stale, it [polls eligible accounts](#reading-quota) at most once a minute and waits up to
2 seconds. A binding moves only after a success elsewhere: when its
account stops being offered (removed, used up), not on a failed retry, a side request or a
subagent; a cooldown the host already took into account when it offered the candidates does not
count again. Only a 429 is a quota refusal. A failure marks only its model, but the success
elsewhere that follows moves the whole thread binding: a session that left its account for Opus has
left it for Sonnet too. A request's send time goes with its
binding, and moves on with each later request its account serves, so an answer sent before
either and arriving late changes neither the binding nor its recorded message-thread owner
(`TestAnOlderThreadedSuccessDoesNotMoveAFresherBinding` in `plugin/core/core_test.go`).
An account read as used up often answers a while longer, so its sessions stay until it turns a
request away; from then on each of them leaves at its next request for a ready account, without
waiting to be refused itself. While switched-off accounts take over, they leave
[at the reading](#the-accounts-a-pick-may-use). It also moves when its session has been idle for
`switching.move_after_idle_hours` (1 by default; 0 never moves it), so its
prompt cache is gone anyway, while its account is no longer one a new session would get: the next
request goes to the best account at no cost. A session the user switched stays. Except for [extra-derived bindings](#payer-rules) and
[automatic policy routes](#replacement-orders), which live only in memory, a binding or route
the proxy chose lives in the [saved state](#files) for 24 hours after its last use, and one the
user chose for 30 days, as long as Claude Code keeps a session to resume, so a resumed session keeps
its account, route and prompt cache. Expiry also clears that binding's retry marks and failure
history.

One decision serves the pick and its explanation (`plugin/core/decision.go`): it reads the state
as the pick finds it and changes nothing, and the pick then acts on it. The
[model snapshot's preview](#serving-accounts) shows the same decision with its
[reason codes](adr/0007-surfaces-read-codes-not-sentences.md#pick-reason-codes). Reading a window
for a pick never decides a fall that waits for later readings; it reads such a fall as decided once
it is due, and the pick takes it into the window.

A [payer rule](#payer-rules) can change this order only where every offered account is used up on
included quota. At a qualified main pick, a valid [manual choice](#manual-extra-usage) comes
first. Otherwise the first account in rank order that an automatic rule authorizes can serve on
its Claude extra usage ([ADR-0018](adr/0018-extra-usage-preference-is-not-quota.md)). A usable
included account, even a low one, and an account whose reading is unknown or stale come first, as
above. Without either permission, a session the preference never placed keeps the usual order. A
session it placed is rechecked at each qualified main pick, rules or none, so a revoked or
suspended rule leaves it on its account only where included quota or the baseline's own order
supports it.

The panel's routing page (路由編排) decides only what quota-pilot leaves to the native selector:
requests without a session id, such as a script calling the API, while every account is in use, and
providers quota-pilot does not read. Its preview does not know the plugin is there. For a session's pick, as the scheduler runs
across priorities (`plugin/main.go`) and keeps only each candidate's id and provider:

- **Tiers** (首選, 備用) are ignored: a new session can get a 備用 account while 首選 is healthy.
  Disabling an account is what keeps sessions off it.
- **同層分配** has no effect, as a pick is ranked by quota, not filled or rotated.
- **加權輪詢 with a weight of 0** does reach it: the proxy drops that account before the plugin sees
  the candidates, so it acts as disabled.
- **啟用會話親和性** has no effect: a scheduler plugin that answers the pick bypasses it.
- **故障轉移** (重試輪數, 每輪最多憑證) is needed: the retry inside a request runs in those rounds.
  The tests cover the defaults (3 rounds, no cap) and a cap of one account per round; 0 rounds hands
  every failure back to the client.

A replacement within Claude, such as Fable to Opus, also needs the proxy's per-model
cooldown for Claude (`upstream.claude.model-level-cooling: true`): off, its default, one Fable
refusal holds the whole account back and the fallback has no account to run on. Settings reads
that one setting by its own path and notes beside such a rule when it is off or cannot be read
([ADR-0008](adr/0008-the-ledger-reads-two-host-facts.md)).

### The accounts a pick may use

While an account of a provider is [not in use](#accounts-in-use), the provider is limited, and a
request for it goes only to the accounts of its *pool*
([ADR-0021](adr/0021-accounts-in-use.md)). Ranking, retries, moves, payer rules, replacements and
the switch menu all ask one function for it (`usableLocked` in
[accounts.go](../plugin/core/accounts.go)). With no account off nothing here applies, and one
provider's choice leaves the other alone.

1. The pool is the accounts in use.
2. When none of them can take a request for the model and `when_used_up` is `others`, the accounts
   that are named and off join it until one can again. A new account never does.
3. With `stop`, or when those cannot take it either, the request [stops](#stops-of-the-choice).

An account can take a request when it is enabled, registered for the model, not used up for it, not
signed out and not held back by the proxy. Nobody steps in for one that is low on its 5-hour window,
whose quota is unknown or stale, or that rests: nothing proves that it is empty, so it is tried. An
account used up for one model only, such as Fable, still takes the others. When a spent window
shows quota again, the stop decision uses that reading even while it awaits confirmation.
The proxy can still withhold the account until its
[cooldown clears](#the-proxys-cooldown-after-a-reset-in-place).

While the accounts that are off take over, a session on an account read as used up leaves it with its
next request, at the same reading at which `stop` would stop it. It does not wait for that account to
turn a request away, because one with extra usage switched on at Claude would not refuse and would
start to cost money. Nor does it wait for a retry there when the proxy does not offer the account at
the moment, and the move has the kind `quota`. A request that [stops](#stops-of-the-choice) does not
wait for such a retry either, unless a [payer rule](#payer-rules) lets the account serve on. The
session then stays where it went until an account in use can serve again, or
until that account is used up too. Without a choice, and while another account in use can serve, the
[ordinary rule](#choosing-an-account) holds.

When a model runs out, four things are tried in this order: the accounts that take over, on included
quota; an account that is on and that a [payer rule](#payer-rules) authorizes; the
[replacement models](#replacement-orders), each with the pool of its own provider; the stop.

| Case | What happens |
| --- | --- |
| A session on an account outside the pool, moved there by hand or not | Its next request leaves, with no retry on that account and no wait for the cache to go idle. The move has the kind `choice` |
| A request already running | It finishes where it is |
| A Claude message thread, or a Codex socket, on such an account | It is sent back once to be sent whole, as after any [move](#when-an-account-fails) |
| A pick without a session id | Quota-pilot takes the best account of the pool and keeps nothing of the pick, instead of leaving it to the native selector |
| An offer that mixes in a provider quota-pilot does not pick for | The best account of the pool, else the first account of the other provider by id |
| Only accounts outside the pool are offered while one inside could serve | 503, "The proxy offered only accounts that are not in use. Send the message again." |
| Moving a session by hand to an account outside the pool | Refused with "account is not in use" |
| The decision panics | The first account of the pool by id, by the setting alone; with none, a refusal |

A left-out account keeps a row in the decision: `not_in_use`, not offered, with `back_at` when a time
brings it back. In the snapshot `blocked` names it, and a session on it says `switch_imminent` with
the reason `not in use`. The [exceptions](#limitations) are paths on which the proxy asks no plugin.

### Account order

The policy's `account_order` maps `claude` or `codex` to how that provider's equally ready accounts
rank. Equally ready means offered, able to serve the model, not resting and above the floor (step 2
above). Every other account keeps its default place after them. The order therefore never offers an
account that is not ready, adds a destination, starts or spends a retry, creates a stop or crosses
a provider. A provider left out ranks as before, and its rows carry no order parameters.

| `by` | Ready accounts rank by |
| --- | --- |
| `reset_first` | The default: the earliest relevant reset. One without a known reset comes after those with one. |
| `most_left` | The highest fraction left of each account's tightest limit (weekly, 5-hour, the model's own week, fresh Codex slots), before display rounding. A 5-hour window ready only through the near-reset exception still ranks on what it reads. When the ready accounts' limits differ in kind, they keep the default order (`order_fallback: incomparable`). |
| `listed` | `accounts`, a list of [opaque account references](#serving-accounts) (`acc_...`). An account missing from the list follows in default order (`unlisted`), as does one whose identity is unproven and so has no reference (`identity_unverified`). |

Equal values break by the default order: the earliest reset, then the account ID. A row whose
reset decided carries `tie: reset`, and one whose reset also equals the one before carries
`tie: id`. A listed reference matching no verified
account of that provider is skipped. Validation, preview and the decision report it as a warning
`{path: "policy.account_order[i].accounts[j]", code: "unknown_reference"}`, with `i` the
provider's place in name order. The warning never echoes the reference.

The order decides only new bindings. A session bound to an account, one the user switched and one a
retry holds keep their account. A policy edit therefore never moves a session by itself. The usual
rules still apply: a takeover commits only after a success, there is no automatic return to the
first account, and a child thread binds on its own. The same evaluator ranks the pick, the
[policy preview](#policy-operations), [model preview](#serving-accounts) and `/pool-v2`.
Given the same offers, the preview names the account the pick gets. See the
[timeline API](#quota-left-over-time) for forecast order. Each ready row's `reason_params` adds
`order_by`, plus `listed_position`, `left_percent` (most_left, which names the limiting `window`
and `order_reset_at`, the reset the default order compares, instead of `reset_at`),
`order_fallback`, `reset: unknown` or `tie` where they apply. Pool v1,
pool v2 and the CLI never carry a reference.

### When an account fails

Quota Pilot can ask the proxy to [clear a cooldown after a reset in
place](#the-proxys-cooldown-after-a-reset-in-place). Otherwise the proxy's cooldown decides which
accounts are offered, and quota-pilot chooses among them. What it adds:

1. **Classify.** Each failed attempt gets a kind from its status, error body, time to first
   response and wait (see [Where quota went](#where-quota-went)).
2. **Retry on the bound account.** After a failure with no status that lost its connection, hung
   or ran out of time, the proxy cools nothing and offers the account again at once. quota-pilot
   then keeps a Claude Code session's request on its own account for one retry, by declining the
   proxy's pick of any other until the account is offered: the proxy's next request-retry round
   (Claude Code sees one long request), or Claude Code's next try when no round runs. The retry must
   start within the retry window. A window of 0 turns the retry off: quota-pilot declines no pick
   and waits for no record, so the proxy's next offer takes the request, and the episode ends as it
   begins. After a failure with a status the proxy can cool the account.
   Quota Pilot allows immediate failover if the host offers another account. On the owner's
   proxy a second retry on the same account worked 1 time in 74, and waiting through the
   proxy's pause kept 17 requests in 55 days, about 0.03% of the quota, so neither is done.
   A success on the account ends the episode, kept; so do its retry
   spent, the retry window passing with none started, a retry that hangs, any failure that is not
   retried, and the account resting, removed or disabled (while an episode runs the account list is
   read again once older than its age in the table). Ending stops the declines and nothing more:
   the next pick follows the ranking, the bound account first whenever it is offered. The decline's
   reason, which Claude Code shows on its retry line, says what is happening: `quota-pilot: d•••
   lost its connection; retrying it now; k••• is next if needed`. The
   [retry episode](../plugin/core/retry.go) never starts for a resting account or a Codex
   session. The host and client can still make more attempts.
3. **The `hung` mark.** When an episode that began with a hang ends with no retry answered, or any
   retry in it hung, the binding is marked: its picks skip the account while another that can serve
   is offered, until a success elsewhere moves the session, a success on the account by another
   request, or a switch or route. The band announces the move before the next turn (`got no
   answer`), as for a resting account. A cancel (Esc) of the hang's running retry before any answer
   leaves the mark, so the next message goes to the other account; at any other time Esc only stops
   the turn.
4. **Move.** If the proxy tries another account, a successful turn there moves the
   session, and its switch record says why, with the last retry's failure when retries ran (see
   [quota-band](#quota-band)). quota-pilot never moves a session back on its own: the new
   account's cache is the warm one.
5. **Rest.** An account that keeps failing rests, what other proxies call a circuit breaker:
   failures that end within a failure moment of its first failure count as one (requests that hung
   from different times and failed together, or several sessions at once), and only hang,
   connection, timeout, overloaded and server failures count, the ones the proxy cools no account
   for, or only briefly; after the others (rate, quota, sign-in, model, request, other) the proxy
   holds the account back itself, for as long as it judges. A failure with no status that ended in
   under a second does not count: that is this machine losing its network more often than the
   account (a lost network fails every account at once), and resting the accounts would only move
   their sessions onto cold caches. A second moment soon after, with no success on the account
   between, rests it for the first rest.
6. **Trial.** After a rest the account is on trial until it serves: one failure moment rests it
   again at once, for twice as long as its last rest, up to the longest rest. One success ends a
   rest or a trial, and the count starts over.

A [policy](#policy-files) sets the retry window, the interval for a second moment, the first rest
and the longest rest under `recovery`, within the bounds in the table below. Each setting times
what starts after it is applied: a running retry episode keeps its give-up time, an interval its
end and a rest its end, so an edit never shortens or extends a timer already set. A reduced longest
rest caps the next rest. The Ledger's `resting` rows and a held retry's `retry_at` give those set
times.

While an account rests it ranks after every account that can serve and is not resting, whatever
their tiers, so a new session gets it only when nothing else can; its sessions move at their next
turn to such an account when one is offered (the move's kind `rest`), and stay when none is.
Requests already running on it are left alone. Rest is not a quota limit: a resting account is not
used up, a provider whose accounts all rest is not exhausted, and no fallback runs for it. Before a session's next turn leaves a resting account,
the band warns and counts that turn as cold, toward the account a failover would take now: the
best-ranked other account, not resting, not used up, that a pick has listed for the session's model
since that account last failed (`switch_back`'s evidence); with none known, no warning.

**When all accounts rest**, quota-pilot still [ranks the offered accounts](#choosing-an-account),
even if the provider has only one. The [isolated client checks](stop-proof.md) found no path
that meets the [stop requirements](adr/0014-picks-without-a-resting-last-resort.md#what-would-qualify-a-stop).
With an account off, the resting accounts in use are ranked the same way and the one that is off
stays out: rest alone neither stops a request nor brings the others in.

From CLIProxyAPI 8.1 a pick carries the proxy's ids of its request, but quota-pilot reads none
([Upstream behaviour it relies on](#upstream-behaviour-it-relies-on)), so an episode belongs to the
binding and model: the main request, its side requests and parent-following subagents all take
part, and a success of any of them on the account ends it. quota-pilot learns of a failure from
its usage record, which the proxy delivers a moment after the attempt ends: a pick that does not
offer the bound account while an attempt it was just answered with has no record waits up to the
record wait for it. When a pick answers another account, that moment is the binding's takeover
boundary: a failure of an attempt sent before it never starts a retry, as its request has moved
on. A switch, a route and a move advance the session's generation, which ends any episode, and a
record sent before says nothing of it.

**A message thread.** From CLIProxyAPI 8.0.68 a request that continues a Claude message thread goes
only to the account that answered the message it continues: the pick is offered that account
alone, so a move would be undone at the session's next continuation, and the request would fail
while that account cannot serve. So quota-pilot answers a continuation `400
thread_unsupported_request`, which makes Claude Code send the turn again without the thread, once
the thread no longer lives on the bound account (after a switch or a move), its owner is unknown
because a move has no recorded thread owner, or because it has no binding while an account is
[not in use](#the-accounts-a-pick-may-use), or the bound
account should not take it (a failure there since its last success, a retry waiting, a `hung` mark,
an account resting, used up, disabled, removed or not in use). A failure on that account in any session or model
also requires replay until a later pick lists it for the continuation's model again. With neither
a failure nor a listing recorded after restart, the continuation keeps its thread. An idle session
on a low account also sends again without its thread when the existing idle-move rule has a known
eligible, ready alternative. The
check uses the child's own binding for a subagent with its own thread, else its parent's. Before
that check, a bound Claude continuation rereads the host inventory when it is older than the
account-list age below. A failed read leaves the held inventory in use.
The turn sent again goes where quota-pilot chooses, and that session then runs without a server-side
thread on that model, as on a route.

A worked timeline, the hang of 2026-10-11 under these rules: at 22:04:17 d••• has hung for 2m 15s
and its connection drops; the proxy's next round offers d••• at once and quota-pilot answers it,
so Claude Code still waits on its first request. Had the retry answered, the session would have
stayed on d••• with its cache. It hung again and failed at 22:06:32: d••• rests 5 minutes, and the
session's next request goes to k•••, worded `↪ Switched d••• → k••• · d••• hung twice; resting,
back in 5m`.

A move the proxy made by leaving the bound account out of a pick, with no failure of it in the
binding, says why from the account's last refusal in any session within 30 minutes (the proxy's
cooldown after a refused sign-in, longer than most of its others), kept in memory: `d••• refused
sign-in`. With none, it says `the proxy did not offer d•••`.

| Constant | Value | Why |
| --- | --- | --- |
| Retries | 1, after a failure with no status | A second retry on the same account worked 1 time in 74 on the owner's proxy |
| Retry window | 10 s from the failure's end; `retry_window_seconds` 0-10, 0 turns the retry off | The account is not cooling, so the proxy's next round offers it at once and Claude Code's next try comes within seconds |
| Quick failure | no status, ended in under a second | A lost network fails every account at once: it rests none |
| Refusal lookback | 30 min | How long an account's last refusal still says why the proxy left it out |
| Hang | no response in 30 s, after waiting 30 s | Longer than any first response to a large cold prompt, far shorter than a stuck connection |
| Hang watch | 30 s with no content in the band's main step | The same span: the band warns as soon as quota-pilot would call it a hang |
| Record wait | 200 ms | The proxy delivers an attempt's record a moment after the attempt ends |
| Account list age | 5 s during retry episodes and before bound Claude continuations | Notice removed or disabled accounts without waiting for the quota poll |
| Failure moment | 10 s | Requests that hung together, or several sessions at once, are one event, not several |
| Second moment | within 15 min of the first; `rest_window_minutes` 1-60 | Two separate failures close together; one failure is not a pattern |
| First rest | 5 min; `first_rest_minutes` 1-60, at most the longest rest | Longer than the proxy's 60 s pause after a 529, short enough to lose little |
| Rest after a failed trial | doubled, up to 60 min (the longest rest); `max_rest_minutes` 1-60 | An account that fails again at once is still unwell |
| Read deadline | 3 s for each read of the proxy, and for a step's wait on the band's read | A local read answers in milliseconds; a step never waits on the proxy for longer |
| A command's done notice | 5 s, below warnings | Goes by itself and never covers a warning |

### Stop reasons

Why a request for a model cannot be served as asked now is one code ([`stop.go`](../plugin/core/stop.go)),
which the page, the band and the [terminal command](#the-terminal-command) each word from the code
alone, so the three never disagree. It is read from the decision a request would meet now
(the [preview](#serving-accounts)) and from the proxy's own account list; it changes nothing. While an
account is off, the codes and sentences are those of [the next section](#stops-of-the-choice).

| Code | When | `retry_at` |
| --- | --- | --- |
| `all_resting` | Every otherwise eligible account rests, for a new or bound session | Earliest reliable retry |
| `cooling` | The proxy holds every remaining candidate on its own cooldown, none after a rate limit for this model within 30 min | Earliest reliable retry |
| `rate_limited` | The proxy holds every remaining candidate on cooldown after a rate limit for this model within 30 min | Earliest reliable retry |
| `used_up` | Quota readings rule out every eligible account, each with a known reset | Earliest reliable retry |
| `retry_unknown` | Quota readings rule out every eligible account, none with a reset time | None |
| `mixed` | Any mix of two or more of the causes above: `counts` says how many accounts each holds | Earliest reliable retry, none when any is unknown |
| `unserved` | Checked registrations have no enabled account for this model, and no credential of another provider serves it | None |
| `disabled` | The remaining accounts are disabled | None |
| `no_offer` | No candidate and no more specific explanation | None |
| `route_suspended` | A session's next turn on a route the user chose to another provider, which `transfer: off` turns off | None |
| `route_unfit` | A session's next turn on its route, whose provider has no account on the proxy, whose target the conversation no longer fits, or whose target's context limit is unknown | None |

`stop` is `{code, reason, provider, model, retry_at?, account?, qualified, counts?}`. `counts` comes with
`mixed` only, as `{resting?, cooling?, rate_limited?, used_up?, reset_unknown?}`, and each surface
names the causes present in that order. The page: "No account free now: 1 resting, 1 on proxy
cooldown, 1 used up. Earliest retry 14:20." The band and the terminal command: `None ready · may
still start · resting × 1 · Proxy cooldown × 1 · Quota used up × 1 · Earliest retry 14:20`. Only a
mix with a resting account adds that starting now may still use it. Every surface says the retry
time rounded up to the whole minute, so it never names a minute before an account can serve;
`retry_at` itself stays exact. `reason` is the page's English
sentence, its retry time in UTC, for a reader that knows no code. A surface says nothing for a
code it does not know, but the band and the terminal command say `Stopped` when it is qualified.
`qualified` says the request would stop before anything is sent. For the
codes above it is `false`: no client path qualifies for a stop while every account is in use
([ADR-0014](adr/0014-picks-without-a-resting-last-resort.md)), so the request still goes where the
original order sends it, and no surface says that nothing was sent. This advisory leaves binding and
manual recovery rules intact.
The four route codes are the exception. Intercept stops
that turn, so the preview's decision for it has `outcome: stop`, no model, no account and no rows;
its `reason_code` is `route_suspended`, `route_no_account`, `route_too_long` or
`route_context_unknown`. The `provider` and `model` name the route's target. For Claude Code,
`leave: back` points to the band's Back button, labelled **Back to `<model>`**. For Codex,
`leave: new_session` calls for a new session. The named model and draft previews carry
these route stops in the decision. The separate `/band` and `/session` stop fields report
account availability and do not predict interception of a held route.

For each registered, enabled sign-in, take the latest of its rest end, applicable exhausted
window resets and known proxy cooldown (`unavailable` with a future `next_retry_after`).
Use the earliest of those times across sign-ins. Omit the time if a relevant reset is
unknown. Recompute at expiry. A ready candidate clears the advisory. A 429 alone says
nothing about remaining quota. Model-only cooldowns are invisible in the host inventory.
A later success clears live rest without rewriting prior failures or moves.

#### Stops of the choice

While a provider is [limited](#the-accounts-a-pick-may-use) and nothing in its pool can take a
request, the request stops before anything is sent, `qualified` is `true`, and `account` names the
account the time belongs to, or the only one in use. The code is that of the account that is back
first; a hold of the proxy with no known end counts as ending now. Without any time it is the first of
`used_up`, `signed_out`, `disabled` and `unserved` that applies. An account that is no longer on the
proxy has the code `disabled` with a sentence of its own, and comes after every account that is there.
It counts as removed only when none of its sign-ins is left. Quota used up without a known reset stays
`used_up` here.

| Code | The sentence, after `quota-pilot: Claude has stopped.` | Status |
| --- | --- | --- |
| `used_up` | `Only a••• is used, and its 5-hour quota is used up until Dec 23, 14:30 UTC.` For several: `The 2 accounts in use are used up. a••• is back first, Dec 23, 14:30 UTC.` | 400 |
| `signed_out` | `a••• is signed out. Sign it in again on the proxy.` | 400 |
| `disabled` | `a••• is off on the proxy.` For one that was removed: `a••• is no longer on the proxy.` Also when every account the choice names is gone, switched off or not | 400 |
| `unserved` | `a••• does not serve this model.` | 400 |
| `accounts_off` | `All its accounts are off.` With a `back_at`: `a••• is back Dec 25, 08:00 UTC.` | 400 |
| `cooling`, `rate_limited` | `The proxy holds a••• back until Dec 23, 14:30 UTC.` | 503 |

A quota used up for one model only names that model (`Fable 5.2 has stopped.`). When the accounts in
use are held for different causes, the sentence is `None of the 2 accounts in use can serve now.`
Every sentence ends with `Change it on the Quota Pilot page, Settings.` and is English in every
language, like all messages of the plugin.

*Signed out* means that the account's last failure was a refused sign-in within 30 minutes, the proxy
does not offer it, and no quota reading has succeeded since. A 402 or 403 does not count, nor does a
quota reading that was refused.

There are two places. **At the front door** (`frontStopLocked` in
[route.go](../plugin/core/route.go)) the interceptor stops every kind of request, a subagent, title,
compact or token count included, judged by the model that will really run. It answers 400 on every
supported proxy, which Claude Code and Codex over HTTP show at once ([what the clients
did](stop-proof.md)). It lets the pick decide what can end within minutes, what only the offer
tells, a model whose provider its name does not say or that another provider serves too, and a model
that a payer rule may serve. **At the pick** the plugin sees what the proxy really offers. Its
refusal carries the status and a body in the client's own error form. CLIProxyAPI 8.1 answers with
both; 8.0 knows neither field and answers 503 with the reason.

The evidence is at most a minute old. When what stops a request was read longer ago, the request
first reads the quota, waits up to 2 seconds and shares that read with every other one waiting.
This lets the plugin detect an early reset at the cost of one read a minute per account while
requests arrive. A read that a [blind pick](#choosing-an-account) made a moment ago does not put this
one off, and the two together ask for an account at most once a minute, also when the read fails.
A stop by the setting alone reads nothing. If the read fails, the last reading counts until it is
stale, and after that the account is tried. Nothing waits for the provider's own refusal, because an
account with extra usage switched on at Claude would not refuse and would start to cost money.

### Running another model when one is used up

A replacement changes the model a session uses. A switch of accounts keeps its model.
The plugin observes Google products but never routes to them.

#### Replacement orders

Each requested model has one ordered list in `policy.fallback_map`. An exact
`provider:model` takes precedence over the longest matching `provider:prefix*` and
then `provider:*`. An empty list stops the search. A target never brings along its own list.
The route, [model preview](#serving-accounts) and [policy preview](#policy-operations)
use the same walk in [replacement.go](../plugin/core/replacement.go).

1. A native main turn needs an authenticated caller and an unambiguous session root.
   A session header alone grants nothing. The source must have a known set of serving
   accounts and fresh evidence that each is used up. A valid pending manual payer choice,
   then an eligible automatic [payer rule](#payer-rules), can keep the original model.
   The pick still has to verify the execution, permission and actual offer. A preview
   assumes no payer authority. The owner's band uses the last joined request's facts.
2. Walk up to eight rows of that list once. Skip an unregistered target or a target spent
   across its serving accounts, including a shared limit. Skip a suspended question.
   Unknown membership, missing or stale quota evidence, unknown context size and a turn
   over the limit stop the walk. The first usable local `auto` step wins. The first
   actionable Claude to Codex `ask` stops for the band's choice. No step replays the turn.
3. The first eligible local target can serve the very first turn. The plugin keeps the
   choice provisional for up to 15 minutes, separate by caller, protocol, root, requested
   model and session generation. Interception rechecks the walk and fit before dispatch.
   Only a correlated main success commits a still-current choice. See [route identity](route-identity.md).
4. The route stays in memory. The effective sequence of provider, model and mode through
   the winning step determines its priority. A change to that sequence ends the route on
   the next matching request. Later steps and unrelated edits leave it intact. A spent
   or unserved target starts a new walk from the original model. A healthy source resumes
   after the return idle interval. Only main turns renew the interval. Zero disables idle
   return. A restart requires a fresh decision. A Codex compact runs on the route its thread
   already has and changes nothing about it ([Compacts](route-identity.md#compacts)).

#### Existing manual routes

In `suggest`, the verified Claude Code owner sees a question when the pre-route walk
stops at an eligible Claude to Codex step. A verified read opens the episode using the
same session sequence and reset tolerance as reminders. No request waits for the answer.
The band discloses the exact receiver, future full history and tool data including side
requests, cache risk and **Back to `<model>`**. A session whose owner cannot be verified gets no
question; its stop row keeps the retry time and adds that no switch is offered.

**Use `<model>`** and **Keep `<model>`** are conditional commands on the band resource.
Both use the session's existing owned command history. A press checks boot, owner,
generation, episode, requested model, rule through the chosen step, receiver, registered
serving accounts, transfer mode, fresh exhaustion, payer precedence, quota and context fit.
The press and the before-auth interceptor each read `host.auth.models` directly.
A missing or unreadable registration cannot authorize a transfer from a cached list.
An unanswered read refuses only that **Use `<model>`** or request and ends no choice; **Keep `<model>`**
still applies. A failed live read leaves the shared registry as it was. A refresh that gets no
answer empties it, so the serving view, payer and account checks fail closed as before. A
pending question and an accepted choice wait for the next answer instead: the question still
expires when its own window passes, a running route's next request reads the registry live, and
a route paused by Off stays paused.
A changed choice expires and stays on the band until **OK** or a new episode. A refusal
or **Back to `<model>`** suppresses the same question across polls and restart. A confirmed refill or
new quota cycle ends the episode; the answer then no longer suppresses a later question,
but its row stays until **OK**. An accepted route that stops qualifying (the model changed,
quota came back, the order changed) shows as ended with that cause at once, before any new
question. Only a request already rewritten to Codex is stopped then; any other request goes
to the model its client asked for, and the next request removes the route.

Only **Use `<model>`** starts a user route, for future turns. It skips the menu's cold-cache
confirmation. The router and interceptor check the choice again using the actual request
size. Side requests follow the main model's rule. A stale rewrite stops before dispatch.
**Back to `<model>`** ends the route. A move to another Codex account inside the route, by hand or after a
limit, keeps the accepted choice, which cannot be pressed again. Only actual starts and ends
enter route history. Neither pending nor accepted authority survives restart. A declined or
ended episode can be restored without any authority to send a turn.

The independent switch menu reads `/v1/models`, retaining its last successful answer
on refresh failure. It disables the current destination and offers the newest model
per recognized line, up to three per provider. It needs no replacement rule. Both paths
affect the whole session and neither guarantees tool support after translation.

#### Transfer mode

| `transfer.mode` | New question | Switch menu | Existing cross-provider route |
| --- | --- | --- | --- |
| `suggest` | Available when eligible | Available | Runs |
| `manual` | Hidden | Available | Runs |
| `off` | Hidden | Hidden for another provider | Suspended |

**Back to `<model>`** stays available. Only `suggest` accepts a positive reminder threshold.
See [ADR-0015](adr/0015-ordered-replacements-and-confirmation.md) and the
[manual route tests](../scripts/test_manual_routes.py).

#### Low-quota reminders

`transfer.remind_below_percent` defaults to 0 (off). With a threshold from 1 to 50,
`core/reminder.go` reads the canonical requested model's serving groups and preview.
It takes the least remaining fraction across applicable windows per account and the
greatest of those fractions across accounts. Duplicate sign-ins share one reading. Only
accounts [in use](#the-accounts-a-pick-may-use) take part, so one that is off neither silences
the reminder with what it has left nor causes it.
An exhausted account contributes zero. An alternative with quota still counts during a
temporary rest. There must be a usable account and fresh, complete, comparable evidence.
The five-hour start floor, refill exception, extra usage and Google observations play no part.

Only a positive result strictly below the threshold qualifies. The result carries the
limiting window, observation and reset times, and expires at the earliest stale or reset
boundary across the evidence.
Only verified `/session` and `/band` reads attach an episode to the session. Its key uses
the requested provider and model. Stale or missing evidence hides the fact. Recovery to
the threshold, a new cycle or a changed threshold rearms it. Disabling clears it. Other
settings reloads preserve it. Open episodes are saved with the session, so a restart in
the same cycle keeps the id. A threshold changed meanwhile closes them. Session expiry
discards them.

The band dismisses an episode locally. `quota-session watch` prints each episode once
and `show` reads the current fact. No read consumes another client's warning. There is
no push service, provider request, route, consent or command attached to a reminder.

### Reading quota

Quota comes from response headers (Claude's `anthropic-ratelimit-unified-*`, Codex's `x-codex-*`)
and usage polls. The plugin polls enabled Claude and Codex accounts at startup and every
`idle_poll_minutes`, using the host for provider requests. All callers share four workers.
A usage request covers all windows returned for one seat. Enabled sign-ins can share a read
when they have the same [serving account reference](#serving-accounts) and none has an
[unresolved refusal](#management-routes-and-the-page). For Claude this requires
matching account and organization UUIDs. For Codex, both the workspace and user must match,
and the token must name the same workspace as the sign-in. Without a verified seat,
each sign-in uses its own token for a separate read. A label, `same_as` or a matching window
`scope` alone cannot establish that two sign-ins share a read.
[Reporting groups](#where-quota-went) can span multiple seats.

Polling pauses after 15 minutes without any request, because a plugin turned off in the config is
never told, and resumes with the next one. A successful or rate-limited usage poll sets a
one-minute minimum between shared request starts for that seat, even across sign-ins.
During separate reads each sign-in has its own wait. Sharing resumes with the most recent
of those waits still in effect. Response headers do not start that wait.

A blind pick, a request that would [stop](#stops-of-the-choice) on an old reading or an idle route
waits up to two seconds for readings, `/pool` and `/pool-v2` ten
seconds and Refresh twenty seconds. Each caller waits from when it asks. Leaving that wait does not cancel
another caller's read. The plugin limits each provider operation to twenty seconds and rejects
answers after that deadline. A queued request can start while a caller still needs it. Quiesce
and shutdown cancel queued and active reads and wait for host callbacks before saving state.
Registration or reconfiguration resumes polling. A timeout leaves the last reading
and its original observation time in place.
[Refresh](#management-routes-and-the-page) reports which reads failed and why.
Only explicit Claude and Codex adapters can request a sign-in for polling. The host echoes the
requested index, so matching it cannot detect a file replacement. Polling stops if the echo
differs, the login repeats a top-level field or a returned `type` or `provider` disagrees
with the adapter. Observing another provider's traffic gives no permission to poll it.

A usage answer can withdraw a limit with an explicit null, a replacement in the same
slot or a scoped list that no longer includes it. Claude may name all its windows as null.
A null Codex `rate_limit` or two empty slots rule out windows in that scope alone,
whether shared or named. A slot is empty when it is null or gives zero use, a zero length and no
reset. A missing header or an empty slot in headers proves no absence.

Each limit is read on its own. One that a usage answer or a response's headers give illegibly
keeps its last figure, marked stale at once, or stays unknown without one. So does a limit a usage
answer should name and leaves out: Claude's 5-hour and weekly windows, the shared Codex
`rate_limit`, and a slot of a Codex scope it names. The valid limits beside it are taken as usual,
with the plan and credits. When a list has an entry whose limit cannot be told, it rules out
nothing, and the limits it could have meant and does not give go stale. An entry named in letters a
family cannot carry is a limit of its own that is not shown. Two entries of one Codex family in a
usage answer make that family illegible. In headers, where a WebSocket turn can spell a family two
ways, the later reset stands, then the higher use, and two different lengths make it illegible.

A limit lost this way leaves its account's quota unknown, whatever the limits beside it say, unless
one of those is used up: a limit of the whole account for every model, a Claude model's own week for
that model alone. That outlasts a restart and ends when an answer reads the limit or rules it out. A
Codex slot an answer ruled out is not lost when a later one leaves it out. A lost limit is not
absent: an older answer that ruled it out no longer counts. A Codex slot takes any length, so while
one is lost no shared limit is absent. A late answer cannot settle a loss newer than itself.

The sign-ins to one provider account share these limits, so the newest word on one stands, whichever
sign-in it came from: a limit read by one and lost since by another is lost. A limit read at zero
stays used up until its reset, unless a newer answer gives that same limit illegibly: then it is
unknown. A free reset can refill an account before its reset time, so an old zero proves nothing
once the newest answer cannot be read. An older figure beside a newer answer that rules its limit
out leaves the account unknown.

An answer that gives no figure and withdraws no window it always names is `unreadable`: every last
reading and the Codex credits stay, marked stale. It loses only those limits and the ones it gives
illegibly. Transport errors and HTTP failures leave those readings to age from their original
timestamps. A late response cannot replace or withdraw a newer observation. Everything else it
tells still counts.

A missing or null Codex `additional_rate_limits` list says nothing about family limits.
An array rules out omitted families except `code-review`. The WebSocket bridge reports that
limit separately in `X-Codex-Code-Review-*` headers. If the array omits it, an existing reading
ages from its original timestamp and accounts without a reading stay unknown. An explicit
`code-review` entry follows the usual slot rules. Naming both slots, including explicit nulls,
can rule out other durations in that scope.

Claude headers report a fraction. Claude usage answers and both Codex sources report a
percentage. Finite use at or above the limit leaves zero, including on a 429. Negative
or nonnumeric use is invalid. A zero reset timestamp or countdown gives no reset time.
Codex uses a positive absolute timestamp first, then a positive countdown if available.
An updated count in the same window retains its last known future reset when the reading
gives none. For a shared week that deadline still drives ranking and the next reset check
and appears in the snapshot, band and pool. A first reading without a reset leaves it
unknown. The snapshot omits unknown `reset_at` and `back_at`
times. The log records only reported resets. Saved windows mark inherited deadlines so a
restart cannot turn one into evidence for a clear.

Fable's own weekly limit comes two ways, as
Claude Code reads them: in the headers as the window `7d_oi`, and in the usage endpoint as a
`weekly_scoped` row of `limits` named by its model. A previously read model window without its own
response key, such as Fable's, stays when `limits` is missing; it goes only when a usage reading
includes a `limits` array and leaves it out. A Claude account's plan
is read from its profile (the provider's own name for it, `plan_display_name`, else told from the
profile's other fields). A profile check is due on first use, after an hour or when a window
starts over. Refresh also requests one if the last successful profile check began at least
a minute ago. A usage failure does not prevent a profile check while time remains.
When the profile tells a new plan, the usage read just before it counts as the new plan's: the
change is dated to that request and its figures start the new windows.
Only usage answers update the Codex plan and credits.
All UI text displays underscores in Codex plan names as spaces. This includes the Ledger,
Usage scope tooltips, Forecast account lists and the band's account
text and quota pane. State, plan history and all JSON outputs, including the management and band
snapshots, Usage, Forecast timelines and the `/pool` and `/pool-v2` documents read by `quota-pool`,
use underscores in the plan name. The last
readings survive a restart in the [saved state](#files), marked stale as they age.

The management snapshot keeps the actual Codex duration in seconds, the primary or secondary
slot and any named family in a usage answer or forwarded headers. Each reading has an opaque
scope, a share of the limit left, its source and observation time, and a reset when known.
The provider groups the accounts. A window's `coverage` is `measured`, `stale` or `confirming`.
A missing window is unknown unless `absent` names it. The plugin checks freshness when it
builds the snapshot, using the [pool's age limit](#the-pool). While a drop within a window awaits confirmation,
`coverage` is `confirming` and `stale` still describes the figure in force. When the effective
reset differs from the reported reset, `rolled` marks the refill. Codex credits have a separate state,
balance left when known, read time and freshness.

The weekly view uses `5h`, `7d` and Claude model weeks such as `7d_fable`.
The full window view keeps duration, slot and family so a 30-day limit or a Codex
family limit cannot be mistaken for a shared week. The saved state holds every window with
the weekly readings. Credits stay in memory.

The live state and the report follow one set of window rules (`core/window.go`):

- A change of plan or duration starts a fresh series of live readings for the affected limit,
  even when its new reset is sooner. Reset times within two minutes (`WindowJitter`) of the
  window's original reset belong to that window. Outside that tolerance
  an earlier reset is late and a later reset starts a new window.
- Within a window the highest accepted reading stands. A response older than a reading already
  accepted for that window, including a pending fall, contributes no quota to live state or the
  log. A late request still contributes its tokens. Reports continue to read historical logs
  in timestamp order.
- Within the same window, a fall of more than 5 percentage points waits up to 5 minutes.
  The window starts over if no further reading comes or the last reading is at or below
  the midpoint between the high and the fall. Otherwise the fall was a late reading.
  The same method can confirm the fall early with a reading at or below that midpoint
  at least a minute later. If the fall reported
  a reset, early confirmation must report one too. After a start-over, readings above the
  midpoint within 5 minutes are late.
- For an hour after a plan change, a fall of any size can start the window over once it settles.
  [Clearing a cooldown](#the-proxys-cooldown-after-a-reset-in-place) requires stronger evidence.

While a fall within the same window waits, the previous figure stands. The snapshot's
`confirming.remaining` gives the new balance and `confirming.by` the latest decision time.
No extra read is scheduled.
Refresh and background polls can confirm each other's readings. Response headers can
confirm other response headers.
A fall read at or after the window's reset time, naming no reset, is the window ending,
and has no `confirming`.

#### The proxy's cooldown after a reset in place

The proxy turns a refusal's `retry-after` and quota headers into a cooldown of its own on the
account, which a later success does not end and a restart keeps. A reset in place, which the proxy
cannot see, does not end it either: after a manual reset the proxy went on refusing every request
for a model on every account for days, while quota-pilot read them as having quota.
A fresh reading must show a fall of more than five percentage points from the highest valid
usage before the previously reported reset. A reading too old for ranking can still establish that high
after an idle spell. An invalidated reading cannot. The readings must match on provider,
account, scope, family, slot, duration, plan and reading method. When a poll and a header
report the same high, the window retains each method's own reported reset across restarts.
A higher reading or a new window replaces both methods' evidence of the high.
For an unchanged reset, the earliest and latest reported resets in the comparison must fit
within `WindowJitter`. Agreement from the other method cannot confirm a fall early or cancel
a pending or confirmed clear. The high, fall and any early confirmation must each supply a
reset time. An agreeing count without one leaves the decision pending or keeps an existing
clear intact. Without early confirmation a qualifying fall settles after the five-minute
wait, even between the default ten-minute polls.

The drop and a later reset date can arrive in separate readings. An undated drop cannot
lift a cooldown. It keeps the dated high across restarts until the same method reports
a date or the original deadline passes. Use above the midpoint between the high and
the drop cancels that evidence. The original date still requires a dated fall.

For a later reset, subtracting the window duration must put the start between the high
and the first reading with that date, allowing for `WindowJitter`. The Ledger takes the
new window immediately. The one-minute confirmation and five-minute wait start at that
first dated reading. At confirmation and again before the clear, the date may advance
by the elapsed time since that reading, with `WindowJitter` in either direction.
A date within two seconds of a ten-minute mark allows ten more minutes for an earlier
start or a forward step in the date. A later date after a confirmed same-date fall
keeps the pending clear while the refill holds and the original deadline is still ahead.

A restart keeps the comparison for a moved reset and the five-minute guard against late readings.
A reading rejected as belonging to an earlier window leaves the comparison intact. A
contradictory reading in the new window cancels the comparison but can establish a high
for the next fall.

No extra poll is needed. A clear waits for the shared read to finish, including any
Claude profile check, because a change of plan invalidates the comparison. If the drop is
still fresh and that window has quota left before the original reset, quota-pilot calls
`host.routing.reset_cooldown` once for each credential whose reset is confirmed, using its
own auth index. A zero on another window or sign-in does not block that call.
After a clear that works it reads the host's account list again, so the page and the band drop
the cooldown at once.
Missing or contradictory evidence, a credit change or elapsed time without a measured fall
cannot trigger a clear.
A clear that fails is the plugin's last error until a clear of that account works. A window that starts over at its reset
time needs no clear, nor does one read less used at or after it with no reset named: the cooldown
the refusals set ends then, or holds for another window that has not reset. Why quota-pilot makes
this one change to the proxy's state:
[ADR-0012](adr/0012-quota-pilot-clears-the-proxys-cooldown-after-a-reset-in-place.md).

### Where quota went

Every request is logged (`usage/YYYY-MM.jsonl`, three months) with its session, account, model,
tokens, whether it came from another device, and the service tier it asked for (`auto` when it named
none) and the one the provider reported (Codex sends Fast as `priority`). The ChatGPT backend that
answers a Codex account signed in with ChatGPT reports `default` whatever tier served the request
(Fast measured 1.5x as fast and still read `default`), so its report is not kept. Each rise of an
account's weekly reading is shared among the requests since the previous rise, weighted by tokens
(output 5x, cache write 2x, cache read 0.1x), model tier and speed: Codex's Fast counts 2.5x, as
Codex's pricing says, and Claude's fast mode 0, as it draws on usage credits, not plan limits, so a
rise read beside only fast-mode requests is use elsewhere. A
rise no request explains, such as use on claude.ai or another tool, is reported as not matched to
a request; what the first reading already showed used is reported apart and never split. A range is
known only from readings inside it, so an account without one shows as unknown, not as 0%.

Each attempt has one line, on the account, provider and model that served it. The proxy hands
quota-pilot an attempt's usage record at least once: one handed over again is dropped by the
proxy's id of its execution, of which the last 4,096 are held in memory and never written. Where
the request's interception told, the line also keeps the model the client asked for (`rq`), the
client by the protocol it spoke (`cl`: `claude` for the Messages API, `codex` for the Responses
API, `other`) and whether a [route](#running-another-model-when-one-is-used-up) sent it to the
model that served it (`rt`: `none`, `auto` for a fallback, `user`). A request the plugin never saw
arrive has none of them, like every line written before these keys: the report says not known and
guesses nothing. `v` is the accounting method a line was written under (1 from this build), and
`ep` the weekly window the attempt began in, by the reset its account's last reading reported,
absent when no reading reports one or the reported reset does not hold the attempt's start (it
has passed, or lies more than 7 days after it).

Tokens are kept by kind as each protocol counts them. Input is what neither read nor wrote the
cache: Anthropic reports the three apart, OpenAI-style and Gemini-style providers count cached
tokens inside the input. Output holds its reasoning: Anthropic and OpenAI-style providers count
reasoning inside the output, as does anything the proxy's OpenAI-compatible executor answered
whatever its provider is named, and Gemini-style ones beside it, so it is added there, once. `rs` is the
part of the output spent reasoning, where the provider tells. A tool's own model (Codex's image
tool) reports its tokens in a record beside its attempt's. That record becomes a line that is no
attempt (`of`: the model its attempt ran on) only when it names the request, session and account of
an attempt that already answered, another model, and no response model. Any other record stays an
attempt of its own, as the proxy reported it: one under a request id that was used again (a
connection that keeps one id for every request), one of a request the plugin never saw arrive, one
on another account, a failure. Nothing is joined by time, by a label or by a session alone. What a
Gemini tool call adds to the prompt reaches the plugin inside the input, so it is not told apart.

The report's `attempts` tell how the scope's attempts ended, apart from the tokens in
`composition`: `total`, `failed`, the failed ones by kind (`reasons`) and `paths`, one for each
client, requested provider and model, serving provider and model and route, with its attempts, its
failures and its tokens. `reasons` is absent when no attempt failed. A path's requested provider is read from the requested model's name, and
is empty where the name tells none. In every token sum `input`, `output`, `cache_read` and
`cache_write` add up to everything run; `reasoning` is the part of `output` spent reasoning and
`tool` the part of all four that tools' own models ran. A tool's line adds tokens and no request.
`usage/session` answers the same `attempts` for one session.

Among all providers (`account=all`), a session whose attempts were asked for or served on more than
one provider also carries `legs`: its paths as above, first first, each with `first` and `last`, when
its first and last attempt ran. Each attempt sits on the one leg that served it, so the legs add up
to the session's attempts and tokens; a tool's tokens join the leg of the attempt they ran within. A
session that kept to one provider has no `legs`, and a provider's or an account's report has none,
so those answers are as before. Quota stays where the split put it: `used_by` names each provider's
part in that provider's unit, and a provider where no measured rise covers the session's requests
there has no part, not a zero one. Nothing is added across providers, and the weights the
split uses (model tier, Codex's Fast as asked, Claude's fast mode) are the ones above, for every
line whatever its method version.


Asked for a model's own week (`kind=7d_fable`; never with the 5-hour range), the report runs the same
split over that window: each line's weekly reading is its `x` reading of that kind, and only a
request to that model is a request, any other a reading alone; the failures, retries and moves it
lists are that model's alone. The window is watched from an account's first `x` reading, so what that reading showed is reported apart, as used before the first reading, and
never split. Its figures are parts of one account's Fable week: a Fable request counts in both
windows, so they never add to the weekly ones.

A failed attempt is logged too, once, on any provider's account, with its kind (`f`: request, model,
quota, sign-in, hang, connection, timeout, overloaded, server, rate, other), its status (`st`), how
long it waited (`w`, ms) and its time to the first response (`ttft`, ms, absent when none came),
never its error text: as its request line when it ran tokens (a Claude stream that broke after
`message_start`), as its quota reading when it carried one, else as a line of its own. A request
the proxy turned away itself, with no account tried, is no attempt and has no line. A successful request's line has its
`ttft` too, and `fw`, the client's wait from the request reaching the proxy to that first
response, which covers every failed attempt before it: a lower bound, as the attempt's own time
before it is sent is not measured. `ttft` is what the proxy records: for Claude the first response
bytes, an error body included; for Codex the first token event, else the first packet. Each change
of a session's account is logged as an event line (`ev: move`, its kind and cause, from and to).
Counters are event lines no report reads, kept so a later audit can tell how often each mechanism
acts: `decline` (a pick declined to keep a retry on its account), `replay` (a thread continuation
answered `thread_unsupported_request`), `pick-read` (the blind pick, or the request about to
stop, that started a quota check, excluding others that joined it),
`cooldown-clear` (the proxy asked to clear an account's cooldown, and whether it did), `route` and
`route-end` (who started or ended a route, and why it ended: `policy` when an edit dropped its
step) and `refused` (a band command the
plugin refused, with the reason). A
quota reading's line also keeps Claude model weeks, such as Fable's, as `x` (by kind,
the used share and the reset in ms: `"x":{"7d_fable":[0.6,1797465600000]}`), which
[quota left over time](#quota-left-over-time) reads.
Failure lines with neither tokens nor a reading, and event lines, are left out of every report's
totals and shares, so none changes by them: a failure counts only among the report's `attempts`,
and an event nowhere. A session with failure or event lines in the range
and no request line (every attempt failed, as in a provider outage) gets a row of its own all the
same, under its project and after the sessions that ran, with nothing used and `no successful
request` in place of its share, so its detail opens. The detail lists the session's failed
attempts, retries and moves (`events`), each with its own line's model, as `Failures and moves`:
from the range's start in the 7 and 30 day ranges, and in the week and 5-hour ranges from seven
days back (or an account's older counting start), whenever the window began.

The kind is read from the status, the error body, `ttft` and the wait, in that order: a client
cancel (499) and what the proxy itself reads as the request's fault (`core/faults.go`, pinned
against the proxy below) are `request`; a model the account does not serve is `model`; a 429 while
the account reads as used up, by that response's own quota headers too, is `quota`; 401, 402, 403 and a refused grant are `sign-in`; no
response within the hang time (see the constants under
[When an account fails](#when-an-account-fails)) is `hang`; then a lost connection, a timeout, a
529, any other 5xx, a 429, anything else. A failure on `/v1/responses/compact` is `request` unless it is a
sign-in, a 429 or a Cloudflare challenge, as the proxy leaves the account alone after it.

The report applies the [window rules](#reading-quota) to logged readings. A plan change has
its own log line, after which a request's use is learned anew and the current week counts from
where it started over. In the report's last 5 minutes, a drop within the same window
waits unless confirmed early. A later reset starts a new window immediately, even while
the [cooldown check](#the-proxys-cooldown-after-a-reset-in-place) is pending.
Days are the page's: it sends its time zone, and days, ranges and session
timelines follow it. Use read across midnight counts in the total, on no day, and the days it may
lie on say their figure is a floor, or not known.

The report keeps identities for 100 days so a new login can count with an old one. It
groups Claude sign-ins by `account_uuid` within `organization_uuid`, keeping personal and
Team seats apart. Both fields are required. It groups Codex sign-ins by workspace
(`account_id`). While the proxy holds multiple sign-ins, the snapshot names the representative
in `same_as`. Reports prefer a sign-in the proxy holds, then one that is enabled.
Among otherwise equal sign-ins, a quota read refused with HTTP 401 puts that sign-in
behind the others. The most recently seen identity breaks ties. The Ledger, band and
schema 1 pool count the group once. The
[serving view](#serving-accounts) and [quota reads](#reading-quota) distinguish Codex workspace
members. When two masked labels would read alike, the report adds letters, then a number.

The report reads the log from memory: the last 38 days are read from the files once, shortly
after start, and each line is added as it is written, every account's in time order. A report
then hands each account's lines of those 38 days to the split, which copies and sorts them and
passes over the lines outside its range. Where a session's folder belongs is looked up again after
ten minutes. A busy machine gives the proxy, a background service,
little CPU, so a report that did all of this anew took seconds and grew with the log. The page
waits 30 seconds for a read; one that fails keeps what was read before and says why.

Over 5 hours the same split runs on the 5-hour readings: each account's running window, and the
windows of the last day, told apart by the reset each reading names. For an idle account Claude still names a reset, a later one with
each reading: a window that used nothing and served no request shows as not running.

Each session has one record ([Files](#files); kept as long as the log and apart from it), filled by
whichever source knows it. The plugin reads no file of a client's
([ADR-0009](adr/0009-quota-pilot-reads-no-claude-code-file.md)): what it knows of a session is
what its requests, its band and its [companion](#the-terminal-command) say. Its title is the
current one from the band on any device (the user's rename, else Claude Code's title); until it has
one, the first line of its first request, at most 60 characters with control and format characters
dropped. The folder it started in, how it was run and its first request come from its own
requests: Claude Code's system prompt (from 2.1.328, a system message) and User-Agent, Codex's
environment context and originator. A session without a reported project or folder (the
SDK, `claude -p` started by a program, an older client, a request that names no session) has no
project, and the page says so: "Project unknown", never a guess.

A companion may name the project of one session: the one its key owns, as `/session` decides it
(see [The owned session](#the-owned-session)). With `X-Quota-Project`, a project name alone,
and `X-Quota-Repo`, a remote as `host/owner/name`, on a read that answers with that session, the
record takes them; a read that names another session, a session another key also used, or a key
that never ran the session is answered as before and changes nothing. A value with a path
separator, a name of only dots, or a remote of another shape is dropped whole. Any `X-Band-*` or
`X-Forwarded-For` on that read is ignored, so a companion places no session on a device. The band
places a session first, then a folder of the proxy's machine its requests came from, then the
companion: a session either of those placed keeps its project whatever the companion says and
whichever reads first, and what the companion said goes once the band says where the session runs.
Any other session shows the companion's name, and its remote joins it to the same project as on
other devices; a session it did not name in the same folder shows under that name too.

A request came from another device when the last `X-Forwarded-For` entry (which a reverse proxy
such as Tailscale Serve appends, so a client cannot forge it) is not one of this machine's
addresses; a container on this machine that reaches the port directly is not told apart.
quota-pilot looks up the address apart from the request and shows the first DNS label. For
`100.64.0.0/10` it asks Tailscale's MagicDNS at `100.100.100.100` for up to one second because the
system resolver can miss those reverse lookups. If that yields no name, the system resolver gets
the rest of the five-second limit. All other addresses go straight to the system resolver. A
failed refresh keeps the last known name. A session's device and what ran it are two tags on the
page.

Sessions are placed in projects by their repository. The band names it by its remote
(`github.com/owner/name`), the same on every device and in every worktree, and a session no band
named in one of that device's folders, as a Codex session, joins it. Otherwise a session that ran
on the proxy's machine (its requests came from here and no band placed it) is placed by the nearest
`.git`, `.jj` or `.hg`, with worktrees (relative ones, and those of a bare repository) under their
main repository, remembered once the folder is gone. A folder outside any repository is its own
project. Windows paths use forward slashes and uppercase drive letters, including paths loaded
from saved sessions. The proxy skips local lookup for sessions the band placed, paths from another
system or device, and network shares, including mapped drives. It uses the reported repository
root or, failing that, the folder. If a worktree's `.git` points to a share, the proxy infers the
repository from that path without reading the share. A project
is shown by its folder's name, and a repository known by its remote by the remote's own name
(`github.com/owner/name` as `name`), whichever of its folders the report keeps, so a copy a tool
keeps in a folder named by a hash shows as the repository. A repository known by no remote on
another device stays that device's own; one path on two devices is told apart by the repository's
remote, else the device's name, and two repositories of one name by their parent folders where
their folders carry that name, else by their remotes. Codex counts only what goes through the
proxy, as Claude does, so [connect Codex](connections.md) to it.

### Quota left over time

`timeline` answers what each provider's accounts had left over the last 7, 14 or 38 days (38 is all
the report holds in memory), how fast it went, and that pace continued a week ahead. It reads the
same log through the same [window rules](#reading-quota) as the report (`core/timeline.go`), and
asks no provider. These rules describe the timeline response. [The page](#the-page) uses its
history and burn rates to project Claude and Codex locally, including across plans.

- **An account's line** is its readings of one window, in time order: a reading is kept when it
  begins a window or rises, a fall once it settles as a reset in place, and a window whose reset
  passed starts again with nothing used. A later reset marks a new window (`begin`).
  Only a fall within the same window gets a mark for a requested reset (`reset`, at most
  5 points used) or a changed limit (`limit`, more than 5 points used). Past 30 minutes
  without a reading the line is the last reading, not a known figure, and the stretch from just
  after that reading to the next is `unread`; polling pauses while the proxy is idle, so a quiet
  night is unread.
- **The pool** of a provider adds its accounts' figures, in parts of one account's window: 2.5 of 4
  is two and a half accounts' worth left of four. It counts the accounts the proxy holds and uses,
  each provider account once, and one it no longer holds until its last line, at that line's figure.
  A disabled account is left out over the whole range, as the pool leaves it out: its line, its
  share of the pooled history and its use in every pace go with it, while a removed one counts
  until its last line. An account that is [off or new](#accounts-in-use) is left out the same way
  while that lasts. One in use until a time, or taking over, is in. Of two users of one Codex
  workspace, which count as one account, only the readings of the one in use count. Accounts on
  different plans can have different capacities for the same percentage.
- **A model's own week** (Fable's, from `x`) has a view of its own: each account's figure is the
  lesser of its week and the model's, as a pick judges it, and the pooled line begins where every
  account it holds has a figure of the model. The week in force at a model's first reading is
  estimated before it: it began a week before its reset with nothing used, and the first reading's
  use is spread over that account's requests for the model, weighted as the report weighs them;
  with none, the week begins at that reading. Earlier weeks stay empty.
- **The burn rate** at a pace (the last 1, 3, 6 or 24 hours, or 7 days) is the use within it, each
  rise spread evenly since the reading before, and a window's first reading since the window began
  when the reading names it (a 5-hour window begins at its first use); a fall is not use.
- **The forecast** continues each pace for a week. It uses the soonest weekly reset first among
  accounts with quota left in every [logged window](#reading-quota) the view tracks.
  [Live picks](#choosing-an-account) can also see shared limits outside the log. A week refills
  at its reset and each week after. A 5-hour window refills five hours after its first use.
  `empty_at` is when no account can serve, and `back_at` when one can again. A 5-hour
  window refilling while every week is used up
  does not count. `week_empty_at` is when the week runs out, the pooled figure (for a model's view
  the lesser figure it shows) first reaching nothing, and `week_back_at` when an account can serve
  again after that; a used-up 5-hour window can bring `empty_at` well before it, or without it.
  It is the pace continued, not a guess at the work ahead. A model's view holds only the accounts
  whose registration lists one of its models, where the registration is known, as a pick of that
  model counts them. A reset at or before 1970, such as a year-one time an old line names, is no
  reset.
- **No forecast without comparable readings.** A pace forecasts only what its readings measure.
  Otherwise it has no points ahead and no outage, and `unknown` says why. Three reasons apply to
  every pace of the view. The weekly view reports `other_window` when an account the proxy holds
  has no week but is measured on another window, such as Codex's 30 days. Next comes `unread` when
  a counted account has no reading of the window, or `no_reading` when no account held has one.
  For each remaining pace, `limit_changed` takes priority when a plan changed or a fall within
  the same window left a `limit` mark within the pace on an account forecast. Next comes `flat`
  when an account served a request against the window and a later reading was taken within the
  pace, yet no reading rose. A model's view judges this by the model's own limit, or the shared week
  on an account without one, as `model_use_per_hour` does. A request Claude bills to extra usage
  (fast mode) draws on none, and the forecast never reads extra usage. Only a pace with no other
  reason reports `plans_differ` when the accounts forecast are on different plans, whose percentages
  represent different amounts.
  With nothing used and no request in it, a same-plan pace lasts as before.
  `unknown_accounts` names the accounts each reason concerns.
- **Lines are thinned** to 360 equal stretches, each keeping its first, lowest, highest and last
  point, so every rise and reset a chart can show stays; figures keep four places.

The document: `range`, `from` (the chart's start), `to` (now), `until` (the forecast's end) and
`providers`, each `{provider, views}`, its week first and then each model's.
A view has `kind`, `since`, `left`, `capacity`, `pooled` (`[t, left, capacity]`, a step to the
next), `unread` (`{from, to, read, of}`: how many of the counted accounts were read), `estimated`,
`accounts`, `forecast` (the ids each forecast point lists) and `paces`. On a model view,
`ineligible` lists enabled sign-ins scheduled to return whose registration excludes that model.
An account has `id`, `label`, `plan`, `counted` (false without a reading of the window),
`removed` and `until` (its last line), `left`, `reset_at`, `points` (`[t, left]`) and `marks`
(`{t, mark, before, after}`). A pace
has `pace`, `burn` (per hour), `empty_at`, `back_at`, `week_empty_at`, `week_back_at`, `points`
(`[t, left, then each forecast account's left]`) and, without a forecast, `unknown` and
`unknown_accounts` (ids). On a model view, whose `burn` and points follow the lesser of the week
and the model's own limit, a pace also has `model_use_per_hour`: by account id, the use per hour of
the model's own limit, or of the shared week on an account without that limit. An account with no
reading of it is left out. Times are unix milliseconds, instants the page shows in the reader's
time zone.

### Serving accounts

The management `snapshot` request adds a `serving` object when given one `provider` and one
`model`. Omit both for the ordinary snapshot. Sending only one, leaving either blank or
repeating either returns HTTP 400. The query reads the current inventory and registry without polling.
Both forms include the same [policy status](#policy-files) and provider totals. Only
`serving` is specific to the query. Scheduler offers come from the host.

Every snapshot says which accounts are [in use](#accounts-in-use), for the page, the band
([`BuildForBand`](../plugin/core/snapshot.go)) and [the owned session](#the-owned-session):

- `use` stands on each Claude and Codex credential, and `use_until` beside it when that ends by
  itself and the time is known:

  | `use` | Meaning | `use_until` |
  | --- | --- | --- |
  | `on` | In use | None |
  | `lent` | In use only until its `used_until` | That time |
  | `filling` | Off, and taking over now | When the first account in use can serve again, one whose `back_at` comes included |
  | `off` | Not in use | Its `back_at`, when it has one |
  | `new` | Not named by the choice, or never verified. It waits to be turned on | None |

- `filling` is decided without a model, so only a limit of the whole account counts there. When
  just one model's own week is used up, `use` stays as it is and the decision for that model shows
  who takes over. One the proxy has disabled never reads as `filling`.
- `choice` stands on a provider that is limited: `limited`, `when_used_up`, `in_use` and `total`.
  Both numbers count each account once however often it is signed in, by `same_as`, and leave out
  disabled ones. `accounts_unread: true` on the whole document says that every account is used
  only because no choice could be read.
- Accounts outside the pool come last in `credentials`; each part keeps its order.
- Only the management snapshot has `held_until`: on a credential the proxy holds back
  (`next_retry_after`), when that hold ends. It is left out when nothing is held or no end lies
  ahead, and where a used-up window or a rest is what limits the account. The settings page says by
  it when the account is tried again, and lends the others until then. Without it the page names no
  time, and its button says that the change stays.
- Only the management snapshot has `reference` (the name of the account in the settings, as last
  verified), `choice.removed` (`{reference, label}` of each account the choice names that the proxy
  no longer holds, which alone is enough for a `choice` to appear) and `context_built_in` (the
  built-in context size of each registered model, whatever `context_lengths` says).
- `choice.removed` lists an account only when it is certain that it is gone. While the proxy holds
  a credential of that provider whose reference is not known, it stays empty: that credential can
  be the account.

The rest of this section is about the `serving` object:

- Match the provider and model exactly after lowercasing and dropping context and thinking
  suffixes from model names. A host offer alone cannot add a serving account. Rows distinguish
  `serving`, `disabled`, `not_registered`, `same_account`, `not_in_use`
  ([outside the pool](#the-accounts-a-pick-may-use)) and `unchecked`. Only `serving` rows
  carry a quota verdict. A duplicate's `counted_under` names the representative row's `id`.
- `accounts` counts rows marked `serving`. Sign-ins with no usable identity count separately
  even when they add nothing to `known_scopes`. A gap or contradiction in membership leaves
  `status` at `unchecked` and `health` at `unknown`. An API key written in the proxy's config is
  such a gap for good: the registry names its models and the account list never holds it, so those
  models stay `unchecked` for its provider. A complete list with no match is `unserved`, also when
  the proxy holds no account of the provider.
  `health` covers account-wide limits and the requested Claude model's weekly limit.
  It excludes named Codex family limits. For a nonempty `checked` set, `exhausted` requires
  a fresh zero on an applicable limit for every serving account. Low quota, rest, cooldown
  and omission from a pick cannot prove it. One `healthy` row makes the checked set
  `healthy` even if another row has unknown quota. If no row is healthy and at least one
  serving row has unknown quota, the verdict is `unknown`.
- The serving view combines readings from sign-ins with the same identity, even when
  [polled separately](#reading-quota). `known_scopes` counts each
  account scope once, or each reported Gemini project once. Project membership
  provides no quota reading, account reference or control over a pick.
- For Codex, the serving view groups sign-ins by workspace `account_id` and `chatgpt_user_id`
  from the host login's ID token. The plugin trusts the host for authentication and checks
  claim consistency without verifying the token signature. The `https://api.openai.com/auth` claim must
  name the same workspace in `chatgpt_account_id` to identify a user. Sign-ins without a
  user claim group by workspace alone, separately from known users, and get
  `identity_unverified` without a reference.
  Malformed or conflicting identities supply neither a scope nor a reference. The plugin
  does not store the token or user ID in its saved state or expose them in snapshots.
- A Claude `serving` row also carries `extra_usage`, once per verified seat, on the counted row.
  It is the latest reading among the usage answers of all the account's enabled sign-ins,
  whatever model each serves, not only the answer that gives the row its windows; a sign-in with
  no verified seat has its own. It is evidence beside the included allowance, never part of
  included health or a Switch. The live management response can carry amounts. The pool,
  band, disk snapshots, log and saved state never contain them. A restart, a new login to another
  organization or a different account clears the reading to `extra_usage_unread`.
- For display, `extra_usage.amounts` contains `monthly_limit`, `used_credits` and
  `remaining` (limit minus use, floored at zero), in hundredths of the reported `currency`.
  The page divides each figure by 100. A missing currency or malformed or missing numbers
  leaves amounts unavailable. No other currency is substituted.
- The evidence for a payer decision is checked separately. It reads `is_enabled`,
  `monthly_limit`, `used_credits`, `utilization` and `currency`. `enabled` is `on`, `off`
  or `unknown`, and `left` is `some`, `none` or `unknown`. The first of these that applies, in this
  order, gives `reason_code`, with `reason_params.unproven` saying what kept the reading from
  saying more:
  - `extra_usage_unread` before a reading, `extra_usage_absent` when the answer has no
    `extra_usage`.
  - `extra_usage_unverified`, `enabled` and `left` `unknown`: `extra_usage` is not one object, or
    it or a member read appears twice (`shape`).
  - `extra_usage_off`: `is_enabled` is `false`. Nothing else turns it off.
  - `extra_usage_unverified`: `is_enabled` is missing, null or not a boolean (`flag`);
    `user_disabled` is other than `false`, or `disabled_reason` other than null (`state`).
  - `extra_usage_left_unknown`, `enabled: on`: `currency` is not `USD` (`currency`); `daily` or
    `weekly` is set, or `spend_limit_reached` is not a boolean (`state`); `monthly_limit` is not a
    plain number above zero (`limit`); `used_credits` is not a plain number at or above zero
    (`use`); `utilization` is not one either, or it does not tie the use to the limit (`tie`); the
    use is below the limit while `spend_limit_reached` is missing or `true` (`state`).
  - `extra_usage_some_left` when the use is below the limit, `extra_usage_used_up` at or above it.

  A plain number has no exponent and no quotes. The consistency check requires `used_credits x 100`
  equals `monthly_limit x utilization` within half a unit of the last digit each was written with,
  a use written with a fraction of zeros (`1250.0`) counting as rounded to the whole unit. A use
  that alone moved to another scale breaks it. A display scale cannot authorize a payer.
  A malformed extra usage reading never costs an account its included windows. A reading
  with some left cannot predict what Claude will accept or charge.
- `read_at` is the request time of the read. `stale` turns true past the shorter of 25 minutes and twice
  `idle_poll_minutes` plus 5 minutes, after a later read of the sign-in it came from fails, after the plan changes or
  the account turns a request away for quota on any of its enabled sign-ins, whatever model that
  sign-in serves, and for a time ahead of now. A stale reading keeps its categories, and nothing
  but a newer reading renews it. A sign-in whose own login is refused or missing never stales the
  reading of another, with one exception: where sign-ins hold readings from one read time, the
  first by id stands for them, so a failed read of that sign-in stales the reading until the next
  one, even when only its own login was refused. It can only make the reading stale early. A
  refusal or plan change stales the reading for the whole seat until a newer one, also when the
  sign-in it happened on leaves the seat (disabled, removed or signed in elsewhere).
- `preview` is the decision a request for the model would meet now, from the same code as the pick
  ([Choosing an account](#choosing-an-account)): for a new session, or for the Claude Code session
  given as `session` (one, not blank, else HTTP 400). `outcome` is `pick`, `keep` (the bound
  account), `decline` (a retry holds the request for its account), `wait`, `host` (left to the
  proxy) or `stop` (nothing is picked), with `auth_id`, `label`, `reason_code`, `reason_params` and the English `reason` the pick
  gives. `rows` are the accounts in pick order, each with its rank's code and parameters (window,
  reset or `back_at`, the 5-hour floor, the rest's end), `read_at`, the oldest reading the rank
  rests on, and a Claude row's `extra_usage`: a sign-in of a verified seat carries the latest
  reading among that seat's enabled sign-ins, any other sign-in, a disabled one included, its own
  last one. A reader shows it once per seat, from the serving row. After the rows come the bound
  account when it is not offered (`not_offered`), and disabled, `not_registered` or `not_in_use`
  accounts, with `order` 0. `bound`, `takeover` and `retry_at` (when a held retry ends, or the
  [stop](#stop-reasons)'s earliest reliable retry when one applies) complete it. `offer` is `assumed`: the
  preview excludes known account-wide cooldowns (`cooling`), disabled accounts and nonmembers.
  While an account is not in use it also leaves out one that has just been refused, so the preview
  shows the stop a request would meet. The proxy may still omit other candidates, including those with weight 0. `uncertain` says so (`offer_assumed`) and
  adds `registry_unchecked`, `inventory_unread`, `session_unseen` or `quota_read_first` (the pick
  reads quota before it chooses). `extra_usage_permission` is always `unavailable` here: a preview
names no request, so no [payer rule](#payer-rules) can decide it, and it carries no
`extra_usage_check`. The preview
  reads nothing new and changes nothing: no reading, binding, listing, counter, timer, log line or
  host call. The
  [codes and their sentences](adr/0007-surfaces-read-codes-not-sentences.md#pick-reason-codes) are
  listed with ADR-0007. [The page](#the-page) explains them in Settings. The band omits them.
- Without `provider` and `model`, each provider of the management snapshot lists `models`: every
  model a sign-in in the proxy's account list has registered, disabled ones included.
  The band's snapshot carries none.
- Copy the full `account_reference` from a verified row. A missing or ambiguous login yields
  `reference_reason: identity_unverified`. The input is the canonical UTF-8 JSON array
  `["quota-pilot/account/v1","claude",organization_uuid,account_uuid]` or
  `["quota-pilot/account/v1","codex",account_id,chatgpt_user_id]`, with string values,
  lowercase standard UUIDs and opaque case-sensitive IDs otherwise. Prefix the full unpadded base64url SHA-256
  digest with `acc_`. A new login to the same account reproduces it without local files.
  A reference is correlatable and grants no access. Historical identities alone cannot
  mint one. The band, pool and usage log carry no account references. The saved state keeps the
  one last verified for each credential, for the [choice of accounts](#accounts-in-use) alone.

### Google products

The [registry](../plugin/core/observed.go) separates enabled sign-ins, disabled entries,
unchecked registrations, distinct reported projects and sign-ins without a project for
each product in the management snapshot's `observed`. A project counts once per product.
Project IDs, emails and credentials stay out of this summary. The band gets no `observed`.
A shared model, project or email never grants access to another product.

| Host product | Evidence for a remaining share |
| --- | --- |
| Gemini API (`gemini`) | Keys can share a project. No authenticated per-model limit, current use and reset for that project. |
| Native Interactions (`gemini-interactions`) | No independently verified quota scope and window for this execution path. |
| Vertex (`vertex`) | A project alone identifies neither its regional or model limit nor a current reading. |
| AI Studio (`aistudio`) | No verified mapping from the sign-in to a metered bucket and reset. |
| Code Assist (`gemini-cli`) | No verified user and project window with a present fraction. A CLI login cannot borrow Antigravity access. |
| Antigravity (`antigravity`) | Only a licensed enterprise login with a matching project and a complete Business bucket qualifies. A personal model reading without a window does not. |

**Refresh** is the only trigger for the [Business adapter](../plugin/google_quota.go).
No periodic, startup, pick, pool or page load triggers it. For an enabled Antigravity
sign-in, match the host index, type, `business_licensed_enterprise` mode and project
in the physical login. Reject conflicting project or mode fields. Use its own bearer
for a GET to `businessaicode.googleapis.com/v1alpha:fetchQuotaStatus` with
`parent=projects/<project>` and the matching `X-Goog-User-Project`. The contract follows
CLIProxyAPI 8.1.23's `sdk/auth/antigravity_aicode_probes_test.go` Business fixture.
No billing, reset claim, login refresh or write is involved.

Concurrent requests share one job per project, subject to the four-worker limit and
one minute between completion and the next read. A caller timing out cannot cancel
another's job. In-memory results expire when the verified login changes: its ID, index,
type, project or disabled flag, or its removal from the inventory. The host's per-request
status (update time, cooldown, availability) changes with every request served and keeps
them. A late reply cannot restore a withdrawn reading. The account refresh counts still cover
Claude and Codex. Project results appear separately in `observed.antigravity.quota`.

Each result identifies the source, a local project number, read time and state. A
`groups[].buckets[]` entry needs a bucket ID, explicit window and RFC 3339 reset,
and reports one of three known shapes, each its own metric of that bucket alone:
`share` from a numeric `remainingFraction` in [0, 1], `amount` from a whole
`remainingAmount` (a count left; the provider names no unit, so the Ledger shows the
number with the bucket's name and window, never a percentage or bar), or `disabled` when
the provider sets `disabled: true`, which outranks any remainder and shows as "Disabled
by the provider". Zero counts. An entry with none of the three, or a missing, null or
malformed field, contributes no value and makes the result partial; a partial reply can
retain other valid buckets. The Ledger reports the actual reset instant in the viewer's
time zone. A whole reading turns `stale` five minutes after it was read. Before that, a
bucket whose reset has passed, whether already when the reply is decoded or later, becomes
metric `reset`, never a malformed entry: its value is dropped and the Ledger
keeps the bucket on one quiet line saying when it reset and that the next Refresh reads it
again, with no bar or number. The project keeps its own state, since the reply was not
incomplete; `partial` is only for a reply that was incomplete when it was decoded.
No inferred calendar boundary. Unsupported products show usage only. An unauthenticated
login, denied read, temporary failure, partial result, stale reading and unsupported
project have separate states. A project the endpoint does not serve (404, 501 or
`UNIMPLEMENTED`) is `unsupported`: the Ledger lists it as one quiet line naming the
project, beside the product's **View usage** link, with no bar or control. When every
project of a product is unsupported, the product joins the usage-only rows under one note
saying the provider doesn't report quota for its projects. See the
[fixture tests](../plugin/google_quota_test.go).

Nothing an observed sign-in does reaches a decision: the pick leaves its requests to the proxy, a
failure on one starts no retry hold, rest or cooldown clearing, and no fallback or crossing is
taken from its counts. The [usage log](#where-quota-went) keeps its attempts like any other, on
the provider that served them. The usage report marks such a provider `observed`, lists every
sign-in the proxy holds of it (none is "no longer on the proxy" for having no reading), and counts
its attempts, failures and tokens in `attempts`. Project observations never enter Usage history.
Choose 7 or 30 days to see attempts.
Requests that do not go through the proxy are not counted, and an absent reading stays unknown.

No session moves to or from a Google product, as nothing proves its tools and conversation carry
over. The band's `route` command to one is refused with `a route to <product> is not verified`.
Any command on a session whose root is not `claude:` or `codex:` is refused before
it is read (`quota-pilot moves Claude Code and Codex sessions only`), though the proxy saw the
session and its key served it. A saved route to one is dropped when the saved state is read.
The mapped alert and switch menu never offer one. Validation rejects Google destinations.
The walk runs no rule of a Google model (`provider_observed`). The
[owned session](#the-owned-session) answers `no_session` for one, and `quota-session` turns a
`gemini:` id away in words (exit 2). Its sessions still show where the proxy served them, and a
restart keeps that, with no binding, route or rest.

### The pool

`quota-pool` asks `GET /v0/resource/plugins/quota-pilot/pool?model=<id>&model=<id>&floor=<percent>`
with `Authorization: Bearer <client key>`, under the band's key rule (401 otherwise). `floor` is
given at most once, as digits with an optional fraction, at most 100, and only with a `model`;
anything else answers 400. The command is transport only; `quota-pool --help` defines its options,
environment and exit codes. Why a client key, and why a read may poll:
[ADR-0011](adr/0011-an-agent-reads-the-pool-with-a-client-key.md).

Both schemas include `models[].stop` for the named model before a new session.
It is the [preflight](#stop-reasons) for that model's serving set, independent of a floor or
replacement. Null gives no warning or guarantee, including across multiple providers or
incomplete registration. A pool read may refresh quota but never submits a model request.

Each call first allows 10 seconds to poll [eligible accounts](#reading-quota) without a
successful or rate-limited poll in the last two polling intervals. Once a weekly window in the
pool reaches its reset time, that account's refresh interval drops to one minute.
The pool requests this check at most once a minute across all callers. A `/pool` call does
not restart idle polling. Concurrent callers wait for that read independently.
If the wait ends before scheduling finishes, the pool uses the readings already on hand.
If a scheduled usage read is still unfinished when the wait ends,
the response shows `read_failure: "late"` for every sign-in sharing that read. This flag
alone does not change `weekly_read` or the verdict. Both still depend on the windows held
when the plugin builds the response. Another caller can still receive the new reading.

The ten-second limit applies only to the quota check. The plugin then reads
the host's account list and `host.auth.models`, the model names the host's registry holds for every
credential. The list leaves out a credential with no file that is not a runtime credential, such
as an API key written in the proxy's config; the registry can still hold its models. An enabled
runtime credential of a supported provider is listed, enters the ledger and is read like any
other account of that provider. The document (`core/pool.go`) has every key always, with `null`
for a value not known:

- `schema_version` (1; an added field does not raise it), `quota_pilot` (the plugin's version),
  `generated_at`, `stale_after_seconds` (twice `idle_poll_minutes` plus 5 minutes), `floor`, and
  `errors`, which names `inventory` or `registry` while the membership picture below is not
  complete.
- `accounts`: every credential the host holds, by opaque id and masked label, with its provider,
  plan, `disabled`, `same_as` (the [reporting group](#where-quota-went) representative), `rest`,
  `registered_models`, `read_failure` (this call's timeout or the last quota read's failure),
  Codex `credits`, `absent` windows, `windows` (`kind`, `left`, `reset_at`, `read_at`, `stale`), and
  `use` with `use_until`, as [the snapshot has them](#serving-accounts).
  A credential quota-pilot does not read has its id, provider, model count and `disabled` only.
- `models`: per model asked, the `providers` whose accounts registered it, `verdict`,
  `unmeasured_because`, `accounts` (those that count), `read`, `at_or_above_floor`,
  `best_weekly_left`, and `rows`, one per account of those providers.

The pool applies the [serving view's model matching](#serving-accounts) to both the requested
and registered names. It resolves no credential prefix or OAuth alias. Two checks apply to
the whole pool. A failed check leaves every model `unmeasured` with no rows.

- `inventory` requires a nonempty host list with unique credential IDs. Each entry needs an
  ID, an auth index and a provider (or type).
- `registry` requires a successful `host.auth.models` read with no duplicate IDs. Each listed
  credential must match the registry by ID, provider and, when the registry supplies it,
  auth index. Each enabled entry needs at least one model and no blank model names after
  normalization.

A row does not count when its account is disabled
(`why_not: disabled`), has not registered the name (`not_registered`), is outside
[the pool a request for the model may go to](#the-accounts-a-pick-may-use) (`not_in_use`), or is a
second sign-in to a provider account already counted (`same_account`, with `counted_under`).
`why_not` is an open list. A row can count for one model while its account's `use` is `off`: with
`when_used_up: others` it takes over for that model alone. Counting rows come
first, each part in the order a pick ranks them; `tier`, `blocked`, `resting`, `back_at` and
`reason` are that ranking's estimate and enter no verdict.

An account's weekly figure is the least of the all-models week and, on Claude, the model's own
week when the provider's accounts hold one. A fresh zero in either window establishes zero.
Otherwise each required reading must be valid, no older than `stale_after_seconds` and before
its reset. If another account holds the model's week, an account with no reading of it needs
explicit evidence that it lacks that limit. All sign-ins to one provider account contribute
their held windows to the [window rules](#reading-quota), including disabled sign-ins
and those not registered for the asked model. One that is not in use contributes nothing. Counting
and representative selection use only enabled sign-ins in use that registered that model. An
ineligible sign-in contributes no absent marks:
those marks do not expire, while a member's pending fall settles after five minutes even without
another reading. A fall still waiting in any member or in their combined windows leaves the
account not read, including a single sign-in. So does a week whose limit the account
[lost](#reading-quota), and one a member holds that an eligible sign-in's newer answer rules out.
The group reader summarises the readings in force at the time of the call and keeps no group
history across calls. A fall seen across two sign-ins in separate calls is therefore not held as
pending; the verdict follows the newest reading until the window rules settle it. Two windows that
leave the same figure resolve to the later known reset, then a known reset over an unknown one, then
the model's own week. A credential quota-pilot does not read counts when it has registered the name,
and is never read.

`verdict`, given a floor, is the first that holds: `unmeasured` (`inventory` or `registry`);
`unmeasured` with `name_not_registered` (no account registered the name); `not_pooled` (only
providers quota-pilot does not read did); `enough` (a counting account is read at or above the
floor); `short` (there is a counting account and every one is read, or none counts and an account
that serves the model is not in use, which is known and not unread); else `unmeasured` with
`unread`. With every account of the provider off, `stop` beside it has the code
[`accounts_off`](#stops-of-the-choice). So a stale, unreadable, half-loaded or empty pool is never
`short`. Without a floor
`verdict` is `null` and the figures stay.

A Codex account's `credits` come only from its usage answer: `unlimited` when it
says so; `some` with the balance when the balance is above 0 and `has_credits` is not false; `none`
when the balance is 0, `unlimited` is false and `has_credits` is not true; else `unknown`. A
reading without the object makes it `unknown`; a failed read keeps the last one. They live in
memory only, never in the saved state, so after a restart they are `unknown` until the next reading.

#### Schema 2

`quota-pool --schema-version 2` asks `GET /v0/resource/plugins/quota-pilot/pool-v2` instead, never
`/pool`, with `model` (any number), `window` (at most once, and only with a `model`) and `floor` (as
`/pool` takes it, and only with a `window`). The key rule and the quota check are those of `/pool`:
a call of either schema starts or joins the same once-a-minute check. A request it cannot take
reads nothing and answers 400 with `{"schema_version": 2, "error": {"code", "message"}}`, code one
of `invalid_window`, `window_needs_model`, `invalid_floor` or `floor_needs_window`. A path beside
it, such as `/pool-v2/more`, answers 404 and no document. Why a separate resource:
[ADR-0016](adr/0016-quota-belongs-to-a-scope.md#window-queries).

A window name (`core.ValidWindow`) is a duration of one to nine digits with no leading zero in its
largest exact unit of `d`, `h`, `m` and `s` (`7d`, never `168h`), with `@family` for a model's own
week (`7d@fable` is the kind `7d_fable`). A second limit of the same duration (Codex's
`7d#secondary`) has the same name. `day@pacific` is reserved for a Los Angeles calendar day; no
provider read yields it yet. `secondary`, `168h` and other spellings are `invalid_window`. A Codex
additional limit names no model, so it is listed under `accounts` only, and only when its family
fits the vocabulary; a family such as `gpt-5.3-codex-spark` has no name there.

The document (`core/poolv2.go`) has every key always, with `null` for a value not known:

- `schema_version` (2), `quota_pilot`, `generated_at`, `stale_after_seconds`, `window`, `floor`
  and `errors`, as in schema 1.
- `accounts`: as in schema 1, but `absent` and `windows` name each window the vocabulary can name,
  each with `duration_seconds`, `slot`, `scope`, `metric`, `status` (`measured`, `stale` or
  `confirming`), `left`, `reset_at` and `read_at`. `unnamed_windows` counts the account's windows
  it cannot name, in either list; it is the one key left out, when that count is 0.
- `models`: per model asked, in the order asked, `providers`, `windows` (the names its counting
  accounts hold that bound the model: limits of the whole account and, on Claude, the model's own
  week; when none counts because the ones that serve it are not in use, the names those hold),
  `window_status` (`known`, `unknown_window` or `ambiguous_window`; `null` without a
  window, or when a membership line below decides), `choices` (for an ambiguous name, each limit
  it matches: `account`, `duration_seconds`, `slot`, `scope`, `metric`), `verdict`,
  `unmeasured_because`, `accounts`, `read`, `at_or_above_floor`, `best_left`, `uncertain` and
  `rows`.

Each row has schema 1's `account`, `counts`, `why_not` and `counted_under`, its `provider`, and
from the [decision a pick takes](#choosing-an-account) for a new session of the model, provider by
provider: `order` (1 first), `reason_code`, `reason`, `reason_params` (its `window` by its name,
left out when it has none) and `back_at`. That decision
takes every enabled account that registered the model as offered, so `uncertain` holds
`offer_assumed`; the proxy can still leave an account out. One that is
[not in use](#the-accounts-a-pick-may-use) has `null` in these five. For a known window a counting row has
`reading`: `status` (`measured`, `stale`, `confirming`, `absent` when the provider said the
account has no such limit, or `unknown` for no reading), and `left` and `reset_at` for a measured
or stale one. A group of sign-ins to one provider account is read by schema 1's group rules: a
[lost](#reading-quota) limit is `stale` with its last figure, or `unknown` without one.

`verdict`, given a floor, is the first that holds: schema 1's `unmeasured` (`inventory` or
`registry`), `unmeasured` with `name_not_registered` and `not_pooled`; `null` for an unknown or
ambiguous window; else, over the counting accounts not `absent`, `enough` (a measured reading at
or above the floor), `short` (every one measured, or none in use as in schema 1) or `unmeasured`
with `unread`. A stale, confirming or missing reading is never `short`.

The command checks the answer with `python3 -I` (on Windows also `python` or `py`) before it
prints it unchanged: strict JSON with duplicate keys refused and at most 4 MiB, `schema_version`
the integer 2, the models, window and floor of the call, rows that point at listed accounts, and
counts and a verdict that follow from the rows' own readings. It takes any `why_not`. It does not
work a row's reading out again from the account's windows: a group of sign-ins combines several.
An answer of another schema or a 404 exits 3 with `POOL_SCHEMA_UNSUPPORTED`,
and one that does not match the call with `POOL_RESPONSE_INVALID`. If the command cannot find
Python 3, it exits 3 with `POOL_V2_UNAVAILABLE` before sending the request. A typed error is a
usage error, exit 2. None of them prints a verdict or asks `/pool`. The weekly call needs only
`bash` and `curl`, as before.

On Windows the one script runs in [Git Bash](https://code.claude.com/docs/en/setup#set-up-on-windows),
which Claude Code uses when Git for Windows is installed.
[`quota-pool.cmd`](../scripts/quota-pool.cmd) beside it starts it from PowerShell and cmd: with
`CLAUDE_CODE_GIT_BASH_PATH`, else the bash of the Git on `PATH`, else one in Git's usual folders,
never one in the folder it runs in nor WSL's in System32. Without one it exits 3 with `NO_GIT_BASH`.

### Files

Each proxy uses its user's `~/.cache/cliproxy-kit/`, so run one proxy per user.
On macOS and Linux the files use mode 0600.
On Windows the plugin creates the data folder with a protected access list for the proxy user and
SYSTEM only. If the folder already exists, the plugin checks that it is a directory and not a
reparse point before setting the same list on it. The permissions propagate to existing and new
children with inheritance enabled. Explicit grants and protected access lists stay in place.
The plugin leaves `~/.cache` unchanged. If it cannot secure an existing directory, it keeps using
it and remembers the warning. The snapshot shows the warning and its original time in
`last_error` and `last_error_at` whenever no other plugin error is active. Each lookup checks
the folder type, even after startup. A junction blocks reads, writes and log pruning.
While the path remains a directory, the plugin waits until restart to try setting permissions again.

| File | What |
| --- | --- |
| `state.json` | Bindings, manual routes, sessions, included quota windows, each credential's provider account with its last verified reference and masked label (kept 100 days), hashes of accepted client keys and selector associations with hashed caller scopes |
| `usage/` | the request log (`YYYY-MM.jsonl`) and what is known of each session (`sessions.json`) |
| `state.json.changes`, `usage/sessions.json.changes` | What changed in the file of that name since it was last written whole |

Nothing else reads them: the band and `quota-pool` ask the proxy over the network, so
the proxy can run in a container or on a server that runs no client. A container needs a volume for
this folder, or a restart loses the log and the state.

Once a second at most, what changed in the state and the session records is added to their changes
files, one JSON merge patch (RFC 7396) a line, so a request writes under 2 KB on average however
much is stored. The first line names the whole file they follow by its SHA-256: a start ignores
changes that follow another file, and a last line a crash tore. The next save writes the file whole
and drops its changes when they would reach its size, when it is a day old, and after a start that
found some. A normal stop, which a store update makes first, does so too. A crash of the proxy loses
at most the last second, except that a client key's last request, saved at most hourly because the
list of [selectors](#payer-rules) is written whole, can be shown up to an hour early. An older
quota-pilot reads the whole files alone: it finds everything after a normal stop, and misses the
changes after a crash. The proxy keeps each library it loaded in memory until it stops. Since
CLIProxyAPI 8.1.6 it loads one the store puts back from a fresh copy, which reads the files again.
On 8.1.5 or older, one put back with no restart in between goes on with what it knew when it was
replaced, and writes that over both files. Why: [ADR-0019](adr/0019-the-data-files-keep-their-changes-beside-them.md).

### Policy files

`plugins.configs.quota-pilot.policy` is the only Quota Pilot settings object.
The proxy owns the surrounding mapping. A missing policy or `policy: {}` uses the
[defaults](../plugin/policy/default.yaml). [Configuration](configuration.md) gives
the fields, ranges and an example. The object needs no version field. Management request
envelopes and pool responses have their own schemas.

[Read](../plugin/policy/settings.go) accepts one YAML mapping of up to 1 MiB. It rejects
duplicate keys and compiles the policy with the [schema](../plugin/policy/schema.json).
The loader, `go run ./cmd/check-policy` in `plugin/`, validation and preview use the same
compiler. The checker reads a plugin stanza on standard input. A field outside the schema
inside `policy` is an error. A sibling of `policy` belongs to the host and stays outside the
revision. A YAML merge key beside `policy` is rejected, because a merge could bring in a policy the
stanza does not show. The floor takes hundredths of a percent, such as 31.25, and the polling interval
takes whole minutes from 1 to 1,440, such as 90.

The compiler supplies defaults and hashes canonical JSON with SHA-256. Array order matters,
mapping order does not. The host delivers a complete settings load. Applying it replaces
the running configuration together. The management status names the applied `digest` and
counts deliveries in `load` within a boot, including rejections. A rejection identifies
the field and reason without echoing the input. It leaves the last accepted revision
in place, or the defaults on startup, and suspends payer preferences until a valid load.
[Which accounts are used](#accounts-in-use) is read on its own from a rejected file.
[Saving settings](#saving-settings) uses that status to confirm a write.

#### Accounts in use

`accounts_in_use` says which accounts of Claude and Codex may be used
([ADR-0021](adr/0021-accounts-in-use.md)). The rules live in
[accounts.go](../plugin/core/accounts.go), and [every pick follows them](#the-accounts-a-pick-may-use).

```yaml
policy:
  accounts_in_use:
    claude:                        # claude or codex; a provider left out uses all accounts
      accounts:                    # keyed by account reference
        acc_A1: {in_use: true}
        acc_B2: {in_use: false}                                       # off until switched on
        acc_C3: {in_use: false, back_at: "2099-01-04T08:00:00Z"}      # off until then, then on
        acc_D4: {in_use: false, used_until: "2099-01-02T14:30:00Z"}   # on until then, then off
      when_used_up: stop           # or others
```

At most 512 accounts for each provider. `back_at` and `used_until` may stand together, and only
beside `in_use: false`. A time is RFC 3339 with a zone, quoted or as a plain YAML timestamp
(`invalid_time` otherwise). A quoted time is kept as written. A plain one is stored as RFC 3339 of
the time it parses to (`2099-01-04T08:00:00.000Z` and `2099-01-04T08:00:00+00:00` become
`2099-01-04T08:00:00Z`), because the proxy's JSON config route, through which Settings reads the
file, answers it that way and the digests must match. Inside braces the proxy quotes a plain one
before Settings or the plugin reads it, so its text stays as written. A time in the past is valid. An
entry of another shape is `invalid_value`, another provider `unsupported_provider`. An empty
`accounts_in_use` is the same policy as none, with the same digest.

1. An account is in use at a moment when `in_use` is true, `used_until` lies ahead, or `back_at` has
   come. The clock decides each time it is asked, and nothing is written when a time passes.
2. While the entry holds an account with `in_use: false`, an account it does not name, or whose
   identity was never verified, is new. It waits until the owner turns it on, also after the
   `back_at` of the others has come: a time brings back only the account it names.
   `when_used_up: others` does not bring a new one in either.
3. With no such account in the entry, or with no entry, a new account is used at once.
4. A provider is limited while an account its entry names is not in use, one the proxy no longer
   holds included, or while a new one waits. Otherwise every account is used, as without a choice.

Sign-ins to one account share its reference, so one entry answers for all of them. The state file
keeps the reference and masked label last verified for each credential. They survive a restart, a
failed read and a disabled or removed account, and a read that shows another account replaces or
clears them. A file of the same name signed in to another account counts as the old one until its
sign-in is read again, with its next quota reading. That is about five seconds after a start. While
the proxy runs it is up to `idle_poll_minutes`, or longer while background readings are paused for
lack of requests. Neither the remembered reference nor the remembered label reaches an answer for a
client key.

What a load does to the choice:

| The file | Which accounts are used |
| --- | --- |
| Accepted | The file's choice |
| Refused, `accounts_in_use` itself readable | The file's choice, at once, running or starting |
| Refused, no `accounts_in_use` in it | All: nothing is off |
| Refused with `accounts_in_use` wrong, or a document that cannot be read, while running | The last choice stays |
| The same at a start | All, and `AccountsUnread` is set until a file tells the choice |

One wrong provider, account or time makes the whole part unreadable. So does a part written twice, a
`policy` that is no mapping, or a YAML merge inside it. A problem with the path `settings` makes the
document unreadable. After a refused file whose choice counts, `active.effective` of `GET schema`
states that choice beside the other last accepted values, so a save from it keeps the choice. Until a
start has accepted a file, those are the defaults, and `digest` is left out. When only the choice
cannot be read, `active.file` holds the other settings of the file and an empty choice, so choosing
again resets none of them.

#### Payer rules

`claude_extra_usage` lists payer rules, none by default: which account may pay with Claude extra
usage, for which model and for which caller. A row needs `account_reference` (an `acc_` reference
from the [serving view](#serving-accounts)), `model`, `mode` and `payer_scope`:

- `model` is the literal a request names, compared unchanged: a lowercase `claude-` name with no
  `[1m]` or `(high)` variant, wildcard or other spelling (`invalid_name`), even where the pick's
  model identity would collapse it, and no family name or `-latest` alias (`unqualified_alias`).
- `mode` is `standard` alone. Fast and unknown cannot be configured.
- `payer_scope` is a selector, `sel-` and 24 hex digits: the local name of one verified caller.
  It never holds a key, a label or anything derived from a caller scope.
- `manual` and `automatic` are independent strict booleans, `true` or `false` alone, and default
  to false.

Two rows for the same account, model, mode and selector are rejected whatever their flags
(`duplicate_rule`, or `duplicate_item` for identical rows). At most 256 rows. An error names the
row and field, such as `policy.claude_extra_usage[1].model`. `capabilities.options` reports
`claude_extra_usage` as `true`: loading, validation and preview accept the rows, and validation
and preview report them in `effective` with the digest the loader applies. Only a successful
load enables the configured preferences.

Both permissions act only at a qualified main pick
([ADR-0018](adr/0018-extra-usage-preference-is-not-quota.md)). `manual` also requires an
[explicit choice](#manual-extra-usage) for this turn. A pick is
qualified when the host's request id on it (`request_id` in the pick's metadata) names one request
quota-pilot read at interception, still running, for the same session root, model, caller scope
and generation, and that request is a standard-mode native Claude main turn of the root itself. A
retry of the request is one too. At such a pick:

- Where every offered account is used up on included quota, a valid manual choice comes first.
  Otherwise the first in rank order that an automatic rule authorizes can serve, and the decision's row moves to the front of the used-up rows. A rule
  authorizes an account when, for every model the request names (its model, each `advisor_*`
  tool's model and each fallback's), a rule names this caller's selector, the account's verified
  `account_reference` and that exact model; the account is enabled, not resting and registered for
  each model; it is on, as one that is off, new, in use only until a set time or taking over for
  others [never pays](#the-accounts-a-pick-may-use); and its seat's fresh reading is `extra_usage_some_left`.
- A session the preference placed keeps that origin, in memory only, while it stays on the account.
  At its next qualified main pick it stays on the account's own included quota, else moves to an
  offered account ready for the request, else stays while a rule still authorizes the account, else
  stays where the baseline's own order chose the account for the same models before; otherwise the
  binding is withheld from that request, whose picks are chosen as for a session with no binding.
  This check runs with or without an automatic rule in effect: after a revocation, or while a
  rejected reload suspends the rules, no rule authorizes the account. While it holds, a subagent
  served there follows it and gains no binding of its own. A switch to the account the session is on
  keeps the origin; any other move ends it. Every other pick follows the binding as an ordinary one.
- The preference starts nothing: no retry, attempt, stop, cooldown clear, crossing, timer or move
  of its own.

A decision says `extra_usage_permission: manual` or `automatic` when that permission decided
the account. While an
automatic rule is in effect, or the session's binding is one the preference placed, a decision the
preference could not act on carries `extra_usage_check` with one of five codes
(`extra_pick_unjoined`, `extra_request_unverified` for Fast, unknown mode or a pick that is not the
main turn, `extra_model_variant` for a `[1m]`-style suffix, a `context-1m-*` beta, an alias or, with
`kind: route`, a route that sent the session to another model,
`extra_model_uncovered` with the role of the model no rule covers, `extra_scope_inactive`). While
any payer rule is in effect, or the session's binding is one the preference placed, the snapshot's
session keeps the outcome of its last main pick as
`extra_usage`, with `manual`: the conditional manual verdict of that pick, `verdict:
one_matching_choice` where a manual rule would permit one matching choice and otherwise `none` with
the same codes, checked against the manual rules. A main pick with no rule in effect and no such
binding clears it. The band gets the account as an opaque id, like every other reference. Nothing
acts on the verdict ([codes](adr/0007-surfaces-read-codes-not-sentences.md#pick-reason-codes)).

**Host range.** The join is proven on CLIProxyAPI 8.1.23 only, and the preference is supported only
there. 8.0.66 to 8.0.69 put no request id on a pick, so every pick there is `extra_pick_unjoined`
and runs as before. The test is made on each pick, never by reading a version: a host that puts no
id, reuses one or shares one between requests gets no preference.

**Host rewrites.** The plugin reads a request as the client sent it. Five host settings change a
Claude request after the account is picked, where no plugin hook runs: `anthropic-beta-append` and
`anthropic-beta-strip`, `payload` rules, `oauth-model-alias` and `server-side-fallback`. Where one
of them touches Claude requests, a covered request can draw on a model or a context size no rule
names. The preference is supported only on a host whose settings leave the model, betas and speed
of Claude requests as the client sent them.

A selector is minted after a correlated, authenticated Claude main success and listed by
`GET /v0/management/quota-pilot/selectors` as `{selectors: [{selector, last_request}]}`, newest
first, with no label, since the host's client keys carry none. A selector matches only the scope it
was minted for: a rotated key mints a new one and leaves rules naming the old one inactive
(`scope_mismatch`), and a selector this store never minted is `unknown_selector`. The association
lives only in the saved state, as a hash of the scope ([Files](#files)); no snapshot, decision, log,
pool or listing shows the scope or its hash.

In Settings, **Extra usage** lists every rule that allows something, in the order the accounts would
pay, each with its own **Stop paying**; the switch in its head stops them all. A rule whose two
permissions are off allows nothing: it stays in the file and is not shown. Only the panel behind
that switch writes a new permission, or the question after an undo or **Repair settings** that would
bring one back. It asks for one account, one exact model, when to pay (**Only when I press** is
`manual`, **Automatically when used up** is `automatic`) and, when the plugin knows more than one
client key, which one, told apart by when it was last used. A selector is never shown. The panel
says in one sentence who pays, for what and before which replacement, whether it starts at once, and
what Claude last said about the limit. **Allow paying** waits until the account is known to be in
use and to serve the model; an account that is off or lent is turned on there first. It stays grey
while Claude says that extra usage is not on. An unread or old reading is marked as such and does
not hold the yes back, since the plugin pays on a fresh one only. Without a verified client, a
client list or the model's accounts there is no yes to press. That yes attests authority for
possible charges from the account owner and all holders of that key. The plugin cannot verify that
consent. A session already on the account can incur charges without any rule.

Once the client list is read, a rule whose client key is not on it offers **Stop paying** alone, and
the page names nobody as paying through it.

A field the page does not know in a rule stays in it when the page changes that rule. A file the
plugin refuses for such a field has no `active.file`, so [Saving settings](#saving-settings) says
what a change does then. While a file is refused, the part says that permissions are suspended.

### Policy operations

Three management routes describe and check a policy without writing it. They answer
only their exact paths under `/v0/management/quota-pilot/` behind the management key, never a
client-key resource path, and none writes settings, reads quota, lists accounts or changes state.

| Route | Request | Answer |
| --- | --- | --- |
| `GET schema` | None. | `schema_version`, `schema` with editor hints, `defaults`, `locales`, `capabilities`, `server` with plugin version and boot id, and `active` with [status](#policy-files), the last accepted values in `effective` (the defaults until a start has accepted a file, payer rules included while a rejection suspends them, the rejected file's own [choice of accounts](#accounts-in-use) when it reads) and, after a rejected reload, the file's policy in `file`: every value as written (a plain timestamp [as stored](#accounts-in-use)) in the file's order, the rejected one included, defaults for optional fields left out, an empty choice of accounts in place of one that cannot be read, and no `file` when the editor cannot hold all the rest (an unknown name, a repeated name, a required field left out or a value of another kind). |
| `POST validate` | `{schema_version: 1, policy: {...}}` | `valid`, `digest`, the canonical `effective` policy, `timing` for a valid draft (`stale_after_minutes`, twice its `idle_poll_minutes` plus 5, and `idle_pause_minutes`, 15), `warnings` (such as an [account order](#account-order)'s `unknown_reference`) and `errors`. |
| `POST preview` | The same, plus `request`. | What `validate` answers, plus `preview`. |

`capabilities.options` names each policy option and whether this build accepts a value other than
its default. The compiler reads the same list, so validation, preview and file loading agree.

Validation runs the file loader's compiler. A valid draft gets defaults recursively and the same
SHA-256 digest the loader would apply, so reordered keys or written-out defaults digest alike and
array order counts. A structurally valid but impossible draft, such as a first rest of 40 minutes
under a 20-minute maximum, answers HTTP 422 with its `{path, code}` errors and no digest or
effective policy, and Settings does not write it. `errors` names every problem at once: each
field's own in the order of the document, then the checks across fields. A field it turns away keeps its default
in place so the rest is still checked, and a check across fields (a first rest above the maximum, a
mode against its reminder, the replacement steps, the payer rules) skips a field already turned
away. A file the loader rejects names the first of the same problems, as `check-policy` does. An
empty value (`null`) is `expected_number`, never a zero. A body that is not one JSON object of at
most 1 MiB, repeats a key, lacks `schema_version: 1` or names anything else answers 400 or 413 the
same way. A secret such as `api_key` or `authorization` answers `secret_data`, and conversation data
such as `messages` or `tools` answers `conversation_data`. An error path holds only schema names and
positions, never what was sent. For example, `policy.fallback_map[1][2].model`
means the third step of the second submitted source. The editor resolves the key from the
same draft. Reject normalized duplicates, self references, cycles through winning patterns,
ambiguous family names, local questions and unsupported directions. Registration, shadowing,
missing quota or limits and a currently blocked suffix are advisory because the live inventory
and transfer mode can change. A suspended question keeps its place.

`request` names a request without any of its content: `provider`, `model`, `client` (`claude`,
`codex` or `other`, matching the format as the usage log names clients), `format` (the proxy's
source format) and `purpose` (`main` or `side`). Optional fields are the raw `session` id and
integer `input_tokens` and `max_output` up to 2,147,483,647 each. Only `max_output` requires a
positive value; `input_tokens` can be zero.

- `decision` uses the same `decideLocked` as the scheduler. `CompareDraft` captures one time
  under the state lock and runs `simulateLocked` on the running policy and compiled draft.
  The model preview uses that simulation for the selected model and optional session.
  It considers the enabled inventory, while a real pick considers the host offer. A session's
  held route is decided by the same check the router makes (`heldRouteLocked`): a turn the real one would stop
  is previewed as that stop. Neither preview supplies a
  payer identity. `running` holds the comparison decision, replacement, context and events.
- `events` reports counts and earliest deadlines for active low bindings, automatic returns,
  pending retries and current rests. `rest_sessions` counts active sessions bound to resting accounts.
  An account outside [the pool](#the-accounts-a-pick-may-use) adds no rest, and a session that leaves
  its account with the next request adds no move, rest session or retry. The preview includes `poll_at` while active or `paused`. Move and return
  are opportunities on a later turn. They run on independent clocks. Identified titles and
  children do not renew main-turn idle time. A root pick without joined execution metadata
  still counts as activity on older hosts. Saves preserve the last poll, binding and route
  timestamps and existing retry and rest deadlines.
- `snapshot_id` (`<boot_id>:<nanoseconds>`) and `generated_at` name the moment it read.
- `stop` is null or the [preflight code](#stop-reasons) and optional `retry_at` from
  `decision.stop`, also for a [stop of the choice](#stops-of-the-choice), whose `effects` are empty. A
  remaining host decision gives `host_selects` with its `why`.
  The two held-route exceptions are `route_suspended` or `route_unfit`, with `params.cause` (the
  decision's `reason_code`), `params.provider`, `params.model` and `params.leave`, when the session's held route
  cannot run the turn: the real turn is stopped, and `effects` is empty.
- `replacement`: the [replacement order](#replacement-orders) walk for that request under the
  draft: `outcome` (`requested` or `replace`), the matched `source` key, `reason_code`, `reason`
  and `reason_params`, and each step's `provider`, `model`, `mode`, `outcome` (`chosen`, `skipped`,
  `stopped` or `not_reached`), `reason_code`, `reason`, `reason_params` and `after`: the step,
  counted from 1, that stops the walk before it, omitted while it can run. The step that stops the
  walk gives its own `reason_code` even when the walk ends before it. A step the walk would choose
  leaves the later ones as backups; the snapshot's `config.fallback_map` steps carry the same
  `after`. `uncertain` is
  `caller_assumed`: the preview assumes a verified caller. `purpose: side` answers `not_main`,
  and `shadowed` lists lower-priority matching sources. `shared` names other registered models
  using this source. `decision` names the model used for the account prediction.
  `routes_ending` counts affected automatic routes for the requested model.
  `routes_suspended` and `routes_resuming` count manual crossings affected by the mode change.
- `context`: the requested model's context limit under the draft, `tokens` and its `source`:
  `exact` (its own key), `normalized` (the key it matches with case and a `[...]` or `(...)`
  suffix dropped, in `key`), `family` (the built-in size for the prefix in `key`) or `unknown`
  (`tokens` 0, no switch to it). The estimate is the greater of `input_tokens` and the last turn's
  input, cache read, cache creation and output combined; add `max_output` or 32,000 to get
  `need_tokens`. Equality fits. The same estimate gates a replacement, where the real request also
  counts its body bytes / 3 + attachments * 1600. `context_fallback` shows the inherited limit after clearing an override.
- `effects`: what the real pick would do beyond choosing: `replace_model` when the turn runs
  another model than the one requested, through the walk or the session's held route, `read_quota` when it reads quota first, and `bind_session` when it picks an
  account. The preview does none of it.

### Management routes and the page

Under `/v0/management/quota-pilot/`, behind the management key: `snapshot` (optionally with
[serving accounts](#serving-accounts) and a preview of the pick), `timeline` (with
`range`, `7d`, `14d` or `38d`: [quota left over time](#quota-left-over-time)), `usage` and
`usage/session` (each with `tz`, the page's time zone, and `kind`, a model's own week as in
[where quota went](#where-quota-went); `usage/session` also answers `events`, the
session's failed attempts, retries and moves in the range, each `{t, event, account, label, to,
to_label, model, cause, status, wait_ms, try, since_first_ms, ok, answered, move, why}` with `event`
one of `failed`, `retry` and `move`, and `why` a move's cause), the
[policy operations](#policy-operations) `schema`, `POST validate` and `POST preview`,
`selectors` (the [payer rules'](#payer-rules) selectors), and `POST refresh`, which answers
`{read, failed: [{account, label?, failure, status?, additional_labels?}], complete, login_timeout?}`.
The [quota check deadline](#reading-quota) covers scheduling and waiting for reads.
Refresh also reads the model registry and flushes
the usage log before replying. If the account list is missing or empty, or the deadline
passes during scheduling (including login lookups), Refresh returns `complete: false`,
`read: 0` and an empty `failed` list. If the proxy listed the accounts and the deadline
passed while checking sign-ins, the response also includes `login_timeout: true` so the page
can explain which step timed out. Once scheduling finishes, `complete` stays true even if
every read times out.

The page reads one route of the proxy's own beside these, only while a fallback rule runs from one
Claude model to another: `GET /v8/management/config/upstream/claude/model-level-cooling`, that one
value and never the config as a whole; a path not set answers 404, which is off
([ADR-0008](adr/0008-the-ledger-reads-two-host-facts.md)). It exists in every CLIProxyAPI from
8.0.66 on. The preflight in Settings comes from the model decision alone, with or without a rule.

A shared usage read contributes once to `read` on success or one entry to `failed` under the
sign-in used for the request. The page uses the masked `label` when available and falls back
to `account`. Only `refused`, `limited` and `http` include `status`. For a 401 or 403, Refresh
names only the sign-in whose token was refused. It does not retry with another token in
the same check.
For other shared failures, `additional_labels` lists the other sign-ins by masked label so
the page can count and display each affected sign-in.
Profile checks alone do not count. Refresh and `/pool` can wait
for a Claude profile check until their own deadlines. If the check is still running then,
each reports the completed usage result, including any provider error.

Refresh reports `failure: "late"` for each scheduled usage read still pending at its deadline.
A caller that stops waiting for an active read leaves the snapshot unchanged.
If a worker picks up a queued
usage read after all callers' deadlines have passed, it skips the provider request and records
`read_failure: "late"` in the snapshot for each sign-in still in scope. A usage request that
exceeds its own deadline records the same failure. Other failures are `login` (unreadable sign-in),
`refused` (401 or 403), `limited` (429), `http` (any other non-200 status), `network` and
`unreadable` (a usage response that tells [nothing of the limits](#reading-quota)).

The snapshot and Ledger show the latest read failure (`read_failure`, `read_status`).
The plugin remembers a usage 401 or 403 in memory for the sign-in that supplied the token.
While any enabled sign-in on the seat has an unresolved refusal, each due sign-in uses its
own token. Refresh counts those reads separately. A later failure, including a timeout or
failed login lookup, changes the displayed reason but keeps the reads separate.
Only a successful usage read with that sign-in's own token clears its refusal. Removing
the sign-in or changing its account discards the mark. Sharing resumes once no enabled
sign-in has an unresolved refusal and outstanding individual reads finish.
Other provider failures appear on each sign-in still in scope. Provider failures leave the plugin's own error
unchanged. The plugin records its last error and time (`last_error`, `last_error_at`)
until the same operation succeeds again. This covers reading the host's account list or
registry, writing state, reading or writing the usage log and clearing an account's cooldown.

CLIProxyAPI serves five resources without authentication under
`/v0/resource/plugins/quota-pilot/`: `ui`, the page (it carries no data and asks the management
routes for everything); `band`, the snapshot for the band; `pool` and `pool-v2`, the
[pool document](#the-pool) and its [schema 2](#schema-2) for agents; and `session`,
[the owned session](#the-owned-session). Any other path answers 404 with no data. The plugin serves a management route only on a `/v0/management/` path, so a
resource path named like one (`usage`, `timeline`, `snapshot`) answers 404 too.

`band`, `pool`, `pool-v2` and `session` need a client key the proxy accepted for a request in the last week: a
usage record names the key the proxy let in, and the plugin keeps its SHA-256, never the key. A
proxy without `api-keys` lets every client in, and so every band, until a request with a key shows
it asks for keys; one without a key sent before that, answered late, does not open it again. The
band's snapshot carries opaque account ids and no emails or paths.

Before the first success, an accepted key can name an unowned session and read its band
snapshot, but the plugin rejects switch, route and back commands.
[`Observe`](../plugin/core/state.go) sets the band's owner for the session root on the first
successful usage record with an account. Even a side request or child session can establish
that owner. From then on, only the owner's key can read, name or control that session through
the band, and no key can once the session is [ambiguous](#the-owned-session). The session expires after 24 hours of inactivity unless a user-chosen binding or
route keeps it alive. Routing keeps other callers off a session's route by its
[principal](route-identity.md#route-principal). The plugin holds that in memory, so after a
restart it applies again from the owner's next successful main turn.

Per-model fallback aggregates (`providers.*.fallbacks`: source, target and session count) are
management-only. `BuildForBand` removes them for every client key, including a session's owner;
the owner's own session route stays visible. Shared quota does not grant access to other clients'
model-specific activity.

#### The owned session

`session` ([`State.Owned`](../plugin/core/owned.go)) gives a client key the one session its
principal owns, and takes a between-turn command for it. It reads the session the
`X-Quota-Session` header names by its canonical root, `claude:<session id>` or
`codex:<thread id>`. No other form is guessed at: a band's raw id, a child, a cache key or no
header reads no session. The caller is the client key the proxy accepted in the last week and the
caller scope the host derives from that key (`session.CallerScope`). The plugin derives that scope
for the read and keeps nothing of it. A header cannot name a caller, and a scope sent as a key is
a key the proxy never accepted.

The key reads the session only when the session's [principal](route-identity.md#route-principal)
is that scope, verified by a correlated main success under that same key, and the session is not
ambiguous: no success under it is known to come from another key or scope, or from none. A first turn that failed, a provisional replacement
not yet confirmed, a side request, a compact, a child, a fork, a cache key and conflicting thread signals
verify nothing. A key shared by several people is one principal. The principal lives in memory: after
a restart the session waits for the owner's next main success. Only whether the session is
ambiguous is saved with it, so a restart never makes an ambiguous session readable. The exception is
a session saved without that mark, as 0.4.1 saved every one: it counts as its saved key's alone until
another key succeeds under it
([ADR-0017](adr/0017-client-companions-and-session-ownership.md#sessions-saved-without-the-mark)).
Every read and command checks all of this again.

The answer,
`{schema_version: 1, boot_id, generated_at, reason?, session, ack?, stop?, pool, accounts_unread?}`, is
bounded. `session` is that one session, or `null` with a `reason`: `no_session`,
`no_caller_scope` (a proxy without `api-keys`), `not_owned` (another principal's session, or none
by that id: the two read alike), `not_verified` (this key's session, without a main success since
the proxy started) or `ambiguous`. It holds `id`, `generation`, `context_length`
and the band's [session view](#quota-band), with opaque account IDs and no fallback offer.
An owned Claude read with `X-Quota-Preference: view` includes the conditional offer and last
choice. Only `identify` requests the verified client reference. Without the header these fields
stay out of the response. `pool` holds every provider's accounts, masked as `band` masks them (opaque
IDs, no email, no credits). Both keep extended windows. `maskProviders` sets
`limiting_window` to the applicable reported window with the least remaining share. It uses
`appliesTo` and breaks ties by stale first, then oldest observation. The band uses the current client
selection for model-scoped routes, limits and eligibility. Unscoped routes still apply. A
selection that names no model (`default`, `best`, `opusplan`) counts as none. The band,
`quota-session` and the footer name a window and a stale reading in the Ledger's words, whose
catalogs the CLI test reads.
A saved reading dated over a minute ahead of the clock at a restart loses its `observed_at` and
reads as stale. All three keep its figure and show its age as `unknown`. The command and the footer
refuse an answer whose `observed_at` is present but not a time.
`incomplete` marks a missing required reading, a limit the account [lost](#reading-quota) that no
stale window here shows, or pending confirmation, and `stale_coverage` flags stale applicable
windows even when a different one limits the model. `served_model` and
`served_auth_id` record actual service separately from `model` and `auth_id`. This projection
does not create a forecast or treat a missing reading as zero. `stop` is the
[stop reason](#stop-reasons) the session's next request meets, only with a session read. Of the
choice of accounts it carries what `/band` does: `use`, `use_until`, `choice` while one is left out,
`accounts_unread`, and the account of a stop.

A command travels with a read in `X-Quota-Session-Command`, URL-escaped JSON
`{command_id, action, account, generation}`. The companion also sends `session`, `boot_id`
and `model` with a switch, checked against the owned session before selection. For `switch`, the session's next request
goes to `account`, an opaque id of the same provider that can serve its model now. The command
stays on the session's provider, stops no request in flight and sends nothing again. The answer's
`ack` carries `command_id`, `status`, optional `reason`, `generation` and `at`.
Switch receipts echo `action`, `account` and `model`, even when the owner check refuses the
command. The command is refused unless
`generation` is the session's generation now, which advances on a first selection, a move to another
account or a route change. The
session keeps up to 32 commands, retaining the latest choice: the same `command_id` answers the same `ack` again, and a
different command under a used id is refused. Its codes are `invalid_command`,
`unsupported_action`, `command_id_reused`, `stale_generation`, `unknown_account`, `other_provider`,
`account_unavailable` and the read's reasons. `quota-pool --session` reads the resource and sends
no command. Against a quota-pilot without it, it exits 3 with `SESSION_NOT_SUPPORTED` and asks
nothing else.

The band uses its existing seven-day key check. The two surfaces share the following commands.

#### Manual extra usage

After the first verified success, the account or model menu offers **Identify this client** even without a rule.
The owner can also run `quota-session identify --session claude:ID`. A contested client scope
cannot identify a client or authorize a choice. The reference stays out of ordinary display.
The verified owner sees an `extra_offer` with `reason_code: conditional` and opaque `targets` only
if a manual rule covers every named model on the same verified account for that caller.
The plugin checks the last joined main request, the serving registry for that model and fresh
readings. Unrelated seats do not veto the offer. A prior automatic replacement, or a turn it
yielded, can establish the observed original literal for a new native turn. Its rewritten pick
cannot use the choice. A session whose next turn goes to another provider gets
`extra_other_provider`.

Both owned surfaces carry `extra_usage` and `cancel_preference`. Send the canonical Claude
`session` on `/session` or raw session ID on `/band` with the corresponding command header,
`action`, fresh `command_id`, `boot_id`, observed `generation`, literal `model` and opaque
`account` (`auth_id` on the band). A cancellation also needs the pending command's `choice_id`.
Only the owner with the accepted scope and correlated main success can act. A new choice
supersedes the previous one. Cancellation and reservation use the same lock. A late cancellation
cannot affect another choice. Switch has no payer authority.

Match the receipt to the command, boot and session. A rejected receipt echoes the command's
`action`, `account`, `model` and `choice_id`, even when the owner check refuses it, so both
surfaces say **Not applied** with the reason. A preference whose offer changed after the read
is rejected with the offer's own reason; `invalid_command` means the model changed. Only a
missing or mismatched receipt is **Unconfirmed**. An applied preference acknowledges
`conditional` with server time `at` and `expires_at` ten minutes later. A replay returns the
original receipt without extending the deadline. Nothing is sent upstream and no binding moves.
The band and terminal read the same `extra_choice` with account, model, command ID, deadline
and pending or closed status. A closed result identifies one selection, a skip with reason,
cancellation or expiry. It proves no charge. The band can dismiss that result locally.
Choices live in memory. Revocation, rejection of a reload, ambiguity or generation change
invalidates authority. A restart requires fresh identification and a new command.

The one pre-route decision takes included service first, including low or uncertain evidence.
A valid reservation can hold the original model for this execution ahead of an automatic
preference or replacement, even if an automatic route already exists. An automatic payer
needs a matching serving seat and fresh evidence to defer a replacement. It never takes turns
back from an active automatic route; only a reservation makes that route yield. Neither prediction
can know the actual offer. A miss creates no new request.

Only the next main execution on the same root can claim it at its first pick. Titles, children and
side work leave it pending. If the plugin ends a continuation with
`400 thread_unsupported_request` before any pick, the stateless resend can claim it within the
original deadline. Otherwise even a host response without a pick closes it. An omitted target gets
`not_offered`. Fast, unknown mode, an unjoined pick, a model change, routed model, variant or
uncovered advisor or fallback gives no manual permission. The plugin rechecks the target's
verified account, registration, reading, caller and manual permission for every named model at
dispatch.

A usable included offer, even the session's own, closes the choice with `included_service`. A low
reading counts. Unknown or stale evidence closes it with `included_unknown`. So does a used-up
window whose newer, lower reading still [waits to be confirmed](#reading-quota): the old figure
ranks the account until then, and lets neither a manual nor an automatic rule pay. A session on an
extra-derived binding still follows the [ordinary recheck](#payer-rules) without that choice.
Otherwise a valid choice marked `claimed` puts the target first. Only correlated success records a
move. A refusal grants no retry permission. Later qualified picks need independent authority or the
baseline order. That order can still reach a paying account, or hit the host's attempt limit first.

#### The terminal command

`quota-session` ([`scripts/quota-session.py`](../scripts/quota-session.py), Python 3 alone,
[installed](#installing-the-command) from its own release archive) is the companion for a person at
a terminal, and the only client that sends `/session` a command. It takes
the session as `--session claude:<id>` or `codex:<thread id>`, else `QUOTA_SESSION`, and the proxy
and key as `quota-pool` does, with the same refusal of a key over plain `http` to another machine,
no redirect, and a loopback address reached without `http_proxy`.

- `show` uses the same `summary` as the Codex footer. It shows Last and Next when service and
  selection differ, the limiting window’s balance, reset, reading age and stale state, the [preflight](#stop-reasons)
  and any [low-quota reminder](#low-quota-reminders). A running Claude retry appears first, even
  past the deadline to start it. A resting account, selected or offered, says when it is tried
  again in the band's words. In the footer, as in the band, a certain move outranks low quota. Only
  eligible targets have quoted commands. What it says of the accounts in use has the rules and the
  words of [the band](#quota-band): `mod/tests/shared-words.ts` lists the words both say, and the tests
  of each hold it to that list. The count of them stands in `show`
  and `watch` alone. The footer leaves out where to change a stop, and shows a choice that could not
  be read only without another warning, with the limiting reading still behind it. An answer with a
  field of the choice in the wrong type is refused, as with any other field. Retry deadlines on another day
  use `2026-12-25 16:00`. Account recovery and quota resets show the local clock even within the hour, with
  the date for other days. The CLI and footer round percentages to the nearest integer like the band,
  keep `<1%` distinct from zero and round reading age to the nearest minute after the first minute.
  A terminal can emphasize the balance. Pipes and `NO_COLOR` get plain text. Codex uses native
  text nodes and theme colours. Neither interface changes the JSON returned by `quota-pool`.
- `watch` polls every 10 s until Ctrl-C. It suppresses unchanged output and clears the terminal
  before showing a change, including loss of ownership. Pipes get no terminal escapes.
- `identify` prints the verified client reference. `prefer <account id>` and `cancel-preference`
  require a Claude session, terminal input and output, and explicit `y` or `yes`. Both default
  to No. The prompt shows the masked account, ID and literal model. Choosing a preference also
  warns of possible charges. A matched receipt prints the pending deadline or cancellation.
  `show` and `watch` read the same result as the band.
- `switch <account id>` takes only the opaque id `show` prints: a number would be counted again
  from a fresh read and could name another account after the inventory changed, and a masked label
  is not unique, so either is refused before any request (exit 2). It reads the session first,
  refuses another provider's account before sending anything, shows the target’s limiting balance when available, and asks `[y/N]`, naming the label
  and the id, at a terminal: from a pipe or a script it sends nothing (exit 2), and anything but
  yes sends nothing (exit 1). A switch only counts as applied when the boot, owned session,
  command ID, action, account, model, receipt generation and resulting selection agree. Generation
  must advance once. An already selected account needs no command. A missing or inconsistent
  answer is unconfirmed. Check again with `show`. No automatic resend follows a lost reply.

It cannot approve a provider change, route or transfer. The status line below is read-only. A session it cannot read shows
only `No linked reply yet`, or that several clients share the session. An applied switch touches
`~/.cache/cliproxy-kit/session-switched`, an empty file, for the status line.

With `QUOTA_SESSION_PROJECT=1`, and only then, `show`, `watch` and `switch` also name the session's
[project](#where-quota-went) on each read: run inside a git repository, they send the main
repository's folder name (a worktree's too, from `git rev-parse --git-common-dir`) as
`X-Quota-Project` and its `origin` remote as `host/owner/name`, without credentials, as
`X-Quota-Repo`. No path, title, prompt or file of the client's is read or sent, nothing outside a
repository, and the status line never sends it. The plugin takes them only for the session the key
owns, and shows them only where neither its band nor a folder on the proxy's machine places it.

#### The Codex status line

`quota-session statusline` is a stdio MCP server for Codex CLI 0.177.3's experimental custom status
line (`tui_extensions_statusline`, Custom status line in `/experimental`, on by default in 0.179.0; the contract is the
[`create-statusline` skill](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/skills/src/assets/samples/create-statusline/SKILL.md)
Codex ships). Its one tool, `statusline`, titled Quota Pilot, carries the footer's entrypoint
`ui://quota-pilot/statusline` in `_meta["openai/ui"]`, is marked read-only, and calling it reads
nothing. Codex reads the resource with `resources/read` about once a second, with the displayed
thread's snapshot in `_meta["com.openai/codex-statusline-state"]`, and stops the footer on a read
that takes 5 s, an error after two retries or an answer that is not one JSON UI tree; so the server
always answers with a tree, an error drawn in it.

The session is `codex:` and the snapshot's `thread.id`, read from `/session` with the server's key
as `show` reads it, and never with a command. One answer is kept for each proxy, key (by its hash)
and thread, for the last 32 threads. A read of the proxy runs in the background at most every 10 s,
a refused key's included, and at once after the switch file changes, the thread's model changes or its run state turns `ready`
from `working` or `thinking` (a turn ended). A footer read waits at most 250 ms for the background request.
The compact row prioritizes a live warning over the limiting reading and its age. Without an owned
thread it shows `No linked reply yet`, as `show` does: `not_owned` and `not_verified` do not tell a
thread without a reply from one whose replies [cannot be linked](route-identity.md#what-codex-says-of-a-request),
such as a fork or a side chat. A thread Codex does not name, or one with any other reason, shows
`Thread not linked`. Only a transient failure or late read can keep a stale answer for that key, proxy and thread. A rejected key invalidates all cached and pending
reads for that proxy and key, and every thread shows `Send a message, or check sign-in` until a
later read is accepted: as an error on a thread that had an answer before, else in the neutral
color. An unowned thread or malformed answer clears that thread alone.
When Codex selects a different model, the footer separates the last service from the selection
and withholds the previous quota, predictions and warnings. It reads no hook, transcript or
`notify` payload and sends no project data.

#### Installing the command

The command and its status line ship apart from the proxy library, in the same release:
`quota-session_<goos>_<goarch>.tar.gz` for the library's six platforms, listed in
`checksums.txt`. The plugin store takes only the zip of its own name and reads `checksums.txt` as a
map, so the extra lines change nothing for it (`SelectReleaseAssets` and `ParseChecksums` in
CLIProxyAPI's `internal/pluginstore`, 8.0.68 to 8.1.23). Each archive is a folder `quota-session/`
with `bin/quota-session`, [`setup`](../scripts/quota-session-setup.py) and `manifest.json`.
Windows archives also include `setup.cmd`. The manifest lists the
version, the platform, the commands (`show`, `watch`, `switch`, `identify`, `prefer`,
`cancel-preference`, `statusline`) and each file's SHA-256. [`scripts/build-client.py`](../scripts/build-client.py) builds them, byte for byte the same
from the same input. No transfer, advisory dismissal or provider change is in it. `quota-session
--version` reads the manifest beside the running copy and asks the proxy nothing.

`setup install`, run from the unpacked archive, checks the platform and every file against the
manifest. Under the [installation folder](clients.md#in-a-terminal), it stages a new copy in
`versions/.<version>.partial-<pid>`, checks it again and renames it to `versions/<version>`.
It runs `--version` before activating the copy, using the script's `#!` line on macOS and Linux or
setup's own Python on Windows. Under a lock, it keeps the active and rollback versions and cleans
up older copies. `setup rollback` swaps the two. Installing an older archive is a downgrade.
`setup doctor` checks the trees against their manifests, runs the copy, and checks the link and
the entry offline.

On macOS and Linux, setup replaces the `previous` and `current` symlinks by renaming new ones over
them. The optional link and Codex entry both name `current/bin/quota-session`. On every platform,
switching versions leaves the link and entry in place. `--link` never overwrites an existing file
or link and warns when `~/.local/bin` is missing from `PATH` or another `quota-session` comes first.
`--codex` appends to Codex's `config.toml` (`$CODEX_HOME`, else
`~/.codex`; the real file when it is a link) one table under a comment of its own:
`[mcp_servers.quota-pilot]` with the installed command's path, `args = ["statusline"]` and `env_vars` naming
`QUOTA_POOL_URL`, `QUOTA_POOL_KEY` and `ALLOW_HTTP`. Codex 0.177.3 passes a stdio server its
default variables (with `HOME` and `PATH`) and the set ones `env_vars` names, by name
([`rmcp-client/src/utils.rs`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/rmcp-client/src/utils.rs#L16-L60),
L161-L173); `codex mcp add` can only write values (`--env KEY=VALUE`,
[`cli/src/mcp_cmd.rs`](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/cli/src/mcp_cmd.rs#L128-L146)),
which is why `setup` writes the table itself and never a value. It asks `codex mcp get quota-pilot
--json` first and refuses a name already taken, then again after writing, and puts the file back
as it was when Codex reads anything else. Codex refuses a `CODEX_HOME` that does not exist, so
`setup` creates it first. `setup remove` takes the table out only while it is the one written:
same lines, no key or subtable added after it, and Codex reading what was written; any other
`quota-pilot` entry stays, and while that entry still runs this copy `setup remove` stops there,
leaving the copy it runs. Codex failing to read the file once the table is out puts the file back.
It then removes the link if it is `setup`'s, the folder, and
`~/.cache/cliproxy-kit/session-switched`, nothing else of `~/.cache/cliproxy-kit/`. Codex's own
`/statusline` choice is Codex's and stays.

On Windows the PowerShell installer downloads and unpacks each archive in a fresh temporary folder.
Setup replaces one file, `current`, to switch both versions together. The first line names the
active folder and the second names the rollback folder, if any. If setup cannot read or validate
that file, installation stops before replacing either version. If a folder move fails or is
interrupted during repair, setup moves the old copy back and reports its location if that fails.
`setup.cmd` and `quota-session.cmd` in the installation folder are one small file,
[`quota-session.cmd`](../scripts/quota-session.cmd), which starts the Python program it is named
after in the version `current` names, with the first Python 3.9 or newer of `py -3`, `python` and
`python3` on `PATH`. The launcher gets `-3` for both the check and the script so the script's
`#!` line cannot select a different Python. The Codex entry names the installed `quota-session.cmd`.
The link in `~\.local\bin` calls it. An edited Codex command stays in place. If it uses that link,
setup keeps both the link and the installation. On Windows, `install`, `rollback` and `remove`
hold `~\.local\share\cliproxy-kit-quota-session.lock` throughout the operation, including changes
to the link and Codex entry. The lock sits outside the folder `remove` deletes. `doctor` reads
without taking the lock.

On Windows, setup creates a temporary file accessible only to the user, administrators and SYSTEM. If
`config.toml` exists, setup copies its access list to the empty file before writing any settings.
If setup cannot preserve that list or replace the file, the original stays. If a starter or
version pointer stays locked through the replacement retries, setup stops the switch with exit 3.
Once the switch succeeds, a failed link or Codex step leaves that version active and exits 1
with next steps.
If a locked file interrupts deletion of the installation folder, close it and run `setup.cmd remove`
again from the unpacked archive.

## The page

One HTML file, built from `ui/` with the panel's own styles and components (MIT, see
`ui/LICENSE.panel`), embedded in the plugin. The panel lists it under Plugins and shows it in a
frame; only the panel's origin may frame it (`frame-ancestors 'self'`). It uses the management
key the panel saved when "remember password" was ticked, else one typed into the page and kept for
the tab; a refused key is not retried, since five wrong keys ban the address for 30 minutes. It
follows the panel's theme, language and width. On a phone every control is at least 44 px either
way, and fields use 16 px text, so that Safari does not zoom into one. A finger on a wider screen, as
on a tablet, gets the same in Settings, the tabs, the search, **Refresh**, and the Ledger's account
menus (the `finger` mixin in [`mixins.scss`](../ui/src/styles/mixins.scss)). What
opens stays clear of the on-screen keyboard, whose height the page reads from the panel's window
(`keyboardCover` in [`host.ts`](../ui/src/host.ts)): Safari itself leaves it behind the keyboard. On a
phone it stands on the keyboard; on a wider screen, as on a tablet or a large phone held sideways, a
menu moves up as far as it must and a panel at the side ends above the keyboard. Its head stays while
its content scrolls; with less than 200 px between the panel's own floating buttons and the keyboard,
as on a phone held sideways, the head scrolls away with the content, so that the field in use stays in
view.

The Quota Pilot header shows the snapshot age and counts of unavailable or resting accounts
in use. Ledger and Settings also show active sessions. Settings waits for both the policy and
full snapshot before showing these figures and **Refresh**. A refresh that
failed says so until a later read of the page succeeds or the key changes. Below are the
four views as tabs (Ledger, Usage, Forecast, Settings). Settings replaces the provider filter
with Undo and Help. Ledger and Forecast offer search when there are more than six sign-ins.
Usage offers search when a provider is listed, and Settings once loaded. The selected limit
follows links between Ledger, Usage and Forecast. The page keeps ordinary view,
provider, window, Usage period and Forecast detail choices in `quota-pilot.uiState`, with the
accounts Usage showed last (below).
An in-memory visit holds private selections, open rows, search, focus and scroll for Back.
Browser history carries only an index. A return reads the current report again.

The Ledger and Usage use one current reading per provider, account and limit. A duplicate
sign-in counts once. A shared scope within that limit contributes its latest observation once.
Confirmed absent limits leave the denominator. Unread accounts contribute capacity but no
balance or usage.
Accounts that are signed out, disabled or paused indefinitely keep their own readings.
They contribute no balance, capacity, usage, segment or reset to the current provider totals
in Ledger, Usage and Forecast. Ledger names excluded accounts below the total. A timed pause
keeps the account in the pool. Ledger shows a proxy cooldown with its retry time when known.
Historical usage still includes its original contributors.
The Ledger adds the remaining percentages and Usage adds the spent percentages across plans.
When a positive model balance resets at or before the end of a known block, it contributes zero
points to the total left. Its actual reading still determines usage. The two numbers no longer
have to sum to capacity.
Each independent applicable limit contributes 100 points to capacity. These totals cannot predict
how many requests a plan can serve. Selecting **Total left** explains this unit. A percentage opens
Usage at that account or provider. Ledger and Settings share the same colour thresholds for remaining
quota. A model balance blocked by an empty account limit stays visible in grey. The last blocking
reset governs one account, and the first account that can return governs an exhausted pool.
A total names another limit only when that limit blocks every account it counts. A stopped total with
quota left and no such limit says when quota can be used again.

When the report identifies a policy, the Ledger reads the Settings store for the effective order.
Both views use `displayQueue` for active accounts, followed by the same resting accounts. While
waiting for that data the Ledger keeps the order in the snapshot. This does not change routing.
The account menu holds Codex credits. The session total spans providers and includes
sessions still bound to unavailable accounts. Usable accounts also
show their own count. The four tabs use `ledgerReset` for the date and clock of a quota reset.

A successful empty account list offers the OAuth link in Ledger, Usage and Forecast. A linked
account awaiting a reading is distinct from a failed request. Retry triggers the same read
cycle as a refresh without clearing the selection. A retained reading carries its warning.

While a provider's [choice](#accounts-in-use) leaves an account out, these figures cover only the
accounts whose `use` is `on`, `lent` or `filling`. One that is `off` or `new` keeps an empty segment
and counts neither as read nor as unread. One disabled on the proxy has no segment and no part. With
nobody in use, fewer than two displayed accounts or no reported windows, Ledger omits the total.
A missing reading in a known column shows a dash.
If the provider has no readings yet, Ledger labels the unknown quota on the account itself.
Forecast keeps any history without presenting its last point as a current balance.
The total row counts accounts in use according to the snapshot's `choice`. With a search it counts
only the accounts shown.
With disabled accounts alone there is no such count, here, in the band or in `quota-session`.
The row of an account that is left out stays in its place with its figures, set back, and says that
it is not used, until when if a time ends it, or that it is new and waits. One that is lent or fills
in says that it takes over for now. This stands before the reason the row gives. **First for new
sessions** marks the first account in use that is ready. The account's status opens its
Settings menu. When there is no status, its name opens the menu. Back restores the filter,
scroll position and focus.

Ledger uses seven days of history and the 24-hour pace. A search that hides accounts hides
the provider's estimate. Ledger also omits the estimate if the projection skips any
account counted in the total. A dated estimate opens Forecast. An empty limit shows its next
known reset. Only future estimates appear. The account row shows each reset as a
clock time, with a date when needed. A stale reading with no reset says the time is unknown.
Wide cards share the visible set of window columns across providers. On a phone each applicable
limit has its own line. Each provider shows only limits with at least one visible reading.
A confirmed absence has no bar. An unread limit keeps its place.
For an unavailable account in use, the Ledger marks the last known blocking reset as **Back**
using the same account facts as Settings. A failed read, a stale or confirming shared limit,
a rest, or an unknown return time leaves only quota clocks. A family limit resetting with its
blocker marks the expiring balance instead of repeating the clock.
A single account carries its own estimate. Active replacement sessions remain visible in Ledger.
The editable routes and the per-model cooling caveat live in Settings.

While the model check below the account order in Settings is open, each snapshot refresh
also refreshes the selected model's [preview](#serving-accounts). It shows which account a new
session likely gets and the reading or reset that puts it ahead of the runner-up. It also
explains when the plugin leaves the model to the proxy (no account serves it, or which do is not known yet). A second
choice takes a session in use, and adds what its next request would meet: kept, moved and why,
or held, with its bound account and the one a failover would take now as separate facts; once
the snapshot no longer lists that session, the page previews a new session again. A line under
it names the first thing the preview cannot know (`uncertain`). The deciding comparison and
any other such notes fold under **Why this account?**, or **Details** when no account is
named. **Account order and quotas** expands to list the model's
accounts in pick order, each with its rank in words (ready and its reset, low or used up and
when it is back, resting, disabled, cooling, not in use, not offered, not registered); unknown
codes get a local explanation without raw plugin text. The [preflight](#stop-reasons)
appears above the pick, including before any replacement exists. For example, `All accounts
resting. Earliest retry 14:20. Starting now may still use a resting account.` A retry on
another day includes the date. Unknown times give an action instead. A [stop of the
choice](#stops-of-the-choice) is said there in place of a pick. This read sends no
model request and imposes no stop. A folded
list gives each sign-in's full account reference to copy. Choosing a model asks for nothing
else and changes nothing.

The Ledger requests `GET /v0/management/quota-pilot/snapshot?ledger=1`. The management
snapshot adds the latest Claude `extra_usage` once per seat on its representative credential,
using the same reading as the serving row. This needs no model selection. The plain snapshot,
logs, exports and clients receive no monthly amounts. State, age and freshness are separate.
Ledger shows the line only when Claude reports extra usage as enabled. The model ranking in
Settings also shows other states, including unconfirmed and missing readings. When available,
the monthly limit, amount used and balance appear in the reported currency. The line shows
the reading's age if it differs from the account's or the reading is stale. The figures live
only in memory and on the page. Claude can charge for a request once included quota runs out,
even with no payer preference.

Usage offers the provider, individual accounts and all providers. Opening Usage from All starts on
the first provider for that visit. Only an explicit provider selection changes the shared filter
saved in the browser. After a reload Usage shows the same filter, accounts and quota window again,
**All** included. The browser keeps an account by its opaque reference, never its file name or
email. A sign-in without a reference, or one that has left the proxy, opens on its provider. With
more than three provider groups, a single selector replaces the account buttons. The cards show
current usage regardless of the activity period. A provider's card counts an account not read yet at
100% and names it, as the Ledger does.
For a single provider or account, the unfiltered quota table shows projects, usage before
logging and usage without a matching request from the same report. Sessions, temporary folder
subtotals and undated usage already belong to these amounts. The largest of the project shares,
the folder subtotal and the other top-level rows sets the bar scale. Historical ranges and
searches keep their own coverage.
While a period loads, and after it failed, the card keeps its heading and the period buttons their
place. The failure names the period, or the current window, and offers Retry.
The first project opens by default. Only projects with named chart segments use distinct
colours in the table. The account buttons, card segments and Forecast detail rows follow the
Ledger order, with historical accounts after those still listed. The quota table prints a shared source once beside its
project and puts differing sources beside the sessions. On phones the last activity time sits
under the share in a second grid row with its own accessible column heading. Without a logged
window, Usage shows proxy attempts, failures, replies and tokens over 7 or 30 days and
suppresses allocation. A current 5-hour run has its own report. For weekly limits, shares
measure parts of one seat's limit and can sum above 100% across accounts or weeks.
Weekly Fable asks the report for
`kind=7d_fable` ([where quota went](#where-quota-went)), so each share is of Fable's own week, and
what it had used by its first reading is one row, never spread over projects. Among all providers
cards link to each provider's windows. The combined split covers weeks. A bar's
figures show while it is pointed at or has the keyboard's focus, and stay in the page while it is
picked; picking it again, or Escape, lets it go. The cards read the accounts the proxy holds now:
one it no longer holds still counts in the chart and the table, and a note under the chart names
it. Details explains exclusions. The chart title opens request counts, token composition, cache
and attribution. Long series scroll horizontally to preserve each date. The
table's Tokens layout keeps two figure columns, as on a phone, until the table is 900 px wide.

With multiple providers in the report, **All** offers **Across providers**. The switch stays
visible while filtering those sessions by provider. Usage reads every provider's report for
the current week or the last 7 or 30 days and lists sessions with `legs`, latest first.
Each leg shows its start, the requested and actual models, who chose the switch, replies,
failures and the sum of all four token counts. Under them the part of its own quota of each provider that
answered at least once stands on its own line, or why it is not known: no reading of the accounts
that served it there in the range, or no measured rise covering its replies. A provider whose
attempts all failed has no such line: failed attempts use no quota. The timeline has no quota cards. A return to a provider starts a new leg. Selecting
a title opens the canonical session for the same period. A provider picked keeps the view and lists the sessions it was asked for or served on, with
every leg; the search matches a session's title, id or project. Once the report knows one provider
only, the page shows the scope's breakdown again, and the view picked returns with a second
provider.

[Google products](#google-products) have separate filters by enabled sign-in count.
The Ledger groups their seven-day attempts and failures, with one availability note
for products showing usage only. It lists verified project readings separately.
**View usage** clears the search, selects that exact product and opens its last seven days,
even after a different period or Across providers was selected, and leaves that saved choice as
it is. Usage also offers 30 days,
sign-in filters and tokens. It assigns no quota shares. Forecast links to
the same report. There is no Google pick, order, forecast or route.

Forecast reads `timeline` each minute. Each provider's card offers its weekly windows.
The balance opens the calculation. The plugin sets each reading's stale flag from its polling interval. The panel projects in ten-minute steps while the timeline
is within 15 minutes of the current time. The newer of the snapshot and timeline readings
supplies the balance and reset. The timeline supplies past consumption.

Forecast checks each account separately. HTTP 401 on the counted sign-in excludes the account.
After a transient read failure the last fresh reading still counts. The panel accepts a full
`rolled` window and applies the same refill if the reset falls between polls. A five-hour
window starts full on the next use. A weekly window refills and advances to its next
scheduled reset. Other stale readings stay out of the forecast.
A limit change during the pace period excludes the affected account even across mixed plans.
Forecast names excluded accounts and keeps projecting the others. Only when none can be
projected does it keep history alone and give a reason.

Claude's pooled pace measures demand in percentage points, including across plans with
different request capacities. The remaining accounts take over an excluded account's
work at the full measured pace, even if they were idle. Accounts removed before the pace
period affect history alone.
Codex and a Claude week whose membership changed during the pace period use each account's
last active pace in turn. Claude model weeks require measured model use in the selected period.
The model's pace comes from `model_use_per_hour` alone, never from the week's use. An account the
plugin names no use for, and every account with an older plugin, gets no model projection.
When membership changes, the model pace omits the use of accounts removed or switched off.
The timeline identifies the accounts eligible to serve a model. When an eligible account
reports that it has no separate model limit, its shared week supplies its balance. Details
names these contributors when the projection includes them.
The panel projects the shared week first. At each step it caps each model balance by the
same account's projected weekly balance before choosing the next account and recording
interruptions. Only accounts with a weekly projection can contribute to the model forecast.
The model can therefore run out earlier than the shared week, never later.
Both methods apply the observed five-hour to weekly consumption ratio where available.
A model inherits the shared account's five-hour pauses even when it has a slower measured
pace. A shared-only account can keep serving the model after the dedicated limits run out.
Temporary access ends at `use_until`. The account keeps its own balance, which leaves the
usable total and the capacity line at that instant. The next account takes the remaining
minutes of the step. If none remain, Ledger and Forecast show when access ends.
A timed cooldown or rest delays service until it ends and all blocking limits reset.
A scheduled account joins with its snapshot balance at the later of that time and its
scheduled return. Until then it contributes neither balance nor capacity. The panel skips `ineligible`
sign-ins for that model. An account without history can
join at a pooled Claude pace. Where an individual pace is required it stays out until a pace
can be measured. An indefinite pause contributes no forecast.

If only scheduled accounts can be projected, the headline gives return times and reasons
for exclusions. When an excluded account in use may still serve, the projection starts at
the first return and preserves the current reading if available. Ledger omits the estimate.
Otherwise the projection starts at zero and the chart reports when service can resume.

Each model balance refills at its own reset, capped by the shared weekly balance.
A missing model reset or one within two minutes of the shared reset follows the shared week.
With the shared week empty, the family balance remains visible but the chart starts at zero
usable quota. Historical readings remain separate from simulated points. For projections
that start now, the first zero in the projected total sets the estimated run-out time.
The pace and history buttons each change the projection in one tap. The deadline sits above
the chart. Only Details on charts at least 400 px wide also labels the point. Its text goes
to the nearest position that crosses neither line nor any point, right of now by
preference. A place across now (now's line breaks around the words) wins when it is more than 40 px
nearer the point than the nearest clear place right of now; one over the past only when nothing else
is clear. Below the plot are the recovery time and the calculation rule. Details adds
the individual hourly rates and the short interruptions grouped by date. When a projection
is unavailable, the headline gives one short reason, using the plugin's `unknown` code and
account labels even when the pool is empty or the timeline has expired. If every account
is signed out, the headline names those accounts. The panel also identifies paused accounts, missing paces,
changes in model membership and missing weekly forecasts. A flat pace means no measured
change. Unrecognized codes give a generic message. The chart keeps the historical lines,
including Fable readings from accounts since removed, and the Ledger omits the date. Picking the point
where no account can serve, or where the week runs out, tells when one can again (`back_at`,
`week_back_at`). A **Details** switch on each card,
off at first and kept in the browser like the page's other choices, adds a thin line per account,
the full capacity line and [reset and limit change marks](#quota-left-over-time). The pooled line
is faded and dashed where some readings are missing and dotted where estimated. The legend
lists only visible lines and marks. Fainter lines break around the words. A search keeps only the accounts it matches, in
the list and, with Details on, as stronger lines. The chart is one keyboard stop (a slider): the
arrow keys step a reading, Page Up and Page Down a day, Home and End the ends; a point picked stays
on its time as the chart refreshes. A point's figures show in a card while it is pointed at or has
the keyboard's focus, floating over what follows so nothing moves, and stay in the page while it is
picked; Escape, or picking it again, lets it go. The accounts and their counts of each mark
are listed with Details on, or to answer a search. The pace opens on 24 hours and
the range on 7 days, for each opening of the page.

Settings requires a saved policy and the full account snapshot before showing any choices.
On a first failure, **Retry** requests each missing source. A failed policy or snapshot
refresh preserves the last reading with a warning. Retry reads the failed sources again. A snapshot from Usage lacks payment details
and cannot serve as the first full reading.

Settings shows every account of both providers, one row each, and changes count at once
([Saving settings](#saving-settings)). Its parts are in
[`components/settings`](../ui/src/features/quota/components/settings), the words of an account in
[`settingsWords.ts`](../ui/src/features/quota/settingsWords.ts), and who is used in
[`accountChoice.ts`](../ui/src/features/quota/accountChoice.ts), which follows the plugin's
[rules](#the-accounts-a-pick-may-use): a component decides nothing about it.

- **A row** has the masked name, what the account does now (first for new sessions, next, resting,
  used up and until when, off, off until a time, new), its 5-hour and weekly limits and their
  reset times. Wide rows share a timeline for the next week with the first five hours shown
  separately. Narrow rows keep the reset times without the timeline. The limiting figure
  is larger. An old reading is marked stale, an unknown one is a dash, and a limit nobody has used
  since its reset has no reset pending. The order always uses masked labels. The model check has a folded list of references.
- **On the plate** lie the accounts in use, in the order they are tried; below it the others. A row
  is dragged by mouse or finger, moved with the arrow keys, Home and End, switched, or pressed for
  its menu: use it first, use only it, leave it out until a reset or until it is turned on, bring
  it back at one. Above the first place a dragged row stands alone; below the last it is left out.
  The button beside the provider's name sets the [account order](#account-order), which a drag
  makes the owner's own. The switch shows what the owner set: an account that is lent or takes over
  lies on the plate with its switch off, and a press keeps it in use for good.
- **While somebody is left out**, a line under the accounts says what happens when those in use
  have run out, and **Use all** brings everyone back. When nobody in use can serve, a strip says so,
  why, and who could take over until the reset, or who pays.
- **An account the proxy no longer holds** stands in the list with **Remove from list** once the
  plugin says that it is gone (`choice.removed`). A name it cannot match is not shown, and every
  change keeps it: it may belong to a sign-in that is not identified yet. An account without a
  reference has no switch, no menu and no grip, since the policy could not name it. While the
  choice could not be read (`accounts_unread`) a strip says that every account is used.
- **The search** on this page lists the settings that match instead of the accounts, each with what
  it is set to now, and goes to the one that is picked. The provider tabs are for the other views,
  which keep the picked one.

The pick opens the model editor in place. **Extra usage** owns its permission controls.
**Other settings** holds the browser's email preference and a link to the host plugin manager.
The preference also applies to the model preview. Opening the manager fires no `beforeunload`,
so the page asks first while a change is being saved, or needs an answer because another page
changed something too. A question that comes before a change has saved nothing, so leaving is free.

**When a model runs out** draws one path for each entry of `fallback_map`, in
[`settingsRules.ts`](../ui/src/features/quota/settingsRules.ts), and for each model an extra usage
rule names: what is tried in turn, what happens at each step, and the stop at the end.

- **A step** within the provider is taken by itself and one that crosses to Codex asks, which is all
  the policy allows, so nobody picks a mode. A step that would be passed over now says so and why,
  in the plugin's words (`config.fallback_map` of the snapshot) while what runs is what the page
  shows, else worked out from the accounts. An account that pays by itself stands on the path before
  the steps, since it is tried first.
- **It is changed on the path:** a step is dragged by mouse or finger, moved with the arrow keys, or
  removed in its menu, and the button at the end adds one, up to eight. A pattern such as
  `claude:*` has its own row. **Set up another model** starts with a copy of the pattern's steps
  where one covers the model; removing the row gives the pattern back. A path without steps blocks a
  broader pattern.
- **Switching to Codex** sets [`transfer.mode`](#transfer-mode) for every path.

**Other settings** has a row for each group of numbers with what it does now, and the numbers behind
it: the five-hour floor, idle moves, failures, the [reminder](#low-quota-reminders), polling and the
context sizes. A number counts when its field is left, on Enter or with its buttons, within the
schema's bounds; the first rest never goes above the longest one. An emptied field, or one that is no
number, writes nothing and says why, with `aria-invalid` and `aria-describedby` on it. Every number
that is not the default offers the way back to it. The reminder needs the schema capability, and rests
while **Switching to Codex** is not **Asks first**: validation and the write leave it out then. A
context size shows the built-in one in grey; emptying the field takes the model's key out of
`context_lengths`.

**Extra usage** is described under [Payer rules](#payer-rules). **Help**, at the top of this view,
explains how to read the page (the ring only while one is drawn), what happens when quota runs
out and how the tools on a computer are set up.

#### Local examples

**Help** shows how each client on the reader's own machine is set up, one at a time: fixed commands
and lines from [`localExamples.ts`](../ui/src/features/quota/localExamples.ts), each with a button
that copies it. Nothing is sent and no key, address or file is asked for or read: where a command
needs an address or a client key it holds a placeholder. Where the browser refuses the clipboard, the
text is selected instead. For quota-pool and Codex, Help shows PowerShell commands when the
browser reports a Windows platform, regardless of where the proxy runs.

- **Claude Code.** The band's two settings, given as steps in `/config` under the manifest's own
  titles and defaults (`mod/.claude-plugin/plugin.json`, which the tests compare). The prompt cache
  lifetime is apart: the one `env` key `CLAUDE_CODE_PROMPT_CACHE_TTL` as a JSON fragment to merge into
  `settings.json`. The last line says where a handoff prompt of the reader's own goes
  (`quota-band/handoff-prompt.md`).
- **quota-pool.** The install command, the two variables it reads, and a query for one model with a
  floor. The tests run it through the public parser in an isolated environment.
- **Codex.** The [terminal installation](clients.md#in-a-terminal) and [footer setup and
  removal](clients.md#in-codexs-footer). [The tests](../ui/tests/localExamples.test.ts) compare
  the shell and PowerShell installation commands with both language versions of the guide.
- **Gemini.** The `GOOGLE_GEMINI_BASE_URL` and `GEMINI_API_KEY` lines for Gemini CLI's `.env`, then
  **Use Gemini API key** in `/auth`. **Sign in with Google** bypasses the proxy. Vertex AI through
  this client is unverified. No extension is offered.

#### Saving settings

[`settingsStore.ts`](../ui/src/features/quota/settingsStore.ts) holds the settings of one sign-in:
what the page shows, what the file holds, the undo steps, the message and the open question. Every
change counts at once: the page shows it, one write follows, and changes made meanwhile go into the
next write together ([ADR-0022](adr/0022-settings-save-at-once.md)). Opening Settings or a change in
the snapshot's policy reads the running schema and the plugin stanza again. The file's policy can
omit defaults, so the plugin validates it when it differs from the effective object.

[`savePolicy`](../ui/src/features/quota/settingsSave.ts) checks the exact policy against the
compiler's digest, rereads `/v8/management/config/plugins/configs/quota-pilot` and checks the server,
boot, load, applied digest and file tag. Existing stanzas require a strong `ETag`, sent as
`If-Match`. An absent stanza has no tag. One management `PUT` replaces the `policy` child. The proxy
owns all other fields. [The SDK host test](../plugin/hostcontract/operations_test.go) checks the
surrounding settings and the server port. At most twelve checks then compare the file and the applied
digest: two after 150 ms each, the rest 750 ms apart.

- **The message** at the bottom says what a change did once the plugin runs it: who is used, where
  new sessions start, and how many sessions move. It goes after nine seconds, not while it is
  pointed at or has the keyboard's focus. After leaving an account out it offers its weekly reset as
  the time to come back; both together are one step to undo.
- **Undo** stands in the message, at the top of the page once the message has gone, and on Cmd+Z or
  Ctrl+Z outside a text field. It takes back this page's part and keeps what another page wrote
  since. The last 20 steps live in this page only. An account that has come since waits as new, and
  one that would let an account pay again asks first.
- **A question** comes before a change after which nobody of a provider can serve, or somebody would
  pay. It names the provider, what follows, who comes back first and the models for which the plugin
  then asks about Codex. When it comes up while another view is open, that view says it and leads to
  Settings, where it is answered.
- **A change of another page or of the file** is never overwritten blindly. A refused write reads the
  file again and puts on top only what this page changed: each account, order, model or rule by
  itself, never by its place in a list, which could let another caller pay. One message says what
  both do together. If both together would stop a provider, the page asks first. When the file moves
  once more meanwhile, it stays as it is and **Try again** puts this page's change on top.
- **A change that does not get through** is taken off the page again, and the message says why and
  stays, on the other views too. **Try again** sends it once more. When nobody can tell whether it
  arrived, **Check again** only reads. A file that still carries its tag from before the write, on
  any boot, was never written. Another server's answer blocks changes until the first one is back. A
  policy the plugin rejects acts as under [Policy files](#policy-files), and the page shows what runs.
  Of a rejected file found on opening it shows the file's values, but the choice of accounts the
  plugin goes by, so a damaged choice is never written again.
- **A rejected file the page cannot show** (no `active.file`, as with an unknown field) is not written
  over by any change, whether or not an earlier file was accepted: the page shows what runs, and a
  change is taken back with the reason. A strip above the accounts gives that reason and offers
  **Repair settings**, which asks first and then writes the settings shown over the file's policy.
  The yes holds for the file as it was read: one that changed since is read again, not written over.

### Stand-in screenshots

The pictures of the page in the README and docs/ come from fictional stand-in data, never a real
log. The same data checks the page by hand without a proxy. `bun scripts/dev/readme-pictures.ts`
captures the READMEs' pictures ([develop.md](develop.md)). With `--panel-only`, it captures the
16 panel tiles and both guide pictures from one verified `readme` scene. To inspect the page by hand,
start in the repository root.

1. `bun run build` in `ui/`, which writes `plugin/page/index.html`.
2. `LAB_OUT=$(mktemp -d) go test -run TestStandInLab .` in `plugin/` (skipped without `LAB_OUT`):
   the plugin's own code reads an invented log, every time in it set from now, and writes the
   snapshot, the timelines, every usage report and session detail the page can ask for, and
   `models.json`, the model snapshot of every model for a new session and each session in use.
   Accounts of one provider share a plan, so their quota adds up and the forecast is drawn. The
   Codex accounts also read a 30-day limit, one model's own week and credits.
   Grep the folder for any identity outside `@example.com` before going on.
   Each stand-in account has a verified identity, so the model snapshots carry account references.
   `LAB_SCENE=<name>` holds the accounts and the policy of one scene of the settings page, from
   `plugin/testdata/scenes/`: `normal`, `eight` accounts, one off `until` its reset, those in use used
   up (`out`, and `filling` when others take over), `none` in use, the `odd` states, `one` account,
   `empty`, and one changed `elsewhere`; `readme` is the one of the READMEs' pictures. It writes the
   scene's `config.yaml`, and for `elsewhere` a `meanwhile.yaml`, into the folder.
   `LAB_POLICY=<file>` loads a plugin stanza instead. `LAB_REST=claude` (or `codex`) rests every held account of that
   provider after two failures a minute ago, to see the page when all of them rest.
   `LAB_GOOGLE=1` adds made-up sign-ins of the six Google products (two API keys sharing one
   project, one not in the model list, the others with no project) and their attempts, failures
   included, to see their filters and the Ledger's Google section.
   `LAB_SERVE=127.0.0.1:18442` (with `-timeout 0`) then keeps the
   stand-in running and answers the management routes from it, so Settings' `validate` and
   `preview` run the plugin's own code; `POST /lab/reconfigure` with plugin settings YAML hands
   them to it as the host's reload does. Its readings age like real ones: restart it before
   shooting Settings after about ten minutes.
3. `LAB_OUT=<that folder> bun scripts/dev/serve-lab.ts` serves the page and reports.
   With `LAB_API=http://127.0.0.1:18442` the stand-in answers schema, validation, preview, client
   list and live snapshot requests. Use `LAB_CONFIG=<synthetic YAML file>` to exercise a scoped
   save, strong ETag and reload after `LAB_RELOAD_MS` (1500 by default). Set `LAB_REJECT=1`
   to test the rejection display with an out-of-range interval, `LAB_FAIL=1` to refuse the first
   save, and `LAB_MEANWHILE=<file>` to have another page write that file just before it. A change of
   the file by hand is reloaded too.
4. Open it in a browser 540 CSS px wide and 1700 high at device scale 2, with `localStorage`
   `quota-pilot.uiState` set to the view and tab (`{"view":"usage","tab":"claude"}`, `ledger` with
   `all`, `forecast` and `settings` with `claude`), `cli-proxy-language` to
   `{"state":{"language":"en"}}` (or `zh-TW`) and `cli-proxy-theme` to `{"state":{"theme":"dark"}}`
   (or `light`) with the browser's colour scheme the same, and any key in `sessionStorage`
   `quota-pilot.managementKey`, then reload. The model picker is in Settings, below the account
   order. For Settings, use the live stand-in with the `config.yaml` of
   its scene as `LAB_CONFIG`, or the page waits for the proxy to load the file.
5. The READMEs show Claude in the Ledger and Forecast, **Quota used** in Usage, and the
   accounts in Settings. The screenshot script uses `LAB_SCENE=readme`. Put the card on a tile
   of the page's colour, 540 CSS px wide, 20 px from the top and sides, or in the middle when it
   is shorter. The script measures each card and ends the Usage picture between rows.
   It checks the loopback page, the stand-in's boot ID and the four fictional Claude accounts
   before every capture. Ada, Bo and Dee are in use. Cy returns at the weekly reset. Any other
   account label on the page stops the run.
   Round the tile by 12 px, give it a 1 px edge, and leave 20
   clear px under it. Save `ledger`, `usage`, `forecast`
   and `settings` as `docs/images/readme/<name>-dark.png` and `-light.png` (or under
   `docs/images/zh-TW/readme/`).
6. For `projects.png`, open Usage on Claude at 1100 CSS px, pick the Weekly Fable card and shoot only
   the **Quota used** card below it.

`readme/band-*.png`, `readme/buttons-*.png`, `desktop.png` and `fable.png` show the band, drawn as in
[Desktop preview](#desktop-preview). `readme/codex-*.png` is the end of a real Codex 0.179.0 screen:
in tmux at 103 columns, on `gpt-6.3-astra`, against a made-up upstream that also answers `/session`. Its
colours come from `tmux capture-pane -e`, and Codex picks them from the background that tmux's
`window-style` sets. `readme/hero-*.svg` and `readme/connect-*.svg` are drawn by hand: the words in
`connect` are live text, and the hero's are outlines of Inter.

## quota-band

The band draws above the Claude Code prompt, in a terminal and in the desktop app. What it shows is
decided once (`view.ts`: the facts, and up to two rows above the band) and drawn per surface: in
character cells in a terminal (`terminal.tsx`), and as cards in the desktop app (`desktop.tsx`),
whose font is proportional and whose widths are CSS lengths. Both paint with the names of Claude
Code's theme colours (`C` in `logic.ts`), so text and its background follow a light or dark theme
together. The shared `copy.ts` and `phrases.ts` catalogs follow the process locale.
`glance.ts` supplies both surfaces with the same readings. The open view stays stable while
Claude works. The terminal reserves rows for wrapped notices and controls before deciding
whether the cards fit. Desktop starts folded below 54 body columns. Both surfaces fold by
default when another mod draws a row. A desktop choice lasts across turns. A terminal choice lasts one turn.
The first row groups the account, answering model, any confirmed takeover and actions.
The terminal can move controls beside the remaining percentages on the second row.
It measures the abbreviated window labels before shortening the previous turn’s details.
Status words take priority over equal-length gauges. Reset times appear together when space permits.
With one row the terminal prioritizes the current account, answering model, limiting window
and controls. Context, cache and the weekly total stay in the cards. The account pane
retains the individual limits, exact context and cache detail.

A warning keeps the first row while it is true: a read error, else a running retry or the hang
watch, else the plugin's warnings, a low-quota reminder and a cold next turn. What the reader has
under way draws in the second row, under it: the question they opened, else the action running or
on its way, else one that failed, else a handoff that ended, whose words name the saved note. So
pressing a control always shows what it did. With a read error only the handoff's question shows,
because the others need the proxy's data. Without a warning an open question takes the first row,
with an action still running under it; otherwise there is one row.

A switch, route or back that worked says so for 5 s after its acknowledgement is processed and goes
by itself. Under a warning it is not drawn. Other completed notices wait for `ok`. Reloading the
band restores a stored matching notice's expiry redraw, keeping its original deadline.

The [preflight](#stop-reasons) is a warning for the requested model, including a new session.
A held route note or replacement question takes priority. The warning precedes account moves
and recent results and clears on a fresh decision. A narrow band can say
`All resting · may still start`. It has no dismissal or stop control. With `qualified` true nothing is
sent, so the row reads `Stopped: ` and the account, the cause and the time, each while it is known
(`stoppedWords` in `wording.ts`), without the advice of the other form. Where to change it is the row's
detail, the first thing to go without room. It is text, as the band knows the proxy's address but not
the way to its panel.

The band says which accounts the [choice](#accounts-in-use) uses and changes none of it.
`inUse` in `logic.ts` alone decides it from `use`: `on`, `lent`, `filling` or none (an older plugin) is in use,
and any other value is not. Whether an account can take the session stays the plugin's answer, in
`blocked`: one that is off and serves a single model for the others is on offer in the switch list, and
counts as off everywhere else. Left out comes before rest, block and plan, as quota coming back does not
turn an account on. Disabled comes before all. When the choice leaves accounts out, the
Weekly total caption shows the [account count or sole account](band.md#accounts-you-leave-out)
even if the total is incomplete. It appends `stale` for an old reading. The folded row
can still name a successor.
`accounts_unread` is the last of the warnings. A field of the choice in the wrong type is dropped, and
the rest still shows.
`ok` on a note dismisses that note alone; the current fallback's dismissal survives later move
and stayed-note dismissals, including while `/model` suspends the route, while the eight most
recent other keys are kept.

The quota cards are the account's windows, each with its reset (`view.ts`, `quota`). A stale reading
without a reset time, and a direct login's reset time that has passed, say `reset unknown`; a fresh
reading without one shows no reset.

- **5-hour**, unless its reading is missing and the snapshot's `absent` names `5h`, or, on a
  direct login, Claude Code has reported limits without one. Without a known absence, an unread
  window keeps its card and says so (`not reported yet`, `after the first reply`).
- **Weekly**. For a model with a weekly window of its own and no separate card for it, that
  window takes this card, under its name, while it has less left than the week.
- **Weekly Fable**, in the place freed by a missing 5-hour limit on a proxied Claude account:
  Fable's own weekly window, for every session model, whichever of the two has less left. An
  account that reports no such window (`absent` names `7d_fable`) reads `no separate limit`, as
  Fable then draws on the week alone. A Codex account has no such card. Neither does a direct
  login: Claude Code reports only the 5-hour and weekly windows there. Plans with a 5-hour limit
  keep the existing two quota cards.
- **Limiting window** when another applicable window such as `30d` is tighter. The stale marker
  belongs to that reading, even when other windows were read more recently.

While a [drop within a window](#reading-quota) awaits confirmation, the card and quota pane
keep the previous balance. The caption shows `counted in N min` until `confirming.by`
alongside the reset time when known.

In a terminal, account, quota, context, cache and weekly total wrap into rows of tiles.
The desktop uses equal columns of cards and ring gauges. Each quota says how much is left,
including a positive fraction below one percent. Only context occupancy says how much was used.
A weekly total adds percentage points over independent seats and labels the denominator.
A missing or pending reading withholds the total. If every account in use lacks a weekly
limit, the total says so. With no weekly parts the desktop ring shows an empty track.
A family allowance blocked by an exhausted shared five-hour or weekly window keeps its
own number in grey. It names the blocking window
and its known reset. If both block it, the later reset controls. A missing deadline stays unknown.
Figures round to the nearest whole percent, with positive amounts below 1% shown as `<1%`.
The gauge uses the unrounded balance. Below 30% it is red, from 30% to under 70% amber,
and from 70% green. Measured balances use foreground text. Empty, blocked and uncertain
readings use inactive ink. Positive terminal fills start at half a cell. Codex and a colour
terminal use four cells. Piped output keeps the words and numbers without the gauge.
Reset, account recovery and cache expiry times follow the Ledger’s local calendar, rounded to the nearest minute. Today has a
clock, other days have a date and clock, and Chinese also gives the weekday. A reset
does not promise a new account selection.

The switch menu lists each eligible account’s balances with known reset times. A change to the
transfer policy can close a submenu. Pending cancellation and route removal stay accessible.
The quota pane marks the expected account for new sessions as an estimate. Each account shows
the age of its oldest displayed reading. Stale and incomplete windows keep their own marks.
The pane lists the [windows in the band snapshot](#reading-quota), one row per kind
any account of the provider reports or says it lacks. Each row keeps its meter space and
says `no such limit` for a limit its plan lacks, or `not reported yet` for a window it has
not reported. The labels share one width, and the bars another (6 to 24 columns) that leaves the
words beside them whole. A caption too long for its row goes under the meter on a line of its own,
broken between its parts only when it is wider than the pane. Those lines all start in one column:
the bar's when every one of them fits there, else the left edge. On a direct login the
pane lists the session details first and says when the plan has no 5-hour limit.

Everything it shows of accounts comes from `/band`, read every 10 seconds at `ANTHROPIC_BASE_URL`
with `ANTHROPIC_AUTH_TOKEN` (else `ANTHROPIC_API_KEY`, else no key, for a proxy without `api-keys`),
the same wherever the proxy runs. Each read sends what only the band's device knows of the session
in `X-Band-*` headers, kept out of the proxy's request log: its title, the folder it started in, its
repository's root and remote, and the model it uses, for which the snapshot names the account a
new session gets, ranked as a pick ranks them (an estimate: the host may also leave out an account
that does not serve the model). The session and its model go with every read; its title, folder,
root and remote only once that base URL has answered with a snapshot (a new base URL starts over),
and the band reads the transcript for a title only then, so a gateway that is not quota-pilot never
receives them. On macOS and Linux it reads the transcript with `sh`. On Windows it reads byte
ranges in Claude Code, or uses Windows PowerShell when that API is unavailable, including on
Claude Code 2.1.287 through 2.1.325. Both readers limit titles to the last 8 MiB and look for
the first request in the first 64 MiB.
Resources are read-only routes, so a switch, route or back goes with the next read in
`X-Band-Command`, and the snapshot that read returns acknowledges it; one not acknowledged within a
minute, or across a proxy restart, says so. When `/band` gives nothing the band says why (a key the
proxy has not accepted yet, no plugin there, no answer) and keeps the last snapshot beside the reason.
Each read, `/band` and the model list a full refresh reads first, gives up after the read deadline
(the host's fetch takes no time limit, so a timer is raced against it): a `/band` that gave up is
reported without exposing network details. An invalid body or HTTP 401, 403 or 404 clears
the snapshot, personal notices and queued commands. The proxy answers an unused key and a wrong
one alike, so a 401 or 403 reads `Send a message, or check sign-in`: a warning only when the
session had data from that proxy and key before. A change of proxy, key or boot, or a
previously visible session disappearing from a successful read, also invalidates pending
actions and their callbacks. Outstanding commands are unconfirmed. A restarted proxy that still
knows the session takes only its own with it: the snapshot, those actions and an open question
about them. Dismissals, the chosen view, the handoff question and the cache reading stay. A transient connection
failure keeps the last readings marked stale and hides switch choices. If the [model list](#existing-manual-routes) read fails, the band
still reads `/band`. A command-bearing request holds
the outbox until its HTTP call actually answers or fails, even after the deadline; reads without
commands continue meanwhile. When that call ends in a transient failure, the command goes back to the outbox for the next read while its minute lasts.
The band matches acknowledgements by `command_id`. The plugin checks each delivery independently,
so a retry after a lost reply can apply a band command again. The
[manual extra usage command](#manual-extra-usage) and mapped choices answer duplicates
from owned history. The band never requeues a mapped choice after an uncertain delivery.
At most three HTTP calls per URL remain open, including command-bearing calls. When all three are unanswered, refreshes
report the same deadline error without another fetch; a completed or failed call frees its slot
for the next refresh. One or two unanswered calls do not hold up a newer read.
The switch menu hides duplicate sign-ins and shows why an unavailable account cannot be selected.
Where the sign-in an account counts under is off and another of its sign-ins is in use, that one has
the line, as in the weekly total (`seats` in `logic.ts` and in `quota-session.py`).
An account listed as `blocked` for the session's model cannot be selected. The Weekly total
tile adds independent weekly balances across accounts in use and shows one segment per
account. A missing or unconfirmed weekly reading leaves the total incomplete; another window's
does not. Without any figure the card shows a dash with the reason under it: no account in use,
no such limit, or no weekly reading yet. With only some readings it says `incomplete`. In a narrow
terminal the card's label is shortened before that word, and the word becomes `partial` only when
it still does not fit.
The menu and weekly tile use the latest of `back_at`, the end of a rest and the resets of
spent windows that apply to the session's model. If any such reset is unknown, the band
omits the recovery time. A window with quota left, or not read yet, holds nothing back, however
old or unconfirmed its reading. A recovery time does not predict a switch.

After a main reply, the band confirms its route with a fresh `/band` read before recording the
cache, waiting for it no longer than the read deadline. A failed read, one that gave up, or a
response without this session records an unknown route (`null`),
separately from a confirmed unrouted reply (`''`). The next cold-turn decision uses
that record, so route creation, replacement and return during the reply do not invent a second
cold write. A clear or resume while confirmation is pending leaves the new conversation untouched.

A move is worded from the session's switch record (`last_switch`), which quota-pilot writes where
the main conversation's binding changes account and nowhere else: at the success elsewhere that
moves it, and when a switch of the user's is applied. Its `kind` and `cause` say why, only with
evidence: a failure of the account it left (`d••• hung for 2m 15s`, `d••• was busy twice`,
`d••• refused sign-in`, `d••• cannot serve opus-5-5`), a refusal while used up, an idle
move, an account removed, disabled or not in use (`d••• not used for now`), the user's own switch, a pick that left the account out after
its last refusal (`d••• refused sign-in`); with none seen, `the proxy did not offer d•••`. The other
languages name the account left beside the reason too. The move row offers `switch back` while
the snapshot's `switch_back` names the account it left: quota-pilot says so per
model, each snapshot, only when that account is held, enabled, outside rest and known cooldown, eligible for the model, and listed
by a pick for that model since its last failure (any failure, any model, as quota-pilot cannot
always tell which ones the proxy cools an account for). It never moves a session back by itself. A
row too wide for the band draws its short form (`↪ Switched d••• → k••• · d••• hung`).

While a turn waits, the row says what is being tried. While the snapshot's `retry` names the
session and its try runs, the row says so (`! d••• lost its connection · retrying it, 4s so far
· may try k••• next`). That account is the snapshot's `takeover`, the one a
pick would answer once the retry ends; with none the row ends there, or says `no other account ready`. Otherwise a main step with no content for the hang watch's 30 s reads `! no answer for
45s`, adding `if it fails, a retry or another account takes over` while `takeover` names one: it
names no account, as the band cannot see where the request is. These rows show only while the
band's own main step has had no content (text, thinking, a tool call or its input) since the first
failure, or since it started for the hang watch; Claude Code's retry marker and the stream's
envelope do not count. Every content arrival is recorded on the band's clock, even before a failure
is known. `stepClock` adds local monotonic time elapsed since the latest host clock sample was
requested, including time spent awaiting its delivery, to that sample's host time.
Chunks call the host at most once a second. Content at or after the failure, shifted by the skew,
or after the band learned of it counts; the retry row reads that one answer (`answeredSince`).
The rows go at the first content, the step's end or a cancel. While its step waits with no answer
the band redraws every 2 s, and counts every live number on its own clock shifted by the snapshot's
`generated_at`, so another device agrees with the proxy; it reads `/band` every 10 s as at any other
time. A retry that kept the session leaves a note for 15 minutes, `↪ Stayed on d••• after a lost
connection · Retry succeeded; cache kept` (`cache kept` only when the retry read the cache); one
that ended in a move shows the move. An imminent move off a resting account or a binding whose retry
got no answer reads `! d••• · No answer · Likely next k•••`, and one off an account that is not in use
`! d••• · not used for now · Likely next k•••`. Of the
proxy's alerts, a running retry goes first, then the plugin's warnings, then the hang watch.
`wording.ts` holds the English text and short form of the live, move, retry and fallback rows, and
`mod/tests/wording-cases.ts` what each says. The other languages build these rows from the shared
`copy.ts` catalog. The extra usage, low-quota and replacement question rows keep all their languages
in `extra.ts`, `reminder.ts` and `offer.ts`.

A session signed in to Claude directly reads no proxy. The desktop app's are: it points them at
Anthropic's own API with the app's sign-in. The band then shows that account's own limits, as Claude
Code reports them after a reply, and leaves out what only the proxy has: accounts, switching and its
alerts. Once that report names any window, a plan without a 5-hour limit has no 5-hour card, and
the pane says so. In place of `quota` it has `settings`, which opens the same pane with the band's
settings alone, as the pane does when the proxy gives no snapshot.

Context, cache and model come from Claude Code itself, so the rest works either way:

- **Cold turns.** The next turn finds nothing cached when the session moved to another account or
  provider since its last reply, its model changed, or the cache's time ran out (the TTL in use:
  `CLAUDE_CODE_PROMPT_CACHE_TTL`, else an hour on a subscription and five minutes on a key). The row
  says why and what the next turn rewrites, with an estimate at API list prices: the cache-write
  price of that TTL, against the cache-read price warm. A model without a known price shows tokens
  only. The cache meter starts only after a reply that read or wrote the cache. While a turn runs,
  that turn pays for the spell it started in, so the row shows only for a switch or route the reader
  made after the running request left: that one makes the following turn cold.
- **Moves.** With a warm cache at or above `confirmColdAbove` tokens (0 for any size), the band
  shows the cost and asks before an account switch, a route or going back from one. With `hand off first`, the
  band waits up to ten minutes for the new session to appear in the snapshot before sending
  the command for that session.
- **Handoff.** Claude writes a note over the conversation from its cache (`$.model.fork`), in fixed
  sections: goal, done, not done, changes, watch out, next step; or as the reader's own prompt in
  `<Claude Code's folder>/quota-band/handoff-prompt.md` says, read at each handoff, with the same
  context after it (the latest reply, and the message given to `/handoff`). The note is saved under
  `~/.cache/cliproxy-kit/handoff/` and read back, the conversation clears, and the new one starts
  from the note, sent at once with that message after it (put in the prompt if that fails). None of
  this needs the proxy: when it stops answering, restarts or refuses the key meanwhile, the handoff
  finishes and only a move queued with it is dropped, which its row says. Once the note is saved,
  every outcome names its path, and a message that reached no new session goes back in the prompt.
  Suggested at `handoffAt` percent of the context; `/handoff [message]` at any time.

### Desktop preview

The desktop app draws a mod's tree with its own CSS: Box widths in `ch` (percent strings kept),
heights and vertical gap or padding as `calc(n * .5lh)`, `borderStyle` as a 1px theme border with
radius and padding, colour names as theme variables, plain Buttons as ghost buttons, Svg as an
`<img>` that sees no theme variables, and the slot under AbovePrompt present even when empty.

To see the band there without the app: a scratch test in `mod/tests` (fixtures from
`band.test.ts`) prints `JSON.stringify(await ui.drawn())` for a `surface: 'desktop'` mount, a small
script maps that tree to HTML with the rules above, and a browser screenshots it; remove the scratch
files after. A `surface: 'terminal'` mount gives the terminal's tree: widths in `ch`, a wide
character in two, and Claude Code's own theme colours. The READMEs' two bands are that tree at 103
columns, in 13 px Menlo on 20 px lines, in a rounded window 838 CSS px wide: `band` with a warm cache
and its name on it, and `buttons` before a cold turn, with the switch menu open and its three controls
numbered as the list below it numbers them. `LANG` in the stubbed environment picks the language. The
app's dark theme, sampled: page `#151515`, band frame and card `#212121`, card border `#373737`,
composer `#1d1d1d` with border `#4a4a4a`, success text `#459625`, warning text `#c78b28`, muted text
about `#9c9a92`.

## What this release runs where

The [client checks](../scripts/test_client_gate.py) exercise CLIProxyAPI 8.0.66, 8.0.69 and 8.1.23
with synthetic accounts. The [host contract](#upstream-behaviour-it-relies-on) also runs the
library built against the pinned SDK with a newer proxy module. The CI job
[`released-proxy`](../.github/workflows/ci.yml) runs CLIProxyAPI 8.1.40 on Linux, macOS and
Windows (amd64 and arm64), and 8.0.66 on Linux and Windows amd64. With made-up accounts,
[`test_released_proxy.py`](../scripts/test_released_proxy.py) checks store installation, the page,
routing, and updates and rollbacks during a request. On 8.0.66 it restarts the proxy before
reinstalling a version the process has already run. [Manual
routes](../scripts/test_manual_routes.py) exercise the band alert, dynamic menu and **Back to
`<model>`**.

Automatic replacement needs an authenticated caller scope on the native main turn.
An automatic payer additionally needs the request and account pick to be joined.
The host exposes no verified stop for every path when all accounts rest. The
[stop reasons](#stop-reasons) describe what a caller can observe. Google activity is
observed only. The weekly pool and the full window pool each have their own callers.

## Upstream behaviour it relies on

Checked against CLIProxyAPI 8.0.69 and 8.1.23, the oldest supported being 8.0.66
([ADR-0010](adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)), and Claude Code 2.1.296;
the quota headers, the usage endpoint's `limits` and the profile's plan name against Claude Code
2.1.321:

- A scheduler plugin that handles a pick bypasses the native selector, session affinity included.
- Pick requests carry `canonical_session_id` (`claude:<session>`, with `:agent:<id>` for a
  subagent) and `parent_session_id`.
- Each upstream attempt publishes one usage record, failures included, with the rate-limit headers.
  The proxy can hand a record to the plugin again when it could not confirm the delivery, under
  the same execution id. Codex's image tool publishes its own model's tokens in a record beside its
  attempt's: another execution id, the same request, session and account, the tool's model and no
  response model. Both are read from the proxy's source (`helps.UsageReporter` and the plugin
  host's usage replay); no test here exercises them.
- Resources registered by a plugin are served under `/v0/resource/plugins/<id>/` without
  authentication, for GET only and without a body; its management routes need the management key.
- A usage record names the client key the proxy accepted (`config-api-key`'s principal), and none
  when the proxy has no `api-keys`.
- A plugin library replaced in place, under the same file name (a library copied in by hand), is
  loaded again only when the proxy restarts. A store install or update writes the library under a
  name with its version and moves the store's record (`plugins.configs.<id>.store.version`) to it,
  and the proxy loads that library at once, retiring the one it ran (checked on 8.0.15 and 8.0.69);
  at start it deletes the libraries of versions the record does not name. On Windows it loads a copy, so
  the installed file is never in use (8.1.40).
- A plugin declares the plugin schema of the CLIProxyAPI it is built against, and a proxy refuses
  a newer one than its own (`plugin schema version 10 is not supported` in its log): quota-pilot
  built against 8.0.69 declares 10, which CLIProxyAPI 8.0.49 and later accept and 8.0.48 and older
  refuse; a quota-pilot built against 8.0.16 declares 6 and loads on 8.0.69. CLIProxyAPI 8.1.23
  declares 13 and loads the quota-pilot built against 8.0.69, as each release is: the CI job
  `plugin-newest-proxy` builds the library against 8.0.69 and runs every test against 8.1.23, the
  host contract loading that library.
- The `cliproxyapi` binary has no version flag. Started to ask, it runs as a second proxy: it loads
  the plugins and, at start, deletes the libraries of versions the store's record does not name
  from the running proxy's plugin folder. Its version comes from Homebrew (`brew list --versions
  cliproxyapi`) or the panel.
- The desktop app points its Claude Code sessions at Anthropic's own API with its own sign-in, so
  they bypass the proxy; a prompt a `prompt.submit` hook drops goes back into the prompt box.
- The desktop app lays a plugin's tree out as CSS: widths in `ch`, heights and vertical spacing in
  half lines, colour names from its theme, an SVG as an image that sees none of the theme. Beneath
  the band it draws a slot for the engine's own drawing, as an element even when that is empty.
- Up to Claude Code 2.1.322 the mods that draw above the prompt are one chain, and a mod's
  `next(e)` answers what the mods beneath it drew; from 2.1.323 each plugin draws a row of its own,
  `next(e)` answers the engine's, and `AbovePromptList` lists the rows once they settled. The band
  reads both, so it keeps to one line beside another mod's row on either (its tests pass on 2.1.321,
  2.1.322 and 2.1.323).
- A plugin's `$.state` survives a module reload but is wiped at the end of every `session.end`, a
  `/clear` included, which no `session.start` follows; `classic.SessionStart` with `source: 'clear'`
  does. Every `$.state` read within one dispatch sees one moment, so a change made meanwhile by
  another hook is not seen there.
- Claude Code sends its session id in `X-Claude-Code-Session-Id`. When it uses server-side
  message threads, an expired thread gets `404 thread_not_found`, which CLIProxyAPI 8.0.14
  and later pass through so Claude Code replays the conversation.

What CLIProxyAPI does around a failed attempt is pinned by the proxy contract test, which runs the
proxy's own account manager, API handlers and, in `plugin/contract_service_test.go`, its real
executors against a stub upstream, all in-process (`go test ./...` in `plugin/`; it passes on 8.0.66,
8.0.69 and 8.1.23, and fails on 8.0.49 to 8.0.65, which end a request at a declined pick). A proxy update
that changes any of this fails that test. The thread fixtures limit a round to one account
on 8.0.66 and 8.0.67 so the client sees the 529. Starting in 8.0.68 the host itself pins
the continuation and those fixtures use the ordinary retry settings.

- When quota-pilot declines the next pick of the same round after an attempt on A failed
  (`TestADeclineAfterAFailureWithThreeRetryRounds`): after a dropped or reset connection the proxy
  runs another request-retry round in which A is offered at once, so the retry stays inside the
  request; after a 408, 429, 500, 502, 503 or 504 the next round runs without A, which is cooling,
  so the client gets A's failure with its status; after a 520, a 529, another status such as 418,
  or a bare deadline (a 504 to the client) no round follows and the client gets the failure. With
  `request-retry: 0`, or the rounds spent, every failure goes back to the client; with A's own
  `request_retry` of 0 the rounds run without A; with `max-retry-credentials: 1` no pick follows the
  failure in its round and the next round decides (the tests named `...WithNoRetryRounds`,
  `...WhenAccountAOverridesRetryToZero`, `...WhenTheRoundsAreSpent` and
  `...WhenTheCredentialCapIsSpent`).
  Without a decline, the host can try another offered account in the same round
  (`TestWithoutADeclineAFailureMovesToAnotherAccountAtOnce`).
- The same through quota-pilot itself: `plugin/hostcontract` builds it as the library the proxy
  loads and runs it in the proxy's own plugin host, before the real Claude handler and executor. A
  connection dropped on the account it bound the session to is retried there, inside the request,
  with the proxy's default settings and with `max-retry-credentials: 1`
  (`TestTheBuiltPluginKeepsADroppedConnectionsRetryOnTheBoundAccount`).
- A decline on a request's first pick fails it with a 503 carrying the scheduler's reason
  (`TestADeclineOnARequestsFirstPickFailsItWith503AndTheReason`).
- The pick after a failed attempt names that account in `selected_auth_id`; the next round's first
  pick does not (`TestThePickAfterAFailedAttemptNamesTheAccountJustTried`; nothing relies on it).
- A request's usage records reach the usage plugin in the order they were published, one at a time:
  a failed attempt's before its retry's success, both with the request's trace id
  (`TestUsageRecordsReachThePluginInOrderOneAtATime`).
- A pick carries the proxy's ids of its request only from 8.1, as metadata (`request_id`, and
  `trace_id`, the one the request's records carry), and the client's own headers on both. quota-pilot
  reads neither id, only the session ids, so a retry is scoped to the session's binding on every
  proxy it supports (`TestAPickCarriesTheRequestsIDsOnlyFrom8_1`).
- Over a Codex WebSocket the proxy routes, intercepts and picks for each frame, all under the
  connection's trace and headers. The hooks of one frame share its request id, and the id of its pick
  (`selection_id`) reaches the after-auth hook and the usage record: quota-pilot joins them by it
  (`TestOnlyAMainTurnGivesACodexThreadItsOwner`; [route identity](route-identity.md#over-websocket)).
  A socket to an account the proxy itself reaches over WebSocket offers that account alone until the
  router names a provider (`TestASwitchTakesTheNextTurnOfAnOpenSocket`). A compact holds any socket to
  its account, and only a new connection frees it, so quota-pilot answers the turn that should leave
  503, once (`TestATurnLeavesTheAccountItsSocketCompactedOn`). A stopped frame reaches Codex without
  the plugin's body (`TestAStoppedCodexTurnSaysWhyOverHTTPAlone`), and a 503 as a closed socket.
- What the proxy reads as the request's own fault, a model the account does not serve and a refused
  sign-in, ported in `plugin/core/faults.go`, agrees with the proxy on one corpus
  (`TestTheRequestFaultAndSignInPortsAgreeWithTheProxy`, `TestTheModelPortAgreesWithTheProxy`). The
  proxy reads a failure without the requested model, so a not-found error naming the model is a
  generic 404 to it, which cools that model for 12 hours like a model it does not serve.
- A pick lists an account for a model only while the proxy would serve that model with it
  (`TestAPickListsAnAccountOnlyWhileTheProxyWouldServeTheModelWithIt`): after a 529 it is left out
  for 60 s, after a 503 with `Retry-After: 120` for 120 s, after a 401 for 30 minutes, and after a
  connection error or a bare deadline not at all; an account cooling for one model is still listed
  for another; an Anthropic 429 with a unified rate-limit rejection leaves it out for every model
  (`TestAUnifiedRateLimitRejectionLeavesTheAccountOutForEveryModel`, through the real executor).
  `host.routing.reset_cooldown` runs the reset that puts such an account back for the next pick
  (`TestResettingTheCooldownPutsARejectedAccountBack`).
- Intercept sees the model the pick names, for a model alias (`team-opus`, which the record names
  `claude-opus-5-5`) and for a request routed to another provider (whose record's `Alias` is the
  client's model), and every usage record of the request carries the trace id Intercept saw
  (`TestInterceptSeesTheModelThePickNames`). A compact request reaches Intercept with its path in
  the metadata; after its 404 or 500 the account is left alone, after its 401 or any 429 it cools
  (`TestACompactRequestReachesInterceptWithItsPath`,
  `TestACompactFailureLeavesTheAccountAloneOnlyFor404And500`).
- A broken stream's failure record (`TestABrokenStreamsRecordTellsABrokenAnswerFromAHang`): a Claude
  stream dropped after its text keeps the usage seen so far and a `ttft` from its start; a Codex
  stream dropped after its text is a 408 with no tokens and an early `ttft`; a 504 after silence has
  its `ttft` at the 504; a connection dropped after silence has none.
- Request-retry rounds have no time limit: a connection lost 135 s into an attempt still leads to a
  round that offers A at once (`TestAHangsRetryRunsInsideTheSameRequest`). With the default
  streaming settings the Claude handler writes no response headers before the first chunk, so the
  client sees a hang and its retry as one response
  (`TestTheClaudeHandlerWritesNoHeadersBeforeTheFirstChunk`).
- With keep-alives before the first token (`streaming.keepalive-seconds` above 0 and
  `send-keepalive-before-ft: true`, both off by default) the first keep-alive sends the headers:
  the client gets HTTP 200 then, a retry on A inside the request is still one response, and a
  failure handed back reaches the client as an `event: error` in the stream, a 529 as an
  `overloaded_error` (`TestAfterKeepAlivesAFailureReachesTheClientAsAnEventUnder200`).
- The [Claude continuation tests](route-identity.md#support-floor-control) distinguish a
  request that fails over within the host's retry budget from a failed turn that requires
  replay. They also check replay after a switch and when an account is disabled.
- A client's cancel during an attempt records a 499 with its wait, with no `ttft` when nothing came
  and one once the stream had started (`TestAClientCancelRecords499WithItsWait`).

What quota-pilot relied on and CLIProxyAPI did differently after 8.0.16, each with what it means
for a user:

- CLIProxyAPI 8.0.44 to 8.0.65 end a request at a pick quota-pilot declines, with a 503 and its
  reason, so no retry stays inside its request there: every retry on the bound account is one of
  Claude Code's own, shown as `API error · Retrying` with quota-pilot's reason. 8.0.66 runs the
  rounds again, as described above, so on a supported proxy nothing changes for a user.
- Keep-alives before the first token, absent at 8.0.16 and off by default, send the headers early:
  a failure the proxy hands back then reaches Claude Code as a stream event under HTTP 200 in place
  of a status. Claude Code still sends the request again (below), and a retry inside the request
  is still one long request.
- Update the proxy first if it cannot load the release's plugin schema
  ([ADR-0010](adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)).
- From 8.0.68 a continuation of a Claude message thread goes only to the account that answered it,
  which would undo quota-pilot's moves of a session that continues a thread, or fail it when that
  account cannot serve. quota-pilot now answers such a continuation `400 thread_unsupported_request`
  once the session should run elsewhere ([A message thread](#when-an-account-fails)), so a move
  holds and Claude Code sends the turn again without the thread. Whether Claude Code 2.1.323 sends
  message threads through a proxy is not established: four runs against the contract harness (print
  and interactive, feature flags on and off, an API key and an auth token) sent none.

Claude Code, checked against 2.1.296 and again against 2.1.302: through a proxy it sets no limit on
the wait for a first byte (its first-byte watchdog runs only against Anthropic's own API); its
request timeout, `API_TIMEOUT_MS`, is 600 s by default, counted from sending the request until the
response headers arrive; and it retries a 408, 409, 429 or 5xx up to 10 times. Run against the
contract harness on a local port (`TestARealClientAgainstTheHarness`, by hand, with a throwaway
config folder and a made-up key), 2.1.323 sends a request again after the decline's 503 10 times,
waiting 0.6, 1.2, 2.1, 4.1, 9.5 and 18 s and then about 33 s each, about 170 s in all; after a 529
only twice, at 0.6 and 1.1 s; and after a failure that reached it as an `event: error` under HTTP
200 as after the status it names: an `api_error` 10 times over about 170 s, the first at once, an
`overloaded_error` 3 more times within 9 s. Then it gives up with the error's text.

## Limitations

- The [choice of accounts](#the-accounts-a-pick-may-use) holds where the proxy asks the plugin. It
  does not reach the proxy's Home mode, its keepalive for Antigravity, another plugin that executes
  requests itself, or a Codex request that the proxy ties to an account by an earlier answer. Nor
  does it hold while the plugin is off, disabled by the proxy after a crash, or reloading for more
  than 10 s: the proxy then picks among all its accounts.
- Until a failure's record arrives, a second pick of the same request can answer 503 although the
  account in use has just failed; the client sends the request again.
- Rests and trials live in memory, like refusals: a proxy restart forgets them. An account that
  alternates failure and success never rests, as each success starts the count over.
- A failure's record that reaches quota-pilot later than the record wait after the next pick costs
  that failure its retry; the takeover boundary keeps the late record from starting one.
- Through a proxy Claude Code has no first-byte limit, so a retry that hangs too waits until the
  upstream ends it or Claude Code's request timeout (`API_TIMEOUT_MS`, 600 s); a cancel never
  counts against the account.
- Crossing providers changes the model and rewrites the prompt cache; Claude Code does not know a
  non-Claude model's context size, so its auto-compact timing may be off.
- Remote Control, voice dictation and claude.ai connectors do not work through a proxy.
- The cache countdown and cold turns are estimates: the server's cache state cannot
  be observed, and a change Claude Code makes to its own prompt (`/reload-plugins`, another tool
  list) also starts the cache over.
- Prices are API list prices, for comparison: a subscription is not billed per token.
- The plugin reads no client's file. Without the band a session keeps the title of its first
  request, and its project is its folder's on the proxy's machine, else its companion's, else its
  folder's; one whose requests name no folder has none unless its companion names it.
- A removed key can retain read access for up to a week. Only the pool formats can include
  Codex balances among these client views. `/band` and `/session` mask accounts and omit
  balances. Session ownership and management access have their own checks.
- The pool takes who serves a model from the names the host's registry holds and resolves no
  credential prefix and no OAuth alias: a name the host accepts only that way is
  `name_not_registered`, and an alias that hides its model family is judged on the all-models week.
- An account that can never be read (an expired login) keeps a pool whose other accounts are under
  the floor at `unmeasured`, never `short`; an enabled account with no model registered keeps every
  answer `unmeasured` until it is disabled or given a model.
- A proxy in a container that clients reach directly sees no `X-Forwarded-For`, so their requests
  are not marked as from another device.
- A usage record handed over again after the plugin was loaded anew (a proxy restart, an update),
  or after 4,096 others, is counted again. A tool's own record whose attempt cannot be told counts
  as a request of its own.
- The plugin is trusted in-process code: a crash takes the proxy down with it.
