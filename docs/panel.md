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
  next request would meet, with its bound account and the one that would take over. The accounts
  follow that order, each with why it ranks there. A Claude account adds its extra usage reading as
  a line of its own, with no amount. When extra usage is on, the Ledger explains both ways a
  payer rule can favor this account, automatically or through the verified session owner's
  [one-time choice on the band](architecture.md#manual-extra-usage). Claude may still charge
  for requests on this account once included quota runs out, even with both permissions off.
  Choosing a model in the Ledger reads the pick and changes nothing. When
  every account offered rests, it says right under the heading that the original order stands and
  may still pick a resting account; when the proxy holds back every account, it says about how long
  its cooldown lasts. A time to try again reads as a clock and about how long until then; a time it
  does not know is left out, with what can bring it.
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
- **Google products (usage only):** a sign-in of the Gemini API, Gemini Interactions, Vertex,
  AI Studio, Antigravity or Gemini Code Assist gets its own tab and a **Usage only** card: its
  sign-ins and projects (a project shared by several keys counts once), the requests and failures
  that went through the proxy in the last 7 days, and why Quota Pilot cannot yet check its quota,
  choose its account or change its model. The proxy keeps picking its sign-in. Usage shows its
  requests and tokens over 7 or 30 days and never a share of a limit; requests that skip the proxy
  are not counted. Nothing moves a session to or from a Google product: a replacement step there
  stops its list with the reason, Settings shows a rule kept for one as never run, and the band's
  route command and `quota-session` turn a Google session or destination away in words. A route
  to one that an earlier version saved is kept but not followed, and the band says so: press
  **back** in the band to clear it. See
  [providers whose quota is not read](architecture.md#providers-whose-quota-is-not-read).
- **Settings:** stage a draft of a provider's account order and of what replaces a model when it is
  used up, and compare the pick it gives with the one running now, from the plugin's own preview.
  Drag an item or use its arrow buttons; focus stays on the moved item and its new place is read
  out. Undo, Discard changes and Restore defaults act on the draft only. Nothing here is saved:
  the page holds the draft, marks the Settings tab while it differs and asks before you leave.
  A replacement list's steps on the same provider would run once the draft is in the policy
  file, and a model of another provider stays inactive in it, with the reason.
  **Across providers** chooses for every model whether the band keeps its `use <model>` alert and
  switch menu, the menu alone, or neither. **Quota and waiting** holds the
  timings every model shares (the 5-hour floor, reading interval, idle switches, retry and rests)
  and, apart from them, one model's context limit: each field gives its range, unit and effect
  now, a value the plugin turns away is named at its field, and the bar's
  **Go to the first of N problems** reaches the first from either section. An emptied field stays empty, never zero; an empty context
  limit uses the built-in size. Search settings from the page's search box. Settings opens from the Ledger's footer and from its
  likely pick; **Plugin settings** still opens the panel's own page, asking first while a
  draft is unsaved. The other views keep showing what runs. Settings only exports: it names the
  proxy's CLIProxyAPI version and says a guarded save is not verified there. **Export current
  settings (backup)** reads the plugin settings from the proxy's file and gives `policy` and the
  four fields as the host reports their values, without the draft, defaults or the proxy's other keys, or says
  there is no exact backup. **Export draft** gives the draft at `plugins.configs.quota-pilot.policy`
  with where to put it and how to check it took effect. Neither changes the proxy.
  **Download** saves the backup as `quota-pilot-backup.yaml`. Copy the draft separately.
- **Claude extra usage** in Settings. Search for `claude_extra_usage`, open the result and
  select **Add Claude extra usage rule**. Edit or remove existing
  [payer rules](architecture.md#payer-rules) under **Accounts and models**. Choose an exact Claude model,
  a verified account and one caller's selector. Check the selector in a session you control.
  A label or request time alone cannot identify the caller. Only enable a permission with
  authority for possible charges from the account owner and everyone sharing the key.
  **Switch by hand** and **Automatic preference** start off. Changing the model, account or
  selector turns both off. Both apply only in standard mode. Manual use also needs the session
  owner's **Prefer** choice for the next main turn. Compare the draft with the running policy.
  Exporting grants nothing. The plugin must load the reviewed file.
  If a selector is missing, verify the new one after an authenticated request and grant permission
  again. If Settings cannot read the selectors or accounts, the switches stay locked until a
  successful update. Edit a duplicate rule instead of adding it again. For an invalid mode,
  remove the rule or fix the YAML. If a backup fails on an unexpected field, correct or remove
  the named field in that rule in `config.yaml`.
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
  with Google goes to Google directly, Vertex AI is not verified through the proxy); and Usage,
  as its extension stays off while none is verified. Each client is set up on its own, and
  Restore defaults leaves these choices as they are.
- **Refresh:** checks enabled Claude and Codex accounts due for an update. It waits up to
  20 seconds for quota reads. A pick or `quota-pool` timing out first cannot cancel a shared
  request. The Ledger keeps the last valid reading and shows its age. After success or a
  rate limit, Refresh skips that read for one minute from the request start.
  Sign-ins to the same [verified seat](architecture.md#reading-quota) can share one
  request. For Codex, both workspace and user IDs must match. Refresh distinguishes a timeout
  checking sign-in details from a missing account list. If a shared read fails, Refresh lists
  the affected sign-ins and the reason. For a 401 or 403, check the one sign-in named in
  the message. Only its token was refused.
  The plugin [checks sign-ins separately](architecture.md#management-routes-and-the-page)
  until every refused sign-in still enabled has read usage successfully with its own token.
- **Failures and moves:** a session's detail lists its failed requests, retries and account moves,
  each with its time and model; a session whose every request failed still gets a row, `no
  successful request`.

![Projects and sessions behind Claude's Fable week, tagged by device and by what ran them, with what Fable had used before its first reading](images/projects.png)

## Serving accounts

From 0.5.0, use the management key to request a
[snapshot for one model](architecture.md#serving-accounts). To check Astra, send
`GET /v0/management/quota-pilot/snapshot?provider=codex&model=gpt-6.3-astra`.
Read `serving.accounts` for the count and `serving.health` for Astra's quota verdict.
Older builds can ignore the query parameters. A snapshot without `serving` gives no model verdict.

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
shows categories and when they were read (`read_at`, `stale`), never an amount. A preference requires
a payer rule (see [policy v1](configuration.md#policy-v1)). The reading stays in memory.

The same snapshot has a `preview`: which account a request for the model would get now, and why,
read from the decision the scheduler itself takes. Add `session=<Claude Code session id>` to see
that session's next request instead of a new session's. `outcome` says whether the pick keeps the
bound account, picks one or holds the request for a retry, and `rows` list every account in pick
order with a `reason_code` such as `used_up` or `ready`, the window it is about, when its reading
was taken (`read_at`) and the English `reason` older readers show. `offer` is `assumed`: the proxy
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
  accounts the proxy serves that model with. Fable's week before quota-pilot 0.2.3 recorded it
  is estimated from Fable requests and drawn dotted with **Details** on. See
  [quota left over time](architecture.md#quota-left-over-time).
- **Fast modes:** Codex's Fast (`service_tier = "fast"`) uses included limits 2.5 times as fast, and
  counts so. Claude Code's `/fast` is billed to usage credits, not plan limits, so it counts for
  nothing; through a proxy Claude Code offers it only with `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK=1`.
- **Several Codex accounts** take sessions the way Claude accounts do; moving to another provider is
  for Claude Code sessions only.
