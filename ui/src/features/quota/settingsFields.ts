/**
 * Settings' fields as the page words them: which fields the Quota and waiting section holds, a
 * field's range and unit from the bundled schema, and a compiler problem at its field. Pure: the
 * plugin's compiler judges every value; this only says what it said.
 */

import type { TFunction } from 'i18next';
import type { QuotaPilotPolicyField, QuotaPilotPolicyProblem } from '@/types';
import type { Effective, PayerRule } from '@/types/policy.gen';
import { fallbackSource } from './pickText';
import * as drafts from './settingsDraft';

/** Whole sentences in a row: a space between them, none in Chinese. */
export const sentences = (locale: string | undefined, parts: string[]) =>
  parts.filter(Boolean).join(locale?.startsWith('zh') ? '' : ' ');

/** The timings every model shares, by card, in the order the section shows them. */
export const LIMIT_CARDS = [
  {
    card: 'judge',
    fields: ['min_five_hour_left_percent', 'switching.refill_soon_minutes', 'idle_poll_minutes'],
  },
  {
    card: 'idle',
    fields: ['switching.move_after_idle_hours', 'switching.return_after_idle_hours'],
  },
  {
    card: 'recovery',
    fields: [
      'recovery.retry_window_seconds',
      'recovery.rest_window_minutes',
      'recovery.first_rest_minutes',
      'recovery.max_rest_minutes',
    ],
  },
] as const;

/** Every field the section holds, in its order: the shared timings, then the context limit. */
export const LIMIT_FIELDS: string[] = [
  ...LIMIT_CARDS.flatMap((card) => [...card.fields]),
  'context_lengths',
];

/** The DOM id of a field's control: `context_lengths` is the context limit of the model shown. */
export const fieldId = (path: string) => `settings-field-${path.replace(/[._:]/g, '-')}`;

/** The id of the way to take another model's own context limit off, which a problem focuses. */
export const otherLimitId = (model: string) =>
  `settings-context-other-${model.replace(/[^a-zA-Z0-9_-]/g, '-')}`;

/** The i18n key of a field's name, `quota_settings.field_<last name>`; `_help` and `_off` follow it. */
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

/**
 * What to call each value of a list, from the names given by value: the name alone, with the end of
 * its code where two values share one. A value without a name shows as it is.
 */
export function listNames(names: Map<string, string>): Map<string, string> {
  const given = [...names.values()];
  return new Map(
    [...names].map(([value, name]) => {
      const shared = given.filter((other) => other === name).length > 1;
      return [value, !name ? value : shared ? `${name} · …${value.slice(-6)}` : name];
    })
  );
}

/** An account a setting names and no name was found for: missing from a listing read, or unread. */
export const unnamedAccount = (t: TFunction, listing: 'read' | 'loading' | 'unread') =>
  t(
    listing === 'read'
      ? 'quota_settings.unknown_account'
      : listing === 'loading'
        ? 'quota_settings.loading'
        : 'quota_settings.unread_account'
  );

export const payerFields = ['model', 'account_reference', 'payer_scope'] as const;

/** A payer rule's fields the page labels, `quota_settings.payer_<key>`; its mode has no control. */
export const payerLabelled: readonly string[] = [...payerFields, 'manual', 'automatic'];

/** The page's name for a setting, by its first name in the file. */
const SECTIONS: Record<string, string> = {
  account_order: 'quota_settings.find_account_order',
  fallback_map: 'quota_settings.find_fallback_map',
  context_lengths: 'quota_settings.card_context',
  transfer: 'quota_settings.find_transfer',
  claude_extra_usage: 'quota_settings.payer_title',
  recovery: 'quota_settings.card_recovery',
  switching: 'quota_settings.section_limits',
};

/** An entry's fields as the page labels them, by section; '' where the entry's row stands for one. */
const ENTRY_LABELS: Record<string, Record<string, string>> = {
  fallback_map: { mode: '', model: '', provider: '' },
  account_order: { by: '', accounts: 'quota_settings.order_listed' },
  claude_extra_usage: Object.fromEntries(
    payerLabelled.map((key) => [key, `quota_settings.payer_${key}`])
  ),
};

