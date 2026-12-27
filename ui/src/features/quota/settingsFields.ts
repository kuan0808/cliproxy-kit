/**
 * Settings' fields as the page words them: which numbers stand behind which row, a
 * field's range and unit from the bundled schema, and a compiler problem at its field. Pure: the
 * plugin's compiler judges every value; this only says what it said.
 */

import type { TFunction } from 'i18next';
import type { QuotaPilotPolicyField, QuotaPilotPolicyProblem } from '@/types';
import type { Effective } from '@/types/policy.gen';
import { fallbackSource } from './pickText';
import * as drafts from './settingsDraft';

/** Whole sentences in a row: a space between them, none in Chinese. */
export const sentences = (locale: string | undefined, parts: string[]) =>
  parts.filter(Boolean).join(locale?.startsWith('zh') ? '' : ' ');

export const REMIND = 'transfer.remind_below_percent';

/** The quiet rows of the page, each with the numbers its panel holds. */
export const ROWS = {
  low: ['min_five_hour_left_percent', 'switching.refill_soon_minutes'],
  idle: ['switching.move_after_idle_hours', 'switching.return_after_idle_hours'],
  fail: [
    'recovery.retry_window_seconds',
    'recovery.rest_window_minutes',
    'recovery.first_rest_minutes',
    'recovery.max_rest_minutes',
  ],
  remind: [REMIND],
  poll: ['idle_poll_minutes'],
  size: [],
} as const satisfies Record<string, readonly string[]>;
export type RowKey = keyof typeof ROWS;
export const ROW_KEYS = Object.keys(ROWS) as RowKey[];
/** Every number of the page, in its order. */
export const NUMBERS: string[] = Object.values(ROWS).flat();

const FIRST_REST = 'recovery.first_rest_minutes';
const MAX_REST = 'recovery.max_rest_minutes';

/**
 * The least and the most a number can be: the schema's own bounds, the nearest value the plugin
 * takes where a bound itself is not one, and for the pair of rests the other of the two.
 */
export function boundsOf(path: string, field: QuotaPilotPolicyField, policy: Effective) {
  const decimals = field.step < 1 ? Math.round(-Math.log10(field.step)) : 0;
  const near = (value: number) => Number(value.toFixed(decimals));
  const low = field.min ?? (field.above === null ? -Infinity : near(field.above + field.step));
  const high = field.max ?? (field.below === null ? Infinity : near(field.below - field.step));
  const { first_rest_minutes: first, max_rest_minutes: most } = policy.recovery;
  return {
    low: path === MAX_REST ? Math.max(low, first) : low,
    high: path === FIRST_REST ? Math.min(high, most) : high,
    /** Which end is the other rest's and not the field's own. */
    pair:
      path === MAX_REST && first > low
        ? 'low'
        : path === FIRST_REST && most < high
          ? 'high'
          : (null as 'low' | 'high' | null),
  };
}

/** How far plus and minus go. */
const strideOf = (path: string, unit: string) =>
  path === MAX_REST ? 10 : unit === 'hours' ? 1 : 5;

/** The next whole step up or down, which stops at the last whole number there is. */
export function stepNumber(
  path: string,
  field: QuotaPilotPolicyField,
  policy: Effective,
  by: 1 | -1
): number {
  const value = Number(drafts.valueAt(policy, path));
  const { low, high } = boundsOf(path, field, policy);
  const stride = strideOf(path, field.unit);
  const next =
    by > 0 ? (Math.floor(value / stride) + 1) * stride : (Math.ceil(value / stride) - 1) * stride;
  const inside = Math.min(Math.floor(high), Math.max(Math.ceil(low), next));
  // From between the last whole number and the bound there is no step in that direction.
  return by > 0 ? Math.max(value, inside) : Math.min(value, inside);
}

