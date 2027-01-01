# Read the management panel

[README](../README.md) · [繁體中文](panel.zh-TW.md)

[In the management panel](#in-the-management-panel) · [Serving accounts](#serving-accounts) · [Good to know](#good-to-know)

## In the management panel

Open **Quota Pilot** under **Plugins**. The page uses the panel's login when "remember password" is
ticked, else it asks for the management key once per tab. The page remembers the last view.
Ledger, Usage and Forecast share the provider filter. Usage and Forecast also share the
selected quota window. Switching views clears the search. From **All**, Usage opens on the first
provider without changing the saved filter. Select a provider explicitly to change it.

With no accounts, choose **Connect account** from Ledger, Usage or Forecast. A linked account
can still be waiting for its first reading. If a read fails, **Retry** keeps the tab and filters.
The last successful figures stay visible with a warning when available.

- **Ledger** lists accounts in the same order as **Settings**. Each percentage is the quota left. Tap **Total left**
  for the calculation. Signed-out accounts and accounts paused indefinitely keep their readings
  but are listed below the total as excluded. Each remaining account in use with that limit
  contributes 100% regardless of plan.
  Two sign-ins for the same account and two readings of a shared limit count once. Unread accounts
  are named separately. An account you [switch off](configuration.md#accounts-in-use) keeps its
  figures and leaves the total. If all accounts are off, there is no total.
  Green means at least 70% left, red means under 30%, and amber covers the rest. A grey family
  balance with diagonal stripes is blocked. If a model has 79% left but resets with the exhausted
  shared week, those 79 points expire unused. They count toward neither the total left nor usage.
  A balance that will still be there when the account returns stays in the total.
  Look for **Back** beside the limit that must reset before the account can serve again.
  On a phone, each limit gets a line. On a larger screen the same limits line up across providers.
  Press the account's status, or its name when there is no status, to open its menu in **Settings**.
  Select a percentage for **Usage** or the weekly estimate
  for **Forecast**. The in-page Back button restores your selection and position.
  When Claude reports extra usage as enabled, Ledger shows the state beside the account's
  included quota. The monthly limit, amount spent and balance appear only when Claude reports
  them, in the reported currency. A last known reading may be stale. Claude may still charge after included
  quota runs out even with both permissions off. Manage permissions in **Settings** under **Extra usage**.
  A weekly estimate can still show headroom after
  the 30-day limit runs out. A fresh zero on a shared limit rules
  that account out for switches and fallback offers. If every account
  the proxy offers is used up, a new session still gets the highest-ranked one, unless you
  [switched an account off](configuration.md#accounts-in-use): then the request stops and says why.
  Only a real week counts for `quota-pool`'s weekly verdict; its schema 2 judges any window by name.
  Each meter shows its reset time. The header shows the total active sessions across accounts
  and the update time. A `~` marks a stale account reading. **Stale** beside a total means
  it includes such a reading. After an idle spell, **Reset estimated** can appear while Ledger
  checks a drop in usage. Its countdown shows how long the old figure can stay in force.
  A missing or invalid limit in a usage answer turns stale immediately. Valid limits stay
  current. A network or HTTP error leaves all readings to age.
  The account menu shows Codex credits and their update time. See
  [quota readings](architecture.md#reading-quota) for missing limits and reset times.
- **Which account will a new session use?** appears below the account order in **Settings**.
  Pick a model to see the likely account and why. Choose a running session to see which account
  would keep it or take over and what would stop the request. Expand **Account order and quotas**
  for the ranked accounts. **Edit replacements** opens the model's route.
  Checking the order sends no model request.
  When all accounts rest, the warning gives the earliest reliable retry time and says
  starting now may still use a resting account. A rate limit alone tells you nothing
  about remaining quota.
- **Usage** separates current readings from dated proxy activity. Pick a provider or
  account and a window. The cards show how much of the current limit you have used.
  A device shared by all sessions appears once beside the project. Long project names on desktop
  can use space from the bars without changing their relative scale. On phones, last activity
  appears below the quota share. Project shares use one account's limit as their unit, so a sum
  over accounts or weeks can exceed 100%. **Not attributed** counts increases in the log
  with no matching request. All rows share one bar scale.
  The 5-hour breakdown covers the current run.
  Weekly and model-week breakdowns also offer the last 7 or 30 days in your time zone.
  A 30-day **limit** without history still shows attempts, replies and tokens. Choosing
  30 **days** changes the activity period. Press the chart heading for request counts,
  tokens, cache and the calculation. Chart details explain partial coverage and exclusions.
  Reasoning is part of output. Tool tokens add no attempt. Tokenless failures still count.
- In **Usage**, select **All** to find **Across providers** when the report covers multiple
  providers. It shows each session's legs in time order. A return to the first
  provider starts another leg. Compare the actual model with any different request and
  see who chose the switch when known. A provider filter keeps all legs of matching
  sessions. Select the title to inspect its replies and failures. Quota stays separate
  by provider. An unmeasured increase has no percentage.
- **Forecast** shows when the current week may run out and when an account can return.
  Claude uses the total pace when the readings cover the same accounts. Codex uses each
  account's recent active pace in turn. A Claude model uses its own total pace. Its quota
  can run out before the shared week ends, never later. Without measured use in the
  selected period the model shows its history without a deadline. If there is no current
  quota reading, the chart still shows past readings.
  If the shared week limits a model, the amount left and the amount usable appear together.
  Press the balance for the calculation or open **Details** for individual rates and possible
  5-hour pauses grouped by date. Details also names accounts that can serve the model using
  only their shared weekly quota.
  The vertical scale counts full accounts. Use the buttons above the chart to choose 7, 14 or 38 days of history and a pace
  over 1, 3, 6 or 24 hours or 7 days. The dashed week ahead starts at the 24-hour pace.
  The dot marks when quota runs out. If the week lasts, it can mark an interruption or the
  end of temporary access instead.
  Pick any point, or step with the arrow keys, to see
  the accounts, resets and source behind it. **Details** on a card adds each account's line, every
  account full, resets in place, limit changes and the accounts' list, and fades the line where no
  reading came; the page remembers it. On Claude's card, switch between the shared week
  and model weeks. The lower of the shared and model-specific balances limits use on each account.
  Forecast names accounts it leaves out and continues with the others. A gap before the
  dashed line means an account may still serve, but Forecast can only estimate quota from
  the next scheduled return. If it cannot project any account, it keeps the history and explains why.
- **Google products** share a section in the Ledger. **View usage** opens the selected
  product's last seven days of attempts through this proxy, including failures. Switch to
  30 days or choose one sign-in. Multiple keys for a project count as one project.
  **Refresh** can check a licensed Antigravity Business project. Look for the bucket,
  time window, share or count left (or "Disabled by the provider"), read time and reset.
  Readings expire after five minutes. A bucket past its reset shows when it reset until the
  next **Refresh** reads it again. A project the provider doesn't report quota
  for says so on one line. Other Google sign-ins show usage only. No background Google checks run.
  CLIProxyAPI selects the account. No Google product can send or receive a replacement.
  See [Google products](architecture.md#google-products).
- **Settings** lists every Claude and Codex account with its limits and when they reset.
  If the initial settings or account read fails, press **Retry**. Routing and payment choices
  appear once both reads succeed. Each change takes effect immediately. A message explains
  the result. **Undo** (or Cmd+Z, Ctrl+Z) takes it back.
  - **Switch an account off** and it gets no request any more. The message offers to bring it back
    at its weekly reset. Its sessions move with their next message.
  - **Press an account** to use it first, use only it, or leave it out until its 5-hour or weekly
    reset or until you turn it on. An account you sign in later waits while another one is off.
  - **If all in use run out**, the others stay off, or take over until the reset. When nobody in use
    can serve, the page says so and offers the others.
  - Before a change that stops Claude or Codex, or starts paying, the page asks.
  - The search finds a setting and shows what it is set to now.
  - If a change is not saved, the page takes it back and says why. [More](configuration.md#configuration).
- **Account order** stands beside the provider's name: **Soonest weekly reset**, **Most quota left
  first** or **My own order**. Drag an account to move it, or use the arrow keys. Drag it below the
  last one to leave it out, or well above the first to use only that one. Dragging makes the order
  your own. An account that is gone from the proxy can be removed from the list.
- **When a model runs out** (in Settings) shows what comes instead, step by step, until it stops. A
  model of the same provider takes over by itself. Codex after Claude asks you first. A step that
  would be skipped now says why. Press a step to move or remove it, or drag it. The button at the end
  of the row adds one, and **Set up another model** starts a row of its own. **Switching to Codex**
  changes all of them at once: **Asks first**, **Only by hand** or **Off**.
  [More](configuration.md#replacement-models).
- **Extra usage** (in Settings) is off until you allow it. Switch it on, then choose one account, one
  model and when to pay: **Only when I press** for a [single message](clients.md#in-a-terminal), or
  **Automatically when used up**. The panel says who pays, for what, and whether it starts right
  now. Ask the account owner and everyone sharing the client key before you press **Allow paying**.
  **Stop paying** ends it. If no client is known yet, finish a turn in Claude Code first.
  [Rules](configuration.md#claude-extra-usage).
- **Other settings** (in Settings) says what each one does now. Press a row for its numbers and what
  they mean: when 5-hour quota is low, when an idle session changes accounts, accounts that keep
  failing, the [reminder](configuration.md#low-quota-reminders), how often quota is read and the
  context size of a model. The reminder needs **Asks first** under **Switching to Codex**.
  Turn on **Show emails in Ledger** to reveal addresses in Ledger and the model preview in this
  browser. This does not change the proxy's policy.
  **Manage plugins in the panel** opens the host's plugin manager.
- **Help** (at the top of Settings) explains the page, what happens when quota runs out, and how to
  set up the tools on your computer. You fill in the address and key yourself: the page sends
  nothing and asks for neither.
  - **Claude Code:** the `/config` steps for the band's [two settings](configuration.md#band-settings),
    the line for `~/.claude/settings.json` that keeps the prompt cache for one hour, and where your
    own handoff prompt goes.
  - **quota-pool:** the install command and a first [query](clients.md#for-agents).
  - **Codex:** how to install [`quota-session`](clients.md#in-a-terminal) and turn on
    [the footer](clients.md#in-codexs-footer), and how to take the footer away.
  - **Gemini:** the `GOOGLE_GEMINI_BASE_URL` and `GEMINI_API_KEY` lines for Gemini CLI's `.env`.
    Sign in with Google bypasses the proxy.
- **Refresh:** checks enabled Claude and Codex accounts due for an update. It waits up to
  20 seconds for quota reads. A pick or `quota-pool` timing out first cannot cancel a shared
  request. Ledger keeps the last valid reading. After success or a
  rate limit, Refresh skips that read for one minute from the request start.
  Sign-ins to the same [verified seat](architecture.md#reading-quota) can share one
  request. For Codex, both workspace and user IDs must match. Refresh distinguishes a timeout
  checking sign-in details from a missing account list. If a shared read fails, Refresh counts
  the readings left out of date, and the Ledger marks each affected sign-in with the reason. For
  a 401 or 403, check the one sign-in the Ledger marks. Only its token was refused.
  The plugin [checks sign-ins separately](architecture.md#management-routes-and-the-page)
  until every refused sign-in still enabled has read usage successfully with its own token.
- **Failures and moves:** a session's detail lists its failed requests, retries and account moves,
  each with its time and model; a session whose every request failed still gets a row,
  `No successful replies`.

![Claude weekly Fable usage by project and session, including last activity](images/projects.png)

## Serving accounts

Use the management key to request a
[snapshot for one model](architecture.md#serving-accounts). To check Astra, send
`GET /v0/management/quota-pilot/snapshot?provider=codex&model=gpt-6.3-astra`.
Read `serving.accounts` for the count and `serving.health` for Astra's quota verdict.

In `serving.rows`, an enabled Sol-only sign-in appears as `not_registered` and contributes
nothing to Astra's count or verdict. Its quota can still keep `providers.codex.health` at
`healthy` when `serving.health` is `exhausted`.
Duplicate sign-ins marked `same_account` point to the counted row in `counted_under`.
An incomplete list gives `unchecked`. The `serving.health` verdict covers account-wide limits and
Claude's weekly limit for the requested model. It excludes named Codex family limits.

Each Claude row that serves the model also has `extra_usage`: what the account's latest usage
reading says of Claude extra usage, kept apart from its included quota and its `health`.
`enabled` is `on`, `off` or `unknown`, and `left` is `some`, `none` or `unknown`. `reason_code`
says which: `extra_usage_some_left` (on, some of its limit left), `extra_usage_used_up` (on, its
limit used up), `extra_usage_left_unknown` (on, what is left not known), `extra_usage_off`,
`extra_usage_unverified` (the reading mentions extra usage in a form not proven),
`extra_usage_absent` (it does not mention it) or `extra_usage_unread` (no reading yet). The row
shows the state and age (`read_at`, `stale`). Its optional `amounts` gives `currency`,
`monthly_limit`, `used_credits` and `remaining`, in hundredths of the currency: divide by 100
for display. An [extra usage rule](configuration.md#claude-extra-usage) governs
preference separately. Amounts stay in memory and in the live page.

The same snapshot has a `preview`: which account a request for the model would get now, and why,
read from the decision the scheduler itself takes. Add `session=<Claude Code session id>` to see
that session's next request instead of a new session's. `outcome` says whether the pick keeps the
bound account, picks one or holds the request for a retry, or is `stop` when the session's route
cannot run the turn (see [stop reasons](architecture.md#stop-reasons)), and `rows` list every account in pick
order with a `reason_code` such as `used_up` or `ready`, the window it is about, when its reading
was taken (`read_at`) and the English `reason`. `offer` is `assumed`. The proxy
can still leave out an account that cools down, which only the real pick sees. A preview reads
nothing new and changes nothing, and never chooses an account for its Claude extra usage
(`extra_usage_permission: unavailable`): an extra usage rule can do so only at the real pick. With
or without one, a request placed on an account whose included quota is used up can still be served
there, and Claude may then charge its extra usage.

This view distinguishes known users in a Codex workspace. Sign-ins without a user claim
group by workspace alone and have no `account_reference`. The Ledger and `quota-pool` group
all users by workspace. To copy a verified account's reference, choose a model in the
**Settings** preview and expand **Account references**. Keep it private because it identifies
the same account across sign-ins.

## Good to know

- **A window that starts over** before its reset, as after a plan change, counts from then; the use
  before stays in the 7- and 30-day views.
- **A reset in place** can clear the proxy's cooldown once if quota remains before the scheduled
  reset. Usage polls or response headers must show both the high and a drop of more than
  five percentage points for the same account, limit and plan. For a drop within the same
  window the Ledger shows the wait. When the reset moves later and a new window begins,
  the Ledger shows the new quota immediately while the cooldown may still be in effect.
  A matching reading by that method after a minute can confirm the drop early. Otherwise
  a qualifying drop settles after five minutes.
  [Cooldown rules](architecture.md#the-proxys-cooldown-after-a-reset-in-place)
  explain which reset times and readings count.
- **Forecasts** respect each account's reset times, including across different plans. An indefinite
  pause leaves an account out. An account scheduled to return during the week can join once
  its pause ends and all blocking limits reset. Temporary access ends at its scheduled time.
  A model's week counts accounts that can serve it. An account without a separate model limit
  draws on its shared week alone. Fable's week before its first reading
  is estimated from Fable requests and drawn dotted with **Details** on. See
  [quota left over time](architecture.md#quota-left-over-time).
- **Fast modes:** Codex's Fast (`service_tier = "fast"`) uses included limits 2.5 times as fast, and
  counts so. Claude Code's `/fast` is billed to usage credits, not plan limits, so it counts for
  nothing; through a proxy Claude Code offers it only with `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK=1`.
- **Several Codex accounts** take sessions the way Claude accounts do; moving to another provider is
  for Claude Code sessions only.
