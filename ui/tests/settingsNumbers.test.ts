import { mount, withDom } from './setup/dom';

import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { act, createElement } from 'react';
import type { Policy } from '@/features/quota/accountChoice';
import { ExtraUsage } from '@/features/quota/components/settings/ExtraUsage';
import { findsBelow } from '@/features/quota/components/settings/finds';
import type { Goto } from '@/features/quota/components/settings/goto';
import { Numbers } from '@/features/quota/components/settings/Numbers';
import { searchText } from '@/features/quota/searchText';
import { setValue } from '@/features/quota/settingsDraft';
import { boundsOf, ROWS, stepNumber, typed } from '@/features/quota/settingsFields';
import type { SettingsState } from '@/features/quota/settingsStore';
import { voiceOf } from '@/features/quota/settingsWords';
import i18n from '@/i18n';
import {
  account,
  FABLE,
  NOW,
  OPUS,
  PLAIN,
  rule,
  without,
  worldWith,
} from './fixtures/accountChoice';
import { clientsOf, deskOf, schemaWith, snapshotWith } from './fixtures/settingsDesk';

setDefaultTimeout(30_000);
withDom();

const { fields } = schemaWith(PLAIN);
const PATHS = Object.values(ROWS).flat() as string[];
const FIRST = 'recovery.first_rest_minutes';
const MOST = 'recovery.max_rest_minutes';
const FIVE = 'min_five_hour_left_percent';
const REMIND = 'transfer.remind_below_percent';
const POLL = 'idle_poll_minutes';
const ONE = clientsOf({ last: NOW });

describe('the bounds are the plugin’s own', () => {
  test('every number of the page is a field of its schema', () => {
    expect(PATHS.filter((path) => !fields[path])).toEqual([]);
    expect(fields.context_lengths.unit).toBe('tokens');
  });

  test.each([
    // Exclusive at both ends: 0 and 100 themselves are not taken.
    [FIVE, 0.01, 99.99],
    ['switching.refill_soon_minutes', 0, 60],
    ['switching.move_after_idle_hours', 0, 23],
    ['switching.return_after_idle_hours', 0, 23],
    ['recovery.retry_window_seconds', 0, 10],
    ['recovery.rest_window_minutes', 1, 60],
    [FIRST, 1, 60],
    [MOST, 5, 60],
    [REMIND, 0, 50],
    [POLL, 1, 1440],
    ['context_lengths', 1, 2147483647],
  ])('%s: %d to %d', (path, low, high) => {
    const field = fields[path];
    expect(boundsOf(path, field, PLAIN)).toMatchObject({ low, high });
    expect(typed(String(low), path, field, PLAIN)).toEqual({ value: low });
    expect(typed(String(high), path, field, PLAIN)).toEqual({ value: high });
    // Too large becomes the most there is.
    expect(typed(String(high + 1), path, field, PLAIN)).toEqual({ value: high, held: 'most' });
    if (path !== MOST)
      expect(typed(String(low - 1), path, field, PLAIN)).toMatchObject({ code: 'out_of_range' });
    expect('code' in typed('', path, field, PLAIN)).toBe(true);
    expect('code' in typed('soon', path, field, PLAIN)).toBe(true);
  });

  test('the two rests stop at each other', () => {
    expect(typed('3', MOST, fields[MOST], PLAIN)).toEqual({ value: 5, held: 'rest', max: 3 });
    expect(typed('0', MOST, fields[MOST], PLAIN)).toMatchObject({ code: 'out_of_range' });
    const low = setValue(PLAIN, MOST, 20);
    expect(typed('61', FIRST, fields[FIRST], low)).toEqual({ value: 20, held: 'rest', max: 20 });
    expect(stepNumber(FIRST, fields[FIRST], setValue(low, FIRST, 18), 1)).toBe(20);
    expect(stepNumber(FIRST, fields[FIRST], setValue(low, FIRST, 20), 1)).toBe(20);
  });

  test('a number is read as people write it', () => {
    expect(typed('12,5', FIVE, fields[FIVE], PLAIN)).toEqual({ value: 12.5 });
    expect(typed('200,000', 'context_lengths', fields.context_lengths, PLAIN)).toEqual({
      value: 200000,
    });
    expect(typed('200 000', 'context_lengths', fields.context_lengths, PLAIN)).toEqual({
      value: 200000,
    });
    expect(typed('12.345', FIVE, fields[FIVE], PLAIN)).toMatchObject({ code: 'precision' });
    expect(typed('7.5', POLL, fields[POLL], PLAIN)).toMatchObject({ code: 'expected_integer' });
  });

  test.each([
    ['comma', ','],
    ['point', '.'],
    ['space', ' '],
    ['no-break space', '\u00a0'],
    ['thin space', '\u2009'],
    ['narrow no-break space', '\u202f'],
    ['apostrophe', "'"],
    ['curly apostrophe', '\u2019'],
  ])('a whole number is grouped by a %s only in complete groups', (_, mark) => {
    const size = (groups: string[]) =>
      typed(groups.join(mark), 'context_lengths', fields.context_lengths, PLAIN);
    expect(size(['200', '000'])).toEqual({ value: 200000 });
    expect(size(['1', '000', '000'])).toEqual({ value: 1000000 });
    expect(size([' 200', '000 '])).toEqual({ value: 200000 });
    for (const groups of [
      ['200', '00'],
      ['200', '0000'],
      ['1', '000', '00'],
      ['1', '00', '000'],
      ['2000', '000'],
      ['200', '', '000'],
    ])
      expect(size(groups)).toMatchObject({ code: 'expected_integer' });
    expect(typed(['7', '5'].join(mark), POLL, fields[POLL], PLAIN)).toMatchObject({
      code: 'expected_integer',
    });
  });

  test('a whole number has one mark throughout, and none at its end', () => {
    const size = (text: string) => typed(text, 'context_lengths', fields.context_lengths, PLAIN);
    for (const text of ['1,000.000', '1.000,000', '1 000,000', ',200', '200,', '200.', '200.0'])
      expect(size(text)).toMatchObject({ code: 'expected_integer' });
    // The two spaces look the same, as when one is typed into a number that shows the other.
    expect(size('1 200\u00a0000')).toEqual({ value: 1200000 });
    expect(size(' 200000\u00a0')).toEqual({ value: 200000 });
  });

  test('a number with decimals keeps its comma or point', () => {
    for (const text of ['12,5', '12.5', ' 12.50 '])
      expect(typed(text, FIVE, fields[FIVE], PLAIN)).toEqual({ value: 12.5 });
  });
});

