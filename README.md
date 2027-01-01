<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/hero-dark.svg">
    <img src="docs/images/readme/hero-light.svg" width="838" alt="Quota Pilot">
  </picture>
</h1>

<p align="center">
  <b>Keep each Claude Code or Codex session on one account.<br>See where quota goes and when it runs out.</b>
</p>

<p align="center">
  For people who use several subscription accounts through the <a href="https://github.com/router-for-me/CLIProxyAPI">CLIProxyAPI</a> proxy.
</p>

<p align="center">
  <a href="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml"><img src="https://github.com/kuan0808/cliproxy-kit/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/kuan0808/cliproxy-kit/releases/latest"><img src="https://img.shields.io/github/v/release/kuan0808/cliproxy-kit?include_prereleases&label=release" alt="latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license: MIT"></a>
  <img src="https://img.shields.io/badge/status-preview-orange.svg" alt="status: preview">
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start in 3 steps</b></a> ·
  <a href="#supported-providers">Supported providers</a> ·
  <a href="#guides">Guides</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
  <br>
  English · <a href="README.zh-TW.md">繁體中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/band-dark.png">
    <img src="docs/images/readme/band-light.png" width="838" alt="A Claude Code session with the quota band outlined above its prompt: the account, 5-hour and weekly quota left, context and cache">
  </picture>
</p>

The **quota band** sits above the Claude Code prompt. It shows your account, quota, context and cache.

## Supported providers

| | Claude | Codex | Other providers |
| --- | :---: | :---: | :---: |
| Keeps each session on one account | ✅ | ✅ | up to the proxy |
| Chooses the account | ✅ | ✅ | up to the proxy |
| Reads quota | ✅ | ✅ | no |
| Usage | ✅ | ✅ | requests, tokens |
| Forecast | ✅ | ✅ | no |
| Extra usage, credits | ✅ | credits shown | no |
| Quota by the prompt | with buttons | text only | no |
| Swaps out a used-up model | ✅ | ✅ | no |

