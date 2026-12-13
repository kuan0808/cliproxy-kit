# A model's fallback is an automatic route, named by the one fallback map

A model can run out before its account does (Fable's weekly limit), and a session asking for it then
fails until someone picks another model. quota-pilot runs what `fallback_map` names for that model
in its place, by itself within a provider, once the model is used up on every account
([Running another model](../architecture.md#running-another-model-when-one-is-used-up)).
We chose to extend the map that already sent a used-up provider's sessions elsewhere, so there is
one rule and one place to read it, and to act in the proxy, where every request passes.

## Considered Options

- CLIProxyAPI alone: it has no ordered fallback from one model to another when a model's allowance
  runs out; its alias pools rotate across upstream names and fail over only before output.
- The band switches `/model`: Claude Code would know which model it runs, but only between turns
  and only in a session that has the band, so the refused turn fails first, and subagents and
  sessions without a prompt are not covered.
- A second setting, an ordered list for each model: two maps, two triggers and two orders to
  explain, for what following one map again already gives (`claude-fable` to Opus, `claude` to
  Codex).
- A built-in order of models with no setting: which model may stand in for which is a choice of
  price and quality, the owner's.
- Going back as soon as the model can serve again: a second cold write the user did not choose,
  against ADR-0001's reasoning; the route ends by itself only once the session's cache is gone.

## Consequences

Claude Code still believes it runs the model it asked for, so the band identifies the model that
answers and offers `back`. Keeping requests unchanged makes target compatibility a requirement.

The live routing contract, including Claude's cooling setting, manual offers, local model
selection and recovery, belongs to
[Running another model](../architecture.md#running-another-model-when-one-is-used-up).

## Accepted design, implementation pending

[ADR-0013](0013-policy-in-the-plugin-settings.md) and
[ADR-0015](0015-ordered-replacements-and-confirmation.md) keep the legacy resolver, four panel
controls and header-only first turn on upgrade without policy. A valid policy would take
precedence over flat fields. Never mix formats or fall through to them on invalid policy.
On activation, policy v1 would follow only the matched source's list, prove that every serving
account has used up the requested model's quota and check each target independently. A verified
first main turn could use a same-provider replacement with caller scope before any success.

Preserve both Claude Code paths, even with a newer band on 0.4.1. By default keep the mapped
exhaustion alert and the independent switch menu, which follows the newest recognized model per
product line, up to three per provider, even with quota left and no map. Retain the original press,
optional cold question and Back. Disclose the whole-session scope and the uncertainty of translated
size and tool continuity. Neither path permits automatic crossing, a broader target list, another
direction or another client. New crossings remain deferred pending verified identity,
compatibility, fit and a deliberate choice of the disclosed destination. A reminder grants no
permission. Declining a future offer would send nothing and allow skipping that destination
only on a later main turn.
