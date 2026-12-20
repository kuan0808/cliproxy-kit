# The surfaces read the plugin's codes, never its sentences

Status: accepted. Pick reasons are coded in this source build: the model snapshot's `preview`
([Serving accounts](../architecture.md#serving-accounts)) gives each `reason` its `reason_code`
and `reason_params`, and the Ledger's likely pick words the preview by those codes alone
([The page](../architecture.md#the-page)). The band, and the rest of the page, still read
sentences.

quota-pilot is the only place that decides (which account, which model, why), and the band and the
page only show it ([quota-pilot](../architecture.md#quota-pilot)). In 0.1.x they find out what
was decided by matching the plugin's English (`switch_reason` starting with `resting`, a reason
ending in `used up`, a map of seven sentences in the ledger), so rewording either side silently
changes which row shows and whether a turn counts as cold. From 0.3.0 every fact a surface acts
on travels as a code beside the sentence (`reason_code`, `switch_kind`, `route_stop`, the parsed
`fallback_rules`), each surface words it itself, and the sentences stay only for older bands and
the log.

## Considered Options

- Keep matching, with a shared fixture of sentences: catches a reworded sentence in tests, but two
  surfaces in two languages still parse prose, and a new reason needs three edits.
- Raise `schema_version` and drop the sentences: every band older than the plugin would refuse the
  snapshot, and bands update days apart from the plugin.

## Consequences

A band is released before the plugin it describes reaches the proxy, so a band works with the
plugin of the release before it: it reads a code when it is there, and one function keeps the old
matching for a plugin that sends none. That function is deleted only by a release that raises the
band's stated minimum plugin version. The band ([quota-band](../architecture.md#quota-band))
carries that minimum as one constant and says so, once, when the proxy runs an older quota-pilot.

## Pick reason codes

One decision serves the pick and its preview (`plugin/core/decision.go`), so a code says what the
pick does, not what a surface guessed. Each code travels with the sentence the pick already gave,
for older readers and the log.

| `reason_code` | Where | `reason_params` | `reason` for older readers |
| --- | --- | --- | --- |
| `host_selects` | decision | `why`: `no_session`, `no_candidates`, `unsupported_provider` | left to the proxy's own selector |
| `binding_kept` | decision | `switched` when the user chose it | the binding's own reason |
| `binding_left` | decision | `from`, `move` (a `switch_kind`), `cause` | previous account unavailable; *the new account's rank*, or moved while idle; *its rank* |
| `new_binding` | decision | | *the chosen account's rank* |
| `retry_held` | decision | `account`, `failure` | quota-pilot: *account* lost its connection; retrying it now; *account* is next if needed |
| `awaiting_record` | decision | `account` | waiting for the record of the attempt just answered with the bound account |
| `ready` | row | `window`, `reset_at` | weekly quota resets soonest, Weekly Opus quota resets soonest |
| `quota_unknown` | row | `window` | quota unknown |
| `nonweekly_measured` | row | | non-weekly quota measured |
| `five_hour_low` | row | `window`, `floor_percent`, `back_at` | 5-hour quota low |
| `used_up` | row | `window`, `back_at` | weekly quota used up, Weekly Opus quota used up |
| `resting` | row | `until` | resting after 2 failures |
| `disabled` | row | | disabled |
| `cooling_other_model` | row | | cooling down on some model |
| `not_offered` | row | `move` | not offered |
| `not_registered` | row | | the proxy does not serve the model with it |
| `extra_pick_unjoined` | `extra_usage_check` | | the pick names no request quota-pilot read; no extra usage preference |
| `extra_request_unverified` | `extra_usage_check` | `why`: `fast`, `unknown`, or why it is not a main turn | not a standard main turn quota-pilot can check; no extra usage preference |
| `extra_model_variant` | `extra_usage_check` | `kind`: `variant` (a suffix or a 1M beta) or `alias` | the request asks for a variant or an alias of its model, which no payer rule covers |
| `extra_model_variant` | `extra_usage_check` | `kind`: `route` (a route of the session sent it to another model) | a route changed the session's model; the preference only places a request on the model it was sent for |
| `extra_model_uncovered` | `extra_usage_check` | `role`: `main`, `advisor` or `fallback` | the request names a model no payer rule of this permission covers |
| `extra_scope_inactive` | `extra_usage_check` | `why`: `unknown_selector` or `scope_mismatch`, absent when no rule of this permission is in effect | no payer rule of this permission names this caller's selector |

A reader that does not know a code shows the `reason` beside it, or a plain "no explanation for
this yet" when there is none, and acts on nothing it cannot read: no row, switch, retry or
warning follows from an unknown code.

`extra_usage_permission` is `manual` when a claimed choice decided the account, `automatic`
when an automatic payer rule did
([ADR-0018](0018-extra-usage-preference-is-not-quota.md)) and `unavailable` otherwise: a Claude
extra usage reading alone is handed on as evidence and permits nothing. While an automatic rule is
in effect, or the session's binding is one the preference placed, a decision the preference could
not act on carries `extra_usage_check`, `{reason_code, reason, reason_params}` with one of the five
`extra_` codes above. While any payer rule is in effect, or its binding is extra-derived, the
session's `extra_usage` keeps what its last main pick made of it: `permission`, `auth_id`, `at`, the
same check, and `manual`, the conditional manual verdict, `verdict` `one_matching_choice` or `none`
with one of the same codes checked against the manual rules; a main pick with no rule in effect and
no extra-derived binding clears it. A preview carries no `extra_usage_check`. A reader that knows
none of these shows the `reason`, as for any code.
