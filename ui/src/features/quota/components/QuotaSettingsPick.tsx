/**
 * The pick a draft gives beside the one running now, as Settings shows it under each section that
 * changes it. The plugin's own preview decides; this only words it.
 */

import { useTranslation } from 'react-i18next';
import type { DraftPickState } from '../hooks/usePolicyEditor';
import type { LedgerPick } from '../pickModel';
import {
  headText,
  keepsLastResort,
  preflightText,
  sessionText,
  whyText,
  type NameOfRow,
} from '../pickText';
import { failureText, modelName } from '../usageFormat';
import styles from './QuotaSettings.module.scss';

/**
 * The draft's pick and why, and the pick running now beside it when the draft differs.
 */
export function PickAnswer({
  draftPick,
  name,
  now,
  locale,
}: {
  draftPick: DraftPickState;
  name: NameOfRow;
  now: number;
  locale?: string;
}) {
  const { t } = useTranslation();
  const say = (pick: LedgerPick) => {
    const model = modelName(pick.model);
    const notice = preflightText(t, pick.decision, now, locale);
    const why =
      !notice && pick.decision.outcome === 'pick' && pick.chosen
        ? whyText(t, pick, name, now, locale)
        : '';
    const head = pick.decision.session
      ? sessionText(t, pick.decision, pick, model, name, now, locale)
      : headText(t, pick, model, name, now, locale);
    const target = pick.decision.model;
    const named = (text: string) =>
      target && target !== pick.model ? `${modelName(target)} · ${text}` : text;
    if (notice && !keepsLastResort(pick.decision.stop)) return { head: named(notice), why: '' };
    if (notice) return { head: named(notice), why: head };
    return { head: named(head), why };
  };
  if (draftPick.status === 'live') {
    const draft = say(draftPick.pick);
    const { running: active, pick } = draftPick;
    const running = active ? say(active) : null;
    const changed = running && (draft.head !== running.head || draft.why !== running.why);
    const offer = pick.notes.includes('offer_assumed');
    const payer = pick.decision.assumesNoPayer;
    return (
      <div className={styles.answer}>
        <p className={styles.answerLabel}>
          {t(changed ? 'quota_settings.pick_draft' : 'quota_settings.pick_now')}
        </p>
        <p className={styles.answerHead}>{draft.head}</p>
        {draft.why && <p className={styles.answerWhy}>{draft.why}</p>}
        {changed && (
          <>
            <p className={styles.answerLabel}>{t('quota_settings.pick_running')}</p>
            {draft.head !== running.head && <p className={styles.runningHead}>{running.head}</p>}
            {running.why && running.why !== draft.why && (
              <p className={styles.answerWhy}>{running.why}</p>
            )}
          </>
        )}
        {(offer || payer) && (
          <p className={styles.muted}>
            {[offer && t('quota_settings.pick_note'), payer && t('quota_settings.pick_payer')]
              .filter(Boolean)
              .join(' · ')}
          </p>
        )}
        {pick.notes.filter((note) => note !== 'offer_assumed' && note !== 'other').map((note) => (
          <p key={note} className={styles.muted}>{t(`quota_ledger.pick_note_${note}`)}</p>
        ))}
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
