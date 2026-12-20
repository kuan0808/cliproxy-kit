---
status: accepted
---

# A client companion can act only for the session it proves

The [terminal companion](../architecture.md#the-terminal-command) and read-only Codex status
line ship in 0.5.0. A client thread id, cache key and the session id on a pick can differ.
A control acting on a guessed match could change another session. Require an unambiguous link
between the requesting principal and the actual session, checked again at dispatch. Without it,
allow only the existing pool or observation capabilities.

## Before the first success

Upgrading either the band or the plugin must preserve the legacy resolver's header-only
first-turn fallback. Drafting, exporting or a pending or failed first application does not
activate [policy v1](0013-policy-in-the-plugin-settings.md). A verified rollback restores the
legacy behaviour.

Once policy v1 takes effect, including by file, a header alone cannot authorize automatic
same-provider replacement. Explain this before adoption. A verified first main turn can use
a configured local replacement without a previous success or a failed attempt on the source.
Require an authenticated host caller scope, an unambiguous native session root and main purpose,
fresh proof the source is used up, usable target quota, context fit and protocol compatibility.
Reconcile identity at interception. Without that evidence, withhold the replacement and explain
why. Never use ordinary dispatch to bypass a suspended choice.

Keep provisional choices separate by caller scope, protocol, root, requested provider and model,
and generation. Commit a binding or alias only on a correlated main success. Discard provisional
work on failure, mismatch, cancellation, timeout or a stale generation. A provisional choice
grants no private access.

## Personal controls

Require a successful session owner for any new personal view, command, offer, reminder or
crossing. Match the caller scope to the accepted principal on successful usage for the same
request, root, purpose and generation. Neither a client-key hash nor a thread id establishes
that match. A shared key identifies one principal and cannot prove human intent.

Keep the Claude Code band and its [manual routes](0015-ordered-replacements-and-confirmation.md),
owner checks, whole-session scope and Back. Follow
[ADR-0009](0009-quota-pilot-reads-no-claude-code-file.md) for titles and projects. Clients
supply their own metadata; the proxy reads no client file.

Distribute the optional terminal companion and read-only Codex status provider together,
separately from the plugin. Limit the terminal to `show`, `watch` and a human-confirmed account
`switch` between turns. Fall back to read-only information with an older plugin. A status line,
hook or model-facing tool cannot approve a route. Defer new provider-change commands, approvals
and reminders. Keep Gemini at observation of proxied activity until identity, scope and each
control are independently proven.
