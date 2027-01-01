# cliproxy-kit

A Claude Code and Codex kit around CLIProxyAPI: quota-pilot chooses which account serves each session's
requests and records where quota went; quota-band and the page show it.

[Architecture](docs/architecture.md) describes the current implementation, including scoped quota readings
and the Ledger. The terms below also cover the accepted
designs for [policy](docs/adr/0013-policy-in-the-plugin-settings.md),
[account recovery](docs/adr/0014-picks-without-a-resting-last-resort.md),
[replacement models](docs/adr/0015-ordered-replacements-and-confirmation.md),
[quota scopes](docs/adr/0016-quota-belongs-to-a-scope.md) and
[client companions](docs/adr/0017-client-companions-and-session-ownership.md).
The glossary includes planned behavior beyond the current implementation.

## Language

### Accounts and sessions

**Account**:
A provider sign-in the proxy uses to serve requests, with its own prompt caches. Several sign-ins
to the same provider identity count as one account, and accounts can share a quota scope.
_Avoid_: credential (in prose), auth, key

**Account reference**:
A stable, opaque name for a verified provider account across re-logins and loss of local state. It
is distinct from its display label and grants no permission.
_Avoid_: index, file name, label

**Serving account**:
An enabled account registered for a particular provider and model. It may be temporarily unable to
answer.
_Avoid_: offered account, ready account

**Offered account**:
An account the proxy includes in the candidates for this attempt.
_Avoid_: serving account, ready account

**Ready account**:
A serving account in the highest quota tier for the requested model, free of a rest or other
exclusion.
_Avoid_: all accounts, unused account

**Session**:
A client conversation the proxy can identify across requests by its session id, such as a Claude
Code conversation or Codex thread. Requests without that identity have no session controls.
_Avoid_: conversation (when the proxy's unit is meant), chat, thread (except the client's own term)

**Binding**:
The account chosen to serve a session's conversation thread.
_Avoid_: affinity, pin, assignment

**Bound account**:
The account a session's binding names.
_Avoid_: home account, original account, own account

**Pick**:
quota-pilot's choice of an account for one attempt, among the accounts the proxy offers.
_Avoid_: selection, routing decision

**Attempt**:
One try of a request on one account; a request may take several.
_Avoid_: call, retry (for the attempt itself)

### Failures

**Failure kind**:
Why an attempt failed, as quota-pilot tells it: request, model, hang, connection, timeout, overloaded,
server, rate, quota, sign-in or other.
_Avoid_: error type, cause code

**Hang**:
An attempt that had no response in its first 30 seconds and failed upstream after waiting 30 seconds
or more; a client's cancel is never one.
_Avoid_: stall, timeout (a timeout is a quick failure with a timeout status)

**Failure moment**:
An account's hangs, lost connections, timeouts and 529 or 5xx failures within ten seconds of the first
of them, counted as one; other failures never make one.
_Avoid_: incident, burst, failure event

