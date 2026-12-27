/**
 * The Ledger's likely pick: choose a model (and, if wanted, a session in use) and read which
 * account a request for it would get, why, against the account ranked after it, and what the
 * preview cannot know. Read-only: it words the plugin's codes and acts on none (docs/adr/0007).
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getTypeLabel } from '@/utils/providers';
import type { QuotaPilotSnapshot } from '@/types';
import { compareProviders } from '../ledgerModel';
import type { QuotaPilotPickState } from '../hooks/useQuotaPilotPick';
import { modelChoice, parseModelChoice, type LedgerPick } from '../pickModel';
import {
  headText,
  keepsLastResort,
  preflightText,
  sessionOption,
  sessionText,
  whyText,
  type NameOf,
  type NameOfRow,
} from '../pickText';
import { failureText, modelName } from '../usageFormat';
import styles from './QuotaPick.module.scss';

interface PickPanelProps {
  snapshot: QuotaPilotSnapshot;
  choice: string;
  onChoice: (choice: string) => void;
  session: string;
  onSession: (session: string) => void;
  state: QuotaPilotPickState;
  nameOf: NameOf;
  now: number;
  /** Opens Settings on the chosen model, Quota Pilot's own editor; the panel's link stays apart. */
  onOpenSettings?: () => void;
}

/**
 * The model and session to preview, and the likely pick. On a phone the words come first, then
 * the choices.
 */
