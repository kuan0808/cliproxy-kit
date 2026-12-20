---
name: quota-pool
description: Read the pooled quota of every account a CLIProxyAPI proxy routes to, per model, with the quota-pool CLI and the proxy's quota-pilot plugin. Use when deciding whether there is quota to start work on a model served through CLIProxyAPI, on its week or on another window such as 30 days, or when asked how much quota the proxy's Claude or Codex accounts have left.
---

# quota-pool

`quota-pool` reads quota-pilot's pool document from the proxy with its client key. Run
`quota-pool --help` for the options and the environment it reads.

One call answers one decision: `quota-pool --model <each model the work needs> --floor <percent>`.

## Before starting a conversation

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
3. Each model's `verdict`, given `--floor`:
   - `enough`: at least one counting account is read and at or above the floor.
   - `short`: there is a counting account, and every one is read and below the floor.
   - `unmeasured`: `unmeasured_because` says why: `inventory` or `registry` (the proxy's picture
     of its accounts is incomplete), `name_not_registered`, or `unread` (no read account is at
     or above the floor and some account is not read, or no account counts).
   - `not_pooled`: only providers quota-pilot does not read have the name.
   Without `--floor`, `verdict` is `null` and the figures stay.
4. `rows` has one entry per account. `counts` says whether it counts, `why_not` why not, and
   `weekly_left` is the percent of its weekly quota left when `weekly_read` is true. The ranking
   fields (`tier`, `blocked`, `reason`) are the proxy's estimate of where a new session goes and
   enter no verdict. `accounts` holds each account's windows with `read_at` and `stale`, and
   `read_failure` when its last read failed. `"late"` can also mean this call timed out while
   the shared read continues. In that case, `weekly_read`, `weekly_left` and the verdict still
   use the readings the proxy already holds. A later call may show the completed reading.

## Another window than the week (schema 2)

The call above judges the week only. To decide on another window, ask for it by name:
`quota-pool --schema-version 2 --model <model> --window <name> --floor <percent>`, for example
`--window 30d`. A name is a duration in its largest exact unit (`5h`, `7d`, `30d`, never `168h`),
with `@family` for a model's own week (`7d@fable`). Without `--window` the call lists each model's
`windows` and gives no verdict. It needs `python3`.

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

`quota-pool --session <claude:session id | codex:thread id>` reads one session instead of the pool.
It only reads and never changes the session.

1. Exit 0: parse stdout as one JSON document with `schema_version` 1, `session` and `pool`.
   `session` is that session alone: `auth_id` where its next turn goes, `takeover`, the last turn's
   `served_auth_id`, `model`, `context_length`, `last` and `totals`. `null` means no session: say
   so with `reason`.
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
