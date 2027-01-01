// The expected wording of the band's live rows and notes (`rows`, by the wording table's row
// name), and of every move, worded from its switch record (`moves`): the move row reads
// 'Switched d••• → k••• · ' and `why`, and its short form ends in `short` instead. Read by
// tests/band.test.ts.
import type { SnapSwitch } from '../types'
import type { W } from '../hooks/wording'

const NOON = new Date(2026, 11, 23, 12, 0).getTime()
/** 14:30, half a minute early: a time is said up to the whole minute. */
const AT = new Date(NOON + 149.5 * 60_000).toISOString()
const ACCOUNTS = [{ id: 'claude-a', label: 'a•••' }]
const stopped = (code: string, retry_at?: string) => ({ code, model: 'claude-opus-5-5', qualified: true, account: 'claude-a', retry_at })
/** The row is short enough to have one form. */
const same = (text: string) => ({ text, short: text })

export const rows: { name: string; row: keyof typeof W; args: unknown[]; text: string; short?: string }[] = [
  { name: 'a retry running', row: 'running', args: ['d•••', { kind: 'hang', wait_ms: 135_000 }, 40_000, 'k•••', false], text: 'd••• hung for 2m 15s · retrying it, 40s so far · may try k••• next', short: 'd••• hung · retrying it, 40s so far' },
  { name: 'a retry of a busy account running, none to take over', row: 'running', args: ['d•••', { kind: 'overloaded', status: 529 }, 5_000, null, true], text: 'd••• was busy · retrying it, 5s so far · no other account ready', short: 'd••• was busy · retrying it, 5s so far' },
  { name: 'no answer, an account to take over', row: 'hangWatch', args: [45_000, true], text: 'no answer for 45s · if it fails, a retry or another account takes over', short: 'no answer for 45s' },
  { name: 'no answer, none to take over', row: 'hangWatch', args: [45_000, false], text: 'no answer for 45s' },
  { name: 'a retry that worked after a 529', row: 'kept', args: ['d•••', { kind: 'overloaded', status: 529 }, 61_000, 400_000], text: 'Stayed on d••• after a busy service · Retry succeeded 61s later; cache kept', short: 'Stayed on d••• · Retry succeeded' },
  { name: 'a retry that worked after a lost connection', row: 'kept', args: ['d•••', { kind: 'connection' }, 100, 400_000], text: 'Stayed on d••• after a lost connection · Retry succeeded; cache kept', short: 'Stayed on d••• · Retry succeeded' },
  { name: 'a retry that worked after a hang, reading no cache', row: 'kept', args: ['d•••', { kind: 'hang', wait_ms: 135_000 }, 300, 0], text: 'Stayed on d••• after a 2m 15s hang · Retry succeeded', short: 'Stayed on d••• · Retry succeeded' },
  { name: 'a retry that worked after a server error', row: 'kept', args: ['d•••', { kind: 'server', status: 503 }, 400, 0], text: 'Stayed on d••• after a server error · Retry succeeded', short: 'Stayed on d••• · Retry succeeded' },
  { name: 'a short rate', row: 'stop', args: [{ code: 'rate_limited', model: 'claude-opus-5-5', qualified: false }, 0], text: 'Rate limited · Check again before starting' },
  { name: 'no account serves the model', row: 'stop', args: [{ code: 'unserved', model: 'claude-fable-5-2', qualified: false }, 0], text: 'Model unavailable · choose another' },
  { name: 'one resting, one on proxy cooldown, one used up', row: 'stop', args: [{ code: 'mixed', model: 'claude-opus-5-5', qualified: false, counts: { resting: 1, cooling: 1, used_up: 1 } }, 0], text: 'None ready · may still start · resting × 1 · Proxy cooldown × 1 · Quota used up × 1 · Check again before starting' },
  { name: 'rate limited and used up, none resting', row: 'stop', args: [{ code: 'mixed', model: 'claude-opus-5-5', qualified: false, counts: { rate_limited: 2, used_up: 1, reset_unknown: 1 } }, 0], text: 'No account ready · Rate limited × 2 · Quota used up × 1 · Reset time unknown × 1 · Check again before starting' },
  { name: 'unknown reset', row: 'stop', args: [{ code: 'retry_unknown', model: 'claude-opus-5-5', qualified: false }, 0], text: 'Quota used up · Reset time unknown · Check again before starting' },
  // Nothing is sent: the account, the cause and the time, each while it is known, and never that it may still start.
  { name: 'stopped, used up', row: 'stop', args: [stopped('used_up', AT), NOON, 'en', ACCOUNTS], ...same('Stopped: a••• · Quota used up · Earliest retry 14:30') },
  { name: 'stopped, used up, no time', row: 'stop', args: [stopped('used_up'), NOON, 'en', ACCOUNTS], ...same('Stopped: a••• · Quota used up') },
  { name: 'stopped, used up, an account it does not know', row: 'stop', args: [stopped('used_up', AT), NOON, 'en', []], ...same('Stopped: Quota used up · Earliest retry 14:30') },
  { name: 'stopped, unknown reset', row: 'stop', args: [stopped('retry_unknown'), NOON, 'en', ACCOUNTS], ...same('Stopped: a••• · Quota used up · Reset time unknown') },
  { name: 'stopped, on proxy cooldown', row: 'stop', args: [stopped('cooling', AT), NOON, 'en', ACCOUNTS], ...same('Stopped: a••• · Proxy cooldown · Earliest retry 14:30') },
  { name: 'stopped, rate limited', row: 'stop', args: [stopped('rate_limited', AT), NOON, 'en', ACCOUNTS], ...same('Stopped: a••• · Rate limited · Earliest retry 14:30') },
  { name: 'stopped, disabled', row: 'stop', args: [stopped('disabled'), NOON, 'en', ACCOUNTS], ...same('Stopped: a••• · Check account settings') },
  { name: 'stopped, signed out', row: 'stop', args: [stopped('signed_out'), NOON, 'en', ACCOUNTS], ...same('Stopped: a••• · Signed out · Sign in again on the proxy') },
  { name: 'stopped, all off', row: 'stop', args: [stopped('accounts_off', AT), NOON, 'en', ACCOUNTS], ...same('Stopped: All accounts are off · a••• back today 14:30') },
  { name: 'stopped, all off without a time', row: 'stop', args: [stopped('accounts_off'), NOON, 'en', ACCOUNTS], ...same('Stopped: All accounts are off') },
  { name: 'stopped, all off, an account it does not know', row: 'stop', args: [stopped('accounts_off', AT), NOON, 'en', []], ...same('Stopped: All accounts are off · Earliest retry 14:30') },
  { name: 'stopped, no account serves the model', row: 'stop', args: [stopped('unserved'), NOON, 'en', []], ...same('Stopped: Model unavailable · choose another') },
  { name: 'stopped, all resting', row: 'stop', args: [stopped('all_resting', AT), NOON, 'en', []], ...same('Stopped: No account ready · resting · Earliest retry 14:30') },
  { name: 'stopped, for a reason without words', row: 'stop', args: [stopped('later', AT), NOON, 'en', ACCOUNTS], ...same('Stopped') },
  { name: 'moved, worded from its record', row: 'moved', args: ['d•••', 'k•••', { why: 'switched by you', short: 'switched by you' }], text: 'Switched d••• → k••• · switched by you', short: 'Switched d••• → k••• · switched by you' },
]

