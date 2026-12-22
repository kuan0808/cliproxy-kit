<p align="center">
  <img src="plugin/logo.svg" width="88" alt="cliproxy-kit">
</p>

<h1 align="center">cliproxy-kit</h1>

<p align="center">
  <b>Keep each Claude Code or Codex session on its account.<br>See where your quota went.</b>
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

Use several subscription accounts through [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).
**quota-pilot** adds a page to the management panel. **quota-band** shows quota above the Claude Code prompt.

- **Keep the prompt cache.** New sessions and reviews prefer a ready account whose weekly quota
  resets soonest by default. Stay on it until you need to move.
- **See what changed.** Track usage by project and session. Compare the likely next account
  with a draft policy before changing how requests run.
- **Work in the terminal.** Check a session, switch accounts or prefer one Claude account for a turn with
  [`quota-session`](docs/clients.md#in-a-terminal). Give agents a model's quota verdict with [`quota-pool`](docs/clients.md#for-agents).

<table>
  <tr>
    <td width="50%"><b>Usage</b>: 5-hour and weekly use by project, session and day</td>
    <td width="50%"><b>Ledger</b>: quota by account, model and time window</td>
  </tr>
  <tr>
    <td valign="top"><img src="docs/images/usage.png" alt="The Usage view: Claude's 5-hour, weekly and weekly Fable windows as cards, then the week split by project and session, by day"></td>
    <td valign="top"><img src="docs/images/ledger.png" alt="The Ledger with Fable 5.2 chosen: the likely next account and why, each account's rank, extra usage apart from quota, and weekly, 30-day and model limits"></td>
  </tr>
  <tr>
    <td colspan="2"><b>Forecast</b>: each provider's quota left, how fast it goes and when it runs out</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/forecast.png" alt="The Forecast view: Claude's weekly quota left over the last 7 days as one pooled line, then dashed a week ahead at the last 24 hours' pace, with when it runs out"></td>
  </tr>
  <tr>
    <td colspan="2"><b>Settings</b> lets you preview a pick, save changes and see when they take effect.</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/settings.png" alt="Claude account order and the predicted pick for Fable 5.2 in Settings"></td>
  </tr>
</table>

> [!NOTE]
> **Preview.** Settings and data files may change before 1.0. Claude and Codex accounts are
> supported; other providers keep CLIProxyAPI's own routing.

## Quick start

You need [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66+ on macOS or Linux with
your accounts logged in, and [Claude Code](https://code.claude.com) 2.1.287+. quota-pilot is checked
on CLIProxyAPI 8.0.66, 8.0.69 and 8.1.23.

> [!IMPORTANT]
> If you run a version below 8.0.66, update CLIProxyAPI first. quota-pilot does not load on CLIProxyAPI 8.0.48 or older,
> and on 8.0.49 to 8.0.65 it cannot keep a retry inside its request
> ([why](docs/adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)).

> [!WARNING]
> Check the running version in the panel. `brew list --versions cliproxyapi` lists installed versions.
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
  restart CLIProxyAPI. A restart interrupts all requests in flight.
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
[what each part does alone](docs/connections.md#with-and-without-the-band).

**3. Connect Claude Code to the proxy.** On the machine where you run it:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/kuan0808/cliproxy-kit/main/scripts/connect-claude-code.sh)
```

It asks for one of the proxy's client keys, checks the proxy accepts it, points Claude Code at the
proxy and installs the band if it is not there yet. Start a new session: the band shows the
account the proxy gave it.

Before [choosing another provider](docs/band.md#choosing-another-provider), check who will receive the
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

[Connect Codex](docs/connections.md) or [use Docker or another machine](docs/connections.md#where-the-proxy-runs).

## Use

### In Claude Code

The band shows your account, quota windows, context and prompt cache. Before a cold turn it
estimates the rewrite cost at API prices. Use `hand off` to start fresh from a summary, `quota`
to inspect limits, **Switch account** or **Change model** to choose another, and
**Back to requested model** to end a route.

When a model runs out, Quota Pilot tries your [replacement list](docs/configuration.md#policy)
in order. It skips unavailable models and stops if quota or fit is uncertain.
If the band asks about Codex, **Use** sends future turns with the full history to the
named model, including side requests. **Keep current model** declines for this episode.
**Back to requested model** ends the route. The failed turn is never replayed.

Before starting a session, choose a model
in the Ledger or run `quota-pool --model claude-opus-5-5` to check when to retry. Neither sends
a model request. If all accounts rest, starting now may still use a resting account. See [band controls](docs/band.md#in-claude-code) and [retries and rests](docs/band.md#when-an-account-fails).

### In the management panel

| To check | Open |
| --- | --- |
| Which account a model or session is likely to get and why | **Ledger** |
| Which projects and sessions used quota, including requests across providers | **Usage** |
| When service could stop, when quota runs out and when it refills | **Forecast** |
| How a policy would change the pick, or how to set up a client | **Settings** |

[Panel guide](docs/panel.md#in-the-management-panel) · [Serving accounts](docs/panel.md#serving-accounts).
For Google products, **View usage** opens that product's attempts and failures.
**Refresh** can also read verified Antigravity Business project limits. Other Google
sign-ins show usage only. CLIProxyAPI chooses the account.

### For agents

[`quota-pool`](docs/clients.md#for-agents) returns JSON. Ask for a weekly floor or check a specific window with
schema 2 and Python 3. A missing reading or unsupported window is no basis for a quota decision.

```sh
quota-pool --model claude-opus-5-5 --floor 15
quota-pool --schema-version 2 --model gpt-6.3-astra --window 30d --floor 15
```

### In a terminal

Under **Settings**, choose **Local tools** and pick a client. These examples stay on this device.
The band, terminal and Codex footer show the limiting window and its age, flag stale or incomplete
readings and distinguish the last account from the next selection. The band labels estimates.
After you change models in Codex, the footer shows the new selection and waits for matching quota data.
For Codex, use `show` to verify the live thread after the offline installation check.

[Install `quota-session`](docs/clients.md#in-a-terminal) to `show`, `watch` or `switch` an owned session between
turns. A switch needs confirmation and stays on the same provider. For a single Claude turn,
use `prefer` with an eligible account ID from `show`. Undo a pending choice with `cancel-preference`.
Both ask at a terminal. Press Enter to decline. `quota-pool --session` reads
the session as JSON. [Codex's optional footer](docs/clients.md#in-codexs-footer) is read-only.

## Configuration

In **Settings**, check the running values, edit a rule and press **Save**. Wait for **Applied**.
If another tab edited the same field, choose **Use saved value** or **Keep edit** before saving.
**Undo applied change** restores the previous settings with another checked save.
The same rules live under `plugins.configs.quota-pilot.policy`
in `config.yaml`. An authenticated first main turn can switch models within a provider.
Choose a different provider yourself in the band.

Set [Remind below](docs/configuration.md#low-quota-reminders) to 1–50% for one warning
when every account for your model is low or used up and some included quota remains.
The band or `quota-session` shows it on the next read. The default is 0 (off).

**Ledger** shows Claude's reported monthly limit, spend and balance beside included quota.
Select a percentage to open **Usage** for that account or group. Follow **Forecast** to see
the same limit and use **Back** to return with your filters. Comparable accounts show a mean
and a reading count. With no history for a limit, you can still see proxy activity.

In **Settings**, select a model and preview a new or active session. See which account
would be next, what rule won and whether the conversation leaves room for the reply.
The preview compares the draft with the running policy without moving a session.

[Configure account order, replacement lists, retries, rests and band settings](docs/configuration.md#configuration).
After a successful Claude turn, run `quota-session identify --session claude:ID` or open
**Switch account** or **Change model** and choose **Identify this client** on the band. In **Settings**, open **Claude
extra usage**, choose **Add rule** and match that reference to a model and account.
**Allow once** enables a [one-turn choice](docs/architecture.md#manual-extra-usage) in the band
or terminal. **Allow automatic preference** works independently. Both start off.
[Check the billing and host limits](docs/architecture.md#payer-rules) before enabling one.

## Update and uninstall

1. Check the running CLIProxyAPI version in the panel. On 8.0.66 or later, update Quota Pilot
   in the **Plugin Store** without restarting.
2. Run `claude plugin update quota-band@cliproxy-kit`, then `/reload-plugins`.
3. Optionally repeat the [agent](docs/clients.md#for-agents) and [terminal](docs/clients.md#in-a-terminal) installs.

**Uninstall** Quota Pilot from **Plugins** and run `claude plugin uninstall quota-band@cliproxy-kit`.
[Remove optional tools and undo local settings](docs/maintenance.md#what-it-changes) before deleting any history.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No page under Plugins | Enable `plugins.enabled` and refresh the panel. |
| The band has no quota yet | Send a request through the proxy with the same client key. |
| Settings shows a rejection | Correct the marked field and save again. Extra usage rules stay in the draft and run again once a load is accepted. |
| The proxy has not confirmed a save | Press **Check again** to read the result without another write. |

[All symptoms and fixes](docs/maintenance.md#troubleshooting)

## Privacy and security

Use a trusted proxy. A client key can read masked account usage and Codex credits for up to a
week after removal. Sharing a key shares control. The plugin reads no client files.
[What gets sent and stored](docs/maintenance.md#privacy-and-security).

## Develop

<details>
<summary>Build, test and release</summary>

The first three commands test the plugin, page and band. The route and client checks use
synthetic data, local Claude Code surfaces and cached CLIProxyAPI modules. The remaining
commands exercise the clients and installers in temporary homes against stubs.

```sh
(cd plugin && go test ./...)
(cd ui && bun install && bun run verify)
(cd mod && claude plugin test . && claude plugin validate .)
python3 scripts/test_manual_routes.py
python3 scripts/test_client_gate.py
python3 scripts/test_quota_pool.py
python3 scripts/test_quota_session.py
python3 scripts/test_quota_statusline.py
python3 scripts/test_quota_session_setup.py
python3 scripts/test_install_plugin.py
python3 scripts/test_connect_claude_code.py
```

`scripts/install-plugin.sh` installs a local build, and `python3 scripts/build-client.py <version>`
builds the terminal command's archives into `dist/`. `git config core.hooksPath scripts/git-hooks`
turns on a pre-commit check for credentials (PyYAML; Python 3.11+ to read Codex's config). A
`v<version>` tag publishes the release the store installs, and must match
`mod/.claude-plugin/plugin.json`; the release's notes are the tag's message (`git tag -a`), or the
tagged commit's for a plain tag. How the parts decide and what they store:
[docs/architecture.md](docs/architecture.md).

</details>

## License

[MIT](LICENSE). The page reuses styles and components of the CLIProxyAPI management panel, under its
MIT licence ([ui/LICENSE.panel](ui/LICENSE.panel)).

Not affiliated with Anthropic, OpenAI or the CLIProxyAPI project. Using subscription accounts through
a proxy may conflict with a provider's terms; check them first, and use this at your own risk.
