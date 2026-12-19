/**
 * Settings' Local tools: setup examples for Claude Code, the agents' quota query, Codex and
 * Gemini, generated from choices made here for the reader to copy into a client on their own
 * machine. Nothing here is read from or sent to the proxy, no key or address is asked for, and
 * the policy draft holds none of it, so restoring its defaults leaves these choices as they are.
 */

import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getTypeLabel } from '@/utils/providers';
import {
  BAND_SETTINGS,
  bandValue,
  CACHE_TTLS,
  cacheTtlFragment,
  CODEX_FOOTER_REMOVE,
  CODEX_FOOTER_SETUP,
  CODEX_READ,
  CODEX_SWITCH,
  GEMINI_ENV,
  POOL_WINDOWS,
  poolCommand,
  type BandSetting,
  type CacheTtl,
  type CodexSurface,
  type HandoffPrompt,
  type LocalChoices,
  type PoolWindow,
} from '../localExamples';
import { modelName } from '../usageFormat';
import styles from './QuotaSettings.module.scss';

interface LocalProps {
  /** Every model the providers registered, for the agents' query. */
  models: { provider: string; models: string[] }[];
  choices: LocalChoices;
  onChange: (next: LocalChoices) => void;
  /** Opens Usage, where Gemini's requests through the proxy show. */
  onOpenUsage: () => void;
}

