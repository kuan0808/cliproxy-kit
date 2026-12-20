---
status: accepted
---

# Keep one policy in the plugin stanza and save it directly

The owner must be able to edit a rule, see the likely result and tell whether the proxy is
running it. CLIProxyAPI owns the configuration file, reloads plugin settings and exposes a
management write for an individual path. The plugin can validate a complete draft without
changing any running decision.

Use one mapping under `plugins.configs.quota-pilot.policy`. Its boundary lets the host
replace the complete rule set in one write. A merge could keep a rule the owner removed.
Writing the whole plugin stanza could damage unrelated options. The mapping needs no
version selector. Omitted values use the schema's defaults. One compiler supplies the
effective values, canonical digest and field errors for the loader, checker and page.

## Saving

1. Validate the in-memory draft. Allow a write only for the checked revision. Fetch the
   plugin stanza with its file tag and confirm the server, boot, load and running digest.
2. Use the panel's management API to `PUT` the policy child. Send the strong `ETag` in
   `If-Match` for an existing stanza. A missing stanza has no tag. On a conflict leave
   the draft available and do not retry the write automatically.
3. Show that the file was saved while the plugin reloads. Verify the file and compare
   the plugin's applied digest to the checked draft. Show a rejection from a new load
   with the field and reason. Keep edits on failure. An uncertain reply offers a
   read-only check.

A rejected reload leaves the last accepted settings in effect, with payer preferences
suspended. Only another valid load can enable them. Settings starts its draft from the rejected
file's policy, every value as written and the rejected one marked, or, when it cannot hold all
of that policy, from the last accepted settings with their payer rules, saying a save replaces
the file's policy. A save never drops a rule the owner kept. [Saving settings](../architecture.md#saving-settings)
describes the protocol and its [host contract test](../../plugin/hostcontract/operations_test.go).
