# Install and connect

[README](../README.md) · [繁體中文](install.zh-TW.md)

[What you need](#what-you-need) · [The plugin](#the-plugin) · [The band](#the-band) ·
[On Windows](#on-windows) · [Claude Code by hand](#claude-code-by-hand)

The [quick start](../README.md#quick-start) is the short way. This page has the other ways, and what
each step changes.

## What you need

- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 8.0.66 or later on macOS, Linux or
  Windows, with your accounts signed in. See [what the checks cover](architecture.md#what-this-release-runs-where).
- [Claude Code](https://code.claude.com) 2.1.287 or later, for the band.

> [!IMPORTANT]
> If you run a version below 8.0.66, update CLIProxyAPI first. quota-pilot does not load on
> CLIProxyAPI 8.0.48 or older, and on 8.0.49 to 8.0.65 it cannot keep a retry inside its request
> ([why](adr/0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md)).

> [!WARNING]
> Check the running version in the panel. `brew list --versions cliproxyapi` lists installed versions.
> Never start the `cliproxyapi` binary for it: it has no version flag, and a second process loads
> the plugins and deletes older plugin libraries from the running proxy's plugin folder.

## The plugin

**From the Plugin Store:** [step 1](../README.md#quick-start).

**By hand:**

1. Download the [release](https://github.com/kuan0808/cliproxy-kit/releases/latest) zip for your
   system: `darwin_arm64` for Apple silicon, `linux_amd64` for most servers, `windows_amd64` for most
   Windows computers.
2. Put its library in CLIProxyAPI's plugin folder (`plugins.dir`).
3. Set `plugins.configs.quota-pilot.enabled: true`.
4. Restart CLIProxyAPI. A restart interrupts all requests in flight.

**From source:** this needs Go as specified in [`plugin/go.mod`](../plugin/go.mod), Bun, Python 3
and a C compiler. On Windows, run the script in Git Bash with
[llvm-mingw](https://github.com/mstorsjo/llvm-mingw) or another Go-compatible C compiler on `PATH`.

```sh
scripts/install-plugin.sh
```

The script builds, tests and installs the plugin. It can restart a Homebrew or systemd user service
or run your `CPA_RESTART_CMD`. It asks first unless you pass `--yes`, then checks the running build.
Without a restart command on Windows, restart the proxy yourself and check the version on **Plugins**.
A restart interrupts all requests in flight. This example specifies the folder and restart command.

```sh
CPA_PLUGINS_DIR=/path/to/plugins CPA_RESTART_CMD="docker restart cliproxyapi" scripts/install-plugin.sh
```

## The band

**In Claude Code:** [step 2](../README.md#quick-start). The same plugin installs in other ways:

- **Ask Claude:** "Install the quota-band plugin from the kuan0808/cliproxy-kit marketplace, then
  reload plugins."
- **Terminal:** `claude plugin marketplace add kuan0808/cliproxy-kit && claude plugin install quota-band@cliproxy-kit`
- **From a clone:** `claude --plugin-dir ./cliproxy-kit/mod`, or list that folder in
  `CLAUDE_CODE_PLUGIN_DIRS` under `env` in `~/.claude/settings.json`.

The band works without the proxy too, in the desktop app or with a plain claude.ai login: see
[what each part does alone](connections.md#with-and-without-the-band).

## On Windows

The page, the band and the commands do the same as on macOS and Linux. What differs:

- **`~`** in these guides is your user folder, `C:\Users\you`. Check the
  [data folder permissions](maintenance.md#privacy-and-security) for the user running the proxy.
- **[Git for Windows](https://git-scm.com/downloads/win)** brings Git Bash, which the script of
  [step 3](../README.md#quick-start) and `quota-pool` run in. The script also needs `jq`
  (`winget install jqlang.jq`). Open a new Git Bash after you install either. The script uses Windows
  PowerShell to create private settings and backup files. Use a drive that supports Windows permissions.
- **The terminal commands** install in PowerShell and run there and in cmd. See
  [which terminal to use for confirmations](clients.md#in-a-terminal).
- **The band** checks `LC_ALL`, `LC_MESSAGES` and `LANG` in that order. If none is set it uses
  English. For Traditional Chinese, add `"LANG": "zh_TW.UTF-8"` under `env` in `~/.claude/settings.json`.
- **Building from source** is covered in [the plugin installation steps](#the-plugin).

> [!NOTE]
> We built both Windows libraries and tested the individual components, but
> installation of this build on native Windows is still unverified.

Earlier Windows builds passed store installation, routing, live update and rollback checks on
GitHub's Intel/AMD and ARM runners with CLIProxyAPI 8.1.40 and made-up accounts. Windows Intel/AMD
also passed on 8.0.66 with a restart for rollback. Real sign-ins and Windows services remain untested.

## Claude Code by hand

The script in [step 3](../README.md#quick-start) asks for one of the proxy's client keys, checks the
proxy accepts it, points Claude Code at the proxy, and installs the band if it is not there yet.

It changes `~/.claude/settings.json` and keeps the old file beside it as `settings.json.bak-<time>`.
To do the same by hand, add this under `env`:

```json
"ANTHROPIC_BASE_URL": "http://127.0.0.1:8317",
"ANTHROPIC_AUTH_TOKEN": "<a client key of the proxy>",
"CLAUDE_CODE_PROMPT_CACHE_TTL": "1h",
"ENABLE_TOOL_SEARCH": "true",
"ENABLE_CLAUDEAI_MCP_SERVERS": "false"
```

A 1-hour cache keeps long sessions cheap, tool search keeps the prompt small through a proxy, and
claude.ai connectors do not work through one.

Then start a new session: the band shows the account the proxy gave it. Codex, Docker and a proxy on
another machine are in [their own guide](connections.md).
