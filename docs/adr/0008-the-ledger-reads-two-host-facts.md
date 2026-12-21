---
status: accepted
---

# Show model availability beside replacement rules

The plugin can check the models that enabled accounts serve through `host.auth.models`.
It reports availability on each replacement step. No enabled account serving the target
means `unserved`. Incomplete membership means `unchecked`. The band and Ledger show
the result. [The walk](../architecture.md#replacement-orders) skips a known unserved
local target and stops where membership cannot be checked.

The earlier Ledger also read the host's model-level cooling setting for a Claude
replacement. The verified serving set and decision now supply the current reason, including
before a replacement exists. A separate settings check could disagree with that decision.
Keep the host setup advice in the [configuration guide](../configuration.md).
