/**
 * Settings' guarded save in words: what runs, why Settings only exports, a changed setting's name
 * and value, and where a save stands in the action bar. Pure: no React and no request.
 */

import type { TFunction } from 'i18next';
import type { QuotaPilotConvertFlag, QuotaPilotOutcomeStep, QuotaPilotPolicyField } from '@/types';
import type { Order, Target } from '@/types/policy.gen';
import { isRecord } from '@/utils/helpers';
import { getTypeLabel } from '@/utils/providers';
import type { SaveState } from './hooks/usePolicyEditor';
import { amount, fieldKey, LIMIT_FIELDS, payerText } from './settingsFields';
import {
  refusal,
  runsDigest,
  runsSent,
  type Running,
  type SaveBlock,
  type Submission,
  type WriteAnswer,
} from './settingsSave';
import { modelName } from './usageFormat';

export const short = (digest: string) => digest.slice(0, 8);

/** What ran or runs, in words: a policy's revision, or what runs without one. */
export function runningName(t: TFunction, mode: string, digest: string) {
  if (mode === 'policy') return t('quota_settings.running_policy', { digest: short(digest) });
  if (mode === 'legacy') return t('quota_settings.running_legacy');
  if (mode === 'safe') return t('quota_settings.running_safe');
  return t('quota_settings.running_defaults');
}

export const ranBefore = (t: TFunction, sent: Submission) =>
  runningName(t, sent.before.mode, sent.before.digest);

/** A write's answer: its status and the error it named. */
export const answerText = (answer: WriteAnswer) =>
  answer.message === `HTTP ${answer.status}`
    ? answer.message
    : `HTTP ${answer.status}: ${answer.message}`;

/** Why Settings can only export, in words. */
export function blockText(t: TFunction, why: SaveBlock, fields: string[] = [], rule?: number) {
  return t(`quota_settings.why_${why}`, { fields: fields.join(', '), rule });
}

export const keysText = (t: TFunction, settings: Record<string, unknown>) => {
  const keys = Object.keys(settings);
  return keys.length > 0 ? keys.join(', ') : t('quota_settings.review_keys_none');
};

/** One setting's value in words. */
export function valueText(
  t: TFunction,
  path: string,
  value: unknown,
  fields: Record<string, QuotaPilotPolicyField>,
  locale?: string,
  /** An account reference's label, where one is known. */
  labelOf: (reference: string) => string | undefined = () => undefined
): string {
  // A provider the account order leaves out ranks by the earliest reset.
  if (path.startsWith('account_order.')) {
    const order = (value ?? { by: 'reset_first' }) as Order;
    const method = t(`quota_settings.order_${order.by}`);
    return order.by === 'listed'
      ? t('quota_settings.review_listed', {
          method,
          accounts: order.accounts
            .map((ref) => labelOf(ref) ?? `${ref.slice(0, 10)}…`)
            .join(t('quota_usage.list_separator')),
        })
      : method;
  }
  if (value === undefined) return t('quota_settings.review_unset');
  if (path === 'transfer.mode') return t(`quota_settings.transfer_${String(value)}`);
  if (path.startsWith('fallback_map.')) {
    const steps = value as Target[];
    return steps.length === 0
      ? t('quota_settings.review_no_steps')
      : steps.map((step) => `${step.model} (${t(`quota_settings.mode_${step.mode}`)})`).join(' → ');
  }
  if (path === 'claude_extra_usage' && Array.isArray(value)) {
    // The list is one choice in a conflict. Equal counts can grant entirely different permissions.
    // A file edited by hand can hold any value in a rule: each shows as written.
    const flag = (key: 'manual' | 'automatic', on: unknown) =>
      `${t(`quota_settings.payer_${key}`)} · ${
        on === true
          ? t('quota_settings.payer_on')
          : on === false || on === undefined
            ? t('quota_settings.payer_off')
            : payerText(on)
      }`;
    return [
      t('quota_settings.review_rules', { count: value.length }),
      ...value.map((rule: unknown) =>
        isRecord(rule)
          ? [
              payerText(rule.account_reference),
              payerText(rule.model),
              payerText(rule.mode),
              payerText(rule.payer_scope),
              flag('manual', rule.manual),
              flag('automatic', rule.automatic),
            ].join(' · ')
          : JSON.stringify(rule)
      ),
    ].join(' / ');
  }
  const field = fields[path.startsWith('context_lengths.') ? 'context_lengths' : path];
  if (typeof value === 'number' && field) return amount(t, value, field.unit, locale);
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** One setting's name in words. */
export function labelText(t: TFunction, path: string) {
  const [head, ...rest] = path.split('.');
  const name = rest.join('.');
  if (head === 'account_order')
    return t('quota_settings.order_title', { provider: getTypeLabel(t, name) });
  if (head === 'fallback_map') return `${t('quota_settings.find_fallback_map')} · ${name}`;
  if (head === 'context_lengths') return `${t('quota_settings.card_context')} · ${name}`;
  if (path === 'claude_extra_usage') return t('quota_settings.payer_title');
  if (path === 'transfer.mode') return t('quota_settings.transfer_title');
  if (LIMIT_FIELDS.includes(path) || path === 'transfer.remind_below_percent')
    return t(fieldKey(path));
  return path;
}

/**
 * What happens once a model is used up on every account, step by step, under the earlier fields or
 * a policy, as the plugin's conversion compared them.
 */
export function outcomeText(t: TFunction, steps: QuotaPilotOutcomeStep[]) {
  if (steps.length === 0) return t('quota_settings.outcome_none');
  return steps
    .map((step, at) =>
      t(`quota_settings.outcome_${step.kind}`, { n: at + 1, model: modelName(step.model) })
    )
    .join(' ');
}

/** One thing a reader must know about a fallback_map key before converting, in words. */
export function flagText(t: TFunction, flag: QuotaPilotConvertFlag) {
  const none = flag.code === 'covers' && !flag.models?.length;
  return t(`quota_settings.convert_flag_${flag.code}${none ? '_none' : ''}`, {
    key: flag.key,
    source: flag.source,
    models: (flag.models ?? []).map(modelName).join(t('quota_usage.list_separator')),
    first: modelName(flag.models?.[0] ?? ''),
    second: modelName(flag.models?.[1] ?? ''),
  });
}

/**
 * The action bar's word for where the draft and its save stand, '' while none is under way. A
 * pending save that what runs (`status`) already shows is being checked, not waiting; one whose
 * revision already ran before it waits only for a reload.
 */
export function saveStateText(t: TFunction, save: SaveState, status: Running | null = null) {
  switch (save.phase) {
    case 'saving':
      return t('quota_settings.state_saving');
    case 'pending':
      if (status && runsSent(save.sent, status))
        return t(save.failure ? 'quota_settings.state_unverified' : 'quota_settings.save_checking');
      if (status && runsDigest(save.sent, status)) return t('quota_settings.state_reload_pending');
      return t('quota_settings.state_pending');
    case 'uncertain':
      return t(
        refusal(save.answer) ? 'quota_settings.state_refused' : 'quota_settings.state_uncertain'
      );
    case 'rejected':
      return t('quota_settings.state_rejected');
    case 'conflict':
      return t('quota_settings.state_conflict');
    case 'unverified':
      return t('quota_settings.state_unverified');
    case 'applied':
      return t('quota_settings.state_applied');
  }
  return '';
}
