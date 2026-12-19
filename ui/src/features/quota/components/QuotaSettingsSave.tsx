/**
 * Settings' guarded save as the page shows it: where a save stands, at the top of Settings, and
 * the confirmation below the action bar, with what changes, where it writes and, for a first
 * policy, how editing changes and the copy that puts the settings back
 * (docs/architecture.md, "The page").
 */

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PolicyEditor, SaveReview, SaveState } from '../hooks/usePolicyEditor';
import { FLAT_FIELDS, settingsYaml } from '../settingsExport';
import { sentences } from '../settingsFields';
import { changes, refusal, revertOf, revertUndoes, type Change } from '../settingsSave';
import {
  answerText,
  blockText,
  keysText,
  labelText,
  ranBefore,
  runningName,
  short,
  valueText,
} from '../settingsSaveText';
import { failureText } from '../usageFormat';
import styles from './QuotaSettings.module.scss';

function ChangeRows({ rows, fields }: { rows: Change[]; fields: SaveReview['schema']['fields'] }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  return (
    <dl className={styles.changes}>
      {rows.map((row) => (
        <div key={row.path} className={styles.change}>
          <dt>{labelText(t, row.path)}</dt>
          <dd>
            <span className={styles.changeBefore}>
              <span className={styles.changeWhen}>{t('quota_settings.review_now')}</span>
              {valueText(t, row.path, row.before, fields, locale)}
            </span>
            <span className={styles.changeAfter}>
              <span className={styles.changeWhen}>{t('quota_settings.review_after')}</span>
              {valueText(t, row.path, row.after, fields, locale)}
            </span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The copy of the plugin settings as they are, to put them back, and its download. */
function recordCopy(settings: Record<string, unknown>) {
  const yaml = settingsYaml(settings);
  const download = () => {
    const url = URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'quota-pilot-backup.yaml';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return { yaml, download };
}

/**
 * Confirms one write: what changes and where it goes, then Confirm save, which sends it once. A
 * first policy also says how editing changes and needs its copy of the settings as they are, or
 * an explicit choice to go without it.
 */
export function ReviewPanel({ editor }: { editor: PolicyEditor }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const save = editor.save as Extract<SaveState, { phase: 'review' }>;
  const review = save.review;
  const heading = useRef<HTMLHeadingElement>(null);
  const [kept, setKept] = useState<'downloaded' | 'skipped' | null>(null);
  useLayoutEffect(() => heading.current?.focus(), []);
  const title = t(
    review?.kind === 'absent' ? 'quota_settings.revert_title' : 'quota_settings.review_title'
  );
  const back = (
    <button type="button" className="btn btn-ghost btn-sm" onClick={editor.cancelReview}>
      {t('quota_settings.review_back')}
    </button>
  );
  let body;
  let ready = false;
  if (!review) {
    body = (
      <p className={save.failure ? styles.warn : styles.muted} role="status">
        {save.failure
          ? t('quota_settings.review_failed', { why: failureText(t, save.failure) })
          : t('quota_settings.review_reading')}
      </p>
    );
  } else if (!review.gate.save || !review.read) {
    body = (
      <p className={styles.warn} role="status">
        {t('quota_settings.review_blocked', {
          why: review.gate.save
            ? blockText(t, 'unread')
            : blockText(t, review.gate.why, review.gate.fields),
        })}
      </p>
    );
  } else if (review.kind === 'absent') {
    const record = review.record ?? {};
    const undone = revertUndoes(record, review.read);
    ready = undone.length === 0;
    body = (
      <>
        {undone.length > 0 && (
          <>
            <p className={styles.warn} role="status">
              {t('quota_settings.revert_changed')}
            </p>
            <ChangeRows rows={undone} fields={review.schema.fields} />
          </>
        )}
        <p>{t('quota_settings.revert_body', { keys: keysText(t, record) })}</p>
        <p className={styles.muted}>
          {t('quota_settings.revert_where', { keys: keysText(t, record) })}
        </p>
      </>
    );
  } else {
    const verdict = review.verdict;
    const valid = !!verdict && verdict.valid && verdict.errors.length === 0;
    const adopting = review.gate.at === 'settings';
    const rows = changes(review.schema.active.effective, review.policy);
    const record = recordCopy(review.read.subtree);
    ready = valid && (!adopting || kept !== null);
    body = (
      <>
        {!valid && (
          <p className={styles.warn} role="status">
            {t(verdict ? 'quota_settings.review_invalid' : 'quota_settings.review_unchecked')}
          </p>
        )}
        {rows.length > 0 ? (
          <ChangeRows rows={rows} fields={review.schema.fields} />
        ) : (
          <p className={styles.muted}>{t('quota_settings.review_no_change')}</p>
        )}
        {valid && (
          <p>
            {t('quota_settings.review_revision', {
              running: runningName(t, review.schema.active.mode, review.schema.active.digest),
              next: short(verdict.digest),
            })}
          </p>
        )}
        {adopting && (
          <div className={styles.adopt}>
            <p className={styles.adoptTitle}>{t('quota_settings.adopt_title')}</p>
            <p>{t('quota_settings.adopt_body', { fields: FLAT_FIELDS.join(', ') })}</p>
            <p>
              {Object.keys(review.read.subtree).length > 0
                ? t('quota_settings.adopt_record', { keys: keysText(t, review.read.subtree) })
                : t('quota_settings.adopt_record_none')}
            </p>
            <pre className={styles.yaml} tabIndex={0}>
              {record.yaml}
            </pre>
            <div className={styles.buttons}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  record.download();
                  setKept('downloaded');
                }}
              >
                {t('quota_settings.backup_download')}
              </button>
              <label className={styles.check}>
                <input
                  type="checkbox"
                  checked={kept === 'skipped'}
                  disabled={kept === 'downloaded'}
                  onChange={(event) => setKept(event.target.checked ? 'skipped' : null)}
                />
                {t('quota_settings.adopt_skip')}
              </label>
            </div>
          </div>
        )}
        <p className={styles.muted}>
          {sentences(locale, [
            adopting
              ? t('quota_settings.review_where_settings', {
                  keys: keysText(t, review.read.subtree),
                })
              : t('quota_settings.review_where_policy'),
            t('quota_settings.review_then'),
          ])}
        </p>
      </>
    );
  }
  return (
    <div className={styles.confirm} role="group" aria-label={title}>
      <h3 ref={heading} className={styles.exportTitle} tabIndex={-1}>
        {title}
      </h3>
      {save.stopped && (
        <p className={styles.warn} role="alert">
          {save.stopped === 'changed'
            ? t('quota_settings.review_stopped_changed')
            : t('quota_settings.review_stopped_failed', { why: failureText(t, save.stopped) })}
        </p>
      )}
      {body}
      <div className={styles.buttons}>
        {review && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!ready}
            onClick={editor.confirm}
          >
            {t('quota_settings.review_confirm')}
          </button>
        )}
        {back}
      </div>
    </div>
  );
}

/** One line on where a save stands, with its action. */
function Status({
  head,
  body,
  warn,
  children,
}: {
  head: string;
  body?: string;
  warn?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={styles.saveStatus} data-warn={warn || undefined} role="status">
      <p className={styles.saveHead}>{head}</p>
      {body && <p className={styles.saveBody}>{body}</p>}
      {children && <div className={styles.buttons}>{children}</div>}
    </div>
  );
}

/** Where a save stands, at the top of Settings; nothing while none is under way. */
export function SaveStatus({ editor }: { editor: PolicyEditor }) {
  const { t } = useTranslation();
  const save = editor.save;
  const head = useRef<HTMLDivElement>(null);
  // Once a write is out, what it led to is where the reader looks next.
  useLayoutEffect(() => {
    if (save.phase !== 'idle' && save.phase !== 'review')
      head.current?.scrollIntoView?.({ block: 'nearest' });
  }, [save.phase]);
  const button = (label: string, onClick: () => void, primary = false, disabled = false) => (
    <button
      type="button"
      className={`btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-sm`}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </button>
  );
  let shown: ReactNode = null;
  switch (save.phase) {
    case 'idle':
      if (save.note === 'fix') shown = <Status head={t('quota_settings.save_fix_note')} />;
      if (save.note === 'refused')
        shown = (
          <Status
            head={t('quota_settings.save_not_saved', { answer: answerText(save.answer) })}
            warn
          />
        );
      break;
    case 'saving':
      shown = <Status head={t('quota_settings.save_saving')} />;
      break;
    case 'pending':
    case 'uncertain': {
      const sent = save.sent;
      const pending = save.phase === 'pending';
      const refused = !pending && refusal(save.answer);
      // Read since, with the tag it was read with: the write may still land.
      const unanswered = !pending && !refused && !save.checking && !save.failure;
      shown = (
        <Status
          head={
            pending
              ? sent.kind === 'policy'
                ? t('quota_settings.save_pending', { next: short(sent.digest) })
                : t('quota_settings.save_pending_absent')
              : refusal(save.answer)
                ? t('quota_settings.save_refused', { answer: answerText(save.answer) })
                : save.answer
                  ? t('quota_settings.save_uncertain_status', { answer: answerText(save.answer) })
                  : t('quota_settings.save_uncertain')
          }
          body={
            pending
              ? t('quota_settings.save_pending_body', { running: ranBefore(t, sent) })
              : refused
                ? t('quota_settings.save_refused_body')
                : unanswered
                  ? t('quota_settings.save_uncertain_unchanged')
                  : t('quota_settings.save_uncertain_body')
          }
          warn={!pending}
        >
          {button(
            save.checking ? t('quota_settings.save_checking') : t('quota_settings.save_recheck'),
            editor.recheck,
            true,
            save.checking
          )}
          {unanswered && button(t('quota_settings.save_reload'), editor.reload)}
          {save.failure && (
            <span className={styles.warn}>
              {t('quota_settings.save_check_failed', { why: failureText(t, save.failure) })}
            </span>
          )}
        </Status>
      );
      break;
    }
    case 'rejected': {
      const sent = save.sent;
      const running = ranBefore(t, sent);
      const revert = revertOf(sent);
      // Without a policy, the shipped defaults run.
      const back = revert?.kind === 'absent' ? runningName(t, 'unconfigured', '') : running;
      shown = (
        <Status
          head={
            sent.kind === 'policy'
              ? t('quota_settings.save_rejected', { next: short(sent.digest), running })
              : t('quota_settings.save_rejected_absent', { running })
          }
          body={t(
            revert ? 'quota_settings.save_rejected_body' : 'quota_settings.save_rejected_body_fix',
            { problem: `${save.problem.path}: ${save.problem.code}`, running: back }
          )}
          warn
        >
          {(sent.kind === 'policy' || !revert) && button(t('quota_settings.save_fix'), editor.fix)}
          {revert && button(t('quota_settings.save_revert', { running: back }), editor.revert)}
          {save.refused && (
            <span className={styles.warn}>
              {t('quota_settings.save_revert_refused', { answer: answerText(save.refused) })}
            </span>
          )}
        </Status>
      );
      break;
    }
    case 'conflict':
      shown = (
        <Status
          head={t('quota_settings.save_conflict')}
          body={t('quota_settings.save_conflict_body')}
          warn
        >
          {button(t('quota_settings.save_reload'), editor.reload)}
        </Status>
      );
      break;
    case 'unverified':
      shown = (
        <Status
          head={t(`quota_settings.save_unverified_${save.why}`)}
          body={t('quota_settings.save_unverified_body')}
          warn
        >
          {button(t('quota_settings.save_reload'), editor.reload)}
        </Status>
      );
      break;
    case 'applied':
      shown = (
        <Status
          head={
            save.sent.kind === 'policy'
              ? t('quota_settings.save_applied', { digest: short(save.sent.digest) })
              : t('quota_settings.save_applied_absent')
          }
        />
      );
      break;
  }
  return shown ? <div ref={head}>{shown}</div> : null;
}