export function LocalSection({ models, choices, onChange, onOpenUsage }: LocalProps) {
  const { t } = useTranslation();
  const set = (patch: Partial<LocalChoices>) => onChange({ ...choices, ...patch });
  const setPool = (patch: Partial<LocalChoices['pool']>) =>
    set({ pool: { ...choices.pool, ...patch } });
  const fragment = cacheTtlFragment(choices.cacheTtl);
  const pool = poolCommand(choices.pool);
  const step = (key: BandSetting) => {
    const value = bandValue(key, choices[key]);
    return value === null
      ? t('quota_settings.local_step_fix', { title: BAND_SETTINGS[key].title })
      : t('quota_settings.local_step_set', { title: BAND_SETTINGS[key].title, value });
  };

  return (
    <div className={styles.editor}>
      <p className={styles.muted}>{t('quota_settings.local_intro')}</p>

      <section className={styles.card} aria-labelledby="local-card-claude">
        <h2 className={styles.cardTitle} id="local-card-claude">
          Claude Code
        </h2>
        <BandField
          name="handoffAt"
          label={t('quota_settings.local_handoff')}
          help={t('quota_settings.local_handoff_help')}
          unit="%"
          text={choices.handoffAt}
          onText={(handoffAt) => set({ handoffAt })}
        />
        <BandField
          name="confirmColdAbove"
          label={t('quota_settings.local_confirm')}
          help={t('quota_settings.local_confirm_help')}
          unit={t('quota_settings.unit_tokens')}
          text={choices.confirmColdAbove}
          onText={(confirmColdAbove) => set({ confirmColdAbove })}
        />
        <div className={styles.answer}>
          <p className={styles.answerHead}>{t('quota_settings.local_config_head')}</p>
          <ol className={styles.localSteps}>
            <li>{step('handoffAt')}</li>
            <li>{step('confirmColdAbove')}</li>
          </ol>
          <p className={styles.answerWhy}>{t('quota_settings.local_config_where')}</p>
          <p className={styles.answerWhy}>
            {t('quota_settings.local_config_undo', {
              handoff: BAND_SETTINGS.handoffAt.defaultValue,
              confirm: BAND_SETTINGS.confirmColdAbove.defaultValue,
            })}
          </p>
        </div>

        <ChoiceField
          id="local-cacheTtl"
          label={t('quota_settings.local_cache')}
          help={t('quota_settings.local_cache_help')}
          value={choices.cacheTtl}
          options={CACHE_TTLS.map((ttl) => [ttl, t(`quota_settings.local_cache_${ttl}`)])}
          onPick={(cacheTtl) => set({ cacheTtl: cacheTtl as CacheTtl })}
        >
          {fragment ? (
            <>
              <p className={styles.fieldNote}>{t('quota_settings.local_cache_merge')}</p>
              <CopyBlock id="local-cache-json" text={fragment} />
              <p className={styles.fieldNote}>{t('quota_settings.local_cache_note')}</p>
            </>
          ) : (
            <p className={styles.fieldNote}>{t('quota_settings.local_cache_none')}</p>
          )}
        </ChoiceField>

        <ChoiceField
          id="local-handoffPrompt"
          label={t('quota_settings.local_prompt')}
          help={t('quota_settings.local_prompt_help')}
          value={choices.handoffPrompt}
          options={(['built_in', 'local_file'] as const).map((how) => [
            how,
            t(`quota_settings.local_prompt_${how}`),
          ])}
          onPick={(handoffPrompt) => set({ handoffPrompt: handoffPrompt as HandoffPrompt })}
        >
          <p className={styles.fieldNote}>
            {t(`quota_settings.local_prompt_${choices.handoffPrompt}_note`)}
          </p>
        </ChoiceField>

        <h3 className={styles.localHead}>{t('quota_settings.local_route_head')}</h3>
        <p className={styles.fieldNote}>{t('quota_settings.local_route_proxied')}</p>
        <p className={styles.fieldNote}>{t('quota_settings.local_route_direct')}</p>
        <p className={styles.fieldNote}>{t('quota_settings.local_route_undo')}</p>
      </section>

      <section className={styles.card} aria-labelledby="local-card-pool">
        <h2 className={styles.cardTitle} id="local-card-pool">
          {t('quota_settings.local_pool')}
        </h2>
        <fieldset className={styles.localModels} id="local-pool-models">
          <legend className={styles.fieldLabel}>{t('quota_settings.local_pool_models')}</legend>
          <p className={styles.fieldHelp}>{t('quota_settings.local_pool_models_help')}</p>
          {models.length === 0 ? (
            <p className={styles.fieldNote}>{t('quota_settings.why_no_models')}</p>
          ) : (
            models.map((group) => (
              <div key={group.provider} className={styles.localModelGroup}>
                <span className={styles.fieldNote}>{getTypeLabel(t, group.provider)}</span>
                {group.models.map((model) => (
                  <label key={model} className={styles.localModel}>
                    <input
                      type="checkbox"
                      checked={choices.pool.models.includes(model)}
                      onChange={(event) =>
                        setPool({
                          models: event.target.checked
                            ? [...choices.pool.models, model]
                            : choices.pool.models.filter((m) => m !== model),
                        })
                      }
                    />
                    <span title={model}>{modelName(model)}</span>
                  </label>
                ))}
              </div>
            ))
          )}
        </fieldset>
        <TextField
          id="local-pool-floor"
          label={t('quota_settings.local_pool_floor')}
          help={t('quota_settings.local_pool_floor_help')}
          unit="%"
          text={choices.pool.floor}
          error={
            !pool.ok && pool.problem !== 'window_needs_model'
              ? t(`quota_settings.local_pool_${pool.problem}`)
              : ''
          }
          onText={(floor) => setPool({ floor })}
        />
        <ChoiceField
          id="local-pool-window"
          label={t('quota_settings.local_pool_window')}
          help={t('quota_settings.local_pool_window_help')}
          value={choices.pool.window}
          options={POOL_WINDOWS.map((window) => [
            window,
            t(`quota_settings.local_pool_window_${window || 'week'}`),
          ])}
          error={
            !pool.ok && pool.problem === 'window_needs_model'
              ? t('quota_settings.local_pool_window_needs_model')
              : ''
          }
          onPick={(window) => setPool({ window: window as PoolWindow })}
        >
          {pool.ok && <CopyBlock id="local-pool-command" text={pool.example} />}
          <p className={styles.fieldNote}>{t('quota_settings.local_pool_where')}</p>
          <p className={styles.fieldNote}>
            {t(`quota_settings.local_pool_${choices.pool.window ? 'v2' : 'v1'}`)}
          </p>
        </ChoiceField>
      </section>

      <section className={styles.card} aria-labelledby="local-card-codex">
        <h2 className={styles.cardTitle} id="local-card-codex">
          Codex
        </h2>
        <ChoiceField
          id="local-codex"
          label={t('quota_settings.local_codex')}
          help={t('quota_settings.local_codex_help')}
          value={choices.codex}
          options={(['command', 'codex_statusline'] as const).map((how) => [
            how,
            t(`quota_settings.local_codex_${how}`),
          ])}
          onPick={(codex) => set({ codex: codex as CodexSurface })}
        >
          {choices.codex === 'codex_statusline' && (
            <>
              <ol className={styles.localSteps}>
                <li>
                  {t('quota_settings.local_codex_step_server')}
                  <CopyBlock id="local-codex-setup" text={CODEX_FOOTER_SETUP} />
                </li>
                <li>{t('quota_settings.local_codex_step_experimental')}</li>
                <li>{t('quota_settings.local_codex_step_restart')}</li>
                <li>{t('quota_settings.local_codex_step_pick')}</li>
              </ol>
              <p className={styles.fieldNote}>{t('quota_settings.local_codex_footer_undo')}</p>
              <CopyBlock id="local-codex-remove" text={CODEX_FOOTER_REMOVE} />
            </>
          )}
          <p className={styles.fieldNote}>{t('quota_settings.local_codex_read')}</p>
          <CopyBlock id="local-codex-read" text={CODEX_READ} />
          <p className={styles.fieldNote}>{t('quota_settings.local_codex_switch')}</p>
          <CopyBlock id="local-codex-switch" text={CODEX_SWITCH} />
          <p className={styles.fieldNote}>{t('quota_settings.local_codex_route')}</p>
        </ChoiceField>
      </section>

      <section className={styles.card} aria-labelledby="local-card-gemini">
        <h2 className={styles.cardTitle} id="local-card-gemini">
          Gemini
        </h2>
        {/* Three parts that never depend on each other: Gemini CLI's own setup through the proxy,
            the other ways in, said plainly, and the read-only status beside the extension. */}
        <h3 className={styles.localHead}>{t('quota_settings.local_gemini_cli_head')}</h3>
        <p className={styles.fieldNote}>{t('quota_settings.local_gemini_cli_env')}</p>
        <CopyBlock id="local-gemini-env" text={GEMINI_ENV} />
        <ol className={styles.localSteps}>
          <li>{t('quota_settings.local_gemini_cli_fill')}</li>
          <li>{t('quota_settings.local_gemini_cli_auth')}</li>
        </ol>
        <p className={styles.fieldNote}>{t('quota_settings.local_gemini_cli_file')}</p>
        <p className={styles.fieldNote}>{t('quota_settings.local_gemini_cli_undo')}</p>

        <h3 className={styles.localHead}>{t('quota_settings.local_gemini_other_head')}</h3>
        <ul className={styles.localSteps} id="local-gemini-unsupported">
          <li>{t('quota_settings.local_gemini_google_login')}</li>
          <li>{t('quota_settings.local_gemini_vertex')}</li>
          <li>{t('quota_settings.local_gemini_clients')}</li>
        </ul>

        <h3 className={styles.localHead}>{t('quota_settings.local_gemini_status_head')}</h3>
        <p className={styles.fieldNote}>{t('quota_settings.local_gemini_usage')}</p>
        <p className={styles.fieldNote}>{t('quota_settings.local_gemini_session')}</p>
        <div className={styles.buttons}>
          <button
            type="button"
            id="local-gemini"
            className="btn btn-secondary btn-sm"
            onClick={onOpenUsage}
          >
            {t('quota_settings.local_gemini_open')}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled
            aria-describedby="local-gemini-why"
          >
            {t('quota_settings.local_gemini_extension')}
          </button>
        </div>
        <p className={styles.fieldNote} id="local-gemini-why">
          {t('quota_settings.local_gemini_why')}
        </p>
      </section>

      <p className={styles.muted}>{t('quota_settings.local_own')}</p>
    </div>
  );
}