export function PickPanel({
  snapshot,
  choice,
  onChoice,
  session,
  onSession,
  state,
  nameOf,
  now,
  onOpenSettings,
}: PickPanelProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const providers = Object.keys(snapshot.providers)
    .filter((provider) => snapshot.providers[provider].models.length > 0)
    .sort(compareProviders);
  // A choice the proxy no longer serves still shows, so the preview can say so.
  const chosen = parseModelChoice(choice);
  const listed = providers.some(
    (provider) =>
      chosen?.provider === provider && snapshot.providers[provider].models.includes(chosen.model)
  );
  if (providers.length === 0 && !chosen) return null;
  const sessions = chosen
    ? snapshot.sessions.filter((item) => item.provider === chosen.provider)
    : [];

  return (
    <section
      className={styles.panel}
      data-idle={state.status === 'idle' || undefined}
      aria-label={t('quota_ledger.pick_title')}
    >
      <div className={styles.summary} aria-live="polite">
        {state.status === 'live' ? (
          <PickSummary pick={state.pick} nameOf={nameOf} now={now} locale={locale} />
        ) : state.status === 'unavailable' ? (
          <p className={styles.failed}>
            {t('quota_ledger.pick_unavailable', { why: failureText(t, state.failure) })}
          </p>
        ) : state.status === 'loading' ? (
          <p className={styles.muted}>{t('quota_ledger.pick_loading')}</p>
        ) : (
          <p className={styles.muted}>{t('quota_ledger.pick_title')}</p>
        )}
        {state.status === 'live' && state.failure && (
          <p className={styles.failed} role="status">
            {t('quota_pilot.not_updated', { why: failureText(t, state.failure) })}
          </p>
        )}
      </div>
      <div className={styles.choices}>
        <select
          className={styles.select}
          name="pick-model"
          aria-label={t('quota_ledger.pick_model_label')}
          value={choice}
          onChange={(event) => {
            onChoice(event.target.value);
            onSession('');
          }}
        >
          <option value="">{t('quota_ledger.pick_model_none')}</option>
          {chosen && !listed && (
            <option
              value={choice}
            >{`${getTypeLabel(t, chosen.provider)} · ${modelName(chosen.model)}`}</option>
          )}
          {providers.map((provider) => (
            <optgroup key={provider} label={getTypeLabel(t, provider)}>
              {snapshot.providers[provider].models.map((model) => (
                <option key={model} value={modelChoice(provider, model)}>
                  {modelName(model)}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {chosen && sessions.length > 0 && (
          <select
            className={styles.select}
            name="pick-session"
            aria-label={t('quota_ledger.pick_session_label')}
            value={sessions.some((item) => item.id === session) ? session : ''}
            onChange={(event) => onSession(event.target.value)}
          >
            <option value="">{t('quota_ledger.pick_session_new')}</option>
            {sessions.map((item) => (
              <option key={item.id} value={item.id}>
                {sessionOption(t, item, sessions, nameOf, now, locale)}
              </option>
            ))}
          </select>
        )}
      </div>
      {state.status === 'live' && state.pick.references.length > 0 && (
        <References pick={state.pick} nameOf={nameOf} />
      )}
      {chosen && onOpenSettings && (
        <button type="button" className={styles.settingsLink} onClick={onOpenSettings}>
          {t('quota_ledger.pick_settings')}
        </button>
      )}
    </section>
  );
}

/** What a new session would get and why, the session's own facts, and what is not known. */
function PickSummary({
  pick,
  nameOf,
  now,
  locale,
}: {
  pick: LedgerPick;
  nameOf: NameOf;
  now: number;
  locale?: string;
}) {
  const { t } = useTranslation();
  const name: NameOfRow = (row, id = row?.authId ?? '') =>
    nameOf(id, row?.label || pick.rows.get(id)?.row.label || '');
  const model = modelName(pick.model);
  const { decision } = pick;
  const notice = preflightText(t, decision, now, locale);
  const showPick = !notice || keepsLastResort(decision.stop);
  const sessionNotice = pick.session ? preflightText(t, pick.session, now, locale) : '';
  const meets = pick.session ? sessionText(t, pick.session, pick, model, name, now, locale) : '';
  const note = pick.notes.find((code) => code !== 'offer_assumed') ?? pick.notes[0];
  const reason = !notice && decision.outcome === 'pick' ? whyText(t, pick, name, now, locale) : '';
  const why = [
    reason,
    ...pick.notes
      .filter((code) => code !== note && code !== 'offer_assumed')
      .map((code) => t(`quota_ledger.pick_note_${code}`)),
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      {notice && <p className={styles.notice}>{notice}</p>}
      {showPick && (
        <h2 className={styles.head}>{headText(t, pick, model, name, now, locale)}</h2>
      )}
      {decision.model !== pick.model && (
        <p className={styles.why}>
          {t('quota_settings.pick_model', { model: modelName(decision.model) })}
        </p>
      )}
      {decision.assumesNoPayer && <p className={styles.notes}>{t('quota_settings.pick_payer')}</p>}
      {why && (
        <details className={styles.why}>
          <summary>{t(reason ? 'quota_ledger.why' : 'quota_forecast.details')}</summary>
          {why}
        </details>
      )}
      {pick.orderUnknown > 0 && (
        <p className={styles.notice}>
          {t('quota_ledger.pick_order_unknown', { count: pick.orderUnknown })}
        </p>
      )}
      {pick.session && (
        <ul className={styles.facts}>
          {meets !== notice && <li>{meets}</li>}
          {sessionNotice && sessionNotice !== notice && sessionNotice !== meets && (
            <li className={styles.notice}>{sessionNotice}</li>
          )}
          {pick.session.bound && (
            <li>
              {pick.session.takeover
                ? t('quota_ledger.pick_takeover', {
                    bound: name(null, pick.session.bound),
                    account: name(null, pick.session.takeover),
                  })
                : t('quota_ledger.pick_takeover_none', { bound: name(null, pick.session.bound) })}
            </li>
          )}
        </ul>
      )}
      {note && <p className={styles.notes}>{t(`quota_ledger.pick_note_${note}`)}</p>}
    </>
  );
}

/** Each sign-in's full account reference, to copy into a settings file; management only. */
export function References({ pick, nameOf }: { pick: LedgerPick; nameOf: NameOf }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState('');
  return (
    <details className={styles.references}>
      <summary>{t('quota_ledger.pick_references')}</summary>
      <ul>
        {pick.references.map((item) => (
          <li key={item.id}>
            <span className={styles.refName}>{nameOf(item.id, item.label)}</span>
            {item.reference ? (
              <>
                <code className={styles.refCode}>{item.reference}</code>
                <button
                  type="button"
                  className={styles.copy}
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(item.reference)
                      .then(() => setCopied(item.id))
                      .catch(() => setCopied(''))
                  }
                >
                  {copied === item.id ? t('quota_ledger.pick_copied') : t('quota_ledger.pick_copy')}
                </button>
              </>
            ) : (
              <span className={styles.muted}>{t('quota_ledger.pick_reference_none')}</span>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
