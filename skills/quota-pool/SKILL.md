---
name: quota-pool
description: Check available quota readings for a model, with the quota-pool CLI and the proxy's quota-pilot plugin. Use when deciding whether there is quota to start work on a model served through CLIProxyAPI, on its week or on another window such as 30 days, or when asked how much quota the proxy's Claude or Codex accounts have left.
---

# quota-pool

`quota-pool` reads quota-pilot's pool document from the proxy with its client key. Run
`quota-pool --help` for the options and the environment it reads.

For example, `quota-pool --model 'claude-opus-5-5' --floor 25` checks the week.
Repeat `--model` for each requested model. Name the model and window with every result.

## Before starting a session

Read each model's optional `stop` in either schema. For `all_resting`, or
`mixed` with `counts.resting`, report that starting now may still use a resting account. For
`mixed`, name each cause in `counts` with its account count.
Offer to wait until `retry_at` when provided, otherwise check again later. A 429 alone says nothing about quota left.
An absent or null warning does not guarantee availability. This advice is separate
from the floor verdict and never enforces a stop.

## Reading the output

1. Parse all of stdout as one JSON document. It is a reading only when it parses, `schema_version`
   is 1, and it has `models`, each entry with `model`, `verdict`, `unmeasured_because` and `rows`.
   Anything else is the pool unmeasured: say "unmeasured: unreadable document". Exit 0 means only
   that the proxy answered HTTP 200.
2. Exit 3 prints one JSON object with `error`, `code` and `help`: the pool is unmeasured; say so
   with the code. Exit 2 is a usage error in the call.
   - `NO_PROXY_URL`: this shell has no connection to the proxy, so nothing was asked. Say
     "Unmeasured: this shell has no connection to the proxy. Ask the same question in a Claude Code
     session that uses it." Stop there. Do not look for an address or a key, and do not answer from
     one account's own usage.
   - `NO_GIT_BASH`: this Windows computer has no Git for Windows, which the command runs in. Say so.
   - `PROXY_UNREACHABLE`: run `printenv CODEX_SANDBOX_NETWORK_DISABLED` before you say why. If it
     prints a value and the command has not already run outside Codex's sandbox, the sandbox blocked
     the network, so this does not show that the proxy is down. Say that, and ask to run the same
     command outside the sandbox.
3. Each model's `verdict`, given `--floor`:
   - `enough`: at least one counting account is read and at or above the floor.
   - `short`: there is a counting account, and every one is read and below the floor; or none
     counts because no account that serves the model is in use (`why_not: not_in_use`). Then say
     that the accounts are switched off, not that their quota is used up. With `stop.code`
     `accounts_off` every account of the provider is off.
   - `unmeasured`: `unmeasured_because` says why: `inventory` or `registry` (the proxy's picture
     of its accounts is incomplete), `name_not_registered`, or `unread` (no read account is at
     or above the floor and some account is not read, or no account counts for another reason
     than `not_in_use`).
   - `not_pooled`: only providers quota-pilot does not read have the name.
   Without `--floor`, `verdict` is `null` and the figures stay.
4. `rows` has one entry per account. `counts` says whether it counts, `why_not` why not
   (`not_in_use` for one its owner switched off or has not turned on yet; never add its quota), and
   `weekly_left` is the percent of its weekly quota left when `weekly_read` is true. The ranking
   fields (`tier`, `blocked`, `reason`) are the proxy's estimate of where a new session goes and
   enter no verdict. `accounts` holds each account's windows with `read_at` and `stale`, and
   `read_failure` when its last read failed. `"late"` can also mean this call timed out while
   the shared read continues. In that case, `weekly_read`, `weekly_left` and the verdict still
   use the readings the proxy already holds. A later call may show the completed reading.

Check the requested models in order, the exact floor and window, unique account IDs and row
references, boolean flags, timestamps with zones and numeric percentages from 0 to 100. Reject
duplicates and malformed nested values. Report the measured count and eligible total. A missing,
stale or pending reading cannot prove a shortfall. With partial coverage only a measured seat at
or above the floor can establish `enough`. If validation fails, say “No valid reading for this window.”

## Another window than the week (schema 2)

The call above judges the week only. To decide on another window, ask for it by name:
`quota-pool --schema-version 2 --model 'gpt-6.3-astra' --window 30d --floor 25`. A name is a duration in its largest exact unit (`5h`, `7d`, `30d`, never `168h`),
with `@family` for a model's own week (`7d@fable`) or `day@pacific` for a Los Angeles calendar day. Without `--window` the call lists each model's
`windows` and gives no verdict. It needs `python3` (on Windows also `python` or `py`).

1. Exit 0 prints a schema 2 document that answers this call: `schema_version` is 2, and each
   model has `windows` (the names its accounts hold), `window_status` and `verdict`.
2. `window_status` `known`: `verdict` has the meanings above, for that window alone.
   `unknown_window` (pick one of `windows` instead) or `ambiguous_window` (two limits share the
   name; `choices` lists them): no verdict, so the window is unmeasured.
3. Each row's `order` and `reason_code` say where a new session would most likely go and why, and
   `reading` (`status`, `left`, `read_at`) the account's figure for the window. An account's
   `unnamed_windows` counts limits it holds that have no name to ask with; they enter no verdict.
4. Exit 3 with `POOL_SCHEMA_UNSUPPORTED`, `POOL_RESPONSE_INVALID` or `POOL_V2_UNAVAILABLE`: the
   window is unmeasured. Say so with the code. Never decide on the weekly call instead: a week with
   quota left says nothing of a 30-day limit.

## One session (--session)

`quota-pool --session 'claude:example-id'` reads one session instead of the pool.
It only reads and never changes the session.

1. Exit 0: parse stdout as one JSON document with `schema_version` 1, `session` and `pool`.
   Check the exact session ID and match masked IDs against the provider's pool. Report a null
   session as unavailable. When they differ, label `served_auth_id` as Last and `auth_id` as Next.
   Use the limiting window's own age and stale flag. Omit caller references, preferences and
   command fields. Never infer who pays from account order.
2. Exit 3 with `SESSION_NOT_SUPPORTED`: the proxy cannot say anything of the session. Do not read
   the band's snapshot or guess the session another way.

## Names

- Ask with a name the proxy lists for clients. A name no account has registered answers
  `unmeasured` with `name_not_registered`, even when the proxy would serve it through a prefix or
  an alias.
- A listed name that hides its model family (an alias) is judged on the all-models week alone, so
  `enough` for it does not show that the model's own week has quota left.

## Codex credits

On a Codex account, branch on `credits.state` (`unlimited`, `some`, `none`, `unknown`) and
`credits.stale`. `credits.balance` is the provider's figure as read, in its own credits: do not
copy it into a commit, a PR, an issue, a report or any other file.