/** Complete groups of three with one mark throughout: a comma, a point, a space or an apostrophe. */
const GROUPED =
  /^\d{1,3}(?:(?:,\d{3})+|(?:\.\d{3})+|(?:[ \u00a0\u2009\u202f]\d{3})+|(?:['\u2019]\d{3})+)$/;

/**
 * A typed number as the plugin would read it, without the marks people write into long ones. In a
 * whole number a mark only ever groups digits, so what is left of a group is no number.
 */
const typedNumber = (text: string, whole: boolean): drafts.FieldValue => {
  if (!whole) return drafts.fromText(text.replace(/\s/g, '').replace(',', '.'));
  const plain = text.trim();
  if (GROUPED.test(plain)) return drafts.fromText(plain.replace(/\D/g, ''));
  return plain.includes('.') ? plain : drafts.fromText(plain);
};

/**
 * What a typed number becomes. `held`: it was past the most and stops there, or at the other rest,
 * where `max` is the longest rest that the first one would have been longer than.
 * With `code`, the plugin's word for what is wrong, nothing is written.
 */
export function typed(
  text: string,
  path: string,
  field: QuotaPilotPolicyField,
  policy: Effective
):
  | { value: number; held?: 'most' }
  | { value: number; held: 'rest'; max: number }
  | { code: string; value: drafts.FieldValue } {
  const whole = field.step >= 1;
  const value = typedNumber(text, whole);
  if (typeof value !== 'number')
    return { code: whole && value !== null ? 'expected_integer' : 'expected_number', value };
  const { low, high, pair } = boundsOf(path, field, policy);
  if (value > high)
    return pair === 'high'
      ? { value: high, held: 'rest', max: high }
      : { value: high, held: 'most' };
  if (value < low && !(pair === 'low' && value >= (field.min ?? low)))
    return { code: 'out_of_range', value };
  if (whole && !Number.isInteger(value)) return { code: 'expected_integer', value };
  if (value < low) return { value: low, held: 'rest', max: value };
  if (Number(value.toFixed(Math.round(-Math.log10(field.step)))) !== value)
    return { code: 'precision', value };
  return { value };
}

/** The i18n key of a field's name, `quota_settings.field_<last name>`; `_off` follows it. */
export const fieldKey = (path: string) => `quota_settings.field_${path.split('.').pop()}`;

/** A number as a field's unit writes it: 25%, 10 minutes. */
export const amount = (t: TFunction, value: number, unit: string, locale?: string) => {
  const text = value.toLocaleString(locale);
  if (unit === 'percent') return `${text}%`;
  return `${text}\u00a0${t(`quota_settings.unit_${unit}`, { count: value })}`;
};

/** A field's range in words, from the schema's bounds: "1 to 60 minutes". */
export function rangeText(t: TFunction, field: QuotaPilotPolicyField | undefined, locale?: string) {
  if (!field) return '';
  const decimals = field.step < 1 ? Math.round(-Math.log10(field.step)) : 0;
  const range =
    field.above !== null && field.below !== null
      ? t('quota_settings.range_open', {
          above: amount(t, field.above, field.unit, locale),
          below: amount(t, field.below, field.unit, locale),
        })
      : field.min !== null && field.max !== null
        ? t('quota_settings.range', {
            min: field.min.toLocaleString(locale),
            max: amount(t, field.max, field.unit, locale),
          })
        : '';
  return decimals > 0 ? t('quota_settings.range_decimals', { range, decimals }) : range;
}

/** What a string in a field must be, by the field's name: an account, a caller, else a name. */
const NAME_REASONS: Record<string, string> = {
  account_reference: 'quota_settings.reason_invalid_reference',
  accounts: 'quota_settings.reason_invalid_reference',
  payer_scope: 'quota_settings.reason_invalid_selector',
};

/** A compiler problem at its field, in words, with the field's range when it is known. */
export function problemText(
  t: TFunction,
  problem: QuotaPilotPolicyProblem,
  value: unknown,
  field: QuotaPilotPolicyField | undefined,
  draft: { max: unknown },
  locale?: string
) {
  const range = rangeText(t, field, locale);
  const ranged = (key: string) =>
    range ? t('quota_settings.error_with_range', { error: t(key), range }) : t(key);
  switch (problem.code) {
    case 'expected_number':
    case 'expected_integer':
      return ranged(
        value === null
          ? 'quota_settings.error_empty'
          : `quota_settings.error_${problem.code === 'expected_integer' ? 'integer' : 'number'}`
      );
    case 'out_of_range':
      return ranged('quota_settings.error_range');
    case 'precision':
      return ranged('quota_settings.error_precision');
    case 'invalid_name':
      return t(
        NAME_REASONS[/(\w+)(?:\[\d+\])?$/.exec(problem.path)?.[1] ?? ''] ??
          'quota_settings.reason_invalid_name'
      );
    case 'incompatible_mode':
      return t('quota_settings.error_incompatible_mode');
    case 'above_max_rest':
      return t('quota_settings.error_above_max_rest', {
        max: typeof draft.max === 'number' ? amount(t, draft.max, 'minutes', locale) : '',
      });
    case 'duplicate_rule':
      return t('quota_settings.payer_duplicate');
  }
  return t(`quota_settings.reason_${problem.code}`, {
    defaultValue: t('quota_settings.error_other'),
  });
}

/** The page's name for a setting, by its first name in the file. */
const SECTIONS: Record<string, string> = {
  account_order: 'quota_settings.find_account_order',
  fallback_map: 'quota_rules.models',
  context_lengths: 'quota_rules.size',
  transfer: 'quota_rules.codex_first',
  claude_extra_usage: 'quota_rules.extra',
  recovery: 'quota_rules.row_fail',
  switching: 'quota_rules.rest',
};

/** An entry's fields as the page labels them, by section; '' where the entry's row stands for one. */
const ENTRY_LABELS: Record<string, Record<string, string>> = {
  fallback_map: { mode: '', model: '', provider: '' },
  account_order: { by: '', accounts: 'quota_settings.order_listed' },
  claude_extra_usage: {
    model: 'quota_settings.payer_model',
    account_reference: 'quota_settings.payer_account_reference',
    payer_scope: 'quota_settings.payer_payer_scope',
    manual: 'quota_rules.extra_manual',
    automatic: 'quota_rules.extra_automatic',
  },
};

/**
 * Where a problem is: a field's label on the page, else the setting as the file writes it, with
 * its section's name on the page and each entry counted from 1. A replacement order's first index
 * is its source in words, its second its step.
 */
export function problemPlace(t: TFunction, path: string, sources?: Effective['fallback_map']) {
  if (path === 'settings' || path === 'policy') return t('quota_settings.place_settings');
  const name = path.replace(/^policy\./, '');
  if (NUMBERS.includes(name)) return t(fieldKey(name));
  if (name === 'transfer.mode') return t('quota_rules.codex_first');
  const [head = name, ...rest] = name.match(/[^.[\]]+|\[[^\]]*\]/g) ?? [];
  let indexes = 0;
  const labels = ENTRY_LABELS[head] ?? {};
  return [
    SECTIONS[head] ? t(SECTIONS[head]) : head,
    ...rest.map((part) => {
      if (Object.prototype.hasOwnProperty.call(labels, part))
        return labels[part] && t(labels[part]);
      if (!part.startsWith('[')) return part;
      const index = indexes++;
      if (head === 'fallback_map' && index === 0 && sources) {
        const key = Object.keys(sources)[Number(part.slice(1, -1))];
        if (key) return fallbackSource(t, key);
      }
      const step = head === 'fallback_map' && index === 1;
      return t(`quota_settings.place_${step ? 'step' : 'item'}`, {
        n: Number(part.slice(1, -1)) + 1,
      });
    }),
  ]
    .filter(Boolean)
    .join(' › ');
}

/** The schema's number field a problem is about: every context limit is `context_lengths`. */
const schemaField = (
  fields: Record<string, QuotaPilotPolicyField> | undefined,
  path: string
) => fields?.[path.replace(/^policy\./, '').replace(/^context_lengths\b.*$/, 'context_lengths')];

/** A compiler problem no field holds, as one line: where it is, then what is wrong. */
export function problemLine(
  t: TFunction,
  problem: QuotaPilotPolicyProblem,
  fields: Record<string, QuotaPilotPolicyField> | undefined,
  draft: { max: unknown; sources?: Effective['fallback_map'] },
  locale?: string
) {
  return [
    problemPlace(t, problem.path, draft.sources),
    problemText(t, problem, undefined, schemaField(fields, problem.path), draft, locale),
  ].join(' · ');
}
