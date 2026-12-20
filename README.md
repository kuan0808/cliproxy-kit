<p align="center">
  <img src="plugin/logo.svg" width="88" alt="cliproxy-kit">
</p>

<h1 align="center">cliproxy-kit</h1>

<p align="center">
  <b>Every Claude Code session on the right subscription account,<br>and a clear view of where the quota went.</b>
</p>

<p align="center">
  <a href="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml"><img src="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/kuan0808/cliproxy-kit/releases/latest"><img src="https://img.shields.io/github/v/release/kuan0808/cliproxy-kit?include_prereleases&label=release" alt="latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license: MIT"></a>
  <img src="https://img.shields.io/badge/status-preview-orange.svg" alt="status: preview">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#use">Use</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="docs/architecture.md">How it works</a>
  <br>
  English · <a href="README.zh-TW.md">繁體中文</a>
</p>

<p align="center">
  <img src="docs/images/band.png" alt="The quota band above the Claude Code prompt: a warning that the next turn starts cold and what it costs, then the account, 5-hour and weekly use, context, cache and every account">
</p>

For people who run Claude Code and Codex on several subscription accounts through
[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI): a proxy plugin (**quota-pilot**) with a
page in the management panel, and a band in Claude Code (**quota-band**).

- 🧭 **The right account for each session.** New sessions prefer the ready account whose weekly
  quota resets soonest. Staying on that account keeps the prompt cache. This also applies to
  Codex sessions and reviews.
- 📊 **Where the quota went.** A page in the management panel splits a window by project and
  session: the 5-hour window, the week, or a model's own week such as Fable's, over its current run
  or the last 7 or 30 days.
- 📈 **When it runs out.** The same page charts each provider's weekly quota left, how fast it goes
  at the pace you pick, and when it runs out and serves again at that pace.
- 🎛️ **The quota where you work.** A band above the Claude Code prompt, in the terminal and the
  desktop app, shows the account, its use, the context and the prompt cache, with controls to
  switch accounts.
- 🧊 **No surprise cold turns.** Before a turn rewrites the prompt cache (it expired, or the session
  moved to another account or model) the band says how much and what that costs at API prices, and
  hands off to a fresh session that starts from a summary.
- 🔀 **A fallback when a model runs out.** Run its configured replacement automatically within a
  provider. You choose whether to use another provider in the band.
