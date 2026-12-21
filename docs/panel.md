# Read the management panel

[README](../README.md) · [繁體中文](panel.zh-TW.md)

[In the management panel](#in-the-management-panel) · [Serving accounts](#serving-accounts) · [Good to know](#good-to-know)

## In the management panel

Open **quota-pilot** under **Plugins**. The page uses the panel's login when "remember password" is
ticked, else it asks for the management key once per tab. Its four views share the provider
filter, the search and the window you look at, and it opens as you left it.

- **Ledger:** every account in the order new sessions get them, each window, what limits it, and
  why its last quota read failed. Above them, each provider's accounts added up for each window,
  with a run-out time for each week the Forecast tracks at the last 24 hours' pace, or
  `Run-out unknown` where the readings cannot tell. Pick it to open the Forecast.
  The Ledger separates Codex's 30-day and model limits from the shared week.
  Usage and Forecast exclude those extra limits, so Forecast can show quota left after
  the 30-day limit runs out. A fresh zero on a shared limit rules
  that account out for switches and fallback offers. If every account
  the proxy offers is used up, a new session still gets the highest-ranked one.
  Only a real week counts for `quota-pool`'s weekly verdict; its schema 2 judges any window by name.
  Each meter shows the account or model family, duration, reading status and age. A `~` marks
  stale figures and totals that include them. After an idle spell, **Confirming** can appear
  beside a `~` while the Ledger checks a drop in usage. The countdown shows the longest
  the old figure can stay in force. An invalid or incomplete usage answer marks prior readings
  stale immediately. A network or HTTP error leaves them to age.
  Codex credits appear beside the plan with their own update time. Both meters and credits
  show whole hours after an hour and whole days after 24 hours. See
  [quota readings](architecture.md#reading-quota) for missing limits and reset times.
- **Likely pick:** choose a model above the Ledger to see which account a new session would likely
  get and why, against the account ranked after it. Choose a session in use as well to see what its
  next request would meet, with its bound account and the one that would take over. A turn its
  route cannot run is shown as stopped, with what clears it. The accounts
  follow that order. Each serving Claude account shows its extra usage state and reading age.
  When Claude supplies the amounts, the Ledger shows the monthly limit, used and remaining
  amounts in that currency. Claude may charge once included quota runs out, even with
  both payer permissions off.
  Before starting, choose a model in the Ledger. This sends no model request.
  When all accounts rest, the warning gives the earliest reliable retry time and says
  starting now may still use a resting account. A rate limit alone tells you nothing
  about remaining quota.
- **Usage:** cards for the 5-hour window, the week and Claude models' own weeks, added up as
  in the Ledger. Pick one to split it by project and session, over its current run or the last 7 or 30
  days, with tokens and the cache hit rate. **Weekly Fable** gives each share of Fable's own week.
  Point at a bar, or pick it, for its figures. Days follow your time zone.
  Reasoning tokens are part of output. Tool tokens add no extra attempt. Failures without tokens
  still count. A repository identified by its remote uses the remote name even in a hashed folder.
- **Across providers:** the switch above the chips lists the sessions that crossed providers, such
  as a Claude Code session you sent to Astra. Each way it was served shows when it began, what was
  asked for, the model that answered, its replies, failures and tokens; each reply counts once, on
  the provider that answered it. Tokens share one unit. Each provider's quota part stays in that
  provider's own unit and is never added to another's; one with no measured rise covering those
  replies shows as not known, not 0%. Picking a provider keeps the view and both sides of each
  session it took part in.
- **Forecast:** each provider's weekly quota left over the last 7, 14 or 38 days as one pooled line,
  then dashed a week ahead at the pace you pick (the last 1, 3, 6 or 24 hours, or 7 days; it opens
  on 24 hours), with how fast it goes and when the week runs out in one line above it. A point on
  the line says when no account can serve, which a used-up 5-hour window can bring before the week
  runs out; pick it to see when one can again. Pick any point, or step with the arrow keys, to see
  the accounts, resets and source behind it. **Details** on a card adds each account's line, every
  account full, resets in place, limit changes and the accounts' list, and fades the line where no
  reading came; the page remembers it. On Claude's card, switch between the shared week
  and individual model weeks, such as Fable's. Where the readings cannot carry a pace on, the card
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
  accounts and a caller can have a payer rule. Only changed results get a second explanation.
- **Replacement models** shows the winning rule and each step's result. **Customize** copies the
  inherited order. **Never replace** blocks inheritance until you choose **Use inherited order**.
  Preview an example before applying it to your draft. Check which routes will end, pause or
  resume. **Review replacement rules** lists warnings by source and step.
- **Quota and waiting** shows the next checks, affected active sessions and a rest example.
  Enter a conversation size and optionally reserve tokens for the reply. An exact fit counts.
  Clear an override to inherit the model limit. A missing limit leaves fit unknown.
- **Remind below** appears under **Ask when exhausted** on proxies that support
  [low-quota reminders](configuration.md#low-quota-reminders). Switch back before saving
  to keep your threshold. Saving another mode clears it.
- **Claude extra usage** in Settings. Search for `claude_extra_usage`, open the result and
  select **Add Claude extra usage rule**. Edit or remove existing
  [payer rules](architecture.md#payer-rules) under **Accounts and models**. Choose an exact Claude model,
  a verified account and one caller's selector. Check the selector in a session you control.
  A label or request time alone cannot identify the caller. Only enable a permission with
  authority for possible charges from the account owner and everyone sharing the key.
  **Switch by hand** and **Automatic preference** start off. Changing the model, account or
  selector turns both off. Both apply only in standard mode. Manual use also needs the session
  owner's **Prefer** choice for the next main turn. Compare the draft with the running policy.
  **Save** writes the rule. It takes effect only after a successful reload.
  If a selector is missing, verify the new one after an authenticated request and grant permission
  again. If Settings cannot read the selectors or accounts, the switches stay locked until a
  successful update. Edit a duplicate rule instead of adding it again. For an invalid mode,
  remove the rule or correct its fields in the file.
- **Local tools** (in Settings): setup examples to copy into your own clients, made from choices
  in the page, which sends nothing and asks for no key or address. For Claude Code, the
  `/config` steps for the band's [two settings](configuration.md#band-settings) under their own titles,
  the prompt cache lifetime as a separate `env` fragment for `~/.claude/settings.json`, where your
  own handoff prompt goes, and what changes through the proxy against a direct sign-in, each with
  how to undo it. For agents, the [`quota-pool`](clients.md#for-agents) call for the models, floor and window
  you pick: an empty floor asks for no verdict, 0 is a floor, and another window than the week adds
  why it needs `python3` and that an unsupported answer is never replaced by the weekly one. For
  Codex, [`quota-session`](clients.md#in-a-terminal)'s commands and, if you want it,
  [the footer's](clients.md#in-codexs-footer) steps. For Gemini CLI, the `GOOGLE_GEMINI_BASE_URL`
  and `GEMINI_API_KEY` lines in `.env` that send it
  through the proxy with an API key, and how to undo them; the paths with no setup here (Sign in
  with Google goes to Google directly, Vertex AI is not verified through the proxy); and a link to Gemini
  API usage when connected. Each client is set up on its own, and
  Reset draft to defaults leaves these choices as they are.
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
  each with its time and model; a session whose every request failed still gets a row, `no
  successful request`.

![Projects and sessions behind Claude's Fable week, tagged by device and by what ran them, with what Fable had used before its first reading](images/projects.png)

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
for display. A [payer rule](configuration.md#claude-extra-usage) governs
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
(`extra_usage_permission: unavailable`): a payer rule can do so only at the real pick. With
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
