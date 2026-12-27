---
status: accepted
---

# Settings save at once and can be undone

The owner found the settings page hard to use: a change was staged in a draft, compared in a preview
and written by a Save button, and switching an account off for an afternoon took all three. He wants
to press once and see what happened.

Every change on the settings page counts when it is made. The page shows it at once, writes it, and
says in one message what it did once the plugin runs it. One press takes it back. There is no draft,
no preview and no Save. [Saving settings](../architecture.md#saving-settings) describes the protocol.

- The write itself is unchanged from [ADR-0013](0013-policy-in-the-plugin-settings.md): the plugin
  validates the policy, the file is written only at the revision that was read, and the applied
  digest confirms it. What a page cannot confirm it does not claim.
- Undo takes the place of the preview. It is offered in the message, at the top of the page and on
  the usual key, and it takes back this page's part only.
- A question comes only before what an undo cannot repair: a provider that stops, so that running work
  fails, paying, which costs money, and replacing a file whose contents the page cannot show. A
  question before every change would be answered unread.
- A change that does not get through is taken off the page. What is shown is what runs or is being
  written, never something that waits for a press nobody remembers.
- Two pages can change different things without asking anyone: only what this page changed goes on
  top of the file, and the message says what both do together. For one thing changed twice, the later
  press counts, and one undo gives the other page's value back.

## Changes to earlier decisions

[ADR-0013](0013-policy-in-the-plugin-settings.md): the draft, its reconciliation by hand in step 4
and the shared preview on the settings page give way to this. The one policy, its place in the plugin
stanza and the conditional write stay.

## Considered options

- Keep Save and make it easier to see: it stays two presses, and an unsaved page looks like a saved one.
- Save after a pause: nobody can tell when a change counts, and leaving during the pause loses it.
- Ask before every change: slower than the draft was, and the question that matters is lost among them.

## Consequences

Undo steps live in the page. After it is closed, a change is taken back by making the opposite one.
Someone who tries things out does it on the running proxy, for as long as it takes to press Undo.
