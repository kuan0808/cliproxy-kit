# quota-pilot reads no file of Claude Code's

Status: accepted.

Only the band reads the Claude Code transcript to send a title for its own session.
The proxy uses what the requests and band report, whether it runs locally, in a
container or on another device. See [session attribution](../architecture.md#where-quota-went).

## Considered Options

- Keep both readers: a session without a band on the proxy's own machine keeps the title Claude
  Code gave it, at the price of two readers of one file that must agree.
- Drop the band's reader and keep the plugin's: titles would stop working from any other device and
  in a container, the cases the band's reader was added for.

## Consequences

A session with no band (the SDK, `claude -p`, an install without quota-band) is titled by the first
line of its first request, wherever it runs. A session's project comes from what its band reports,
so the band reports a worktree's main repository. Without a band, a
[companion](0017-client-companions-and-session-ownership.md) the session's key owns may name its
project when its user asks it to, never a path, title or prompt.