export const moves: { name: string; switch: Omit<SnapSwitch, 'from' | 'to' | 'at'>; until_in?: number; why: string; short: string }[] = [
  { name: "a hang (2026-10-11, once worded 'd••• was unavailable')", switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1 } }, why: 'd••• hung for 2m 15s', short: 'd••• hung' },
  { name: 'a hang whose retry got no answer', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1, retries: 1, last_retry: { kind: 'request', status: 499, wait_ms: 45_000 } } }, why: 'd••• hung for 2m 15s; the retry got no answer', short: 'd••• hung' },
  { name: 'a hang whose retry answered, then was cancelled', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1, retries: 1, last_retry: { kind: 'request', status: 499, wait_ms: 45_000, answered: true } } }, why: 'd••• hung for 2m 15s; the retry was cancelled', short: 'd••• hung' },
  { name: 'a hang whose retry lost its connection', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 1, retries: 1, last_retry: { kind: 'connection', wait_ms: 300 } } }, why: 'd••• hung for 2m 15s; the retry lost its connection', short: 'd••• hung' },
  { name: 'a 503 whose retry returned 529', switch: { kind: 'failed', cause: { kind: 'server', status: 503, wait_ms: 400, count: 1, retries: 1, last_retry: { kind: 'overloaded', status: 529, wait_ms: 900 } } }, why: 'd••• had a server error; the retry was busy', short: 'd••• had a server error' },
  { name: 'two hangs', switch: { kind: 'failed', cause: { kind: 'hang', wait_ms: 135_000, count: 2 } }, why: 'd••• hung twice', short: 'd••• hung' },
  { name: 'a 529', switch: { kind: 'failed', cause: { kind: 'overloaded', status: 529, wait_ms: 900, count: 1 } }, why: 'd••• was busy', short: 'd••• was busy' },
  { name: 'two 529s', switch: { kind: 'failed', cause: { kind: 'overloaded', status: 529, wait_ms: 900, count: 2 } }, why: 'd••• was busy twice', short: 'd••• was busy twice' },
  { name: 'a lost connection', switch: { kind: 'failed', cause: { kind: 'connection', wait_ms: 300, count: 1 } }, why: 'd••• lost its connection', short: 'd••• lost its connection' },
  { name: 'a timeout', switch: { kind: 'failed', cause: { kind: 'timeout', status: 504, wait_ms: 20_000, count: 1 } }, why: 'd••• timed out', short: 'd••• timed out' },
  { name: 'a 502', switch: { kind: 'failed', cause: { kind: 'server', status: 502, wait_ms: 400, count: 1 } }, why: 'd••• had a server error', short: 'd••• had a server error' },
  { name: 'a rate limit', switch: { kind: 'failed', cause: { kind: 'rate', status: 429, wait_ms: 200, count: 1 } }, why: 'd••• was rate-limited', short: 'd••• was rate-limited' },
  { name: 'another status', switch: { kind: 'failed', cause: { kind: 'other', status: 418, wait_ms: 200, count: 1 } }, why: 'd••• failed', short: 'd••• failed' },
  { name: 'a refused sign-in', switch: { kind: 'sign-in', cause: { kind: 'sign-in', status: 401, wait_ms: 300, count: 1 } }, why: 'd••• refused sign-in', short: 'd••• refused sign-in' },
  { name: 'a model it does not serve', switch: { kind: 'model', cause: { kind: 'model', status: 404, wait_ms: 300, count: 1, model: 'claude-opus-5-5' } }, why: 'd••• cannot serve opus-5-5', short: 'd••• cannot serve opus-5-5' },
  { name: 'left out after its refused sign-in', switch: { kind: 'left-out', cause: { kind: 'sign-in', status: 401 } }, why: 'd••• refused sign-in', short: 'd••• refused sign-in' },
  { name: 'left out after its hang', switch: { kind: 'left-out', cause: { kind: 'hang', status: 524, wait_ms: 135_000 } }, why: 'd••• hung for 2m 15s', short: 'd••• hung for 2m 15s' },
  { name: 'left out after another model it does not serve', switch: { kind: 'left-out', cause: { kind: 'model', status: 404, wait_ms: 300, model: 'claude-sonnet-5-5' } }, why: 'd••• cannot serve sonnet-5-5', short: 'd••• cannot serve sonnet-5-5' },
  { name: 'left out after its 529', switch: { kind: 'left-out', cause: { kind: 'overloaded', status: 529 } }, why: 'd••• was busy', short: 'd••• was busy' },
  { name: 'no failure seen', switch: { kind: 'left-out' }, why: 'the proxy did not offer d•••', short: 'the proxy did not offer d•••' },
  { name: 'used up', switch: { kind: 'quota', cause: { reason: 'weekly quota used up' } }, why: 'd••• quota used up', short: 'd••• quota used up' },
  { name: 'an idle move', switch: { kind: 'idle', cause: { reason: '5-hour quota low' } }, why: 'moved while idle', short: 'moved while idle' },
  { name: 'an account that is not in use any more', switch: { kind: 'choice', cause: { reason: 'not in use' } }, why: 'd••• not used for now', short: 'd••• not used for now' },
  { name: 'a removed account', switch: { kind: 'gone', cause: { reason: 'removed' } }, why: 'd••• was removed', short: 'd••• was removed' },
  { name: 'a disabled account', switch: { kind: 'gone', cause: { reason: 'disabled' } }, why: 'd••• is disabled', short: 'd••• is disabled' },
  { name: 'two 529s, and it rests', switch: { kind: 'rest', cause: { kind: 'overloaded', status: 529, wait_ms: 900, count: 2 } }, until_in: 300_000, why: 'd••• was busy twice; resting, back in 5m', short: 'd••• resting' },
  { name: 'two hangs, and it rests', switch: { kind: 'rest', cause: { kind: 'hang', wait_ms: 135_000, count: 2 } }, until_in: 300_000, why: 'd••• hung twice; resting, back in 5m', short: 'd••• resting' },
  { name: 'failures of several kinds, and it rests', switch: { kind: 'rest', cause: { count: 2 } }, until_in: 240_000, why: 'd••• resting after 2 failures', short: 'd••• resting' },
  { name: 'a rest that has ended', switch: { kind: 'rest', cause: { kind: 'overloaded', status: 529, count: 2 } }, until_in: -60_000, why: 'd••• was busy twice', short: 'd••• was busy twice' },
  { name: 'the user\'s own switch', switch: { kind: 'user' }, why: 'switched by you', short: 'switched by you' },
]
