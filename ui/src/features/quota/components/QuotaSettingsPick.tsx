/**
 * The pick a draft gives beside the one running now, as Settings shows it under each section that
 * changes it. The plugin's own preview decides; this only words it.
 */

import { useTranslation } from 'react-i18next';
import type { DraftPickState } from '../hooks/usePolicyEditor';
import type { LedgerPick } from '../pickModel';
import { headText, heldText, whyText, type NameOfRow } from '../pickText';
import { failureText, modelName } from '../usageFormat';
import styles from './QuotaSettings.module.scss';

/**
 * The draft's pick and why, and the pick running now beside it when the draft differs.
 */
export function PickAnswer({
  draftPick,
  active,
  dirty,
  name,
  now,
  locale,
}: {
  draftPick: DraftPickState;
  active: LedgerPick | null;
  dirty: boolean;
  name: NameOfRow;
  now: number;
  locale?: string;
}) {
  const { t } = useTranslation();
  const say = (pick: LedgerPick) => {
    const model = modelName(pick.model);
    const why =
      !pick.stop && pick.decision.outcome === 'pick' && pick.chosen
        ? whyText(t, pick, name, now, locale)
        : '';
    return { head: headText(t, pick, model, name, now, locale), why };
  };
  if (draftPick.status === 'live') {
    const draft = say(draftPick.pick);
    const running = active ? say(active) : null;
    return (
      <div className={styles.answer}>
        <p className={styles.answerLabel}>
          {t(dirty ? 'quota_settings.pick_draft' : 'quota_settings.pick_now')}
        </p>
        <p className={styles.answerHead}>{draft.head}</p>
        {draftPick.pick.allResting && (
          // Kept with the heading it explains, before the why (C3).
          <p className={styles.rest}>{t('quota_ledger.pick_all_resting')}</p>
        )}
        {draftPick.pick.held && (
          <p className={styles.rest}>
            {heldText(t, draftPick.pick, modelName(draftPick.pick.model), now)}
          </p>
        )}
        {draft.why && <p className={styles.answerWhy}>{draft.why}</p>}
        {draftPick.pick.orderUnknown > 0 && (
          <p className={styles.rest}>
            {t('quota_ledger.pick_order_unknown', { count: draftPick.pick.orderUnknown })}
          </p>
        )}
        {dirty && running && (
          <>
            <p className={styles.answerLabel}>{t('quota_settings.pick_running')}</p>
            <p className={styles.runningHead}>{running.head}</p>
            {running.why && <p className={styles.answerWhy}>{running.why}</p>}
          </>
        )}
        <p className={styles.muted}>{t('quota_settings.pick_note')}</p>
      </div>
    );
  }
  // Validation already describes the error at the field and in the action bar.
  if (draftPick.status === 'unavailable' && draftPick.errors.length) return null;
  return (
    <div className={styles.answer} role="status">
      <p className={styles.muted}>
        {draftPick.status === 'unavailable'
          ? draftPick.failure
            ? t('quota_settings.pick_failed', { why: failureText(t, draftPick.failure) })
            : t('quota_settings.pick_invalid')
          : t('quota_ledger.pick_loading')}
      </p>
    </div>
  );
}
