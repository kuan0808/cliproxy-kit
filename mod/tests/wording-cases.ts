// The expected wording of the band's live rows and notes (`rows`, by the wording table's row
// name), and of every move, worded from its switch record (`moves`): the move row reads
// 'Switched d••• → k••• · ' and `why`, and its short form ends in `short` instead. Read by
// tests/band.test.ts.
import type { SnapSwitch } from '../types'
import type { W } from '../hooks/wording'

export const rows: { name: string; row: keyof typeof W; args: unknown[]; text: string; short?: string }[] = [
  { name: 'a retry running', row: 'running', args: ['d•••', { kind: 'hang', wait_ms: 135_000 }, 40_000, 'k•••', false], text: 'd••• hung for 2m 15s · retrying it, 40s so far; k••• is next if needed', short: 'd••• hung · retrying it, 40s so far' },
  { name: 'no answer, an account to take over', row: 'hangWatch', args: [45_000, true], text: 'no answer for 45s · if it fails, a retry or another account takes over', short: 'no answer for 45s' },
  { name: 'no answer, none to take over', row: 'hangWatch', args: [45_000, false], text: 'no answer for 45s' },
  { name: 'a retry that worked after a 529', row: 'kept', args: ['d•••', { kind: 'overloaded', status: 529 }, 61_000, 400_000], text: 'Stayed on d••• after HTTP 529 · the retry 61s later worked; cache kept', short: 'Stayed on d••• · retry worked' },
  { name: 'a retry that worked after a lost connection', row: 'kept', args: ['d•••', { kind: 'connection' }, 100, 400_000], text: 'Stayed on d••• after a lost connection · the retry worked; cache kept', short: 'Stayed on d••• · retry worked' },
  { name: 'a retry that worked after a hang, reading no cache', row: 'kept', args: ['d•••', { kind: 'hang', wait_ms: 135_000 }, 300, 0], text: 'Stayed on d••• after a 2m 15s hang · the retry worked', short: 'Stayed on d••• · retry worked' },
  { name: 'resting, a move next turn', row: 'movesNext', args: ['d•••', 'resting after 2 failures', 'k•••', '3% used'], text: 'd••• resting after 2 failures · moves to k••• (3% used) on the next turn', short: 'd••• resting · moves to k••• next turn' },
  { name: 'no answer, a move next turn', row: 'movesNext', args: ['d•••', 'got no answer', 'k•••', '3% used'], text: 'd••• got no answer · moves to k••• (3% used) on the next turn', short: 'd••• got no answer · moves next turn' },
  { name: 'a short rate', row: 'stop', args: [{ code: 'rate_limited', reason: 'x', model: 'claude-opus-5-5', retry_at: '2026-10-04T12:01:00Z', qualified: false }, Date.parse('2026-10-04T12:00:00Z')], text: 'Quota Pilot · too many requests · try again in about 1 min; the quota is not used up', short: 'Quota Pilot · too many requests' },
  { name: 'a cooldown', row: 'stop', args: [{ code: 'cooling', reason: 'x', model: 'claude-opus-5-5', retry_at: '2026-10-04T12:02:10Z', qualified: false }, Date.parse('2026-10-04T12:00:00Z')], text: 'Quota Pilot · the proxy holds back opus-5-5 on every account · wait for its cooldown to end, in about 3 min', short: 'Quota Pilot · opus-5-5 cooling down' },
  { name: 'no account serves the model', row: 'stop', args: [{ code: 'unserved', reason: 'x', model: 'claude-fable-5-2', qualified: false }, 0], text: 'Quota Pilot · no account can serve fable-5-2 · pick another model', short: 'Quota Pilot · no account serves fable-5-2' },
  { name: 'when to try again is not known', row: 'stop', args: [{ code: 'retry_unknown', reason: 'x', model: 'claude-opus-5-5', qualified: false }, 0], text: 'Quota Pilot · not known yet when to try again · wait until an account succeeds once or a reading updates', short: 'Quota Pilot · not known when to try again' },
  { name: 'a stop proven before dispatch', row: 'stop', args: [{ code: 'retry_unknown', reason: 'x', model: 'claude-opus-5-5', qualified: true }, 0], text: 'Quota Pilot · not known yet when to try again · wait until an account succeeds once or a reading updates · nothing was sent', short: 'Quota Pilot · not known when to try again' },
  { name: 'a code this band does not know', row: 'stop', args: [{ code: 'later', reason: 'the plugin says why', model: 'claude-opus-5-5', qualified: false }, 0], text: 'Quota Pilot · the plugin says why', short: 'Quota Pilot · the plugin says why' },
  { name: 'moved, worded from its record', row: 'moved', args: ['d•••', 'k•••', { why: 'switched by you', short: 'switched by you' }], text: 'Switched d••• → k••• · switched by you', short: 'Switched d••• → k••• · switched by you' },
]

