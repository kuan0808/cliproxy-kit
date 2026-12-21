/**
 * Settings' Local tools: setup examples for Claude Code, the agents' quota query, Codex and
 * Gemini, generated from choices made here for the reader to copy into a client on their own
 * machine. Nothing here is read from or sent to the proxy, no key or address is asked for, and
 * the policy draft holds none of it, so restoring its defaults leaves these choices as they are.
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getTypeLabel } from '@/utils/providers';
import {
  BAND_SETTINGS,
  bandValue,
  CACHE_TTLS,
  cacheTtlFragment,
  codexCommand,
  GEMINI_ENV,
  POOL_INSTALL,
  poolWindows,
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
  kinds: string[];
  choices: LocalChoices;
  onChange: (next: LocalChoices) => void;
  /** Opens Usage, where Gemini's requests through the proxy show. */
  onOpenUsage?: () => void;
}

export function LocalSection({ models, kinds, choices, onChange, onOpenUsage }: LocalProps) {
  const { t } = useTranslation();
  const set = (patch: Partial<LocalChoices>) => onChange({ ...choices, ...patch });
  const setPool = (patch: Partial<LocalChoices['pool']>) =>
    set({ pool: { ...choices.pool, ...patch } });
  const clients = {
    claude: 'Claude Code',
    pool: 'quota-pool',
    codex: 'Codex',
    gemini: 'Gemini',
  };
  const { validThread, validAccount, verify, command } = codexCommand(choices);
  const footer = choices.codex === 'codex_statusline';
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
      <h2 className={styles.cardTitle}>{t('quota_settings.local_intro')}</h2>
      <div className={styles.buttons} role="group" aria-label={t('quota_settings.local_intro')}>
        {(Object.keys(clients) as LocalChoices['client'][]).map((client) => (
          <button
            key={client}
            id={`client-${client}`}
            type="button"
            aria-pressed={choices.client === client}
            className={choices.client === client ? 'btn btn-primary' : 'btn btn-secondary'}
            onClick={() => set({ client })}
          >
            {clients[client]}
          </button>
        ))}
      </div>

      {choices.client === 'claude' && (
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
              </>
            ) : null}
            <p className={styles.fieldNote}>{t('quota_settings.local_cache_note')}</p>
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

          <p className={styles.fieldNote}>{t('quota_settings.local_route_direct')}</p>
        </section>
      )}

      {choices.client === 'pool' && (
        <section className={styles.card} aria-labelledby="local-card-pool">
          <h2 className={styles.cardTitle} id="local-card-pool">
            {t('quota_settings.local_pool')}
          </h2>
          <p className={styles.fieldNote}>
            {t('quota_settings.local_pool_install')}{' '}
            {t('quota_settings.local_pool_where')}
          </p>
          <CopyBlock id="local-pool-install" text={POOL_INSTALL} />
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
              !pool.ok && (pool.problem !== 'window_needs_model' || !choices.pool.window)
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
            options={poolWindows([...kinds, choices.pool.window]).map((window) => [
              window,
              ['', '5h', '30d'].includes(window)
                ? t(`quota_settings.local_pool_window_${window || 'week'}`)
                : window,
            ])}
            error={
              !pool.ok && choices.pool.window && pool.problem === 'window_needs_model'
                ? t('quota_settings.local_pool_window_needs_model')
                : ''
            }
            onPick={(window) => setPool({ window: window as PoolWindow })}
          >
            {pool.ok && <CopyBlock id="local-pool-command" text={pool.command} />}
            {pool.ok && (
              <p className={styles.fieldNote}>{t('quota_settings.local_pool_verify')}</p>
            )}
            <p className={styles.fieldNote}>
              {t(`quota_settings.local_pool_${choices.pool.window ? 'v2' : 'v1'}`)}
            </p>
          </ChoiceField>
          <p className={styles.fieldNote}>{t('quota_settings.local_pool_undo')}</p>
        </section>
      )}

      {choices.client === 'codex' && (
        <section className={styles.card} aria-labelledby="local-card-codex">
          <h2 className={styles.cardTitle} id="local-card-codex">
            Codex
          </h2>
          <ChoiceField
            id="local-codex"
            label={t('quota_settings.local_codex')}
            help={t('quota_settings.local_codex_help')}
            value={choices.codex}
            options={(['command', 'watch', 'switch', 'codex_statusline'] as const).map((how) => [
              how,
              t(`quota_settings.local_codex_${how}`),
            ])}
            onPick={(codex) => set({ codex: codex as CodexSurface })}
          >
            <p className={styles.fieldNote}>{t('quota_settings.local_codex_step_server')}</p>
            <CopyBlock
              id="local-codex-setup"
              text={footer ? './setup install --codex --link' : './setup install --link'}
            />
            <CopyBlock
              id="local-codex-check"
              text={'export PATH="$HOME/.local/bin:$PATH"\n./setup doctor'}
            />
            {footer && (
              <p className={styles.fieldNote}>{t('quota_settings.local_codex_step_pick')}</p>
            )}
            <TextField
              id="local-thread"
              label={t('quota_settings.local_codex_thread')}
              text={choices.thread}
              help={t('quota_settings.local_codex_route')}
              unit=""
              error={choices.thread && !validThread ? t('quota_settings.local_codex_invalid') : ''}
              onText={(thread) => set({ thread })}
            />
            {verify && <CopyBlock id="local-codex-read" text={verify} />}
            {choices.codex === 'switch' && (
              <TextField
                id="local-account"
                label={t('quota_settings.local_codex_account')}
                text={choices.account}
                help={t('quota_settings.local_codex_target')}
                unit=""
                error={choices.account && !validAccount ? t('quota_settings.local_codex_invalid') : ''}
                onText={(account) => set({ account })}
              />
            )}
            {command && <CopyBlock id="local-codex-action" text={command} />}
            {footer && (
              <>
                <p className={styles.fieldNote}>{t('quota_settings.local_codex_footer_undo')}</p>
                <CopyBlock id="local-codex-remove" text="./setup remove --codex" />
              </>
            )}
            {command && (
              <p className={styles.fieldNote}>
                {t(`quota_settings.local_codex_${choices.codex}_undo`)}
              </p>
            )}
            <p className={styles.fieldNote}>{t('quota_settings.local_codex_undo')}</p>
          </ChoiceField>
        </section>
      )}

      {choices.client === 'gemini' && (
        <section className={styles.card} aria-labelledby="local-card-gemini">
          <h2 className={styles.cardTitle} id="local-card-gemini">
            Gemini
          </h2>
          <h3 className={styles.localHead}>{t('quota_settings.local_gemini_cli_head')}</h3>
          <p className={styles.fieldNote}>{t('quota_settings.local_gemini_cli_env')}</p>
          <CopyBlock id="local-gemini-env" text={GEMINI_ENV} />
          <ol className={styles.localSteps}>
            <li>{t('quota_settings.local_gemini_cli_fill')}</li>
            <li>{t('quota_settings.local_gemini_cli_auth')}</li>
            <li>{t('quota_settings.local_gemini_cli_verify')}</li>
          </ol>
          <p className={styles.fieldNote}>{t('quota_settings.local_gemini_cli_undo')}</p>
          <p className={styles.fieldNote}>{t('quota_settings.local_gemini_other')}</p>
          {onOpenUsage && (
            <button
              type="button"
              id="local-gemini"
              className="btn btn-secondary"
              onClick={onOpenUsage}
            >
              {t('quota_settings.local_gemini_open')}
            </button>
          )}
        </section>
      )}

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
          inputMode={unit ? 'decimal' : 'text'}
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
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2500);
    return () => clearTimeout(timer);
  }, [copied]);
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
          {shown === 'copied' ? t('quota_settings.local_copied') : t('quota_settings.local_copy')}
        </button>
        {shown === 'selected' && (
          <span className={styles.muted} role="status">
            {t('quota_settings.local_selected')}
          </span>
        )}
      </div>
    </div>
  );
}