- 🤖 **Quota for agents.** [`quota-pool`](#for-agents) tells an agent, as JSON, whether the
  accounts together have quota left for a model, not only the one it is signed in to.

<table>
  <tr>
    <td width="50%"><b>Usage</b>: 5-hour and weekly use by project, session and day</td>
    <td width="50%"><b>Ledger</b>: quota by account, model and time window</td>
  </tr>
  <tr>
    <td valign="top"><img src="docs/images/usage.png" alt="The Usage view: Claude's 5-hour, weekly and weekly Fable windows as cards, then the week split by project and session, by day"></td>
    <td valign="top"><img src="docs/images/ledger.png" alt="The Ledger with Fable 5.2 chosen: the likely pick and why, each account's rank, extra usage apart from quota, and weekly, 30-day and model limits"></td>
  </tr>
  <tr>
    <td colspan="2"><b>Forecast</b>: each provider's quota left, how fast it goes and when it runs out</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/forecast.png" alt="The Forecast view: Claude's weekly quota left over the last 7 days as one pooled line, then dashed a week ahead at the last 24 hours' pace, with when it runs out"></td>
  </tr>
  <tr>
    <td colspan="2"><b>Settings</b>: draft the account order and replacement models, preview the pick and export them</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/settings.png" alt="The Settings view while the four fields in Plugin settings run: how Claude accounts are chosen for Fable 5.2 and the likely pick, the model that replaces Fable 5.2 when it is used up, the rule across providers, and export only"></td>
  </tr>
</table>

> [!NOTE]
> **Preview.** Settings and data files may change before 1.0. Claude and Codex accounts are
> supported; other providers keep CLIProxyAPI's own routing.

## Quick start

You need [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66+ on macOS or Linux with
your accounts logged in, and [Claude Code](https://code.claude.com) 2.1.287+. quota-pilot is checked
on CLIProxyAPI 8.0.69 and 8.1.23.

> [!IMPORTANT]
> Update CLIProxyAPI before quota-pilot. quota-pilot does not load on CLIProxyAPI 8.0.48 or older,
> and on 8.0.49 to 8.0.65 it cannot keep a retry inside its request
> ([why](docs/adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)).

> [!WARNING]
> To see which CLIProxyAPI you run, ask Homebrew (`brew list --versions cliproxyapi`) or the panel.
> Never start the `cliproxyapi` binary for it: it has no version flag, and a second process loads
> the plugins and deletes older plugin libraries from the running proxy's plugin folder.

**1. Install quota-pilot.** Turn plugins on and add this store in CLIProxyAPI's `config.yaml`:

```yaml
plugins:
  enabled: true
  store-sources:
    - "https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/registry.json"
```

Then open the management panel's **Plugin Store**, install **Quota Pilot** and refresh the panel:
its page is under **Plugins**.

<details>
<summary>Install by hand, or from source</summary>

- **By hand:** put the library from the [release](https://github.com/kuan0808/cliproxy-kit/releases/latest)
  zip for your system (`darwin_arm64` for Apple silicon, `linux_amd64` for most servers) in
  CLIProxyAPI's plugin folder (`plugins.dir`), set `plugins.configs.quota-pilot.enabled: true` and
  restart CLIProxyAPI.
- **From source:** requires Go as specified in [`plugin/go.mod`](plugin/go.mod), Bun and a C compiler.
  `scripts/install-plugin.sh` builds, tests and installs it, asks before restarting the proxy when
  launchd (Homebrew) or systemd runs it (`--yes` restarts without asking), and checks the proxy runs
  this build. For another setup, say where and how:
  `CPA_PLUGINS_DIR=/path/to/plugins CPA_RESTART_CMD="docker restart cliproxyapi" scripts/install-plugin.sh`.

</details>

**2. Install the band.** In Claude Code:

```
/plugin marketplace add kuan0808/cliproxy-kit
/plugin install quota-band@cliproxy-kit
/reload-plugins
```

<details>
<summary>Or ask Claude, use the terminal, or run it from a clone</summary>

- **Ask Claude:** "Install the quota-band plugin from the kuan0808/cliproxy-kit marketplace, then
  reload plugins."
- **Terminal:** `claude plugin marketplace add kuan0808/cliproxy-kit && claude plugin install quota-band@cliproxy-kit`
- **From a clone:** `claude --plugin-dir ./cliproxy-kit/mod`, or list that folder in
  `CLAUDE_CODE_PLUGIN_DIRS` under `env` in `~/.claude/settings.json`.

</details>

The band works without the proxy too, in the desktop app or with a plain claude.ai login: see
[what each part does alone](#with-and-without-the-band).

**3. Connect Claude Code to the proxy.** On the machine where you run it:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh)
```

It asks for one of the proxy's client keys, checks the proxy accepts it, points Claude Code at the
proxy and installs the band if it is not there yet. Start a new session: the band shows the
account the proxy gave it.

Before [choosing another provider](#choosing-another-provider), check who will receive the
conversation and tool data. Your choice covers the whole session, including side requests.

<details>
<summary>What it changes, to do it by hand</summary>

In `~/.claude/settings.json` (the old file is kept beside it as `settings.json.bak-<time>`), under
`env`:

```json
"ANTHROPIC_BASE_URL": "http://127.0.0.1:8317",
"ANTHROPIC_AUTH_TOKEN": "<a client key of the proxy>",
"CLAUDE_CODE_PROMPT_CACHE_TTL": "1h",
"ENABLE_TOOL_SEARCH": "true",
"ENABLE_CLAUDEAI_MCP_SERVERS": "false"
```

A 1-hour cache keeps long sessions cheap, tool search keeps the prompt small through a proxy, and
claude.ai connectors do not work through one.

</details>

**4. Send Codex through the proxy** (optional). quota-pilot sees only what goes through the proxy:
set Codex up as CLIProxyAPI's [Codex guide](https://help.router-for.me/agent-client/codex) describes.

<details>
<summary><code>~/.codex/config.toml</code></summary>

```toml
model_provider = "cliproxyapi"

[model_providers.cliproxyapi]
name = "OpenAI"
base_url = "http://127.0.0.1:8317/v1"
model_catalog_url = "http://127.0.0.1:8317/v1/models"   # needed from Codex 0.156
experimental_bearer_token = "<a client key of the proxy>"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = true

[features]
api_key_model_discovery = true   # needed from Codex 0.156
```

Without the two lines Codex 0.156 and later cannot read the models' details, and send far larger
requests.

</details>

### Where the proxy runs

Every part talks to the proxy's address and nothing else, so the proxy can run beside Claude Code,
in a container, or on a server that runs no client at all.

| Setup | What changes |
| --- | --- |
| **The same machine** | Nothing: steps 1 to 4 as above. |
| **Docker** | Keep the proxy user's `~/.cache/cliproxy-kit/` on a volume (`/root/.cache/cliproxy-kit` in most images), or a restart loses the log and the state. |
| **Another machine** | Reach the proxy over an encrypted address, such as one from [Tailscale Serve](https://tailscale.com/kb/1312/serve), and give that address to the connect command and to Codex. |

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh) https://proxy.example.ts.net:8317
```

- **Devices.** When a reverse proxy such as Tailscale Serve forwards the client's address, Usage
  shows the device's short name or "Other device" if DNS has no name. For `100.64.0.0/10`,
  quota-pilot asks Tailscale's MagicDNS first, then the system resolver if needed. Other addresses
  use only the system resolver. A client that reaches the port directly is not told apart.
- **Names.** The proxy reads no file of Claude Code's. The band names each session on any device;
  without it a session keeps the first line of its first request as its title, and one whose
  requests name no folder shows under "No project".
- **Plain http.** The script refuses an `http://` address on another machine; set `ALLOW_HTTP=1`
  when the network already encrypts it (a VPN).

### With and without the band

quota-pilot works on its own; the band adds what only Claude Code can show or do, and works on its
own too.

| | quota-pilot alone | with the band | the band alone² |
| --- | :---: | :---: | :---: |
| An account for each session, kept with its prompt cache | ✅ | ✅ | |
| The usage page: accounts, projects, sessions | ✅ | ✅ | |
| Quota left over time, and when it runs out | ✅ | ✅ | |
| A session's name on the usage page | its first message¹ | Claude Code's title, renames included, from any device | |
| One project per repository across devices | by folder | ✅ | |
| Account, quota, context and cache above the prompt | | ✅ | the signed-in account's own quota |
| Switch an account or a provider by hand | | ✅ | |
| A warning before a cold turn, with its cost; handoff | | ✅ | ✅ |

¹ Its first line, up to 60 characters. Claude Code's own title reaches the proxy only through the
band.

² The desktop app, or Claude Code signed in to claude.ai without the proxy.

The desktop app signs its sessions in to Claude itself, so they never go through the proxy: they get
no account from it, are not on the usage page, and cannot be switched. When the app is signed in to
an account the proxy also holds, its use still lowers that account's quota, and the usage page
counts it as "Not matched to a request".

The band reads the quota with the key Claude Code already sends, once the proxy has served a request
with that key in the last week. So right after installing, and after a week away, it shows the quota
from the first reply on.

## Use

### In Claude Code

Cards while Claude waits, one line while it works:

| On the band | Means |
| --- | --- |
| **Account** | The account the proxy gave this session (`expected` before its first request), its plan and the model. |
| **5-hour**, **Weekly** | That account's use of each window, and when it resets. A plan without a 5-hour limit has no 5-hour tile; `quota` says which limits the plan lacks. The model's own weekly limit takes the Weekly tile, under its name, while it has less left than the week, unless shown separately. |
| **Weekly Fable** | On a proxied Claude account with no 5-hour limit: Fable's own weekly limit fills the freed place, whatever the session's model and whichever limit has less left. `no separate limit` when the account has none, so Fable draws on the week alone. |
| **Context** | How full the conversation is. |
| **Cache** | Time left before the prompt cache goes cold; once cold, what the next turn rewrites and costs. |
| **Accounts** | Every account's weekly use, and the one a switch or a new session gets next: never one that cannot serve this session's model, with the weekly limit that holds that model back, as the switch menu shows it. [Recovery countdown rules](docs/architecture.md#quota-band). |
| **The row above** | One thing at a time: a question for you, what came of an action, or a warning (the proxy `retrying` your account or an account `resting`, no answer yet, why the next request cannot be served now, a cold next turn, a session moved, a context filling up). A command's `done` goes away by itself and never covers a warning. [Notice timing and dismissed notes](docs/architecture.md#quota-band). |

<details>
<summary>No 5-hour limit: before and after</summary>

0.1.18: Fable is hidden while it has more left than the week.

![0.1.18](docs/images/fable-before.png)

0.1.19: On Claude accounts, Fable fills the freed place for every model.

![0.1.19](docs/images/fable-after.png)

</details>

| Control | What it does |
| --- | --- |
| `switch` | Choose another account, or choose a provider and model. |
| `Prefer` | With a [manual payer rule](docs/architecture.md#manual-extra-usage), prefer the named account for the next standard main turn only. Claude may charge for extra usage. Pressing sends no turn and moves no session. The choice expires in 10 minutes. |
| `use <model>` | Choose the replacement in the alert when the requested model is used up. |
| `back` | End the current route between turns. If the requested model is still used up, a fallback on the same provider can start again automatically on the next main turn. |
| `hand off` | In the row when the context passes 60%, the next turn would start cold, or a move would. Claude writes a note (goal, done, not done, changes, watch out, next step, or [your own sections](#your-own-handoff-note)), the conversation clears, and a new one starts from it. `/handoff [message]` does it any time, with the message after the note. |
| `quota` | Each account's 5-hour and weekly windows, with `no such limit` for limits the plan lacks, and the band's settings. `/quota` opens the same pane. A session signed in to Claude directly has `settings` in its place. |
| `more` / `less` | Cards or one line, until the turn changes (**Expand** / **Collapse** in the desktop app). |

**Before a cold turn.** The row says when the next turn would start cold, what it rewrites and what
that costs, with `hand off` and `ok`. After each reply the band confirms the route before recording
the cache, so an automatic fallback or return is not told as a cold turn because of an older quota
read.

#### Choosing another provider

When every account has used up a model, the alert can offer `use <model>` for the destination
in `fallback_map`. The `switch` menu works independently, even with quota left and no map.
It lists the newest model in each recognized product line, up to three per provider. A failed
refresh keeps the last list. While routed, you can choose another model there or use `back`.
A policy file's [`transfer`](#configuration) mode can keep the menu alone or turn both away.

Either choice can send the conversation and tool data to the selected provider on **every
request in this session**, including titles and subagents. The next turn may start cold. With
a warm cache, the band asks first at your `confirmColdAbove` threshold. If you choose
`hand off first`, the band requests the route for the new session after the proxy sees it.
Opening the menu, cancelling or going back never resends your last message.

Quota Pilot estimates context size. It cannot guarantee that the translated conversation fits
or that tools keep working. It never changes providers automatically. There is no cross-provider
command for Codex. If a destination is unavailable, wait for quota to reset or start a
separate session with an available model.

### When an account fails

After a lost connection, time-out or hang without an HTTP status, Quota Pilot asks for one
immediate retry on the Claude Code session's own account to keep its prompt cache.
If the session moves, the band says why. An account that
keeps failing rests. The defaults need no setting. With the optional policy below, `recovery`
shortens the retry or turns it off and changes how long rests last; an edit leaves a retry or a
rest already running as it was. The rules and every number are in
[docs/architecture.md](docs/architecture.md#when-an-account-fails).

A Claude thread continuation can return an error before another account gets a chance to
answer. Claude Code can resend the turn without the thread. See the
[replay rules](docs/architecture.md#when-an-account-fails) and
[retry behavior by proxy version](docs/route-identity.md#support-floor-control).

| Situation | What happens | What the band shows |
| --- | --- | --- |
| A lost connection or a time-out | Retried once on the same account, at once | `! d••• lost its connection · retrying it, 3s so far; k••• is next if needed`, then `↪ Stayed on d••• after a lost connection · the retry worked; cache kept` |
| A hang | Retried once on the same account | `! no answer for 45s` while it hangs, then `! d••• hung for 2m 15s · retrying it, 40s so far; k••• is next if needed` |
| A failure with a status (HTTP 529, 503, a rate limit) | The proxy pauses the account. The session moves when another account answers | `↪ Switched d••• → k••• · d••• returned HTTP 529` |
| A retry that fails too | The session moves if another account answers. After a retry with no answer, the move can happen on your next message | `↪ Switched d••• → k••• · d••• hung for 2m 15s; the retry got no answer`, with `switch back` once the proxy offers d••• again; or first `! d••• got no answer · moves to k••• (3% used) on the next turn` |
| An account keeps failing | It rests. Its sessions move on their next turn if the proxy offers a non-resting account that can serve the model. | `! d••• resting after 2 failures · moves to k••• (3% used) on the next turn`; the Account card reads `resting, back in 4m` |

> [!NOTE]
> **If all accounts rest, a new session can still get a resting account.** On every client
> path, Quota Pilot ranks resting accounts behind any non-resting account that can serve
> the model. A rest alone does not mean quota is used up.
> See the [client checks](docs/stop-proof.md).
>
> Quota Pilot does not request a same-account retry for Codex sessions, resting accounts,
> HTTP errors or sign-in, quota, model or request failures. The proxy or client may still retry.
> A failure with no status that ends within a second, as when this machine loses its network,
> does not count toward a rest. See [how the proxy and Claude Code retry](docs/architecture.md#upstream-behaviour-it-relies-on).

In the desktop app the band draws cards in the app's own light or dark theme, with that account's
own quota (see [without the proxy](#with-and-without-the-band)):

<p align="center">
  <img src="docs/images/desktop.png" width="720" alt="The band in the desktop app: the signed-in account and model, its 5-hour and weekly use, the context and the cache, as cards with ring gauges">
</p>

When the next request cannot be served as asked, the band, the Ledger and
[`quota-session`](#in-a-terminal) give the same reason, with when to try again or what has to
change. None of them says a request was held back: it still goes where the original order sends it.

| Reason | The band and `quota-session` |
| --- | --- |
| The proxy holds back every account after a rate limit | `Quota Pilot · too many requests · try again in about 1 min; the quota is not used up` |
| The proxy holds back every account on its own cooldown | `Quota Pilot · the proxy holds back opus-5-5 on every account · wait for its cooldown to end, in about 3 min` |
| No account serves the model | `Quota Pilot · no account can serve fable-5-2 · pick another model` |
| The account given cannot serve, and when one can is not known | `Quota Pilot · not known yet when to try again · wait until an account succeeds once or a reading updates` |
| Every account rests | No row in the band: the original order stands, as the note above says. `quota-session` says `keeps the original account order, so it may still pick a resting account` |

### In the management panel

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
  [quota readings](docs/architecture.md#reading-quota) for missing limits and reset times.
- **Likely pick:** choose a model above the Ledger to see which account a new session would likely
  get and why, against the account ranked after it. Choose a session in use as well to see what its
  next request would meet, with its bound account and the one that would take over. The accounts
  follow that order, each with why it ranks there. A Claude account adds its extra usage reading as
  a line of its own: what was read, never an amount. Quota Pilot picks an account for its extra
  usage only under a payer rule. Choosing reads the pick and changes nothing. When
  every account offered rests, it says right under the heading that the original order stands and
  may still pick a resting account; when the proxy holds back every account, it says about how long
  its cooldown lasts. A time to try again reads as a clock and about how long until then; a time it
  does not know is left out, with what can bring it.
- **Usage:** cards for the 5-hour window, the week and Claude models' own weeks, added up as
  in the Ledger. Pick one to split it by project and session, over its current run or the last 7 or 30
  days, with tokens and the cache hit rate. **Weekly Fable** gives each share of Fable's own week.
  Point at a bar, or pick it, for its figures. Days follow your time zone.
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
  [providers whose quota is not read](docs/architecture.md#providers-whose-quota-is-not-read).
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
  four fields exactly as written, without the draft, defaults or the proxy's other keys, or says
  there is no exact backup. **Export draft** gives the draft at `plugins.configs.quota-pilot.policy`
  with where to put it and how to check it took effect. Neither changes the proxy.
- **Claude extra usage** in Settings. Search for `claude_extra_usage` and open the result to
  add the first [payer rule](docs/architecture.md#payer-rules). Choose an exact Claude model,
  a verified account and one caller's selector. Check the selector in a session you control.
  A label or request time alone cannot identify the caller. Only enable a permission with
  authority for possible charges from the account owner and everyone sharing the key.
  Manual and automatic permissions start off and reset when you change the scope. Both apply only in
  standard mode. Manual use also needs the session owner's **Prefer** choice for the next main
  turn. Exporting the draft grants nothing.
- **Local tools** (in Settings): setup examples to copy into your own clients, made from choices
  in the page, which sends nothing and asks for no key or address. For Claude Code, the
  `/config` steps for the band's [two settings](#configuration) under their own titles,
  the prompt cache lifetime as a separate `env` fragment for `~/.claude/settings.json`, where your
  own handoff prompt goes, and what changes through the proxy against a direct sign-in, each with
  how to undo it. For agents, the [`quota-pool`](#for-agents) call for the models, floor and window
  you pick: an empty floor asks for no verdict, 0 is a floor, and another window than the week adds
  why it needs `python3` and that an unsupported answer is never replaced by the weekly one. For
  Codex, [`quota-session`](#in-a-terminal)'s commands and, if you want it,
  [the footer's](#in-codexs-footer) steps. For Gemini CLI, the two `.env` lines that send it
  through the proxy with an API key, and how to undo them; the paths with no setup here (Sign in
  with Google goes to Google directly, Vertex AI is not verified through the proxy); and Usage,
  as its extension stays off while none is verified. Each client is set up on its own, and
  Restore defaults leaves these choices as they are.
- **Refresh:** checks enabled Claude and Codex accounts due for an update. It waits up to
  20 seconds for quota reads. A pick or `quota-pool` timing out first cannot cancel a shared
  request. The Ledger keeps the last valid reading and shows its age. After success or a
  rate limit, Refresh skips that read for one minute from the request start.
  Sign-ins to the same [verified seat](docs/architecture.md#reading-quota) can share one
  request. For Codex, both workspace and user IDs must match. Refresh distinguishes a timeout
  checking sign-in details from a missing account list. If a shared read fails, Refresh lists
  the affected sign-ins and the reason. For a 401 or 403, check the one sign-in named in
  the message. Only its token was refused.
  The plugin [checks sign-ins separately](docs/architecture.md#management-routes-and-the-page)
  until every refused sign-in still enabled has read usage successfully with its own token.
- **Failures and moves:** a session's detail lists its failed requests, retries and account moves,
  each with its time and model; a session whose every request failed still gets a row, `no
  successful request`.

![Projects and sessions behind Claude's Fable week, tagged by device and by what ran them, with what Fable had used before its first reading](docs/images/projects.png)

### Serving accounts

From 0.5.0, use the management key to request a
[snapshot for one model](docs/architecture.md#serving-accounts). To check Astra, send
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
shows categories and when they were read (`read_at`, `stale`), never an amount. A payer rule is required
for a preference (see the policy file below). The reading stays in memory.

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

### For agents

`quota-pool` is a command for agents, with a skill that tells them how to read it. One call prints
one JSON document: every account the proxy holds and, for each model asked, the accounts that serve
it, the weekly quota each has left, and a verdict against a floor.

```sh
quota-pool --model claude-opus-5-5 --floor 15
```

| `verdict` | Means |
| --- | --- |
| `enough` | At least one account that serves the model is read and has the floor or more left this week. |
| `short` | Every account that serves it is read, and each has less than the floor left. |
| `unmeasured` | The pool cannot tell, and `unmeasured_because` says why: an account not read, a name no account has registered, or the proxy's picture of its accounts not complete yet. |
| `not_pooled` | Only providers quota-pilot does not read serve it. |

Ask with a name the proxy lists for clients: the pool takes who serves a model from the names each
account has registered, and resolves no prefix or alias from the proxy's config. A listed alias
whose name hides the model family is judged on the all-models week alone.

The pool counts each [Claude seat or Codex workspace](docs/architecture.md#where-quota-went)
once, even when it reads users separately. Its figure combines held windows from every sign-in,
including disabled ones and those not registered for the asked model. Only enabled sign-ins
registered for the model can supply the counting row.

To decide on another window than the week, ask for schema 2 and name the window:

```sh
quota-pool --schema-version 2 --model gpt-6.3-astra --window 30d --floor 15
```

A window is named by its duration (`5h`, `7d`, `30d`), with `@family` for a model's own week
(`7d@fable`). Each model lists the windows its accounts hold. A name it does not hold answers
`unknown_window` and one that matches two limits of an account `ambiguous_window`, both without a
verdict. The answer also gives where a new session would most likely go and why, account by
account. Schema 2 reads a resource of its own and never falls back to the weekly verdict: against
an older quota-pilot it exits with `POOL_SCHEMA_UNSUPPORTED`. The weekly call above stays as it is.

To read one session of your own instead of the pool, name it by its canonical id:

```sh
quota-pool --session claude:<Claude Code session id>   # or codex:<Codex thread id>
```

The answer has that session alone, masked as the band shows it: where its next turn goes and the
account that would take over, what served the last turn, its context, cache and notices, and the
pool beside it. A key reads a session only after one of its own main turns there succeeded and while
no other key has been served under it. Otherwise `session` is `null`, `reason` says why, and the
pool is still there. The command only reads. Against quota-pilot 0.4.1 or older it exits with
`SESSION_NOT_SUPPORTED` and never reads the band's snapshot instead.

<details>
<summary>Install the command and its skill</summary>

```sh
mkdir -p ~/.local/bin && curl -fsSL https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-pool -o ~/.local/bin/quota-pool && chmod +x ~/.local/bin/quota-pool
npx skills add kuan0808/cliproxy-kit --skill quota-pool -g
```

It needs quota-pilot 0.2.1 or newer, `bash` and `curl`, with `~/.local/bin` on your `PATH`. It
takes the proxy and its client key from `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, which a
Claude Code session has after step 3; anywhere else, such as Codex, set `QUOTA_POOL_URL` and
`QUOTA_POOL_KEY`. `quota-pool --help` says the rest. Schema 2 also needs `python3`, which checks
the answer before the command prints it. Schema 2 and `--session` need a quota-pilot newer than
0.4.1.

</details>

### In a terminal

`quota-session` shows one session of yours, the reason its next request cannot be served when
there is one, and its provider's accounts with their ids. It can move the session's next request
to another account of the same provider, after you say yes:

```sh
quota-session show --session claude:<session id>         # or codex:<thread id>
quota-session watch --session claude:<id>               # again whenever it changes
quota-session switch <account id> --session claude:<id>  # asks [y/N] first
```

It takes the proxy and key as `quota-pool` does; `QUOTA_SESSION` can name the session. A switch
takes the account's id as `show` prints it, never a number or a label. It asks at a terminal and
never from a pipe or a script. The proxy checks the account when the switch arrives, so a stale
read or an account that cannot serve is refused and the session stays where it was. A request already running stays on its account. It changes no provider.
With `QUOTA_SESSION_PROJECT=1`, run inside a git repository, it also tells the proxy that
repository's name and `origin` remote, for the session your key owns only, so Usage files a
session without the band under its project. The band, then a folder on the proxy's machine, still
place a session first. It sends no path, title or prompt.
Against quota-pilot 0.4.1 or older it shows the accounts alone and says switch is not available.
`--help` says the rest; [the details](docs/architecture.md#the-terminal-command).

<details>
<summary>Install the command</summary>

```sh
p=darwin_arm64   # or darwin_amd64, linux_amd64, linux_arm64
curl -fsSLO https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-session_$p.tar.gz
curl -fsSLO https://github.com/kuan0808/cliproxy-kit/releases/latest/download/checksums.txt
# on Linux, use sha256sum in place of shasum -a 256
shasum -a 256 -c --ignore-missing checksums.txt &&
  tar -xzf quota-session_$p.tar.gz && quota-session/setup install --link
```

It needs Python 3.9 or newer as `python3`. `setup` checks each file against the archive's manifest,
puts the version in `~/.local/share/cliproxy-kit/quota-session/` (under `$XDG_DATA_HOME` when set)
and links `~/.local/bin/quota-session` to it. Without `--link` nothing goes on your `PATH`: run the
command by the path `setup` prints. `setup` never replaces a `quota-session` it did not add, says
when `~/.local/bin` is not on your `PATH` or another `quota-session` comes first, asks the proxy
nothing and writes no key.

Afterwards `setup` is `~/.local/share/cliproxy-kit/quota-session/current/setup`:

| To | Run |
| --- | --- |
| Update | The lines above again. The link and the footer's entry follow the version in use. |
| Go back | `setup rollback` uses the version before again. For an older one, run `setup install` from its archive, under `releases/download/v<version>/`. |
| Check it | `setup doctor`: the files against their manifest, the link, `PATH` and the footer's entry, offline. |
| Remove it | `setup remove`: the link and the footer's entry while they are still the ones it added, then its folder. `--link` or `--codex` removes only that. An entry you changed that still runs this copy keeps the folder: take it out first with `codex mcp remove quota-pilot`. |
| Fix `command not found` | Add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` or `~/.bashrc` and open a new terminal. |

From a clone, `python3 scripts/quota-session.py` runs the same command.

</details>

#### In Codex's footer

Codex CLI 0.177.3 can show the same session under its prompt, read only:

```text
Quota Pilot  x•••  gpt-6.3-astra  read 3 min ago
```

That is the account the thread is on, the model it was served (`gpt-6.2-sol for gpt-6.3-astra` when
routed) and how old that account's quota reading is, or the stop reason in its place when there is
one. Until the thread's first turn through your key succeeds it shows `pool only`, the Codex
accounts, the model and why; against quota-pilot 0.4.1 or older, the accounts, the model and a note
to update. Codex gives the footer one row, up to three in a tall terminal, and cuts the rest. It has
no button: a switch stays with `quota-session switch`, which the footer shows at once.

<details>
<summary>Turn it on</summary>

1. With [the command installed](#in-a-terminal) and `codex` on your `PATH`, add its server:

   ```sh
   ~/.local/share/cliproxy-kit/quota-session/current/setup install --codex
   ```

   It adds this table to `~/.codex/config.toml` (under `$CODEX_HOME` when set), at the installed
   copy's path, leaves every other line as it is, and has Codex read it back:

   ```toml
   [mcp_servers.quota-pilot]
   command = "/Users/you/.local/share/cliproxy-kit/quota-session/current/bin/quota-session"
   args = ["statusline"]
   env_vars = ["QUOTA_POOL_URL", "QUOTA_POOL_KEY", "ALLOW_HTTP"]
   ```

   A `quota-pilot` server already there, such as one written by hand from an older README, stays:
   take it out with `codex mcp remove quota-pilot`, then run `setup install --codex` again.
   Codex hands the server only the variables it names, and skips one that is unset: export the
   address and key before you start Codex, or add their values yourself in an `env = { … }` line,
   after which `setup` leaves the entry to you.
   A Codex that shares a background app server takes them from the shell that started it, until
   `codex app-server daemon restart`; an `env` line does not depend on that. `ALLOW_HTTP` passes on
   the [plain http](#where-the-proxy-runs) choice `show` and `watch` take.

2. In Codex, open `/experimental`, turn on **Custom status line**, and restart Codex.
3. Open `/statusline`, choose **Choose a status line provider**, then **Quota Pilot**.

Codex asks for the footer about once a second; the server asks the proxy at most every 10 s for each
thread, and at once after a switch, a model change or the end of a turn. A proxy that does not
answer within 5 s leaves the last reading marked `stale`, or shows `error` when there is none.
Codex's `notify` and hooks stay as they are. Without the experimental setting, in an older Codex or
in `codex exec`, nothing shows and `show` and `watch` work as before. To remove it, pick the default
under `/statusline`, then run `setup remove --codex`.

</details>

### Good to know

- **A window that starts over** before its reset, as after a plan change, counts from then; the use
  before stays in the 7- and 30-day views.
- **A reset in place** can clear the proxy's cooldown once if quota remains before the scheduled
  reset. Usage polls or response headers must show both the high and a drop of more than
  five percentage points for the same account, limit and plan. The Ledger shows the wait.
  A matching reading by that method after a minute can confirm the drop early. Otherwise
  a qualifying drop settles after five minutes.
  [Cooldown rules](docs/architecture.md#the-proxys-cooldown-after-a-reset-in-place)
  explain which reset times and readings count.
- **The forecast is the pace continued,** not a guess at your week: it spends first the account
  whose week resets soonest, refills only the 5-hour and weekly windows, and counts each
  account as 100%, so it makes none for accounts on different plans. A model's week counts the
  accounts the proxy serves that model with. Fable's week before quota-pilot 0.2.3 recorded it
  is estimated from Fable requests and drawn dotted with **Details** on. See
  [quota left over time](docs/architecture.md#quota-left-over-time).
- **Fast modes:** Codex's Fast (`service_tier = "fast"`) uses included limits 2.5 times as fast, and
  counts so. Claude Code's `/fast` is billed to usage credits, not plan limits, so it counts for
  nothing; through a proxy Claude Code offers it only with `CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK=1`.
- **Several Codex accounts** take sessions the way Claude accounts do; moving to another provider is
  for Claude Code sessions only.

## Configuration

The four settings below stay editable on the panel's **Plugins** page or under
`plugins.configs.quota-pilot` in `config.yaml` until you add `policy`.

| Key | Default | What it does |
| --- | --- | --- |
| `min_five_hour_left_percent` | `25` | New sessions prefer accounts with at least this percentage of the 5-hour quota left, unless it resets within 30 minutes. The threshold does not apply to plans without a 5-hour limit. |
| `fallback_map` | none | What runs when a model is used up on every account, as `key: target`. The key is a provider or the start of a model id (the longest match wins). The target is a model id whose provider can be inferred, or `provider:model`; names that do not identify their provider need the latter, such as `claude:team-opus`. Examples: `claude-fable: claude-opus-5-5`, `claude: codex:gpt-6.1-sol`. A target on the same provider runs automatically. The session returns to the original model once it can serve again and the session has rested for an hour. Use `back` to end the current route early. The band can offer a target on another provider for you to choose. A target no account serves is not run, and the band and the page say so. |
| `idle_poll_minutes` | `10` | Minutes between [background quota checks](docs/architecture.md#reading-quota) while the proxy sees traffic. |
| `context_lengths` | built in | Context window per model, to tell whether a conversation fits another model. |

For a custom target whose context size is unknown, set `context_lengths` too. Fallback selection,
manual offers and automatic return follow the
[routing rules](docs/architecture.md#running-another-model-when-one-is-used-up). A `cross_provider`
line left from before 0.3.0 is ignored.

<details>
<summary>Optional policy file (v1, from 0.5.0)</summary>

**Before adopting v1**, back up the four settings above. Keep them if you rely on a fallback to
another provider or values such as a 90-minute poll interval. The band's mapped alert stays under
v1 only where these settings showed it and the policy's order still lists that target as an
`ask` step, and only when the plugin sees these settings give way to the policy. An
upgrade alone keeps the old first turn. Once v1 takes effect, a session header alone cannot
authorize an automatic first-turn fallback within a provider. That needs verified caller scope.
While v1 is active, this build blocks requests matching a saved automatic route. Use Back
in the band to remove that route. The manual switch menu remains available. A legacy
`fallback_map` is not read under v1. While the four settings run, Settings' draft starts from them
converted, and **Export draft** gives it: each key keeps the models it decided as a prefix, its
chain is written out up to the first model on another provider, which stays an `ask` step, and the
page names every key it cannot say as it ran. Conversion never widens what these settings allowed:
they stop at a fallback no account serves, where v1 skips it and tries the next, so a chain with two
automatic fallbacks waits until you change the entry from the first to the second, for example to
the other provider's model the chain reached, which keeps its alert; add later steps in the policy
afterwards. A value v1 cannot hold, such as a 90-minute interval, stays as written and is named
with its range until you change it; nothing is rounded.

1. Under `plugins.configs.quota-pilot`, add `policy: {version: 1}` for the
   [shipped defaults](plugin/policy/default.yaml). You can set `idle_poll_minutes` from 1 to 60,
   `min_five_hour_left_percent` from 0.01 to 99.99 in hundredths, `context_lengths`, and
   `recovery` inside `policy`: `retry_window_seconds` from 0 to 10 (0 turns the retry off),
   and `rest_window_minutes`, `first_rest_minutes` and `max_rest_minutes` from 1 to 60, the first
   rest at most the longest. `claude_extra_usage` lists payer rules, none by default. Each names an
   account that may pay with Claude extra usage by its `account_reference` from the Ledger, the
   exact model (no `[1m]` or `(high)` suffix, wildcard or alias), `mode: standard` and the caller's
   selector in `payer_scope` (`sel-` and 24 hex digits, never a key or a label). `manual` and
   `automatic` stay off unless set to `true`. With `automatic: true`, a standard main turn of that
   caller naming only covered models, whose offered accounts are all used up on included quota,
   runs on that account while its fresh reading shows extra usage on with some left. Removing the
   rule, or a rejected reload, ends that at the session's next such turn. A usable included account
   always comes first. With `manual: true`, the verified session owner can send a
   [conditional choice](docs/architecture.md#manual-extra-usage) with **Prefer** on the band. It sends
   nothing and expires in 10 minutes. Only the next main turn's first pick can use it, after
   checking every named model and every offer again. Even a low, unknown or stale included
   reading takes precedence. The band explains why the button is hidden and shows the owner
   the session's selector unless multiple callers used it. List the selectors with
   `GET /v0/management/quota-pilot/selectors`. `account_order` ranks a provider's equally ready
   accounts: `claude: {by: most_left}`, or `by: listed` with `accounts` copied from the Ledger's
   "Account references for a settings file" (see
   [Account order](docs/architecture.md#account-order)). An account ready only because its 5-hour
   window resets within `refill_soon_minutes` still ranks under `most_left` by what that window
   reads. `switching` sets `refill_soon_minutes` (0 to 60), `move_after_idle_hours` and
   `return_after_idle_hours` (0 to 23). `fallback_map` gives each requested model its own
   replacement order of up to 8 steps, such as
   `'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]`. A key is
   `provider:model`, `provider:prefix*` or `provider:*`: the exact key wins, then the longest
   prefix. An empty list means no replacement, and deleting a key lets a broader one apply. Only
   a verified caller's main turn walks the order, and only once every account serving the
   requested model reads fresh as used up and no extra usage payer rule above can serve it. Each
   `auto` step on the same provider runs when an enabled account serves it and the conversation
   fits, unless every account serving it reads as used up; an unread quota does not skip it. A
   step that cannot be judged, an `ask` step, or a step on another provider (not run yet) ends the
   walk. The replacement never follows its own model's order. A running replacement that an edit
   no longer lists as an `auto` step ends at the session's next request. The checker
   rejects a step naming its own key's model, duplicates, automatic cycles, malformed keys,
   automatic steps to another provider, unversioned names such as `claude-opus-latest`, and more
   than 256 keys. `transfer.mode` limits the band's two existing manual routes and adds none:
   `suggest` (the default) keeps the switch menu and the mapped alert above, `manual` keeps the
   menu alone, and `off` turns away every route to another provider, even from an older band,
   while Back and the account switch still work. `remind_below_percent` (0 to 50, `suggest`
   only) is accepted but sends no reminder yet. See
   [Transfer mode](docs/architecture.md#transfer-mode) and the
   [example](plugin/policy/example.yaml).
2. From `plugin/`, run `go run ./cmd/check-policy < snippet.yaml` on the plugin settings alone,
   including the `policy:` key, before applying them. This catches duplicate keys a host may
   discard. With the management key, the running proxy's `validate` and `preview`
   [policy operations](docs/architecture.md#policy-operations) give the same digest and show
   which account and model a named request would get under the draft, with each replacement step
   and why, without writing anything. `validate` names every problem at once and the checker the
   first. The page's **Settings** view runs the same checks on a draft you stage there.
   The panel hides all four fields on registration while `policy` is present.
   Editing is file-only. A cached form cannot override the policy.
3. After reload, check the authenticated [snapshot](docs/architecture.md#policy-files).
   Confirm that `policy.mode` is `policy`, `policy.digest` matches the checker's digest and
   `policy.rejection` is absent. The default digest alone can also mean no policy was loaded.
   Check `policy.ignored_fields` for leftover settings. A rejection appears in the Ledger and
   leaves the last good settings in effect for that `boot_id`, except their payer rules, which
   stay suspended until a valid reload. If the first load fails, the
   plugin uses basic defaults and disables automatic fallback. Sessions with saved
   automatic routes continue on the requested model.

> [!IMPORTANT]
> The extra usage preference is proven on CLIProxyAPI 8.1.23 only. On 8.0.66 to 8.0.69 a pick
> carries no request id, so the preference never acts there and the session says why
> (`extra_pick_unjoined`). It is supported only where the proxy's settings leave the model, betas
> and speed of Claude requests as the client sent them: `anthropic-beta-append`,
> `anthropic-beta-strip`, `payload`, `oauth-model-alias` and `server-side-fallback` change a
> request after its account is picked, where quota-pilot cannot see it, and can make a covered
> request draw on a model or context size no rule names. See
> [Payer rules](docs/architecture.md#payer-rules).

To restore panel editing or downgrade to 0.4.1, remove `policy` and restore the original fields
together. Verify the mode and the four controls before downgrading. Leaving both formats in
place can revive stale values on an older plugin. Settings' **Export current settings (backup)**
gives those original fields, as the file holds them, before you adopt a policy. The full order is
under [Update and uninstall](#update-and-uninstall).

</details>

<details>
<summary>The panel's routing page (路由編排) and quota-pilot</summary>

quota-pilot picks the account of every Claude Code and Codex session. The routing page still decides
requests without a session, such as a script calling the API, and providers quota-pilot does not
read. Its preview does not know quota-pilot is there.

| On the routing page | For a session quota-pilot picks for | Set it to |
| --- | --- | --- |
| Tiers (首選, 備用) | Ignored: a new session can get a 備用 account while 首選 is healthy | Every account in one tier; disable an account to keep sessions off it |
| 同層分配 | No effect | 輪詢, the default |
| 加權輪詢 with a weight of 0 | The account is hidden, as if disabled | Only to hide that account |
| 啟用會話親和性 | No effect: quota-pilot binds sessions itself | Off |
| 故障轉移: 重試輪數, 每輪最多憑證 | Needed: the retry inside a request runs in these rounds | 3 and 不限, the defaults; never 0 rounds |

For a fallback such as `claude-fable: claude-opus-5-5`, also turn on the proxy's per-model cooldown
for Claude (`upstream.claude.model-level-cooling: true`), or one Fable refusal holds the whole
account back. The Ledger says beside such a rule when the setting is off or cannot be checked.

</details>

The band's settings are in Claude Code's `/config`, and asked for when it is installed:

| Setting | Default | What it does |
| --- | --- | --- |
| Suggest a handoff at | `60` | Context used, in percent, at which the row suggests a handoff. `0` never suggests it. |
| Ask before a switch above | `100000` | Conversation size, in tokens, from which a switch or route picked while the cache is warm says first what it costs. `0`: any size. |

Costs are Anthropic's and OpenAI's API list prices, for comparison: a subscription is not billed per
token. A model without a known price shows tokens only.

#### Your own handoff note

A handoff note follows a prompt. To write it your way, put your own in
`~/.claude/quota-band/handoff-prompt.md` (under `CLAUDE_CONFIG_DIR` when you set one): it is read
at each handoff, so an edit needs no reload, and an empty file, or none, goes back to the built-in
prompt. Claude's latest reply and a message you hand off with still follow it.

<details>
<summary>The built-in prompt, to start from</summary>

```text
Write a handoff note so a new session can carry on this work without this conversation.
Use these sections, in this order, each as a markdown heading:
Goal (what the user wants, and why);
Done (what was finished, and how it was verified);
Not done (what is left, and what was tried that failed);
Changes (each file touched, and what changed in it);
Watch out (decisions made and why, and the limits and preferences the user stated, in their words where it matters);
Next step (the one exact next action).
Be specific: paths, commands, names, numbers. Write in the language the user writes in. No preamble.
```

</details>

## What it changes

| Where | What | To undo |
| --- | --- | --- |
| CLIProxyAPI's `config.yaml` | `plugins:` turned on, the store, and quota-pilot's settings | Remove them. |
| `~/.cache/cliproxy-kit/` of the proxy's user | State, the request log and what is known of each session (mode 0600; client keys as hashes only) | Delete the folder. |
| `~/.claude/settings.json`, on each machine with Claude Code | The `env` keys of step 3, and `cliproxy-kit` under `extraKnownMarketplaces` | Take `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_PROMPT_CACHE_TTL`, `ENABLE_TOOL_SEARCH` and `ENABLE_CLAUDEAI_MCP_SERVERS` out of `env`, and `cliproxy-kit` out of `extraKnownMarketplaces`. A `settings.json.bak-<time>` copy is the file before one run of the script: putting it back also undoes every later change. |
| Claude Code's plugins | The `cliproxy-kit` marketplace and `quota-band` | `claude plugin uninstall quota-band@cliproxy-kit`, then `claude plugin marketplace remove cliproxy-kit` |
| `~/.cache/cliproxy-kit/handoff/`, beside the band | The notes handoffs wrote | Delete the folder. |
| `~/.codex/config.toml` (optional) | The model provider of step 4, the hooks of quota-pilot 0.2.x, and the [footer's server](#in-codexs-footer) | Remove them; `setup remove --codex` removes the footer's server. |
| `~/.local/share/cliproxy-kit/quota-session/` (optional) | The [terminal command](#in-a-terminal): the version in use and the one before | `setup remove` |
| `~/.local/bin/quota-session` (optional) | A link to the command's version in use | `setup remove --link` |
| `~/.cache/cliproxy-kit/session-switched` (optional) | An empty file `quota-session switch` touches, so Codex's footer reads the session again | Delete the file. |
| `~/.local/bin/quota-pool` (optional) | The [agents' command](#for-agents) | Delete the file. |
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
  `quota-session` when you run [its install lines](#in-a-terminal) again.
- **From 0.4.1 to 0.5.0:** one installation for every part. quota-pilot picks as before until you
  adopt a policy yourself.
  1. Check which CLIProxyAPI runs: the panel shows it, while Homebrew lists every version
     installed. 8.0.66 or newer needs no update or restart; it is still the oldest supported.
     Then update quota-pilot from the panel's Plugin Store; the store loads it without a restart.
  2. Update the band: `claude plugin update quota-band@cliproxy-kit`, then `/reload-plugins`.
  3. Optional: run the two `quota-pool` install lines again, and install
     [`quota-session`](#in-a-terminal).
  - **New:** the page's **Settings** view previews a policy and exports it, with a backup of what
    the file holds; it saves nothing, as no CLIProxyAPI has yet shown a guarded save (Troubleshooting,
    `Export only`). Policy v1 adds account order and a replacement list per model. The Ledger gives
    the likely pick and why. `quota-pool --schema-version 2` and `--session`, `quota-session` and
    Codex's footer, and Gemini usage. [What runs where](docs/architecture.md#what-this-release-runs-where)
    lists what is checked and what is not available yet: new cross-provider routes, reminders,
    stopping a new session when every account rests, and direct save.
  - **Changed by default:** nothing while the file keeps the four settings: the same picks,
    fallbacks, panel fields, band alert, switch menu and Back. The panel's sidebar description
    names the fourth view. Usage shows a repository the band names by its remote under the
    remote's name, so a copy a tool keeps in a folder named by a hash shows as the repository.
  - **Why 0.5.0:** adopting policy v1 adds a condition. An automatic first-turn fallback within a
    provider then needs the caller scope the proxy derives from a client key: a request that names
    its session by the header alone, such as through a proxy that asks for no key, gets the model it
    asked for. The upgrade alone keeps the 0.4.1 behaviour.
  - **To undo,** in this order: put back the four settings from **Export current settings
    (backup)** and remove `policy` in the same edit; check, still on 0.5.0, that the snapshot's
    `policy.mode` is `legacy` with no `ignored_fields` and the panel lists the four fields; then
    install quota-pilot 0.4.1 from its release as in the [Quick start](#quick-start)'s **Install by
    hand**, which restarts CLIProxyAPI and interrupts every request in flight. The 0.5.0 band,
    `quota-pool` and `quota-session` keep working with it (`quota-session` lists the accounts,
    without switch); `setup rollback` or `setup remove` undoes the terminal command. Usage history
    and each session's account carry over both ways. A session 0.4.1 last saved stays
    `unattributed` to `quota-session` and `--session` after you update again: start a new session
    to read one.
  - **0.4.1 with `policy` left in** ignores it and runs its defaults: no fallback, a 10-minute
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
    this README's words (額度, 帳號, 時段, 外掛, session, 用完).
  - **Gone:** Usage's big total and its legend, which the window cards replace; the `5-hour window`
    range, now the 5-hour card; the Usage table's Accounts column, now in a session's detail.
  - **To undo:** install quota-pilot 0.3.0 by hand from its release (step 1).
- **From 0.3.0:** update quota-pilot from the Plugin Store and the band with `claude plugin update
  quota-band@cliproxy-kit` together.
  - **Gone:** `switch to k•••` on a waiting turn; `/hold-cold`, `/keep-warm`, their `/config`
    settings and `QUOTA_BAND_UNATTENDED`; `cross_provider: auto`; and the Codex hooks. Settings that
    still name them load and are ignored. Remove the two Codex hooks from `~/.codex/config.toml`:
    they now end with code 22.
  - **Changed by default:** a lost connection, a time-out or a hang is retried once, at once.
    After a failure with a status, [failover](#when-an-account-fails) no longer waits for the
    proxy's pause to end. A failure with no status that ends within a second no longer rests
    the account. A fallback to a model no account serves is not run, and the band and the page say so.
  - **New:** a move the proxy made by leaving an account out says which refusal it followed; the
    band has prices for `gpt-6.3-astra`, `gpt-6.2-astra` and `gpt-6.2-sol`; quota-pilot is checked
    on CLIProxyAPI 8.1.23.
  - **To undo:** install quota-pilot 0.2.5 by hand from its release (step 1). This band works with
    it, without what is gone above.
- **From 0.2.5:** the Forecast chart is plainer: one pooled line, dashed ahead, a point with one line
  of words where it runs out, and the pace in one line above. Each account's line, every account
  full and the marks move behind a **Details** switch on each card. Update quota-pilot from the
  Plugin Store; nothing changes for the band.
- **From 0.2.4:** the page gets a third view, [Forecast](#in-the-management-panel): each provider's
  weekly quota left over time, how fast it goes and when it runs out, and the Ledger says when under
  each provider. Update quota-pilot from the Plugin Store; nothing changes for the band.
- **From 0.2.3:** update quota-pilot from the Plugin Store and the band with `claude plugin update
  quota-band@cliproxy-kit`. This version introduced [cooldown clearing after a reset in
  place](docs/architecture.md#the-proxys-cooldown-after-a-reset-in-place). After a quiet spell,
  new sessions prefer accounts with quota left. A switch pressed on the band while a read of the
  proxy fails goes with the next read, not lost. The page's plugin error shows when it happened and
  clears once what failed works again. `scripts/install-plugin.sh` now asks before it restarts the
  proxy (`--yes` does not ask), and the scripts never send a key through `http_proxy` to a local
  proxy.
- **From 0.2.2:** a Claude Code 2.1.328 session through the proxy shows its project again, not
  "Unsorted": update quota-pilot from the Plugin Store. Nothing changes for the band.
- **From 0.2.1:** agents can read the pooled quota with [`quota-pool`](#for-agents): update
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
  `~/.local/share/cliproxy-kit/quota-session/current/setup remove` removes the terminal command and
  its footer, then undo the rest as the table above says.

## Troubleshooting

| You see | Do this |
| --- | --- |
| After going back to 0.4.1, a used-up model no longer falls back and the panel lost your four values | 0.4.1 ignores `policy`. Put the four settings back from your backup and remove `policy` in the same edit ([Update and uninstall](#update-and-uninstall)). |
| Settings says `Export only` | No CLIProxyAPI has shown yet that a save is checked against the file as it is written and then runs. Use **Export draft** and edit `config.yaml`, or keep editing the four settings on the panel's **Plugins** page. |
| The store install fails | The panel waits 30 seconds for the 2 MB download from GitHub: install by hand (step 1). |
| The band in the desktop app shows no quota yet | The app's session reports its limits with its first reply. |
| No quota-pilot page under Plugins | Refresh the panel, and check `plugins.enabled: true`. |
| After a reset you asked for, the proxy still refuses the account (`All credentials for model … are cooling down`) | After an idle spell, press **Refresh** to read the current quota. Refresh again after a minute to confirm a drop seen by polling, or wait five minutes for a drop seen in response headers. Check for a failed read or a changed plan or window. An older valid reading of the same window can still establish the previous high. |
| The proxy's log says `plugin schema version 10 is not supported` | CLIProxyAPI 8.0.48 or older does not load this quota-pilot: update CLIProxyAPI to 8.0.66 or newer and restart it. |
| The band says quota data comes once this key has sent a request | Send one prompt: the proxy has not accepted that key for a request in the last week. |
| The page or the band is slow while the Mac is busy | Homebrew runs the proxy as a low-priority service. Add `ProcessType` `Interactive` to `~/Library/LaunchAgents/sh.brew.cliproxyapi.plist` (`plutil -replace ProcessType -string Interactive <file>`), then load it again with `launchctl bootout gui/$(id -u)/sh.brew.cliproxyapi` and `launchctl bootstrap gui/$(id -u) <file>`. `brew services restart` writes the file anew. |
| Codex sessions are missing from the page | Codex does not use the proxy yet (step 4). |
| With **Details** on, the Forecast line is faded and dashed overnight | No reading came: polling pauses after 15 minutes without requests, and the line keeps each account's last reading until the next one. Nothing to do. |
| Codex says a hook exited with code 7 or 22 | quota-pilot 0.3.0 has no Codex hooks: remove the two from `~/.codex/config.toml`. |
| An account has no 5-hour window | Press **Refresh** and check for a failed read. A no-limit note means the plan has no such limit. Without that note, the window may still be unread. See [band quota tiles](#in-claude-code) and [quota readings](docs/architecture.md#reading-quota). |
| The band has no `Weekly Fable` tile | From 0.1.19 a proxied Claude account with no 5-hour limit shows Fable in the freed place for every model, regardless of which limit has less left. Plans with a 5-hour limit keep the existing two tiles and show the model's weekly limit only when tighter. Codex accounts and direct logins have no separate Fable tile; Claude Code reports no Fable limit for direct logins. |
| A session on Fable stops when Fable's weekly limit runs out | With [legacy settings](#configuration), add `claude-fable: claude-opus-5-5` to `fallback_map`. Set `upstream.claude.model-level-cooling: true` so a refusal on Fable doesn't block every model on that account. With v1, use `back` if a saved route is suspended, then add `'claude:claude-fable*': [{provider: claude, model: claude-opus-5-5, mode: auto}]` to `policy.fallback_map`. |
| Usage's `Weekly Fable` is mostly `Used before the first reading` | quota-pilot logs Fable's readings from 0.2.3 on. What Fable had used by an account's first reading cannot be split by project or session; it stays one row, and its days hatched, until that account's Fable week resets. Nothing to do. |
| The ledger has no `Weekly Fable` meter | Press **Refresh** and check any read failures. A no-limit note naming Fable means the displayed accounts report no separate Fable quota, so Fable uses their week. Without that note, its limit may still be unread. See [quota readings](docs/architecture.md#reading-quota). |
| The band says `Switched d••• → k••• · reason not recorded` | quota-pilot is older than the band and does not record why a session moved: update it from the panel's Plugin Store. |
| A fallback rule says `no account serves it` | No enabled account has registered the target model: sign in an account whose plan serves it, or change the rule. `not checked` means the proxy has not listed the accounts' models yet, or an account lists none. |
| After this machine loses its network, sessions moved off their accounts | quota-pilot 0.2.x rested accounts after failures with no status; 0.3.0 does not count one that ends within a second. Update quota-pilot. |
| Claude Code shows `API error · Retrying` with `quota-pilot: … retrying it now` | quota-pilot keeps the request on the session's own account for one retry, so the prompt cache stays. The turn goes on there once the retry answers, or on the account named if it fails. |
| The band says `retrying it, 2m so far` | The retry hangs too. Esc and send again, and the session moves. |
| The band says `got no answer · moves to k••• on the next turn` | The retry after a hang got no answer; your next message goes to k•••. Nothing to do. |
| A request hangs for minutes | Through a proxy Claude Code has no first-byte limit, only its request timeout, `API_TIMEOUT_MS` (600 s by default). A shorter one ends a hang sooner, but also cuts off a slow first reply to a large cold prompt. Esc and send again moves the session. |
| After a lost connection Claude Code shows `API error · Retrying` with `503 auth_unavailable: quota-pilot: …`, not one long request | CLIProxyAPI 8.0.49 to 8.0.65 end a request quota-pilot keeps for a retry, so every retry is one of Claude Code's own: update CLIProxyAPI to 8.0.66 or newer. With `request-retry: 0` the proxy runs no retry round at all. |
| The Account card says `resting, back in 4m` | No action needed. The rest ends at the time shown or on the first success, whichever comes first. See [when the session moves](#when-an-account-fails). |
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
| Every verdict is `unmeasured` with `inventory` or `registry` | Retry in a minute. If an enabled account shows `registered_models: 0`, register a model for it or disable it. Otherwise check the host's account list and registry against the [pool membership rules](docs/architecture.md#the-pool). |
| A verdict is `unmeasured` with `name_not_registered` | No account has registered that name: ask with the name the proxy lists for clients, without an account's prefix. |
| A verdict is `unmeasured` with `unread` | No read account meets the floor, and some counting account is unread or none counts. Check `rows` for `counts` and `why_not`, and each account's `read_failure` and `windows` for `read_at` and `stale`. See the [weekly figure rules](docs/architecture.md#the-pool) for unsettled readings; **Refresh** retries due Claude and Codex readings. |

## Privacy and security

- **One owner.** Every client key of the proxy is trusted. Once the proxy has accepted a key for a
  request, it reads every account's quota (masked labels, no emails or paths) and each Codex
  account's credit balance. The key on a session's first successful request owns its
  [band controls](docs/architecture.md#management-routes-and-the-page), including naming
  the session and switching accounts. Another key sending the same session id gets the model
  it asked for, not the owner's route. The plugin keeps that link in memory, so after a restart
  it [holds again from the owner's next successful turn](docs/route-identity.md#compatibility-boundary).
  Avoid reusing Claude session ids across keys.
  Give keys only to people you would show your usage and your Codex credit balance to.
  A key removed from the proxy keeps reading both for up to a week. A proxy that asks for
  no key gives the same access to anyone who can reach it once it has served a request
  without a key in the last week. After keys are turned on, it keeps doing so until its
  first request with a key. Through
  [`quota-pool`](#for-agents), a key also reads how many models each account has registered,
  [read failures and timeouts](docs/architecture.md#the-pool), the providers of accounts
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
  quota-pilot never receives them. [Read deadlines and connection limits](docs/architecture.md#quota-band)
  keep the wait bounded when that address does not answer.
- **Behind keys.** The page carries no data: it reads everything through management routes, behind
  the management key. The band's and `quota-pool`'s routes need a client key the
  proxy accepted. The scripts and the commands here send a key to a proxy at `127.0.0.1` or
  `localhost` directly, never through `http_proxy` or `ALL_PROXY`, and read no `.curlrc`.

## Develop

```sh
cd plugin && go test ./...                                   # the plugin
cd ui && bun install && bun run verify                       # the page: tests, lint, types, build
cd mod && claude plugin test . && claude plugin validate .   # the band
python3 scripts/test_manual_routes.py                        # mixed bands and plugins, local v0.4.1 tag
python3 scripts/test_legacy_parity.py                        # an unconverted install against 0.4.1, local v0.4.1 tag
python3 scripts/test_upgrade_rollback.py                     # upgrade to this build and back, local v0.4.1 tag
python3 scripts/test_client_gate.py                          # every client and band on one fixture, local v0.4.1 tag
python3 scripts/test_quota_pool.py                           # the standalone CLI, from the repo root
python3 scripts/test_quota_session.py                        # the terminal command, against a stub
python3 scripts/test_quota_statusline.py                     # Codex's footer, against a stub
python3 scripts/test_quota_session_setup.py                  # its archives and setup, in throwaway homes
python3 scripts/test_install_plugin.py                       # the install script, against stand-ins
python3 scripts/test_connect_claude_code.py                  # the connect script, against a stub
```

`scripts/install-plugin.sh` installs a local build, and `python3 scripts/build-client.py <version>`
builds the terminal command's archives into `dist/`. `git config core.hooksPath scripts/git-hooks`
turns on a pre-commit check for credentials (PyYAML; Python 3.11+ to read Codex's config). A
`v<version>` tag publishes the release the store installs, and must match
`mod/.claude-plugin/plugin.json`; the release's notes are the tag's message (`git tag -a`), or the
tagged commit's for a plain tag. How the parts decide and what they store:
[docs/architecture.md](docs/architecture.md).

## License

[MIT](LICENSE). The page reuses styles and components of the CLIProxyAPI management panel, under its
MIT licence ([ui/LICENSE.panel](ui/LICENSE.panel)).

Not affiliated with Anthropic, OpenAI or the CLIProxyAPI project. Using subscription accounts through
a proxy may conflict with a provider's terms; check them first, and use this at your own risk.
