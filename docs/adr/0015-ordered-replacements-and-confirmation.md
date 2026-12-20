---
status: accepted
---

# Each requested model owns its replacement order

Policy v1 now walks each requested model's own order for same-provider automatic steps
([replacement orders](../architecture.md#replacement-orders)). [Transfer mode](../architecture.md#transfer-mode) limits the band's existing
manual paths. New confirmations and crossings remain unavailable. Following a destination's rule makes an Opus
edit change what happens to a Fable request. Keep the [flat map](0006-a-fallback-is-a-route-by-the-fallback-map.md) until
explicit [policy adoption](0013-policy-in-the-plugin-settings.md). Once policy v1 is active,
walk only the requested model's list, once. Match the provider's exact model first, then the
longest matching prefix, then the provider wildcard. An empty list blocks inheritance. Never
combine the two resolvers.

Only a main turn with fresh proof that every member of a complete, nonempty serving set has used
up an applicable limit can start an automatic fallback. Low quota, a 429 alone, rest or missing
offers cannot establish that. Check each destination independently. Skip known unusable targets,
including those sharing the spent limit. Stop on uncertain membership, compatibility or fit.
Automate only configured same-provider replacements, scoped to the requested model, subject to
[the first-turn rule](0017-client-companions-and-session-ownership.md). If the target runs out,
start again from the original source.

## Two manual paths in Claude Code

Preserve the 0.4.1 band's separate choices. Neither has a verified transfer check.

- The `use <model>` alert requires a used-up model and a mapped destination. Before replacing
  the legacy settings, even by file, capture only demonstrably equivalent eligibility for the
  original source, client, destination and scope. Recheck at use. This local record limits the
  alert and grants no consent. A fresh install, copied policy, alias, wildcard or stale command
  cannot create one. If equivalence cannot be established, explain why and keep or restore the
  working legacy settings.
- The switch menu lets the user choose a provider and model even with quota left and no map.
  Keep providers with accounts and matching registered models. Exclude the current provider
  unless routed, when the original provider is excluded instead. Allow another model on the
  routed provider and mark the current model as non-actionable. Keep the newest recognized
  model per product line, newest first, at most three per provider. Follow registrations and
  removals as 0.4.1 does. Never freeze that list at migration or derive it from policy.

Both use the original key, owner, session and eligibility checks, deliberate choice, optional
cold-turn question and `route` command. Preserve acknowledgement, refusal, cancellation, expiry
and full-history continuation. Disclose the recipient, whole-session scope including side
requests, possible cold turn and limits of the context estimate. Preserve the
[existing fit calculation](../architecture.md#running-another-model-when-one-is-used-up)
and reject requests that do not fit. The estimate cannot guarantee translated size or tool
continuity. Add no confirmation step. Opening a menu, cancelling or saving a setting sends no
conversation. Back ends a route between turns without replay. Switching accounts remains separate.

## Compatibility

Compare the actionable alert and menu separately on the same session, band snapshot and last
successful `/v1/models` response, including a cached list after a failed refresh. The plugin's
registry or a new fetch cannot prove what the band saw. Neither path may expand the other.

| Pairing or policy mode | Mapped alert | Dynamic menu |
| --- | --- | --- |
| Either band with 0.4.1 or a newer plugin in legacy mode | Original action | Original choices |
| Active policy, `suggest` (default) | Equivalent legacy action only | Original choices |
| Active policy, `manual` | Hidden | Original choices |
| Active policy, `off` | Denied | Cross-provider commands denied |

A new band with 0.4.1 must preserve both press sequences without new negotiation. Enforce
restrictions on the newer plugin even if an old band shows the action. Explain the effect before
saving. With `off`, suspend further cross-provider sends and retain Back and account switching.
On downgrade restore the original settings first and recheck both paths and Back.

## Deferred crossings

Never cross providers automatically. No new client, direction or target outside the original
dynamic behaviour inherits either exception. New checks, two-way actions and reminders are
deferred. Explain why new cross-provider steps are inactive. They produce no offer, reminder,
approval or send. An advisory grants no permission. Independent features need no new crossing.

Any expansion would need separate approval and a successful session owner. At offer, approval
and every send, require trustworthy host, client, executor, translator, tool and transport
evidence, tool continuity and authoritative or conservatively bounded destination size including
output reserve. Bind consent to the owner, session, generation, exhaustion episode, effective
rule revision, scope and exact destination. Recheck changes to tools, authority, scope and cold
cost. An unrelated polling edit leaves consent intact. Declining sends nothing and can skip
that destination only on a later main turn. Silence cannot trigger replay.
