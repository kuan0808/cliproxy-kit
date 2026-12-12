# How cliproxy-kit works

Four parts, one version, released together:

| Part | Folder | Language | Runs in |
| --- | --- | --- | --- |
| quota-pilot | `plugin/` | Go, built as a C shared library | CLIProxyAPI, through its plugin C ABI |
| quota-pilot page | `ui/` | React, built into one HTML file | the management panel, served by the plugin |
| quota-band | `mod/` | TypeScript | Claude Code, as a mod (function hooks) |
| quota-pool | `scripts/quota-pool.sh`, `skills/quota-pool/` | bash and curl, with an Agent Skills skill | an agent's shell, wherever it runs |

```mermaid
flowchart LR
  subgraph proxy["CLIProxyAPI"]
    qp["quota-pilot<br/>scheduler · model router · usage observer<br/>management routes · page"]
  end
  cc["Claude Code<br/>+ quota-band"] -- "requests (session id in headers)" --> proxy
  cx["Codex<br/>+ hooks"] -- "requests" --> proxy
  proxy -- "upstream requests" --> up["Anthropic · OpenAI"]
  qp -- "quota polls" --> up
  cc -. "GET /band (client key)" .-> qp
  cx -. "GET /codex (client key)" .-> qp
  ag["an agent<br/>+ quota-pool"] -. "GET /pool (client key)" .-> qp
  panel["management panel"] -- "management API (management key)" --> qp
  qp -- "state, log, sessions" --> files[("~/.cache/cliproxy-kit")]
  qp -. "reads, when beside them" .-> logs[("Claude Code transcripts")]
```

## quota-pilot

The plugin declares five capabilities: `scheduler` (across priorities), `model_router`,
`usage_plugin`, `request_interceptor` and `management_api`. It is the only place that chooses an
account and the only producer of quota data; the band and the page only read it.

### Choosing an account

Every pick that carries a session id (Claude Code's header, or the host's canonical id, as for
Codex) is answered with a concrete account, so the native selector never moves a session; a pick
without one is left to the native selector. A session's account is bound per conversation thread
and provider, and inherited by its subagents; a Codex request is a thread of its own, so a review
Codex runs beside a session gets its own binding. A side request (a Claude request without tools or
a thread, as a title or a summary) takes the session's account and never moves it. A new binding
takes, in order:

1. the account the user switched the session to, when it is offered;
2. accounts with weekly quota left for the model and enough of their 5-hour window: at least
   `min_five_hour_left_percent` (25 by default) left, or a reset within 30 minutes. An account whose
   plan has no 5-hour window, as its usage reading says, needs none. Among these the soonest weekly
   reset comes first, so quota that would expire unused is used first, and a window that names no
   reset comes after every one that does; a model with a weekly window of its own (Fable) goes by
   that window's reset;
3. accounts whose quota is not known yet, a Claude account's 5-hour window not read yet included.
   Among them an account whose last reading, however old, shows it used up or low on its 5-hour
   window before that window's reset comes last: within a window use only grows;
4. accounts low on their 5-hour window, or used up.

