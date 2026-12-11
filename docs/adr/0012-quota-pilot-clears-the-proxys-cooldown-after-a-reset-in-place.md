# quota-pilot clears the proxy's cooldown after a reset in place

Until 0.2.3 quota-pilot never changed the proxy's own state: the proxy's cooldown decided which
accounts were offered, and quota-pilot chose among them. That cooldown, set from a refusal's
`retry-after` and quota headers, outlives a later success and a restart, and a reset in place (a
manual reset or a plan change) does not end it either, because the proxy cannot see it. After a
manual reset on 2026-11-17 the proxy went on refusing every Opus request on all three accounts,
with a reset 82 hours away, while quota-pilot read them as having quota. So once a window is
confirmed to have started over before its reset time, leaving quota, quota-pilot asks the host to
clear that account's cooldown (`host.routing.reset_cooldown` with its auth index), once per reset
([The proxy's cooldown after a reset in
place](../architecture.md#the-proxys-cooldown-after-a-reset-in-place)). A window that ends at its
reset time is never a reason to clear: the cooldown the refusals set ends then, or holds for another
window that has not reset.

## Considered Options

- A button on the account's row: quota-pilot sees only whether the proxy offers the account at all,
  not its cooldown per model, so the page could not tell the user when to press it, and an account
  stays refused until someone does.
- Never clear, and only say that the proxy still holds the account back: the same blindness makes
  that hard to say, and the account stays refused until the cooldown runs out, days after a weekly
  refusal.

## Consequences

A wrong guess costs one refused request, after which the proxy sets a new cooldown. The host's reset
clears every model's cooldown on the account, so one for a window that did not reset (Opus's own
week, when only the shared week reset) goes too, at the same cost. A clear that fails is the
plugin's last error until a clear of that account works.
