# The Claude Code band

[README](../README.md) · [繁體中文](band.zh-TW.md)

[In Claude Code](#in-claude-code) · [When an account fails](#when-an-account-fails)

## In Claude Code

Cards while Claude waits, one line while it works:

| On the band | Means |
| --- | --- |
| **Account** | The account the proxy gave this session (`expected` before its first request), its plan and the model. |
| **5-hour**, **Weekly** | That account's use of each window, and when it resets. A plan without a 5-hour limit has no 5-hour tile; `quota` says which limits the plan lacks. The model's own weekly limit takes the Weekly tile, under its name, while it has less left than the week, unless shown separately. |
| **Weekly Fable** | On a proxied Claude account with no 5-hour limit: Fable's own weekly limit fills the freed place, whatever the session's model and whichever limit has less left. `no separate limit` when the account has none, so Fable draws on the week alone. |
| **Context** | How full the conversation is. |
| **Cache** | Time left before the prompt cache goes cold; once cold, what the next turn rewrites and costs. |
| **Accounts** | Every account's weekly use, and the one a switch or a new session gets next: never one that cannot serve this session's model, with the weekly limit that holds that model back, as the switch menu shows it. [Recovery countdown rules](architecture.md#quota-band). |
| **The row above** | One thing at a time: a question for you, what came of an action, or a warning (the proxy `retrying` your account or an account `resting`, no answer yet, why the next request cannot be served now, a cold next turn, a session moved, a context filling up). A command's `done` goes away by itself and never covers a warning. [Notice timing and dismissed notes](architecture.md#quota-band). |

![Weekly Fable on a Claude account with no five-hour limit](images/fable.png)

| Control | What it does |
| --- | --- |
| `switch` | Choose another account, or choose a provider and model. |
| `Prefer` | With a [manual payer rule](architecture.md#manual-extra-usage), prefer the named account for the next standard main turn only. Claude may charge for extra usage. Pressing sends no turn and moves no session. The choice expires in 10 minutes. |
| `Use <model>` / `Keep current model` | In the [question](#choosing-another-provider) when the requested model is used up: send future turns to that Codex model, or keep the current model for this episode. |
| `back` | End the current route between turns. If the requested model is still used up, a fallback on the same provider can start again automatically on the next main turn. |
| `hand off` | In the row when the context passes 60%, the next turn would start cold, or a move would. Claude writes a note (goal, done, not done, changes, watch out, next step, or [your own sections](configuration.md#your-own-handoff-note)), the conversation clears, and a new one starts from it. `/handoff [message]` does it any time, with the message after the note. |
| `quota` | Each account's 5-hour and weekly windows, with `no such limit` for limits the plan lacks, and the band's settings. `/quota` opens the same pane. A session signed in to Claude directly has `settings` in its place. |
| `more` / `less` | Cards or one line, until the turn changes (**Expand** / **Collapse** in the desktop app). |

**When Prefer appears.** With a manual rule active, look below the alert in the terminal or
desktop band. Only the verified owner sees the caller selector. If several callers used the
session, the band hides both the selector and the action. Every enabled Claude account must
have a fresh reading showing its included quota used up. Rules for the same account must cover every
model in the last standard main request, with verified extra usage left. A route,
alias or 1M variant cannot qualify. After changing models, send a turn on the new model first.
The band explains unavailable choices and shows the chosen account and time left while pending.
This line and its notices follow the process locale (English or Traditional Chinese). Apart from
the [low-quota reminder](#low-quota) and the [question before a switch](#choosing-another-provider),
the rest of the band stays in English.

**Before a cold turn.** The row says when the next turn would start cold, what it rewrites and what
that costs, with `hand off` and `ok`. After each reply the band confirms the route before recording
the cache, so an automatic fallback or return is not told as a cold turn because of an older quota
read.

### Low quota

The optional [reminder](configuration.md#low-quota-reminders) shows the limiting window,
remaining percentage and age of the reading. `ok` hides this warning on the band.
It sends no command. More urgent alerts take precedence. It follows the same locale as the
extra usage line.

### Choosing another provider

When the requested model runs out on every serving account, the band can ask about the
first eligible Codex model in your [replacement order](configuration.md#policy).
Check the provider and model before choosing.

1. **Use** sends future turns in this session to that model, including side requests such
   as titles and subagents. Codex receives the full history and tool data. The cache may
   need rebuilding. This press is the confirmation.
2. **Keep current model** declines for this episode. Polling and reopening the band
   leave that choice in place. An expired choice needs a fresh check.
3. `back` ends the route, even when provider changes are off.

An expired choice or an ended route stays with its cause until you press **OK**. A route
ends by itself when it stops qualifying: you changed the model, quota came back, or the
order changed. Your next turn then goes to the model you asked for. If the proxy cannot
verify that the conversation is yours, the band asks nothing: the row that says when the
model comes back adds that no switch is offered.

The band never holds or replays a turn. Quota Pilot estimates fit and cannot guarantee
that all tools will work.

The independent **Switch** menu works even with quota left or no order. It shows the
latest model in each recognized line, up to three per provider. The current destination
is disabled. A failed refresh keeps the last successful list. Only the menu asks again
for a warm cache at your `confirmColdAbove` threshold. With `hand off first`, the band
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
| A lost connection or a time-out | Retried once on the same account, at once | `! d••• lost its connection · retrying it, 3s so far · may try k••• next`, then `↪ Stayed on d••• after a lost connection · Retry succeeded; cache kept` |
| A hang | Retried once on the same account | `! no answer for 45s` while it hangs, then `! d••• hung for 2m 15s · retrying it, 40s so far · may try k••• next` |
| A failure with a status (HTTP 529, 503, a rate limit) | The proxy pauses the account. The session moves when another account answers | `↪ Switched d••• → k••• · d••• was busy` |
| A retry that fails too | The session moves if another account answers. After a retry with no answer, the move can happen on your next message | `↪ Switched d••• → k••• · d••• hung for 2m 15s; the retry got no answer`, with `switch back` once the proxy offers d••• again; or first `! d••• got no answer · moves to k••• (3% used) on the next turn` |
| An account keeps failing | It rests. Its sessions move on their next turn if the proxy offers a non-resting account that can serve the model. | `! d••• resting after 2 failures · moves to k••• (3% used) on the next turn`; the Account card reads `resting, back in 4m` |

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

In the desktop app the band draws cards in the app's own light or dark theme, with that account's
own quota (see [without the proxy](connections.md#with-and-without-the-band)):

<p align="center">
  <img src="images/desktop.png" width="720" alt="The band in the desktop app: the signed-in account and model, its 5-hour and weekly use, the context and the cache, as cards with ring gauges">
</p>

When the next request cannot be served as asked, the band, the Ledger and
[`quota-session`](clients.md#in-a-terminal) give the same reason, with when to try again or what has to
change. None of them says a request was held back: it still goes where the original order sends it.

| Reason | The band and `quota-session` |
| --- | --- |
| All accounts rest | `All accounts resting. Earliest retry 14:20. Starting now may still use a resting account.` |
| Accounts held for two or more causes | `No account free now: 1 resting, 1 on proxy cooldown, 1 used up. Earliest retry 14:20. Starting now may still use a resting account.` |
| Rate limit | `Rate limited. Earliest retry 14:20.` |
| Proxy cooldown | `Proxy cooldown. Earliest retry 14:20.` |
| No registration | `Model unavailable. Choose another model.` |
| Quota exhausted without a reset time | `Quota used up. Reset time unknown. Check again later.` |

A rate limit alone says nothing about remaining quota. Choose a model in the Ledger
before starting a conversation to check availability without sending a model request.
