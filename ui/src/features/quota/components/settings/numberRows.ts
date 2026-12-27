import type { TFunction } from 'i18next';
import type { QuotaPilotPolicySchema } from '@/types';
import type { Policy } from '../../accountChoice';
import { valueAt } from '../../settingsDraft';
import { amount, ROW_KEYS, ROWS, type RowKey } from '../../settingsFields';

export const REMIND = 'transfer.remind_below_percent';

/** The number that a row shows. A failing account is about its rest, not about the retry. */
const SHOWN: Record<Exclude<RowKey, 'size'>, string> = {
  low: 'min_five_hour_left_percent',
  idle: 'switching.move_after_idle_hours',
  fail: 'recovery.first_rest_minutes',
  remind: REMIND,
  poll: 'idle_poll_minutes',
};

/** The rows this build has: an older plugin knows no reminder. */
export const numberRows = ({ options }: QuotaPilotPolicySchema) =>
  ROW_KEYS.filter((row) => row !== 'remind' || options[REMIND]);

export const rowChanged = (schema: QuotaPilotPolicySchema, p: Policy, row: RowKey) =>
  row === 'size'
    ? Object.keys(p.context_lengths).length > 0
    : ROWS[row].some((path) => valueAt(p, path) !== valueAt(schema.defaults, path));

/** What a row says it does now. */
export function rowValue(t: TFunction, p: Policy, row: RowKey, locale?: string) {
  if (row === 'size') {
    const count = Object.keys(p.context_lengths).length;
    return count ? t('quota_rules.value_size', { count }) : t('quota_choice.size_built_in');
  }
  const path = SHOWN[row];
  const value = Number(valueAt(p, path));
  const unit = path.split('_').pop()!;
  return value === 0 && (row === 'idle' || row === 'remind')
    ? t(`quota_rules.value_${row}_0`)
    : t(`quota_rules.value_${row}`, { value: amount(t, value, unit, locale) });
}