export const moves: { name: string; switch: Omit<SnapSwitch, 'from' | 'to' | 'at'>; until_in?: number; why: string; short: string }[] = [
  { name: "a hang (2026-10-11, once worded 'd••• was unavailable')", switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1 } }, why: 'd••• hung for 2m 15s', short: 'd••• hung' },
  { name: 'a hang whose retry got no answer', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1, retries: 1, last_retry: { kind: 'request', status: 499, wait_ms: 45_000 } } }, why: 'd••• hung for 2m 15s; the retry got no answer', short: 'd••• hung' },
  { name: 'a hang whose retry answered, then was cancelled', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1, retries: 1, last_retry: { kind: 'request', status: 499, wait_ms: 45_000, answered: true } } }, why: 'd••• hung for 2m 15s; the retry was cancelled', short: 'd••• hung' },
  { name: 'a hang whose retry lost its connection', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1, retries: 1, last_retry: { kind: 'connection', wait_ms: 300 } } }, why: 'd••• hung for 2m 15s; the retry lost its connection', short: 'd••• hung' },
  { name: 'a 503 whose retry returned 529', switch: { kind: 'failed', cause: { kind: 'server', status: 503, wait_ms: 400, count: 1, retries: 1, last_retry: { kind: 'overloaded', status: 529, wait_ms: 900 } } }, why: 'd••• returned HTTP 503; the retry returned HTTP 529', short: 'd••• returned HTTP 503' },
  { name: 'two hangs', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 2 } }, why: 'd••• hung twice', short: 'd••• hung' },
  { name: 'a 529', switch: { kind: 'failed', cause: { kind: 'overloaded', status: 529, wait_ms: 900, count: 1 } }, why: 'd••• returned HTTP 529', short: 'd••• returned HTTP 529' },
  { name: 'two 529s', switch: { kind: 'failed', cause: { kind: 'overloaded', status: 529, wait_ms: 900, count: 2 } }, why: 'd••• returned HTTP 529 twice', short: 'd••• returned HTTP 529 twice' },
  { name: 'a lost connection', switch: { kind: 'failed', cause: { kind: 'connection', wait_ms: 300, count: 1 } }, why: 'd••• lost its connection', short: 'd••• lost its connection' },
  { name: 'a timeout', switch: { kind: 'failed', cause: { kind: 'timeout', status: 504, wait_ms: 20_000, count: 1 } }, why: 'd••• timed out', short: 'd••• timed out' },
  { name: 'a 502', switch: { kind: 'failed', cause: { kind: 'server', status: 502, wait_ms: 400, count: 1 } }, why: 'd••• returned HTTP 502', short: 'd••• returned HTTP 502' },
  { name: 'a rate limit', switch: { kind: 'failed', cause: { kind: 'rate', status: 429, wait_ms: 200, count: 1 } }, why: 'd••• was rate-limited', short: 'd••• was rate-limited' },
  { name: 'another status', switch: { kind: 'failed', cause: { kind: 'other', status: 418, wait_ms: 200, count: 1 } }, why: 'd••• failed (HTTP 418)', short: 'd••• failed (HTTP 418)' },
  { name: 'a refused sign-in', switch: { kind: 'sign-in', cause: { kind: 'sign-in', status: 401, wait_ms: 300, count: 1 } }, why: 'd••• refused sign-in (HTTP 401)', short: 'd••• refused sign-in (HTTP 401)' },
  { name: 'a model it does not serve', switch: { kind: 'model', cause: { kind: 'model', status: 404, wait_ms: 300, count: 1, model: 'claude-opus-5-5' } }, why: 'd••• cannot serve opus-5-5', short: 'd••• cannot serve opus-5-5' },
  { name: 'left out after its refused sign-in', switch: { kind: 'left-out', cause: { kind: 'sign-in', status: 401 } }, why: 'd••• refused sign-in (HTTP 401); the proxy left it out', short: 'd••• refused sign-in (HTTP 401)' },
  { name: 'left out after its hang', switch: { kind: 'left-out', cause: { kind: 'hang', status: 524, wait_ms: 135_000 } }, why: 'd••• hung for 2m 15s; the proxy left it out', short: 'd••• hung for 2m 15s' },
  { name: 'left out after another model it does not serve', switch: { kind: 'left-out', cause: { kind: 'model', status: 404, wait_ms: 300, model: 'claude-sonnet-5-5' } }, why: 'd••• cannot serve sonnet-5-5; the proxy left it out', short: 'd••• cannot serve sonnet-5-5' },
  { name: 'left out after its 529', switch: { kind: 'left-out', cause: { kind: 'overloaded', status: 529 } }, why: 'd••• returned HTTP 529; the proxy left it out', short: 'd••• returned HTTP 529' },
  { name: 'no failure seen', switch: { kind: 'left-out' }, why: 'the proxy left d••• out; no failure recorded', short: 'reason unknown' },
  { name: 'used up', switch: { kind: 'quota', cause: { reason: 'weekly quota used up' } }, why: 'd••• weekly quota used up', short: 'd••• weekly quota used up' },
  { name: 'an idle move', switch: { kind: 'idle', cause: { reason: '5-hour quota low' } }, why: 'd••• 5-hour quota low; moved while idle', short: 'd••• 5-hour quota low' },
  { name: 'a removed account', switch: { kind: 'gone', cause: { reason: 'removed' } }, why: 'd••• was removed', short: 'd••• was removed' },
  { name: 'a disabled account', switch: { kind: 'gone', cause: { reason: 'disabled' } }, why: 'd••• is disabled', short: 'd••• is disabled' },
  { name: 'two 529s, and it rests', switch: { kind: 'rest', cause: { kind: 'overloaded', status: 529, wait_ms: 900, count: 2 } }, until_in: 300_000, why: 'd••• returned HTTP 529 twice; resting, back in 5m', short: 'd••• resting' },
  { name: 'two hangs, and it rests', switch: { kind: 'rest', cause: { kind: 'hang', wait_ms: 135_000, count: 2 } }, until_in: 300_000, why: 'd••• hung twice; resting, back in 5m', short: 'd••• resting' },
  { name: 'failures of several kinds, and it rests', switch: { kind: 'rest', cause: { count: 2 } }, until_in: 240_000, why: 'd••• resting after 2 failures', short: 'd••• resting' },
  { name: 'a rest that has ended', switch: { kind: 'rest', cause: { kind: 'overloaded', status: 529, count: 2 } }, until_in: -60_000, why: 'd••• returned HTTP 529 twice', short: 'd••• returned HTTP 529 twice' },
  { name: 'the user\'s own switch', switch: { kind: 'user' }, why: 'switched by you', short: 'switched by you' },
]
