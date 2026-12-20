---
status: accepted
---

# Show model availability independently of replacement rules

The plugin can check the models that enabled accounts serve through `host.auth.models`.
It reports availability on each replacement step. No enabled account serving the target
means `unserved`. Incomplete membership means `unchecked`. The band and Ledger show
the result. [The walk](../architecture.md#replacement-orders) skips a known unserved
local target and stops where membership cannot be checked.

## Superseded cooldown cue

A Claude-only lookup of the proxy setting beside legacy replacement rules could not
explain the next request. Remove that lookup. Use the current model decision even
when no replacement exists. Host inventory exposes account-wide holds. A model-only
hold can still narrow the actual offer. See [ADR-0014](0014-picks-without-a-resting-last-resort.md).
