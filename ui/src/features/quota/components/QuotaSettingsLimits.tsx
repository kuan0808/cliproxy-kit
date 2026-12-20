/**
 * Settings' Quota and waiting section: the timings every model shares, and one model's context
 * limit apart from them, edited in the same draft as the orders and written nowhere. Bounds and
 * units come from the bundled schema and every judgement from the plugin's compiler and preview:
 * the page checks no value itself, and an emptied field stays empty, never a silent zero.
 */

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useNow } from '@/hooks/useNow';
import type {
  QuotaPilotContextLimit,
  QuotaPilotPolicyField,
  QuotaPilotPolicyProblem,
  QuotaPilotSnapshot,
} from '@/types';
import { formatRelativeInstant } from '@/utils/time/relativeTime';
import { getTypeLabel } from '@/utils/providers';
import { SECOND_CLOCK } from '@/utils/time/sharedClock';
import { useQuotaPilotPick } from '../hooks/useQuotaPilotPick';
import { useDraftPick, type DraftPickState, type PolicyEditor } from '../hooks/usePolicyEditor';
import { modelChoice, parseModelChoice } from '../pickModel';
import { retryWhen, type NameOfRow } from '../pickText';
import * as drafts from '../settingsDraft';
import { failureText, modelName } from '../usageFormat';
import {
  amount,
  fieldId,
  fieldKey,
  otherLimitId,
  problemText,
  sentences,
} from '../settingsFields';
import { PickAnswer } from './QuotaSettingsPick';
import styles from './QuotaSettings.module.scss';

/** The largest `input_tokens` a preview takes (docs/architecture.md, "Policy operations"). */
const MAX_INPUT_TOKENS = 2_147_483_647;

interface LimitsProps {
  session: string;
  snapshot: QuotaPilotSnapshot | null;
  editor: PolicyEditor;
  /** The model edited, `provider|model`, and every model the filtered providers registered. */
  choice: string;
  options: string[];
  onChoice: (choice: string) => void;
  problems: Map<string, QuotaPilotPolicyProblem[]>;
  /** Why no model is there to edit, when none is. */
  noModel: string;
  now?: number;
}

