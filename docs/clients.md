# Terminal commands and the Codex footer

[README](../README.md) · [繁體中文](clients.zh-TW.md)

[For agents](#for-agents) · [In a terminal](#in-a-terminal)

Use the proxy's client key, never the management key. Both commands take a complete pair in order.
Set `QUOTA_POOL_URL` with `QUOTA_POOL_KEY`, or use `ANTHROPIC_BASE_URL` with
`ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`. Use HTTPS outside `127.0.0.1` and `localhost`.
Set `ALLOW_HTTP=1` only over an already encrypted network.

Replace `SESSION_ID` with the actual Claude Code session id or use `codex:THREAD_ID` for a
Codex thread. Replace `ACCOUNT_ID` with the opaque id printed by `show`.

## For agents

`quota-pool` prints one JSON document. Check each model's coverage before using a weekly
verdict. A named window uses schema 2. The client checks the scope, the row
references, and that counts and verdict follow from the rows. A malformed reply exits 3. An ambiguous window has choices and no
window verdict. Neither case falls back to a week.

**Keep the output private.** Both pool formats may include Codex balances. The band and
`--session` mask accounts and omit balances. A removed key can retain read access for up to
a week. Management access is separate.

```sh
quota-pool --model claude-opus-5-5 --floor 15
```

Before starting a session, check `models[].stop`. For `all_resting`, or `mixed` with `counts.resting`, consider waiting
until `retry_at`, or check again later if absent. This read may refresh quota. It sends no
model request and cannot prevent another client from using a resting account.

| `verdict` | Means |
| --- | --- |
| `enough` | At least one account that serves the model is read and has the floor or more left this week. |
| `short` | Every account in use that serves it is read, and each has less than the floor left. Also when none that serves it is [in use](configuration.md#accounts-in-use). |
| `unmeasured` | The pool cannot tell, and `unmeasured_because` says why: an account not read, a name no account has registered, or the proxy's picture of its accounts not complete yet. |
| `not_pooled` | Only providers quota-pilot does not read serve it. |

Ask with a name the proxy lists for clients: the pool takes who serves a model from the names each
account has registered, and resolves no prefix or alias from the proxy's config. A listed alias
whose name hides the model family is judged on the all-models week alone.

The pool counts each [Claude seat or Codex workspace](architecture.md#where-quota-went)
once, even when it reads users separately. Its figure combines held windows from every sign-in,
including disabled ones and those not registered for the asked model, but none from one that is not
in use. Only enabled sign-ins in use and registered for the model can supply the counting row.

To decide on another window than the week, ask for schema 2 and name the window:

```sh
quota-pool --schema-version 2 --model gpt-6.3-astra --window 30d --floor 15
```

A window is named by its duration (`5h`, `7d`, `30d`), with `@family` for a model's own week
(`7d@fable`). Each model lists the windows its accounts hold. A name it does not hold answers
`unknown_window` and one that matches two limits of an account `ambiguous_window`, both without a
verdict. The answer also gives where a new session would most likely go and why, account by
account. Schema 2 uses a dedicated resource. A missing resource gives `POOL_SCHEMA_UNSUPPORTED`.

To read one session of your own instead of the pool, name it by its canonical id,
`claude:SESSION_ID` or `codex:THREAD_ID`:

```sh
quota-pool --session claude:SESSION_ID
```

The answer has that session alone, masked as the band shows it: where its next turn goes and the
account that would take over, what served the last turn, its context, cache and notices, and the
pool beside it. A key reads a session only after one of its own main turns there succeeded and while
no other key has been served under it. Otherwise `session` is `null`, `reason` says why, and the
pool is still there. The command only reads.

Repeat `--model` to check several models. Without `--floor` there is no verdict. The floor
takes 0 to 100 and requires a model. Schema 1 is the default. In schema 2, a floor also needs
`--window`, and a window needs a model. Use the largest exact unit (`7d`, not `168h`), or
`day@pacific` for a Los Angeles calendar day. Use `--session` alone.

Exit 2 means invalid arguments. Exit 3 reports an error, never a quota decision. On exit 0,
schema 2 has checked the reply. For the weekly and session calls check the JSON yourself.
Require `schema_version: 1` and either `models` or both `session` and `pool`, respectively.
See the [skill](../skills/quota-pool/SKILL.md) for how to interpret each answer.

<details>
<summary>Install the command and its skill</summary>

```sh
mkdir -p ~/.local/bin && curl -fsSL https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-pool -o ~/.local/bin/quota-pool && chmod +x ~/.local/bin/quota-pool
```

On Windows, in PowerShell, with [Git for Windows](https://git-scm.com/downloads/win) installed. The
second file starts the first in its Git Bash:

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $release = 'https://github.com/kuan0808/cliproxy-kit/releases/latest/download'
  $bin = "$HOME\.local\bin"
  $files = 'quota-pool', 'quota-pool.cmd'
  New-Item -ItemType Directory -Force $bin | Out-Null
  foreach ($file in $files) {
    curl.exe -fsSL "$release/$file" -o "$bin\$file.new"
    if ($LASTEXITCODE) { throw "$file was not downloaded" }
  }
  foreach ($file in $files) { Move-Item -Force "$bin\$file.new" "$bin\$file" }
  $env:Path = "$bin;$env:Path"
}
```

That changes `PATH` only in this PowerShell session. For other terminals, see
[the `command not found` fix](#in-a-terminal). On any system, install the skill with

```sh
npx skills add kuan0808/cliproxy-kit --skill quota-pool -g
```

It needs quota-pilot 0.2.1 or newer, `bash` and `curl`, with `~/.local/bin` on your `PATH`. It
takes the proxy and its client key from `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`, which a
Claude Code session has after [step 3](../README.md#quick-start); anywhere else, such as Codex, set `QUOTA_POOL_URL` and
`QUOTA_POOL_KEY`. `quota-pool --help` says the rest. Schema 2 also needs `python3` (on Windows also `python` or
`py`), which checks the answer before the command prints it. Schema 2 and `--session` need quota-pilot 0.6.1 or later.

</details>

## In a terminal

`show` and `watch` use the account selected for the next turn. When the proxy knows a
substitute, the output names both accounts, for example “If k••• is unavailable, this session
switches to p0•••”. When a different account served
the last turn, **Last** and **Next** distinguish them. Check how much quota is left in the limiting window, when it resets and how old
that reading is. A positive balance below 1% reads `<1% left`. A recent reading for another window cannot make it fresh. A resting account
says when it is tried again, such as `b••• · resting · back in 4m · Likely next a•••`. While you
[leave an account out](band.md#accounts-you-leave-out), one line says `2 of 3 accounts in use`, and an
account left out has no switch command, unless it serves this model for the others. When nothing is
sent, the line starts with `Stopped`. It says where to change your choice, which no command here does.
Copy a switch command from an eligible row. It includes the session ID. When the target has a
limiting window, its balance appears here and again before confirmation. Press Enter to cancel.

```sh
quota-session show --session claude:SESSION_ID
quota-session watch --session claude:SESSION_ID
quota-session switch ACCOUNT_ID --session claude:SESSION_ID
quota-session identify --session claude:SESSION_ID
quota-session prefer ACCOUNT_ID --session claude:SESSION_ID
quota-session cancel-preference --session claude:SESSION_ID
```

After a successful main turn, `identify` prints the reference of this client key, which a
[Claude extra usage](configuration.md#claude-extra-usage) rule names, even before the first rule.
With **Only when I press** allowed in Settings, copy an eligible `prefer` command from `show`. Check
the masked account, ID, exact model and possible charge. Type `yes` to reserve the next main turn for
up to ten minutes. Use `cancel-preference` while pending. Both commands require a terminal
and default to No. Neither sends a turn or switches the account. A refused command says
**Not applied** with the reason. **Unconfirmed** means no matching receipt came back; run `show`.

`show`, `watch` and the band share the result. A skipped preference gives the reason.
Used means one selection. Only Claude can confirm a charge. A retry needs its own authority.
Switching accounts grants no permission for extra usage.

With [low-quota reminders](configuration.md#low-quota-reminders) enabled, `show` includes
the current warning. Each `watch` prints it once per episode. Without a live client, check
again with `show`. There are no background notifications.

It takes the proxy and key as `quota-pool` does; `QUOTA_SESSION` can name the session. A switch
takes the account's id as `show` prints it, never a number or a label. It asks at a terminal and
never from a pipe or a script. A switch changes the next selection on the same provider.
Running requests continue. If the reply is lost, the proxy restarts or the target changes,
run `show` again before deciding. The client never resends an uncertain switch.
With `QUOTA_SESSION_PROJECT=1`, run inside a git repository, it also tells the proxy that
repository's name and `origin` remote, for the session your key owns only, so Usage files a
session without the band under its project. The band, then a folder on the proxy's machine, still
place a session first. It sends no path, title or prompt.
`--help` says the rest; [the details](architecture.md#the-terminal-command).

The default is `show`. Use `--session` to override `QUOTA_SESSION`. After a proxy restart,
`No linked reply yet` shows until another successful main turn. `watch` polls every ten seconds until Ctrl-C. Project reporting is off by default
and never runs in `statusline`. Exit 1 means a cancelled or refused command, 2 a usage error or missing terminal,
3 a proxy error or unsupported switch. Both `quota-session` and `setup` accept `--version`
and `--help` offline. In Git Bash on Windows, use `quota-session.cmd show` to read a session.
For `switch`, `prefer` and `cancel-preference`, paste the command it prints into a PowerShell or
cmd tab in Windows Terminal. Git Bash's default MinTTY cannot confirm these commands.

<details>
<summary>Install the command</summary>

Use the archive for your system from the [latest release](https://github.com/kuan0808/cliproxy-kit/releases/latest).
On macOS or Linux, start in an empty folder and set `p` to `darwin_arm64`, `darwin_amd64`,
`linux_amd64` or `linux_arm64`. On Linux use `sha256sum -c` in place of `shasum -a 256 -c`.

```sh
p=darwin_arm64
release=https://github.com/kuan0808/cliproxy-kit/releases/latest
file=quota-session_$p.tar.gz
curl -fsSLo "$file" "$release/download/$file" &&
  curl -fsSLo checksums.txt "$release/download/checksums.txt" &&
  awk -v file="$file" '$2 == file { print }' checksums.txt > archive.sha256 &&
  shasum -a 256 -c archive.sha256 &&
  tar -xzf "$file" && quota-session/setup install --link
```

On Windows, in PowerShell. Set `$p` to `windows_arm64` on a computer with an ARM processor:

```powershell
$p = 'windows_amd64'
& {
  $ErrorActionPreference = 'Stop'
  $release = 'https://github.com/kuan0808/cliproxy-kit/releases/latest/download'
  $file = "quota-session_$p.tar.gz"
  $dir = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $dir | Out-Null
  Push-Location -LiteralPath $dir
  try {
    foreach ($name in $file, 'checksums.txt') {
      curl.exe -fsSLO "$release/$name"
      if ($LASTEXITCODE) { throw "$name was not downloaded" }
    }
    $sum = (Get-FileHash $file).Hash
    if (!$sum -or (Get-Content checksums.txt) -notcontains "$sum  $file") {
      throw "$file does not match its checksum"
    }
    tar.exe -xzf $file
    if ($LASTEXITCODE) { throw "$file was not unpacked" }
    .\quota-session\setup.cmd install --link
  } finally {
    Pop-Location
    Remove-Item -LiteralPath $dir -Recurse -Force
  }
}
```

You need Python 3.9 or newer on `PATH` as `python3` (on Windows also `python` or `py`).
`setup` checks each file against the manifest. Use the installed path for `setup` in the table below
unless installing from an archive.

- On macOS and Linux, `setup` is `~/.local/share/cliproxy-kit/quota-session/current/setup`.
  An absolute `$XDG_DATA_HOME` replaces `~/.local/share`. The link is `~/.local/bin/quota-session`.
- On Windows, use `& "$HOME\.local\share\cliproxy-kit\quota-session\setup.cmd"` in PowerShell.
  The link is `~\.local\bin\quota-session.cmd`.

Without `--link`, use the command path that `setup` prints. With `--link`, `setup` preserves
existing files and links and tells you if `~/.local/bin` is missing from `PATH` or another
`quota-session` comes first. It never contacts the proxy or writes a key.

| To | Run |
| --- | --- |
| Update | The lines above again. The link and the footer's entry follow the version in use. |
| Go back | `setup rollback` restores the previous version. For an older version, get your platform's archive and `checksums.txt` from `releases/download/v<version>/`. Verify the archive as above and unpack it in an empty folder. Run `./quota-session/setup install` or, in PowerShell, `.\quota-session\setup.cmd install`. |
| Check it | `setup doctor`: the files against their manifest, the link, `PATH` and the footer's entry, offline. For Codex, then run `show` to check the live thread. |
| Remove it | `setup remove`: the link and the footer's entry while they are still the ones it added, then its folder. `--link` or `--codex` removes only that. An entry you changed that still runs this copy keeps the folder: take it out first with `codex mcp remove quota-pilot`. |
| Fix `command not found` | Add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` or `~/.bashrc` and open a new terminal. On Windows run `[Environment]::SetEnvironmentVariable('Path', "$HOME\.local\bin;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')` in PowerShell and open a new one. |

From a clone, `python3 scripts/quota-session.py` runs the same command.

</details>

### In Codex's footer

Codex CLI 0.177.3 and later can show the same session under its prompt, read only:

```text
Quota Pilot  m••• gpt-6.3-astra  Weekly ━━╸─ 59% left  now  resets 1/2 12:00
```

A warning takes priority over a balance. A narrow footer may wrap or truncate the line. Run
`quota-session show` for the complete reading. A thread without a linked reply shows only
`No linked reply yet`, as `quota-session show` does. After you change models, it shows the new
selection and waits for matching quota data. Use `quota-session switch` in a terminal.

> [!NOTE]
> A thread is linked by the first answer to your own turn, with any model and over HTTP or
> [WebSocket](connections.md#send-codex-through-the-proxy) (tested on Codex 0.177.3 and 0.179.0 with
> simulated accounts). A fork, a `/side` chat, a review and a sub-agent stay at `No linked reply yet`,
> and so can a thread another program opened without telling Codex it is yours. They are answered and
> counted in Usage as usual.

Once a [replacement model](configuration.md#replacement-models) answers a linked thread, compacting
the conversation, by hand or by itself, runs on that model too, as long as the conversation and room
for its summary fit the replacement's window. That is up to 258,400 tokens on the usual 272,000.

An ordinary turn needs more room. On a 272,000 replacement it is stopped above 240,000 tokens, while
Codex compacts by itself only from 244,800. A thread between the two is stopped first: run `/compact`
yourself and go on.

A conversation that does not fit, such as one longer than the replacement's window, cannot be
compacted on it. Codex then compacts on the model you chose, which fails while that model is out of
quota. If the replacement has a larger window, raise its [`context_lengths`](configuration.md#policy).
Otherwise wait for the quota, or start a new session.

Over WebSocket the proxy keeps a compacted conversation on the account that compacted it. After you
switch, once that account is [switched off](configuration.md#accounts-in-use), or once it is known to
be used up and another is ready, Quota Pilot has Codex open a new connection, and your next turn runs
on the other account. If the account runs out during a turn, that turn fails. Send it again and the other account answers.

<details>
<summary>Turn it on</summary>

1. With [the command installed](#in-a-terminal) and `codex` on your `PATH`, add its server:

   ```sh
   "${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup" install --codex
   ```

   On Windows:

   ```powershell
   & "$HOME\.local\share\cliproxy-kit\quota-session\setup.cmd" install --codex
   ```

   Setup adds a table to `~/.codex/config.toml` (under `$CODEX_HOME` when set), leaves other lines
   alone and asks Codex to read it back. This example shows a macOS path. On Windows, `command`
   points to the installed `quota-session.cmd`.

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
   the [plain http](connections.md#where-the-proxy-runs) choice `show` and `watch` take.

2. In Codex 0.177.3, open `/experimental`, turn on **Custom status line**, and restart Codex. In
   0.179.0 it is on already; restart Codex once so it starts the new server.
3. Open `/statusline`, choose **Choose a status line provider**, then **Quota Pilot**.

Codex asks for the footer about once a second; the server asks the proxy at most every 10 s for each
thread, and at once after a switch, a model change or the end of a turn. A connection failure marks the last reading stale for that
thread and proxy. A rejected key, lost ownership or invalid reply clears the account; a rejected key is
tried again at the same pace.
Codex's `notify` and hooks stay as they are. Without that setting, in an older Codex or
in `codex exec`, nothing shows and `show` and `watch` work as before. To remove it, pick the default
under `/statusline`, then run `setup remove --codex`.

</details>