/** One of the band's two numbers: what is typed stays, and the steps say when it cannot be used. */
function BandField({
  name,
  label,
  help,
  unit,
  text,
  onText,
}: {
  name: BandSetting;
  label: string;
  help: string;
  unit: string;
  text: string;
  onText: (text: string) => void;
}) {
  const { t } = useTranslation();
  const bad = bandValue(name, text) === null;
  return (
    <TextField
      id={`local-${name}`}
      label={label}
      help={help}
      unit={unit}
      text={text}
      error={bad ? t('quota_settings.local_band_range', { max: BAND_SETTINGS[name].max }) : ''}
      onText={onText}
    />
  );
}

/** A typed field in the Settings style, its problem said at the field. */
function TextField({
  id,
  label,
  help,
  unit,
  text,
  error,
  onText,
}: {
  id: string;
  label: string;
  help: string;
  unit: string;
  text: string;
  error: string;
  onText: (text: string) => void;
}) {
  return (
    <div className={styles.field} data-invalid={error ? true : undefined}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <div className={styles.fieldControl}>
        <input
          id={id}
          className={styles.input}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={text}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error ${id}-help` : `${id}-help`}
          onChange={(event) => onText(event.target.value)}
        />
        <span className={styles.unit}>{unit}</span>
      </div>
      {error && (
        <p className={styles.fieldError} id={`${id}-error`}>
          {error}
        </p>
      )}
      <p className={styles.fieldHelp} id={`${id}-help`}>
        {help}
      </p>
    </div>
  );
}

/** A choice in the Settings style, its words on the left and the select on the right. */
function ChoiceField({
  id,
  label,
  help,
  value,
  options,
  error = '',
  onPick,
  children,
}: {
  id: string;
  label: string;
  help: string;
  value: string;
  options: [string, string][];
  error?: string;
  onPick: (value: string) => void;
  /** What the choice gives, under its help and across the whole row. */
  children?: ReactNode;
}) {
  return (
    <div className={styles.field} data-invalid={error ? true : undefined}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <div className={styles.fieldControl}>
        <select
          id={id}
          className={styles.smallSelect}
          value={value}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error ${id}-help` : `${id}-help`}
          onChange={(event) => onPick(event.target.value)}
        >
          {options.map(([option, words]) => (
            <option key={option} value={option}>
              {words}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className={styles.fieldError} id={`${id}-error`}>
          {error}
        </p>
      )}
      <p className={styles.fieldHelp} id={`${id}-help`}>
        {help}
      </p>
      {children && <div className={styles.fieldMore}>{children}</div>}
    </div>
  );
}

/** Text to copy: Copy puts it on the clipboard, or selects it where the page has no clipboard. */
function CopyBlock({ id, text }: { id: string; text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<{ text: string; how: 'copied' | 'selected' } | null>(null);
  const shown = copied?.text === text ? copied.how : '';
  const block = useRef<HTMLPreElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied({ text, how: 'copied' });
    } catch {
      // No clipboard on an http page from another machine: select it for the system's copy.
      const selection = window.getSelection();
      if (block.current && selection) {
        selection.selectAllChildren(block.current);
        setCopied({ text, how: 'selected' });
      }
    }
  };
  return (
    <div className={styles.localCopy}>
      <pre ref={block} id={id} className={styles.yaml} tabIndex={0}>
        {text}
      </pre>
      <div className={styles.buttons}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          aria-describedby={id}
          onClick={() => void copy()}
        >
          {shown === 'copied' ? t('quota_settings.export_copied') : t('quota_settings.export_copy')}
        </button>
        {shown === 'selected' && (
          <span className={styles.muted} role="status">
            {t('quota_settings.export_selected')}
          </span>
        )}
      </div>
    </div>
  );
}