**Rest**:
quota-pilot's pause of an account after two failure moments in the observation interval (15 minutes by
default) without a success between them, or one on trial. Under the
[current ranking](docs/architecture.md#when-an-account-fails),
new sessions avoid it and bound sessions move when a non-resting account can serve.
_Avoid_: cooldown (the proxy's), circuit breaker, ban, cooling

**Trial**:
The time after a rest until the account's next success, during which one failure moment rests it again,
for longer.
_Avoid_: probation, half-open

**Cooldown**:
CLIProxyAPI's own pause of one model on one account after a failure, during which the proxy does not
offer that account. quota-pilot clears it in one case only: after a confirmed reset in place.
_Avoid_: rest, hold (in prose)

**Refusal**:
A 429 from an account read as used up.
_Avoid_: rate limit (a 429 alone does not establish quota left or used up)

### Moving between accounts

**Retry**:
Another attempt of a request on its bound account. The proxy's request-retry round or Claude
Code's own retry can carry it during a [retry episode](docs/architecture.md#when-an-account-fails).
_Avoid_: request-retry, retry round, request round (the mechanisms, not the retry)

**Retry episode**:
The span after a bound account fails with no status (a lost connection, a hang, a timeout) during
which quota-pilot keeps that binding's requests on it for one retry starting within 10 seconds of
the failure's end. A policy can shorten that or turn the retry off.
_Avoid_: retry window, hold, cooldown

**Takeover account**:
The account a failover of a session would go to now, as far as the proxy's own listings show; none when
none is known. The band calls it `next`.
_Avoid_: fallback account

**Failover**:
A request served by another account after its bound account failed or was left out; its success moves
the session there.
_Avoid_: switch, fallback (a fallback runs another model)

**Fallback**:
An automatic route to another model under a fallback rule when every serving account has used up
the requested model's quota. A verified first main turn can use a same-provider
replacement before the session has an owner.
_Avoid_: failover (another account, same model), use (a user's choice)

**Move**:
A change of binding quota-pilot makes; quota-pilot never undoes one on its own, with one
exception: an extra-derived binding that lacks included quota for the request yields to an
offered account ready for it at a qualified main pick.
_Avoid_: switch, detour

**Switch**:
A change of binding the user chooses between turns from the band or `quota-session`.
_Avoid_: move, use

**Cold turn**:
A turn whose prompt cache on the account that serves it is gone, so the whole conversation is written
again.
_Avoid_: cache miss (in prose), cold start

### Quota

**Window**:
The span over which a provider meters a quota scope, identified by its duration and reset.
Examples include 5-hour, Weekly and a model's own week (Weekly Fable).
_Avoid_: bucket, period, week (unless weekly)

**Quota scope**:
The account, project or model group that shares a limit. Two accounts can share one scope.
_Avoid_: account (unless account-wide), provider total

**Reading**:
A window's used share or other quantity as the provider last reported it, with the time it was
read.
_Avoid_: poll, sample, estimate

**Reset in place**:
A window that starts over before its scheduled reset, even if the next reset moves later.
[Reading quota](docs/architecture.md#reading-quota) defines confirmation and when the proxy's
cooldown can be cleared.
_Avoid_: early reset, manual reset (in prose)

**Limit change**:
A drop within the same window that the [Forecast view](docs/architecture.md#quota-left-over-time)
attributes to a change in the limit, as when the account changes plans.
_Avoid_: plan change (one cause of it)

**Left**:
The part of a window not yet used. The Forecast view and the Ledger's runs-out line speak in left;
the Ledger's meters, the Usage view and the band speak in used.
_Avoid_: remaining (in prose), available

**Pace**:
How far back a burn rate is measured from now: 1, 3, 6 or 24 hours, or 7 days.
_Avoid_: window (a provider's), period

**Burn rate**:
What the pool used per hour at a pace, in parts of one account's window.
_Avoid_: velocity, consumption

**Runs out**:
When the forecast, a pace continued, leaves nothing in the selected pool window. The Forecast view
distinguishes the week running out from service stopping sooner because another window, such as
the 5-hour one, is used up.
_Avoid_: depleted, empty (in prose)

**Serves again**:
When an account can serve again after the pool stops serving or the selected window runs out. A
refill that leaves every account short of another window does not count.
_Avoid_: back (the end of a route), recovers

**Included allowance**:
The quota an account's plan includes, across the windows that apply to a model. A used-up week
stays used up whatever else the account can pay with.
_Avoid_: spending capacity

**Claude extra usage**:
Usage Claude meters apart from the included allowance, up to a limit the payer sets. Whether it
is on, how much of its limit is left and how old the reading is are separate facts, and a reading
of it permits nothing.
_Avoid_: Weekly Fable, Codex credits, refill

**Used up**:
A window with nothing left in its latest reading; freshness and reset rules live in
[Choosing an account](docs/architecture.md#choosing-an-account).
_Avoid_: exhausted (in prose), depleted

**Low**:
An account with too little quota left to rank as ready;
[Choosing an account](docs/architecture.md#choosing-an-account) defines the thresholds.
_Avoid_: nearly used up

**Label**:
An account's short public name (`k•••`).
_Avoid_: alias, masked email

**Pool**:
The accounts the proxy holds, taken together; [The pool](docs/architecture.md#the-pool) defines
which count for each model.
_Avoid_: route (a session's standing order), fleet

### Choosing what runs

**Policy**:
The proxy owner's versioned Quota Pilot preferences for picks, routes, readings and recovery.
_Avoid_: proxy Routing, client settings

**Account order**:
The policy's preference among equally ready accounts of one provider.
_Avoid_: priority tier, binding

**Payer rule**:
A policy row saying which account may pay with Claude extra usage, for which literal model in
standard mode and for which caller, named by its selector. Its manual and automatic permissions
are separate and off by default. A reading, a binding or a Switch grants none.
_Avoid_: spending capacity, payer (the person or organization charged)

**Qualified main pick**:
A pick joined, by the host's request id, to one standard-mode native main execution on the
session's canonical root, with the same caller scope, model and generation, whatever models that
execution names. A retry of the execution is one too. The extra usage preference places, rechecks
or withholds a binding only here.
_Avoid_: main turn (alone), next request

**Extra-derived binding**:
A binding the extra usage preference placed. It keeps that origin while the session stays on the
account, is rechecked at each qualified main pick, and is never saved.
_Avoid_: paid binding, extra binding

**Selector**:
A random local name for one verified caller, minted on its first authenticated request. A setting
names a caller by it; it holds nothing of a key, and a label is not one.
_Avoid_: label, key, caller scope

**Preview**:
The estimated pick or route for a named request and current inventory, with the reasons and any
missing facts.
_Avoid_: guaranteed next account, test request

### Running another model

**Requested model**:
The provider and model the client asks for.
_Avoid_: served model, actual model

**Served model**:
The provider and model that answered the request, where known.
_Avoid_: requested model, assumed model

**Path**:
One combination of client, requested model, served model and route under which a report counts
attempts.
_Avoid_: flow, pipeline, route (the route is one part of it)

**Leg**:
One path of a session that crossed providers, with when its first and last attempt ran. Each
attempt counts on one leg only.
_Avoid_: hop, segment, transfer

**Reasoning tokens**:
The part of an attempt's output the model spent reasoning, where its provider tells.
_Avoid_: thinking tokens (in prose), hidden tokens

**Tool tokens**:
Tokens a tool's own model ran within an attempt, reported beside that attempt. They count as tokens
and as no attempt.
_Avoid_: tool calls, tool input

**Rule revision**:
The effective replacement order and permissions for one matched source. An unrelated polling edit
leaves it unchanged.
_Avoid_: policy revision, file version

**Caller scope**:
An opaque host-provided namespace for a requesting principal. It can separate two callers using
the same thread string before either has received a successful response.
_Avoid_: owner, client key, thread ID

**Session owner**:
The principal established by a correlated successful request for the session. Private controls
require this association.
_Avoid_: first caller, header, device

**Existing manual route**:
A whole-session route the user chooses in the Claude Code band from the mapped question or
the independent, dynamic switch menu. Both include side requests and neither guarantees
translated context fit or tool continuity.
_Avoid_: general approval, automatic fallback

**Qualified stop**:
A planned terminal outcome for a new, unbound session when all otherwise viable accounts rest,
with a visible reason and retry time if known. [ADR-0014](docs/adr/0014-picks-without-a-resting-last-resort.md)
defines the proof required before enabling it.
_Avoid_: scheduler refusal, automatic retry

**Offer**:
A question for the verified Claude Code session owner about the first eligible mapped Codex
model at exhaustion. Use `<model>` starts a route for future turns. Keep `<model>` declines for this episode.
_Avoid_: fallback, reminder

**Reminder**:
An advisory for the session owner when the requested model still has included quota but every
eligible account is below the configured threshold. It grants no permission to send a request.
_Avoid_: offer, approval

**Route**:
A session's standing order to run another model than the one it asks for, kept by quota-pilot until it
ends.
_Avoid_: redirect, override

**Fallback rule**:
One source and its ordered list of targets in `policy.fallback_map`. An empty list
rules out replacements.
_Avoid_: mapping, chain of routes

**Use**:
The user's choice of a route for a particular session and scope, today from the band.
_Avoid_: route (as a verb), switch (a switch changes the account)

**Back**:
The [band control](docs/band.md#in-claude-code) that ends the current route between turns.
_Avoid_: return, unroute (in prose)

**Preflight**:
Read-only advice on starting a conversation with a model, including the earliest
reliable retry. It submits no model request and cannot block a client.

**Stop**:
Why a pick or route cannot proceed, or could not be checked. A local automatic step
marked `unserved` is skipped. An `unchecked` membership stops the walk.
_Avoid_: blocker, error

### Surfaces

**Ledger**:
The page's view of every account with its windows, its place in the order and its fallback rules.
_Avoid_: dashboard, accounts page

**Usage view**:
The page's view of where quota went, by project and session.
_Avoid_: report (the report is the data behind it), analytics

**Forecast view**:
The page's view of each provider's quota left over time, its burn rate and when it runs out.
_Avoid_: timeline (the data behind it), projection, chart

**Settings**:
The page's fourth tab for choosing which accounts are used and changing the policy, where every
change counts at once, and for viewing examples of settings users apply locally.
_Avoid_: Routing (the proxy's page), preferences tab

**Companion**:
A local client control for viewing one owned session or choosing its next account between turns,
such as [`quota-session`](docs/architecture.md#the-terminal-command) in a terminal. New route
controls remain deferred.
_Avoid_: band (Claude Code's display), agent

**Band**:
quota-band's rows above the Claude Code prompt: one row of words over a row of tiles.
_Avoid_: status bar, banner

**Tile**:
One box of the band: Account, a window, Context, Cache or Accounts.
_Avoid_: card (the desktop app's drawing of a tile), widget

**Pane**:
The band's list of accounts, [windows in the band snapshot](docs/architecture.md#reading-quota),
fallback rules and settings, opened with `quota`.
_Avoid_: panel (the panel is CLIProxyAPI's), sidebar

**Notice**:
What came of the user's own press; [quota-band](docs/architecture.md#quota-band) defines its lifetime
and priority.
_Avoid_: toast, alert

**Alert**:
A row that says something is wrong or about to change; it stays while that is true.
_Avoid_: warning (in prose), notice

**Note**:
A row that tells what quota-pilot did; the user dismisses it.
_Avoid_: notice, log

### Words in zh-TW

When writing or revising zh-TW text, including the page's locale and `README.zh-TW.md`, use one
word per thing:

| English | zh-TW | Not |
| --- | --- | --- |
| plugin | 外掛 | 插件 |
| session | 對話 | session、工作階段 |
| band | 額度列 | 狀態列 (Codex's status line) |
| quota | 額度 | 配額 |
| account | 帳號 | 憑證 |
| window (of quota) | 時段 | 視窗 |
| left (of quota) | 剩餘 | 剩下、可用 |
| pace | 速度 | 步調 |
| runs out | 用完 | 耗盡 |
| context | 上下文 | context |
| reset (of quota) | 重設 | 重置 |
| reading | 讀數 | 讀值 |
| Settings | 設定 | 配置 |
| provider | 供應商 | 服務商 |
| account order | 帳號順序 | 帳號優先級 |
| replacement model | 替代模型 | 備援模型、替換 |
| proxy | proxy | 代理伺服器 |
| client | 用戶端 | client |
| key | 金鑰 | key |
| route | 路線 | 路由 (the panel's own routing page) |
| rest | 暫停 | 冷卻 |
| cooldown | 冷卻 | 暫停 |

A name the panel itself shows is quoted as the panel shows it.
