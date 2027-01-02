# The Claude Code band

[README](../README.md) · [繁體中文](band.zh-TW.md)

[In Claude Code](#in-claude-code) · [When an account fails](#when-an-account-fails)

## In Claude Code

The band keeps its layout while Claude works. Choose **less** for the account and model on
the first line and the remaining quota below. Reset times appear when both fit. If the
session identifies an account that can take over, its name stays on the first line.
In a narrow terminal, controls can move to the second line and the previous turn’s details
may be shortened. With only one line available, the band shows the account, model,
limiting quota and controls.

Choose **more** (**Expand** on desktop) for context, cache lifetime and the weekly total.
**Quota** lists each account’s limits, reset times and the age of its oldest reading.

| On the band | Means |
| --- | --- |
| **Account** | The selected account, plan and model. Before the first turn, `expected` marks an estimate. Different serving and selected accounts appear as **Last** and **Next**. |
| **Limiting window** | The compact band keeps this reading even while busy. An extended limit such as 30-day gets its own card when it limits the model. Stale or incomplete readings are marked. Open **Quota** for details. |
| **5-hour**, **Weekly** | How much quota the account has left and when it resets. A plan without a 5-hour limit has no 5-hour tile. **Quota** lists missing limits. The model's own weekly limit takes the Weekly tile, under its name, while it has less left than the week, unless shown separately. |
| **Weekly Fable** | On a proxied Claude account with no 5-hour limit: Fable's own weekly limit fills the freed place, whatever the session's model and whichever limit has less left. `no separate limit` when the account has none, so Fable draws on the week alone. If the shared week is empty, Fable’s own balance is dimmed and the weekly limit is named. |
| **Context** | How full the conversation is. |
| **Cache** | Time left before the prompt cache goes cold; once cold, what the next turn rewrites and costs. |
| **Weekly total** | Each segment represents an independent weekly limit in use and contributes 100 percentage points. With four accounts at 64%, 0%, 26% and 0%, the total reads `90% / 400% left`. Without a figure the card shows a dash and why: `No accounts in use`, `no such limit` or `No reading yet`. With only some of the readings it says `incomplete`, or `partial` where a narrow terminal has no room for the word. With only some of the readings it says `incomplete`. Open **Quota** for each account’s windows. |
| **The rows above** | A warning stays in the first row while it holds. A question you opened, or an action still running or refused, shows under it. Without a warning, one row has the question, the result or a note (warnings and notes: the proxy `retrying` your account or an account `resting`, no answer yet, why the next request cannot be served now, a cold next turn, a session moved, a context filling up). A command's `done` goes away by itself and never covers a warning. [Notice timing and dismissed notes](architecture.md#quota-band). |

![Weekly Fable on a Claude account with no five-hour limit](images/fable.png)

| Control | What it does |
| --- | --- |
| **Switch** or **Change model** | Compare balances and reset times, then choose an account or a provider and model. |
| `Prefer` | With a [manual extra usage rule](architecture.md#manual-extra-usage), prefer the named account for the next standard main turn only. Claude may charge for extra usage. Pressing sends no turn and moves no session. The choice expires in 10 minutes. |
| `Use <model>` / `Keep <model>` | In the [question](#choosing-another-provider) when the requested model is used up: send future turns to that Codex model, or keep the current model for this episode. |
| `Back to <model>` or `Back` | End the current route between turns. If the requested model is still used up, a fallback on the same provider can start again automatically on the next main turn. |
| `hand off` | In the row when the context passes 60%, the next turn would start cold, or a move would. Claude writes a note (goal, done, not done, changes, watch out, next step, or [your own sections](configuration.md#your-own-handoff-note)), the conversation clears, and a new one starts from it. `/handoff [message]` does it any time, with the message after the note. It finishes even if the proxy stops answering. |
| `quota` | Each account’s windows, with `no such limit` for limits the plan lacks, and the band's settings. `/quota` opens the same pane. A session signed in to Claude directly has `settings` in its place. |
| `more` / `less` | Show or fold the cards until the next turn ends. Desktop starts folded below 54 columns and remembers **Expand** or **Collapse** across turns. |

**Identify this client.** After a successful Claude turn, open **Switch** or **Change
model** and choose **Identify this client**. It shows the reference that a rule for
[extra usage](configuration.md#claude-extra-usage) in the file names. This works before the first rule.
Shared sessions cannot identify a single owner.

**Prefer** appears between turns for a verified client with permission for every named model
on one account. The accounts serving the model must have used up their included quota.
The offer is conditional. The proxy checks the actual candidates and standard mode at selection.
Use **Cancel preference** while pending. A refused press says **Not applied** with the reason;
**Unconfirmed** means no matching receipt came back. The result also appears in
[`quota-session show` and `watch`](clients.md#in-a-terminal). **OK** hides it locally.
The band, its pane and its command descriptions follow the process locale in English,
Traditional Chinese, Simplified Chinese and Russian.

**Before a cold turn.** The row says when the next turn would start cold, what it rewrites and what
that costs, with `hand off` and `ok`. While a turn runs it stays away, unless you switch during it:
then the following turn starts cold. After each reply the band confirms the route before recording
the cache, so an automatic fallback or return is not told as a cold turn because of an older quota
read.

### Low quota

The optional [reminder](configuration.md#low-quota-reminders) shows the limiting window,
remaining percentage and age of the reading. `ok` hides this warning on the band.
It sends no command. More urgent alerts take precedence. It follows the process locale.

### Accounts you leave out

With an account [switched off](configuration.md#accounts-in-use), the band says so. It changes
nothing itself: that place is **Quota Pilot**, **Settings**.

| Where | What it says |
| --- | --- |
| **Weekly total** | `2 of 3 accounts in use`, or `Only a••• is used` |
| The row above, while this conversation is on an account you left out | `c••• · not used for now · Likely next a•••` |
| **Account**, and the switch menu, where it has no button unless it serves this model for the others | `not used for now, back 12/25 16:00`. A new account waits as `new, not used yet`. |
| `quota` | How many are in use beside the provider's name, and the same words first at each account left out. One that takes over for them says `taking over for now` and counts as in use; one that serves a single model for them still counts as left out. |
| The row above, when nothing is sent | [`Stopped: ...`](#when-an-account-fails) with the cause and the time |

`Your choice of accounts could not be read. Every account is used.` stays until the choice can be
read again. Any other warning comes before it. With no account left out, the band says none of this.

### Choosing another provider

When the requested model runs out on every serving account, the band can ask about the
first eligible Codex model in your [replacement order](configuration.md#policy).
The default choice keeps the current model. Resend any interrupted message after choosing.

1. **Use** sends future turns in this session to that model, including side requests such
   as titles and subagents. OpenAI receives future messages, full history and tool data. The cache may
   need rebuilding. This press is the confirmation.
2. `Keep <model>` declines for this episode. Polling and reopening the band
   leave that choice in place. An expired choice needs a fresh check.
3. **Back** ends the route, even when provider changes are off. The button names the original model when space permits.

An expired choice or an ended route stays with its cause until you press **OK**. A route
ends by itself when it stops qualifying: you changed the model, quota came back, or the
order changed. Your next turn then goes to the model you asked for. If the proxy cannot
verify that the session is yours, the band asks nothing: the row that says when the
model comes back adds that no switch is offered.

The band never holds or replays a turn. Quota Pilot estimates fit and cannot guarantee
that all tools will work.

The independent account and model menu works even with quota left or no order. It shows the
latest model in each recognized line, up to three per provider. The current destination
is disabled. A failed refresh keeps the last successful list. A manual switch to Codex always asks for confirmation. Cancel is selected first. A warm cache
at your `confirmColdAbove` threshold also triggers confirmation for an account change. With `hand off first`, the band
requests the route for the new session after the proxy sees it. Cancelling sends no turn.

## When an account fails

After a lost connection, time-out or hang without an HTTP status, Quota Pilot asks for one
immediate retry on the Claude Code session's own account to keep its prompt cache.
If the session moves, the band says why. An account that
keeps failing rests. The defaults need no setting. With the [optional policy](configuration.md#policy), `recovery`
shortens the retry or turns it off and changes how long rests last; an edit leaves a retry or a
rest already running as it was. The rules and every number are in
[docs/architecture.md](architecture.md#when-an-account-fails).

A Claude thread continuation can return an error before another account gets a chance to
answer. Claude Code can resend the turn without the thread. See the
[replay rules](architecture.md#when-an-account-fails) and
[retry behavior by proxy version](route-identity.md#support-floor-control).

| Situation | What happens | What the band shows |
| --- | --- | --- |
| A lost connection or timeout | One immediate retry on the same account | The cause, elapsed time and possible next account |
| A hang | One retry on the same account | Time without an answer |
| Service busy or rate limited | The proxy pauses the account | Cause and retry time when known |
| A failed retry | Another account may answer | The actual move and a return action when available |
| Repeated failures | The account rests | Rest and earliest retry time |

> [!NOTE]
> **If all accounts rest, a new session can still get a resting account.** On every client
> path, Quota Pilot ranks resting accounts behind any non-resting account that can serve
> the model. A rest alone does not mean quota is used up.
> See the [client checks](stop-proof.md).
>
> Quota Pilot does not request a same-account retry for Codex sessions, resting accounts,
> HTTP errors or sign-in, quota, model or request failures. The proxy or client may still retry.
> A failure with no status that ends within a second, as when this machine loses its network,
> does not count toward a rest. See [how the proxy and Claude Code retry](architecture.md#upstream-behaviour-it-relies-on).

The band follows Claude Code's light or dark theme. In the desktop app it draws cards, with that account's
own quota (see [without the proxy](connections.md#with-and-without-the-band)):

<p align="center">
  <img src="images/desktop.png" width="720" alt="Desktop preview of the band with the account and model, 5-hour and weekly balances, the context and the cache, as cards with ring gauges">
</p>

When the next request cannot be served as asked, the band, the
[model preview in Settings](panel.md#in-the-management-panel) and
[`quota-session`](clients.md#in-a-terminal) give the same reason, with when to try again or what has to
change. None of them says a request was held back: it still goes where the original order sends it.
Only when you [switched an account off](configuration.md#accounts-in-use) and no other may take the
request does it stop.

| Reason | The band and `quota-session` |
| --- | --- |
| All accounts rest | `All resting · may still start · Earliest retry 14:20` |
| Mixed causes | Counts by cause and the earliest retry when known |
| Rate limit | `Rate limited` |
| Proxy cooldown | `Proxy cooldown` |
| No registration | `Model unavailable · choose another` |
| Quota used up without a reset time | `Quota used up · Reset time unknown` |

When the request does stop, the line starts with `Stopped`, names the account and never says that
something may still start. `Change it in Quota Pilot, Settings` stands behind it where there is room.

| Why nothing is sent | The band and `quota-session` |
| --- | --- |
| The accounts in use are used up | `Stopped: a••• · Quota used up · Earliest retry 14:30` |
| Their sign-in no longer works | `Stopped: a••• · Signed out · Sign in again on the proxy` |
| They are on proxy cooldown, rate limited or disabled | `Stopped: a•••` with the words above, or `Check account settings` |
| Every account is off | `Stopped: All accounts are off · c••• back 12/25 16:00` |

A rate limit alone says nothing about remaining quota. Use the preview before starting a session.
