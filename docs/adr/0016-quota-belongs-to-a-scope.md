---
status: accepted
---

# Count a quota scope once and preserve its actual window

The snapshot and Ledger now report actual window durations, scopes and freshness.
[Usage reads](../architecture.md#reading-quota) can now be shared by seat. The 0.4.1 weekly
projection remains available, and the schema 2 pool answers at `/pool-v2`. The [report](../architecture.md#where-quota-went) separates served paths and
[Forecast](../architecture.md#quota-left-over-time) requires comparable readings. Neither view
projects every duration reported in the Ledger.

Two accounts may share a project's limit, and one account may have
several limits. Counting per sign-in could double capacity. Treating a 30-day window as a week
could invent a reset. Carry provider, quota scope, metric, model family, duration, reset and
coverage through readings, picks, Usage, the pool and Forecast.

Group duplicate sign-ins by verified identity and count each shared limit once. Keep distinct
metrics and independent model limits separate. A missing reading cannot prove absence, a used-up
window or the
[confirmed reset in place](0012-quota-pilot-clears-the-proxys-cooldown-after-a-reset-in-place.md)
needed to clear a cooldown. Keep stale, unknown and confirming readings distinct. Coalesce
refreshes for a scope without making one caller's timeout cancel another's read.

Count each attempt once on the provider that served it and show the requested model alongside
the served model. Keep tokenless failures visible and event-only lines out of totals. Allocate
measured changes only within comparable scopes and intervals. Keep unmatched use separate and
never add percentages across providers. Withhold forecast dates without comparable evidence.
Show when service could stop before the selected window runs out.

## Compatibility

Keep [ADR-0011's weekly contract](0011-an-agent-reads-the-pool-with-a-client-key.md) and
`/pool` unchanged for genuine weeks. Preserve the 0.4.1 state projection, log meanings and
weekly keys. Store data older readers would misinterpret separately with its own version.

An explicit schema 2 query uses the separate client-key resource `/pool-v2`. Name actual
durations such as `30d`, independent families such as `7d@fable` and calendar days such as
`day@pacific`, which follow Pacific midnight across daylight-saving changes. Require a matching
version, model and window or a typed schema 2 error. Unknown or ambiguous windows yield no floor
verdict. A missing resource or a weekly response from an older plugin must produce an unsupported
error without a verdict. The CLI must neither retry against `/pool` nor compute quota locally.
