---
status: accepted
---

# Show model availability and Claude cooling beside replacement rules

The plugin can check the models that enabled accounts serve through `host.auth.models`.
It reports availability on each replacement step. No enabled account serving the target
means `unserved`. Incomplete membership means `unchecked`. The band and Ledger show
the result. [The walk](../architecture.md#replacement-orders) skips a known unserved
local target and stops where membership cannot be checked.

Claude model-level cooling affects whether a Fable refusal leaves another Claude model
available on the same account. The plugin sees only its own settings. When a rule names
a local Claude replacement, the page reads just
`GET /v8/management/config/upstream/claude/model-level-cooling` with the management key.
A missing setting means off. A failed check leaves it unknown. The page explains when
to enable it. This observation changes no route or account pick.
