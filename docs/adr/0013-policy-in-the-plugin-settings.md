---
status: accepted
---

# One Quota Pilot policy, two editors

The plugin loads a versioned policy from its file settings and reports the active revision
and any rejection in the management snapshot. Management-only
[operations](../architecture.md#policy-operations) hand out the schema and defaults, validate
a draft and preview a named request under it, writing nothing. In 0.5.0 the [Settings tab](../architecture.md#the-page) previews and exports.
Guarded writes remain disabled.

A separate page store could disagree with the proxy after a restart. The Settings tab
edits a draft of that policy and shares the file loader's schema, defaults and compiler. Settings
links back to the panel for plugin management. Client settings stay local, with examples
to copy.

## Which settings apply

- Without a policy, keep the original decoder, resolver and four editable panel fields
  (`fallback_map`, `min_five_hour_left_percent`, `idle_poll_minutes` and `context_lengths`).
  With neither format present, use the defaults without writing anything. No account, replacement
  model or cross-provider destination comes preselected.
- With a policy, suppress the four fields. A valid policy alone takes effect. Report any flat
  fields left or written by an old form as ignored. A null, invalid or unsupported policy must
  never activate them. Retain the last valid revision on a failed reload. On an invalid cold
  start, report the failure, use basic default account order and disable automatic replacement.
  Ignore saved automatic routes and let those requests use the requested model.
- Require explicit adoption, including by file. Preserve legacy values outside the new bounds
  until the user chooses valid replacements. Before conversion or first write, explain the change
  of editor, whether Settings can save, and how to restore the form. Compare the outcomes of both
  [manual paths](0015-ordered-replacements-and-confirmation.md) and disclose the
  [caller scope requirement](0017-client-companions-and-session-ownership.md) that starts at
  activation. This restriction calls for a middle-number release. An upgrade alone must preserve
  the legacy first turn.

## What counts as saved

Read only this plugin's settings and individual host facts as in
[ADR-0008](0008-the-ledger-reads-two-host-facts.md). Preview a named request on the existing
snapshot with the same evaluator as a pick, without polling, sending a request upstream or
changing state. Offer separate exports of the original plugin settings and the draft. To
downgrade, restore the saved flat settings and remove policy before loading the older plugin,
which would ignore policy.

Settings must offer preview and export only until both guarded writing and activation are proven
on the host. Never use the panel's unchecked PATCH. A direct save would require a trusted server
and a strong whole-file ETag checked again at write time. Preserve unrelated settings. On conflict,
keep the draft and require a new comparison and confirmation even for an unrelated file edit.

Persistence alone cannot prove activation. Compare the reviewed policy with the reread settings
and the plugin's applied revision on the same server and boot. All three must agree by the
server's SHA-256 digest of the canonical effective policy, also used for validation and preview.
This digest cannot replace the file ETag. Neither a version number nor ordinary runtime support
under [ADR-0010](0010-cliproxyapi-8-0-66-is-the-oldest-proxy-supported.md) proves safe saving.
