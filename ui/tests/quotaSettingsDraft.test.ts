import { describe, expect, test } from 'bun:test';
import * as drafts from '@/features/quota/settingsDraft';
import type { Effective } from '@/types/policy.gen';
import { DEFAULTS } from './fixtures/quotaPilotPolicy';

const withMap = (fallback_map: Effective['fallback_map']): Effective => ({
  ...structuredClone(DEFAULTS),
  fallback_map,
});

test('draft numbers preserve the decimal sent to the compiler', () => {
  for (const text of ['25.0000000000000001', '9007199254740993', '1e-400', '25,01', 'Infinity'])
    expect(drafts.fromText(text)).toBe(text);
  expect(drafts.fromText('2.501e1')).toBe(25.01);
  expect(drafts.fromText('025.0100')).toBe(25.01);
  expect(drafts.fromText('.01')).toBe(0.01);
  expect(drafts.fromText('0.')).toBe(0);
  expect(drafts.fromText('')).toBeNull();
});

test('an order the policy leaves out is the earliest reset first', () => {
  expect(drafts.orderOf(DEFAULTS, 'codex')).toEqual({ by: 'reset_first' });
});

test('a step to another provider can only ask; one within switches on its own', () => {
  const fable = 'claude:claude-fable-5-2';
  const own = withMap({ [fable]: [] });
  const added = drafts.addStep(
    drafts.addStep(own, 'claude', 'claude-fable-5-2', { provider: 'codex', model: 'gpt-6-sol' }),
    'claude',
    'claude-fable-5-2',
    { provider: 'claude', model: 'claude-opus-5-5' }
  );
  expect(added.fallback_map[fable]).toEqual([
    { provider: 'codex', model: 'gpt-6-sol', mode: 'ask' },
    { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
  ]);
  // Every change is a new policy.
  expect(own.fallback_map[fable]).toEqual([]);
  const opus = { provider: 'claude', model: 'claude-opus-5-5' } as const;
  expect(drafts.addStep(own, 'codex', 'gpt-6-sol', opus)).toBe(own);
  const google = { provider: 'gemini', model: 'gemini-3' } as const;
  expect(drafts.addStep(own, 'claude', 'claude-fable-5-2', google)).toBe(own);
});

describe('two policies are the same', () => {
  test('key order and an empty payer list do not count as a change', () => {
    const reordered = Object.fromEntries(Object.entries(DEFAULTS).reverse()) as Effective;
    expect(drafts.samePolicy(reordered, { ...DEFAULTS, claude_extra_usage: [] })).toBe(true);
  });

  test('an empty choice of accounts is the part left out; one that names a provider counts', () => {
    const others = { accounts: {}, when_used_up: 'others' } as const;
    expect(drafts.samePolicy(DEFAULTS, { ...DEFAULTS, accounts_in_use: {} })).toBe(true);
    expect(drafts.samePolicy(DEFAULTS, { ...DEFAULTS, accounts_in_use: { claude: others } })).toBe(
      false
    );
  });
});
