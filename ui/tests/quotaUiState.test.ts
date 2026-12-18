/**
 * The page's remembered choices. The merge-on-write case is the one that matters: the tabs, the
 * view switch, the email toggle, the Forecast's Details switches, the window and the Usage period
 * each write one field, so a whole-object write would drop the others.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readQuotaUiState, writeQuotaUiState } from '@/features/quota/uiState';

const KEY = 'quota-pilot.uiState';

/** Test files share one process; leaving a fake `window` behind would leak. */
const originalWindow = (globalThis as { window?: unknown }).window;

function installLocalStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
  (globalThis as unknown as { window: unknown }).window = { localStorage: storage };
  return storage;
}

let storage: ReturnType<typeof installLocalStorage>;

beforeEach(() => {
  storage = installLocalStorage();
});

afterAll(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe('quota ui state', () => {
  test('writing one choice keeps the others', () => {
    writeQuotaUiState({ tab: 'claude' });
    writeQuotaUiState({ view: 'usage' });
    writeQuotaUiState({ showEmails: true });
    writeQuotaUiState({ forecastDetails: ['claude'] });
    writeQuotaUiState({ window: '7d_fable' });
    writeQuotaUiState({ usagePeriod: '30d' });
    expect(readQuotaUiState()).toEqual({
      tab: 'claude',
      view: 'usage',
      showEmails: true,
      forecastDetails: ['claude'],
      window: '7d_fable',
      usagePeriod: '30d',
    });
  });

  test('keeps any provider tab; the page checks it against the providers it shows', () => {
    writeQuotaUiState({ tab: 'devin' });
    expect(readQuotaUiState()?.tab).toBe('devin');
  });

  test('drops values outside the contract', () => {
    storage.setItem(
      KEY,
      JSON.stringify({
        tab: 7,
        view: 'cards',
        showEmails: 'yes',
        forecastDetails: 'claude',
        window: 'week',
        usagePeriod: 'year',
        ledgerModel: 'claude',
      })
    );
    expect(readQuotaUiState()).toStrictEqual({
      tab: undefined,
      view: undefined,
      showEmails: undefined,
      forecastDetails: undefined,
      window: undefined,
      usagePeriod: undefined,
      ledgerModel: undefined,
    });
    // The Ledger's model is "provider|model", nothing else.
    storage.setItem(KEY, JSON.stringify({ ledgerModel: 'claude|claude-opus-5-5' }));
    expect(readQuotaUiState()?.ledgerModel).toBe('claude|claude-opus-5-5');
    for (const ledgerModel of ['a|b|c', 7]) {
      storage.setItem(KEY, JSON.stringify({ ledgerModel }));
      expect(readQuotaUiState()?.ledgerModel).toBeUndefined();
    }
    // A window is the 5-hour one, the week, or a model's own week.
    for (const window of ['5h', '7d', '7d_opus', '7d_claude_haiku', '7d_gpt_5']) {
      storage.setItem(KEY, JSON.stringify({ window }));
      expect(readQuotaUiState()?.window).toBe(window);
    }
    for (const window of ['7d_', '7d__fable', '7d_fable_', '30d', '7d_Fable', 7]) {
      storage.setItem(KEY, JSON.stringify({ window }));
      expect(readQuotaUiState()?.window).toBeUndefined();
    }
    // A list keeps only the providers it names.
    storage.setItem(KEY, JSON.stringify({ forecastDetails: ['codex', 3, null] }));
    expect(readQuotaUiState()?.forecastDetails).toEqual(['codex']);
  });

  test('survives absent, malformed and non-object payloads', () => {
    expect(readQuotaUiState()).toBeNull();

    storage.setItem(KEY, '{not json');
    expect(readQuotaUiState()).toBeNull();

    storage.setItem(KEY, '"a string"');
    expect(readQuotaUiState()).toBeNull();
  });
});