Within each, an account that can serve the model comes before one that cannot (its own weekly
window used up, as Opus's), and ties break by account id. The threshold is compared after rounding
to the whole percent the provider reports. A pick that would choose blind reads quota first: when
the ranking decides it (a new binding, or one idle past its cache that the user did not choose) and
no account offered is known to be ready while one's quota is unknown, as after a quiet spell in
which every reading went stale, it reads the accounts not read in the last minute, waiting at most
2 seconds, at most once a minute. A binding moves only after a success elsewhere: when its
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
waiting to be refused itself. It also moves when its session has been idle for an hour, so its
prompt cache is gone anyway, while its account is no longer one a new session would get: the next
request goes to the best account at no cost. A session the user switched stays. A binding or route
the proxy chose lives in `state.json` for 24 hours after its last use, and one the user chose for 30
days, as long as Claude Code keeps a session to resume, so a resumed session keeps its account,
route and prompt cache. Expiry also clears that binding's retry marks and failure history.

### When an account fails

quota-pilot changes the proxy's own state in one case only: once a reset in place is confirmed, it
clears the proxy's cooldown on that account ([The proxy's cooldown after a reset in
place](#the-proxys-cooldown-after-a-reset-in-place)). Otherwise the proxy's cooldown decides which
accounts are offered, and quota-pilot chooses among them. What it adds:

1. **Classify.** Each failed attempt gets a kind from its status, error body, time to first
   response and wait (see [Where quota went](#where-quota-went)).
2. **Retry on the bound account.** For a failure something retries, quota-pilot keeps a Claude Code
   session's request on its own account by declining the proxy's pick of any other: the proxy's next
   request-retry round retries a lost connection and 408, 429, 500, 502, 503 and 504; Claude Code
   retries what the proxy hands back (520 to 526, 529, other 5xx, a bare deadline, and everything
   when no further round runs). Up to the retries the table below allows, fewer after a hang, each
   starting within the retry window; the retry stays inside the same request when the account is not
   cooling (a lost connection: Claude Code sees one long request), and comes with Claude Code's next
   try when it is. Waiting through the proxy's pause after a status happens only for a session whose
   last main prompt reached the size the table names: below it a cold start elsewhere costs less,
   and only the retries that need no wait run. A success on the account ends the episode, kept; so
   do its retries spent, the retry window passing with none started, a retry that hangs, a quota,
   sign-in, model or request failure, and the account resting, removed or disabled (while an episode
   runs the account list is read again once older than its age in the table). Ending stops the
   declines and nothing more: the next pick follows the ranking, the bound account first whenever it
   is offered. The decline's reason, which Claude Code shows on its retry line, says what is
   happening: `quota-pilot: d••• returned HTTP 529; retrying it in about 50s; k••• is next if
   needed`. Never retried: quota, sign-in, model and request failures, any other status, an account
   at rest, and Codex sessions, whose own retries are not pinned.
3. **The `hung` mark.** When an episode that began with a hang ends with no retry answered, or any
   retry in it hung, the binding is marked: its picks skip the account while another that can serve
   is offered, until a success elsewhere moves the session, a success on the account by another
   request, or a switch or route. The band announces the move before the next turn (`got no
   answer`), as for a resting account. A cancel (Esc) of the hang's running retry before any answer
   leaves the mark, so the next message goes to the other account; at any other time Esc only stops
   the turn.
4. **Move.** The proxy gives a failed request to another account; the success there moves the
   session, and its switch record says why, with the last retry's failure when retries ran (see
   [quota-band](#quota-band)). quota-pilot never moves a session back on its own: the new
   account's cache is the warm one.
5. **Rest.** An account that keeps failing rests, what other proxies call a circuit breaker:
   failures that end within a failure moment of its first failure count as one (requests that hung
   from different times and failed together, or several sessions at once), and only hang,
   connection, timeout, overloaded and server failures count, the ones the proxy cools no account
   for, or only briefly; after the others (rate, quota, sign-in, model, request, other) the proxy
   holds the account back itself, for as long as it judges. A second moment soon after, with no
   success on the account between, rests it for the first rest.
6. **Trial.** After a rest the account is on trial until it serves: one failure moment rests it
   again at once, for twice as long, up to the longest rest. One success ends a rest or a trial, and
   the count starts over.

While an account rests it ranks after every account that can serve and is not resting, whatever
their tiers, so a new session gets it only when nothing else can; its sessions move at their next
turn to such an account when one is offered (the move's kind `rest`), and stay when none is.
Requests already running on it are left alone. Rest is not a quota limit: a resting account is not
used up, a provider whose accounts all rest is not exhausted, and no fallback runs for it. Before a session's next turn leaves a resting account,
the band warns and counts that turn as cold, toward the account a failover would take now: the
best-ranked other account, not resting, not used up, that a pick has listed for the session's model
since that account last failed (`switch_back`'s evidence); with none known, no warning.

Each pick carries no request identity, so an episode belongs to the binding and model: the main
request, its side requests and parent-following subagents all take part, and a success of any of
them on the account ends it. quota-pilot learns of a failure from its usage record, which the proxy
delivers a moment after the attempt ends: a pick that does not offer the bound account while an
attempt it was just answered with has no record waits up to the record wait for it. When a pick
answers another account, that moment is the binding's takeover boundary: a failure of an attempt
sent before it never starts a retry, as its request has moved on. A switch, a route and a move
advance the session's generation, which ends any episode, and a record sent before says nothing of
it.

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

**Switch now.** While a turn waits (the band's hang watch, waiting and running rows), the band
offers `switch to k•••`, k••• being the account a failover would take now (the snapshot's
`takeover`), only while the step's request is surely still on the bound account: no pick of the
binding for its model has answered another account since the takeover margin before the step began
(`elsewhere_at`), and the session's generation is the one the step began under. A press asks first
by today's rule for a switch, then sends today's switch with how long the turn had waited, the
generation and the step's start; quota-pilot checks all three again under its lock and refuses with
`k••• cannot take the session now`, `the session moved meanwhile` or `the request may already be on
k•••`. Applied, the switch is the user's (kind `user`, with `waited_ms` and the episode's cause and
try), the episode ends, a try still running writes its `retry` line when its record comes, and only
then does the band stop the waiting turn (`$.turn.abort`), once, waiting for the turn's own end. It
sends nothing for the user: their next message, any text, goes to k•••, the stopped turn's finished
tool steps included. A press that the step's first content, the turn's end, a refusal or the
acknowledgement wait overtakes goes void and stops nothing; a switch it sent that lands later is
told as any move.

A worked timeline, the hang of 2026-10-11 under these rules: at 22:04:17 d••• has hung for 2m 15s
and its connection drops; the proxy's next round offers d••• at once and quota-pilot answers it,
so Claude Code still waits on its first request. Had the retry answered, the session would have
stayed on d••• with its cache. It hung again and failed at 22:06:32: d••• rests 5 minutes, and the
session's next request goes to k•••, worded `↪ Switched d••• → k••• · d••• hung twice; resting,
back in 5m`.

| Constant | Value | Why |
| --- | --- | --- |
| Retries | 2, 1 after a hang | Enough to ride out a brief error; a second wait as long as a hang costs more than a cold start |
| Retry window | 75 s from the first failure's end | About as far as Claude Code's own retries reach; longer is worse than a cold start |
| Waiting through a pause | from 100k tokens | Below it a cold start elsewhere costs less than the wait |
| Hang | no response in 30 s, after waiting 30 s | Longer than any first response to a large cold prompt, far shorter than a stuck connection |
| Hang watch | 30 s with no content in the band's main step | The same span: the band warns as soon as quota-pilot would call it a hang |
| Record wait | 200 ms | The proxy delivers an attempt's record a moment after the attempt ends |
| Account list age | 5 s during retry episodes and before bound Claude continuations | Notice removed or disabled accounts without waiting for the quota poll |
| Failure moment | 10 s | Requests that hung together, or several sessions at once, are one event, not several |
| Second moment | within 15 min of the first | Two separate failures close together; one failure is not a pattern |
| First rest | 5 min | Longer than the proxy's 60 s pause after a 529, short enough to lose little |
| Rest after a failed trial | doubled, up to 60 min (the longest rest) | An account that fails again at once is still unwell |
| Live reads | `/band` every 2 s while a retry names the session | The countdown, the running seconds and the outcome show promptly |
| Takeover margin | 1 s before the step's start | The proxy's clock and the band's agree to within a read's latency |
| Acknowledgement wait | 5 s for a press's switch; then 5 s after the stop before saying it is not confirmed | The proxy answers within one read; a turn's end comes at once unless a hook holds it |
| Switch now's notices | 10 s for a refusal or no answer | Long enough to read; then the waiting row and its control come back |
| Read deadline | 3 s for each read of the proxy, and for a step's wait on the band's read | A local read answers in milliseconds; a step never waits on the proxy for longer |
| A command's done notice | 5 s, below warnings | Goes by itself and never covers a warning |

### Running another model when one is used up

A model can run out before its account does: Fable has a weekly limit of its own. When the model a
session asks for is used up on every account of its provider (fresh readings, an account list read
in the last 30 seconds, never on unknown source quota), quota-pilot resolves the configured
[`fallback_map`](../README.md#configuration). When the target is used up too the map is followed
again from it, visiting each provider and model pair at most once. An explicit target provider
stays with the model while following the chain, including custom aliases whose names do not
identify their provider. The resolved target name also stays intact through interception. One
account running out is not this: the session moves to another account first, as for any refusal.

Only main conversation turns establish or reconsider an automatic route, including thread
continuations that inherit their tools. Subagents and side requests do not. Selecting another
main model ignores a model-scoped route while evaluating the newly requested model's own
fallback; a new route replaces the old one. Core publishes `session.fallback: {provider, model}`
when the session's next-turn model is exhausted on every account. It uses the automatic route's
resolver to skip exhausted targets, including model-specific limits, but allows crossing providers
regardless of `cross_provider` because the offer needs the reader's press. Context fit is checked
by `Route` when used, not while publishing the offer. Healthy or unknown source quota, unavailable
targets and exhausted chains produce no offer. An unset reset does not make a fresh zero reading
unknown. The band's alert and use-model action read this field; it does not classify exhaustion
or walk the map. The pane still lists the configured map. The band checks a model-scoped route
against Claude Code's current local selection before using it for the model, price, context, cache,
alerts or controls, so `/model` takes effect before the next request reaches the proxy.

- **Within a provider** the fallback happens by itself. It stands in for that model alone: the
  session's requests for another model (a title on Haiku, a subagent on Sonnet) run as asked. The
  session keeps its account.
- **To another provider** it happens by itself only under `cross_provider: auto`; with `off` (the
  default) the band offers it as a one-press switch. It takes every request of the session, and
  only Claude Code sessions: Codex chooses its own model.
- **It fits, or it does not run.** The conversation must fit the target's context
  (`context_lengths`, else a table by model family): the larger of its last turn's tokens (Codex's
  cached input counted once, kept across a restart) and its body (a token per 3 bytes, 1,600 per
  image or file), plus the output it asks for. The band says why when it does not.
- **It stays.** The fallback's prompt cache is the warm one, so an automatic route ends by itself
  only when that costs nothing: at the session's first turn after an hour without a routed request,
  once the model it stood in for can serve again. Before ending or replacing the route, an account
  list older than 30 seconds must be read again. If source quota is unknown after that rest, the
  request asks the existing poller for a fresh reading with a two-second deadline. The request
  driver handles inventory and quota reads in either order, at most once each, since a refreshed
  inventory can introduce accounts whose quota is unknown. A failed read or timeout preserves the
  existing route and still finalizes its routing decision. Every finalized routed request advances
  its timestamp, including after a failed or still-unknown reading: that turn warms the fallback's
  cache again, so a free return waits for another hour of rest. The same timestamp keeps an active
  route alive through Sweep and persistence. Ordinary turns never ask for this poll. This applies
  within a provider and across providers. The read-finalization invariant is covered by
  `TestAttemptedRouteReadsAlwaysFinalize` in `plugin/core/fallback_test.go` and the request-driver
  cases in `plugin/route_test.go`.
  `back` in the band ends it at once, and a new session decides afresh. A route whose own target
  runs out is decided again at the next turn.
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

### Reading quota

Quota comes from the rate-limit headers of every response (Claude's `anthropic-ratelimit-unified-*`,
Codex's `x-codex-*`) and, for idle accounts, from each provider's usage endpoint every
`idle_poll_minutes`, using the account's own token through the host, four accounts at a time.
Polling pauses after 15 minutes without any request, because a plugin turned off in the config is
never told, and resumes with the next one; the page's Refresh reads every account at once and says
which it could not read and why (its login, refused, asked to slow down, another status, the
network, an unreadable answer, or out of time). A usage-endpoint reading removes missing keyed
windows (a plan without a 5-hour window, Codex's or Claude's), and the page and the band's quota
pane say the account has no such limit; a Claude answer that names no keyed window is no reading.
Headers name only some windows and never remove one. Fable's own weekly limit comes two ways, as
Claude Code reads them: in the headers as the window `7d_oi`, and in the usage endpoint as a
`weekly_scoped` row of `limits` named by its model. A previously read model window without its own
response key, such as Fable's, stays when `limits` is missing; it goes only when a usage reading
includes a `limits` array and leaves it out. A complete reading also marks an unseen Fable window
absent. The ledger's no-limit note covers the displayed accounts after search, counting duplicate
credentials as one account. A window on any displayed credential suppresses that window's no-limit
claim, even when another credential of the same account says it is absent. A Claude account's plan
is read from its profile (the provider's own name for it, `plan_display_name`, else told from the
profile's other fields), whether or not its usage read worked, when first seen, every hour, on
Refresh and after its window started over; a Codex plan comes with each usage reading. The last
readings survive a restart in `state.json`, marked stale as they age.

The live state and the report follow one set of window rules (`core/window.go`):

- A reading names its window by the reset it reports; one naming an earlier reset is late and
  passed over, one naming a later reset begins a new window.
- Within a window the highest reading stands, whatever order the readings come in. A reading read
  before one already taken (a long request's headers, timed when it was sent) says nothing newer.
- A fall of more than 5 points waits up to 5 minutes. It is the window starting over in place (a
  plan change, a reset the user asked for; Claude keeps the reset time) when the last reading of the
  window within those 5 minutes is nearer the fall than the highest, or none comes; otherwise it was
  a late reading. A reading at least a minute after the fall that is nearer the fall than the
  highest confirms the start-over at once. After a start-over, readings nearer the old highest
  within 5 minutes are late.
- For an hour after a plan change any fall starts the window over.

While a fall waits, the figure before it stands, and the snapshot says so on its window
(`confirming`: what the newer reading leaves, and `by`, when the fall counts at the latest); the
page and the band say when it counts. No read is made to confirm it: a reading a minute or more
after the fall (the page's Refresh, a request's response headers, or a poll while the proxy sees
traffic) confirms it at once, and with none it counts after 5 minutes. A fall read at or after the
window's reset time, naming no reset, is the window ending, and has no `confirming`.

#### The proxy's cooldown after a reset in place

The proxy turns a refusal's `retry-after` and quota headers into a cooldown of its own on the
account, which a later success does not end and a restart keeps. A reset in place, which the proxy
cannot see, does not end it either: after a manual reset the proxy went on refusing every request
for a model on every account for days, while quota-pilot read them as having quota. So when a
window starts over in place, read before its reset time, whatever it reads then (a plan change can
leave part of the window used), quota-pilot asks the host to clear that account's cooldown
(`host.routing.reset_cooldown` with its auth index, the reset the management panel's cooldown reset
performs), once, whether a confirming reading or the wait settled the fall. A clear that fails is
the plugin's last error until a clear of that account works. A window that starts over at its reset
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

A failed attempt is logged too, once, with its kind (`f`: request, model, quota, sign-in, hang,
connection, timeout, overloaded, server, rate, other), its status (`st`), how long it waited (`w`,
ms) and its time to the first response (`ttft`, ms, absent when none came), never its error text:
as its request line when it ran tokens (a Claude stream that broke after `message_start`), as its
quota reading when it carried one, else as a line of its own. A successful request's line has its
`ttft` too, and `fw`, the client's wait from the request reaching the proxy to that first
response, which covers every failed attempt before it: a lower bound, as the attempt's own time
before it is sent is not measured. `ttft` is what the proxy records: for Claude the first response
bytes, an error body included; for Codex the first token event, else the first packet. Each change
of a session's account is logged as an event line (`ev: move`, its kind and cause, from and to). A
quota reading's line also keeps each model's own weekly window, such as Fable's, as `x` (by kind,
the used share and the reset in ms: `"x":{"7d_fable":[0.6,1797465600000]}`), which
[quota left over time](#quota-left-over-time) reads.
Failure lines with neither tokens nor a reading, and event lines, are left out of every report's
numbers, so no total or share changes by them. A session with failure or event lines in the range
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

The report runs the window rules above over the logged readings, so it and the live state agree; a
plan change is logged as a line of its own, after which a request's use is learned anew, and the
current week counts from where it started over. A fall within 5 minutes of the report's end still
waits, as it does live. Days are the page's: it sends its time zone, and days, ranges and session
timelines follow it. Use read across midnight counts in the total, on no day, and the days it may
lie on say their figure is a floor, or not known.

An account logged in again under a new credential is the same provider account (a Claude seat, its
`account_uuid` in its `organization_uuid`, so personal and Team seats stay apart; a Codex
`account_id`; kept 100 days): the report counts it as one, and while the proxy holds both
credentials the snapshot names the second as the same account, so the ledger, the band and the
report count its quota once. Accounts are named by masked labels, kept apart with more letters, then
a number, when two would read alike.

The report reads the log from memory: the last 38 days are read from the files once, shortly
after start, and each line is added as it is written, every account's in time order. A report
then hands each account's lines of those 38 days to the split, which copies and sorts them and
passes over the lines outside its range. A transcript is read once from its start for its folder,
how it was run and its first request, then only for what was written since; where a folder
belongs is looked up again after ten minutes. A busy machine gives the proxy, a background service,
little CPU, so a report that did all of this anew took seconds and grew with the log. The page
waits 30 seconds for a read; one that fails keeps what was read before and says why.

Over 5 hours the same split runs on the 5-hour readings: each account's running window, and the
windows of the last day, told apart by the reset each reading names (logged from 0.1.4 on, so
earlier windows are not listed). For an idle account Claude still names a reset, a later one with
each reading: a window that used nothing and served no request shows as not running.

Each session has one record (`usage/sessions.json`, kept as long as the log), filled by whichever
source knows it. Its title is the current one, from its transcript on the proxy's machine (the
user's rename, else Claude Code's title) or from the band on any device; until it has one, its
first request. The folder it started in, how it was run and its first request also come from its
own requests: Claude Code's system prompt (from 2.1.328, a system message) and User-Agent, Codex's
environment context and originator. What a transcript said stays after Claude Code deletes it (30
days by default).

A request came from another device when the last `X-Forwarded-For` entry (which a reverse proxy
such as Tailscale Serve appends, so a client cannot forge it) is not one of this machine's
addresses; a container on this machine that reaches the port directly is not told apart. That
device is named by the name DNS gives its address (MagicDNS on a tailnet), looked up apart from the
request. A session's device and what ran it are two tags on the page.

Sessions are placed in projects by their repository. The band names it by its remote
(`github.com/owner/name`), the same on every device and in every worktree, and a session no band
named in one of that device's folders, as a Codex session, joins it. Otherwise a session that ran
on the proxy's machine (its transcript is here, or no band placed it) is placed by the nearest
`.git`, `.jj` or `.hg`, with worktrees (relative ones, and those of a bare repository) under their
main repository, remembered once the folder is gone. A folder outside any repository is its own
project. A session its band placed, and a folder on another device, on Windows or on a share, is
never looked up: its project is the repository root its device named, else its folder's name. A
repository known by no remote on another device stays that device's own; one path on two devices is
told apart by the repository's remote, else the device's name. Codex counts only what goes
through the proxy, as Claude does, so Codex should be set up to use it (see the README).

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
- **The forecast** continues each pace for a week. Accounts are used in the order a pick takes them,
  the soonest reset first among those that can serve (something left of every window a request
  draws on: the week, the 5-hour window and the model's week); a week refills at its reset and each
  week after, a 5-hour window five hours after its first use. `empty_at` is when no account can
  serve, and `back_at` when one can again: a 5-hour window refilling while every week is used up
  does not count. `week_empty_at` is when the week runs out, the pooled figure (for a model's view
  the lesser figure it shows) first reaching nothing, and `week_back_at` when an account can serve
  again after that; a used-up 5-hour window can bring `empty_at` well before it, or without it.
  It is the pace continued, not a guess at the work ahead. A view with no account to forecast (no
  account the proxy holds has a reading of it) has none: no points ahead and no outage.
- **Lines are thinned** to 360 equal stretches, each keeping its first, lowest, highest and last
  point, so every rise and reset a chart can show stays; figures keep four places.

The document: `range`, `from` (the chart's start), `to` (now), `until` (the forecast's end) and
`providers`, each `{provider, views}`, its week first and then each model's.
A view has `kind`, `since`, `left`, `capacity`, `pooled` (`[t, left, capacity]`, a step to the
next), `unread` (`{from, to, read, of}`: how many of the counted accounts were read), `estimated`,
`accounts`, `forecast` (the ids each forecast point lists) and `paces`. An account has `id`,
`label`, `plan`, `counted` (false without a reading of the window), `removed` and `until` (its last
line), `left`, `reset_at`, `points` (`[t, left]`) and `marks` (`{t, mark, before, after}`). A pace
has `pace`, `burn` (per hour), `empty_at`, `back_at`, `week_empty_at`, `week_back_at` and `points`
(`[t, left, then each forecast account's left]`). Times are unix milliseconds.

### The pool

`quota-pool` asks `GET /v0/resource/plugins/quota-pilot/pool?model=<id>&model=<id>&floor=<percent>`
with `Authorization: Bearer <client key>`, under the band's key rule (401 otherwise). `floor` is
given at most once, as digits with an optional fraction, at most 100, and only with a `model`;
anything else answers 400. The command is transport only; `quota-pool --help` defines its options,
environment and exit codes. Why a client key, and why a read may poll:
[ADR-0011](adr/0011-an-agent-reads-the-pool-with-a-client-key.md).

Each call first reads, within 10 seconds, the accounts not read within twice `idle_poll_minutes`
and those holding a weekly window whose reset has passed, at most once a minute whoever asks; the
poll loop pauses while the proxy is idle, and a `/pool` call is not activity. Concurrent callers
wait for that read; the provider-read budget does not bound the whole HTTP response. Then it reads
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
  plan, `disabled`, `same_as` (another credential signed in to the same provider account), `rest`,
  `registered_models`, `read_failure` (the last quota read's failure), Codex `credits`, `absent`
  windows and `windows` (`kind`, `left`, `reset_at`, `read_at`, `stale`). A credential
  quota-pilot does not read has its id, provider, model count and `disabled` only.
- `models`: per model asked, the `providers` whose accounts registered it, `verdict`,
  `unmeasured_because`, `accounts` (those that count), `read`, `at_or_above_floor`,
  `best_weekly_left`, and `rows`, one per account of those providers.

Who serves a model is the registry's answer: the asked name without a context or thinking suffix,
matched exactly, with no credential prefix or OAuth alias resolved. The picture is complete only
when the list read and was not empty, `host.auth.models` answered, it holds every listed account,
and every enabled listed account has a model; otherwise every model is `unmeasured` with
`inventory` or `registry`, and has no rows. A row does not count when its account is disabled
(`why_not: disabled`), has not registered the name (`not_registered`), or is a second sign-in to
a provider account already counted (`same_account`, with `counted_under`). Counting rows come
first, each part in the order a pick ranks them; `tier`, `blocked`, `resting`, `back_at` and
`reason` are that ranking's estimate and enter no verdict.

An account's weekly figure is the least of the all-models week and, on Claude, the model's own
week when the provider's accounts hold one, as the pick judges it. It is read only when each window
it takes is fresh: younger than `stale_after_seconds`, with no reset passed. A fresh 0 is read as
0. An account with only response-header readings is not read, for a model whose own week another
account holds, until its first full reading. All sign-ins the plugin holds to one provider account
contribute their held windows to the [window rules](#reading-quota), including disabled sign-ins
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

A Codex account's `credits` come from the `credits` object of its usage answer: `unlimited` when it
says so; `some` with the balance when the balance is above 0 and `has_credits` is not false; `none`
when the balance is 0, `unlimited` is false and `has_credits` is not true; else `unknown`. A
reading without the object makes it `unknown`; a failed read keeps the last one. They live in
memory only, never in `state.json`, so after a restart they are `unknown` until the next reading.

### Files

All under `~/.cache/cliproxy-kit/` of the user the proxy runs as, mode 0600, so one proxy per user:

| File | What |
| --- | --- |
| `state.json` | bindings, routes, sessions, the last quota readings, and the client keys the proxy accepted (as hashes) |
| `usage/` | the request log (`YYYY-MM.jsonl`) and what is known of each session (`sessions.json`) |

Nothing else reads them: the band, Codex hooks and `quota-pool` ask the proxy over the network, so
the proxy can run in a container or on a server that runs no client. A container needs a volume for
this folder, or a restart loses the log and the state.

### Management routes and the page

Under `/v0/management/quota-pilot/`, behind the management key: `snapshot`, `timeline` (with
`range`, `7d`, `14d` or `38d`: [quota left over time](#quota-left-over-time)), `usage` and
`usage/session` (each with `tz`, the page's time zone; `usage/session` also answers `events`, the
session's failed attempts, retries and moves in the range, each `{t, event, account, label, to,
to_label, model, cause, status, wait_ms, try, since_first_ms, ok, answered, move, why}` with `event`
one of `failed`, `retry` and `move`, and `why` a move's cause), and `POST refresh`, which answers
`{read, failed: [{account, label, failure, status}], complete}`. The snapshot gives each account's
last read failure (`read_failure`, `read_status`) and the plugin's own last error with its time
(`last_error`, `last_error_at`); what failed clears its error once it works again (a read of the
host's account list or registry, the state file's write, the usage log's read or write, a clear of
an account's cooldown), and a quota read of one account fails on that account alone, not as the
plugin's error. Four resources, which CLIProxyAPI serves without authentication under
`/v0/resource/plugins/quota-pilot/`: `ui`, the page (it carries no data and asks the management
routes for everything); `band`, the snapshot for the band; `codex`, the notices for Codex hooks; and
`pool`, the [pool document](#the-pool) for agents. Any other path answers 404 with no data.

`band`, `codex` and `pool` need a client key the proxy accepted for a request in the last week: a
usage record names the key the proxy let in, and the plugin keeps its SHA-256, never the key. A
proxy without `api-keys` lets every client in, and so every band, until a request with a key shows
it asks for keys; one without a key sent before that, answered late, does not open it again. The
band's snapshot carries opaque account ids and no emails or paths. A session belongs to the key
whose request it first served, for as long as an account or a route the user chose for it lasts:
only that key's band sees it, switches it and names it, and only that key's Codex hook hears of it;
anyone may name a session the proxy has not seen.

Per-model fallback aggregates (`providers.*.fallbacks`: source, target and session count) are
management-only. `BuildForBand` removes them for every client key, including a session's owner;
the owner's own session route stays visible. Shared quota does not grant access to other clients'
model-specific activity.

## The page

One HTML file, built from `ui/` with the panel's own styles and components (MIT, see
`ui/LICENSE.panel`), embedded in the plugin. The panel lists it under Plugins and shows it in a
frame; only the panel's origin may frame it (`frame-ancestors 'self'`). It uses the management
key the panel saved when "remember password" was ticked, else one typed into the page and kept for
the tab; a refused key is not retried, since five wrong keys ban the address for 30 minutes. It
follows the panel's theme, language and width.

Its Forecast view draws `timeline` each minute, a card per provider and a chip per view: the pooled
line, then the chosen pace's forecast dashed, on an axis of every account full, half of it and
nothing, with a point where no account can serve (`empty_at`) and one line of words, called the
week running out when `empty_at` is `week_empty_at`. The words go to the place nearest the point
that crosses neither line nor any point, right of now by preference. A place across now (now's
line breaks around the words) wins when it is more than 40 px nearer the point than the nearest
clear place right of now; one over the past only when nothing else is clear. One line beside the
headline gives the pace's burn
and when the week runs out (`week_empty_at`) or that it lasts. Picking the point where no account
can serve, or where the week runs out, tells when one can again (`back_at`, `week_back_at`). A
**Details** switch on each card, off at first and kept in the browser like the page's other choices,
adds each account's thin line, every account full, resets in place and limit changes, and draws the
pooled line faded and dashed where some account was not read and dotted where it is estimated, with
a legend of only what is drawn; those fainter lines break around the words. A search keeps only the
accounts it matches, in the list and, with Details on, as stronger lines. The chart is one keyboard
stop (a slider): the arrow keys step a reading, Page Up and Page Down a day, Home and End the ends;
a point picked stays on its time as the chart refreshes. The pace opens on 24 hours and the range
on 7 days, for each opening of the page. The Ledger reads the same
document for a line under each provider, when its week runs out at the 24-hour pace
(`week_empty_at`) or that it lasts the week, which opens the Forecast view.

### Stand-in screenshots

The README's Forecast pictures come from fictional stand-in data, never a real log. To shoot them
again, from the repository's root:

1. `bun run build` in `ui/`, which writes `plugin/page/index.html`.
2. `STANDIN_OUT=$(mktemp -d) go test -run TestStandIn .` in `plugin/` (skipped without
   `STANDIN_OUT`): the plugin's own code reads an invented log, every time in it set from now, and
   writes the timeline at each range and a snapshot there. Grep that folder for any identity that is
   not `@example.com` before going on.
3. `STANDIN_OUT=<that folder> bun scripts/dev/serve-standin.ts` serves the page and that data.
4. Open it in a browser at 1100x1096 CSS px, device scale 2 and a dark colour scheme, with
   `localStorage` `quota-pilot.uiState` set to `{"view":"forecast","tab":"claude"}` and
   `cli-proxy-language` to `{"state":{"language":"en"}}` (or `zh-TW`), and any key in
   `sessionStorage` `quota-pilot.managementKey`; reload, and shoot the viewport into
   `docs/images/forecast.png` (or `docs/images/zh-TW/forecast.png`).

## quota-band

The band draws above the Claude Code prompt, in a terminal and in the desktop app. What it shows is
decided once (`view.ts`: the facts, and the one row above the band) and drawn per surface: in
character cells in a terminal (`terminal.tsx`), and as cards in the desktop app (`desktop.tsx`),
whose font is proportional, whose widths are CSS lengths and whose colours follow its light or dark
theme. Both show cards while Claude waits and one line while it works (also when another mod draws
above the prompt), and the row says one thing at a time. Questions and actions still running or
on their way come first. Completed notices yield immediately to read errors, waiting or running
retries, the plugin's warnings, the hang watch and a cold next turn. A switch, route or back that
worked says so for 5 s after its acknowledgement is processed and goes by itself; other completed
notices wait for `ok` below warnings. Reloading the band restores a stored matching notice's
expiry redraw, keeping its original deadline. Switch now's refused notice also starts at processing time.
Only Switch now's refusal and no-answer notices stay above a waiting retry for their 10 s.
`ok` on a note dismisses that note alone; the current fallback's dismissal survives later move
and stayed-note dismissals, including while `/model` suspends the route, while the eight most
recent other keys are kept. The waiting
rows carry `switch to k•••` (Switch now, in [When an account fails](#when-an-account-fails)).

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

The quota pane lists each account's windows, a row per kind any account of the provider reports
or says it lacks. Each account's row keeps its meter space and says `no such limit` for a limit
its plan lacks, or `not reported yet` for a window it has not reported. On a direct login the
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
`no answer within 3s`. If a model-list read gives up, the band keeps its last list; without one the
switch menu offers accounts only. The next read goes on as usual. A command-bearing request holds
the outbox until its HTTP call actually answers or fails, even after the deadline; reads without
commands continue meanwhile. When that call ends without a snapshot (it failed, or met no
quota-pilot), the command goes back to the outbox for the next read while its minute lasts; the
plugin acknowledges by `command_id`, so one sent twice is applied once. A Switch now press keeps
its own 5 s wait and is not sent again.
At most three HTTP calls per URL remain open, including command-bearing calls. When all three are unanswered, refreshes
report the same deadline error without another fetch; a completed or failed call frees its slot
for the next refresh. One or two unanswered calls do not hold up a newer read.
Switch now captures the live cancellation generation before any enqueue read. Both enqueue and
dequeue require that generation unchanged, and dequeue requires the live token to name the press
within its 5 s wait; dispatch state snapshots cannot revive a cancelled press. Keep waiting,
acknowledgement, timeout, content, a step or turn ending, and clear or resume invalidate earlier
enqueue work. A module reload clears a sending press because its live token and timeout are gone;
its pending command still settles from the proxy's acknowledgement, without stopping a turn.
Drawing, opening the confirmation, enqueueing and dequeueing share `pressFor`'s waiting eligibility:
the same main step must still have a retry or hang row without content since its failure, the
session's generation and takeover must still match, and no read error or newer elsewhere pick
may make the move unsafe. Action decisions read the module's current session, snapshot, error
and live-step facts; the atoms mirror them for drawing. An expired control or queued press is
dropped silently.
The switch list leaves out accounts that cannot serve the session's model (the snapshot's `blocked`)
and second credentials of an account; the Accounts tile's `next up` follows the same rule, and
both give an account's use of the weekly window that limits the session's model. Before the proxy
has seen the session, `next up` is the first ready account by the plain week. When no account is
ready, an enabled alternative with a known reset still counts down even if it is `blocked`.
A blocked account recovers at the latest of `back_at` and all exhausted windows that apply to the
session's model: `5h`, `7d`, and its own `7d_opus`, `7d_sonnet` or `7d_fable`. Simultaneous limits
must all reset; another model's window does not hold it back. An account not blocked keeps its
`back_at` countdown. If any exhausted applicable window has no valid reset, that account has no
finite recovery countdown, even when `back_at` or another window has a known reset. The plugin
writes an unknown reset as Go's zero time (`0001-01-01T00:00:00Z`); the band reads it as no reset
where the snapshot enters it (`parseSnap`).

After a main reply, the band confirms its route with a fresh `/band` read before recording the
cache, waiting for it no longer than the read deadline. A failed read, one that gave up, or a
response without this session records an unknown route (`null`),
separately from a confirmed unrouted reply (`''`). The next cold-turn decision and keep-warm use
that record, so route creation, replacement and return during the reply do not invent a second
cold write. A clear or resume while confirmation is pending leaves the new conversation untouched.

A move is worded from the session's switch record (`last_switch`), which quota-pilot writes where
the main conversation's binding changes account and nowhere else: at the success elsewhere that
moves it, and when a switch of the user's is applied. Its `kind` and `cause` say why, only with
evidence: a failure of the account it left (`d••• hung for 2m 15s`, `d••• returned HTTP 529 twice`,
`d••• refused sign-in (HTTP 401)`, `d••• cannot serve opus-5-5`), a refusal while used up, an idle
move, an account removed or disabled, the user's own switch; with none seen, `the proxy left d•••
out; no failure recorded`. Never from the account's state now: a record of an older plugin, without
a kind, says `switched by you`, `moved while idle` or `reason not recorded`. The move row offers
`switch back` while the snapshot's `switch_back` names the account it left: quota-pilot says so per
model, each snapshot, only when that account is held, enabled, not used up for the model, and listed
by a pick for that model since its last failure (any failure, any model, as quota-pilot cannot
always tell which ones the proxy cools an account for). It never moves a session back by itself. A
row too wide for the band draws its short form (`↪ Switched d••• → k••• · d••• hung`); the Codex
notice says the same words (`mod/tests/moves.js` holds both sides' expected wording).

While a turn waits, the row says what is being tried. When the snapshot's `retry` names the session,
quota-pilot is waiting to try its account again (`! d••• returned HTTP 529 · retrying it in about
50s; k••• is next if needed`, or `waiting up to 75s for it` when the next try would come after the
give-up, so it never promises a retry it will not make) or a try runs (`! d••• hung for 2m 15s ·
retrying it, 40s so far`). The account after `next if needed` is the snapshot's `takeover`, the one
a pick would answer once the retries end; with none the row ends there, or says `no other account
has quota`. Without `retry`, a main step with no content for the hang watch's span reads `! no
answer for 45s`, adding `if it fails, a retry or another account takes over` while `takeover` names
one: it names no account, as the band cannot see where the request is. These rows show only while
the band's own main step has had no content (text, thinking, a tool call or its input) since the
first failure, or since it started for the hang watch; Claude Code's retry marker and the stream's
envelope do not count. Every content arrival is recorded on the band's clock, even before a failure
is known. `stepClock` adds local monotonic time elapsed since the latest host clock sample was
requested, including time spent awaiting its delivery, to that sample's host time.
Chunks call the host at most once a second. Content at or after the failure, shifted by the skew,
or after the band learned of it counts; the retry row and `switch to k•••` read that one answer
(`answeredSince`). They go at the first content, the step's end or a cancel. An applied Switch now
stops the turn only if its cancellation generation and waiting eligibility still hold at settlement.
`settlePress` matches the acknowledgement's command id to the live sending token before installing
the snapshot that changes the binding. Otherwise the press ends and the switch is told as a move,
with no abort. Once stopping, only a session change voids the press; the turn's own end settles it.
While `retry` names the session the band reads `/band` at the live rate, then as before, and counts
every live number on its own clock shifted by the snapshot's `generated_at`, so another device agrees with the
proxy. A retry that kept the session leaves a note for 15 minutes, `↪ Stayed on d••• after HTTP 529
· the retry 61s later worked; cache kept` (`cache kept` only when the retry read the cache); one
that ended in a move shows the move. An imminent move off a resting account or a binding whose retry
got no answer reads `! d••• got no answer · moves to k••• (3% used) on the next turn`, and a held
message counts that turn as cold. After a press of `switch to k•••` that stopped the turn, the move
reads `↪ Switched d••• → k••• · by you after waiting 2m 55s; send a message to go on` until a main
turn starts (the band keeps what it saw in its state, so a reload says the same); with nothing
stopped, without the tail. A refusal and no answer within the acknowledgement wait are told for a
while, after which the waiting row and its control come back. Of the proxy's alerts, a retry waiting
or running goes first, then the plugin's warnings, then the hang watch.
Every row's text and short form come from one table, `wording.ts`, checked against the same fixture.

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
- **Holding a message.** While holding runs, from `confirmColdAbove` tokens (0: any size) a message
  typed into a cold turn is dropped (Claude Code puts it back in the box) and the row asks; Enter
  again sends it. Never held: one with images (a plugin can resend text only), a command, one typed
  during a turn, and a cold turn already confirmed: Claude Code's own question on `/model`, or a
  move confirmed in the band. Holding turned off while a message is held, or while the hold is
  deciding, lets the message go and drops the question.
- **Moves.** A switch or route while the cache is warm asks first, from `confirmColdAbove` tokens
  whether holding runs or not (it follows a press), with what it costs, and can hand off first: the move then waits until the proxy has seen the new session, which it does after the
  note's turn (it refuses a command for a session it has not seen).
- **Handoff.** Claude writes a note over the conversation from its cache (`$.model.fork`), in fixed
  sections: goal, done, not done, changes, watch out, next step; or as the reader's own prompt in
  `<Claude Code's folder>/quota-band/handoff-prompt.md` says, read at each handoff, with the same
  context after it (the latest reply, a held message). The note is saved under
  `~/.cache/cliproxy-kit/handoff/` and read back, the conversation clears, and the new one starts
  from the note, sent at once with any held message after it (put in the prompt if that fails).
  Suggested at `handoffAt` percent of the context; `/handoff [message]` at any time.
- **Keeping warm.** While keeping warm runs and the session is idle, a fork shortly before the TTL
  ends (five minutes before, or a fifth of a shorter TTL) reads the cached prefix at the cache-read
  price, which keeps it for another TTL: up to `keepWarm` times (1 to 10) each idle stretch, only
  while the cache is still there, and not for a conversation under 20k tokens. A refresh checks
  again right before its fork, so one turned off meanwhile makes no call; one that finds another
  band action running tries again a few seconds later. Through the proxy it is a request of the same
  session.
- **Which runs.** Holding and keeping warm each run by the first rule that applies: never in a
  session whose launcher set `QUOTA_BAND_UNATTENDED` (any value but empty, `0`, `false`, `no`,
  `off`), since a held message there stalls whatever typed it; else this session's choice
  (`/hold-cold`, `/keep-warm`, or the pane's buttons: `on`, `off`, `default`); else the `/config`
  default (`holdColdDefault`, `keepWarmDefault`), off unless turned on. The size and the count only
  tune them. A session's choice lasts for the Claude Code window: the module keeps it, as the host
  wipes the band's state at every `session.end`, and mirrors it in `$.state` for drawing and across
  a reload; `/clear` and a handoff keep it, a resumed conversation or a new process starts from the
  defaults.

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

## Codex hooks

Codex shows no custom status line, so its quota comes through hooks (see the README). A
`SessionStart` hook and a `Stop` hook send the session's id to `/codex`, which answers in Codex's
hook output: at the start, a line on the account and how much of it is used (after the first turn
instead, when the start came before the key's first request); after a turn, a line only when
another account took the session, or a window of its account passed 80% or ran out.
Codex shows it as a notice, apart from the model's context. Without the hooks Codex shows nothing of
quota through the proxy: CLIProxyAPI does not pass on the rate-limit events its own footer reads.

## Upstream behaviour it relies on

Checked against CLIProxyAPI 8.0.69, the oldest supported being 8.0.66
([ADR-0010](adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)), and Claude Code 2.1.296;
the quota headers, the usage endpoint's `limits` and the profile's plan name against Claude Code
2.1.321:

- A scheduler plugin that handles a pick bypasses the native selector, session affinity included.
- Pick requests carry `canonical_session_id` (`claude:<session>`, with `:agent:<id>` for a
  subagent) and `parent_session_id`.
- Usage records arrive once per upstream attempt, failures included, with the rate-limit headers.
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
  refuse; a quota-pilot built against 8.0.16 declares 6 and loads on 8.0.69.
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
- Claude Code sends its session id in `X-Claude-Code-Session-Id`, and continues server-side message
  threads; an expired thread is answered `404 thread_not_found`, which CLIProxyAPI 8.0.14 and later
  pass through so Claude Code replays the conversation.

What CLIProxyAPI does around a failed attempt is pinned by the proxy contract test, which runs the
proxy's own account manager, API handlers and, in `plugin/contract_service_test.go`, its real
executors against a stub upstream, all in-process (`go test ./...` in `plugin/`; it passes on 8.0.66
and 8.0.69, and fails on 8.0.49 to 8.0.65, which end a request at a declined pick). A proxy update
that changes any of this fails that test:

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
  Without a decline the request moves to another account in the same round.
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
- A pick carries no request or trace id of the proxy's, only the client's own headers
  (`TestAPickCarriesNoRequestOrTraceID`), so a retry is scoped to the session's binding.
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
- From 8.0.68 a request continuing a Claude message thread is offered only the account that
  answered the message it continues. Through the built plugin (`plugin/hostcontract`): on the bound
  account it runs there; after the user's switch, and after the bound account's failure, it is
  answered `400 thread_unsupported_request` before any attempt, and the turn sent again without the
  thread goes to another account (`TestAContinuationOfAThreadOnTheBoundAccountRunsThere`,
  `TestAfterTheUsersSwitchAContinuationIsSentAgainWithoutItsThread`,
  `TestAfterTheBoundAccountFailsAContinuationIsSentAgainWithoutItsThread`).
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
- Plugin schema 10, from 8.0.49: a quota-pilot built against the newest proxy does not load on an
  older one, so updating takes the proxy first.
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

What Switch now relies on, checked against Claude Code 2.1.302 by `mod/tests/claude-check/run.sh`,
run by hand (a stub upstream on localhost and a throwaway config folder; no account is reached):
`$.turn.abort` closes the stalled request at once; the stopped turn's `turn.complete` reports
`aborted`; the next message's request carries the stopped turn's finished tool call and its result;
a background task started before the stop keeps running; and a message queued during the wait is
sent next, after the stop. A hook above the band may answer the abort itself or hold the turn's end
back, so the band takes only that end as proof the turn stopped.

## Limitations

- Rests and trials live in memory, like refusals: a proxy restart forgets them. An account that
  alternates failure and success never rests, as each success starts the count over.
- A failure's record that reaches quota-pilot later than the record wait after the next pick costs
  that failure its retry; the takeover boundary keeps the late record from starting one.
- Through a proxy Claude Code has no first-byte limit, so a retry that hangs too waits until the
  upstream ends it or Claude Code's request timeout (`API_TIMEOUT_MS`, 600 s); a cancel never
  counts against the account.
- Switch now applies the switch before it stops the turn: if the proxy picks the waiting request
  again in that moment, it goes to the new account too, and the next message may follow before it
  answered, so the cold write may happen twice.
- Crossing providers changes the model and rewrites the prompt cache; Claude Code does not know a
  non-Claude model's context size, so its auto-compact timing may be off.
- Remote Control, voice dictation and claude.ai connectors do not work through a proxy.
- The cache countdown, cold turns and keeping warm are estimates: the server's cache state cannot
  be observed, and a change Claude Code makes to its own prompt (`/reload-plugins`, another tool
  list) also starts the cache over.
- Prices are API list prices, for comparison: a subscription is not billed per token.
- Transcripts are read only on the machine that runs the proxy, as the same user as Claude Code.
  Elsewhere, and in a container, the band names a session, else its requests do; without the band a
  session there keeps the title of its first request, and its project is its folder's.
- A client key removed from the proxy can read quota with `/band`, `/codex` and `/pool` for up to a
  week, Codex credit balances included.
- The pool takes who serves a model from the names the host's registry holds and resolves no
  credential prefix and no OAuth alias: a name the host accepts only that way is
  `name_not_registered`, and an alias that hides its model family is judged on the all-models week.
- An account that can never be read (an expired login) keeps a pool whose other accounts are under
  the floor at `unmeasured`, never `short`; an enabled account with no model registered keeps every
  answer `unmeasured` until it is disabled or given a model.
- A proxy in a container that clients reach directly sees no `X-Forwarded-For`, so their requests
  are not marked as from another device.
- The plugin is trusted in-process code: a crash takes the proxy down with it.
