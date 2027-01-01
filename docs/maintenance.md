# Updates, removal and troubleshooting

[README](../README.md) · [繁體中文](maintenance.zh-TW.md)

[What it changes](#what-it-changes) · [Update and uninstall](#update-and-uninstall) · [Troubleshooting](#troubleshooting) · [Privacy and security](#privacy-and-security)

## What it changes

| Where | What | To undo |
| --- | --- | --- |
| CLIProxyAPI's `config.yaml` | `plugins:` turned on, the store, and quota-pilot's settings | Remove them. |
| `~/.cache/cliproxy-kit/` of the proxy's user | `state.json`, `usage/YYYY-MM.jsonl` and `usage/sessions.json`, with a `.changes` file beside the first and the last. See [file permissions and key storage](#privacy-and-security). | Delete the folder. |
| `~/.claude/settings.json`, on each machine with Claude Code | The `env` keys of [step 3](../README.md#quick-start), and `cliproxy-kit` under `extraKnownMarketplaces` | Take `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, `ENABLE_TOOL_SEARCH` and `ENABLE_CLAUDEAI_MCP_SERVERS` out of `env`, and `cliproxy-kit` out of `extraKnownMarketplaces`. A `settings.json.bak-<time>` copy is the file before one run of the script: putting it back also undoes every later change. |
| Claude Code's plugins | The `cliproxy-kit` marketplace and `quota-band` | `claude plugin uninstall quota-band@cliproxy-kit`, then `claude plugin marketplace remove cliproxy-kit` |
| `~/.cache/cliproxy-kit/handoff/`, beside the band | The notes handoffs wrote | Delete the folder. |
| `~/.codex/config.toml` (optional) | The [Codex provider](connections.md) and the [footer's server](clients.md#in-codexs-footer) | Remove them; `setup remove --codex` removes the footer's server. |
| `~/.local/share/cliproxy-kit/quota-session/` (optional) | The [terminal command](clients.md#in-a-terminal): the version in use and the one before | `setup remove` |
| `~/.local/bin/quota-session` (optional) | A link to the command's version in use; on Windows `quota-session.cmd`, which starts it | `setup remove --link` |
| `~/.cache/cliproxy-kit/session-switched` (optional) | An empty file `quota-session switch` touches, so Codex's footer reads the session again | Delete the file. |
| `~/.local/bin/quota-pool` (optional) | The [agents' command](clients.md#for-agents); on Windows also `quota-pool.cmd` | Delete the file, on Windows both. |
| CLIProxyAPI's cooldown on an account, after a reset before its time | quota-pilot clears it once a reset in place is confirmed or settles on comparable readings | Nothing to undo: the proxy sets a new cooldown at the account's next refusal. |
| Your agents' skills folders (optional) | The `quota-pool` skill | `npx skills remove quota-pool -g` |

## Update and uninstall

- **Update:** the panel's Plugin Store offers new versions of quota-pilot, and the proxy runs the
  new one as soon as the store has installed it, with no restart (updating again after going back: see
  the next item). A library copied over the old one by hand, under the same name, runs only once the
  proxy restarts, interrupting every request in flight through it. The band updates with
  `claude plugin marketplace update cliproxy-kit`, which fetches the list of versions, and then
  `claude plugin update quota-band@cliproxy-kit`. Without the first, the second can say the old
  version is the latest. The band updates by itself once auto-update is on for the
  marketplace under **Marketplaces** in `/plugin`; `/reload-plugins` loads it in a running session.
  To update the optional tools, repeat the installation steps for
  [`quota-pool` and its skill](clients.md#for-agents) or [`quota-session`](clients.md#in-a-terminal).
- **Going back or updating again.** First check that the release includes a library for your
  proxy's platform. On CLIProxyAPI 8.1.5 or older, restart the proxy before installing a version
  this proxy process has already run. A restart interrupts every request in flight. Without it,
  the old version resumes where it left off and can overwrite account assignments and session
  titles that changed since then.
- **Going back to 0.4.1 or older on macOS or Linux.** These releases have no Windows library.
  The Plugin Store in the panel offers no older release of an installed plugin. To request 0.4.1
  from the proxy, run this with your management key in `KEY`.

  ```sh
  printf 'X-Management-Key: %s\n' "$KEY" | curl -q --noproxy '*' -X POST -H @- "http://127.0.0.1:8317/v0/management/plugin-store/quota-pilot/install?version=v0.4.1"
  ```

  The older release reads everything, with no other restart. After a crash of the proxy it can
  miss up to a day of changes to sessions, routes and quota readings. The usage log stays whole
  either way.
  It does not read the settings made since. It uses every account, also one that is
  [off](configuration.md#accounts-in-use), and goes on with its own settings where they are still in
  the file. Yours stay there and count again once you update.
- To change routing, open [Settings](configuration.md#configuration). Each change counts at once, and a message says what it did. No restart is needed.
- **Uninstall:** delete Quota Pilot on the panel's **Plugins** page,
  `claude plugin uninstall quota-band@cliproxy-kit` removes the band, `rm ~/.local/bin/quota-pool`
  (on Windows `Remove-Item "$HOME\.local\bin\quota-pool", "$HOME\.local\bin\quota-pool.cmd"` in PowerShell)
  and `npx skills remove quota-pool -g` remove the agents' command,
  `"${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup" remove` removes the terminal command and
  its footer (on Windows
  `& "$HOME\.local\share\cliproxy-kit\quota-session\setup.cmd" remove` in PowerShell), then undo the rest as [What it changes](#what-it-changes) says.

## Troubleshooting

| You see | Do this |
| --- | --- |
| Settings reports a rejection | Correct the named field in the file. The last valid rules stay in effect except for suspended extra usage rules and [which accounts are used](configuration.md#accounts-in-use). The proxy loads the correction by itself. |
| Claude or Codex stopped although other accounts have quota | Those accounts are switched off, and an account that is off is not used even as a last resort. Open Settings: turn one on, press the button that uses the others, or choose **take over** under **If all in use run out, others**. See [accounts in use](configuration.md#accounts-in-use). |
| A new account gets no session | It waits while another account is off. Turn it on in Settings. |
| A change is unconfirmed | Use **Check again**. The page reads the result without resending the write. |
| The store install fails | The panel waits 30 seconds for the download from GitHub: [install by hand](install.md#the-plugin). |
| The band in the desktop app shows no quota yet | The app's session reports its limits with its first reply. |
| No Quota Pilot page under Plugins | Refresh the panel, and check `plugins.enabled: true`. |
| After a reset you asked for, the proxy still refuses the account (`All credentials for model … are cooling down`) | After an idle spell, press **Refresh** to read the current quota. Refresh again after a minute to confirm a drop seen by polling, or wait five minutes for a drop seen in response headers. Check the [reset conditions](architecture.md#the-proxys-cooldown-after-a-reset-in-place), failed reads and plan or window changes. An older valid reading of the same window can still establish the previous high. |
| The proxy's log says `plugin schema version 10 is not supported` | CLIProxyAPI 8.0.48 or older does not load this quota-pilot: update CLIProxyAPI to 8.0.66 or newer and restart it. |
| The band, Codex's footer or `quota-session` says `Send a message, or check sign-in` | Quota appears after this key's first accepted request. If it still does not appear after a message, check the client sign-in. The proxy forgets a key after a week without a request. |
| The page or the band is slow while the Mac is busy | Homebrew runs the proxy as a low-priority service. Add `ProcessType` `Interactive` to `~/Library/LaunchAgents/sh.brew.cliproxyapi.plist` (`plutil -replace ProcessType -string Interactive <file>`), then load it again with `launchctl bootout gui/$(id -u)/sh.brew.cliproxyapi` and `launchctl bootstrap gui/$(id -u) <file>`. `brew services restart` writes the file anew. |
| Codex sessions are missing from the page | Codex does not use the proxy yet ([Codex setup](connections.md)). |
| With **Details** on, the Forecast line is faded and dashed overnight | No reading came: polling pauses after 15 minutes without requests, and the line keeps each account's last reading until the next one. Nothing to do. |
| An account has no 5-hour window | Press **Refresh** and check for a failed read. A no-limit note means the plan has no such limit. Without that note, the window may still be unread. See [band quota tiles](band.md#in-claude-code) and [quota readings](architecture.md#reading-quota). |
| Fable stops when the weekly limit runs out | [Add a replacement](configuration.md#replacement-models) and enable `upstream.claude.model-level-cooling`. Automatic replacement requires an authenticated main turn. |
| Usage's `Weekly Fable` is mostly `Used before the first reading` | What Fable had used by an account's first reading cannot be split by project or session; it stays one row, and its days hatched, until that account's Fable week resets. Nothing to do. |
| The Ledger has no `Weekly Fable` meter | Press **Refresh** and check any read failures. A no-limit note naming Fable means the displayed accounts report no separate Fable quota, so Fable uses their week. Without that note, its limit may still be unread. See [quota readings](architecture.md#reading-quota). |
| A fallback rule says `no account serves it` | No enabled account has registered the target model: sign in an account whose plan serves it, or change the rule. `not checked` means the proxy has not listed the accounts' models yet, or an account lists none. |
| Claude Code shows `API error · Retrying` with `quota-pilot: … retrying it now` | quota-pilot keeps the request on the session's own account for one retry, so the prompt cache stays. The turn goes on there once the retry answers, or on the account named if it fails. |
| The band says `retrying it, 2m so far` | The retry hangs too. Esc and send again, and the session moves. |
| The band says `No answer · Likely next k•••` | The retry after a hang got no answer; your next message will likely go to k•••. Nothing to do. |
| A request hangs for minutes | Through a proxy Claude Code has no first-byte limit, only its request timeout, `API_TIMEOUT_MS` (600 s by default). A shorter one ends a hang sooner, but also cuts off a slow first reply to a large cold prompt. Esc and send again moves the session. |
| After a lost connection Claude Code shows `API error · Retrying` with `503 auth_unavailable: quota-pilot: …`, not one long request | CLIProxyAPI 8.0.49 to 8.0.65 end a request quota-pilot keeps for a retry, so every retry is one of Claude Code's own: update CLIProxyAPI to 8.0.66 or newer. With `request-retry: 0` the proxy runs no retry round at all. |
| The Account card says `resting · back in 4m` | No action needed. The rest ends at the time shown or on the first success, whichever comes first. See [when the session moves](band.md#when-an-account-fails). |
| A move offers `switch back` | The account the session left can take it again. `switch back` returns, asking first while the cache is warm; quota-pilot never moves a session back on its own, as the new account's cache is the warm one. |
| The band says `Rate limited · Earliest retry 14:20` or `Proxy cooldown · Earliest retry 14:20` | The proxy holds every account back for a short while. Wait for the time shown, or pick another model. |
| `quota-session switch` says `Not applied`, `Choose another account` or `Session changed. Check again.` | Read the session again with `show` and choose again. The session stays on its account. |
| Codex's footer or `quota-session` still says `No linked reply yet` after a reply | The proxy restarted since: send a message. A fork, a `/side` chat, a review or a sub-agent [cannot be linked](clients.md#in-codexs-footer). Its turns are answered and counted in Usage as usual. |
| Codex shows only `Bad Request` | Over WebSocket the proxy leaves out why quota-pilot [stopped the turn](connections.md#send-codex-through-the-proxy). Run `quota-session show`, or set `supports_websockets = false` to read the reason in Codex. |
| Codex's footer says `Status line failed · /statusline` or `Status line unavailable · /statusline` | Codex could not start the server or read it: run `setup doctor`, which says what to fix, then choose Quota Pilot again under `/statusline`. |
| `setup` says a name `is not setup's` | A `quota-session` in `~/.local/bin`, or a `quota-pilot` server in Codex's config, is someone else's and stays: rename or remove it, then run `setup install --link` or `--codex` again. |
| Codex's footer says `Quota Pilot  error  Check proxy address and enable Quota Pilot` | The server has no proxy and key, or that address does not answer as Quota Pilot: set them in the table's `env`, or export `QUOTA_POOL_URL` and `QUOTA_POOL_KEY` and run `codex app-server daemon restart` (or start Codex again if it runs no background app server). |
| `quota-pool` says `POOL_NOT_SUPPORTED` | The proxy has no pool to read: check that Quota Pilot is installed and enabled. A proxy that serves no plugin resources, or another service at that address, answers the same. |
| `quota-pool` says `KEY_NOT_ACCEPTED` | Quota appears after this key's first accepted request. If it still does not appear after a message, check the client sign-in. The proxy forgets a key after a week without a request. |
| `quota-pool` says `NO_PROXY_URL` | The proxy address is missing or does not start with `http://` or `https://`: set `QUOTA_POOL_URL` with `QUOTA_POOL_KEY`, or `ANTHROPIC_BASE_URL` with its token, to the proxy's HTTP(S) address, or ask in a Claude Code session connected to the proxy. |
| `quota-pool` says `KEY_OVER_HTTP` | The address would send the key unencrypted across the network: use HTTPS, or a local proxy at `127.0.0.1` or `localhost`. Set `ALLOW_HTTP=1` only if the network already encrypts the connection, such as a VPN. |
| `quota-pool` says `PROXY_UNREACHABLE` | The proxy did not answer: start CLIProxyAPI and check that the chosen address and port reach it. In Codex's sandbox, which blocks the network, this does not show that the proxy is down: run the same command outside the sandbox. |
| `quota-pool` says `POOL_SCHEMA_UNSUPPORTED` | The proxy's quota-pilot has no schema 2 pool, or answered with the weekly document: update quota-pilot from the Plugin Store. Until then the window you asked about is unmeasured; the weekly verdict does not answer it. |
| `quota-pool` says `POOL_RESPONSE_INVALID` | The answer to a schema 2 call did not match the call, such as another model or window: point the address directly at CLIProxyAPI. |
| `quota-pool --session` says `SESSION_NOT_SUPPORTED` | The proxy's quota-pilot has no session resource: update quota-pilot from the Plugin Store. Until then nothing is known of the session. |
| `quota-pool --session` returns `session: null` | Read `reason`. Complete a main turn with your key after startup. If the session has multiple owners, start a new one. |
| `quota-pool` says `POOL_V2_UNAVAILABLE` | Schema 2 needs `python3` on the `PATH` (on Windows also `python` or `py`) to check the answer: install Python 3. |
| `quota-pool` says `NO_GIT_BASH` | On Windows it runs in Git Bash: install [Git for Windows](https://git-scm.com/downloads/win), or set `CLAUDE_CODE_GIT_BASH_PATH` to its `bash.exe`. |
| `quota-pool` says `PROXY_ERROR` | The proxy answered another HTTP status, including a redirect: check the status in the error and point the address directly at CLIProxyAPI; the command does not follow redirects. |
| Every verdict is `unmeasured` with `inventory` or `registry` | Retry in a minute. If an enabled account shows `registered_models: 0`, register a model for it or disable it. Otherwise check the host's account list and registry against the [pool membership rules](architecture.md#the-pool). |
| A verdict is `unmeasured` with `name_not_registered` | No account has registered that name: ask with the name the proxy lists for clients, without an account's prefix. |
| A verdict is `unmeasured` with `unread` | No read account meets the floor, and some counting account is unread, or none counts for another reason than `not_in_use`. Check `rows` for `counts` and `why_not`, and each account's `read_failure` and `windows` for `read_at` and `stale`. See the [weekly figure rules](architecture.md#the-pool) for unsettled readings; **Refresh** retries due Claude and Codex readings. |

## Privacy and security

- **One owner.** Every client key of the proxy is trusted. Once the proxy has accepted a key for a
  request, it reads Claude and Codex account quota (masked labels, no emails or paths), which accounts
  are in use and each Codex account's credit balance. The key on a session's first successful
  request owns its [band controls](architecture.md#management-routes-and-the-page), including naming
  the session and switching accounts. Another key sending the same session id gets the model
  it asked for, not the owner's route. The plugin keeps that link in memory, so after a restart
  it [holds again from the owner's next successful turn](route-identity.md#route-ownership).
  Once another key is served under the same id, the band shows that session to neither key:
  avoid reusing Claude session ids across keys.
  Give keys only to people you would show your usage and your Codex credit balance to.
  A key removed from the proxy keeps reading all of it for up to a week. A proxy that asks for
  no key gives the same access to anyone who can reach it once it has served a request
  without a key in the last week. After keys are turned on, it keeps doing so until its
  first request with a key. Through
  [`quota-pool`](clients.md#for-agents), a key also reads how many models each account has registered,
  [read failures and timeouts](architecture.md#the-pool), the providers of accounts
  quota-pilot does not read, and the plugin's version; schema 2 adds every window of each
  account and where a new session would most likely go and why. A key can trigger an early
  quota check at most once a minute. With `--session` a key reads one session, only one in
  which its own main turn succeeded and no other key was served.
- **Antigravity Business.** A management **Refresh** can send a verified project ID
  and its own bearer to the provider's quota endpoint. The result is in memory only.
  Client keys cannot trigger or read it. See [Google products](architecture.md#google-products).
- **Local.** State and usage files stay in the proxy user's `~/.cache/cliproxy-kit/` with client keys
  stored only as hashes. On macOS and Linux the files use mode 0600. On Windows the plugin restricts
  the folder to the proxy user and SYSTEM. If it cannot change an existing folder's permissions,
  it reports `data folder not closed to other users` and keeps using the folder. Check who has
  access to the folder and its files. Explicit file permissions still apply. The plugin refuses
  to use a junction as its data folder. See [how it checks the folder](architecture.md#files).
  Besides the requests it routes, the plugin calls only the providers'
  own usage and profile endpoints, with the accounts' existing tokens, and DNS for device names.
- **Client files.** It reads no file of Claude Code's or Codex's. Titles and projects come from the
  requests, the band and, when you ask, `quota-session`, and stay in `usage/sessions.json` and its
  `.changes` file, apart from the token log.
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
