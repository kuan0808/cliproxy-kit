# Configure Quota Pilot and the band

[README](../README.md) · [繁體中文](configuration.zh-TW.md)

[Configuration](#configuration) · [Policy v1](#policy-v1) · [Band settings](#band-settings)

## Configuration

The four settings below stay editable on the panel's **Plugins** page or under
`plugins.configs.quota-pilot` in `config.yaml` until you add `policy`.

| Key | Default | What it does |
| --- | --- | --- |
| `min_five_hour_left_percent` | `25` | New sessions prefer accounts with at least this percentage of the 5-hour quota left, unless it resets within 30 minutes. The threshold does not apply to plans without a 5-hour limit. |
| `fallback_map` | none | What runs when a model is used up on every account, as `key: target`. The key is a provider or the start of a model id (the longest match wins). The target is a model id whose provider can be inferred, or `provider:model`; names that do not identify their provider need the latter, such as `claude:team-opus`. Examples: `claude-fable: claude-opus-5-5`, `claude: codex:gpt-6.1-sol`. A target on the same provider runs automatically. The session returns to the original model once it can serve again and the session has rested for an hour. Use `back` to end the current route early. The band can offer a target on another provider for you to choose. A target no account serves is not run, and the band and the page say so. |
| `idle_poll_minutes` | `10` | Minutes between [background quota checks](architecture.md#reading-quota) while the proxy sees traffic. |
| `context_lengths` | built in | Context window per model, to tell whether a conversation fits another model. |

For a custom target whose context size is unknown, set `context_lengths` too. Fallback selection,
manual offers and automatic return follow the
[routing rules](architecture.md#running-another-model-when-one-is-used-up). A `cross_provider`
line left from before 0.3.0 is ignored.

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

### Policy v1

**Before adopting v1**, back up the four settings above. Keep them if you rely on a fallback to
another provider or values such as a 90-minute poll interval. The band's mapped alert stays under
v1 only where these settings showed it and the policy's order still lists that target as an
`ask` step, and only when the plugin sees these settings give way to the policy. An
upgrade alone keeps the old first turn. Once v1 takes effect, a session header alone cannot
authorize an automatic first-turn fallback within a provider. That needs verified caller scope.
While v1 is active, this build blocks requests matching a saved automatic route from legacy mode. Use Back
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

Use one YAML document up to 1 MiB. For `context_lengths`, use up to 256 models with 1 to
2,147,483,647 tokens each. The default order is `reset_first`. A zero idle threshold disables
that move or return. Use up to 256 payer rules. A rotated key needs its own selector.
See the [schema](../plugin/policy/schema.json) for field limits.

1. Under `plugins.configs.quota-pilot`, add `policy: {version: 1}` for the
   [shipped defaults](../plugin/policy/default.yaml). You can set `idle_poll_minutes` from 1 to 60,
   `min_five_hour_left_percent` from 0.01 to 99.99 in hundredths, `context_lengths`, and
   `recovery` inside `policy`: `retry_window_seconds` from 0 to 10 (0 turns the retry off),
   and `rest_window_minutes`, `first_rest_minutes` and `max_rest_minutes` from 1 to 60, the first
   rest at most the longest. `claude_extra_usage` lists payer rules, none by default. Each names an
   account that may pay with Claude extra usage by its `account_reference` from the Ledger, the
   exact model (no `[1m]` or `(high)` suffix, wildcard or alias), `mode: standard` and the caller's
   selector in `payer_scope` (`sel-` and 24 hex digits, never a key or a label). `manual` and
   `automatic` stay off unless set to `true`. Both require a standard Claude main turn from that
   caller, coverage for every named model and a fresh reading with extra usage left. Every offered
   account must have exhausted its included quota. Even a low, unknown or stale included reading
   takes precedence. With `manual: true`, the verified session owner can press **Prefer** between
   turns to send a [conditional choice](architecture.md#manual-extra-usage) through the band API.
   It sends no model request and expires in 10 minutes. Only the next main turn's first pick can
   use it, after checking every named model and every offer again. The band explains why it hides
   the button. Only the owner sees the session's selector there, and only if no other caller
   used the session.
   A valid choice takes priority. Otherwise `automatic: true` lets the first eligible account in
   rank order serve. Removing the rule or rejecting a reload suspends its authority. List the
   selectors with `GET /v0/management/quota-pilot/selectors`. `account_order` ranks a provider's
   equally ready accounts: `claude: {by: most_left}`, or `by: listed` with `accounts` copied from
   the Ledger's "Account references for a settings file" (see
   [Account order](architecture.md#account-order)). An account ready only because its 5-hour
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
   `suggest` (the default) keeps the switch menu and the [mapped alert](band.md#choosing-another-provider), `manual` keeps the
   menu alone, and `off` turns away every route to another provider, even from an older band,
   while Back and the account switch still work. `remind_below_percent` (0 to 50, `suggest`
   only) is accepted but sends no reminder yet. See
   [Transfer mode](architecture.md#transfer-mode) and the
   [example](../plugin/policy/example.yaml).
2. From `plugin/`, run `go run ./cmd/check-policy < snippet.yaml` on the plugin settings alone,
   including the `policy:` key, before applying them. This catches duplicate keys a host may
   discard. With the management key, the running proxy's `validate` and `preview`
   [policy operations](architecture.md#policy-operations) give the same digest and show
   which account and model a named request would get under the draft, with each replacement step
   and why, without writing anything. `validate` names every problem at once and the checker the
   first. The page's **Settings** view runs the same checks on a draft you stage there.
   The panel hides all four fields on registration while `policy` is present.
   Apply changes in the file. A cached form cannot override the policy.
3. Merge the checked `policy` into the plugin stanza, removing the four flat fields in the same
   edit. Preserve host keys such as `enabled`. CLIProxyAPI reloads the file automatically. After reload, check the authenticated [snapshot](architecture.md#policy-files).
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
> [Payer rules](architecture.md#payer-rules).

To restore panel editing or downgrade to 0.4.1, remove `policy` and restore the original fields
together. Verify the mode and the four controls before downgrading. Leaving both formats in
place can revive stale values on an older plugin. Settings' **Export current settings (backup)**
gives those original fields, as the file holds them, before you adopt a policy. The full order is
under [Update and uninstall](maintenance.md#update-and-uninstall).

### Band settings

The band's settings are in Claude Code's `/config`, and asked for when it is installed:

| Setting | Default | What it does |
| --- | --- | --- |
| Suggest a handoff at (% of context) (`handoffAt`) | `60` | Context used, in percent, at which the row suggests a handoff. `0` never suggests it. |
| Ask before a switch above (tokens) (`confirmColdAbove`) | `100000` | Conversation size, in tokens, from which a switch or route picked while the cache is warm says first what it costs. `0`: any size. |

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
