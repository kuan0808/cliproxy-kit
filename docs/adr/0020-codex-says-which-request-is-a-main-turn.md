---
status: accepted
---

# Codex says which request is a main turn

[ADR-0017](0017-client-companions-and-session-ownership.md) lets a client act only for a session a
main turn proves. For Codex, "main" was read from top-level `tools`. Current Codex models send none,
so their threads never linked, while a compact or a title request on an older model carried them and
counted as main. Codex states what each request is for in the turn metadata it sends with it.
A Codex request is now a main turn when that statement says so and agrees with the ids the request
itself carries. See [What Codex says of a request](../route-identity.md#what-codex-says-of-a-request).

## Considered Options

- Treat missing `tools` as a main turn for the models known to send none: a compact, a memory request
  and a review on those models look the same, and the list of models changes without notice.
- Look for tools elsewhere in the body, where these models keep them: a compact and a side chat
  carry them too.
- Infer it from order or timing within a thread: a guess, which ADR-0017 rules out.

## Consequences

The statement comes from the client. A program with a client key could make it falsely, and would
gain only a session under its own key: the principal is still the caller scope of a correlated
success, never a thread id.

A statement that is missing, unreadable or contradicted proves nothing. Over HTTP the older rule
still reads a request without one, for a Codex that sends none. Over WebSocket only the frame's own
copy counts, because the connection's headers describe the request that opened it.

A Codex that renames a kind or a source leaves its threads unlinked, with their turns still answered,
until the plugin learns the new word.

A compact is no main turn: it proves no owner and starts no route. It follows the route its thread
already has, for the thread's verified owner alone, because a long conversation on a replacement would
otherwise break when Codex compacts it on the model that ran out. A compact of any other thread stays
on the model it asked for.

A compact needs the known size of the thread's last reply and 13,600 tokens for the summary, not the
32,000 an ordinary turn keeps for its answer: with that, none would run at 244,800 tokens of 272,000,
where Codex compacts by itself. A conversation longer than the replacement's window still cannot be
compacted on it. Raise `context_lengths` for a larger model, or wait for the quota. See
[Compacts](../route-identity.md#compacts).
