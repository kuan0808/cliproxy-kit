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
A pick without a session id goes to the native selector.

Quota-pilot looks up the binding by provider and canonical id,
falling back to the parent session's binding. A Codex child with a distinct thread id can
acquire its own binding. A [review with the main thread's id](route-identity.md#qualification-matrix)
shares its binding. A Claude side request without tools or a thread, such as a title or summary,
uses the session's account and never moves it. Quota-pilot chooses a new binding in this order.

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
If every offered account is used up, a new session still gets the highest-ranked offer, as in
0.4.1. Existing sessions keep the binding and move rules below. A measured month without a
week stays outside the weekly ordering and needs no extra read before a pick. Named Codex
family limits do not affect picks.

Within each, an account that can serve the model comes before one that cannot (its own weekly
window used up, as Opus's), and ties break by account id. The 5-hour threshold uses the percent
left rounded to two decimal places. A pick that would choose blind reads quota first: when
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
waiting to be refused itself. It also moves when its session has been idle for
`switching.move_after_idle_hours` (1 by default; 0 never moves it), so its
prompt cache is gone anyway, while its account is no longer one a new session would get: the next
request goes to the best account at no cost. A session the user switched stays. Except for [extra-derived bindings](#payer-rules) and
[automatic policy routes](#replacement-orders), which live only in memory, a binding or route
the proxy chose lives in `state.json` for 24 hours after its last use, and one the user chose for 30
days, as long as Claude Code keeps a session to resume, so a resumed session keeps its account,
route and prompt cache. Expiry also clears that binding's retry marks and failure history.

One decision serves the pick and its explanation (`plugin/core/decision.go`): it reads the state
as the pick finds it and changes nothing, and the pick then acts on it. The
[model snapshot's preview](#serving-accounts) shows the same decision with its
[reason codes](adr/0007-surfaces-read-codes-not-sentences.md#pick-reason-codes), and the Ledger
words it for the model chosen there ([The page](#the-page)). Reading a window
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
requests without a session id, such as a script calling the API, and providers quota-pilot does not
read. Its preview does not know the plugin is there. For a session's pick, as the scheduler runs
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

A fallback within Claude (`claude-fable: claude-opus-5-5`) also needs the proxy's per-model
cooldown for Claude (`upstream.claude.model-level-cooling: true`): off, its default, one Fable
refusal holds the whole account back and the fallback has no account to run on. The Ledger reads
that one setting by its own path and notes beside such a rule when it is off or cannot be read
([ADR-0008](adr/0008-the-ledger-reads-two-host-facts.md)).

### Account order

The policy's `account_order` maps `claude` or `codex` to how that provider's equally ready accounts
rank. Equally ready means offered, able to serve the model, not resting and above the floor (step 2
above). Every other account keeps its default place after them. The order therefore never offers an
account that is not ready, adds a destination, starts or spends a retry, creates a stop or crosses
a provider. A provider left out ranks as before, and its rows carry no order parameters.

| `by` | Ready accounts rank by |
| --- | --- |
| `reset_first` | The default: the earliest relevant reset. One without a known reset comes after those with one. |
| `most_left` | The highest fraction left of each account's tightest limit (weekly, 5-hour, the model's own week, fresh Codex slots), in hundredths. A 5-hour window ready only through the near-reset exception still ranks on what it reads. When the ready accounts' limits differ in kind, they keep the default order (`order_fallback: incomparable`). |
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
[preview](#policy-operations), the Ledger and `/pool-v2`, so a preview under the same offers names
the account the pick gets. The [forecast](#quota-left-over-time) keeps its own reset-first draw over
the same accounts. Each ready row's `reason_params` adds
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
because an older binding recorded a switch or move without the thread's account, or the bound
account should not take it (a failure there since its last success, a retry waiting, a `hung` mark,
an account resting, used up, disabled or removed). A failure on that account in any session or model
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
sign-in (HTTP 401); the proxy left it out`. With none, it says `the proxy left d••• out; no failure
recorded`.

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
(the [preview](#serving-accounts)) and from the proxy's own account list; it changes nothing.

| Code | When | `retry_at` |
| --- | --- | --- |
| `all_resting` | A new session's pick: every account offered rests | The earliest rest's end |
| `retry_unknown` | A new session's pick: the account given is used up or rests, and when any account can serve again is not known | None |
| `rate_limited` | Every account offered is held back by the proxy (`unavailable` with a later `next_retry_after` in its account list), each after a 429 refused while its quota was not read as used up, within the last 30 min | The earliest `next_retry_after` |
| `cooling` | Every account offered is held back by the proxy as above, without a rate limit on each | As above |
| `unserved` | No account the proxy holds serves the model, by its model registry | None |

`stop` is `{code, reason, provider, model, retry_at?, qualified}`: `reason` is the English sentence
for a reader that knows no code. `qualified` says the request would stop before anything is sent,
on a path qualified for that stop ([ADR-0014](adr/0014-picks-without-a-resting-last-resort.md)). No
path is, so it is always `false`: the request still goes where the original order sends it, and no
surface says that nothing was sent. A session already bound keeps its account until it refuses, so
only the proxy's cooldowns give it a stop. It is carried by the model snapshot's and the draft's
`decision.stop`, by `/band`'s `stop` for the band's model (the session's next model when the band's
key may name it, else a new session's), and by `/session`'s `stop` for the owned session. Older
plugins send none, and each surface then shows what it did before.

The proxy's account list says only that every model of an account is cooling, so a cooldown on
one model of an account that serves others gives no stop; and a 429's own retry time is known only
when the proxy holds the whole account for it.

### Running another model when one is used up

The map and automatic fallback rules below apply in [legacy mode](#policy-files). Policy v1
uses [replacement orders](#replacement-orders) instead, and the two are never blended.
The [manual switch menu](#existing-manual-routes) works in every mode, within the limits of a
policy's [transfer mode](#transfer-mode).

A model can run out before its account does: Fable has a weekly limit of its own. When the model a
session asks for is used up on every account of its provider (fresh readings, an account list read
in the last 30 seconds, never on unknown source quota), quota-pilot resolves the configured
[`fallback_map`](configuration.md#configuration). When the target is used up too the map is followed
again from it, visiting each provider and model pair at most once. An explicit target provider
stays with the model while following the chain, including custom aliases whose names do not
identify their provider. The resolved target name also stays intact through interception. One
account running out is not this: the session moves to another account first, as for any refusal.

The flat-map router uses `X-Claude-Code-Session-Id` for lookup. To establish or reconsider an
automatic route, it treats a request with tools or a thread continuation as a main turn unless
the body metadata identifies a child. An agent id in a header alone escapes that check.
See the [native request evidence](route-identity.md) for the limits of this rule. A standing
route belongs to the session's [principal](route-identity.md#route-principal). Another accepted
caller sending the same session id gets the model it asked for. Selecting another
main model ignores a model-scoped route while evaluating the newly requested model's own
fallback; a new route replaces the old one. Core publishes `session.fallback: {provider, model}`
when the session's next-turn model is exhausted on every account. It uses the automatic route's
resolver to skip exhausted targets, including model-specific limits, and crosses providers, as
the offer needs the reader's press. Context fit is checked by `Route` when used, not while
publishing the offer. Healthy or unknown source quota, unavailable targets, targets no account
serves and exhausted chains produce no offer. An unset reset does not make a fresh zero reading
unknown. The band's alert and use-model action read this field; it does not classify exhaustion
or walk the map. The pane still lists the configured map. The band checks a model-scoped route
against Claude Code's current local selection before using it for the model, price, context, cache,
alerts or controls, so `/model` takes effect before the next request reaches the proxy.

- **Within a provider** the fallback happens by itself. It stands in for that model alone: the
  session's requests for another model (a title on Haiku, a subagent on Sonnet) run as asked. The
  session keeps its account.
- **To another provider** it never happens by itself. Both [existing manual routes](#existing-manual-routes)
  cover every request in the Claude Code session. Codex chooses its own model.
  A `cross_provider` setting left from before 0.3.0 loads and is ignored.
- **Someone serves it, or it does not run.** quota-pilot reads `host.auth.models` with each full
  quota poll and each refresh: the models every account has registered. A target that no enabled
  account of its provider has registered stops the chain (`claude-fable is used up and no account
  serves its fallback claude-opus-5-5`), with no route and no offer, before a session is sent to
  it. While the registry has not been read, or an enabled account of that provider lists no
  models, the target is unchecked and runs as before. The snapshot's `config.fallback_stops` names
  each rule's state, `unserved` or `unchecked`, and the band's pane and the page say so beside the
  rule ([ADR-0008](adr/0008-the-ledger-reads-two-host-facts.md)).
- **It fits, or it does not run.** The conversation must fit the target's context
  (`context_lengths`, else a table by model family). Take the larger of the last turn's tokens
  (input, cache reads and writes, and output) and the request estimate (one token per three
  bytes excluding encoded data, plus 1,600 per attachment). Add the requested output or 32,000
  by default. Codex cached input counts once. Interception stops an oversized routed request
  from falling through to the original provider. The band says why.
- **It stays.** The fallback's prompt cache is the warm one, so an automatic route ends by itself
  only when that costs nothing: at the session's first turn after `switching.return_after_idle_hours`
  (1 by default; 0 never ends it this way) without a routed request,
  once the model it stood in for can serve again. Before ending or replacing the route, an account
  list older than 30 seconds must be read again. If source quota is unknown after that rest, the
  request asks the existing poller for a fresh reading with a two-second deadline. The request
  driver handles inventory and quota reads in either order, at most once each, since a refreshed
  inventory can introduce accounts whose quota is unknown. A failed read or timeout preserves the
  existing route and still finalizes its routing decision. Every finalized routed request advances
  its timestamp, including after a failed or still-unknown reading: that turn warms the fallback's
  cache again, so a free return waits for another full rest. The same timestamp keeps an active
  route alive through Sweep and persistence. Ordinary turns never ask for this poll. This applies
  within a provider and across providers. The read-finalization invariant is covered by
  `TestAttemptedRouteReadsAlwaysFinalize` in `plugin/core/fallback_test.go` and the request-driver
  cases in `plugin/route_test.go`.
  Quota Pilot reconsiders an automatic route on the next main turn if its target runs out.
  A new session decides afresh.
- **Nothing in the request is rewritten.** It goes as Claude Code built it for the model it asked:
  Fable 5.2 and Opus 5.5 take the same effort levels, thinking settings, context and output sizes.
  A message thread keeps the model and provider it began on, so a thread continuation on a route is
  answered `400 thread_unsupported_request`, which makes Claude Code resend the whole
  conversation. Thinking blocks the target cannot read are dropped by the API, unbilled. The first
  turn on a fallback is cold: the prompt cache is kept per model.

For a fallback within Claude the proxy needs `upstream.claude.model-level-cooling: true`: without
it CLIProxyAPI holds an account back for every model, until the refused limit resets, once
Anthropic refuses a request on a unified limit, so the account that just ran out of Fable could
not serve Opus either. quota-pilot reads the model's window and mostly routes before any refusal,
but one request can cross the last percent. A refusal names the limit that refused it
(`anthropic-ratelimit-unified-representative-claim`), which quota-pilot takes as that window used
up until the reset the refusal gives, also where no header of that window's own came.

#### Replacement orders

Under policy v1, `policy.fallback_map` gives each requested model its own order of up to 8 steps
(`{provider, model, mode}`), and the flat map is not read (`plugin/core/replacement.go`). A key
is `provider:model`, `provider:prefix*` or `provider:*`. A request matches one key: the exact key,
else the longest prefix, `provider:*` being the empty one. An explicit empty list matches and
replaces nothing; deleting a key lets the next broader key apply. Only the matched key's order is
walked: a step's model is never looked up again, so a replacement never follows its own rule.

One walk serves the real route, the [preview operation](#policy-operations) and the Ledger's route
lines. It stops at the first check that fails, each with a reason code:

1. The requested provider is no Google product (`provider_observed`: one
   [observed](#providers-whose-quota-is-not-read) shows usage only, so its rule runs no step), the
   provider is routed (`provider_unrouted`), a key matches (`no_rule`), its order is not
   empty (`rule_empty`), and the turn is a main turn (`not_main`): side requests such as titles,
   compaction, reviews and child threads keep the model they asked for.
2. Same-model service first. Every account in the requested model's exact
   [serving set](#serving-accounts) reads fresh as used up. Otherwise the reason is
   `source_available`, `source_unread` (a stale or missing reading; nothing is sent to find out),
   `source_unchecked` (registry not read) or `source_unserved` (no account serves it).
3. The [payer rules](#payer-rules) have their turn. An automatic rule covering the turn whose
   account reads fresh with extra usage left serves the requested model (`same_model_extra`). A
   covered account whose extra usage reading is unknown stops the walk (`extra_usage_unread`).
4. Each step in order. A step on another provider stops the walk: dispatch across providers stays
   off. Its code says why: `crossing_unverified` for a Google product, which no mode crosses to,
   `crossing_inactive`, or `legacy_alert` for the band's earlier alert the
   [transfer mode](#transfer-mode) keeps, or `transfer_manual` and `transfer_off` under those modes.
   An `ask` step (`ask_unavailable`) and an unread registry (`target_unchecked`) stop it too. A
   model no account serves (`target_unserved`) or one used up on every serving account
   (`target_used_up`) is skipped. An unknown context size (`context_unknown`) or
   a conversation that does not fit (`target_unfit`, with `need` and `limit` in tokens, measured as
   above) stops the walk. Otherwise the step is chosen (`replacement_chosen`). Unknown target quota
   does not skip a step, as in legacy mode.

The walk answers `replace` with `replaced`, or `requested` with `order_spent` (every step skipped)
or `step_stopped`. A chosen step routes only a turn with
[verified caller scope](route-identity.md#route-principal). The route is provisional until that
turn succeeds, is committed only then, and is never saved as a legacy route. Each later main turn
on the route decides again from the requested model's key: a replacement used up on its exact
serving set, or one no enabled account serves any longer, moves on to the next step, and the
session returns after an idle rest once the requested model can serve. A policy edit after which
the requested model's order no longer names the route's target as an `auto` step (an empty list,
the step removed or set to `ask`, or the key removed with no broader key that lists it) ends the
route at the session's next request, before it is sent (`route-end`, note `policy`); a main turn
then walks the new order. A reorder that keeps the step changes nothing, and a request already
sent finishes where it went.

The band's route note says why a used-up model took no replacement. A turn served normally gets
none: no note for `same_model_extra`, nor for `source_unread` or `source_unchecked` while an
account serving the model is not known to be used up. The preview still gives every reason.

#### Existing manual routes

The 0.4.1 Claude Code band has two independent ways to choose another model.

- The alert uses the exact provider and model in `session.fallback` for the current model.
  A mapped target can be absent from the switch menu.
- The `switch` menu needs neither a fallback rule nor a used-up model. It starts with providers
  in the snapshot and the band's last successful `/v1/models` response. A failed refresh keeps
  that list. Without one, only account choices and any existing Back remain in the menu.
  The band matches `owned_by` (`anthropic` for Claude, `openai` for Codex) and keeps the highest
  numeric version per recognized product line. It sorts by version descending, then by id,
  and takes up to three per provider. It excludes the current provider, or the original provider
  while routed. If the current routed model makes the list, it occupies a slot but cannot be selected.

Both send `route` only after selection and any [cold-turn question](#quota-band). The chosen
provider may receive conversation history and tool data for every request in that session,
including side requests. Back sends `unroute` between turns. Neither command submits a prompt.
A manual route expires after 30 days without a routed request. The estimate cannot guarantee
translated size or tool continuity. New cross-provider actions are unavailable. Wait for a
reset or use a separate session with an available model.

#### Transfer mode

Policy v1's `transfer.mode` restricts the two existing manual routes and adds no destination, offer
or command (`plugin/core/transfer.go`). Legacy settings and the shipped defaults keep both routes as
0.4.1 runs them.

- `suggest`, the default, keeps the switch menu and the alert where the earlier settings gave it.
  When the running settings change from the flat fields to a policy, the plugin records the flat
  `fallback_map` that ran. The record is saved with the state while a policy runs; any other
  settings drop it, and a policy after a policy keeps it. A start whose settings file is rejected
  keeps a saved record pending, unused, so the next policy loaded keeps it. Under a policy, the
  alert's target is the 0.4.1 computation over that record. It is offered only when that target is
  on another provider, is the first crossing of the recorded chain, and the policy's matched key
  names it as an `ask` step and is no broader than the recorded key. A new target, a broader
  wildcard, an alias, a raw command, a new client or a policy the plugin first loads without the
  flat fields before it gives no alert. The preview names such a kept step `legacy_alert`; it never
  runs on its own, and a main turn stopped there writes no route note, so the band shows the alert.
- `manual` keeps the switch menu alone. No alert is offered, and a crossing step's code is
  `transfer_manual`.
- `off` turns away every route to another provider than the requested model's. The plugin rejects
  the `route` command, from a band of any version, with `routes to another provider are off in
  the policy`. A route already standing is suspended: routing does not run it, and a main or side
  request that matches it ends with a message naming Back. The session view keeps `route` for
  Back with a `route_note`. `unroute` and the account switch still work, and
  the band's switch menu offers no provider while the snapshot's `config.transfer` is `off`.
  Choosing another mode resumes a standing route. A crossing step's code is `transfer_off`.

`remind_below_percent` (0 to 50) is accepted only under `suggest` (`incompatible_mode`
otherwise). This build sends no reminder: a value above zero is kept, and `preview` answers
`reminder: {below_percent, code: "reminder_unavailable", reason}` beside it. The menu itself is
never filtered by the alert's record, and the alert never adds a model to the menu.

The resource checks the client key, session header, owner and boot. It timestamps commands
on receipt. Neither the entry point nor the inventory travels with the provider and model.
The plugin cannot prove what the band offered from its per-account registry or another fetch.
The [mixed-version test](../scripts/test_manual_routes.py) compares each path separately with
the tagged band using the same snapshots and model-list history. This checks compatibility
only. It adds no runtime membership check or permission for a [new crossing](adr/0015-ordered-replacements-and-confirmation.md).
Each plugin runs it twice: with a policy-shaped block it must give no authority, and unconverted,
with the flat `fallback_map` saved through its settings as the panel saves it.

The [0.4.1 parity check](../scripts/test_legacy_parity.py) holds the rest of an unconverted
installation to the tagged plugin, on the same made-up accounts and clock: the four panel
controls, `/pool` schema 1, `/band`, new-session picks, a header-only first turn, provider reads,
the weekly projection and both `quota-pool` commands and skills, on CLIProxyAPI 8.0.66, 8.0.69
and 8.1.23. `/band` may add only reading facts and `transfer: suggest`; any other field fails it.
Its one expected difference is a Claude usage answer that leaves out a model week's key: 0.4.1
called that window absent, this build calls it unknown.

Under a policy, [one fixture](../plugin/controls_gate_test.go) holds every reader to the same
answer: two Claude accounts with B listed first, and Fable's order a local automatic step to
Opus followed by an `ask` step to Codex, whose account has quota left. Through B listed first,
B low, Fable used up and both used up, the loaded, validated, previewed and running digests
match; the preview, the Ledger, the route of a scoped first main turn and the pick take the same
model and account; `quota-pool` schema 2 ranks alike and counts no Codex account; and the
forecast runs the same two accounts. The local step runs once Fable is used up. The crossing
never runs, even when it is the only step left, and a turn known only by its session header is
never replaced.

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

A blind pick or an idle route waits up to two seconds for readings, `/pool` and `/pool-v2` ten
seconds and Refresh twenty seconds. Each caller waits from when it asks. Leaving that wait does not cancel
another caller's read. The plugin limits each provider operation to twenty seconds and rejects
answers after that deadline. A queued request can start while a caller still needs it. Quiesce
and shutdown cancel queued and active reads and wait for host callbacks before saving state.
Registration or reconfiguration resumes polling. A timeout leaves the last reading
and its original observation time in place. The Ledger shows its age beside the window.
[Refresh](#management-routes-and-the-page) reports which reads failed and why.
Only explicit Claude and Codex adapters can request a sign-in for polling. The host echoes the
requested index, so matching it cannot detect a file replacement. Polling stops if the echo
differs, the login repeats a top-level field or a returned `type` or `provider` disagrees
with the adapter. Observing another provider's traffic gives no permission to poll it.

A complete usage answer can withdraw a limit with an explicit null, a replacement in the same
slot or a scoped list that no longer includes it. Claude may name all its windows as null.
A null Codex `rate_limit` or two explicitly null slots rule out windows in that scope alone,
whether shared or named. A missing header proves no absence. An empty,
malformed or incomplete usage answer keeps the last readings and marks them stale, including
Codex credits. Invalid quota headers also mark prior windows stale. Transport errors
and HTTP failures leave those readings to age from their original timestamps. A late response
cannot replace a newer observation.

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
includes a `limits` array and leaves it out. The Ledger's no-limit note covers the displayed
accounts after search, counting duplicate credentials as one account. A window on any
displayed credential suppresses that window's no-limit claim, even when another credential
of the same account says it is absent. A Claude account's plan
is read from its profile (the provider's own name for it, `plan_display_name`, else told from the
profile's other fields). A profile check is due on first use, after an hour or when a window
starts over. Refresh also requests one if the last successful profile check began at least
a minute ago. A usage failure does not prevent a profile check while time remains.
Only usage answers update the Codex plan and credits.
All UI text displays underscores in Codex plan names as spaces. This includes the Ledger,
Usage scope tooltips, Forecast account lists and mixed-plan notices, and the band's account
text and quota pane. State, plan history and all JSON outputs, including the management and band
snapshots, Usage, Forecast timelines and the `/pool` and `/pool-v2` documents read by `quota-pool`,
keep the 0.4.1 spelling with underscores so upgrading does not record a plan change. The last
readings survive a restart in `state.json`, marked stale as they age.

The management snapshot keeps the actual Codex duration in seconds, the primary or secondary
slot and any named family in a usage answer or forwarded headers. Each reading has an opaque
scope, a share of the limit left, its source and observation time, and a reset when known.
The provider groups the accounts. A window's `coverage` is `measured`, `stale` or `confirming`.
A missing window is unknown unless `absent` names it. Each Ledger meter shows the account or
model family, duration, coverage and age. Hover over the scope label for its opaque identifier.
The plugin checks freshness when it builds the snapshot, using the [pool's age limit](#the-pool).
The Ledger updates window and credit ages between snapshots. It shows whole seconds, minutes,
hours or days, switching units at 60 seconds, 60 minutes and 24 hours. While a drop awaits confirmation,
`coverage` is `confirming` and `stale` still describes the figure in force. The Ledger keeps
its age and stale marker alongside the countdown. Codex credits have a separate state,
balance left when known, read time and freshness.

The log, band and schema 1 pool keep the 0.4.1 window keys for five hours, the shared week
and Claude model weeks. Usage and Forecast use only those logged windows. A 30-day limit,
a second slot of the same duration or a separate Codex family never replaces the shared week.
Without a measured week that account cannot satisfy a weekly floor. After a scheduled reset,
the original windows show full until read again. Extra windows keep their last figures.
Both are stale. The version 1 state file keeps extra windows in each account's separately
versioned `scoped` field, ignored and dropped on rewrite by 0.4.1.
Credits stay in memory. Run `bash scripts/dev/check-window-compat.sh` with the local 0.4.1 commit
to exercise the old decoders and rewrite with synthetic readings.

The live state and the report follow one set of window rules (`core/window.go`):

- A change of plan or duration starts a fresh series of live readings for the affected limit,
  even when its new reset is sooner. Reset times within two minutes (`WindowJitter`) of the
  window's original reset belong to that window. Outside that tolerance
  an earlier reset is late and a later reset starts a new window.
- Within a window the highest accepted reading stands. A response older than a reading already
  accepted for that window, including a pending fall, contributes no quota to live state or the
  log. A late request still contributes its tokens. Reports continue to read historical logs
  in timestamp order.
- A fall of more than 5 percentage points waits up to 5 minutes. The window starts over if
  no further reading comes or the last reading is at or below the midpoint between the high
  and the fall. Otherwise the fall was a late reading. The same method can confirm the fall
  early with a reading at or below that midpoint at least a minute later. If the fall reported
  a reset, early confirmation must report one too. After a start-over, readings above the
  midpoint within 5 minutes are late.
- For an hour after a plan change, a fall of any size can start the window over once it settles.
  [Clearing a cooldown](#the-proxys-cooldown-after-a-reset-in-place) requires stronger evidence.

While a fall waits, the figure before it stands, and the snapshot says so on its window
(`confirming`: what the newer reading leaves, and `by`, when the fall counts at the latest); the
Ledger and, for windows it shows, the band say when it counts. No extra read is scheduled.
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
usage before the same known reset. A reading too old for ranking can still establish that high
after an idle spell. An invalidated reading cannot. The readings must match on provider,
account, scope, family, slot, duration, plan and reading method. When a poll and a header
report the same high, the window retains each method's own reported reset across restarts.
A higher reading or a new window replaces both methods' evidence. The earliest and latest
reported resets in the comparison must fit within `WindowJitter`. Agreement from the other
method cannot confirm a fall early or cancel a pending or confirmed clear. The high, fall and any early
confirmation must each supply a reset time. An agreeing count without one leaves the
decision pending or keeps an existing clear intact. Without early confirmation
a qualifying fall settles after the five-minute wait, even between the default ten-minute
polls. No extra poll is needed. A clear waits for the shared read to finish, including any
Claude profile check, because a change of plan invalidates the comparison. If the drop is
still fresh and quota remains before the scheduled reset, quota-pilot calls
`host.routing.reset_cooldown` once for each credential whose reset is confirmed, using its
own auth index. Missing or contradictory evidence, a credit change or elapsed time without
a measured fall cannot trigger a clear.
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

These keys are additions to the same log, so no side file can fall out of step across a downgrade.
0.4.1 ignores them: it reads the same readings, events, failures and token totals, and counts a
tool's line as one request more, as it counted that record itself. Run
`bash scripts/dev/check-usage-compat.sh` with the local 0.4.1 commit to reopen a synthetic log with
the 0.4.1 report, through a downgrade and the upgrade after it.

Asked for a model's own week (`kind=7d_fable`; never with the 5-hour range), the report runs the same
split over that window: each line's weekly reading is its `x` reading of that kind, and only a
request to that model is a request, any other a reading alone; the failures, retries and moves it
lists are that model's alone. The window is watched from an account's first `x` reading (logged
from 0.2.3), so what that reading showed is reported apart, as used before the first reading, and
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
answered `thread_unsupported_request`), `pick-read` (the pick that started a quota check,
excluding other picks that joined it),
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
529, any other 5xx, a 429, anything else. A compact request's failure is `request` unless it is a
sign-in, a 429 or a Cloudflare challenge, as the proxy leaves the account alone after it.

The report applies the [window rules](#reading-quota) to logged readings. A plan change has
its own log line, after which a request's use is learned anew and the current week counts from
where it started over. A fall within 5 minutes of the report's end waits unless confirmed early.
Days are the page's: it sends its time zone, and days, ranges and session
timelines follow it. Use read across midnight counts in the total, on no day, and the days it may
lie on say their figure is a floor, or not known.

The report keeps identities for 100 days so a new login can count with an old one. It
groups Claude sign-ins by `account_uuid` within `organization_uuid`, keeping personal and
Team seats apart. Both fields are required. It groups Codex sign-ins by workspace
(`account_id`). While the proxy holds multiple sign-ins, the snapshot names the representative
in `same_as`. The Ledger, band and schema 1 pool count the group once. The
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
windows of the last day, told apart by the reset each reading names (logged from 0.1.4 on, so
earlier windows are not listed). For an idle account Claude still names a reset, a later one with
each reading: a window that used nothing and served no request shows as not running.

Each session has one record (`usage/sessions.json`, kept as long as the log and apart from it),
filled by whichever source knows it. The plugin reads no file of a client's
([ADR-0009](adr/0009-quota-pilot-reads-no-claude-code-file.md)): what it knows of a session is
what its requests, its band and its [companion](#the-terminal-command) say. Its title is the
current one from the band on any device (the user's rename, else Claude Code's title); until it has
one, the first line of its first request, at most 60 characters with control and format characters
dropped. The folder it started in, how it was run and its first request come from its own
requests: Claude Code's system prompt (from 2.1.328, a system message) and User-Agent, Codex's
environment context and originator. A session without a reported project or folder (the
SDK, `claude -p` started by a program, an older client, a request that names no session) has no
project, and the page says so: "No project", never a guess.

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
project. A session its band placed, and a folder on another device, on Windows or on a share, is
never looked up: its project is the repository root its device named, else its folder. A project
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
asks no provider.

- **An account's line** is its readings of one window, in time order: a reading is kept when it
  begins a window or rises, a fall once it settles as a reset in place, and a window whose reset
  passed starts again with nothing used. A reset in place that leaves at most 5 points used is a
  reset asked for (`reset`); one that leaves more is a changed limit (`limit`). Past 30 minutes
  without a reading the line is the last reading, not a known figure, and the stretch from just
  after that reading to the next is `unread`; polling pauses while the proxy is idle, so a quiet
  night is unread.
- **The pool** of a provider adds its accounts' figures, in parts of one account's window: 2.5 of 4
  is two and a half accounts' worth left of four. It counts the accounts the proxy holds and uses,
  each provider account once, and one it no longer holds until its last line, at that line's figure.
  A disabled account is left out over the whole range, as the pool leaves it out: its line, its
  share of the pooled history and its use in every pace go with it, while a removed one counts
  until its last line. Accounts on different plans add unlike sizes; the page says so.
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
  Otherwise it has no points ahead and no outage, and `unknown` says why, in this order:
  `other_window` when, in the week's view, an account the proxy holds has no week but is measured
  on another window (the provider says it has no week, or it reads an account-wide limit of another
  duration, such as Codex's 30 days); `unread` when an account the proxy holds and the view counts
  has no reading of the window; `no_reading` when no account the proxy holds has one;
  `plans_differ` when the accounts forecast are on different plans, whose percents are of unlike
  sizes; `limit_changed` when a plan changed or a reset in place left more than 5 points used
  (`limit`) within the pace on an account forecast; and `flat` when no reading rose within the pace
  while an account forecast served requests that draw on the window and a later reading within the
  pace could show. A request Claude bills to extra usage (fast mode) draws on none, and the forecast
  never reads extra usage. The first four hold for every pace of the view, the last two for the
  paces they fall in. With nothing used and no request in it, a pace lasts as before.
  `unknown_accounts` names the accounts each reason concerns.
- **Lines are thinned** to 360 equal stretches, each keeping its first, lowest, highest and last
  point, so every rise and reset a chart can show stays; figures keep four places.

The document: `range`, `from` (the chart's start), `to` (now), `until` (the forecast's end) and
`providers`, each `{provider, views}`, its week first and then each model's.
A view has `kind`, `since`, `left`, `capacity`, `pooled` (`[t, left, capacity]`, a step to the
next), `unread` (`{from, to, read, of}`: how many of the counted accounts were read), `estimated`,
`accounts`, `forecast` (the ids each forecast point lists) and `paces`. An account has `id`,
`label`, `plan`, `counted` (false without a reading of the window), `removed` and `until` (its last
line), `left`, `reset_at`, `points` (`[t, left]`) and `marks` (`{t, mark, before, after}`). A pace
has `pace`, `burn` (per hour), `empty_at`, `back_at`, `week_empty_at`, `week_back_at`, `points`
(`[t, left, then each forecast account's left]`) and, without a forecast, `unknown` and
`unknown_accounts` (ids). Times are unix milliseconds, instants the page shows in the reader's
time zone.

### Serving accounts

The management `snapshot` request adds a `serving` object when given one `provider` and one
`model`. Omit both for the ordinary snapshot. Sending only one, leaving either blank or
repeating either returns HTTP 400. The query reads the current inventory and registry without polling.
Both forms include the same [policy status](#policy-files) and provider totals. Only
`serving` is specific to the query. Scheduler offers and 0.4.1 fallback rules stay unchanged.

- Match the provider and model exactly after lowercasing and dropping context and thinking
  suffixes from model names. A host offer alone cannot add a serving account. Rows distinguish
  `serving`, `disabled`, `not_registered`, `same_account` and `unchecked`. Only `serving` rows
  carry a quota verdict. A duplicate's `counted_under` names the representative row's `id`.
- `accounts` counts rows marked `serving`. Sign-ins with no usable identity count separately
  even when they add nothing to `known_scopes`. A gap or contradiction in membership leaves
  `status` at `unchecked` and `health` at `unknown`. A complete list with no match is `unserved`.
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
  does not store the token or user ID in its state file or expose them in snapshots.
- A Claude `serving` row also carries `extra_usage`, once per verified seat, on the counted row.
  It is the latest reading among the usage answers of all the account's enabled sign-ins,
  whatever model each serves, not only the answer that gives the row its windows; a sign-in with
  no verified seat has its own. It is evidence beside the included allowance, never part of
  `health`, a pick, a Switch, the pool, the band, the page snapshot, the log or the state file.
  Only categories are kept, in memory: a restart, a new login to another account or another
  organization starts it over at `extra_usage_unread`.
- The reading decodes the `extra_usage` member only in the shape one real answer proved (proof
  P1): `is_enabled`, `monthly_limit` in hundredths of the currency unit, `used_credits` on the same
  scale, `utilization` as a percentage and `currency` `USD`, each matched by its exact name. It
  compares the use with the limit and keeps the outcome, never an amount. `enabled` is `on`, `off`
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

  A plain number has no exponent and no quotes. The tie is proof P1's test: `used_credits x 100`
  equals `monthly_limit x utilization` within half a unit of the last digit each was written with,
  a use written with a fraction of zeros (`1250.0`) counting as rounded to the whole unit. A use
  that alone moved to another scale breaks it. Members it does not read, such as `decimal_places`,
  change nothing, and one outside the shape never costs the reading its windows. Each code has an
  English `reason` for older clients. On with some left says nothing of what Claude will accept or
  charge, and nothing that picks an account reads it.
- `read_at` is the request time of the read. `stale` turns true past twice `idle_poll_minutes`
  plus 5 minutes, after a later read of the sign-in it came from fails, after the plan changes or
  the account turns a request away for quota on any of its enabled sign-ins, whatever model that
  sign-in serves, and for a time ahead of now. A stale reading keeps its categories, and nothing
  but a newer reading renews it. A sign-in whose own login is refused or missing never stales the
  reading of another, with one exception: where sign-ins hold readings from one read time, the
  first by id stands for them, so a failed read of that sign-in stales the reading until the next
  one, even when only its own login was refused. It can only make the reading stale early. A
  refusal or plan change stales the reading through the sign-in it happened on, so if that
  sign-in leaves the seat (disabled, removed or signed in elsewhere) before the next read, the
  reading reads as current again until then.
- `preview` is the decision a request for the model would meet now, from the same code as the pick
  ([Choosing an account](#choosing-an-account)): for a new session, or for the Claude Code session
  given as `session` (one, not blank, else HTTP 400). `outcome` is `pick`, `keep` (the bound
  account), `decline` (a retry holds the request for its account), `wait` or `host` (left to the
  proxy), with `auth_id`, `label`, `reason_code`, `reason_params` and the English `reason` the pick
  gives. `rows` are the accounts in pick order, each with its rank's code and parameters (window,
  reset or `back_at`, the 5-hour floor, the rest's end), `read_at`, the oldest reading the rank
  rests on, and a Claude row's `extra_usage`: a sign-in of a verified seat carries the latest
  reading among that seat's enabled sign-ins, any other sign-in, a disabled one included, its own
  last one. A reader shows it once per seat, from the serving row. After the rows come the bound
  account when it is not offered (`not_offered`), and disabled or `not_registered` accounts, with
  `order` 0. `bound`, `takeover` and `retry_at` (when a held retry ends, or when the first offered
  account serves again if the one given cannot or rests) complete it. `offer` is `assumed`: the
  preview takes every enabled serving account as offered, and the proxy can still leave out one that
  cools down or has weight 0, which the plugin cannot see. `uncertain` says so (`offer_assumed`) and
  adds `registry_unchecked`, `inventory_unread`, `session_unseen` or `quota_read_first` (the pick
  reads quota before it chooses). `extra_usage_permission` is always `unavailable` here: a preview
names no request, so no [payer rule](#payer-rules) can decide it, and it carries no
`extra_usage_check`. The preview
  reads nothing new and changes nothing: no reading, binding, listing, counter, timer, log line or
  host call. The
  [codes and their sentences](adr/0007-surfaces-read-codes-not-sentences.md#pick-reason-codes) are
  listed with ADR-0007; the Ledger words them ([The page](#the-page)), and the band does not show
  them.
- Without `provider` and `model`, each provider of the management snapshot lists `models`: every
  model a sign-in in the proxy's account list has registered, disabled ones included, for the
  Ledger to offer. The band's snapshot carries none.
- Copy the full `account_reference` from a verified row. A missing or ambiguous login yields
  `reference_reason: identity_unverified`. The input is the canonical UTF-8 JSON array
  `["quota-pilot/account/v1","claude",organization_uuid,account_uuid]` or
  `["quota-pilot/account/v1","codex",account_id,chatgpt_user_id]`, with string values,
  lowercase standard UUIDs and opaque case-sensitive IDs otherwise. Prefix the full unpadded base64url SHA-256
  digest with `acc_`. A new login to the same account reproduces it without local files.
  A reference is correlatable and grants no access. Historical identities alone cannot
  mint one. The band, pool, usage log and state file carry no account references.

### Providers whose quota is not read

quota-pilot reads quota for Claude and Codex only. A sign-in of a Google product the proxy holds
is observed: the management snapshot's `observed` object has one entry per product, keyed by the
proxy's own name for it, so the Gemini API (`gemini`, an API key), native Interactions
(`gemini-interactions`), Vertex (`vertex`), AI Studio (`aistudio`), Antigravity (`antigravity`)
and Code Assist (`gemini-cli`, the Gemini CLI login) are never added together. Each entry counts
`accounts` (enabled sign-ins), `disabled`, `unchecked` (enabled sign-ins the proxy's model list
does not hold yet), `projects` (the distinct projects the enabled sign-ins report, each once
however many keys report it) and `no_project`. Project names, emails and ids stay out of it. It
reads the inventory and registry the proxy already gave and asks nothing new.

`controls` lists the three controls quota-pilot gives a provider it reads, each `unavailable`
with what it would need proven first: `quota` needs each limit's window (`quota_window`) and what
shares each limit (`quota_scope`); `account` needs each sign-in's account (`account_identity`) and
the session a request belongs to (`session_identity`); `replacement` needs tools
(`tool_continuity`) and the conversation (`conversation_continuity`) to carry over safely.
Google documents its limits per project, with daily requests reset at midnight Pacific time, but
no Google answer or recorded fixture proves which limit a refusal hit or what is left, so nothing
here reads, guesses or forecasts a limit. The band's snapshot carries no `observed`. Any other
provider, such as Qwen, Kimi, xAI or an OpenAI-compatible one, is not observed: it gets no entry,
no tab and no `observed` mark, and the usage report shows only what its lines carry.

Nothing an observed sign-in does reaches a decision: the pick leaves its requests to the proxy, a
failure on one starts no retry hold, rest or cooldown clearing, and no fallback or crossing is
taken from its counts. The [usage log](#where-quota-went) keeps its attempts like any other, on
the provider that served them. The usage report marks such a provider `observed`, lists every
sign-in the proxy holds of it (none is "no longer on the proxy" for having no reading), and counts
its attempts, failures and tokens in `attempts`. It gives it no week: with no reading there is no
reset, so its current window is empty and a range of 7 or 30 days is the only way to see it.
Requests that do not go through the proxy are not counted, and an absent reading stays unknown.

No session moves to or from a Google product, as nothing proves its tools and conversation carry
over. The band's `route` command to one is refused (`<product> shows usage only, so a route to it is
not verified`); any command on a session whose root is not `claude:` or `codex:` is refused before
it is read (`quota-pilot moves Claude Code and Codex sessions only`), though the proxy saw the
session and its key served it. A route to one that an earlier version saved is restored and kept,
not followed: the session's turns go where they would with no route, and its `route_note` says the
route is not in effect, for the band and `quota-session show`, until back clears it or it expires.
The legacy alert and the switch menu never offer one, the replacement walk stops at a Google step
(`crossing_unverified`) and runs no rule of a Google model (`provider_observed`), the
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
  Codex `credits`, `absent` windows and `windows` (`kind`, `left`, `reset_at`, `read_at`, `stale`).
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
(`why_not: disabled`), has not registered the name (`not_registered`), or is a second sign-in to
a provider account already counted (`same_account`, with `counted_under`). Counting rows come
first, each part in the order a pick ranks them; `tier`, `blocked`, `resting`, `back_at` and
`reason` are that ranking's estimate and enter no verdict.

An account's weekly figure is the least of the all-models week and, on Claude, the model's own
week when the provider's accounts hold one. A fresh zero in either window establishes zero.
Otherwise each required reading must be valid, no older than `stale_after_seconds` and before
its reset. If another account holds the model's week, an account with no reading of it needs
explicit evidence that it lacks that limit. All sign-ins to one provider account contribute
their held windows to the [window rules](#reading-quota), including disabled sign-ins
and those not registered for the asked model. Counting and representative selection use only
enabled sign-ins registered for that model. An ineligible sign-in contributes no absent marks:
those marks do not expire, while a member's pending fall settles after five minutes even without
another reading. A fall still waiting in any member or in their combined windows leaves the
account not read, including a single sign-in. A held model-specific week and an eligible sign-in's
absent mark also leave the group not read. The group reader summarises the readings in force at
the time of the call and keeps no group history across calls. A fall seen across two sign-ins in
separate calls is therefore not held as pending; the verdict follows the newest reading until
the window rules settle it. Two windows that leave the same figure resolve to the later known
reset, then a known reset over an unknown one, then the model's own week. A credential quota-pilot
does not read counts when it has registered the name, and is never read.

`verdict`, given a floor, is the first that holds: `unmeasured` (`inventory` or `registry`);
`unmeasured` with `name_not_registered` (no account registered the name); `not_pooled` (only
providers quota-pilot does not read did); `enough` (a counting account is read at or above the
floor); `short` (there is a counting account and every one is read); else `unmeasured` with
`unread`. So a stale, unreadable, half-loaded or empty pool is never `short`. Without a floor
`verdict` is `null` and the figures stay.

A Codex account's `credits` come only from its usage answer: `unlimited` when it
says so; `some` with the balance when the balance is above 0 and `has_credits` is not false; `none`
when the balance is 0, `unlimited` is false and `has_credits` is not true; else `unknown`. A
reading without the object makes it `unknown`; a failed read keeps the last one. They live in
memory only, never in `state.json`, so after a restart they are `unknown` until the next reading.

#### Schema 2

`quota-pool --schema-version 2` asks `GET /v0/resource/plugins/quota-pilot/pool-v2` instead, never
`/pool`, with `model` (any number), `window` (at most once, and only with a `model`) and `floor` (as
`/pool` takes it, and only with a `window`). The key rule and the quota check are those of `/pool`:
a call of either schema starts or joins the same once-a-minute check. A request it cannot take
reads nothing and answers 400 with `{"schema_version": 2, "error": {"code", "message"}}`, code one
of `invalid_window`, `window_needs_model`, `invalid_floor` or `floor_needs_window`. A path beside
it, such as `/pool-v2/more`, answers 404 and no document. Why a separate resource:
[ADR-0016](adr/0016-quota-belongs-to-a-scope.md#compatibility).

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
  week), `window_status` (`known`, `unknown_window` or `ambiguous_window`; `null` without a
  window, or when a membership line below decides), `choices` (for an ambiguous name, each limit
  it matches: `account`, `duration_seconds`, `slot`, `scope`, `metric`), `verdict`,
  `unmeasured_because`, `accounts`, `read`, `at_or_above_floor`, `best_left`, `uncertain` and
  `rows`.

Each row has schema 1's `account`, `counts`, `why_not` and `counted_under`, its `provider`, and
from the [decision a pick takes](#choosing-an-account) for a new session of the model, provider by
provider: `order` (1 first), `reason_code`, `reason`, `reason_params` (its `window` by its name,
left out when it has none) and `back_at`. That decision
takes every enabled account that registered the model as offered, so `uncertain` holds
`offer_assumed`; the proxy can still leave an account out. For a known window a counting row has
`reading`: `status` (`measured`, `stale`, `confirming`, `absent` when the provider said the
account has no such limit, or `unknown` for no reading), and `left` and `reset_at` for a measured
or stale one. A group of sign-ins to one provider account is read by schema 1's group rules.

`verdict`, given a floor, is the first that holds: schema 1's `unmeasured` (`inventory` or
`registry`), `unmeasured` with `name_not_registered` and `not_pooled`; `null` for an unknown or
ambiguous window; else, over the counting accounts not `absent`, `enough` (a measured reading at
or above the floor), `short` (every one measured) or `unmeasured` with `unread`. A stale,
confirming or missing reading is never `short`.

The command checks the answer with `python3 -I` before it prints it unchanged: strict JSON with
duplicate keys refused and at most 4 MiB, `schema_version` the integer 2, and the models, window
and floor of the call. An answer of another schema or a 404 exits 3 with `POOL_SCHEMA_UNSUPPORTED`,
one that does not match the call with `POOL_RESPONSE_INVALID`, and no `python3` with
`POOL_V2_UNAVAILABLE`, before anything is sent. A typed error is a usage error, exit 2. None of
them prints a verdict or asks `/pool`. The weekly call needs only `bash` and `curl`, as before.

### Files

All under `~/.cache/cliproxy-kit/` of the user the proxy runs as, mode 0600, so one proxy per user:

| File | What |
| --- | --- |
| `state.json` | bindings, routes, sessions, the last quota readings, the client keys the proxy accepted (as hashes), and each selector with the caller scope it names (as a hash, in a `selectors` field an older plugin drops) |
| `usage/` | the request log (`YYYY-MM.jsonl`) and what is known of each session (`sessions.json`) |

Nothing else reads them: the band and `quota-pool` ask the proxy over the network, so
the proxy can run in a container or on a server that runs no client. A container needs a volume for
this folder, or a restart loses the log and the state.

### Policy files

From 0.5.0 the plugin accepts one optional `policy` mapping in its existing
`plugins.configs.quota-pilot` subtree. The host supplies this subtree as `config_yaml` on
registration and reconfiguration. The plugin never reads the whole host file or writes settings.
The [schema](../plugin/policy/schema.json) also describes separately owned client examples.
Only the policy belongs to this plugin. Run `go generate ./policy` from `plugin/` with Python 3
to check help coverage against the page locales and regenerate Go and TypeScript types and
[default.yaml](../plugin/policy/default.yaml). The [worked example](../plugin/policy/example.yaml)
uses invented account references and replacements, and loads as written.

The authenticated `GET /v0/management/quota-pilot/snapshot` returns `boot_id` and `policy`.
The latter is absent on the band. Read the effective `config` and `context_lengths` from that same
snapshot. `policy.mode` and `policy.digest` describe what is running. `policy.load` counts the
host's deliveries of the settings this boot, accepted or rejected, the latest included, so an
editor can tell whether a load after its write has read it. Registration uses
`policy.present` from the latest settings mapping it could inspect. A `policy` key, even
null, hides the four controls. If the loader rejects the input before inspecting the mapping,
registration keeps the previous visibility. A rejected edit can hide the controls
while legacy settings still run, or restore them while v1 still runs.
`policy.ignored_fields` lists flat fields beside a policy. An open form can recreate those
fields without changing the policy.

| Active mode | Behavior |
| --- | --- |
| `unconfigured` | Neither format. Use the shipped defaults and their digest. Write nothing. |
| `legacy` | Use the last accepted flat settings, including the fallback map and values such as a 90-minute interval or 31.125% floor. No v1 digest. |
| `policy` | Use the complete validated v1 revision alone, even alongside invalid legacy values. |
| `safe` | No successful load on this boot. Use basic default account order without an applied digest. Ignore saved automatic routes and make no new ones. Requests in those sessions proceed on the requested model. |

A rejected load records `policy.rejection` with a code and a path containing only schema names
and positions. The Ledger shows the same details in its last error until a valid load clears
that error or another error replaces it. The previous good mode, digest and settings survive
a rejected reload together, except the [payer rules](#payer-rules): a rejected reload suspends
them until a valid load, because the file it turned away may have meant to revoke one.
An invalid first adoption therefore leaves a running legacy resolver unchanged. No new flat value
from that rejected edit takes effect. A valid reload clears the rejection. A host read error
before delivery cannot appear here. Compare with the intended file again after a boot change.

The Go compiler in `plugin/policy` bounds the delivered YAML to one document of at most 1 MiB
before parsing. Use decimal numbers and plain mappings and sequences without aliases or merge
keys inside policy. The plugin can detect duplicate keys only if the host preserves them.
See [Policy v1](configuration.md#policy-v1) for the file checker and rollback steps.

For v1, version is required. Omitted options inherit defaults recursively. Null and zero are
explicit values. The five-hour floor is checked in exact hundredths before numeric conversion.
Context and qualified source keys share the pick's lowercase model identity without thinking
or context suffixes. Reject collisions. Destination literals and array order survive
normalization. The lowercase hex `policy.digest` is SHA-256 over RFC 8785 UTF-8 JSON of the
effective policy object alone, including version. An empty `claude_extra_usage` is left out of
that object and its digest, so a policy that omits the list and one that lists no rule are the
same policy with the digest it had before the list existed. The boot, wrapper, ignored siblings
and host file tag are outside the digest. A matching digest cannot prove persistence or guard a
write.

Every option supports nondefault values here. A `transfer.remind_below_percent` above 0 needs
`mode: suggest` (`incompatible_mode`). In `fallback_map` the compiler rejects a step naming its
own key's model (`self_replacement`), a repeated step (`duplicate_target`), automatic steps that
lead back to a key already walked (`automatic_cycle`; confirmed `ask` steps may point at each
other), a key that is not `provider:model`, `provider:prefix*` or `provider:*` or a step model
holding a wildcard or a space (`invalid_name`), an
automatic step to another provider (`cross_provider_auto`) or to a provider quota-pilot does not
route (`unsupported_provider`), a model without a version such as `claude-opus-latest`
(`unqualified_alias`), more than 8 steps (`array_size`) and more than 256 keys (`too_many_keys`).
`switching`
holds `refill_soon_minutes` (0 to 60), `move_after_idle_hours` and `return_after_idle_hours`
(0 to 23).
An upgrade alone keeps Claude Code's header-only first-turn fallback. Once v1 takes effect,
a header cannot prove caller scope. Only a qualified main turn can take a local automatic
replacement, provisional for its caller until that turn succeeds
([route principal](route-identity.md#route-principal)). Existing automatic routes are suspended,
including ones restored from disk. Only active v1 blocks requests matching a suspended route for
lack of caller scope, even if routing raced the reload. In both `policy` and `safe`, the Ledger
excludes inactive routes from fallback counts. The session retains `route` for Back, while
`model` names the requested model. See [ADR-0013](adr/0013-policy-in-the-plugin-settings.md) for
the rationale.

#### Payer rules

`claude_extra_usage` lists payer rules, none by default: which account may pay with Claude extra
usage, for which model and for which caller. A row needs `account_reference` (an `acc_` reference
from the Ledger), `model`, `mode` and `payer_scope`:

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
and preview report them in `effective` with the digest the loader applies. The running settings
carry the active rules alone. A rejected reload suspends them, and a draft, a validation, a preview
or a restart on the old file never adopts one. The host must load the reviewed plugin settings.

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
  each model; and its seat's fresh reading is `extra_usage_some_left`.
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

A selector is minted on the first authenticated native request under a caller scope and listed by
`GET /v0/management/quota-pilot/selectors` as `{selectors: [{selector, last_request}]}`, newest
first, with no label, since the host's client keys carry none. A selector matches only the scope it
was minted for: a rotated key mints a new one and leaves rules naming the old one inactive
(`scope_mismatch`), and a selector this store never minted is `unknown_selector`. The association
lives only in `state.json`, as a hash of the scope ([Files](#files)); no snapshot, decision, log,
pool or listing shows the scope or its hash.

On a plugin advertising `claude_extra_usage`, the Settings finder opens the first rule editor.
Existing rows appear in Accounts and models. Each row pairs an exact registered Claude model
with a verified reference from its model view and a selector chosen explicitly. The selector
listing shows a trusted label if available, otherwise “Unlabeled”, and the last authenticated
request as a hint. It orders by selector and never chooses by time. If the association is
missing, the row stays inactive. If the selector listing or the model's accounts cannot be read,
the row says so instead and its permissions stay locked until a later snapshot reads them. Verify
the new selector in a session you control. Changing the model, account or selector clears both
permissions. Enabling either attests authority for
possible charges from the account owner and all holders of that key. The plugin cannot verify
that consent. A session already on the account can incur charges with both permissions off.

Only the policy fields enter the draft and YAML. A payer rule in the file holding a field outside
its six refuses the backup and blocks saving from Settings, which never copies or overwrites a
field it would drop. Both name the rule and the field; correct or remove that field in the YAML
file. Any other wrong value, such as a hand-edited model name or a list that is not one of rules,
is copied by the backup as written and does not block saving a corrected policy. The compiler
names it at its control, or beside the editor when the list has no rows to edit; a repeated row is
matched the way the plugin's decoder matches it.
Save review and conflict comparison show the exact scopes and both permissions, with the entire
list as one choice. The same guarded write and activation check cover these rows during conversion.
On an export-only host, review the backup and file diff before editing YAML and verify the active
digest and rejection state after loading it.

### Policy operations

Four management routes let an editor check a draft policy before anyone writes it. They answer
only their exact paths under `/v0/management/quota-pilot/` behind the management key, never a
client-key resource path, and none writes settings, reads quota, lists accounts or changes state.

| Route | Request | Answer |
| --- | --- | --- |
| `GET schema` | None. | `schema_version`, the bundled `schema` with each field's owner, help, control and unit, `defaults` (`policy` and `digest`), `locales`, `capabilities`, `server` (`version`, `boot_id`) and `active`, the running [policy status](#policy-files) with `effective`, the running v1 policy in full with its defaults filled in (the shipped defaults when the settings name none), absent while the flat legacy fields run, and then `converted`, their [conversion](#converting-the-legacy-settings) (`policy`, `flags`); after a rejected reload it keeps the last good revision without the payer rules that reload suspended. |
| `POST validate` | `{schema_version: 1, policy: {...}}` | `valid`, `digest`, the canonical `effective` policy, `timing` for a valid draft (`stale_after_minutes`, twice its `idle_poll_minutes` plus 5, and `idle_pause_minutes`, 15), `warnings` (such as an [account order](#account-order)'s `unknown_reference`) and `errors`. |
| `POST preview` | The same, plus `request`. | What `validate` answers, plus `preview`. |
| `POST convert` | `{schema_version: 1}`, plus `settings`, the four flat fields as the file holds them, and `policy`, a draft to compare. | `running` (the fields sent are the ones that run), `legacy`, their conversion's `policy` and `flags`, and `outcomes`. Without `settings` it converts the fields that run, or answers 409 `not_legacy` when none do; an invalid draft answers 422 with its errors. |

`capabilities.options` names each policy option and whether this build accepts a value other than
its default. The compiler reads the same list, so validation, preview and file loading agree.
`capabilities.save` is `false` in this build: Settings may only preview and export until the
integrated controls of a release prove its [guarded save](#the-page) on the host.

Validation runs the file loader's compiler. A valid draft gets defaults recursively and the same
SHA-256 digest the loader would apply, so reordered keys or written-out defaults digest alike and
array order counts. A structurally valid but impossible draft, such as a first rest of 40 minutes
under a 20-minute maximum, answers HTTP 422 with its `{path, code}` errors and no digest or
effective policy, which keeps a save locked. `errors` names every problem at once: each field's own
in the order of the document, then the checks across fields. A field it turns away keeps its default
in place so the rest is still checked, and a check across fields (a first rest above the maximum, a
mode against its reminder, the replacement steps, the payer rules) skips a field already turned
away. A file the loader rejects names the first of the same problems, as `check-policy` does. An
empty value (`null`) is `expected_number`, never a zero. A body that is not one JSON object of at
most 1 MiB, repeats a key, lacks `schema_version: 1` or names anything else answers 400 or 413 the
same way. A secret such as `api_key` or `authorization` answers `secret_data`, and conversation data
such as `messages` or `tools` answers `conversation_data`. An error path holds only schema names and
positions, never what was sent.

#### Converting the legacy settings

A conversion is a draft: nothing writes it, and it runs only once a reader reviews it and the file
holds it. It never widens what the four fields did: a chain with a second automatic step blocks it,
as below. `min_five_hour_left_percent`,
`idle_poll_minutes` and `context_lengths` are copied as written, so a value a policy cannot hold,
such as a 90-minute interval or a floor in thousandths, stays in the draft and keeps it invalid
until the reader changes it: nothing is rounded, clamped or replaced. Each `fallback_map` key keeps
the models it decided as a prefix (`provider:key*`, or `provider:*` for a provider's name), and its
chain is written out in the order the legacy map led through it, up to the first model on another
provider, which stays an `ask` step whose alert the [compatibility record](#transfer-mode) keeps.
An automatic step naming a model its own key decides gets that model its own exact key, with what
the legacy map did for it. `flags` names, per key, what a reader must know first: `covers` (the
registered models it decides now; a model registered later that starts with it follows it too),
`loop`, `beyond_crossing` (the legacy chain went on past that first crossing), `unresolved_target`
and `own_key`. `skips_unserved` names an order with a second automatic step (`models`, the first
two): the four fields stop at a fallback no account serves, where a policy skips that step and
switches to the next, so it blocks the conversion until the legacy chain ends at its first automatic
step. Changing only the entry from the first to the second does that; pointing it at the model on
another provider the chain reached keeps that alert. Later steps are then an ordinary policy edit.
One automatic step before the crossing does not block: with it unserved, both stop there and the
band offers no alert. Two keys that differ only in case or spacing, or a key that starts its
provider's own name (`ambiguous_key`), and a key naming no known provider (`unknown_provider`) are
left out and block the conversion until the legacy map is fixed. `outcomes` lists each
registered model a key decides, with what happens once it is used up on every account under the
four fields (`auto` steps, then the band's `alert`) and under the draft (`auto`, `ask`, `alert`,
`inactive`, `manual` or `off` by its transfer mode), and whether they are the same. Each automatic
step of a model's legacy chain adds a row with that step served by no account (`unserved` names it,
and the step's kind is `unserved`): the four fields stop there, the draft goes on to its next
automatic step, and neither offers a step on another provider, whatever the draft's order holds, as
the band's alert walks the legacy chain and stops there too. A fallback the registry cannot check, or a context window the draft cannot fit,
only stops the draft where the four fields went on, so neither adds a row.

`request` names a request without any of its content: `provider`, `model`, `client` (`claude`,
`codex` or `other`, matching the format as the usage log names clients), `format` (the proxy's
source format), `purpose` (`main` or `side`) and optionally `input_tokens` up to 2,147,483,647.
`preview` holds:

- `decision`: the [model snapshot's preview](#serving-accounts) of a new session for that provider
  and model, from the same evaluator as a pick, on the accounts and readings held now, but under
  the draft's floor, polling interval, context overrides, account order and switching timings
  instead of the running ones. The
  running settings never change. Client and format change no decision in this build.
- `snapshot_id` (`<boot_id>:<nanoseconds>`) and `generated_at` name the moment it read.
- `stop`: null, or `host_selects` with the decision's `why` when quota-pilot leaves the request
  to the proxy, or `unqualified_stop` when every account it could use rests or is used up. No stop
  is qualified ([ADR-0014](adr/0014-picks-without-a-resting-last-resort.md)), so the pick still
  sends the request to the chosen account; `params.rank` says why it cannot serve and `retry_at`
  when the first one can again.
- `replacement`: the [replacement order](#replacement-orders) walk for that request under the
  draft: `outcome` (`requested` or `replace`), the matched `source` key, `reason_code`, `reason`
  and `params`, and each step's `provider`, `model`, `mode`, `outcome` (`chosen`, `skipped`,
  `stopped` or `not_reached`), `reason_code`, `reason` and `params`. `uncertain` is
  `caller_assumed`: the preview assumes a verified caller. `purpose: side` answers `not_main`,
  and `input_tokens` plus a 32,000-token output reserve is what must fit. When the walk replaces,
  `decision` is the replacement model's.
- `context`: the requested model's context limit under the draft, `tokens` and its `source`:
  `exact` (its own key), `normalized` (the key it matches with case and a `[...]` or `(...)`
  suffix dropped, in `key`), `family` (the built-in size for the prefix in `key`) or `unknown`
  (`tokens` 0, no switch to it). With `input_tokens`, `need_tokens` adds the 32,000-token output
  reserve. The model snapshot's `serving.context` gives the same for the running settings.
- `effects`: what the real pick would do beyond choosing: `replace_model` when the walk replaces
  the requested model, `read_quota` when it reads quota first, and `bind_session` when it picks an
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
8.0.66 on.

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
`unreadable` (invalid usage response).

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
[the owned session](#the-owned-session). Any other path answers 404 with no data, `codex`
included since 0.3.0. The plugin serves a management route only on a `/v0/management/` path, so a
resource path named like one (`usage`, `timeline`, `snapshot`) answers 404 too.

`band`, `pool`, `pool-v2` and `session` need a client key the proxy accepted for a request in the last week: a
usage record names the key the proxy let in, and the plugin keeps its SHA-256, never the key. A
proxy without `api-keys` lets every client in, and so every band, until a request with a key shows
it asks for keys; one without a key sent before that, answered late, does not open it again. The
band's snapshot carries opaque account ids and no emails or paths.

Before the first success, an accepted key can name an unowned session and read its band
snapshot, but the plugin rejects switch, route and Back commands.
[`Observe`](../plugin/core/state.go) sets the legacy owner for the session root on the first
successful usage record with an account. Even a side request or child session can establish
that owner. From then on, only the owner's key can read, name or control that session through
the band. The session expires after 24 hours of inactivity unless a user-chosen binding or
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
is that scope, verified by a correlated main success under that same key, and no success under the
session came from another scope or from none. A first turn that failed, a provisional replacement
not yet confirmed, a side request, a child, a fork, a cache key and conflicting thread signals
verify nothing. A key shared by several people is one principal. The principal lives in memory: after
a restart the session waits for the owner's next main success. Only whether the session is
ambiguous is saved with it, so a restart never makes an ambiguous session readable; a session saved
without that mark (by quota-pilot 0.4.1 or older, or rewritten by one) is `unattributed` and nobody
reads it either. Every read and command checks all of this again.

The answer, `{schema_version: 1, boot_id, generated_at, reason?, session, ack?, stop?, pool}`, is
bounded. `session` is that one session, or `null` with a `reason`: `no_session`,
`no_caller_scope` (a proxy without `api-keys`), `not_owned` (another principal's session, or none
by that id: the two read alike), `not_verified` (this key's session, without a main success since
the proxy started), `ambiguous` or `unattributed`. It holds `id`, `generation`, `context_length`
and the band's [session view](#quota-band), with every account id opaque, but no fallback offer and
no extra usage state. `pool` holds every provider's accounts, masked as `band` masks them (opaque
ids, no email, no credits) but with every window, and no sessions. `stop` is the
[stop reason](#stop-reasons) the session's next request meets, only with a session read.

A command travels with a read in `X-Quota-Session-Command`, URL-escaped JSON
`{command_id, action, account, generation}`. The only action is `switch`: the session's next request
goes to `account`, an opaque id of the same provider that can serve its model now. The command
stays on the session's provider, stops no request in flight and sends nothing again. The answer's
`ack` is `{command_id, status, reason?, generation, at}`. The command is refused unless
`generation` is the session's generation now, which moves when the session moves to another
account or its route changes. The
session keeps its last 32 commands: the same `command_id` answers the same `ack` again, and a
different command under a used id is refused. Its codes are `invalid_command`,
`unsupported_action`, `command_id_reused`, `stale_generation`, `unknown_account`, `other_provider`,
`account_unavailable` and the read's reasons. `quota-pool --session` reads the resource and sends
no command. Against a quota-pilot without it, it exits 3 with `SESSION_NOT_SUPPORTED` and asks
nothing else.

The band's own checks stay as they were: its snapshot, its commands and the seven-day key check
answer as before.

#### Manual extra usage

With a manual rule enabled, the terminal and desktop bands show a separate line below any
ordinary alert. The owner's `extra_offer` includes the session's `selector`. Where multiple
callers used the session, the band explains why it shows no selector or action. The plugin
checks the last main pick's joined request against current manual rules for the verified caller
and every named model on the same verified account. A variant, alias, 1M beta or routed request
cannot qualify. Every enabled Claude account, including the current one, must have fresh evidence
that included quota for the main model is used up. An unknown or stale reading hides the action.

Only `reason_code: conditional` with opaque `targets` offers **Prefer** between turns. Each target
must still serve the models, with fresh evidence of extra usage left. Claude may charge for it.
Other codes give a reason without a button. The band also hides the button on its own: for a
session on a non-Claude account it says extra usage applies only to Claude accounts, for a 1M
selection (`[1m]`) it gives the variant reason, and when the selected model differs from the one
the last main request asked for it asks for a turn on the new model first, since the offer was
read for that request's model. A pending choice names its masked target via `chosen` and counts
down to the server deadline. The band uses English or Traditional Chinese for this line, and for
the notices of a choice sent from it (sending, not confirmed, a proxy restart, no answer),
according to the process locale; the rest of the band stays English. An older band ignores the
extra fields, and a band reading an older plugin offers nothing. No manual rule means no extra
line.

A verified Claude session owner can send `extra_usage` between turns on
`GET /v0/resource/plugins/quota-pilot/band`. Use the raw Claude session id in `X-Band-Session`.
While manual rules are active, the owner's session row includes its `generation`. Send
URL-escaped JSON in `X-Band-Command` with `action: extra_usage`, a fresh `command_id`, the same
`session`, the snapshot's `boot_id`, that `generation`, the exact `model` and the target's opaque
`auth_id`. The plugin checks the successful owner, caller scope and active manual rule for that
account and model. The existing owned command history answers duplicates. The terminal's
`/session` command remains limited to `switch`.

The reply in `acks` says `applied` with `reason: conditional`, `generation`, server time `at`
and `expires_at` ten minutes later. It sends nothing, changes no binding and clears no cooldown.
The owner's `extra_choice` shows `pending` or `closed`, with the command id, expiry and a
`reason_code` on closure. A duplicate cannot extend the deadline. A restart, superseding
command, ownership ambiguity, generation change, revocation or rejected reload invalidates the
choice. It lives only in memory.

Only the next main execution on the same root can claim it at its first pick. Titles, children and
side work leave it pending. If the plugin ends a continuation with
`400 thread_unsupported_request` before any pick, the stateless resend can claim it within the
original deadline. Otherwise even a host response without a pick closes it. An omitted target gets
`not_offered`. Fast, unknown mode, an unjoined pick, a model change, routed model, variant or
uncovered advisor or fallback gives no manual permission. The plugin rechecks the target's
verified account, registration, reading, caller and manual permission for every named model at
dispatch.

A usable included offer, even the session's own, closes the choice with `included_service`.
A low, unknown or stale reading counts. A session on an extra-derived binding still follows
the [ordinary recheck](#payer-rules) without that choice. Otherwise a valid choice marked
`claimed` puts the target first. Only correlated success records a move. A refusal grants no
retry permission. Later qualified picks need independent authority or the baseline order.
That order can still reach a paying account, or hit the host's attempt limit first.

#### The terminal command

`quota-session` ([`scripts/quota-session.py`](../scripts/quota-session.py), Python 3 alone,
[installed](#installing-the-command) from its own release archive) is the companion for a person at
a terminal, and the only client that sends `/session` a command. It takes
the session as `--session claude:<id>` or `codex:<thread id>`, else `QUOTA_SESSION`, and the proxy
and key as `quota-pool` does, with the same refusal of a key over plain `http` to another machine,
no redirect, and a loopback address reached without `http_proxy`.

- `show` prints the session's model, account and generation, its route and takeover, the
  [stop reason](#stop-reasons) in the band's words (on an unqualified path every account resting
  reads as the original order's notice instead), and its provider's accounts, each with its opaque
  id.
- `watch` prints it again each time it changes, read every 10 s as the band reads, until Ctrl-C.
- `switch <account id>` takes only the opaque id `show` prints: a number would be counted again
  from a fresh read and could name another account after the inventory changed, and a masked label
  is not unique, so either is refused before any request (exit 2). It reads the session first,
  refuses another provider's account before sending anything, and asks `[y/N]`, naming the label
  and the id, at a terminal: from a pipe or a script it sends nothing (exit 2), and anything but
  yes sends nothing (exit 1). Yes sends `switch` with the generation it read; the plugin checks the
  account when the command arrives, so one that became used up meanwhile, a stale generation or an
  account gone is refused, and the session stays where it was. An applied switch moves the
  session's next request; one already running stays on its account.

It has no other command but the read-only status line below: no route, no provider change, no
advisory, transfer or dismissal. A session it cannot read shows the reason and the pool, with no
switch. Against quota-pilot 0.4.1 or older, which has no `/session`, it shows the accounts from
`/pool`, read only, and `switch` exits 3. An applied switch touches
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
line (`tui_extensions_statusline`, Custom status line in `/experimental`; the contract is the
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
and at once after the switch file changes, the thread's model changes or its run state turns `ready`
from `working` or `thinking` (a turn ended). A footer read waits for a running read up to 2.5 s, and
never past the read's fifth second, then draws what it has as one line of text, most important
first, since Codex gives the footer one row (up to three in a tall terminal) and cuts the rest: the
session's account label, its served model (`served for requested` when they differ), then the [stop
reason](#stop-reasons) in `show`'s words or, without one, the age of that account's newest window
reading; without a session, `pool only`, the Codex accounts, the model and a short reason; from
0.4.1's `/pool`, `pool only`, the enabled Codex accounts, the model and that updating quota-pilot
shows the thread's account. A failed read, or one still running 5 s after it started or 30 s after
the last answer, keeps that answer led by `stale` and ending with why; with none, `error` and why.
Why is the first clause of the command's error, without the address. It reads no hook, transcript or
`notify` payload and sends no project data.

#### Installing the command

The command and its status line ship apart from the proxy library, in the same release:
`quota-session_<goos>_<goarch>.tar.gz` for the library's four platforms, listed in
`checksums.txt`. The plugin store takes only the zip of its own name and reads `checksums.txt` as a
map, so the extra lines change nothing for it (`SelectReleaseAssets` and `ParseChecksums` in
CLIProxyAPI's `internal/pluginstore`, 8.0.68 to 8.1.23). Each archive is a folder `quota-session/`
with `bin/quota-session`, `setup` (from
[`scripts/quota-session-setup.py`](../scripts/quota-session-setup.py)) and `manifest.json`: the
version, the platform, the commands (`show`, `watch`, `switch`, `statusline`) and each file's
SHA-256. [`scripts/build-client.py`](../scripts/build-client.py) builds them, byte for byte the same
from the same input. No transfer, advisory dismissal or provider change is in it. `quota-session
--version` reads the manifest beside the running copy and asks the proxy nothing.

`setup install`, run from the unpacked archive, checks the platform and every file against the
manifest, copies them into `versions/.<version>.partial-<pid>` under
`$XDG_DATA_HOME/cliproxy-kit/quota-session/` (else `~/.local/share/...`), checks the copy again,
renames it to `versions/<version>`, runs its `--version` by its own `#!` line, then points
`previous` at the version in use and `current` at the new one, each by renaming a new symlink over
the old. A run stopped at any point leaves `current` on a whole version, and the next run, under a
lock, removes what it left with every version but `current` and `previous`. `setup rollback` swaps
the two; an older archive's `setup install` is a downgrade. `setup doctor` checks the trees against
their manifests, runs the copy, and checks the link and the entry, offline.

The link and the Codex entry name `current/bin/quota-session`, so a switch of version never
touches them, and each is added only when asked. `--link` makes `~/.local/bin/quota-session` a
symlink, never over an existing file or link, and says when `~/.local/bin` is not on `PATH` or
another `quota-session` comes first. `--codex` appends to Codex's `config.toml` (`$CODEX_HOME`, else
`~/.codex`; the real file when it is a link) one table under a comment of its own:
`[mcp_servers.quota-pilot]` with that path, `args = ["statusline"]` and `env_vars` naming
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

## The page

One HTML file, built from `ui/` with the panel's own styles and components (MIT, see
`ui/LICENSE.panel`), embedded in the plugin. The panel lists it under Plugins and shows it in a
frame; only the panel's origin may frame it (`frame-ancestors 'self'`). It uses the management
key the panel saved when "remember password" was ticked, else one typed into the page and kept for
the tab; a refused key is not retried, since five wrong keys ban the address for 30 minutes. It
follows the panel's theme, language and width.

The page is titled Quota Pilot. One line under the title says how many sessions are in use, how many
accounts need attention or rest, and how old the snapshot is; beside it, **Refresh**. Below are the
four views as tabs (Ledger, Usage, Forecast, Settings), the provider filter and the search. The
quota window looked at (Weekly, a model's week such as Weekly Fable, and on Usage the 5-hour one) is
one choice for the whole page, and a run-out line on the Ledger opens the Forecast on its own. The
view, the provider, the window, the Usage period and view, and each Forecast card's Details are kept
in the browser (`quota-pilot.uiState`), so the page opens as it was left.

The Ledger has a card per provider. Its first row adds up use for each window the displayed
accounts report, with a segment and 100% capacity per account. The row names unread accounts
and includes them in capacity unless the provider ruled out that limit. Only weeks with
a [forecast](#quota-left-over-time) show when they run out at the 24-hour pace (`week_empty_at`)
or that they last the week, and a week whose 24-hour pace has `unknown` (other than `no_reading`)
says its run-out is unknown. Selecting that line opens the Forecast for the window. A search
that hides accounts also hides the line. Each account row shows future resets as a countdown
under a day or a date beyond it, with the other form on hover. With fewer than two accounts
shown there is no total row. A provider with one account has its run-out line in that
account's row. The fallback rules close the page; beside a rule from one Claude model to another
the page says when `upstream.claude.model-level-cooling` is off or could not be read.

A model chosen above the cards (every model the provider's accounts registered, from the
management snapshot) heads the Ledger with its likely pick, read from the model snapshot's
[preview](#serving-accounts) each time the snapshot is: the account a new session likely gets
and why, against the account ranked after it (the deciding reading or reset), or why the plugin
leaves the model to the proxy (no account serves it, or which do is not known yet). A second
choice takes a session in use, and adds what its next request would meet: kept, moved and why,
or held, with its bound account and the one a failover would take now as separate facts; once
the snapshot no longer lists that session, the page previews a new session again. A line under
it names what the preview cannot know (`uncertain`). The model's card then lists its
accounts in pick order, each with its rank in words (ready and its reset, low or used up and
when it is back, resting, disabled, cooling, not offered, not registered); a code the page does
not know reads as the plugin's sentence and nothing follows from it. When every offered account
rests, the page says the original order stands and may still give a resting account, right under
the heading so a phone keeps the two together above the choices
([ADR-0014](adr/0014-picks-without-a-resting-last-resort.md)); it never says a session stops. A
time to try again, a rest's end on a row or in the pick and the earliest time an account can serve
again, reads as a clock and about how long until then (`at 14:25, in about 8 min`), or as a day and
time when a day or more away. A time the preview does not know is left out, and the page says what
can bring it (an account succeeding once or a reading updating). No serving account, a cooldown
the proxy holds on one model of an account (whose end the plugin does not see) and used-up quota each have their own words, and
none of them, nor a model the proxy offers no account for, reads as every account resting.
When the proxy holds back every account offered (the [stop reason](#stop-reasons) `rate_limited` or
`cooling`), a line under the heading says so, with about how long until its cooldown ends (`Too
many requests. Try again in about 1 min; the quota is not used up.`), as Settings does under a
draft's pick. A folded
list gives each sign-in's full account reference to copy. Choosing a model asks for nothing
else and changes nothing.

With a model chosen, a Claude account's row adds its seat's extra usage reading as its own line,
apart from the included quota, taken from the [serving row](#serving-accounts) only, never a
decision row, so a seat signed in twice shows it on its counted row alone. It says what was read
(on with some left, on and used up, on with what is left unknown, off, mentioned but not
confirmed, not in the last reading, not read yet), "earlier" when `stale`, and how old it is;
beside each reading that is on, that Quota Pilot picks an account by extra usage only under an
automatic payer rule and that Claude may charge a request that lands there once the included quota
is used up. That note omits the [manual choice](#manual-extra-usage) available through the band
API. The row shows no amount, share, bar, currency, reset or control.

The Usage view picks whose use from one row of chips: a provider's accounts added up, each account
(dashed once the proxy no longer holds it) and, with every provider shown, all providers. The
scope's [logged windows](#reading-quota) appear as cards, added up as in the Ledger. The chart
and table split the selected window by project and session over its current run or the last 7 or 30 days
(the 5-hour window over its current run only). Weekly Fable asks the report for
`kind=7d_fable` ([where quota went](#where-quota-went)), so each share is of Fable's own week, and
what it had used by its first reading is one row, never spread over projects. Among all providers
the cards are each provider's week, side by side, and only tell: the split is of the week. A bar's
figures show while it is pointed at or has the keyboard's focus, and stay in the page while it is
picked; picking it again, or Escape, lets it go. The cards read the accounts the proxy holds now:
one it no longer holds still counts in the chart and the table, and a note under the chart names
it. What the tokens were, and how the numbers are made, are folded below.

Where more than one provider is known, a switch before the chips turns Usage to the sessions that
crossed providers. It reads the report of every provider over the current week or the last 7 or 30
days, and lists each session with `legs`, latest first: each leg's start, the model that answered
and what was asked for (and whether the user or a fallback sent it there), its replies, failures and
tokens, all four kinds added, one unit. Under them the part of its own quota of each provider that
answered at least once stands on its own line, or why it is not known: no reading of the accounts
that served it there in the range, or no measured rise covering its replies. A provider whose
attempts all failed has no such line: failed attempts use no quota. The cards are each provider's
week. A provider picked keeps the view and lists the sessions it was asked for or served on, with
every leg; the search matches a session's title, id or project. Once the report knows one provider
only, the page shows the scope's breakdown again, and the view picked returns with a second
provider.

A provider whose quota is [not read](#providers-whose-quota-is-not-read) gets its own tab, named
for its product (Gemini API, Gemini Interactions, Vertex, AI Studio, Antigravity, Gemini Code
Assist) and counted by its enabled sign-ins. Its Ledger card is marked Usage only: its sign-ins,
projects, those with no project, unchecked and disabled ones, the requests and failures through the
proxy over the last 7 days with a link to Usage, and under Quota unknown, each control with the
proof it waits for. Its Usage scope is a chip named for the product, whatever its count; it offers
7 and 30 days only, a card of its requests and failures, and the table in tokens with no switch to
quota and no chart of shares. Among all providers it has no quota column and no block. Its Forecast
and Settings say it shows usage only and link to Usage; its Ledger offers no pick to preview, as
the proxy picks its sign-ins. Settings also lists the draft's rules for its models (the running
policy's until the draft is changed), each step with its provider, as kept in the settings and
never run. A provider strip too long for its row
wraps onto another line, so every tab shows with its count; on a phone it scrolls instead, fades
at an end that hides tabs, and keeps the picked tab in sight.

Its Forecast view draws `timeline` each minute, a card per provider with a switch for the
weeks in that timeline. It shows the pooled line, then the chosen pace's forecast dashed, on an
axis of every account full, half of it and nothing, with a point where no account can serve
(`empty_at`) and one line of words, called the week running out when `empty_at` is `week_empty_at`.
The words go to the place nearest the point that crosses neither line nor any point, right of now by
preference. A place across now (now's line breaks around the words) wins when it is more than 40 px
nearer the point than the nearest clear place right of now; one over the past only when nothing else
is clear. One line beside the headline gives the pace's burn and when the week runs out
(`week_empty_at`) or that it lasts; for a pace with `unknown` it says the run-out is unknown and
why, naming the accounts, a flat pace reads as no change read rather than nothing used, and the
chart draws nothing ahead. A code the page does not know reads as unknown alone. Picking the point
where no account can serve, or where the week runs out, tells when one can again (`back_at`,
`week_back_at`). A **Details** switch on each card,
off at first and kept in the browser like the page's other choices, adds each account's thin line,
every account full, resets in place and limit changes, and draws the pooled line faded and dashed
where some account was not read and dotted where it is estimated, with a legend of only what is
drawn; those fainter lines break around the words. A search keeps only the accounts it matches, in
the list and, with Details on, as stronger lines. The chart is one keyboard stop (a slider): the
arrow keys step a reading, Page Up and Page Down a day, Home and End the ends; a point picked stays
on its time as the chart refreshes. A point's figures show in a card while it is pointed at or has
the keyboard's focus, floating over what follows so nothing moves, and stay in the page while it is
picked; Escape, or picking it again, lets it go. The accounts and how often each reset in place or
changed its limit are listed with Details on, or to answer a search. The pace opens on 24 hours and
the range on 7 days, for each opening of the page.

Settings stages a draft policy. In 0.5.0 it only previews and exports. It
reads `schema` and the snapshots, and posts only to `validate` and `preview`
([Policy operations](#policy-operations)); its exports read one more path, below. The draft starts from
`active.effective`, or while the flat fields run from their conversion (`active.converted.policy`),
and lives in the page's memory, never in the browser's storage. It shows one requested model,
chosen from those the filtered providers registered, in two sections; a third,
[Local tools](#local-examples), holds nothing of the draft.
**Accounts and models** has two cards. The first stages its provider's
[account order](#account-order) (Claude and Codex only; another provider's accounts are the proxy's
to pick): a method, and for `listed` the references in order, starting from the order the plugin
ranks them now, with each account's deciding reading, the unlisted or unverified accounts after them
and the references on demand. Under it, the plugin's own preview of a new session on that model
under the draft, with its reason, beside the running pick from the model snapshot while the draft
differs or whenever it started from the shipped defaults, which then name its labels; the page ranks
nothing itself. A preview sends the draft with each option this build accepts only at its default
(`capabilities.options`) put back, and says so. The second card stages the model's replacement list
(`fallback_map`): its own key, the pattern it inherits (the longest `provider:prefix*`, then
`provider:*`, with the other models that pattern covers), an explicit empty list, or none, with each
step's mode and why it would be tried or skipped. A step to another provider is staged inactive and
can only ask, an unregistered target on the same provider is skipped, and the card counts the
automatic replacement routes the draft would stop (`fallbacks`): under a running policy, those
whose target the draft's order no longer runs as an `auto` step, which end at their next request;
while legacy settings run, every one, which a policy once active suspends until Back. Each step on
another provider says why it stays inactive by its code in `preview.replacement.steps`; until the
preview gives one, it says only that the step is on another provider, and only `legacy_alert` lifts
its inactive mark. A named example (Fable's) shows its steps and touches only that model's key when
applied. While
`capabilities.options.fallback_map` is true, as in this build, a step on the same provider carries
no "cannot run yet" mark; a build that refuses a list (`policy.fallback_map`, `unsupported`) gets
the mark on those steps, and the page shows no error for the refusal. Both lists reorder by
dragging an item's handle or by its arrow buttons, named for the item and direction; focus stays
on the moved item's same arrow, or its other one at an end,
and a live region always in the page announces the new place. Undo, Discard changes and Restore
defaults (after a confirmation) change only the draft. While the draft differs from what it started
from, the Settings tab carries a dot, the other views a line back to Settings, and leaving the page
asks first. When what runs changes (boot, mode, digest, rejection or ignored fields), Settings reads
`schema` again; when another policy runs, a clean draft restarts from it and an edited one is kept
and says so. Its status lines follow the snapshot, as the Ledger's do. A search marks matching
items and never hides one.
The other views keep showing what runs, and the Ledger, like Settings, names flat fields the policy
ignores (`ignored_fields`). The Ledger's footer and its likely pick open Settings, the latter on the
chosen model; **Plugin settings** still opens the panel's own page and, since leaving through it
fires no `beforeunload`, asks first while the draft differs.

**Quota and waiting** says first that its timings apply to every provider and model, then shows
them in three cards (how quota is judged, how long idle before a change, retry and rest) and, last
and per model, the context limit. Each number is a text field with its label, unit and range from
the schema's bounds and `x-unit`, what 0 does where 0 turns it off, and its effect now: the accounts
with no 5-hour window the floor skips, the freshness cutoff and idle pause from `validate`'s
`timing`, the newest reading's age, the automatic routes a running policy started that the return
timing reaches, and the rests running with their end, which an edit does not shorten. The plugin
judges every value; the page checks none. A problem in `errors` is shown at its field with
`aria-invalid`, and the control's `aria-describedby` names the error before the help; an emptied
field is sent as `null` (`expected_number`, worded as empty), never as zero. The section's button
counts its problems, problems no field holds are listed under the cards, and the action bar's
link focuses the first problem in field order, switching section or model as needed. The context
card picks its own model and gives the draft's and the running limit with their source from
`preview.context` and `serving.context`; emptying the field or **Use the built-in size** takes the
model's key out of `context_lengths` (inherit), other models' own limits are listed with the same
action, and a conversation size to check is sent as `input_tokens` to show how far it fits or runs
over (`need_tokens`). The page's search box on Settings searches every setting by its words or
key: a result button opens its section, focuses the field and announces it, and a setting this
page cannot change says why instead: a model's setting while no model is registered or the
provider filter leaves none, or an account order for another provider. Restore defaults replaces
the whole draft policy with `defaults.policy`; the page's own preferences, sessions and their
accounts are not touched.

The Across providers card under the orders sets [`transfer.mode`](#transfer-mode) for every model.
Choosing a mode sets `remind_below_percent` to 0, and its field shows only under Ask when used up
or while it holds a value, labelled as not available yet. Under Never switch providers the card
says that a band of an earlier version is turned away too.

#### Local examples

**Local tools** generates setup examples for the reader to copy into a client on their own
machine, from choices made in the page (`ui/src/features/quota/localExamples.ts`). It sends
nothing: no request leaves the page from it, it asks for no key, address or file, and reads none.
Its choices live in the page's memory apart from the draft, so Undo, Discard changes, Restore
defaults, a save under way and a draft still loading leave them as they are, and the provider
filter hides none of its cards. Each client is set up on its own, and no choice in one card changes
another's.

- **Claude Code.** The band's two settings as numbers (0 to 100 and 0 to 10,000,000, as the band
  keeps them; 0 never suggests a handoff, or asks before every switch while the cache is warm),
  given as steps in `/config` under the manifest's own titles (`mod/.claude-plugin/plugin.json`,
  which the tests compare), with where the band asks (its row above the prompt) and the defaults to
  undo with. The prompt cache lifetime is apart: Auto sets nothing, 5 minutes or 1 hour gives the
  one `env` key `CLAUDE_CODE_PROMPT_CACHE_TTL` as a JSON fragment to merge into
  `~/.claude/settings.json`, with how to take it out. The handoff note's prompt says where a file of
  the reader's goes (`quota-band/handoff-prompt.md`) and how to undo it. A last part tells a
  session through the proxy (the client key loads no claude.ai connectors; the connect script's
  `ENABLE_CLAUDEAI_MCP_SERVERS`, `ENABLE_TOOL_SEARCH` and marketplace `autoUpdate`) from one signed
  in directly, with how to undo each.
- **Agents' quota query.** Models from those the providers registered, none for the accounts
  alone; a floor, empty for no verdict and 0 a floor of its own; and a window, the week (schema 1)
  or 5 hours or 30 days (schema 2). It gives the `quota-pool` call the CLI's parser takes, each
  model judged on its own, or says at the field what is missing (a floor or a window without a
  model, a floor outside 0 to 100). A name the shell would read is single-quoted. A schema 2 call
  carries, as comments in the copied text, that it needs `python3` and that an exit 3
  (`POOL_SCHEMA_UNSUPPORTED`, `POOL_RESPONSE_INVALID`, `POOL_V2_UNAVAILABLE`) leaves the window
  unmeasured, never to be decided on the weekly answer. The tests run each generated call through
  `scripts/quota-pool.sh`, which stops at the missing proxy (exit 3), never at a usage error.
- **Codex.** `quota-session show` and `watch` for a thread, and apart from them the ordinary
  same-provider `switch`, which asks at the terminal. With the footer chosen, the steps
  [the status line](#the-codex-status-line) needs: `setup install --codex`, Custom status line
  under `/experimental`, a restart, and **Quota Pilot** under `/statusline`, then how to remove it.
  Only a Codex through the proxy has a session; no command changes provider.
- **Gemini.** Three parts apart. Gemini CLI with an API key: the two `.env` lines
  (`GOOGLE_GEMINI_BASE_URL` and `GEMINI_API_KEY`, placeholders only, no `export` or command
  expansion), Use Gemini API key under `/auth`, that the first `.env` found wins, and how to undo
  it. The paths with no setup: Sign in with Google goes to Google directly, Vertex AI is not
  verified through the proxy, and another client's requests only show in Usage. Status: a link to
  Usage, that `quota-session` takes Claude Code and Codex sessions only, and the extension's button
  disabled: none is verified.

The page's search finds these settings too and focuses them, while the draft loads or not.

**Guarded save (disabled in 0.5.0).** The following describes the conditional UI tested with stand-ins. The plugin must
offer it (`capabilities.save`, false in this build, so every proxy exports only); the plugin
settings must read by their path with a strong `ETag` of the whole file and an `X-CPA-SERVER-ID`,
the same server the `schema` answer named; and a stanza holding a policy must hold no flat field
beside it. A version number never decides it. Otherwise the tab says it can only export,
names the CLIProxyAPI version on the `schema` answer (`X-CPA-VERSION`, or that it named none) and
the reason, or, where the plugin offers no save, what saving would need. A stanza holding `policy`
gets the policy alone replaced (`PUT .../quota-pilot/policy`). A stanza without one is adopted by
replacing the whole stanza once (`PUT .../quota-pilot`) with every key it holds plus the policy,
after the review says how editing changes and the reader downloads the stanza as it is or chooses to
go without it; a file without the stanza stays export only. **Review changes** reads the file,
`schema` and `validate` again and shows each setting that changes, now and after, the revision that
runs and the one that will, and where the write goes. **Confirm save** reads `schema` once more
and, when the server, boot or what runs (mode, digest, rejection) changed since the review, sends
nothing: a file changed since is a conflict, as below, and otherwise the review opens again from
fresh reads with a line saying nothing was saved because what runs changed. When that `schema`
read fails, the review stays open with its failure and that nothing was saved, and the page does
not try again by itself. Else it sends one `PUT` with `If-Match` naming the tag the review read,
never twice. A 409 or 412 means the file changed since, whatever field changed, and nothing was
written. The draft stays locked and unsent, and the page at once reads the file and, on its own,
what runs (`schema`), and checks the draft again: the line says what the file holds and what the
plugin runs. **Check again** reads them anew and never writes; **Reload** drops the draft and
starts from the file and what runs. When the plugin settings are exactly as the draft was saved
against, only another part of `config.yaml` changed: the page says so, shows how the draft still
differs from the file, and **Confirm save draft** sends the same draft once against the new tag,
a first policy's copy still holding. Otherwise **Compare versions** lists each setting where the
file and the draft differ, with the value both were saved against, the file's and the draft's: an
account order by its method and, from the plugin's preview for one of the provider's models, the
order it gives, and each list as one value. Keys beside the policy that changed stay as the file
has them. Each setting needs a deliberate choice of the file's or the draft's value, and **Apply
choices** makes the draft the file's policy with those values, unlocked: nothing is saved until it
is reviewed and confirmed again, and a review that finds the file changed since the comparison
compares again and sends nothing. **Later** or Escape closes the comparison and leaves the line
with **Compare versions**; a new comparison opens by itself. Putting back plugin settings without
a policy is not compared setting by setting: its conflict offers **Reload**. Any
other outcome reads the file before anything else, and is never sent again. A 4xx other than 408
refused the write and ended the request: the page shows its status and error, and when the file
keeps the tag it was read with, says it was not saved and unlocks the draft for a correction.
With no answer, a 408 or a 5xx, the write can still land, so
while the file keeps its tag the save stays uncertain: the page says no answer came, or shows the
status that came, and that the file did not hold the save when last read, never that it was not
saved, and offers **Check again** and **Reload**, which drops the draft and starts from the file as
it is; a write that still lands after that shows as what the file holds and what runs, and the next
review starts from it. A changed tag is checked like an answered write when the file holds what was
sent, and is otherwise a conflict (the file as it was) or unverified. From the confirmation until
its outcome is known, the draft and its controls are locked, and **Check again** only reads. A save
shows as running only when the file still holds exactly what was sent under the tag the write
answered, on the same server and boot, the plugin's digest of it is the one sent, and a load after
the read just before the write (`active.load`) runs that digest without a rejection. Once the
snapshot the Running card reads shows that load, or a load of another boot running it, the line
says the plugin runs it and the page checks at once, as **Check again** does, so it never says the
save does not run beside a card that shows it running; while the snapshot does not change, only
**Check again** reads. A save whose revision already ran, such as a cleanup, says the plugin has
not reloaded the file yet and that revision still runs, enforcing the same rules. A rejection gives its reason
and what still runs, with **Fix and save again** (edit the version the file holds) and **Revert to**
a version this server verified, another reviewed write: the policy that ran without a rejection when
the save was confirmed, or after an adoption, the stanza as it was, without the policy, refused with
each key that changed beside the policy since, which it would undo. When the file held a policy the
plugin never ran checked (safe mode, or not loaded yet), the page says there is nothing to revert to
and offers only the fix. Leaving that review, or a revert the proxy refuses with the file read as it
was, returns to the rejection, with the refusal's reason; the draft takes the reverted policy only
once the file holds it. A file changed again, another server or a restart after the write leaves the
save unverified, and nothing is claimed for it. The page keeps the version a checked save replaced,
for that server and boot, in memory only: while what that save put running still runs and the
draft has no edit, **Undo this save** reviews putting it back, the policy that ran checked or the
stanza as it was without one, as another conditional write. A first policy's copy, downloaded or
skipped, holds only for the plugin settings exactly as the review read them: any change asks for
it again, even one that keeps their meaning.

**Converting.** While the flat fields run, the tab names any value a policy cannot hold with the
range the schema gives, and the draft cannot be reviewed until it changes. A first policy over them
is a conversion: the review posts the four fields as the file holds them and the draft to `convert`
and shows both formats side by side, each registered model's outcome under both with a difference
marked, every flag, and what changes once the policy runs (Plugin settings stops editing the four
fields, a first turn known only by its session header no longer switches by itself, an automatic
route without a verified caller is suspended, the mapped alert stays only where it is equivalent,
the switch menu keeps following the models, a switch moves the whole session, the stanza is
written again so comments and key order may change, and the way back). **Confirm conversion and
save** stays off until the fields sent are the ones that run, no flag blocks, and the backup is
**Download**ed and then confirmed saved, a click alone never counting, or explicitly skipped. It
replaces the whole stanza once, removing only the four fields and keeping every other key. Its
conflict offers **Reload** only. Revert and Undo put the stanza back with the four fields, and
the page shows it running only once the plugin runs them again (`legacy`).

**Removing ignored fields.** Beside a policy, flat fields are ignored and the tab offers **Remove
ignored fields**: a review of the file now and after, which removes only those fields and keeps the
policy and every other key, once the backup is downloaded and confirmed saved, and only while the
file's policy is the one that runs. It shows as done once the file holds that and the same revision
still runs. While the flat fields run, the four fields stay
editable in Plugin settings, each save there applying by itself and leaving the draft as it is. The
action bar holds two exports, each opening below it with its YAML and **Copy**, the backup also
with **Download**:

- **Export current settings (backup)** reads `GET /v8/management/config/plugins/configs/quota-pilot`
  each time it opens, never the whole configuration. It keeps only the plugin's own keys there
  (`policy` and the four flat fields), as the host's JSON view of the file has them: a key left
  out stays out, values are not normalized, no default is filled in, and the host's keys such as
  `enabled` and anything else there are left out. Neither the draft nor what runs ever stands in:
  when the read fails (a proxy without that route, a file without the stanza, any error), the panel
  says there is no exact backup and why, and offers nothing to copy. It says how to roll back: put
  these keys back in one edit, delete `policy` or any flat field the copy does not hold, and check
  that Settings shows what ran before installing an earlier plugin. The download is `quota-pilot-backup.yaml`.
- **Export draft** gives the draft as `plugins.configs.quota-pilot.policy`, with its parents, and
  says to keep the stanza's other keys; while flat fields run or sit beside a policy, to export the
  backup and delete the four fields in the same edit; that a policy needs this plugin's version
  (`server.version`) or later; and, from the latest `validate`, either the revision Settings should
  show once the proxy has reloaded the file, or that this plugin turns the draft away and with how
  many problems, a staged list's included, or why the plugin could not check it. It says the proxy
  reloads `config.yaml` by itself and that a restart would interrupt every request in flight.

Both exports are block YAML with every string quoted, so a value such as `off` stays a string, and
one shape, the plugin settings, holds both: the backup's `policy`, when the file has one, is the
same policy the draft edits and the loader reads.

### Stand-in screenshots

The pictures of the page in the README and docs/ come from fictional stand-in data, never a real
log. The same data checks the page by hand without a proxy. To shoot them again, from the
repository's root:

1. `bun run build` in `ui/`, which writes `plugin/page/index.html`.
2. `LAB_OUT=$(mktemp -d) go test -run TestStandInLab .` in `plugin/` (skipped without `LAB_OUT`):
   the plugin's own code reads an invented log, every time in it set from now, and writes the
   snapshot, the timelines, every usage report and session detail the page can ask for, and
   `models.json`, the model snapshot of every model for a new session and each session in use.
   The stand-in supplies only weekly Codex readings. For the Ledger image, generate the
   Codex entries in `snapshot.json` from [synthetic usage responses](../plugin/readings_test.go)
   with 30-day and model limits, credits and an unreadable follow-up poll for one account.
   Grep the folder for any identity outside `@example.com` before going on.
   Each stand-in account has a verified identity, so the model snapshots carry account references.
   `LAB_POLICY=<file>` loads a plugin settings file in place of the default flat settings, to see
   the page under a policy. `LAB_REST=claude` (or `codex`) rests every held account of that
   provider after two failures a minute ago, to see the page when all of them rest.
   `LAB_GOOGLE=1` adds made-up sign-ins of the six Google products (two API keys sharing one
   project, one not in the model list, the others with no project) and their attempts, failures
   included, to see the observed tabs and cards.
   `LAB_SERVE=127.0.0.1:18442` (with `-timeout 0`) then keeps the
   stand-in running and answers the management routes from it, so Settings' `validate` and
   `preview` run the plugin's own code; `POST /lab/reconfigure` with plugin settings YAML hands
   them to it as the host's reload does. Its readings age like real ones: restart it before
   shooting Settings after about ten minutes.
3. `LAB_OUT=<that folder> bun scripts/dev/serve-lab.ts` serves the page and that data. A config
   path answers 404, so model-level cooling reads as off. With `LAB_API=http://127.0.0.1:18442`
   it passes `schema`, `validate`, `preview` and `convert` to that stand-in; without it they answer 404.
   With the same `LAB_POLICY` it answers the backup's read of the plugin settings from that file;
   without it, that read answers 404. Its management answers name CLIProxyAPI `LAB_HOST` (8.1.21
   by default), and `LAB_VERSION` on the stand-in stamps the plugin's version. To try the guarded
   save on the stand-in only, `LAB_CONFIG=<made-up config.yaml>` reads and writes the plugin
   settings in that file as 8.1.23 does (a strong `ETag`, 412 on a stale `If-Match`, the server
   `LAB_SERVER` named), hands the stand-in what the file holds at start and `LAB_RELOAD_MS` (1500)
   after each write, with `LAB_REJECT=1` as a policy version it turns away, and passes the snapshot
   through live; `LAB_SAVE=1` makes `schema` offer saving.
4. Open it in a browser 1100 CSS px wide at device scale 2, with `localStorage`
   `quota-pilot.uiState` set to the view and tab (`{"view":"usage","tab":"claude"}`, `ledger` with
   `all`, `forecast` and `settings` with `claude`), `cli-proxy-language` to
   `{"state":{"language":"en"}}` (or `zh-TW`) and `cli-proxy-theme` to `{"state":{"theme":"dark"}}`
   with the browser's colour scheme dark too, and any key in `sessionStorage`
   `quota-pilot.managementKey`; reload. For the Ledger, choose `claude-fable-5-2` in the page's
   model select for the likely pick. For Settings, run the stand-in with `LAB_SERVE` and both it and
   `serve-lab.ts` with `LAB_POLICY` naming a file of the four fields, `fallback_map` set to the
   stand-in's own `claude: "codex:gpt-6.2-sol"`, so Settings runs what the Ledger's footer names.
   Fit the viewport's height to the page's content, and shoot it into `docs/images/usage.png`,
   `ledger.png`, `forecast.png` or `settings.png` (or `docs/images/zh-TW/`). For `projects.png`,
   open Usage on Claude, pick the Weekly Fable card and shoot only the Projects and sessions card
   below it.

## quota-band

The band draws above the Claude Code prompt, in a terminal and in the desktop app. What it shows is
decided once (`view.ts`: the facts, and the one row above the band) and drawn per surface: in
character cells in a terminal (`terminal.tsx`), and as cards in the desktop app (`desktop.tsx`),
whose font is proportional, whose widths are CSS lengths and whose colours follow its light or dark
theme. Both show cards while Claude waits and one line while it works (also when another mod draws
above the prompt), and the row says one thing at a time. Questions and actions still running or
on their way come first. Completed notices yield immediately to read errors, running
retries, the plugin's warnings, the hang watch and a cold next turn. A switch, route or back that
worked says so for 5 s after its acknowledgement is processed and goes by itself; other completed
notices wait for `ok` below warnings. Reloading the band restores a stored matching notice's
expiry redraw, keeping its original deadline.
The [stop reason](#stop-reasons) the band's next request meets is a warning, `Quota Pilot · ` and
its words (`Quota Pilot · too many requests · try again in about 1 min; the quota is not used up`),
for a new session too: after the session's own warnings (a route note, a used-up model and its
`use <model>`, a move at the next turn, a used-up account) and before every note. It has no
control and no `ok`, and goes when the snapshot stops giving it; one for another model than the band
names waits for the next read. Every account resting on an unqualified path gives no row: the
original order stands, as [the band's page](band.md#when-an-account-fails) says.
`ok` on a note dismisses that note alone; the current fallback's dismissal survives later move
and stayed-note dismissals, including while `/model` suspends the route, while the eight most
recent other keys are kept.

The quota cards are the account's windows, each with its reset (`view.ts`, `quota`):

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

While a window's lower reading waits to be confirmed (its `confirming`), its card's caption reads
`counted in N min`, the minutes to its `by`, in place of its reset, over the figure before the fall,
and the quota pane says the same in the window's row, its bar giving up the room the words need.
The page's meter says the same in its own words.

In a terminal the tiles are Account, these, Context, Cache and Accounts: all in a row when they fit
(a tile that carries a name is at least 24 columns, a meter's 22), else in a row without Accounts,
else, given seven rows, every tile in two rows of one width, Account and the quota over the rest;
else compact meters on one or two lines. A quota meter appears only for a window with a reading
(`5h`, `7d`, `fable`); when both do not fit, the week or Fable's with more left drops first. A figure
reads `64% used` where every quota tile has room for it beside its label, else `64%` on every tile.
The desktop app's cards share one width per column: all in a row, else rows of three or two, the
account card tall beside rows of gauges when there is a card too many.

The quota pane lists the [windows in the band snapshot](#reading-quota), one row per kind
any account of the provider reports or says it lacks. Each row keeps its meter space and
says `no such limit` for a limit its plan lacks, or `not reported yet` for a window it has
not reported. On a direct login the
pane's first line says when the plan has no 5-hour limit.

Everything it shows of accounts comes from `/band`, read every 10 seconds at `ANTHROPIC_BASE_URL`
with `ANTHROPIC_AUTH_TOKEN` (else `ANTHROPIC_API_KEY`, else no key, for a proxy without `api-keys`),
the same wherever the proxy runs. Each read sends what only the band's device knows of the session
in `X-Band-*` headers, kept out of the proxy's request log: its title, the folder it started in, its
repository's root and remote, and the model it uses, for which the snapshot names the account a
new session gets, ranked as a pick ranks them (an estimate: the host may also leave out an account
that does not serve the model). The session and its model go with every read; its title, folder,
root and remote only once that base URL has answered with a snapshot (a new base URL starts over),
and the band reads the transcript for a title only then, so a gateway that is not quota-pilot never
receives them.
Resources are read-only routes, so a switch, route or back goes with the next read in
`X-Band-Command`, and the snapshot that read returns acknowledges it; one not acknowledged within a
minute, or across a proxy restart, says so. When `/band` gives nothing the band says why (a key the
proxy has not accepted yet, no plugin there, no answer) and keeps the last snapshot beside the reason.
Each read, `/band` and the model list a full refresh reads first, gives up after the read deadline
(the host's fetch takes no time limit, so a timer is raced against it): a `/band` that gave up is
`no answer within 3s`. If the [model list](#existing-manual-routes) read fails, the band
still reads `/band`. A command-bearing request holds
the outbox until its HTTP call actually answers or fails, even after the deadline; reads without
commands continue meanwhile. When that call ends without a snapshot (it failed, or met no
quota-pilot), the command goes back to the outbox for the next read while its minute lasts.
The band matches acknowledgements by `command_id`. The plugin checks each delivery independently,
so a retry after a lost reply can apply a legacy command again. The
[manual extra usage command](#manual-extra-usage) answers duplicates from the owned history.
At most three HTTP calls per URL remain open, including command-bearing calls. When all three are unanswered, refreshes
report the same deadline error without another fetch; a completed or failed call frees its slot
for the next refresh. One or two unanswered calls do not hold up a newer read.
The switch menu hides duplicate sign-ins and shows why an unavailable account cannot be selected.
An account listed as `blocked` for the session's model cannot be selected or appear as ready in
the Accounts tile's `next up`. Both show usage for the weekly window that limits that model.
Before the proxy has seen the session, `next up` is the first ready account by the plain week.
When no account is ready, an enabled alternative with a known reset still counts down even if
it is `blocked`.
For a blocked account the band counts down to the latest of `back_at` and the resets of spent
windows in its snapshot that apply to the session's model (`5h`, `7d`, and its own `7d_opus`,
`7d_sonnet` or `7d_fable`). A shared Codex limit outside that list can affect the countdown
through `back_at`. An account not blocked keeps its `back_at` countdown. If any applicable
spent window in the band snapshot has no valid reset, that account has no
finite recovery countdown, even when `back_at` or another window has a known reset. For older
plugins, `parseSnap` also accepts Go's zero time (`0001-01-01T00:00:00Z`) as an unknown reset.

After a main reply, the band confirms its route with a fresh `/band` read before recording the
cache, waiting for it no longer than the read deadline. A failed read, one that gave up, or a
response without this session records an unknown route (`null`),
separately from a confirmed unrouted reply (`''`). The next cold-turn decision uses
that record, so route creation, replacement and return during the reply do not invent a second
cold write. A clear or resume while confirmation is pending leaves the new conversation untouched.

A move is worded from the session's switch record (`last_switch`), which quota-pilot writes where
the main conversation's binding changes account and nowhere else: at the success elsewhere that
moves it, and when a switch of the user's is applied. Its `kind` and `cause` say why, only with
evidence: a failure of the account it left (`d••• hung for 2m 15s`, `d••• returned HTTP 529 twice`,
`d••• refused sign-in (HTTP 401)`, `d••• cannot serve opus-5-5`), a refusal while used up, an idle
move, an account removed or disabled, the user's own switch, a pick that left the account out after
its last refusal (`d••• refused sign-in (HTTP 401); the proxy left it out`); with none seen, `the
proxy left d••• out; no failure recorded`. Never from the account's state now: a record of an older plugin, without
a kind, says `switched by you`, `moved while idle` or `reason not recorded`. The move row offers
`switch back` while the snapshot's `switch_back` names the account it left: quota-pilot says so per
model, each snapshot, only when that account is held, enabled, not used up for the model, and listed
by a pick for that model since its last failure (any failure, any model, as quota-pilot cannot
always tell which ones the proxy cools an account for). It never moves a session back by itself. A
row too wide for the band draws its short form (`↪ Switched d••• → k••• · d••• hung`).

While a turn waits, the row says what is being tried. While the snapshot's `retry` names the
session and its try runs, the row says so (`! d••• lost its connection · retrying it, 4s so far;
k••• is next if needed`). The account after `next if needed` is the snapshot's `takeover`, the one a
pick would answer once the retry ends; with none the row ends there, or says `no other account has
quota`. Otherwise a main step with no content for the hang watch's 30 s reads `! no answer for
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
connection · the retry worked; cache kept` (`cache kept` only when the retry read the cache); one
that ended in a move shows the move. An imminent move off a resting account or a binding whose retry
got no answer reads `! d••• got no answer · moves to k••• (3% used) on the next turn`. Of the
proxy's alerts, a running retry goes first, then the plugin's warnings, then the hang watch.
Every row's text and short form come from one table, `wording.ts`; `mod/tests/wording-cases.ts`
holds what each says, and every move's wording.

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
  only. The cache meter starts only after a reply that read or wrote the cache.
- **Moves.** With a warm cache at or above `confirmColdAbove` tokens (0 for any size), the band
  shows the cost and asks before an account switch, a route or Back. With `hand off first`, the
  band waits up to ten minutes for the new session to appear in the snapshot before sending
  the command for that session.
- **Handoff.** Claude writes a note over the conversation from its cache (`$.model.fork`), in fixed
  sections: goal, done, not done, changes, watch out, next step; or as the reader's own prompt in
  `<Claude Code's folder>/quota-band/handoff-prompt.md` says, read at each handoff, with the same
  context after it (the latest reply, and the message given to `/handoff`). The note is saved under
  `~/.cache/cliproxy-kit/handoff/` and read back, the conversation clears, and the new one starts
  from the note, sent at once with that message after it (put in the prompt if that fails).
  Suggested at `handoffAt` percent of the context; `/handoff [message]` at any time.

### Desktop preview

The desktop app draws a mod's tree with its own CSS: Box widths in `ch` (percent strings kept),
heights and vertical gap or padding as `calc(n * .5lh)`, `borderStyle` as a 1px theme border with
radius and padding, colour names as theme variables, plain Buttons as ghost buttons, Svg as an
`<img>` that sees no theme variables, and the slot under AbovePrompt present even when empty.

To see the band there without the app: a scratch test in `mod/tests` (fixtures from
`band.test.ts`) prints `JSON.stringify(await ui.drawn())` for a `surface: 'desktop'` mount, a small
script maps that tree to HTML with the rules above, and a browser screenshots it; remove the scratch
files after. The app's dark theme, sampled: page `#151515`, band frame and card `#212121`, card
border `#373737`, composer `#1d1d1d` with border `#4a4a4a`, success text `#459625`, warning text
`#c78b28`, muted text about `#9c9a92`.

## Upgrading and rolling back

Every part carries the version in `mod/.claude-plugin/plugin.json`; a `v<version>` tag on that
commit publishes the library, `quota-pool` and the `quota-session` archives, with the tag's message
as the release notes. The last number moves when everything a user had still works as it did; the
middle number when a release removes or renames something a user can be using (a setting, a
command, a language, a control's words), or raises the oldest CLIProxyAPI or Quota Pilot it needs.
0.5.0 takes the middle number: the upgrade alone removes nothing, but adopting policy v1 adds the
caller-scope condition below, which can end a fallback a 0.4.1 installation ran.

**One installation.** Check which CLIProxyAPI runs (the panel shows it; Homebrew lists every
version installed), update quota-pilot from the Plugin Store (the store loads it without a
restart), then the band, then, if wanted, `quota-pool` with its skill and the `quota-session`
archive. Nothing here upgrades or restarts CLIProxyAPI, and the oldest one supported stays 8.0.66
([ADR-0010](adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)); no 8.1 pick id is
required (a payer rule that needs one says `extra_pick_unjoined`). With the four flat settings in
the file, the upgraded plugin runs them through the legacy resolver: the same account order and
header-only first-turn fallback within a provider, the same four panel fields, alert, switch menu
and Back. Only a deliberate policy v1 adoption changes how settings are edited, and from then on an
automatic first-turn fallback within a provider needs the host's caller scope
([Route identity](route-identity.md#compatibility-boundary)); a request named by its session header
alone gets the model it asked for.

**Rollback after policy adoption.** In one edit, restore the original flat settings (Settings' **Export current settings
(backup)** from before adoption) and remove `policy`. Check, still on
this build, that the snapshot's `policy.mode` is `legacy` with no `ignored_fields` and the panel
lists the four fields. With neither format originally present, expect `unconfigured` instead.
Then install 0.4.1 by hand ([Quick start](../README.md#quick-start)),
which restarts CLIProxyAPI and so interrupts every request in flight. 0.4.1 never reads `policy`:
left on a file that holds only `policy`, it runs its defaults (no fallback, the 10-minute interval,
the 25% floor) and lists the four fields without the user's values. The recovery is the same
edit, after which 0.4.1 runs the four fields at its next settings load. A file that keeps both
makes the next upgrade run the policy and ignore the fields again.

[`scripts/test_upgrade_rollback.py`](../scripts/test_upgrade_rollback.py) rehearses this on one
proxy home, in disposable directories, on CLIProxyAPI 8.0.69 and 8.1.23: the tagged 0.4.1 with
the four fields, this build on them, the policy adopted, a restart, 0.4.1 on the policy alone, the
fields restored and the policy removed under this build, 0.4.1 again and this build again. Each run
of [`plugin/upgrade_rehearsal_test.go`](../plugin/upgrade_rehearsal_test.go) is one proxy run that
reads the state file, session names and usage log the run before left. It checks that every build
reads them without error, that the session bound on 0.4.1 keeps its account throughout, that usage
counts every turn of every run once, the first-turn fallback in each mode (with and without caller
scope), the panel's fields, `policy.mode` and `ignored_fields`, that Settings never offers a direct
save, and that a session this build owned is `unattributed` once 0.4.1 has rewritten the state: no
ownership comes back from before a downgrade. Beside it the `quota-session` archive is installed
in a throwaway home (link, Codex entry, `doctor`, `rollback`, reinstall), the installed command and
footer and both `quota-pool` commands run against this build after the upgrade, against 0.4.1
after the rollback and against this build after the re-upgrade, the 0.4.1 band and this one draw
the same on the answers after the rollback and after the re-upgrade, and `setup remove` leaves the
user's other Codex settings and files as they were.
[`test_legacy_parity.py`](../scripts/test_legacy_parity.py) and
[`test_manual_routes.py`](../scripts/test_manual_routes.py) hold the rest of the 0.4.1 comparison,
and `check-window-compat.sh` and `check-usage-compat.sh` the old decoders.

[`plugin/client_gate_test.go`](../plugin/client_gate_test.go) reads one fixture through every client
surface: two Claude accounts with the second listed first, a Codex account, a Gemini API key, one
session the key owns, and later a third Claude account whose usage read fails. The file holds a
policy the proxy has not loaded yet, then loads it, then the account order, a low 5-hour window, a
model week used up and every week used up take turns, and at last every Claude account rests. At
each stage the band's `/band` and the session read show the same accounts in the same order with
the same reasons, the same account and the same stop; `quota-pool`'s two schemas rank the model's
accounts alike with the real pick first; the account read as failing is unknown in every reader; no
Google account is pooled or offered; no stop is qualified; and a header-only first turn falls back
until the policy loads and not after. [`scripts/test_client_gate.py`](../scripts/test_client_gate.py)
runs it on CLIProxyAPI 8.0.66, 8.0.69 and 8.1.23 with the real `quota-pool` (schema 1, schema 2,
`--session`), `quota-session show` (a Claude session and a refused Gemini one) and Codex's footer
asked over loopback at each stage, draws each stage's `/band` answer with the tagged 0.4.1 band
and this one (this band must draw everything the old one draws, with the same buttons), and
requires every client and answer to be the same on the three hosts, since nothing in the plugin may
tell builds of one plugin schema apart. It then serves drifted answers (unknown fields, an unknown
stop code, another schema version, a missing part) to the same clients and both bands. Unknown
fields change nothing anywhere. An unknown stop is given in the plugin's own sentence by
`quota-session`, the footer and this band; the 0.4.1 band reads no stop and draws the plain answer.
Another schema or a missing part is refused by `quota-session`, shown as an error by the footer and
as a form the band does not read by both bands, while `quota-pool --session` prints every answer as
it came. No client sends a command or says that nothing was sent.

### What this release runs where

| Capability | Status in 0.5.0 | Checked by |
| --- | --- | --- |
| Ledger, Usage, Forecast, weekly `/pool` (schema 1) | Runs on CLIProxyAPI 8.0.66, 8.0.69 and 8.1.23 as 0.4.1 answered, plus reading facts | legacy parity on the three hosts |
| Legacy mode (the four flat fields) | Unchanged after the upgrade, editable on the panel | legacy parity, upgrade rehearsal |
| Policy v1 from the file: account order, replacement lists, waiting and rest timings | Runs once adopted; a header-only first turn is then not replaced | policy, replacement and controls-gate tests, upgrade rehearsal |
| Settings: preview and export | Every host | page tests, upgrade rehearsal |
| Settings: direct save | Not available on any host: no CLIProxyAPI has shown a write-time check of the file and verified activation (`capabilities.save` is false even on 8.1.23) | `save: false` in `schema`, page tests |
| The band's `use <model>` alert, switch menu and Back | Kept as in 0.4.1; `transfer.mode` only restricts them | manual routes, 8 pairings; client gate |
| New cross-provider routes, reminders, approvals | Not available: no client or host path is verified | transfer tests |
| Stopping a new session when every account rests | Not available: no path qualifies; the 0.4.1 ranking may pick a resting account, and Ledger, preview and help say so | [stop proof](stop-proof.md), unqualified-peer tests, client gate |
| Claude extra usage payer rule | Verified on 8.1.23. Picks on 8.0.66 through 8.0.69 lack the request id required for the join (`extra_pick_unjoined`). Other versions are unverified. | payer rule tests |
| Gemini and other Google products | Usage only: no order, rest, replacement or route | Gemini rollout tests, client gate |
| `quota-pool --schema-version 2`, `--session` | This build; against 0.4.1, exit 3 with no verdict | legacy parity |
| `quota-session` and Codex's footer | This build; against 0.4.1, the accounts only and no switch | setup tests, upgrade rehearsal, client gate |
| CLIProxyAPI 8.1.21 and 8.1.24 | Not exercised separately: they share 8.1.23's plugin schema (13), which does not tell them apart; later releases are untested | none |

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
  at start it deletes the libraries of versions the record does not name.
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
- A client key removed from the proxy can read quota with `/band`, `/pool` and `/pool-v2` for up
  to a week, Codex credit balances included.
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
- Lines written while 0.4.1 runs after a downgrade are counted as 0.4.1 wrote them: it keeps a
  record the host hands over twice as two lines, and this build counts both after the upgrade.
- The plugin is trusted in-process code: a crash takes the proxy down with it.