- **Codex**: the last two rows are tested on Codex CLI 0.177.3 and 0.179.0 with simulated accounts. [Details](docs/clients.md#in-codexs-footer)
- **Any other provider** keeps working. Quota Pilot only counts its requests and tokens.
- **Extra usage** is paid use beyond a Claude plan. Quota Pilot prefers it only where you [allow it](docs/configuration.md#claude-extra-usage). Claude can charge for it even without one.

## What you get

### See quota where you type

Open **Switch** in Claude Code to compare accounts or change models. Choose **Quota** to see
the age of each account’s oldest reading. Choose **less** to see the account and model above
the remaining quota. Controls stay beside the model or move down when space is tight.
Narrow desktop windows start folded and remember your choice across turns.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/buttons-dark.png">
    <img src="docs/images/readme/buttons-light.png" width="838" alt="The quota band with its controls numbered: 1 switch account, 2 Codex, to change model, 3 hand off. The menu shows how much quota each account has left">
  </picture>
</p>

1. **Switch account.** Compare remaining quota and reset times before choosing an account.
2. **Change model.** Choose a model under `Codex ›` and review what OpenAI will receive before confirming.
3. **Hand off.** Claude writes a note and a new session starts from it. The band offers this when the context fills up, or when the next turn has to rebuild the cache, with the cost at API prices.

**Codex** has one read-only line under its prompt:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/codex-dark.png">
    <img src="docs/images/readme/codex-light.png" width="838" alt="Codex's footer, read only: Quota Pilot, the account, gpt-6.3-astra, 59% of the weekly quota left, its reset and the age of the reading">
  </picture>
</p>

It shows the account, model, quota left, next known reset and age of the reading. Run `quota-session switch` in a
terminal to switch account. [Setup and limits](docs/clients.md#in-codexs-footer)

### Know which account is next

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/ledger-dark.png">
  <img align="right" width="400" src="docs/images/readme/ledger-light.png" alt="Ledger shows remaining quota for four Claude accounts, three in use and one scheduled to return">
</picture>

**Ledger** shows the active session count, available accounts and remaining quota. If a
quota check returns 401 for one sign-in, Ledger still counts the account once through
another working sign-in. Signed-out
accounts and accounts paused indefinitely keep their readings but are listed below the total
as excluded. The total also excludes model quota that expires before you can use it.
During a proxy cooldown, Ledger shows the retry time when known. When a limit runs out,
**Back** marks the reset that lets the account serve again. Press its status or name to open
its choices. In **Settings**,
choose a model below the account order to see which account a new session would get and why.

By default a new session or review goes to the ready account whose weekly quota resets first, and
stays there to keep its prompt cache. It can move when you switch it, when that account runs out or
fails, or after an hour idle.

<br clear="all">

### Choose which accounts are used

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/settings-dark.png">
  <img align="right" width="400" src="docs/images/readme/settings-light.png" alt="Settings shows the account order, remaining quota and reset times">
</picture>

An account you switch off in **Settings** is not used, even when the others run out, unless you
[let it take over](docs/panel.md#in-the-management-panel).

It can come back by itself at its reset. Drag the accounts to set their order. Every change is saved
at once, and **Undo** takes it back.

<br clear="all">

### See where your quota went

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/usage-dark.png">
  <img align="right" width="400" src="docs/images/readme/usage-light.png" alt="Usage: quota used each day, stacked by project, then each session's share of one weekly quota">
</picture>

**Usage** shows which projects, sessions and devices used your quota. Choose the weekly limit
or a model such as Fable. On phones, the last activity appears below each share.

See the current window, 7 days or 30 days. To follow a session that switched providers,
select **All**, then **Across providers**.

<br clear="all">

### Know when it runs out

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/forecast-dark.png">
  <img align="right" width="400" src="docs/images/readme/forecast-light.png" alt="Claude’s weekly quota over the past seven days, with a dashed forecast showing upcoming resets">
</picture>

**Forecast** shows how long the remaining quota may last and when it refills. Fable also uses
Claude's shared weekly quota and pauses when the account hits its 5-hour limit. An account
without a separate Fable limit can still serve it on the shared week. Switch between the shared
week and Fable to see a forecast across Claude plans, including scheduled returns.
If a forecast is unavailable, the chart keeps the history and explains why.

Pick a pace and history range above the chart. **Details** shows each account's rate and
the times when a 5-hour limit could interrupt work.

<br clear="all">

### Keep working when a model is used up

When Quota Pilot confirms that weekly quota has refilled ahead of schedule, it automatically
asks the proxy to [lift the account's cooldown](docs/architecture.md#the-proxys-cooldown-after-a-reset-in-place),
even if the next reset moved later.

List [replacement models](docs/configuration.md#replacement-models) in **Settings**. None are preset.
A Claude session moves to the next Claude model by itself, once you also set
`upstream.claude.model-level-cooling: true` in CLIProxyAPI's `config.yaml`. Before it goes to Codex,
the band asks you.

## Quick start

You need [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66+ with your accounts signed
in, and [Claude Code](https://code.claude.com) 2.1.287+, on macOS, Linux or
[Windows](docs/install.md#on-windows). This is a preview: settings and data files may change before 1.0.

> [!WARNING]
> Check the running CLIProxyAPI version in its panel. Never start the `cliproxyapi` binary to check
> it: a second process deletes older plugin libraries from the running proxy's plugin folder.

**1. Install the plugin.** Add this to CLIProxyAPI's `config.yaml`:

```yaml
plugins:
  enabled: true
  store-sources:
    - "https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/registry.json"
```

Then open **Plugin Store** in the management panel, install **Quota Pilot** and refresh. Its page is
under **Plugins**. If no accounts are connected, choose **Connect account** on Ledger, Usage or
Forecast.

**2. Install the band.** In Claude Code:

```
/plugin marketplace add kuan0808/cliproxy-kit
/plugin install quota-band@cliproxy-kit
/reload-plugins
```

**3. Connect Claude Code.** On the machine where you run it:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh)
```

On Windows, run it in [Git Bash](https://git-scm.com/downloads/win), after `winget install jqlang.jq`.

It asks for one of the proxy's client keys and points Claude Code at the proxy. Start a new session:
the band shows your account.

<details>
<summary>Other ways to install and connect</summary>

- [Install by hand or from source](docs/install.md)
- [Connect Codex](docs/connections.md)
- [Use Docker or another machine](docs/connections.md#where-the-proxy-runs)
- [Add the terminal and agent commands](docs/clients.md)

</details>

## How the parts connect

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/connect-dark.svg">
    <img src="docs/images/readme/connect-light.svg" width="660" alt="Claude Code and Codex send requests to CLIProxyAPI, where quota-pilot keeps each session on one account. CLIProxyAPI chooses for other providers. The band and commands read quota from quota-pilot.">
  </picture>
</p>

- **quota-pilot** is the plugin. It chooses accounts, reads quota, logs usage and adds the page.
- **quota-band** shows quota and switches account in Claude Code.
- **quota-session** does so in a terminal, and draws the line under Codex's prompt.
- **quota-pool** tells an agent, in JSON, whether a model has quota left.

## Guides

[Install](docs/install.md) ·
[Configure](docs/configuration.md) ·
[Band](docs/band.md) ·
[Panel](docs/panel.md) ·
[Terminal, agents, Codex footer](docs/clients.md) ·
[Codex, Docker, remote proxy](docs/connections.md)
<br>To contribute:
[Architecture](docs/architecture.md) ·
[Build and test](docs/develop.md)

## Update and uninstall

1. Update Quota Pilot in **Plugin Store**. The proxy needs no restart.
   Only [updating again after going back](docs/maintenance.md#update-and-uninstall) can need one.
2. Run `claude plugin marketplace update cliproxy-kit`, then `claude plugin update quota-band@cliproxy-kit`,
   and `/reload-plugins` in open sessions.
3. If you use them, install the [agent](docs/clients.md#for-agents) and [terminal](docs/clients.md#in-a-terminal) commands again.

**Uninstall** Quota Pilot from **Plugins** and run `claude plugin uninstall quota-band@cliproxy-kit`.
[Remove optional tools and undo local settings](docs/maintenance.md#what-it-changes) before you
delete any history.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No page under Plugins | Enable `plugins.enabled` and refresh the panel. |
| The band has no quota yet | Send a request through the proxy with the same client key. |
| It stopped although other accounts have quota | Those accounts are switched off. Turn one on in **Settings**. |
| Settings could not load | Press **Retry** to read the settings and accounts again. |
| Settings takes a change back | It was not saved. The message says why. |
| The proxy has not confirmed a save | Press **Check again**. It does not write again. |

[All symptoms and fixes](docs/maintenance.md#troubleshooting)

## Privacy and security

> [!CAUTION]
> Using subscription accounts through a proxy may conflict with a provider's terms. Check them
> first, and use this at your own risk.

- **Use a proxy you trust.** Sharing a client key shares control. A removed key can read masked account usage and Codex credits for up to a week.
- **Before you choose another provider**, check who will receive the conversation and tool data. The choice covers the whole session, including titles and subagents.
- The plugin reads no client files. See [what gets sent and stored, including Windows folder permissions](docs/maintenance.md#privacy-and-security).

## License

[MIT](LICENSE). The page reuses styles and components of the CLIProxyAPI management panel, under its
MIT licence ([ui/LICENSE.panel](ui/LICENSE.panel)). Not affiliated with Anthropic, OpenAI or the
CLIProxyAPI project.
