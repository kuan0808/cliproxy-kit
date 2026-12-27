---
status: accepted
---

# The policy says which accounts are used

The owner wants to use only some accounts for a while: one alone, all but one, or one until its quota
resets. Until now the only way was to disable a sign-in on the proxy, which also hides its quota and
has no end. `policy.accounts_in_use` says, per provider, which accounts are used, from when, until
when, and what happens when those run out. An account that is off is never used, not even as a last
resort. [Accounts in use](../architecture.md#accounts-in-use) gives the shape and the rules.

The choice sits in the [policy](0013-policy-in-the-plugin-settings.md), beside the account order: one
write, one collision check and one undo for both.

- A time counts by itself. Every question compares the clock, so nothing is written when it passes
  and nothing is missed while the computer sleeps.
- While the choice leaves an account out, one it does not name waits until the owner turns it on,
  because the owner chose without it. The time that brings the other back does not start it: quota
  the owner has not agreed to is never used. With no account left out, a new one is used at once, as
  before.
- The choice names accounts by [reference](../architecture.md#serving-accounts). The plugin keeps the
  reference last verified for each credential in its saved state. Without it, the first seconds after
  a start, before the first identity read, could not tell which account is off.
- A refused file still gives its choice when that part reads by itself. A damaged part keeps the last
  choice. A start that finds only a damaged part uses every account and says so (`AccountsUnread`).

## Changes to earlier decisions

- [ADR-0014](0014-picks-without-a-resting-last-resort.md): "No global stop setting exists" and "can
  stop only on a proven client path" no longer hold for a provider with an account that is off. When
  the accounts in use cannot serve, its requests stop, or the others take over when the owner chose
  so. Both still hold for resting accounts and for a provider with no account off.
- [ADR-0013](0013-policy-in-the-plugin-settings.md): its draft and Save give way to a settings page
  that saves each change at once, through the same check and conditional write. "A rejected reload
  leaves the last accepted settings in effect" no longer holds for the choice of accounts.

## Considered options

- The proxy's own switch for a sign-in: it has no end, stops the reading of its quota, and cannot let
  the account take over when the others run out.
- A file or a saved state of our own: two places to write, and an undo or a collision check of the
  policy would miss one of them.
- Refuse the whole choice with the rest of a refused file: at a start, a typing error elsewhere would
  switch every account back on.

## Consequences

An older plugin refuses a key it does not know and starts with the defaults. After a downgrade every
account is used, and nothing can warn of it.

A credential file signed in to another account under the same name counts as the old account until its
sign-in is read again, with its next quota reading: about five seconds after a start, and while the
proxy runs up to `idle_poll_minutes`, or longer while background readings are paused.