export function LimitsSection({
  session,
  snapshot,
  editor,
  choice,
  options,
  onChoice,
  problems,
  noModel,
  now: nowProp,
}: LimitsProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const tick = useNow(nowProp === undefined, SECOND_CLOCK);
  const now = nowProp ?? tick;
  const chosen = parseModelChoice(choice);
  const provider = chosen?.provider ?? '';
  const model = chosen?.model ?? '';
  const [check, setCheck] = useState('');
  const size = drafts.fromText(check);
  const inputTokens =
    typeof size === 'number' && Number.isInteger(size) && size >= 0 && size <= MAX_INPUT_TOKENS
      ? size
      : undefined;
  const after = snapshot?.generatedAtMs ?? null;
  const active = useQuotaPilotPick(model ? modelChoice(provider, model) : '', '', after);
  const [output, setOutput] = useState('');
  const reserve = drafts.fromText(output);
  const maxOutput =
    typeof reserve === 'number' &&
    Number.isInteger(reserve) &&
    reserve > 0 &&
    reserve <= MAX_INPUT_TOKENS
      ? reserve
      : undefined;
  const draftPick = useDraftPick(editor, provider, model, active, inputTokens, session, maxOutput);
  const comparison = draftPick.status === 'live' ? draftPick.comparison : null;
  const events = comparison?.events;
  const deadline = (key: 'move' | 'return' | 'retry' | 'rest') => {
    const next = events?.[key];
    const live = comparison?.runningEvents?.[key];
    const describe = (event: typeof next) =>
      event?.at && (event.at > now || key === 'move' || key === 'return')
        ? t(`quota_settings.event_${key}`, {
            count: event.count,
            when: event.at <= now ? t('quota_settings.next_turn') : retryWhen(event.at, now, locale),
          })
        : '';
    const before = describe(live);
    const after = describe(next);
    return [
      after,
      before && before !== after ? `${t('quota_settings.pick_running')} · ${before}` : '',
    ];
  };
  const draft = editor.history!.draft;
  const fields = editor.schema?.fields ?? {};
  const pick = draftPick.status === 'live' ? draftPick.pick : null;
  const signIns = (pick ?? (active.status === 'live' ? active.pick : null))?.references ?? [];
  const name: NameOfRow = (row, id = row?.authId ?? '') =>
    signIns.find((sign) => sign.id === id)?.label ||
    row?.label ||
    t('quota_settings.unknown_account');
  const timing = editor.verdict?.timing ?? null;
  const selected = snapshot?.providers[provider]?.credentials ?? [];
  const noFiveHour = selected.filter((c) => c.absent.includes('5h')).map((c) => c.label);
  const recovery = draft.recovery;

  const field = (path: string, notes: string[] = []) => (
    <NumberField
      key={path}
      path={path}
      id={fieldId(path)}
      label={t(fieldKey(path))}
      help={t(`${fieldKey(path)}_help`)}
      value={drafts.valueAt(draft, path)}
      field={fields[path]}
      off={fields[path]?.min === 0 ? t(`${fieldKey(path)}_off`) : ''}
      notes={notes}
      problems={problems.get(path) ?? []}
      maxRest={drafts.valueAt(draft, 'recovery.max_rest_minutes')}
      onChange={(value) => editor.change((policy) => drafts.setValue(policy, path, value))}
    />
  );

  return (
    <div className={styles.editor}>
      <section className={styles.card} aria-labelledby="settings-card-judge">
        <h2 className={styles.cardTitle} id="settings-card-judge">
          {t('quota_settings.card_judge')}
        </h2>
        {field('min_five_hour_left_percent', [
          noFiveHour.length > 0
            ? t('quota_settings.floor_no_five_hour', {
                count: noFiveHour.length,
                labels: noFiveHour.join(', '),
              })
            : '',
        ])}
        {field('switching.refill_soon_minutes')}
        {field('idle_poll_minutes', [
          timing
            ? t('quota_settings.poll_fresh', {
                stale: amount(t, timing.staleAfterMinutes, 'minutes', locale),
                idle: amount(t, timing.idlePauseMinutes, 'minutes', locale),
              })
            : '',
          events?.paused
            ? t('quota_settings.poll_paused')
            : events?.pollAt && events.pollAt > now
              ? t('quota_settings.poll_next', {
                  when: formatRelativeInstant(events.pollAt, now, locale),
                })
              : '',
        ])}
        {model && (
          <PickAnswer
            draftPick={draftPick}
            name={name}
            now={now}
            locale={locale}
          />
        )}
      </section>

      <section className={styles.card} aria-labelledby="settings-card-idle">
        <h2 className={styles.cardTitle} id="settings-card-idle">
          {t('quota_settings.card_idle')}
        </h2>
        {field('switching.move_after_idle_hours', deadline('move'))}
        {field('switching.return_after_idle_hours', deadline('return'))}
      </section>

      <section className={styles.card} aria-labelledby="settings-card-recovery">
        <h2 className={styles.cardTitle} id="settings-card-recovery">
          {t('quota_settings.card_recovery')}
        </h2>
        {field('recovery.retry_window_seconds', deadline('retry'))}
        {field('recovery.rest_window_minutes')}
        {field('recovery.first_rest_minutes')}
        {field('recovery.max_rest_minutes', deadline('rest'))}
        {events && events.restSessions > 0 && (
          <p className={styles.answerWhy}>
            {t('quota_settings.rest_sessions', { count: events.restSessions })}
          </p>
        )}
        {timing && (
          <p className={styles.answerWhy}>
            {t('quota_settings.rest_example', {
              first: recovery.first_rest_minutes,
              next: Math.min(recovery.max_rest_minutes, recovery.first_rest_minutes * 2),
              max: recovery.max_rest_minutes,
            })}
          </p>
        )}
      </section>

      <ContextCard
        editor={editor}
        snapshot={snapshot}
        provider={provider}
        model={model}
        choice={choice}
        options={options}
        onChoice={onChoice}
        problems={problems}
        noModel={noModel}
        draftPick={draftPick}
        check={check}
        checkBad={size !== null && inputTokens === undefined}
        onCheck={setCheck}
        output={output}
        outputBad={reserve !== null && maxOutput === undefined}
        onOutput={setOutput}
        field={fields.context_lengths}
      />
    </div>
  );
}

