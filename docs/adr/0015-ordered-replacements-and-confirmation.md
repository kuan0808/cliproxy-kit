---
status: accepted
---

# Follow the requested model's order and require a choice to cross providers

A session may use another model when its requested model has no included quota left.
The owner needs to know the order for that request without chasing rules for other models.
Match one exact source, longest prefix or provider wildcard in `policy.fallback_map`.
Read its list once. An empty order rules out replacements. A destination never supplies
another order.

A same-provider `auto` step needs a qualified main turn, known source exhaustion and
context fit. Resolve a pending manual choice and possible automatic payer on the source first.
Skip unserved or exhausted targets and suspended questions. Stop on uncertainty about membership,
quota or fit. Reject local `ask` and unsupported directions when authoring the list. A successful
main turn commits the provisional choice for that caller in memory. Recheck the route
against the order through its target. A change there starts a fresh walk. A spent or removed
target also sends the next main turn back through the source's list. [ADR-0017](0017-client-companions-and-session-ownership.md)
defines identity and [the replacement order](../architecture.md#replacement-orders)
defines return conditions.

A step on another provider requires `ask` and never runs on its own. With
`transfer.mode: suggest`, reaching an eligible Claude to Codex step gives the band's
question to the verified session owner. Name the provider and model, full history and
tool data, side requests, cache risk and how to return to the requested model.
The [band controls](../band.md#choosing-another-provider) let the owner accept the route for
future turns or decline for this exhaustion episode. Neither action replays a
request. Recheck the same decision on press and before dispatch. The separate switch menu follows
the proxy's model list independently. Both apply to the whole session. Neither can
guarantee that tools and context will work on another provider.

`manual` leaves provider changes to the menu. `off` blocks them and suspends standing
routes across providers. The owner can end a route in every mode. Google products are observed
only. No step opens a new approval channel.

Evaluate [low-quota reminders](../architecture.md#low-quota-reminders) independently of
the replacement order. A positive threshold in `suggest` applies while included quota
remains. Exhaustion belongs to the replacement decision alone.

## Shared preview

The policy matcher returns the winning source and lower-priority matches. An empty list wins
until removed. Only the requested model's list participates. The fit check accepts equality,
reserves the requested output or 32,000 tokens and requires a known limit. The clock for
automatic return is independent of account movement. Known background turns renew neither.
