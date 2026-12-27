import { afterEach, describe, expect, test } from 'bun:test';
import { ApiError, failureOf, submitKey, useManagementKey } from '@/services/api/client';
import { polledAfter } from '@/features/quota/hooks/useQuotaPilotUsage';
import {
  QUOTA_PILOT_SNAPSHOT_PATH,
  normalizeQuotaPilotSnapshot,
  quotaPilotApi,
} from '@/services/api/quotaPilot';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULTS } from './fixtures/quotaPilotPolicy';
import { rawSnapshot } from './fixtures/quotaPilotSnapshot';

const realFetch = globalThis.fetch;
const calls: { url: string; init?: RequestInit }[] = [];
const answer = (status: number, body: unknown) => {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
};
const keyInUse = () => {
  let key = '';
  const Probe = () => {
    key = useManagementKey();
    return null;
  };
  renderToStaticMarkup(createElement(Probe));
  return key;
};

afterEach(() => {
  globalThis.fetch = realFetch;
  calls.length = 0;
});

describe('quota-pilot snapshot API', () => {
  test('reads the plugin route on this origin with the management key', async () => {
    submitKey('k1');
    answer(200, rawSnapshot);
    const snapshot = await quotaPilotApi.getSnapshot();
    expect(calls[0].url).toBe('/v0/management/quota-pilot/snapshot');
    expect(new Headers(calls[0].init?.headers).get('Authorization')).toBe('Bearer k1');
    // Given up after a while, so a stuck request does not hold a poll or the Refresh button.
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(snapshot.sequence).toBe(37);
    expect(QUOTA_PILOT_SNAPSHOT_PATH).toBe('/v0/management/quota-pilot/snapshot');
  });

  test('a refused key is dropped once, so the page asks instead of trying it again', async () => {
    submitKey('wrong');
    answer(401, { error: 'invalid management key' });
    await expect(quotaPilotApi.getSnapshot()).rejects.toMatchObject({
      status: 401,
      message: 'invalid management key',
    });
    expect(keyInUse()).toBe('');
  });

  test('rejects a payload that is not a snapshot', async () => {
    submitKey('k1');
    answer(200, '"<html>proxy error</html>"');
    await expect(quotaPilotApi.getSnapshot()).rejects.toThrow('malformed');
  });

  test('normalizes wire fields and drops unusable values', () => {
    const snapshot = normalizeQuotaPilotSnapshot({
      ...rawSnapshot,
      last_error: 'auth list: host busy',
      last_error_at: '2026-10-03T23:55:00Z',
      providers: {
        Claude: {
          health: 'on fire',
          credentials: [
            { id: '', label: 'x' },
            {
              id: 'claude-alice.json',
              email: 'alice@example.com',
              order: 1,
              tier: 1,
              sessions: -1,
              read_failure: 'refused',
              read_status: 403,
              windows: [
                { kind: '7d', remaining: 1.4 },
                { kind: '7d' },
                { kind: '7d', remaining: 1, reset_at: '0001-01-01T00:00:00Z' },
                { kind: '5h', remaining: 0, confirming: { remaining: 1, by: '2026-10-04T00:04:00Z' } },
                { kind: '7d_fable', remaining: 0.3, confirming: { remaining: 1 } },
                { label: 'no kind' },
              ],
            },
          ],
        },
      },
    })!;

    expect(snapshot.generatedAtMs).toBe(Date.parse('2026-10-03T23:59:48Z'));
    expect(snapshot.config).toEqual({
      fallbackMap: {
        'claude:*': [
          {
            provider: 'codex',
            model: 'gpt-6-sol',
            mode: 'ask',
            stop: '',
            offer: 'offered',
            after: 0,
          },
        ],
      },
      minFiveHourLeftPercent: 10,
      idlePollMinutes: 10,
    });
    const claude = snapshot.providers.claude;
    expect(claude.health).toBe('unknown');
    expect(claude.credentials).toHaveLength(1);
    expect(claude.credentials[0].sessions).toBe(0);
    expect(claude.credentials[0].windows.map((window) => [window.kind, window.confirming])).toEqual(
      [
        ['7d', null],
        ['5h', { remaining: 1, byMs: Date.parse('2026-10-04T00:04:00Z') }],
        ['7d_fable', null], // no time to be decided by: nothing to show
      ]
    );
    expect(claude.credentials[0].windows[0]).toEqual({
      kind: '7d',
      label: '7d',
      remaining: 1,
      resetAtMs: null,
      observedAtMs: null,
      stale: false,
      confirming: null,
    });
    expect([claude.credentials[0].readFailure, claude.credentials[0].readStatus]).toEqual([
      'refused',
      403,
    ]);
    expect([snapshot.lastError, snapshot.lastErrorAtMs]).toEqual([
      'auth list: host busy',
      Date.parse('2026-10-03T23:55:00Z'),
    ]);
    expect(normalizeQuotaPilotSnapshot(null)).toBeNull();
    expect(normalizeQuotaPilotSnapshot({ providers: [] })).toBeNull();
  });

  test('reads which accounts are in use, and an older plugin as using every one', () => {
    const provider = (health: Record<string, unknown>) =>
      normalizeQuotaPilotSnapshot({ ...rawSnapshot, providers: { claude: health } })!.providers
        .claude;
    const until = '2026-12-25T08:00:00Z';
    const claude = provider({
      choice: {
        limited: true,
        when_used_up: 'others',
        in_use: 3,
        total: 5,
        removed: [{ reference: 'acc_z', label: 'z•••' }, { reference: 'acc_y' }, { label: 'x•••' }],
      },
      context_built_in: { 'claude-opus-5-5': 1000000, 'claude-odd': 0, 'claude-text': '5' },
      credentials: [
        { id: 'a', use: 'on', reference: 'acc_a' },
        { id: 'b', use: 'lent', use_until: until },
        { id: 'c', use: 'filling', use_until: until },
        { id: 'd', use: 'off', use_until: until },
        { id: 'e', use: 'new' },
        { id: 'f', use: 'borrowed' },
        { id: 'g', use: null },
        { id: 'h' },
      ],
    });
    const ms = Date.parse(until);
    expect(claude.credentials.map((c) => [c.id, c.use, c.useUntilMs, c.reference])).toEqual([
      ['a', 'on', null, 'acc_a'],
      ['b', 'lent', ms, ''],
      ['c', 'filling', ms, ''],
      ['d', 'off', ms, ''],
      ['e', 'new', null, ''],
      ['f', 'off', null, ''], // a word this page does not know never counts as in use
      ['g', 'off', null, ''],
      ['h', 'on', null, ''],
    ]);
    expect(claude.choice).toEqual({
      limited: true,
      whenUsedUp: 'others',
      inUse: 3,
      total: 5,
      removed: [
        { reference: 'acc_z', label: 'z•••' },
        { reference: 'acc_y', label: '' },
      ],
    });
    expect(claude.contextBuiltIn).toEqual({ 'claude-opus-5-5': 1000000 });

    const older = provider({ credentials: [{ id: 'a' }] });
    expect([older.choice, older.contextBuiltIn]).toEqual([null, {}]);
    expect(provider({ choice: { limited: true, when_used_up: 'wait' } }).choice).toEqual({
      limited: true,
      whenUsedUp: 'stop',
      inUse: 0,
      total: 0,
      removed: [],
    });
    const unread = (accounts_unread?: unknown) =>
      normalizeQuotaPilotSnapshot({ ...rawSnapshot, accounts_unread })!.accountsUnread;
    expect([unread(true), unread(), unread('true')]).toEqual([true, false, false]);
  });
});

