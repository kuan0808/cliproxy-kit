# Updates, removal and troubleshooting

[README](../README.md) · [繁體中文](maintenance.zh-TW.md)

[What it changes](#what-it-changes) · [Update and uninstall](#update-and-uninstall) · [Troubleshooting](#troubleshooting) · [Privacy and security](#privacy-and-security)

## What it changes

| Where | What | To undo |
| --- | --- | --- |
| CLIProxyAPI's `config.yaml` | `plugins:` turned on, the store, and quota-pilot's settings | Remove them. |
| `~/.cache/cliproxy-kit/` of the proxy's user | `state.json`, `usage/YYYY-MM.jsonl` and `usage/sessions.json` (mode 0600; client keys as hashes only) | Delete the folder. |
| `~/.claude/settings.json`, on each machine with Claude Code | The `env` keys of [step 3](../README.md#quick-start), and `cliproxy-kit` under `extraKnownMarketplaces` | Take `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, `ENABLE_TOOL_SEARCH` and `ENABLE_CLAUDEAI_MCP_SERVERS` out of `env`, and `cliproxy-kit` out of `extraKnownMarketplaces`. A `settings.json.bak-<time>` copy is the file before one run of the script: putting it back also undoes every later change. |
| Claude Code's plugins | The `cliproxy-kit` marketplace and `quota-band` | `claude plugin uninstall quota-band@cliproxy-kit`, then `claude plugin marketplace remove cliproxy-kit` |
| `~/.cache/cliproxy-kit/handoff/`, beside the band | The notes handoffs wrote | Delete the folder. |
| `~/.codex/config.toml` (optional) | The [Codex provider](connections.md), the hooks of quota-pilot 0.2.x, and the [footer's server](clients.md#in-codexs-footer) | Remove them; `setup remove --codex` removes the footer's server. |
| `~/.local/share/cliproxy-kit/quota-session/` (optional) | The [terminal command](clients.md#in-a-terminal): the version in use and the one before | `setup remove` |
| `~/.local/bin/quota-session` (optional) | A link to the command's version in use | `setup remove --link` |
| `~/.cache/cliproxy-kit/session-switched` (optional) | An empty file `quota-session switch` touches, so Codex's footer reads the session again | Delete the file. |
| `~/.local/bin/quota-pool` (optional) | The [agents' command](clients.md#for-agents) | Delete the file. |
| CLIProxyAPI's cooldown on an account, after a reset before its time | quota-pilot clears it once a reset in place is confirmed or settles on comparable readings | Nothing to undo: the proxy sets a new cooldown at the account's next refusal. |
| Your agents' skills folders (optional) | The `quota-pool` skill | `npx skills remove quota-pool -g` |

## Update and uninstall

- **Update:** the panel's Plugin Store offers new versions of quota-pilot, and the proxy runs the
  new one as soon as the store has installed it, with no restart. A library copied over the old one
  by hand, under the same name, runs only once the proxy restarts, interrupting every request in
  flight through it. The band updates with
  `claude plugin update quota-band@cliproxy-kit`, or by itself once auto-update is on for the
  marketplace under **Marketplaces** in `/plugin`; `/reload-plugins` loads it in a running session.
  From 0.1.19 to 0.1.20, updating the band is enough; the proxy plugin's behaviour is unchanged.
  `quota-pool` and its skill update when you run their two install lines again, and
  `quota-session` when you run [its install lines](clients.md#in-a-terminal) again.
- **From 0.4.1 to 0.5.0:** the legacy resolver stays active until you adopt a policy.
  1. Check which CLIProxyAPI runs: the panel shows it, while Homebrew lists every version
     installed. 8.0.66 or newer needs no update or restart; it is still the oldest supported.
     Then update quota-pilot from the panel's Plugin Store; the store loads it without a restart.
  2. Update the band: `claude plugin update quota-band@cliproxy-kit`, then `/reload-plugins`.
  3. Optional: run the two `quota-pool` install lines again, and install
     [`quota-session`](clients.md#in-a-terminal).
  - **New:** the page's **Settings** view previews a policy and exports it, with a backup of what
    the file holds; it saves nothing, as no CLIProxyAPI has yet shown a guarded save (Troubleshooting,
    `Export only`). Policy v1 adds account order and a replacement list per model. The Ledger gives
    the likely pick and why. `quota-pool --schema-version 2` and `--session`, `quota-session` and
    Codex's footer, and Gemini usage. [What runs where](architecture.md#what-this-release-runs-where)
    lists what is checked and what is not available yet: new cross-provider routes, reminders,
    stopping a new session when every account rests, and direct save.
  - **Claude extra usage:** draft [payer rules](architecture.md#payer-rules) in Settings.
    Both permissions default to off. A manual rule lets the verified session owner press
    **Prefer** on the band for one turn. Claude may charge after included quota runs out.
  - **Legacy routing:** keeping the four settings preserves the account order,
    fallbacks, panel fields, band alert, switch menu and Back. The panel's sidebar description
    names the fourth view. Usage shows a repository the band names by its remote under the
    remote's name, so a copy a tool keeps in a folder named by a hash shows as the repository.
  - **Reading and routing changes:** Ledger separates durations and reading states. Verified
    sign-ins can share a quota read. Usage counts attempts where served. Forecast withholds dates
    for incomparable readings. The plugin no longer reads local Claude Code transcripts;
    Usage lists a session that names no project under `No project`.
    Google products are usage only, even for previously saved routes.
  - **Why 0.5.0:** adopting policy v1 adds a condition. An automatic first-turn fallback within a
    provider then needs the caller scope the proxy derives from a client key: a request that names
    its session by the header alone, such as through a proxy that asks for no key, gets the model it
    asked for. The upgrade alone keeps the 0.4.1 behaviour.
  - **To undo after adoption**, restore the original flat settings from **Export current settings
    (backup)** and remove `policy` in the same edit; check, still on 0.5.0, that the snapshot's
    `policy.mode` is `legacy` with no `ignored_fields` and the panel lists the four fields. If neither format was present,
    expect `unconfigured` instead. Then
    install quota-pilot [0.4.1 from its release](https://github.com/kuan0808/cliproxy-kit/releases/tag/v0.4.1) as in the [Quick start](../README.md#quick-start)'s **Install by
    hand**, which restarts CLIProxyAPI and interrupts every request in flight. The 0.5.0 band,
    `quota-pool` and `quota-session` keep working with it (`quota-session` lists the accounts,
    without switch); `setup rollback` or `setup remove` undoes the terminal command. Usage history and ordinary saved bindings carry over both ways. A binding placed by
    the extra usage preference and an automatic v1 route live only in memory. A session 0.4.1 last saved stays
    `unattributed` to `quota-session` and `--session` after you update again: start a new session
    to read one.
  - **0.4.1 with only `policy` left in** ignores it and runs its defaults: no fallback, a 10-minute
    interval and a 25% floor. Make the same edit; 0.4.1 runs the four settings once the proxy
    reloads `config.yaml`. Do not keep both formats: the next update runs the policy and ignores
    the four settings.
- **0.4.1** restores device names in Usage when only MagicDNS knows them. Update quota-pilot in
  the Plugin Store. The same library works on CLIProxyAPI 8.0.69 and 8.1.23. The band is unchanged.
- **From 0.4.0:** the page is plainer, and Usage splits any window. Update quota-pilot from the
  Plugin Store; nothing changes for the band.
  - **New:** on Usage the 5-hour window, the week and each model's own week are cards; pick one to
    split it by project and session. **Weekly Fable** splits Fable's own week; what Fable had used
    by its first reading is one `Used before the first reading` row. The Ledger adds each
    provider's accounts up for every window, and a run-out line opens the Forecast on its window.
    The page keeps the provider, the window and the Usage period for your next visit.
  - **Renamed:** the title `Usage ledger` is `Quota Pilot`; Usage's `This quota week`,
    `Last 7 days` and `Last 30 days` are `Current window`, `7 days` and `30 days`; the Forecast's
    `All models` is `Weekly`; the Ledger's search says `Search accounts`. In 繁體中文 the page uses
    the README's words (額度, 帳號, 時段, 外掛, session, 用完).
  - **Gone:** Usage's big total and its legend, which the window cards replace; the `5-hour window`
    range, now the 5-hour card; the Usage table's Accounts column, now in a session's detail.
  - **To undo:** install quota-pilot 0.3.0 by hand from its release ([step 1](../README.md#quick-start)).
- **From 0.3.0:** update quota-pilot from the Plugin Store and the band with `claude plugin update
  quota-band@cliproxy-kit` together.
  - **Gone:** `switch to k•••` on a waiting turn; `/hold-cold`, `/keep-warm`, their `/config`
    settings and `QUOTA_BAND_UNATTENDED`; `cross_provider: auto`; and the Codex hooks. Settings that
    still name them load and are ignored. Remove the two Codex hooks from `~/.codex/config.toml`:
    they now end with code 22.
  - **Changed by default:** a lost connection, a time-out or a hang is retried once, at once.
    After a failure with a status, [failover](band.md#when-an-account-fails) no longer waits for the
    proxy's pause to end. A failure with no status that ends within a second no longer rests
    the account. A fallback to a model no account serves is not run, and the band and the page say so.
  - **New:** a move the proxy made by leaving an account out says which refusal it followed; the
    band has prices for `gpt-6.3-astra`, `gpt-6.2-astra` and `gpt-6.2-sol`; quota-pilot is checked
    on CLIProxyAPI 8.1.23.
  - **To undo:** install quota-pilot 0.2.5 by hand from its release ([step 1](../README.md#quick-start)). This band works with
    it, without what is gone above.
- **From 0.2.5:** the Forecast chart is plainer: one pooled line, dashed ahead, a point with one line
  of words where it runs out, and the pace in one line above. Each account's line, every account
  full and the marks move behind a **Details** switch on each card. Update quota-pilot from the
  Plugin Store; nothing changes for the band.
- **From 0.2.4:** the page gets a third view, [Forecast](panel.md#in-the-management-panel): each provider's
  weekly quota left over time, how fast it goes and when it runs out, and the Ledger says when under
  each provider. Update quota-pilot from the Plugin Store; nothing changes for the band.
- **From 0.2.3:** update quota-pilot from the Plugin Store and the band with `claude plugin update
  quota-band@cliproxy-kit`. This version introduced [cooldown clearing after a reset in
  place](architecture.md#the-proxys-cooldown-after-a-reset-in-place). After a quiet spell,
  new sessions prefer accounts with quota left. A switch pressed on the band while a read of the
  proxy fails goes with the next read, not lost. The page's plugin error shows when it happened and
  clears once what failed works again. `scripts/install-plugin.sh` now asks before it restarts the
  proxy (`--yes` does not ask), and the scripts never send a key through `http_proxy` to a local
  proxy.
- **From 0.2.2:** a Claude Code 2.1.328 session through the proxy shows its project again:
  update quota-pilot from the Plugin Store. Nothing changes for the band.
- **From 0.2.1:** agents can read the pooled quota with [`quota-pool`](clients.md#for-agents): update
  quota-pilot from the Plugin Store, then install the command and its skill. Nothing changes for
  the band or the page.
- **From 0.2.0:** quota-pilot needs CLIProxyAPI 8.0.66 or newer. Update and restart the
  proxy before quota-pilot: the quota-pilot you run now keeps working on the new proxy, retries
  included, while a new quota-pilot does not load on CLIProxyAPI 8.0.48 or older.
- **From 0.1.16:** a failure is retried on the session's own account first, an account that keeps
  failing rests, and every move says why. Update the band and quota-pilot together, as the band's
  words need both: an older band words every move of the new plugin `was unavailable`, and the new
  band words a move an older plugin made `reason not recorded`.
- **From 0.1.6:** the band reads everything over the network, with the key Claude Code already
  uses, so `band_tokens` is no longer read: remove it from `config.yaml`. Sessions, projects and
  remembered folders move into `usage/sessions.json` by themselves.
- **Uninstall:** delete Quota Pilot on the panel's **Plugins** page,
  `claude plugin uninstall quota-band@cliproxy-kit` removes the band, `rm ~/.local/bin/quota-pool`
  and `npx skills remove quota-pool -g` remove the agents' command,
  `"${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup" remove` removes the terminal command and
  its footer, then undo the rest as [What it changes](#what-it-changes) says.

## Troubleshooting

| You see | Do this |
| --- | --- |
| After going back to 0.4.1, a used-up model no longer falls back and the panel lost your four values | 0.4.1 ignores `policy`. Put the four settings back from your backup and remove `policy` in the same edit ([Update and uninstall](#update-and-uninstall)). |
| Settings says `Export only` | No CLIProxyAPI has shown yet that a save is checked against the file as it is written and then runs. Use **Export draft** and edit `config.yaml`, or keep editing the four settings on the panel's **Plugins** page. |
| The store install fails | The panel waits 30 seconds for the download from GitHub: install by hand ([step 1](../README.md#quick-start)). |
| The band in the desktop app shows no quota yet | The app's session reports its limits with its first reply. |
| No quota-pilot page under Plugins | Refresh the panel, and check `plugins.enabled: true`. |
| After a reset you asked for, the proxy still refuses the account (`All credentials for model … are cooling down`) | After an idle spell, press **Refresh** to read the current quota. Refresh again after a minute to confirm a drop seen by polling, or wait five minutes for a drop seen in response headers. Check the [reset conditions](architecture.md#the-proxys-cooldown-after-a-reset-in-place), failed reads and plan or window changes. An older valid reading of the same window can still establish the previous high. |
| The proxy's log says `plugin schema version 10 is not supported` | CLIProxyAPI 8.0.48 or older does not load this quota-pilot: update CLIProxyAPI to 8.0.66 or newer and restart it. |
| The band says quota data comes once this key has sent a request | Send one prompt: the proxy has not accepted that key for a request in the last week. |
| The page or the band is slow while the Mac is busy | Homebrew runs the proxy as a low-priority service. Add `ProcessType` `Interactive` to `~/Library/LaunchAgents/sh.brew.cliproxyapi.plist` (`plutil -replace ProcessType -string Interactive <file>`), then load it again with `launchctl bootout gui/$(id -u)/sh.brew.cliproxyapi` and `launchctl bootstrap gui/$(id -u) <file>`. `brew services restart` writes the file anew. |
| Codex sessions are missing from the page | Codex does not use the proxy yet ([Codex setup](connections.md)). |
| With **Details** on, the Forecast line is faded and dashed overnight | No reading came: polling pauses after 15 minutes without requests, and the line keeps each account's last reading until the next one. Nothing to do. |
| Codex says a hook exited with code 7 or 22 | quota-pilot 0.3.0 has no Codex hooks: remove the two from `~/.codex/config.toml`. |
| An account has no 5-hour window | Press **Refresh** and check for a failed read. A no-limit note means the plan has no such limit. Without that note, the window may still be unread. See [band quota tiles](band.md#in-claude-code) and [quota readings](architecture.md#reading-quota). |
| The band has no `Weekly Fable` tile | From 0.1.19 a proxied Claude account with no 5-hour limit shows Fable in the freed place for every model, regardless of which limit has less left. Plans with a 5-hour limit keep the existing two tiles and show the model's weekly limit only when tighter. Codex accounts and direct logins have no separate Fable tile; Claude Code reports no Fable limit for direct logins. |
| A session on Fable stops when Fable's weekly limit runs out | With [legacy settings](configuration.md#configuration), add `claude-fable: claude-opus-5-5` to `fallback_map`. Set `upstream.claude.model-level-cooling: true` so a refusal on Fable doesn't block every model on that account. With v1, use `back` if a saved route is suspended, then add `'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]` to `policy.fallback_map`. |
| Usage's `Weekly Fable` is mostly `Used before the first reading` | quota-pilot logs Fable's readings from 0.2.3 on. What Fable had used by an account's first reading cannot be split by project or session; it stays one row, and its days hatched, until that account's Fable week resets. Nothing to do. |
| The ledger has no `Weekly Fable` meter | Press **Refresh** and check any read failures. A no-limit note naming Fable means the displayed accounts report no separate Fable quota, so Fable uses their week. Without that note, its limit may still be unread. See [quota readings](architecture.md#reading-quota). |
| The band says `Switched d••• → k••• · reason not recorded` | quota-pilot is older than the band and does not record why a session moved: update it from the panel's Plugin Store. |
| A fallback rule says `no account serves it` | No enabled account has registered the target model: sign in an account whose plan serves it, or change the rule. `not checked` means the proxy has not listed the accounts' models yet, or an account lists none. |
| After this machine loses its network, sessions moved off their accounts | quota-pilot 0.2.x rested accounts after failures with no status; 0.3.0 does not count one that ends within a second. Update quota-pilot. |
| Claude Code shows `API error · Retrying` with `quota-pilot: … retrying it now` | quota-pilot keeps the request on the session's own account for one retry, so the prompt cache stays. The turn goes on there once the retry answers, or on the account named if it fails. |
| The band says `retrying it, 2m so far` | The retry hangs too. Esc and send again, and the session moves. |
| The band says `got no answer · moves to k••• on the next turn` | The retry after a hang got no answer; your next message goes to k•••. Nothing to do. |
| A request hangs for minutes | Through a proxy Claude Code has no first-byte limit, only its request timeout, `API_TIMEOUT_MS` (600 s by default). A shorter one ends a hang sooner, but also cuts off a slow first reply to a large cold prompt. Esc and send again moves the session. |
| After a lost connection Claude Code shows `API error · Retrying` with `503 auth_unavailable: quota-pilot: …`, not one long request | CLIProxyAPI 8.0.49 to 8.0.65 end a request quota-pilot keeps for a retry, so every retry is one of Claude Code's own: update CLIProxyAPI to 8.0.66 or newer. With `request-retry: 0` the proxy runs no retry round at all. |
| The Account card says `resting, back in 4m` | No action needed. The rest ends at the time shown or on the first success, whichever comes first. See [when the session moves](band.md#when-an-account-fails). |
| A move offers `switch back` | The account the session left can take it again. `switch back` returns, asking first while the cache is warm; quota-pilot never moves a session back on its own, as the new account's cache is the warm one. |
| The band says `Quota Pilot · too many requests` or `… holds back … on every account` | The proxy holds every account back for a short while. Wait for the time shown, or pick another model. |
| `quota-session switch` says `Not switched` | The reason follows it: read the session again with `show` and choose again. The session stays on its account. |
| Codex's footer says `Status line failed · /statusline` or `Status line unavailable · /statusline` | Codex could not start the server or read it: run `setup doctor`, which says what to fix, then choose Quota Pilot again under `/statusline`. |
| `setup` says a name `is not setup's` | A `quota-session` in `~/.local/bin`, or a `quota-pilot` server in Codex's config, is someone else's and stays: rename or remove it, then run `setup install --link` or `--codex` again. |
| Codex's footer says `Quota Pilot  error  no proxy address` | The server has no proxy and key: set them in the table's `env`, or export `QUOTA_POOL_URL` and `QUOTA_POOL_KEY` and run `codex app-server daemon restart` (or start Codex again if it runs no background app server). |
| `quota-pool` says `POOL_NOT_SUPPORTED` | The proxy has no pool to read: update quota-pilot to 0.2.1 or newer from the Plugin Store and check it is on. A proxy that serves no plugin resources, or another service at that address, answers the same. |
| `quota-pool` says `KEY_NOT_ACCEPTED` | The proxy has not served a request with that key in the last week: send one prompt with it, or use another of its client keys. |
| `quota-pool` says `NO_PROXY_URL` | The proxy address is missing or does not start with `http://` or `https://`: set `QUOTA_POOL_URL` with `QUOTA_POOL_KEY`, or `ANTHROPIC_BASE_URL` with its token, to the proxy's HTTP(S) address. |
| `quota-pool` says `KEY_OVER_HTTP` | The address would send the key unencrypted across the network: use HTTPS, or a local proxy at `127.0.0.1` or `localhost`. Set `ALLOW_HTTP=1` only if the network already encrypts the connection, such as a VPN. |
| `quota-pool` says `PROXY_UNREACHABLE` | The proxy did not answer: start CLIProxyAPI and check that the chosen address and port reach it. |
| `quota-pool` says `POOL_SCHEMA_UNSUPPORTED` | The proxy's quota-pilot has no schema 2 pool, or answered with the weekly document: update quota-pilot from the Plugin Store. Until then the window you asked about is unmeasured; the weekly verdict does not answer it. |
| `quota-pool` says `POOL_RESPONSE_INVALID` | The answer to a schema 2 call did not match the call, such as another model or window: point the address directly at CLIProxyAPI. |
| `quota-pool --session` says `SESSION_NOT_SUPPORTED` | The proxy's quota-pilot has no session resource: update quota-pilot from the Plugin Store. Until then nothing is known of the session. |
| `quota-pool --session` answers `session: null` | `reason` says why. `not_verified`: none of this key's main turns has succeeded in it since the proxy started; send one. `not_owned`: no session by that id was served under this key. `ambiguous`: another key was also served under it, so nobody reads it, before or after a restart. `unattributed`: quota-pilot 0.4.1 or older last saved the session and did not record whether another key was served under it, so nobody reads it; start a new session to read one. `no_session`: the id is not `claude:` or `codex:` with the session's own id. `no_caller_scope`: the proxy asks for no client key, so no session has an owner. |
| `quota-pool` says `POOL_V2_UNAVAILABLE` | Schema 2 needs `python3` on the `PATH` to check the answer: install Python 3. |
| `quota-pool` says `PROXY_ERROR` | The proxy answered another HTTP status, including a redirect: check the status in the error and point the address directly at CLIProxyAPI; the command does not follow redirects. |
| Every verdict is `unmeasured` with `inventory` or `registry` | Retry in a minute. If an enabled account shows `registered_models: 0`, register a model for it or disable it. Otherwise check the host's account list and registry against the [pool membership rules](architecture.md#the-pool). |
| A verdict is `unmeasured` with `name_not_registered` | No account has registered that name: ask with the name the proxy lists for clients, without an account's prefix. |
| A verdict is `unmeasured` with `unread` | No read account meets the floor, and some counting account is unread or none counts. Check `rows` for `counts` and `why_not`, and each account's `read_failure` and `windows` for `read_at` and `stale`. See the [weekly figure rules](architecture.md#the-pool) for unsettled readings; **Refresh** retries due Claude and Codex readings. |

## Privacy and security

- **One owner.** Every client key of the proxy is trusted. Once the proxy has accepted a key for a
  request, it reads every account's quota (masked labels, no emails or paths) and each Codex
  account's credit balance. The key on a session's first successful request owns its
  [band controls](architecture.md#management-routes-and-the-page), including naming
  the session and switching accounts. Another key sending the same session id gets the model
  it asked for, not the owner's route. The plugin keeps that link in memory, so after a restart
  it [holds again from the owner's next successful turn](route-identity.md#compatibility-boundary).
  Avoid reusing Claude session ids across keys.
  Give keys only to people you would show your usage and your Codex credit balance to.
  A key removed from the proxy keeps reading both for up to a week. A proxy that asks for
  no key gives the same access to anyone who can reach it once it has served a request
  without a key in the last week. After keys are turned on, it keeps doing so until its
  first request with a key. Through
  [`quota-pool`](clients.md#for-agents), a key also reads how many models each account has registered,
  [read failures and timeouts](architecture.md#the-pool), the providers of accounts
  quota-pilot does not read, and the plugin's version; schema 2 adds every window of each
  account and where a new session would most likely go and why. A key can trigger an early
  quota check at most once a minute. With `--session` a key reads one session, only one in
  which its own main turn succeeded and no other key was served.
- **Local.** State and usage files stay in `~/.cache/cliproxy-kit/` (mode 0600) of the proxy's user,
  client keys only as hashes. Besides the requests it routes, the plugin calls only the providers'
  own usage and profile endpoints, with the accounts' existing tokens, and DNS for device names.
- **Client files.** It reads no file of Claude Code's or Codex's. Titles and projects come from the
  requests, the band and, when you ask, `quota-session`, and stay in `usage/sessions.json`, apart
  from the token log.
- **What the band sends.** Every 10 seconds the band asks `ANTHROPIC_BASE_URL` for its snapshot,
  with the client key Claude Code uses, the session's id and its model. Only after that address has
  answered with a quota-pilot snapshot does it add the session's title, the folder it started in and
  its repository's root and remote, in headers the proxy keeps out of its request log, and only then
  does it read the session's transcript on your device for a title. A gateway that is not
  quota-pilot never receives them. [Read deadlines and connection limits](architecture.md#quota-band)
  keep the wait bounded when that address does not answer.
- **Behind keys.** The page carries no data: it reads everything through management routes, behind
  the management key. The band's and `quota-pool`'s routes need a client key the
  proxy accepted. The scripts and the commands here send a key to a proxy at `127.0.0.1` or
  `localhost` directly, never through `http_proxy` or `ALL_PROXY`, and read no `.curlrc`.
