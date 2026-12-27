# Read the management panel

[README](../README.md) · [繁體中文](panel.zh-TW.md)

[In the management panel](#in-the-management-panel) · [Serving accounts](#serving-accounts) · [Good to know](#good-to-know)

## In the management panel

Open **Quota Pilot** under **Plugins**. The page uses the panel's login when "remember password" is
ticked, else it asks for the management key once per tab. Its four views share the provider
filter, the search and the window you look at, and it opens as you left it.

- **Ledger** shows each account in routing order. Read percentages as used. For each limit
  the mean covers comparable readings only. Two sign-ins for one account or two readings of
  one shared limit count once. The count shows coverage. A missing reading stays unknown.
  Different plans stay separate. If you [switched an account off](configuration.md#accounts-in-use),
  the mean covers only the accounts in use, and the line beside it says how many that is. The
  account that is left out keeps its row and figures, set back, with "Not used for now" or the time
  it is back. A new account that waits and one that takes over for now say so too. **Choose
  accounts** beside the provider's name opens Settings, where you change it.
  Select a percentage for **Usage** or the weekly estimate
  for **Forecast**. The in-page Back button restores your selection and position.
  Claude's extra usage line shows its state before you pick a model, and its age when that is not
  the account's. The monthly limit, used amount and balance appear only when reported, in the
  reported currency. A last known reading may be stale. Claude may still charge after included
  quota runs out even with both permissions off. **Edit extra usage permissions** opens Settings.
  A weekly estimate can still show headroom after
  the 30-day limit runs out. A fresh zero on a shared limit rules
  that account out for switches and fallback offers. If every account
  the proxy offers is used up, a new session still gets the highest-ranked one, unless you
  [switched an account off](configuration.md#accounts-in-use): then the request stops and says why.
  Only a real week counts for `quota-pool`'s weekly verdict; its schema 2 judges any window by name.
  Each meter shows when its limit resets and the reading's age, with a status only when the
  reading is stale, confirming or unconfirmed. A `~` marks stale figures and totals that
  include them. After an idle spell, **Confirming** can appear
  beside a `~` while the Ledger checks a drop in usage. The countdown shows the longest
  the old figure can stay in force. A limit missing or invalid in a usage answer turns stale
  immediately, and the valid ones beside it stay current. A network or HTTP error leaves all
  to age.
  Codex credits appear beside the plan with their own update time. Both meters and credits
  show whole hours after an hour and whole days after 24 hours. See
  [quota readings](architecture.md#reading-quota) for missing limits and reset times.
- **Likely next:** choose a model above the Ledger to see which account a new session would likely
  get and why, against the account ranked after it. Choose a session in use as well to see what its
  next request would meet, with its bound account and the one that would take over. A turn its
  route cannot run is shown as stopped, with what clears it. The accounts
  follow that order. Open **Why this account?** for the deciding comparison.
  Before starting, choose a model in the Ledger. This sends no model request.
  When all accounts rest, the warning gives the earliest reliable retry time and says
  starting now may still use a resting account. A rate limit alone tells you nothing
  about remaining quota.
- **Usage** separates current readings from dated proxy activity. Pick a provider or
  account and a window. Project shares use one account's limit as their unit, so a sum
  over accounts or weeks can exceed 100%. The 5-hour breakdown covers the current run.
  Weekly and model-week breakdowns also offer the last 7 or 30 days in your time zone.
  A 30-day **limit** without history still shows attempts, replies and tokens. Choosing
  30 **days** changes the activity period. Open Details for partial coverage and exclusions.
  Reasoning is part of output. Tool tokens add no attempt. Tokenless failures still count.
- **Across providers** shows each session's legs in time order. A return to the first
  provider starts another leg. Compare the actual model with any different request and
  see who chose the switch when known. A provider filter keeps all legs of matching
  sessions. Select the title to inspect its replies and failures. Quota stays separate
  by provider. An unmeasured increase has no percentage.
- **Forecast** shows the mean remaining and the last observation for comparable accounts.
  The vertical scale counts full accounts. Choose 7, 14 or 38 days of history and a pace
  over 1, 3, 6 or 24 hours or 7 days. The dashed week ahead starts at the 24-hour pace.
  A point on the line says when no account can serve, which a used-up 5-hour window can bring before the week
  runs out; pick it to see when one can again. Pick any point, or step with the arrow keys, to see
  the accounts, resets and source behind it. **Details** on a card adds each account's line, every
  account full, resets in place, limit changes and the accounts' list, and fades the line where no
  reading came; the page remembers it. On Claude's card, switch between the shared week
  and model weeks. A model is constrained by the lower of the two remaining shares. Where the readings cannot carry a pace on, the card
  draws nothing ahead and says why instead of a date: an account on the proxy has no reading of
  the window or is measured on another window, the accounts are on different plans, a limit
  changed within the pace, or requests ran while the reading did not change.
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
- **Settings** shows the running five-hour floor and polling interval above the editor.
  Search the provider list by name. A usage-only product keeps the shared settings and your
  edits accessible. Select a model to compare the draft pick with the running pick.
  **Undo**, **Discard** and **Reset draft to defaults** affect only the draft.
  **Save** stays in view with the result, even at the end of a long form. Select a problem
  to focus its field. If a file edit conflicts, choose **Use saved value** or **Keep edit**
  for each difference and save again. The other views show what runs and a link back.
  After **Applied**, **Undo applied change** writes the previous policy with the same checks.
  [Recover a pending or rejected save](configuration.md#configuration).
- **Account order** shows the predicted rank beside each masked account. With **My own order**, a
  rank appears only where it differs from the account's place in the list. Select an active
  session to check whether its binding wins. Replace or remove a missing reference. A new
  sign-in needs a verified identity before it can inherit a place. The proxy can offer fewer
  accounts and a caller can have an extra usage rule. Only changed results get a second explanation.
- **Replacement models** shows the winning rule and each step's result. **Customize** copies the
  inherited order. **Never replace** blocks inheritance until you choose **Use inherited order**.
  Preview an example before applying it to your draft. Check which routes will end, pause or
  resume. **Review replacement rules** lists warnings by source and step.
- **Quota and waiting** shows the next checks, affected active sessions and a rest example.
  Enter a session length and optionally reserve tokens for the reply. An exact fit counts.
  Clear an override to inherit the model limit. A missing limit leaves fit unknown.
- **Remind below** appears under **Ask when used up** on proxies that support
  [low-quota reminders](configuration.md#low-quota-reminders). Switch back before saving
  to keep your threshold. Saving another mode clears it.
- **Claude extra usage** in Settings. After a successful Claude turn, use **Identify this client**
  in the band's **Switch account** or **Change model** menu, or run `quota-session identify --session claude:ID`.
  Select **Add rule**, choose the exact model and account and match **Verified client** to
  that reference. Get permission for possible charges from the account owner and everyone
  sharing the key. **Allow once** requires a [one-turn choice](clients.md#in-a-terminal).
  **Allow automatic preference** works independently. Both apply only to standard mode
  and start off. Changing the model, account or client resets both. If lookup fails, retry,
  disable a permission or remove a rule. [Rules](architecture.md#payer-rules) take effect
  after you save and the proxy accepts the change.
- **Local tools** (in Settings): setup examples to copy into your own clients, one client at a
  time under **On this device**. They come from choices in the page, which sends nothing and asks
  for no key or address. Each client says how to check the result and how to undo it.
  - **Claude Code:** the `/config` steps for the band's [two settings](configuration.md#band-settings),
    the prompt cache lifetime as an `env` fragment to merge into `settings.json` (in
    `CLAUDE_CONFIG_DIR`, or `~/.claude` by default), where your own handoff prompt goes, and which
    README sections say how to [connect](../README.md#quick-start) to the proxy or
    [go back](../README.md#update-and-uninstall) to a direct sign-in.
  - **quota-pool:** the install commands and the [query](clients.md#for-agents) for the models,
    floor and window you pick. An empty floor asks for no verdict and 0 is a floor. A missing or
    ambiguous limit gives no verdict. A window other than the week also requires Python 3.
  - **Codex:** the install and check commands, then what you pick: check a thread, watch it, switch
    its account or enable [the footer](clients.md#in-codexs-footer). See
    [`quota-session`](clients.md#in-a-terminal).
  - **Gemini:** the `GOOGLE_GEMINI_BASE_URL` and `GEMINI_API_KEY` lines for Gemini CLI's `.env`.
    Sign in with Google bypasses the proxy. **View Gemini usage** appears when a Gemini API
    sign-in is connected.

  **Reset draft to defaults** leaves these choices as they are.
- **Refresh:** checks enabled Claude and Codex accounts due for an update. It waits up to
  20 seconds for quota reads. A pick or `quota-pool` timing out first cannot cancel a shared
  request. The Ledger keeps the last valid reading and shows its age. After success or a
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

![Projects and sessions behind Claude's Fable week, one tagged with the device that ran it, with what Fable had used before its first reading](images/projects.png)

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
all users by workspace. Copy the full reference from a verified row and keep it private
because it identifies the same account across sign-ins.

## Good to know

- **A window that starts over** before its reset, as after a plan change, counts from then; the use
  before stays in the 7- and 30-day views.
- **A reset in place** can clear the proxy's cooldown once if quota remains before the scheduled
  reset. Usage polls or response headers must show both the high and a drop of more than
  five percentage points for the same account, limit and plan. The Ledger shows the wait.
  A matching reading by that method after a minute can confirm the drop early. Otherwise
  a qualifying drop settles after five minutes.
  [Cooldown rules](architecture.md#the-proxys-cooldown-after-a-reset-in-place)
  explain which reset times and readings count.
- **The forecast is the pace continued,** not a guess at your week: it spends first the account
  whose week resets soonest, refills only the 5-hour and weekly windows, and counts each
  account as 100%, so it makes none for accounts on different plans. A model's week counts the
  accounts the proxy serves that model with. Fable's week before its first reading
  is estimated from Fable requests and drawn dotted with **Details** on. See
  [quota left over time](architecture.md#quota-left-over-time).
- **Fast modes:** Codex's Fast (`service_tier = "fast"`) uses included limits 2.5 times as fast, and
  counts so. Claude Code's `/fast` is billed to usage credits, not plan limits, so it counts for
  nothing; through a proxy Claude Code offers it only with `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK=1`.
- **Several Codex accounts** take sessions the way Claude accounts do; moving to another provider is
  for Claude Code sessions only.
