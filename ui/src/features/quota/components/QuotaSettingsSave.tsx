/**
 * Settings' guarded save as the page shows it: where a save stands, at the top of Settings, and
 * the confirmation below the action bar, with what changes, where it writes and, for a first
 * policy, how editing changes and the copy that puts the settings back
 * (docs/architecture.md, "The page").
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { quotaPilotApi } from '@/services/api';
import type { Effective } from '@/types/policy.gen';
import {
  cleanupAllowed,
  convertAllowed,
  type PolicyEditor,
  type SaveReview,
  type SaveState,
} from '../hooks/usePolicyEditor';
import { buildLedgerPick } from '../pickModel';
import { runnable } from '../settingsDraft';
import { draftYaml, FLAT_FIELDS, settingsYaml } from '../settingsExport';
import { sentences } from '../settingsFields';
import {
  besidePolicy,
  changes,
  differences,
  modeWithout,
  refusal,
  revertOf,
  revertUndoes,
  runsDigest,
  runsSent,
  saveGate,
  type Backup,
  type Change,
  type Running,
  without,
  type Difference,
} from '../settingsSave';
import {
  answerText,
  blockText,
  flagText,
  keysText,
  labelText,
  outcomeText,
  ranBefore,
  runningName,
  short,
  valueText,
} from '../settingsSaveText';
import { failureText, modelName } from '../usageFormat';
import styles from './QuotaSettings.module.scss';

function ChangeRows({
  rows,
  fields,
  before = 'quota_settings.review_now',
  after = 'quota_settings.review_after',
}: {
  rows: Change[];
  fields: SaveReview['schema']['fields'];
  /** The words for the two sides. */
  before?: string;
  after?: string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  return (
    <dl className={styles.changes}>
      {rows.map((row) => (
        <div key={row.path} className={styles.change}>
          <dt>{labelText(t, row.path)}</dt>
          <dd>
            <span className={styles.changeBefore}>
              <span className={styles.changeWhen}>{t(before)}</span>
              {valueText(t, row.path, row.before, fields, locale)}
            </span>
            <span className={styles.changeAfter}>
              <span className={styles.changeWhen}>{t(after)}</span>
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
 * The copy of the settings as they are, before a conversion or a cleanup: Download, then a
 * confirmation that the copy is saved, or (`skip`) an explicit choice to go without it. A click
 * alone never counts as a saved copy, since a download can fail or be cancelled unseen.
 */
function BackupChoice({
  record,
  kept,
  fetched,
  onFetch,
  onKept,
  skip,
}: {
  record: ReturnType<typeof recordCopy>;
  kept: Backup | null;
  fetched: boolean;
  onFetch: () => void;
  onKept: (backup: Backup | null) => void;
  skip?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.buttons}>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => {
          record.download();
          onFetch();
        }}
      >
        {t('quota_settings.backup_download')}
      </button>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={kept === 'downloaded'}
          disabled={!fetched || kept === 'skipped'}
          onChange={(event) => onKept(event.target.checked ? 'downloaded' : null)}
        />
        {t('quota_settings.backup_saved')}
      </label>
      {skip && (
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={kept === 'skipped'}
            disabled={kept === 'downloaded'}
            onChange={(event) => onKept(event.target.checked ? 'skipped' : null)}
          />
          {skip}
        </label>
      )}
    </div>
  );
}

/**
 * A conversion as the plugin gave it: the four earlier fields and the policy side by side, each
 * affected model's outcome under both, what the reader must know about each fallback_map key, and
 * what changes once the policy runs.
 */
function ConversionView({ review }: { review: SaveReview }) {
  const { t } = useTranslation();
  const conversion = review.conversion!;
  const differ = conversion.outcomes.filter((row) => !row.same).length;
  return (
    <>
      <p>{t('quota_settings.convert_lead')}</p>
      {!conversion.running && (
        <p className={styles.warn} role="status">
          {t('quota_settings.convert_not_running')}
        </p>
      )}
      <div className={styles.convertColumns}>
        <div>
          <p className={styles.convertHead}>{t('quota_settings.convert_old')}</p>
          <pre className={styles.yaml} tabIndex={0}>
            {settingsYaml(conversion.legacy)}
          </pre>
        </div>
        <div>
          <p className={styles.convertHead}>{t('quota_settings.convert_new')}</p>
          <pre className={styles.yaml} tabIndex={0}>
            {review.policy ? draftYaml(review.policy) : ''}
          </pre>
        </div>
      </div>
      <p className={styles.convertHead}>{t('quota_settings.convert_outcomes')}</p>
      {conversion.outcomes.length > 0 ? (
        <dl className={styles.changes}>
          {conversion.outcomes.map((row) => (
            <div key={`${row.provider}:${row.model}:${row.unserved}`} className={styles.change}>
              <dt>
                {modelName(row.model)}
                {row.unserved &&
                  ` (${t('quota_settings.convert_unserved_row', { model: modelName(row.unserved) })})`}
                {!row.same && (
                  <span className={styles.convertDiffers}>
                    {t('quota_settings.convert_differs')}
                  </span>
                )}
              </dt>
              <dd>
                <span className={styles.changeBefore}>
                  <span className={styles.changeWhen}>{t('quota_settings.convert_old')}</span>
                  {outcomeText(t, row.legacy)}
                </span>
                <span className={styles.changeAfter}>
                  <span className={styles.changeWhen}>{t('quota_settings.convert_new')}</span>
                  {outcomeText(t, row.policy)}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className={styles.muted}>{t('quota_settings.convert_no_outcomes')}</p>
      )}
      {differ > 0 && <p className={styles.warn}>{t('quota_settings.convert_differ')}</p>}
      {conversion.flags.length > 0 && (
        <ul className={styles.convertNotes}>
          {conversion.flags.map((flag, at) => (
            <li key={at} className={flag.blocking ? styles.warn : undefined}>
              {flagText(t, flag)}
            </li>
          ))}
        </ul>
      )}
      {conversion.flags.some((flag) => flag.blocking) && (
        <p className={styles.warn} role="status">
          {t('quota_settings.convert_blocked')}
        </p>
      )}
      <p className={styles.convertHead}>{t('quota_settings.convert_changes')}</p>
      <ul className={styles.convertNotes}>
        {[
          'convert_note_panel',
          'convert_note_caller',
          'convert_note_routes',
          'convert_note_alert',
          'convert_note_session',
          'convert_note_format',
          'convert_note_back',
        ].map((key) => (
          <li key={key}>{t(`quota_settings.${key}`)}</li>
        ))}
      </ul>
    </>
  );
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
  // The copy's fate holds only for the file as this review read it: any change of it asks again.
  const [keptFor, setKeptFor] = useState<{ tag: string; backup: Backup } | null>(null);
  const kept = keptFor && keptFor.tag === review?.read?.tag ? keptFor.backup : null;
  const setKept = (backup: Backup | null) =>
    setKeptFor(backup && review?.read ? { tag: review.read.tag, backup } : null);
  // Whether Download ran for the file as this review read it, before its copy counts as saved.
  const [fetchedFor, setFetchedFor] = useState('');
  const fetched = !!review?.read && fetchedFor === review.read.tag;
  const fetch = () => setFetchedFor(review?.read?.tag ?? '');
  useLayoutEffect(() => heading.current?.focus(), []);
  const converting = !!review?.gate.save && !!review.gate.convert;
  const title = t(
    review?.kind === 'absent'
      ? 'quota_settings.revert_title'
      : review?.kind === 'cleanup'
        ? 'quota_settings.cleanup_title'
        : converting
          ? 'quota_settings.convert_title'
          : 'quota_settings.review_title'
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
  } else if (review.kind === 'cleanup' && review.read) {
    const record = recordCopy(review.read.subtree);
    const allowed = cleanupAllowed(review);
    const fields = review.gate.save ? [] : (review.gate.fields ?? []);
    ready = allowed && kept === 'downloaded';
    body = (
      <>
        {!allowed && (
          <p className={styles.warn} role="status">
            {t('quota_settings.cleanup_not_running')}
          </p>
        )}
        <p>
          {t('quota_settings.cleanup_body', {
            fields: fields.join(', '),
            running: runningName(t, review.schema.active.mode, review.schema.active.digest),
          })}
        </p>
        <div className={styles.convertColumns}>
          <div>
            <p className={styles.convertHead}>{t('quota_settings.cleanup_now')}</p>
            <pre className={styles.yaml} tabIndex={0}>
              {record.yaml}
            </pre>
          </div>
          <div>
            <p className={styles.convertHead}>{t('quota_settings.cleanup_after')}</p>
            <pre className={styles.yaml} tabIndex={0}>
              {settingsYaml(
                Object.fromEntries(
                  Object.entries(review.read.subtree).filter(([key]) => !fields.includes(key))
                )
              )}
            </pre>
          </div>
        </div>
        <p className={styles.muted}>{t('quota_settings.cleanup_backup')}</p>
        <BackupChoice
          record={record}
          kept={kept}
          fetched={fetched}
          onFetch={fetch}
          onKept={setKept}
        />
        <p className={styles.muted}>
          {sentences(locale, [
            t('quota_settings.review_where_cleanup', { fields: fields.join(', ') }),
            t('quota_settings.review_then'),
          ])}
        </p>
      </>
    );
  } else if (!review.gate.save || !review.read) {
    body = (
      <p className={styles.warn} role="status">
        {t('quota_settings.review_blocked', {
          why: review.gate.save
            ? blockText(t, 'unread')
            : blockText(t, review.gate.why, review.gate.fields, review.gate.rule),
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
        <p>
          {t(
            modeWithout(record) === 'legacy'
              ? 'quota_settings.revert_body_legacy'
              : 'quota_settings.revert_body',
            { keys: keysText(t, record) }
          )}
        </p>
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
    ready = valid && (!adopting || kept !== null) && (!converting || convertAllowed(review));
    body = (
      <>
        {!valid && (
          <p className={styles.warn} role="status">
            {t(verdict ? 'quota_settings.review_invalid' : 'quota_settings.review_unchecked')}
          </p>
        )}
        {converting ? (
          review.conversion && <ConversionView review={review} />
        ) : rows.length > 0 ? (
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
        {converting && (
          <div className={styles.adopt}>
            <p className={styles.adoptTitle}>{t('quota_settings.convert_backup_title')}</p>
            <p>{t('quota_settings.adopt_record', { keys: keysText(t, review.read.subtree) })}</p>
            <pre className={styles.yaml} tabIndex={0}>
              {record.yaml}
            </pre>
            <BackupChoice
              record={record}
              kept={kept}
              fetched={fetched}
              onFetch={fetch}
              onKept={setKept}
              skip={t('quota_settings.convert_skip')}
            />
          </div>
        )}
        {adopting && !converting && (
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
            converting
              ? t('quota_settings.review_where_convert', {
                  fields: (review.gate.save && review.gate.convert ? review.gate.convert : []).join(
                    ', '
                  ),
                  keys: keysText(t, without(review.read.subtree, FLAT_FIELDS)),
                })
              : adopting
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
            onClick={() => editor.confirm(kept)}
          >
            {t(
              review.kind === 'cleanup'
                ? 'quota_settings.cleanup_confirm'
                : converting && review.kind === 'policy'
                  ? 'quota_settings.convert_confirm'
                  : 'quota_settings.review_confirm'
            )}
          </button>
        )}
        {back}
      </div>
    </div>
  );
}

type ConflictState = Extract<SaveState, { phase: 'conflict' }>;
type Which = 'original' | 'file' | 'draft';
const WHICH: Which[] = ['original', 'file', 'draft'];

/** The models a provider's accounts registered, to say an account order's effect on one. */
export type ModelGroups = { provider: string; models: string[] }[];

/**
 * Each changed account order's effect under the original, the file and the draft: the accounts a
 * new session on one of the provider's models would meet, in order, from the plugin's own preview.
 * Read once per comparison; a version or model it cannot preview shows its method alone.
 */
function useOrderEffects(
  rows: Difference[],
  versions: Record<Which, Effective>,
  schema: NonNullable<ConflictState['seen']>['schema'],
  models: ModelGroups,
  choice: { provider: string; model: string } | null,
  asked: string
) {
  const [effects, setEffects] = useState<{
    asked: string;
    byRow: Record<string, { model: string; accounts: string[] }>;
    labels: Map<string, string>;
  }>({ asked: '', byRow: {}, labels: new Map() });
  const wanted = rows
    .filter((row) => row.keys[0] === 'account_order' && row.keys.length === 2)
    .map((row) => {
      const provider = row.keys[1];
      const model =
        choice?.provider === provider
          ? choice.model
          : (models.find((group) => group.provider === provider)?.models[0] ?? '');
      return { path: row.path, provider, model };
    })
    .filter((row) => row.model);
  useEffect(() => {
    if (wanted.length === 0) return;
    let disposed = false;
    const byRow: Record<string, { model: string; accounts: string[] }> = {};
    const labels = new Map<string, string>();
    Promise.all(
      wanted.flatMap(({ path, provider, model }) =>
        WHICH.map(async (which) => {
          const policy = versions[which];
          const body = runnable(policy, schema.defaults, schema.options) ?? policy;
          const [verdict, view] = await Promise.all([
            quotaPilotApi.previewPolicy(body, provider, model),
            quotaPilotApi.getModelView(provider, model),
          ]);
          for (const row of view.serving.rows)
            if (row.reference && row.label) labels.set(row.reference, row.label);
          if (!verdict.decision) return;
          const pick = buildLedgerPick({ serving: view.serving, preview: verdict.decision });
          const accounts = pick.order.map((id) => pick.rows.get(id)?.row.label || id);
          byRow[`${path}|${which}`] = { model, accounts };
        }).map((read) => read.catch(() => undefined))
      )
    ).then(() => !disposed && setEffects({ asked, byRow, labels }));
    return () => {
      disposed = true;
    };
    // `asked` names the comparison; the rows and versions come from it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);
  const none: Record<string, { model: string; accounts: string[] }> = {};
  return effects.asked === asked ? effects : { byRow: none, labels: new Map<string, string>() };
}

/** Closes a panel on Escape, as Later does. */
const onEscape = (close: () => void) => (event: KeyboardEvent) => {
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  close();
};

/**
 * After a conflict: every setting where the file and the draft differ, with what the settings
 * held when the draft was saved against them, and a deliberate choice of the file's or the
 * draft's value for each. A list is one value. Applying makes the draft, to review again.
 */
function ConflictPanel({
  editor,
  conflict,
  models,
  choice,
  onClose,
}: {
  editor: PolicyEditor;
  conflict: ConflictState;
  models: ModelGroups;
  choice: { provider: string; model: string } | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const seen = conflict.seen!;
  const read = seen.read!;
  const sent = conflict.sent;
  const draft = sent.policy!;
  const rows = differences(seen.original, seen.file, draft);
  const beside = besidePolicy(sent.original, read.subtree);
  const versions = { original: seen.original, file: seen.file, draft };
  const effects = useOrderEffects(rows, versions, seen.schema, models, choice, read.tag);
  const [chosen, setChosen] = useState<Record<string, 'file' | 'draft'>>({});
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => heading.current?.focus(), []);
  const title = t('quota_settings.compare_title');
  const fields = seen.schema.fields;
  return (
    <div
      className={`${styles.confirm} ${styles.compare}`}
      role="group"
      aria-label={title}
      onKeyDown={onEscape(onClose)}
    >
      <h3 ref={heading} className={styles.exportTitle} tabIndex={-1}>
        {title}
      </h3>
      {rows.length === 0 ? (
        <p className={styles.muted}>{t('quota_settings.compare_none')}</p>
      ) : (
        <div className={styles.compareRows}>
          {rows.map((row) => {
            const name = labelText(t, row.path);
            return (
              <div key={row.path} className={styles.compareRow}>
                <div className={styles.compareValues}>
                  <p className={styles.compareName}>{name}</p>
                  <dl className={styles.compareLines}>
                    {WHICH.map((which) => {
                      const effect = effects.byRow[`${row.path}|${which}`];
                      return (
                        <div key={which}>
                          <dt>{t(`quota_settings.compare_${which}`)}</dt>
                          <dd>
                            {valueText(t, row.path, row[which], fields, locale, (ref) =>
                              effects.labels.get(ref)
                            )}
                            {effect && effect.accounts.length > 0 && (
                              <span className={styles.compareOrder}>
                                {t('quota_settings.compare_order', {
                                  model: modelName(effect.model),
                                  accounts: effect.accounts.join(t('quota_usage.list_separator')),
                                })}
                              </span>
                            )}
                          </dd>
                        </div>
                      );
                    })}
                  </dl>
                </div>
                <select
                  className={styles.smallSelect}
                  aria-label={t('quota_settings.compare_keep', { setting: name })}
                  value={chosen[row.path] ?? ''}
                  onChange={(event) =>
                    setChosen((prev) => ({
                      ...prev,
                      [row.path]: event.target.value as 'file' | 'draft',
                    }))
                  }
                >
                  <option value="" disabled>
                    {t('quota_settings.compare_choose')}
                  </option>
                  <option value="file">{t('quota_settings.compare_use_file')}</option>
                  <option value="draft">{t('quota_settings.compare_use_draft')}</option>
                </select>
              </div>
            );
          })}
        </div>
      )}
      {beside.length > 0 && (
        <p className={styles.muted}>
          {t('quota_settings.compare_beside', { keys: beside.join(', ') })}
        </p>
      )}
      <p className={styles.muted}>{t('quota_settings.compare_note')}</p>
      <div className={styles.buttons}>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={rows.some((row) => !chosen[row.path])}
          onClick={() => editor.choose(chosen)}
        >
          {t('quota_settings.compare_apply')}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
          {t('quota_settings.compare_later')}
        </button>
      </div>
    </div>
  );
}

/**
 * After a conflict where only another part of the file changed: the draft as it still differs
 * from the file, checked again, and one confirmation to send it against the file as read since.
 */
function ElsewherePanel({
  editor,
  conflict,
  onClose,
}: {
  editor: PolicyEditor;
  conflict: ConflictState;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const seen = conflict.seen!;
  const read = seen.read!;
  const sent = conflict.sent;
  const gate = saveGate(seen.schema, read);
  const verdict = seen.verdict;
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => heading.current?.focus(), []);
  const title = t('quota_settings.elsewhere_title');
  let why = '';
  if (!gate.save)
    why = t('quota_settings.review_blocked', {
      why: blockText(t, gate.why, gate.fields, gate.rule),
    });
  else if (sent.kind === 'policy' && !(verdict?.valid && verdict.errors.length === 0))
    why = t(verdict ? 'quota_settings.review_invalid' : 'quota_settings.review_unchecked');
  const rows = sent.policy ? changes(seen.file, sent.policy) : [];
  return (
    <div
      className={`${styles.confirm} ${styles.compare}`}
      role="group"
      aria-label={title}
      onKeyDown={onEscape(onClose)}
    >
      <h3 ref={heading} className={styles.exportTitle} tabIndex={-1}>
        {title}
      </h3>
      {why && (
        <p className={styles.warn} role="status">
          {why}
        </p>
      )}
      {sent.kind === 'absent' ? (
        <p>
          {t(
            modeWithout(sent.expected) === 'legacy'
              ? 'quota_settings.revert_body_legacy'
              : 'quota_settings.revert_body',
            { keys: keysText(t, sent.expected) }
          )}
        </p>
      ) : rows.length > 0 ? (
        <ChangeRows
          rows={rows}
          fields={seen.schema.fields}
          before="quota_settings.compare_file"
          after="quota_settings.compare_draft"
        />
      ) : (
        <p className={styles.muted}>{t('quota_settings.elsewhere_same')}</p>
      )}
      {sent.backup && gate.save && gate.at === 'settings' && (
        <p className={styles.muted}>{t('quota_settings.elsewhere_backup')}</p>
      )}
      <p className={styles.muted}>
        {sentences(locale, [t('quota_settings.elsewhere_then'), t('quota_settings.review_then')])}
      </p>
      <div className={styles.buttons}>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!!why}
          onClick={editor.confirmElsewhere}
        >
          {t('quota_settings.elsewhere_confirm')}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
          {t('quota_settings.compare_later')}
        </button>
      </div>
    </div>
  );
}

/** What the file holds after a conflict, in words. */
function fileName(t: TFunction, seen: NonNullable<ConflictState['seen']>) {
  if (!Object.prototype.hasOwnProperty.call(seen.read?.subtree ?? {}, 'policy'))
    return t('quota_settings.conflict_file_none');
  return seen.fileDigest
    ? t('quota_settings.running_policy', { digest: short(seen.fileDigest) })
    : t('quota_settings.conflict_file_invalid');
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

/**
 * Where a save stands, at the top of Settings; nothing while none is under way. After a conflict
 * the comparison opens below it; Later or Escape closes it, and the line stays with Compare. A
 * pending save that what runs (`status`, as the Running card reads it) already shows is checked
 * at once, as Check again does, and never said not to run meanwhile; one whose revision already
 * ran before it, such as a cleanup, is said to wait for a reload.
 */
export function SaveStatus({
  editor,
  status = null,
  models = [],
  choice = null,
}: {
  editor: PolicyEditor;
  status?: Running | null;
  /** The models each provider's accounts registered, and the one edited, for order effects. */
  models?: ModelGroups;
  choice?: { provider: string; model: string } | null;
}) {
  const { t } = useTranslation();
  const save = editor.save;
  const head = useRef<HTMLDivElement>(null);
  const compare = useRef<HTMLButtonElement>(null);
  // Once a write is out, what it led to is where the reader looks next.
  useLayoutEffect(() => {
    if (save.phase !== 'idle' && save.phase !== 'review')
      head.current?.scrollIntoView?.({ block: 'nearest' });
  }, [save.phase]);
  const shows = save.phase === 'pending' && !!status && runsSent(save.sent, status);
  const reloads = save.phase === 'pending' && !shows && !!status && runsDigest(save.sent, status);
  // Checked once for each status that shows it, when no check reads; one that fails waits for
  // Check again.
  const sighted =
    shows && !save.checking && !save.failure
      ? `${status!.bootId}|${status!.load}|${status!.digest}`
      : '';
  const checkedFor = useRef('');
  useEffect(() => {
    if (!sighted || checkedFor.current === sighted) return;
    checkedFor.current = sighted;
    editor.recheck();
    // `editor.recheck` reads the save as it is when called.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sighted]);
  // A comparison opens by itself once read, and again whenever the file or what runs changed.
  const seen = save.phase === 'conflict' ? save.seen : null;
  const compared = seen
    ? `${seen.read?.tag ?? ''}|${seen.fileDigest}|${seen.schema.active.digest}`
    : '';
  const [closed, setClosed] = useState('');
  const close = () => {
    setClosed(compared);
    compare.current?.focus();
  };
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
      if (save.note === 'merged') shown = <Status head={t('quota_settings.save_merged_note')} />;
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
            shows
              ? t('quota_settings.save_pending_seen', {
                  running: runningName(t, status!.mode, status!.digest),
                })
              : reloads
                ? t('quota_settings.save_pending_reload', { running: short(sent.digest) })
                : pending
                  ? sent.kind === 'policy'
                    ? t('quota_settings.save_pending', { next: short(sent.digest) })
                    : t('quota_settings.save_pending_absent')
                  : refusal(save.answer)
                    ? t('quota_settings.save_refused', { answer: answerText(save.answer) })
                    : save.answer
                      ? t('quota_settings.save_uncertain_status', {
                          answer: answerText(save.answer),
                        })
                      : t('quota_settings.save_uncertain')
          }
          body={
            shows || reloads
              ? undefined
              : pending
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
      const back =
        revert?.kind === 'absent' ? runningName(t, modeWithout(revert.record), '') : running;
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
    case 'conflict': {
      const elsewhere = !!seen?.elsewhere;
      // Only a policy's conflict is compared setting by setting, and only against a stanza; a
      // conversion or a cleanup starts again from the file as it is now.
      const comparable =
        !!seen?.read && (elsewhere || (save.sent.kind === 'policy' && !save.sent.removed.length));
      const running = seen && runningName(t, seen.schema.active.mode, seen.schema.active.digest);
      shown = (
        <>
          <Status
            head={t(elsewhere ? 'quota_settings.elsewhere_head' : 'quota_settings.save_conflict')}
            body={
              !seen
                ? save.failure
                  ? t('quota_settings.conflict_failed', { why: failureText(t, save.failure) })
                  : t('quota_settings.conflict_reading')
                : elsewhere
                  ? t('quota_settings.elsewhere_body')
                  : !seen.read
                    ? t('quota_settings.conflict_missing')
                    : t(
                        save.sent.removed.length
                          ? 'quota_settings.conflict_body_convert'
                          : save.sent.kind === 'policy'
                            ? 'quota_settings.conflict_body'
                            : 'quota_settings.conflict_body_absent',
                        { file: fileName(t, seen), running }
                      )
            }
            warn
          >
            {comparable && (
              <button
                ref={compare}
                type="button"
                className="btn btn-primary btn-sm"
                aria-expanded={closed !== compared}
                onClick={() => setClosed('')}
              >
                {t('quota_settings.compare')}
              </button>
            )}
            {(save.failure || seen) &&
              button(
                save.checking
                  ? t('quota_settings.save_checking')
                  : t('quota_settings.save_recheck'),
                editor.recheck,
                false,
                save.checking
              )}
            {button(t('quota_settings.save_reload'), editor.reload)}
            {seen && save.failure && (
              <span className={styles.warn}>
                {t('quota_settings.save_check_failed', { why: failureText(t, save.failure) })}
              </span>
            )}
          </Status>
          {comparable &&
            closed !== compared &&
            (elsewhere ? (
              <ElsewherePanel key={compared} editor={editor} conflict={save} onClose={close} />
            ) : (
              <ConflictPanel
                key={compared}
                editor={editor}
                conflict={save}
                models={models}
                choice={choice}
                onClose={close}
              />
            ))}
        </>
      );
      break;
    }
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
              ? t(
                  save.sent.cleanup
                    ? 'quota_settings.save_applied_cleanup'
                    : save.sent.removed.length
                      ? 'quota_settings.save_applied_convert'
                      : 'quota_settings.save_applied',
                  { digest: short(save.sent.digest) }
                )
              : modeWithout(save.sent.expected) === 'legacy'
                ? t('quota_settings.save_applied_legacy')
                : t('quota_settings.save_applied_absent')
          }
        >
          {editor.undoable &&
            button(
              t('quota_settings.save_undo', {
                running: runningName(t, editor.undoable.mode, editor.undoable.digest),
              }),
              editor.undoSave
            )}
        </Status>
      );
      break;
  }
  return shown ? (
    <div ref={head} className={styles.saveWrap}>
      {shown}
    </div>
  ) : null;
}
