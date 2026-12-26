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

describe('the account order in a draft', () => {
  test('a list starts from the ranked references and moves one place at a time', () => {
    const listed = drafts.setOrderMethod(DEFAULTS, 'claude', 'listed', ['acc_b', 'acc_a', 'acc_c']);
    expect(listed.account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_b', 'acc_a', 'acc_c'],
    });
    expect(drafts.moveListed(listed, 'claude', 0, 2).account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_a', 'acc_c', 'acc_b'],
    });
    // The defaults stay untouched: every edit is a new policy.
    expect(DEFAULTS.account_order).toEqual({});
  });

  test('reset first is the default, so choosing it drops the provider', () => {
    const listed = drafts.setOrderMethod(DEFAULTS, 'claude', 'listed', ['acc_b']);
    expect(drafts.setOrderMethod(listed, 'claude', 'reset_first', []).account_order).toEqual({});
    expect(drafts.orderOf(DEFAULTS, 'codex')).toEqual({ by: 'reset_first' });
  });

  test('a list keeps one reference and never the same one twice', () => {
    const one = drafts.setOrderMethod(DEFAULTS, 'claude', 'listed', ['acc_b']);
    expect(drafts.removeListed(one, 'claude', 0)).toBe(one);
    expect(drafts.addListed(one, 'claude', 'acc_b')).toBe(one);
    const two = drafts.addListed(one, 'claude', 'acc_a');
    expect(drafts.removeListed(two, 'claude', 0).account_order.claude).toEqual({
      by: 'listed',
      accounts: ['acc_a'],
    });
  });

  test('focus stays on the moved item, on the other arrow once it reaches an end (P2-11)', () => {
    expect(drafts.focusAfterMove(0, 1, 3)).toEqual({ index: 1, arrow: 'down' });
    expect(drafts.focusAfterMove(1, 2, 3)).toEqual({ index: 2, arrow: 'up' });
    expect(drafts.focusAfterMove(2, 1, 3)).toEqual({ index: 1, arrow: 'up' });
    expect(drafts.focusAfterMove(1, 0, 3)).toEqual({ index: 0, arrow: 'down' });
  });
});

describe('a model’s replacement rule', () => {
  const opus = { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' } as const;
  const astra = { provider: 'codex', model: 'gpt-6.3-astra', mode: 'ask' } as const;
  const map = withMap({
    'claude:*': [opus],
    'claude:claude-fable*': [astra],
    'claude:claude-sonnet-5-5': [],
  });

  test('its own list starts as a copy of the inherited one, and inheriting again drops it', () => {
    const own = drafts.ownSteps(map, 'claude', 'claude-haiku-5-5', [opus]);
    expect(drafts.ruleFor(own, 'claude', 'claude-haiku-5-5')).toEqual({
      kind: 'exact',
      key: 'claude:claude-haiku-5-5',
      steps: [opus],
    });
    expect(drafts.samePolicy(drafts.inheritSteps(own, 'claude', 'claude-haiku-5-5'), map)).toBe(
      true
    );
  });

  test('an explicit empty list is its own rule, unlike no rule', () => {
    const empty = drafts.noReplacement(map, 'claude', 'claude-haiku-5-5');
    expect(empty.fallback_map['claude:claude-haiku-5-5']).toEqual([]);
    expect(drafts.ruleFor(empty, 'claude', 'claude-haiku-5-5').kind).toBe('exact');
  });

  test('a step to another provider can only ask; one within switches on its own', () => {
    const own = drafts.noReplacement(DEFAULTS, 'claude', 'claude-fable-5-2');
    const added = drafts.addStep(
      drafts.addStep(own, 'claude', 'claude-fable-5-2', { provider: 'codex', model: 'gpt-6-sol' }),
      'claude',
      'claude-fable-5-2',
      { provider: 'claude', model: 'claude-opus-5-5' }
    );
    const steps = added.fallback_map['claude:claude-fable-5-2'];
    expect(steps.map((step) => step.mode)).toEqual(['ask', 'auto']);
    expect(
      drafts.addStep(own, 'codex', 'gpt-6-sol', { provider: 'claude', model: 'claude-opus-5-5' })
    ).toBe(own);
    expect(
      drafts.addStep(own, 'claude', 'claude-fable-5-2', { provider: 'gemini', model: 'gemini-3' })
    ).toBe(own);
    const moved = drafts.moveStep(added, 'claude', 'claude-fable-5-2', 1, 0);
    expect(moved.fallback_map['claude:claude-fable-5-2'].map((step) => step.model)).toEqual([
      'claude-opus-5-5',
      'gpt-6-sol',
    ]);
  });

  test('the named example sets that model’s list alone (F14)', () => {
    const applied = drafts.applyExample(map, 'claude', 'claude-fable-5-2');
    expect(applied.fallback_map['claude:*']).toEqual([opus]);
    expect(applied.fallback_map['claude:claude-fable*']).toEqual([astra]);
    expect(applied.fallback_map['claude:claude-sonnet-5-5']).toEqual([]);
    expect(applied.fallback_map['claude:claude-fable-5-2']).toEqual(
      drafts.exampleFor('claude', 'claude-fable-5-2')!.steps
    );
    expect(drafts.exampleFor('claude', 'claude-opus-5-5')).toBeNull();
  });
});

describe('the draft’s history', () => {
  test('undo walks back, discard and restore are edits too, and nothing changed keeps no step', () => {
    const base = withMap({ 'claude:*': [] });
    let history = drafts.startDraft(base);
    expect(drafts.isDirty(history)).toBe(false);
    expect(drafts.edit(history, structuredClone(base))).toBe(history);

    history = drafts.edit(history, drafts.setOrderMethod(base, 'claude', 'most_left', []));
    expect(drafts.isDirty(history)).toBe(true);
    history = drafts.restoreDefaults(history, DEFAULTS);
    expect(drafts.samePolicy(history.draft, DEFAULTS)).toBe(true);
    history = drafts.undo(history);
    expect(history.draft.account_order.claude).toEqual({ by: 'most_left' });

    history = drafts.discard(history);
    expect(drafts.isDirty(history)).toBe(false);
    expect(drafts.isDirty(drafts.undo(history))).toBe(true);
  });

  test('the fields nobody left yet belong to their draft: discard and defaults drop them, undo returns them', () => {
    const base = withMap({ 'claude:*': [] });
    const edited = drafts.edit(
      drafts.startDraft(base),
      drafts.setOrderMethod(base, 'claude', 'most_left', []),
      ['settings-payer-0-model']
    );
    for (const next of [drafts.discard(edited), drafts.restoreDefaults(edited, DEFAULTS)]) {
      expect(next.waiting).toEqual([]);
      expect(drafts.undo(next).waiting).toEqual(['settings-payer-0-model']);
    }
    expect(drafts.undo(edited).waiting).toEqual([]);
  });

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