interface NumberFieldProps {
  path: string;
  id: string;
  label: string;
  help: string;
  value: unknown;
  field: QuotaPilotPolicyField | undefined;
  /** What 0 does, for a field that may be 0. */
  off: string;
  /** The field's effects now, as the plugin and the snapshot say them. */
  notes: string[];
  problems: QuotaPilotPolicyProblem[];
  maxRest: unknown;
  onChange: (value: drafts.FieldValue) => void;
  placeholder?: string;
}

/** The text a draft value shows in its field. */
const textOf = (value: unknown) => (value === null || value === undefined ? '' : String(value));

/**
 * One number of the draft: label, control and unit, its range and what 0 does, its effects and,
 * when the plugin turns it away, the problem in words, tied to the control as its description.
 */
export function NumberField({
  path,
  id,
  label,
  help,
  value,
  field,
  off,
  notes,
  problems,
  maxRest,
  onChange,
  placeholder,
}: NumberFieldProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  // What is typed, kept while it means the draft's value ("25." while typing 25.5); an undo or a
  // restore puts the draft's own value back.
  const [text, setText] = useState(textOf(value));
  useEffect(() => {
    setText((typed) => {
      const same = drafts.fromText(typed);
      return same === value || (same === null && (value === null || value === undefined))
        ? typed
        : textOf(value);
    });
  }, [value]);
  const errorId = `${id}-error`;
  const helpId = `${id}-help`;
  const invalid = problems.length > 0;
  const unit = field?.unit ?? '';
  return (
    <div className={styles.field} data-invalid={invalid || undefined}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <div className={styles.fieldControl}>
        <input
          id={id}
          className={styles.input}
          type="text"
          inputMode={field?.unit === 'percent' ? 'decimal' : 'numeric'}
          autoComplete="off"
          spellCheck={false}
          value={text}
          placeholder={placeholder}
          data-field={path}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${errorId} ${helpId}` : helpId}
          onChange={(event) => {
            setText(event.target.value);
            onChange(drafts.fromText(event.target.value));
          }}
        />
        {unit && (
          <span className={styles.unit}>
            {unit === 'percent'
              ? '%'
              : t(`quota_settings.unit_${unit}`, { count: typeof value === 'number' ? value : 0 })}
          </span>
        )}
      </div>
      {invalid && (
        <p className={styles.fieldError} id={errorId}>
          {problems
            .map((problem) => problemText(t, problem, value, field, { max: maxRest }, locale))
            .join(' ')}
        </p>
      )}
      <p className={styles.fieldHelp} id={helpId}>
        {value === 0 && off ? off : help}
      </p>
      {notes.filter(Boolean).map((note) => (
        <p key={note} className={styles.fieldNote}>
          {note}
        </p>
      ))}
    </div>
  );
}

/** A context limit's size and source, as one sentence. */
function sourceText(t: TFunction, limit: QuotaPilotContextLimit, model: string, locale?: string) {
  const tokens = limit.tokens.toLocaleString(locale);
  switch (limit.source) {
    case 'exact':
      return t('quota_settings.context_exact', { tokens, model });
    case 'normalized':
      return t('quota_settings.context_normalized', { tokens, key: limit.key });
    case 'family':
      return t('quota_settings.context_family', { tokens, key: limit.key });
  }
  return t('quota_settings.context_unknown');
}

/** What a conversation of the checked size needs against a limit, in words. */
function fitText(t: TFunction, limit: QuotaPilotContextLimit, need: number, locale?: string) {
  const n = (value: number) => value.toLocaleString(locale);
  if (limit.tokens === 0) return t('quota_settings.context_fit_unknown', { need: n(need) });
  if (need === limit.tokens) return t('quota_settings.context_boundary', { limit: n(need) });
  return need < limit.tokens
    ? t('quota_settings.context_fits', {
        need: n(need),
        left: n(limit.tokens - need),
        limit: n(limit.tokens),
      })
    : t('quota_settings.context_over', {
        need: n(need),
        over: n(need - limit.tokens),
        limit: n(limit.tokens),
      });
}

/** One model's context limit, its source, and what fits under it in the draft and now. */
function ContextCard({
  editor,
  snapshot,
  provider,
  model,
  choice,
  options,
  onChoice,
  problems,
  noModel,
  draftPick,
  check,
  checkBad,
  onCheck,
  output,
  outputBad,
  onOutput,
  field,
}: {
  editor: PolicyEditor;
  snapshot: QuotaPilotSnapshot | null;
  provider: string;
  model: string;
  choice: string;
  options: string[];
  onChoice: (choice: string) => void;
  problems: Map<string, QuotaPilotPolicyProblem[]>;
  noModel: string;
  draftPick: DraftPickState;
  check: string;
  checkBad: boolean;
  onCheck: (text: string) => void;
  output: string;
  outputBad: boolean;
  onOutput: (text: string) => void;
  field: QuotaPilotPolicyField | undefined;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const draft = editor.history!.draft;
  const context = draftPick.status === 'live' ? draftPick.context : null;
  const running = draftPick.status === 'live' ? draftPick.runningContext : null;
  const own = Object.prototype.hasOwnProperty.call(draft.context_lengths, model)
    ? (draft.context_lengths[model] as unknown)
    : null;
  const others = Object.keys(draft.context_lengths).filter((key) => key !== model);
  const shown = modelName(model);
  const routes = (snapshot?.providers[provider]?.fallbacks ?? [])
    .filter((fallback) => fallback.model === model)
    .reduce((sum, fallback) => sum + fallback.sessions, 0);
  const need = checkBad || outputBad ? null : context?.needTokens ?? null;
  const changed =
    running &&
    context &&
    (running.tokens !== context.tokens ||
      running.source !== context.source ||
      running.key !== context.key);
  const fallback = draftPick.status === 'live' ? draftPick.comparison?.fallback : null;
  const set = (key: string, value: drafts.FieldValue) =>
    editor.change((policy) => drafts.setContextLimit(policy, key, value));
  return (
    <section className={styles.card} aria-labelledby="settings-card-context">
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle} id="settings-card-context">
          {t('quota_settings.card_context')}
        </h2>
        {options.length > 0 && (
          <select
            className={styles.select}
            aria-label={t('quota_settings.context_model_label')}
            value={choice}
            onChange={(event) => onChoice(event.target.value)}
          >
            {options.map((option) => {
              const parsed = parseModelChoice(option)!;
              return (
                <option key={option} value={option}>
                  {`${getTypeLabel(t, parsed.provider)} · ${modelName(parsed.model)}`}
                </option>
              );
            })}
          </select>
        )}
      </div>
      {model ? (
        <>
          <NumberField
            path="context_lengths"
            id={fieldId('context_lengths')}
            label={t('quota_settings.context_label', { model: shown })}
            help={t('quota_settings.context_help')}
            value={own}
            field={field}
            off=""
            notes={[]}
            problems={problems.get(`context_lengths:${model}`) ?? []}
            maxRest={null}
            placeholder={t('quota_settings.context_placeholder')}
            onChange={(value) => set(model, value)}
          />
          {own !== null && (
            <button type="button" className={styles.link} onClick={() => set(model, null)}>
              {t('quota_settings.context_inherit')}
            </button>
          )}
          <div className={styles.answer}>
            {changed && <p className={styles.answerLabel}>{t('quota_settings.pick_draft')}</p>}
            <p className={styles.answerWhy}>
              {context
                ? sourceText(t, context, model, locale)
                : draftPick.status === 'loading'
                  ? t('quota_settings.context_wait')
                  : draftPick.status === 'unavailable' && draftPick.failure
                    ? t('quota_settings.pick_failed', { why: failureText(t, draftPick.failure) })
                    : t('quota_settings.context_invalid')}
            </p>
            {context && need !== null && (
              <p className={styles.answerWhy}>{fitText(t, context, need, locale)}</p>
            )}
            {fallback && (!changed || fallback.tokens !== running?.tokens) && (
              <p className={styles.muted}>
                {t('quota_settings.context_without', {
                  source: sourceText(t, fallback, model, locale),
                })}
              </p>
            )}
            {changed && (
              <>
                <p className={styles.answerLabel}>{t('quota_settings.pick_running')}</p>
                <p className={styles.answerWhy}>{sourceText(t, running, model, locale)}</p>
                {need !== null && (
                  <p className={styles.answerWhy}>{fitText(t, running, need, locale)}</p>
                )}
              </>
            )}
            {routes > 0 && (
              <p className={styles.muted}>
                {t('quota_settings.context_routes', { count: routes, model: shown })}
              </p>
            )}
          </div>
          <div className={styles.field} data-invalid={checkBad || undefined}>
            <label className={styles.fieldLabel} htmlFor="settings-context-check">
              {t('quota_settings.context_check_label')}
            </label>
            <div className={styles.fieldControl}>
              <input
                id="settings-context-check"
                className={styles.input}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={check}
                aria-invalid={checkBad || undefined}
                aria-describedby={
                  checkBad
                    ? 'settings-context-check-error settings-context-check-help'
                    : 'settings-context-check-help'
                }
                onChange={(event) => onCheck(event.target.value)}
              />
              <span className={styles.unit}>{t('quota_settings.unit_tokens')}</span>
            </div>
            {checkBad && (
              <p className={styles.fieldError} id="settings-context-check-error">
                {t('quota_settings.context_check_invalid', {
                  max: MAX_INPUT_TOKENS.toLocaleString(locale),
                })}
              </p>
            )}
            <p className={styles.fieldHelp} id="settings-context-check-help">
              {t('quota_settings.context_check_help')}
            </p>
          </div>
          <div className={styles.field} data-invalid={outputBad || undefined}>
            <label className={styles.fieldLabel} htmlFor="settings-output">
              {t('quota_settings.context_output')}
            </label>
            <div className={styles.fieldControl}>
              <input
                id="settings-output"
                className={styles.input}
                inputMode="numeric"
                placeholder="32000"
                value={output}
                aria-invalid={outputBad}
                aria-describedby={outputBad ? 'output-error' : undefined}
                onChange={(event) => onOutput(event.target.value)}
              />
              <span className={styles.unit}>{t('quota_settings.unit_tokens')}</span>
            </div>
            {outputBad && (
              <p className={styles.fieldError} id="output-error">
                {t('quota_settings.context_output_error', {
                  max: MAX_INPUT_TOKENS.toLocaleString(locale),
                })}
              </p>
            )}
          </div>
        </>
      ) : (
        <p className={styles.muted}>
          {sentences(locale, [t('quota_settings.context_no_models'), noModel])}
        </p>
      )}
      {others.length > 0 && (
        <div className={styles.others}>
          <p className={styles.answerLabel}>{t('quota_settings.context_others')}</p>
          <ul>
            {others.map((key) => {
              const limit = draft.context_lengths[key] as unknown;
              const bad = problems.get(`context_lengths:${key}`) ?? [];
              return (
                <li key={key}>
                  <span>
                    {t('quota_settings.context_other', {
                      model: key,
                      tokens:
                        typeof limit === 'number' ? limit.toLocaleString(locale) : textOf(limit),
                    })}
                  </span>
                  {bad.length > 0 && (
                    <span className={styles.fieldError}>
                      {bad
                        .map((problem) =>
                          problemText(t, problem, limit, field, { max: null }, locale)
                        )
                        .join(' ')}
                    </span>
                  )}
                  <button
                    type="button"
                    id={otherLimitId(key)}
                    className={styles.link}
                    aria-label={t('quota_settings.context_inherit_for', { model: key })}
                    onClick={() => set(key, null)}
                  >
                    {t('quota_settings.context_inherit')}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
