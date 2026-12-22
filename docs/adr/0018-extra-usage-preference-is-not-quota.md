---
status: accepted
---

# Prefer Claude extra usage only after included quota, by explicit permission

The [manual choice](../architecture.md#manual-extra-usage) uses the owned command history.
Mode and offer are unknown between turns. Acknowledging it therefore changes no binding.
It expires after ten minutes and can authorize only the first pick of the next main execution.

Changing the order of accounts can change who pays. A Claude account with its extra usage on
answers after its included allowance is used up, and its payer is charged. So keep the included
windows intact and allow a conditional preference, for standard mode only, after every included
choice: with a verified unspent reading, an explicit permission scoped to one account, one
literal model and one verified caller, and a real offer at each pick. Neither a binding nor a
Switch creates future spending authority.

The Ledger displays Claude's monthly limit, use and remaining amount in the reported
currency, alongside the reading state and age. The management Ledger request
adds them once per seat before a model is selected. Keep the figures only in memory and in
the live management response. Exclude them from logs, persisted state, disk snapshots,
band and client responses. The display cannot authorize a pick or rank accounts by cost.

## Where it acts

Only at a **qualified main pick**: a pick the plugin joins to one standard-mode native main
execution on the session's canonical root, by the host's request id on the pick, with the same
caller scope, model and generation. A retry of that execution is one too. Where every offered
account is used up on included quota, a valid manual choice comes first. Automatic selection
prefers the first account in rank order authorized for every model the request names. A usable included account, even a low one,
and an account whose reading is unknown or stale both come first, as they do today.

A binding the preference placed keeps that origin for as long as the session stays on the account.
At each later qualified main pick it checks, in order: the bound account's own included quota, then
an offered account ready for the request (the one move this series makes off a serving account
without a failure), then fresh manual or automatic authority, then whether the baseline's own order chose the
account for such a request before. When none holds, the binding is withheld from that execution:
every pick of it is chosen as for a session with no binding, and the binding stays so its origin is
not lost. The check runs whether or not an automatic rule is in effect, so a revoked rule, or rules
a rejected reload suspends, leave no authority behind. A pick that is not qualified (a child, a side
request, Fast, unknown mode, no join) follows the binding as an ordinary one.

The preference starts nothing: no retry, attempt, stop, cooldown clear, provider crossing,
timer, proactive move or failback. It never infers acceptance, eligibility, charge or permission
for a peer account.

## Considered Options

- Rank by amount left: a reading is old the moment it is taken, and an amount says nothing of
  whether Claude accepts the request; it also puts spending ahead of an included account that is
  merely low.
- Let a binding carry authority: a session placed once would keep spending after a revocation,
  and a Switch would become a way to grant it.
- Decide by the host's version: the plugin cannot read it, and a version proves no behaviour. A
  test on each pick decides instead.

## Consequences

- The join needs the request id the host puts on a pick. CLIProxyAPI 8.1.23 carries it and is the
  one version the join is proven on; 8.0.66 to 8.0.69 carry none, so there every pick is unjoined
  and the preference is off, with its reason. No version floor changes.
- The plugin reads the request as the client sent it. Host settings that rewrite a Claude request
  after an account is picked (`anthropic-beta-append`, `anthropic-beta-strip`, `payload`,
  `oauth-model-alias`, `server-side-fallback`) can make a covered request draw on a model or a
  context size no rule names. The preference is supported only on a host whose settings leave the
  model, betas and speed of Claude requests as the client sent them.
- An extra-derived binding is kept in memory only and never saved: after a restart the session
  chooses afresh. The one saved addition is the selector association, a hash of the caller scope
  in the [saved state](../architecture.md#files).
- Five new reason codes say why the preference did not act
  ([ADR-0007](0007-surfaces-read-codes-not-sentences.md#pick-reason-codes)).

## Shared preview

Evidence for an extra-usage action expires at the earlier of ordinary reading expiry and
25 minutes, the default freshness interval. A longer background interval must never extend
that authority. A preview without caller evidence cannot authorize payment.

The pre-route check can keep a qualified next turn on its original model for a pending manual
choice. The same decision suppresses a competing mapped alert. Reservation still belongs to one
joined execution and only the actual pick can grant a preference. A miss never creates a second
turn.

## Owned choices

Mint a client reference on correlated Claude main success, independently of any payer rule.
Reveal it on demand so the owner can match the first rule without guessing from timestamps.
A preference binds the accepted owner, canonical conversation, boot, generation, literal model,
target and nonce. Cancellation must name that exact pending choice. Both use the same command
history on the band and terminal. Switching accounts grants no authority.

Use verified serving accounts for conditional presentation and the real candidates at pick.
A low or unverified included reading blocks both payer permissions. On exhaustion, consider a
valid reservation before automatic preference and automatic replacement. An active automatic
route yields only to that reservation, for one native execution, without changing the route.
A prior rewritten pick can identify the original literal but never authorizes a rewritten
request. Check all named models again on the first joined pick. A retry must qualify
independently. Only the host join observed on 8.1.23 is proven. A version prefix cannot stand
in for that proof.
