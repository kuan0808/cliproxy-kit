# Configure Quota Pilot and the band

[README](../README.md) · [繁體中文](configuration.zh-TW.md)

[Configuration](#configuration) · [Policy](#policy) · [Band settings](#band-settings)

**Help** at the top of Settings shows how to set up the tools on your computer. For the Codex footer,
install from the extracted archive, check with `./setup doctor` and remove with `./setup remove --codex`.

## Configuration

In Quota Pilot, every change in **Settings** counts at once. It writes only
`plugins.configs.quota-pilot.policy`, and a message says what it did once the proxy runs it. **Undo**
writes the previous policy the same way; its steps live only in the open page. If a write fails, the
page goes back to what the file holds and offers **Try again**. After a lost reply it checks by
itself up to twelve times, and **Check again** only reads the result.

If another page or a file edit changed something meanwhile, both changes count and the message says
what they do together. Where both changed one thing, the later one counts, which is yours. Another
proxy's answer blocks changes. Reconnect to the first one.

A rejected load keeps the previous settings active, except [which accounts are used](#accounts-in-use),
and suspends extra usage rules. The page says what is wrong. When it cannot show all the file holds,
as with an unknown field, no change there is saved until you correct the file. Or press **Repair
settings**: after a question it replaces the file's policy with the settings shown, and the rest is
lost. Extra usage rules shown there count again.

For file edits, keep the other host and plugin settings in place. This example checks quota
every 90 minutes. If all accounts serving Fable have used it up, try Opus on Claude first.
When the order reaches Codex, the band can offer Astra for you to select.

```yaml
plugins:
  configs:
    quota-pilot:
      policy:
        min_five_hour_left_percent: 25
        idle_poll_minutes: 90
        fallback_map:
          "claude:claude-fable*":
            - {provider: claude, model: claude-opus-5-5, mode: auto}
            - {provider: codex, model: gpt-6.3-astra, mode: ask}
```

<details>
<summary>The panel's routing page (路由編排) and quota-pilot</summary>

quota-pilot picks the account of every Claude Code and Codex session. The routing page still decides
requests without a session, such as a script calling the API, and providers quota-pilot does not
read. While an account is [switched off](#accounts-in-use), quota-pilot also picks for Claude and Codex
requests without a session. The page's preview does not know quota-pilot is there.

| On the routing page | For a session quota-pilot picks for | Set it to |
| --- | --- | --- |
| Tiers (首選, 備用) | Ignored: a new session can get a 備用 account while 首選 is healthy | Every account in one tier; disable an account to keep sessions off it |
| 同層分配 | No effect | 輪詢, the default |
| 加權輪詢 with a weight of 0 | The account is hidden, as if disabled | Only to hide that account |
| 啟用會話親和性 | No effect: quota-pilot binds sessions itself | Off |
| 故障轉移: 重試輪數, 每輪最多憑證 | Needed: the retry inside a request runs in these rounds | 3 and 不限, the defaults; never 0 rounds |

To replace Fable with Opus, also turn on the proxy's per-model cooldown
for Claude (`upstream.claude.model-level-cooling: true`), or one Fable refusal holds the whole
account back. Beside such a rule, the Ledger says when the setting is off or could not be checked.

</details>

### Policy

Omitting `policy` or using `policy: {}` runs the [defaults](../plugin/policy/schema.json).
The [example](../plugin/policy/example.yaml) shows the field names. To check a file, put just
the plugin stanza, including `policy:`, in `snippet.yaml`. Run
`go run ./cmd/check-policy < snippet.yaml` from `plugin/`. Use one YAML document up to 1 MiB.
The proxy reloads edits automatically. The [management API](architecture.md#policy-operations)
reports the applied digest and the reason for any rejected reload.

Compare the remaining fraction before rounding for display. Near reset, a positive five-hour
balance can qualify below the floor. A fresh zero still blocks. Quota readings expire after
twice the polling interval plus five minutes. Background checks pause after 15 idle minutes.
Extra usage also requires evidence at most 25 minutes old, even with daily polling.

The retry window defaults to 10 seconds. Two failures within 15 minutes start a five-minute
rest, doubling on another failed trial up to 60 minutes. Moving a low account and checking
for a return from an automatic replacement each default to one idle hour. Each takes effect
on a subsequent turn. Zero disables the corresponding retry, near-reset exception, move
or return. Polling, grouping and rest durations must stay positive. Saving keeps elapsed time.

| Field | How it works |
| --- | --- |
| `min_five_hour_left_percent` | Defaults to 25. Use 0.01 to 99.99, in hundredths. New sessions prefer accounts at or above the floor unless the window resets soon. Plans without that window skip this check. |
| `transfer.remind_below_percent` | In `suggest` mode, set a whole percentage from 1 to 50 for a [low-quota reminder](#low-quota-reminders). Default 0 turns it off. |
| `idle_poll_minutes` | Whole minutes between background checks while the proxy sees traffic. Default 10, range 1 to 1,440 (one day). |
| `context_lengths` | Override the context window for up to 256 models, each from 1 to 2,147,483,647 tokens. Set this for a custom target whose size is unknown. |
| `account_order` | Rank equally ready accounts per provider by `reset_first` (the default), `most_left` or `listed`. Use the Ledger's account references for a list. |
| `accounts_in_use` | Choose [which accounts are used](#accounts-in-use) per provider, from when and until when. A provider left out uses all of them. |
| `switching` | Set `refill_soon_minutes` from 0 to 60 and `move_after_idle_hours` and `return_after_idle_hours` from 0 to 23. |
| `recovery` | Set `retry_window_seconds`, `rest_window_minutes`, `first_rest_minutes` and `max_rest_minutes`. The first rest cannot exceed the maximum. |

#### Accounts in use

`accounts_in_use` keeps your choice of accounts for `claude` and `codex`. List each account by its
reference from the Ledger:

```yaml
policy:
  accounts_in_use:
    claude:
      accounts:
        acc_A1: {in_use: true}
        acc_B2: {in_use: false}
        acc_C3: {in_use: false, back_at: "2099-01-04T08:00:00Z"}
        acc_D4: {in_use: false, used_until: "2099-01-02T14:30:00Z"}
      when_used_up: stop
```

- `in_use: false` keeps an account off until you turn it on. With `back_at` it comes back by itself.
  With `used_until` it is used until then, and is off afterwards.
- While the list holds an entry with `in_use: false`, an account that is not listed is new and waits
  until you turn it on. It also waits after the time of that entry has come: `back_at` brings back
  only the account it stands beside. With no such entry, a new account is used at once.
- `when_used_up` says what happens when the accounts in use have run out: `stop`, the default, or
  `others` to use the ones that are off until one is back. Before a stop, [extra
  usage](#claude-extra-usage) you allowed and an automatic [replacement model](#replacement-models)
  still apply. This is so for each model by itself. An account below its 5-hour minimum, with unknown
  quota or resting after failures has not run out.
- A session on an account that is off moves with its next message. With `others`, so does one on an
  account that has run out, once no account in use can serve. A request already running finishes.
- When requests stop, Claude Code and Codex over HTTP show which account ran out and when it is back.
  Codex over WebSocket, its default, shows only `Bad Request`.
- An account that is off, new, used only until a set time or standing in for others never pays with
  [extra usage](#claude-extra-usage).
- `quota-pool`, the low-quota reminder and the Forecast count only the accounts in use and those
  standing in for them. An account that is off is still read, so its quota and reset times stay
  current.
- A few requests [never ask Quota Pilot](architecture.md#limitations) and do not follow the choice.
- Write a time with its zone, such as `2099-01-04T08:00:00Z` or `2099-01-04T16:00:00+08:00`.
  A time in quotes is kept as written. Without quotes it may be stored in its standard form, such as
  `2099-01-04T08:00:00Z` for `2099-01-04T08:00:00.000Z`. It means the same moment.

A mistake elsewhere in the file does not undo the choice. If this part itself is wrong, the last
choice stays while the proxy runs. At a start there is none to keep, so every account is used.

Quota Pilot 0.6.0 and older refuse the whole `policy` when it holds a choice: they run on the
defaults and use every account. Press **Use all** for Claude and for Codex before you go back to
one, and your other settings stay.

#### Replacement models

`fallback_map` matches `provider:model` first, then the longest `provider:prefix*`, then
`provider:*`. An empty list stops a broader rule. A list has up to eight steps. An authenticated
main request, including the first, can use an `auto` step on its provider once all accounts
it [may use](#accounts-in-use) for the requested model are used up. A session header alone gives no
permission, and a Codex turn that [cannot be linked](clients.md#in-codexs-footer) keeps its model. Turn on
`upstream.claude.model-level-cooling` for replacements within Claude.

Use `auto` within a provider. Only Claude to Codex accepts `ask`. Saving never sends
history or approves a switch. With `transfer.mode: suggest`, the first eligible question
stops the list. Choose **Use** in the [Claude Code band](band.md#choosing-another-provider)
for future turns or **Keep current model** for this episode. Neither replays the last request.

In Settings, **When a model runs out** shows each list as a path, and **Switching to Codex** sets the
mode: **Asks first** (`suggest`), **Only by hand** (`manual`) or **Off** (`off`).
`manual` keeps the independent menu. Both `manual` and `off` retain and skip questions.
`off` also pauses active crossings.
A paused route can resume when enabled unless you choose **Back to requested model** first.

A known unregistered or spent model is skipped, including one on a spent shared limit.
Unknown membership, quota or context size, or a turn over the limit, stops the list.
Use a specific model name or a registered alias with a known limit. Set `context_lengths`
for an unknown limit. Avoid family names, `-latest`, repeats and cycles, including a pattern
that would route its target back to itself.

An automatic route starts on success. Removing or reordering steps through its target ends
it on the next matching request. A spent or removed target also starts a fresh check of
the original list. A healthy original model takes over after the return idle interval.
**Back to requested model** ends the current route between turns. See [routing](architecture.md#replacement-orders).

#### Low-quota reminders

Set it in Settings under **Remind when all quota is low**, while **Switching to Codex** is **Asks
first**. With 20%, an account with 60% weekly and 12% five-hour quota left has 12% available. A
second account with 20% available prevents a warning. If that account drops to 10%, the band or
`quota-session` shows the first account's five-hour limit, 12% remaining and the reading's age.
Stale or incomplete readings give no warning. When all accounts run out, the replacement rules apply
separately.

A new warning can appear after recovery to at least 20%, a new window cycle or a rule change.
This uses included Claude or Codex quota only. It never moves a session or approves spending.
Switching to `manual` or `off` clears the reminder.

#### Claude extra usage

In Settings, switch on **Extra usage** and choose one account (`account_reference`), one exact model
and when to pay: **Only when I press** (`manual`) or **Automatically when used up** (`automatic`).
It counts only for Claude Code with one client key (`payer_scope`), which the page knows after one
successful main turn. With several keys, tell yours by when it was last used. **Allow paying**
writes the rule to `claude_extra_usage` with `mode: standard`. **Stop paying** removes it, even
while a lookup fails. For a rule in the file, get the reference with **Identify this client** in the
band's **Switch account** or **Change model** menu, or with
`quota-session identify --session claude:ID`.

[Prefer](clients.md#in-a-terminal) reserves one turn for up to ten minutes. Both permissions
require fresh readings that show extra usage left and the included quota used up on every offered account
the request [may use](#accounts-in-use). Claude can charge even with both permissions off.
A rejected reload suspends extra usage rules until a valid reload. Settings keeps the rules, so its
next change, or [**Repair settings**](#configuration), writes them back.

> [!IMPORTANT]
> The extra usage preference is proven on CLIProxyAPI 8.1.23 only. On 8.0.66 to 8.0.69 a pick
> carries no request id, so the preference never acts there and the session says why
> (`extra_pick_unjoined`). It is supported only where the proxy's settings leave the model, betas
> and speed of Claude requests as the client sent them: `anthropic-beta-append`,
> `anthropic-beta-strip`, `payload`, `oauth-model-alias` and `server-side-fallback` change a
> request after its account is picked, where quota-pilot cannot see it, and can make a covered
> request draw on a model or context size no rule names. See
> [Extra usage rules](architecture.md#payer-rules).

### Band settings

The band's settings are in Claude Code's `/config`, and asked for when it is installed:

| Setting | Default | What it does |
| --- | --- | --- |
| Suggest a handoff at (% of context) (`handoffAt`) | `60` | Context used, in percent, at which the row suggests a handoff. `0` never suggests it. |
| Ask before a switch above (tokens) (`confirmColdAbove`) | `100000` | Session size, in tokens, from which a switch or route picked while the cache is warm says first what it costs. `0`: any size. |

Costs are Anthropic's and OpenAI's API list prices, for comparison: a subscription is not billed per
token. A model without a known price shows tokens only.

### Your own handoff note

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