test('plus and minus go in round steps and stop at the last whole number', () => {
  const step = (path: string, value: number, by: 1 | -1) =>
    stepNumber(path, fields[path], setValue(PLAIN, path, value), by);
  expect([step(FIVE, 25, 1), step(FIVE, 25, -1), step(FIVE, 27, 1), step(FIVE, 27, -1)]).toEqual([
    30, 20, 30, 25,
  ]);
  expect([step(FIVE, 95, 1), step(FIVE, 99, 1), step(FIVE, 5, -1), step(FIVE, 1, -1)]).toEqual([
    99, 99, 1, 1,
  ]);
  // Between the last whole number and the bound the way on is closed, not turned round.
  expect([step(FIVE, 99.5, 1), step(FIVE, 0.5, -1)]).toEqual([99.5, 0.5]);
  expect([step('switching.move_after_idle_hours', 1, 1), step(MOST, 60, -1)]).toEqual([2, 50]);
  expect([step(POLL, 1, 1), step(POLL, 5, -1), step(POLL, 1440, 1)]).toEqual([5, 1, 1440]);
});

describe('on the page', () => {
  let page: Awaited<ReturnType<typeof mount>> | undefined;
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
  });
  const text = (el: Element | null | undefined) =>
    el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const row = (name: string) => document.querySelector(`[data-part="${name}"]`)!;
  const field = (path: string) => {
    const at = [...document.querySelectorAll<HTMLElement>('[data-field]')];
    return at.find((el) => el.dataset.field === path)!;
  };
  const input = (path: string) => field(path).querySelector('input')!;
  const helpOf = (path: string) =>
    text(document.getElementById(input(path).getAttribute('aria-describedby') ?? ''));
  const wait = (ms: number) => act(() => Bun.sleep(ms));

  async function open(
    p: Policy = PLAIN,
    {
      at,
      goto = null,
      sizes,
      options,
      state,
    }: {
      at?: string;
      goto?: Goto | null;
      sizes?: Record<string, number>;
      options?: Record<string, boolean>;
      state?: Partial<SettingsState>;
    } = {}
  ) {
    const desk = deskOf(p, worldWith([account('a')]), {
      schema: schemaWith(p, { options }),
      ...state,
    });
    let arrivals = 0;
    page = await mount(
      createElement(Numbers, {
        store: desk.store,
        snapshot: snapshotWith({}, { sizes }),
        now: NOW,
        goto,
        onArrive: () => arrivals++,
        onGo: () => {},
      })
    );
    if (at) await page.run(() => row(at).querySelector('button')!.click());
    return { ...desk, arrived: () => arrivals };
  }
  /**
   * Types it and leaves the field. Under happy-dom React finds no `oninput`, so it reads a change on
   * the focused field's keyup instead.
   */
  const type = async (path: string, value: string) => {
    const el = input(path);
    await page!.run(() => el.focus());
    await page!.run(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('keyup', { bubbles: true }));
    });
    await page!.run(() => el.blur());
  };
  const press = (path: string, name: string) =>
    page!.run(() =>
      [...field(path).querySelectorAll('button')]
        .find((el) => (el.getAttribute('aria-label') ?? text(el)).startsWith(name))!
        .click()
    );

  test('each row says what it does now', async () => {
    await open();
    const rows = [...document.querySelectorAll('li')].map(text);
    expect(rows).toEqual([
      'When 5-hour quota is lowBelow 25%, goes last',
      'Change accounts after a session idles1 hour',
      'Accounts that keep failingRest for 5 minutes',
      'Remind when all quota is lowNo reminder',
      'How often quota is updatedEvery 10 minutes',
      'Context size of a modelBuilt in',
    ]);
    expect(document.querySelector('[data-changed]')).toBeNull();
  });

  test('plus and minus count at once, and one press goes back to the default', async () => {
    const { policy, changes } = await open(PLAIN, { at: 'low' });
    await press(FIVE, 'More');
    expect(policy().min_five_hour_left_percent).toBe(30);
    expect(text(row('low'))).toContain('Below 30%');
    expect(row('low').querySelector('[data-changed]')).not.toBeNull();
    await press(FIVE, 'Back to 25%');
    expect(policy()).toEqual(PLAIN);
    // The button has gone, and the focus is not lost with it.
    expect(document.activeElement).toBe(input(FIVE));
    expect(changes).toHaveLength(2);
  });

  test('a typed number counts when the field is left', async () => {
    const { policy, changes } = await open(PLAIN, { at: 'poll' });
    await type(POLL, '40');
    expect(policy().idle_poll_minutes).toBe(40);
    expect(helpOf(POLL)).toContain('Above 25 minutes, extra usage may be unable to pay');
    await type(POLL, '40');
    expect(changes).toHaveLength(1);
  });

  test('past the most it stops there and says so; a value that cannot be writes nothing', async () => {
    const { policy, changes } = await open(PLAIN, { at: 'low' });
    const soon = 'switching.refill_soon_minutes';
    await type(soon, '500');
    expect([policy().switching.refill_soon_minutes, helpOf(soon)]).toEqual([
      60,
      '60\u00a0minutes at most.'.replace('\u00a0', ' '),
    ]);
    expect(input(soon).getAttribute('aria-invalid')).toBeNull();
    for (const [value, why] of [
      ['-5', 'Out of range. Enter 0 to 60 minutes.'],
      ['', 'Empty. Enter 0 to 60 minutes.'],
      ['soon', 'Not a whole number. Enter 0 to 60 minutes.'],
    ]) {
      await type(soon, value);
      expect(input(soon).value).toBe(value);
      expect(input(soon).getAttribute('aria-invalid')).toBe('true');
      expect(helpOf(soon)).toBe(why);
    }
    expect(changes).toHaveLength(1);
  });

  test('an error stands beside what was typed, and both go together', async () => {
    const { policy, store } = await open(PLAIN, { at: 'low' });
    const now = () => [input(FIVE).value, input(FIVE).getAttribute('aria-invalid')];
    await type(FIVE, 'abc');
    expect(now()).toEqual(['abc', 'true']);
    // Going to the field and leaving it again corrects nothing.
    await page!.run(() => input(FIVE).focus());
    await page!.run(() => input(FIVE).blur());
    expect(now()).toEqual(['abc', 'true']);
    expect(helpOf(FIVE)).toStartWith('Not a number.');
    // The number that still counts, typed again, is a correction too.
    await type(FIVE, '25');
    expect(now()).toEqual(['25', null]);
    await type(FIVE, 'abc');
    await press(FIVE, 'More');
    expect([...now(), policy().min_five_hour_left_percent]).toEqual(['30', null, 30]);
    await type(FIVE, '-4');
    await press(FIVE, 'Back to 25%');
    expect(now()).toEqual(['25', null]);
    // The number changed from elsewhere.
    await type(FIVE, '');
    expect(now()).toEqual(['', 'true']);
    await page!.run(() => store.change(setValue(store.get().policy!, FIVE, 40)));
    expect(now()).toEqual(['40', null]);
  });

  test('0 says what it means', async () => {
    await open(setValue(PLAIN, 'switching.move_after_idle_hours', 0), { at: 'idle' });
    expect(helpOf('switching.move_after_idle_hours')).toBe(
      i18n.t('quota_settings.field_move_after_idle_hours_off')
    );
    expect(text(row('idle'))).toContain('Never');
  });

  test('the rests say when one stops at the other', async () => {
    const { policy } = await open(setValue(PLAIN, MOST, 20), { at: 'fail' });
    await type(FIRST, '30');
    expect(policy().recovery.first_rest_minutes).toBe(20);
    expect(helpOf(FIRST)).toBe(
      i18n.t('quota_settings.error_above_max_rest', { max: '20\u00a0minutes' }).replace(/\s/g, ' ')
    );
    page!.unmount();
    // The longest rest names what was typed, not the 60 minutes that it takes the place of.
    const other = await open(PLAIN, { at: 'fail' });
    await type(MOST, '3');
    expect(other.policy().recovery.max_rest_minutes).toBe(5);
    expect(helpOf(MOST)).toBe('First rest exceeds Longest rest (3 minutes).');
  });

  test('the reminder works only with "Asks first"', async () => {
    await open({ ...PLAIN, transfer: { mode: 'off', remind_below_percent: 0 } }, { at: 'remind' });
    expect(input(REMIND).disabled).toBe(true);
    expect(helpOf(REMIND)).toBe(i18n.t('quota_settings.error_incompatible_mode'));
    expect([...field(REMIND).querySelectorAll('button')].every((el) => el.disabled)).toBe(true);
    page!.unmount();
    await open(PLAIN, { at: 'remind' });
    expect(helpOf(REMIND)).toContain('No reminder now.');
    page!.unmount();
    await open(PLAIN, { options: { [REMIND]: false } });
    expect(row('remind')).toBeNull();
  });

  test('sizes: his own, the built-in one in grey, none known, and one the proxy no longer has', async () => {
    const p = { ...PLAIN, context_lengths: { 'claude-old-1': 100000 } };
    const { policy } = await open(p, { at: 'size', sizes: { [FABLE]: 1000000 } });
    expect(text(row('size'))).toContain('1 of your own');
    expect([input(FABLE).placeholder, input(OPUS).placeholder]).toEqual(['1,000,000', 'Unknown']);
    expect(input('claude-old-1').value).toBe('100,000');
    await type(FABLE, '200,000');
    expect(policy().context_lengths).toEqual({ 'claude-old-1': 100000, [FABLE]: 200000 });
    await type(FABLE, '0');
    expect(input(FABLE).value).toBe('0');
    expect(input(FABLE).getAttribute('aria-invalid')).toBe('true');
    await type(FABLE, '');
    expect(policy().context_lengths).toEqual({ 'claude-old-1': 100000 });
    expect(input(FABLE).getAttribute('aria-invalid')).toBeNull();
  });

  test.each([
    ['en', '200,000'],
    ['ru', '200\u00a0000'],
  ])('a size with one digit taken away is not written (%s)', async (language, shown) => {
    await i18n.changeLanguage(language);
    try {
      const p = { ...PLAIN, context_lengths: { [FABLE]: 200000 } };
      const { policy, changes } = await open(p, { at: 'size' });
      expect(input(FABLE).value).toBe(shown);
      await type(FABLE, shown.slice(0, -1));
      expect(changes).toHaveLength(0);
      expect(policy().context_lengths).toEqual({ [FABLE]: 200000 });
      expect(input(FABLE).getAttribute('aria-invalid')).toBe('true');
      expect(input(FABLE).value).toBe(shown.slice(0, -1));
    } finally {
      page?.unmount();
      page = undefined;
      await i18n.changeLanguage('en');
    }
  });

  test('without the built-in sizes nothing is said about them', async () => {
    await open(PLAIN, { at: 'size' });
    expect(input(FABLE).placeholder).toBe('');
    expect(document.querySelector('dialog')!.textContent).not.toContain('Grey is');
  });

  test('a found number opens its panel with the focus in the field', async () => {
    await open(PLAIN, { goto: { part: 'fail', field: MOST } });
    await wait(60);
    expect(document.activeElement).toBe(input(MOST));
  });

  test('a link that comes before the settings are read waits for them', async () => {
    const schema = schemaWith(PLAIN);
    const { bring, arrived } = await open(PLAIN, {
      goto: { part: 'fail', field: MOST },
      state: { policy: null, schema: null },
    });
    await wait(20);
    expect(arrived()).toBe(0);
    await page!.run(() => bring({ policy: PLAIN, schema }));
    await wait(60);
    expect(arrived()).toBe(1);
    expect(document.activeElement).toBe(input(MOST));
  });

  test('the search says of extra usage what the part itself says', async () => {
    const extra = { on: true, limit: 5000, used: 0, currency: 'USD', spent: false, ready: true };
    const w = worldWith([account('a', { extra })]);
    const paid = (p: Policy) => ({ ...p, claude_extra_usage: [rule('a')] });
    const rejection = { path: 'policy.idle_poll_minutes', code: 'out_of_range' };
    for (const [p, more, says] of [
      [paid(PLAIN), {}, 'The account’s owner pays.'],
      [paid(without('a')), {}, 'No allowed account pays now.'],
      [paid(PLAIN), { rejection }, 'Permission suspended. Recheck settings.'],
      [PLAIN, {}, 'Off. Quota Pilot never chooses to pay.'],
    ] as const) {
      const { store } = deskOf(p, w, { schema: schemaWith(p, more) });
      const hits = findsBelow(voiceOf(i18n.t, 'en', NOW), store.get(), ONE, NOW);
      const [hit] = hits.filter(({ to }) => to !== 'help' && to.part === 'extra');
      page = await mount(
        createElement(ExtraUsage, {
          store,
          snapshot: snapshotWith(),
          clients: ONE,
          now: NOW,
          goto: null,
          onArrive: () => {},
          onGo: () => {},
        })
      );
      expect([hit.value, text(document.querySelector('header p'))]).toEqual([says, says]);
      page.unmount();
      page = undefined;
    }
  });

  test('the search knows every number by its name, its help and its unit, and the other parts', () => {
    const extra = { on: true, limit: 5000, used: 0, currency: 'USD', spent: false, ready: true };
    const p = { ...PLAIN, claude_extra_usage: [rule('a')] };
    const state = deskOf(p, worldWith([account('a', { extra })])).store.get();
    const v = voiceOf(i18n.t, 'en', NOW);
    const find = (query: string, of: SettingsState = state) =>
      findsBelow(v, of, ONE, NOW).filter(({ label, place, more }) =>
        searchText(`${label} ${place} ${more}`).includes(searchText(query))
      );
    const numbers = findsBelow(v, state, ONE, NOW).filter(
      ({ to }) => to !== 'help' && 'field' in to && to.field
    );
    expect(numbers.map(({ to }) => (to as { field: string }).field)).toEqual(PATHS);
    expect(find('doubles the rest')[0]).toMatchObject({
      to: { part: 'fail', field: MOST },
      place: 'Accounts that keep failing',
      value: '60\u00a0minutes',
    });
    expect(find('billing')[0]).toMatchObject({
      to: { part: 'extra' },
      value: 'The account’s owner pays.',
    });
    expect(find('runs out')[0].to).toEqual({ part: 'models' });
    expect(find('long session')[0].to).toEqual({ part: 'size' });
    expect(find('gemini cli').map((hit) => hit.to)).toEqual(['help']);
    // Help is found while the settings cannot be read.
    const none = { ...state, policy: null, schema: null };
    expect(find('', none).map((hit) => hit.to)).toEqual(['help', 'help']);
  });
});
