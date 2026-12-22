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
    <img src="docs/images/readme/band-light.png" alt="The quota band above the Claude Code prompt: a cold cache warning with its cost, the account, 5-hour and weekly use, context and cache">
  </picture>
</p>

The **quota band** sits above the Claude Code prompt. It shows your account, quota, context and
cache. If the next turn has to rebuild the cache, it first estimates the cost at API prices.

## Supported providers

<table>
  <thead><tr><th></th><th>One account per session</th><th>Chooses the account</th><th>Reads quota</th><th>Usage</th><th>Forecast</th><th>Replaces a used-up model</th><th>Extra usage, credits</th></tr></thead>
  <tbody>
  <tr align="center"><th align="left">Claude</th><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td></tr>
  <tr align="center"><th align="left">Codex</th><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>✅</td><td>credits shown</td></tr>
  <tr align="center"><th align="left">Google products</th><td>up to CLIProxyAPI</td><td>up to CLIProxyAPI</td><td>Antigravity Business</td><td>requests, tokens</td><td>no</td><td>no</td><td>no</td></tr>
  <tr align="center"><th align="left">Others</th><td>up to CLIProxyAPI</td><td>up to CLIProxyAPI</td><td>no</td><td>requests, tokens</td><td>no</td><td>no</td><td>no</td></tr>
  </tbody>
</table>

- **Google products** show usage only. The exception is a licensed Antigravity Business project: press **Refresh** to read its quota.
- **A provider that is not listed** keeps working. CLIProxyAPI chooses its account, and Quota Pilot only counts its requests and tokens.
- **Extra usage** is paid use beyond a Claude plan. Quota Pilot prefers it only under a [rule you write](docs/configuration.md#claude-extra-usage). Claude can charge for it even without one.

## What you get

### Know which account is next

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/ledger-dark.png">
  <img align="right" width="400" src="docs/images/readme/ledger-light.png" alt="Ledger: use of Claude's 5-hour, weekly and weekly Fable quota, and the likely next account with the reason">
</picture>

**Ledger** shows a model's likely next account and why.

By default a new session or review goes to the ready account whose weekly quota resets first. It
stays there to keep its prompt cache. It can move when you switch it, when that account runs out or
fails, or after an hour idle.

<br clear="all">

### See where your quota went

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/usage-dark.png">
  <img align="right" width="400" src="docs/images/readme/usage-light.png" alt="Usage: quota used each day, stacked by project, then each session's share of one weekly quota">
</picture>

**Usage** splits it by project, session and day.

See quota or tokens for the current window, 7 days or 30 days. **Across providers** follows a
session that moved from one provider to another.

<br clear="all">

### Know when it runs out

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/forecast-dark.png">
  <img align="right" width="400" src="docs/images/readme/forecast-light.png" alt="Forecast: Claude's weekly quota left over 7 days, then a dashed line to the time it runs out">
</picture>

**Forecast** draws the quota left and how fast it goes. It marks when quota runs out and when it
refills.

You pick the pace: from the last hour to the last week.

<br clear="all">

### Keep working when a model is used up

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/settings-dark.png">
  <img align="right" width="400" src="docs/images/readme/settings-light.png" alt="Settings: when Fable 5.2 runs out, Opus 5.5 takes over automatically, then Claude Code asks about gpt-6.3-astra">
</picture>

List [replacement models](docs/configuration.md#replacement-models) in **Settings**. None are preset.

Within one provider, Quota Pilot moves to the next model on the list by itself. It asks you before
it sends a Claude session to Codex.

<br clear="all">

## Quick start

You need [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66+ on macOS or Linux with
your accounts signed in, and [Claude Code](https://code.claude.com) 2.1.287+. This is a preview:
settings and data files may change before 1.0.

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
under **Plugins**.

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
    <img src="docs/images/readme/connect-light.svg" width="660" alt="Claude Code and Codex send requests to CLIProxyAPI, where quota-pilot keeps each session on one account. CLIProxyAPI chooses for Google and others. The band and commands read quota from quota-pilot.">
  </picture>
</p>

- **quota-pilot** is the plugin. It chooses accounts, reads quota, logs usage and adds the page.
- **quota-band** shows quota in Claude Code, where you can switch account or model.
- **quota-session** shows it in a terminal, where you can switch account. Codex can show it as a footer.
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
2. Run `claude plugin update quota-band@cliproxy-kit`, then `/reload-plugins`.
3. If you use them, install the [agent](docs/clients.md#for-agents) and [terminal](docs/clients.md#in-a-terminal) commands again.

**Uninstall** Quota Pilot from **Plugins** and run `claude plugin uninstall quota-band@cliproxy-kit`.
[Remove optional tools and undo local settings](docs/maintenance.md#what-it-changes) before you
delete any history.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No page under Plugins | Enable `plugins.enabled` and refresh the panel. |
| The band has no quota yet | Send a request through the proxy with the same client key. |
| Settings shows a rejection | Correct the marked field and save again. |
| The proxy has not confirmed a save | Press **Check again**. It does not write again. |

[All symptoms and fixes](docs/maintenance.md#troubleshooting)

## Privacy and security

> [!CAUTION]
> Using subscription accounts through a proxy may conflict with a provider's terms. Check them
> first, and use this at your own risk.

- **Use a proxy you trust.** Sharing a client key shares control. A removed key can read masked account usage and Codex credits for up to a week.
- **Before you choose another provider**, check who will receive the conversation and tool data. The choice covers the whole session, including titles and subagents.
- The plugin reads no client files. [What gets sent and stored](docs/maintenance.md#privacy-and-security).

## License

[MIT](LICENSE). The page reuses styles and components of the CLIProxyAPI management panel, under its
MIT licence ([ui/LICENSE.panel](ui/LICENSE.panel)). Not affiliated with Anthropic, OpenAI or the
CLIProxyAPI project.