/**
 * Where a problem is: a field's label on the page, else the setting as the file writes it, with
 * its section's name on the page and each entry counted from 1. A replacement order's first index
 * is its source in words, its second its step.
 */
export function problemPlace(t: TFunction, path: string, sources?: Effective['fallback_map']) {
  if (path === 'settings' || path === 'policy') return t('quota_settings.place_settings');
  const name = path.replace(/^policy\./, '');
  if (
    (LIMIT_FIELDS.includes(name) && name !== 'context_lengths') ||
    name === 'transfer.remind_below_percent'
  )
    return t(fieldKey(name));
  if (name === 'transfer.mode') return t('quota_settings.transfer_title');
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

export const payerId = (i: number, key: string) => `settings-payer-${i}-${key}`;

/** A payer field's value as text: a hand-edited file can hold any value, written here as JSON. */
export const payerText = (value: unknown) =>
  typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);

/** A permission in words: only true is on, an omitted one is off, any other value as written. */
export const permissionText = (t: TFunction, value: unknown) =>
  value === true
    ? t('quota_settings.payer_on')
    : value === false || value === undefined
      ? t('quota_settings.payer_off')
      : payerText(value);

/**
 * The draft's payer rules as rows to edit. A file can hold any value here; a list that is not one
 * of mappings has no editable rows, and the compiler's error about it stands alone.
 */
export const payerRules = (policy: Effective): PayerRule[] => {
  const list: unknown = policy.claude_extra_usage;
  return Array.isArray(list) &&
    list.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
    ? list
    : [];
};

/** The ids of the rule fields that hold nothing yet. */
export const emptyPayerFields = (policy: Effective) =>
  payerRules(policy).flatMap((rule, i) =>
    payerFields.filter((key) => payerText(rule[key]) === '').map((key) => payerId(i, key))
  );

/**
 * The problems to show now: an empty field of a new rule, or one the page itself emptied, is no
 * mistake while the owner has yet to leave it (`waiting`), so what the compiler says of it waits as
 * well.
 */
export function shownProblems(
  byField: Map<string, QuotaPilotPolicyProblem[]>,
  policy: Effective,
  waiting: string[]
) {
  const empty = emptyPayerFields(policy);
  return new Map([...byField].filter(([id]) => !waiting.includes(id) || !empty.includes(id)));
}

/** The draft's problems by the field they are about; '' gathers the ones no field holds. */
export function problemsByField(problems: QuotaPilotPolicyProblem[], policy: Effective) {
  const byField = new Map<string, QuotaPilotPolicyProblem[]>();
  const rules = payerRules(policy);
  // The compiler reports identical rows against the list, one error per repeated row. It skips a
  // row with its own problem, and an omitted permission is off.
  const duplicates: number[] = [];
  if (problems.some((problem) => problem.code === 'duplicate_item')) {
    const own = new Set(
      problems.map((problem) => /^policy\.claude_extra_usage\[(\d+)\]/.exec(problem.path)?.[1])
    );
    const seen = new Set<string>();
    rules.forEach(({ model, account_reference, payer_scope, mode, manual, automatic }, i) => {
      if (own.has(String(i))) return;
      const tuple = JSON.stringify([
        model,
        account_reference,
        payer_scope,
        mode,
        manual ?? false,
        automatic ?? false,
      ]);
      if (seen.has(tuple)) duplicates.push(i);
      seen.add(tuple);
    });
  }
  problems.forEach((problem) => {
    const match = /^policy\.claude_extra_usage\[(\d+)\](?:\.(\w+))?$/.exec(problem.path);
    const row = match
      ? Number(match[1])
      : problem.path === 'policy.claude_extra_usage' && problem.code === 'duplicate_item'
        ? duplicates.shift()
        : undefined;
    if (row !== undefined && rules[row]) {
      const key = payerFields.find((name) => name === match?.[2]) ?? 'model';
      const id = payerId(row, key);
      byField.set(id, [...(byField.get(id) ?? []), problem]);
      return;
    }
    const field = drafts.fieldOfProblem(problem, policy);
    const at = field;
    byField.set(at, [...(byField.get(at) ?? []), problem]);
  });
  return byField;
}
