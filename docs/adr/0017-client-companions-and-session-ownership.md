---
status: accepted
---

# A client companion can act only for the session it proves

The [terminal companion](../architecture.md#the-terminal-command) and read-only Codex status
line ship in 0.6.0. A client thread id, cache key and the session id on a pick can differ.
A control acting on a guessed match could change another session. Require an unambiguous link
between the requesting principal and the actual session, checked again at dispatch. Without it,
allow only the existing pool or observation capabilities.

0.6.0 was never released: people went from 0.4.1 to 0.6.1, which has all this record says of 0.6.0.

## Sessions saved without the mark

One exception to the unambiguous link: an owned session restored from a record without the
`ambiguous` mark counts as its saved key's alone. 0.4.1 saved every session that way, so its
record cannot say whether another key was served too. The exception opens the band to that key
and, after its next verified main success, also `quota-session`, replacement offers and the
extra usage preference.

0.4.1 already showed that key the band and let it switch. A second key in one session is rare,
and hiding every session open during an update is the greater harm.

The exception ends at the first success of another key, which makes the session ambiguous for
good. Otherwise it goes with the session, after 24 hours without use unless a user-chosen binding
or route [keeps the session](../architecture.md#management-routes-and-the-page). Going back to
0.4.1 and updating again brings the same exception, also for a session 0.6.0 had marked
ambiguous, since 0.4.1 rewrites the state without the mark.

## Before the first success

A session header alone cannot authorize automatic same-provider replacement.
An authenticated first main turn can use
a configured local replacement without a previous success or a failed attempt on the source.
Require an authenticated host caller scope, an unambiguous native session root and main purpose,
fresh proof the source is used up, usable target quota, context fit and protocol compatibility.
Reconcile identity at interception. Without that evidence, withhold the replacement and explain
why. Never use ordinary dispatch to bypass a suspended choice.
[ADR-0020](0020-codex-says-which-request-is-a-main-turn.md) says what proves main purpose in Codex.

Keep provisional choices separate by caller scope, protocol, root, requested provider and model,
and generation. Commit a binding or alias only on a correlated main success. Discard provisional
work on failure, mismatch, cancellation, timeout or a stale generation. A provisional choice
grants no private access.

## Personal controls

Require a successful session owner for any new personal view, command, offer, reminder or
crossing. Match the caller scope to the accepted principal on successful usage for the same
request, root, purpose and generation. Neither a client-key hash nor a thread id establishes
that match. A shared key identifies one principal and cannot prove human intent.

Bind the mapped question to that session, principal, boot, generation and episode.
Use the owned command history to answer duplicates. A persisted dismissal cannot grant
permission to transfer history. A restart requires a new choice before a mapped crossing.

Keep the Claude Code band and its [manual routes](0015-ordered-replacements-and-confirmation.md),
owner checks, whole-session scope and Back. Follow
[ADR-0009](0009-quota-pilot-reads-no-claude-code-file.md) for titles and projects. Clients
supply their own metadata; the proxy reads no client file.

Distribute the optional terminal companion and read-only Codex status provider together,
separately from the plugin. Alongside `show`, `watch` and a human-confirmed account
`switch`, allow a verified Claude owner to identify the client and to confirm a one-turn
preference or its cancellation at a terminal. Share the band's command history and result
([ADR-0018](0018-extra-usage-preference-is-not-quota.md)). A status line,
hook or model-facing tool cannot approve a route. Only the owned Claude Code band can answer a mapped question.
Expose the same [reminder](../architecture.md#low-quota-reminders) on owned band and terminal
reads. Keep dismissal local to the renderer and never consume a warning on a read.
Keep Gemini at observation of proxied activity until identity, scope and each
control are independently proven.

Recheck the provisional target before dispatch. A policy change or a different generation cannot
commit a stale success. A choice in the band affects future requests only.

## Client readings

Show actual service separately from the next selection when they differ. A terminal switch
binds its confirmation to the boot, session, generation, account and model. Correlate
the receipt and resulting selection before reporting success. An uncertain delivery requires
a new read. A footer can retain stale data only for a transient failure in the same thread,
proxy and principal. Invalid replies, rejected keys and lost ownership clear the account.
