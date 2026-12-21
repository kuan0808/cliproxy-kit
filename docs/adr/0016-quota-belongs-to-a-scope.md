---
status: accepted
---

# Count a quota scope once and preserve its actual window

The snapshot and Ledger now report actual window durations, scopes and freshness.
[Usage reads](../architecture.md#reading-quota) can be shared by seat. The weekly pool
answers at `/pool` and the full window pool at `/pool-v2`. The [report](../architecture.md#where-quota-went) separates served paths and
[Forecast](../architecture.md#quota-left-over-time) requires comparable readings. Neither view
projects every duration reported in the Ledger. A current limit can still link to dated
proxy activity without historical quota. Use a mean over comparable, independently measured
limits and state coverage. Keep attribution in shares of one account's limit. A missing
reading gives no share and a measured zero remains zero.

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

## Window queries

Use [ADR-0011's weekly contract](0011-an-agent-reads-the-pool-with-a-client-key.md) at
`/pool` for genuine weeks. Preserve actual durations and families in the scoped readings.

An explicit schema 2 query uses the separate client-key resource `/pool-v2`. Name actual
durations such as `30d`, independent families such as `7d@fable` and calendar days such as
`day@pacific`, which follow Pacific midnight across daylight-saving changes. Require a matching
version, model and window or a typed schema 2 error. Unknown or ambiguous windows yield no floor
verdict. A missing resource or a weekly response to a full window query produces an unsupported
error without a verdict. The CLI must neither retry against `/pool` nor compute quota locally.

## Google project readings

Keep [Google observations](../architecture.md#google-products) separate from account
windows. A licensed Antigravity Business project can report a bucket's remaining share
and reset without establishing which sign-in will serve the next request. Only an
explicit management refresh may read it. Count the project once, drop a bucket's
value at its reset, expire the whole reading after five minutes and never infer a
common Gemini limit. No observation can authorize a pick, a route, a charge, a cooldown clear or a forecast.

## Client readings

The band and owned session share a masked projection of the applicable limiting window,
including extended durations. Use that window's observation time and coverage. A newer unrelated
window cannot refresh it. Only independent seats on comparable plans can contribute to a
displayed mean, with explicit coverage. Missing data stays unknown.