describe('read failures', () => {
  test('say why a read failed', () => {
    expect(failureOf(new DOMException('timed out', 'TimeoutError'))).toEqual({ kind: 'timeout' });
    expect(failureOf(new ApiError('HTTP 404', 404))).toEqual({ kind: 'missing' });
    expect(failureOf(new ApiError('boom', 500))).toEqual({ kind: 'error', message: 'boom' });
    expect(failureOf(new TypeError('Failed to fetch'))).toEqual({ kind: 'unreachable' });
  });
});

describe('a poll that fails', () => {
  test('keeps what it read for the same request and key, beside why; for another, nothing', () => {
    const read = polledAfter<string>(null, 'week', 'k1', { value: 'report' });
    expect(read).toEqual({ key: 'week', auth: 'k1', value: 'report', failure: null });
    const failed = polledAfter(read, 'week', 'k1', { failure: { kind: 'timeout' } });
    expect(failed).toEqual({ key: 'week', auth: 'k1', value: 'report', failure: { kind: 'timeout' } });
    expect(polledAfter(failed, 'week', 'k1', { value: 'newer' }).failure).toBe(null);
    expect(polledAfter(read, '7d', 'k1', { failure: { kind: 'timeout' } }).value).toBe(null);
    expect(polledAfter(read, 'week', 'k2', { failure: { kind: 'timeout' } }).value).toBe(null);
  });

  test('a 404 the plugin names is its answer, not a missing plugin', () => {
    expect(failureOf(new ApiError('unknown account or provider', 404, true))).toEqual({
      kind: 'error',
      message: 'unknown account or provider',
    });
  });
});

describe('the policy checks', () => {
  test('validate and preview post the draft alone and read a refusal as a verdict', async () => {
    submitKey('k1');
    answer(422, {
      valid: false,
      warnings: [],
      errors: [{ path: 'policy.fallback_map', code: 'unsupported' }],
    });
    const verdict = await quotaPilotApi.validatePolicy(DEFAULTS);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors).toEqual([{ path: 'policy.fallback_map', code: 'unsupported' }]);
    expect(calls[0].url).toEndWith('/v0/management/quota-pilot/validate');
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      schema_version: 1,
      policy: DEFAULTS,
    });

    answer(200, { valid: true, warnings: [], errors: [], preview: {} });
    await quotaPilotApi.previewPolicy(DEFAULTS, 'codex', 'gpt-6-sol');
    expect(calls[1].url).toEndWith('/v0/management/quota-pilot/preview');
    expect(JSON.parse(String(calls[1].init?.body)).request).toEqual({
      provider: 'codex',
      model: 'gpt-6-sol',
      client: 'codex',
      format: 'openai-response',
      purpose: 'main',
    });

    // Any other failure is the read failing, not a verdict.
    answer(500, { error: 'boom' });
    await expect(quotaPilotApi.validatePolicy(DEFAULTS)).rejects.toThrow();
  });
});
