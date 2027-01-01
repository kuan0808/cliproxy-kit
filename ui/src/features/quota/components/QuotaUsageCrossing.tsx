/**
 * Sessions that crossed providers: each one's legs in the order they ran, what was asked for and
 * what answered, its replies and tokens, then each serving provider's part of its own quota. Tokens
 * are one unit across providers; quota parts never are, so they stand apart, one per provider.
 */

import { useContext, type ReactNode } from 'react';
import { Navigation } from '../visit';
import type { UsagePeriod } from '../uiState';
import { Skeleton } from '@/components/ui/Skeleton';
import { useTranslation } from 'react-i18next';
import type { QuotaPilotUsage, QuotaPilotUsageLeg, ResolvedTheme } from '@/types';
import { allTokens, crossings, type CrossingProvider } from '../usageCrossing';
import {
  formatDayTime,
  formatShare,
  formatTime,
  formatTokens,
  modelName,
  projectLabel,
  providerTitle,
  sessionLabel,
} from '../usageFormat';
import { ProviderIcon } from './QuotaUsage';
import styles from './QuotaUsage.module.scss';

export function UsageCrossing({
  usage,
  loading,
  period,
  tab,
  search,
  controls,
  resolvedTheme,
  now,
}: {
  /** The report of every provider. */
  usage: QuotaPilotUsage;
  loading: boolean;
  period: UsagePeriod;
  /** `all` or the provider picked: its sessions show with every leg. */
  tab: string;
  search: string;
  /** Shown in the card's bar: the view's period. */
  controls?: ReactNode;
  resolvedTheme: ResolvedTheme;
  now: number;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const nav = useContext(Navigation);
  const list = loading ? [] : crossings(usage, tab, search);
  const today = new Date(now).toDateString();
  const when = (ms: number | null) =>
    ms === null
      ? ''
      : new Date(ms).toDateString() === today
        ? formatTime(ms, locale)
        : formatDayTime(ms, locale);

  const asked = (leg: QuotaPilotUsageLeg) => {
    const requested = !leg.requestedModel
      ? t('quota_usage.crossing_asked_unknown')
      : leg.requestedModel !== leg.model
        ? t('quota_usage.crossing_asked', { model: modelName(leg.requestedModel) })
        : '';
    const actor = leg.route === 'user' || leg.route === 'auto'
      ? t(`quota_usage.crossing_${leg.route}`)
      : '';
    return [requested, actor].filter(Boolean).join(' · ');
  };
  const quota = (p: CrossingProvider) =>
    p.used !== null
      ? t('quota_usage.day_used', { value: formatShare(p.used, locale) })
      : t(`quota_usage.crossing_${p.unknown}`);

  return (
    <div className={styles.tableBlock}>
      <div className={styles.tableBar}>
        <h3 className={styles.tableTitle}>
          {t('quota_usage.crossing_title')}
          {list.length > 0 && <span>{t('quota_usage.sessions', { count: list.length })}</span>}
        </h3>
        {controls && <div className={styles.tableControls}>{controls}</div>}
      </div>
      {loading ? (
        <Skeleton height={220} rounded={12} />
      ) : list.length === 0 ? (
        <p className={styles.crossingEmpty}>
          {tab === 'all'
            ? t('quota_usage.crossing_empty')
            : t('quota_usage.crossing_empty_provider', { provider: providerTitle(tab) })}
        </p>
      ) : (
        list.map(({ session, project, legs, providers }) => (
          <section key={session.id} className={styles.crossing} data-session={session.id}>
            <div className={styles.crossingHead}>
              {nav ? (
                <button
                  className={styles.sessionLink}
                  type="button"
                  aria-label={[sessionLabel(t, session.id, session.title), when(session.lastMs)].join(' · ')}
                  onClick={() => nav.open({
                    view: 'usage', kind: '7d', provider: 'all', session: session.id,
                    usagePeriod: period,
                  })}
                >
                  {sessionLabel(t, session.id, session.title)}
                </button>
              ) : <strong>{sessionLabel(t, session.id, session.title)}</strong>}
              <span>{projectLabel(t, project)}</span>
            </div>
            <ol className={styles.legs} aria-label={t('quota_usage.crossing_legs')}>
              {legs.map((leg, index) => (
                <li key={index} className={styles.leg}>
                  <span className={styles.legWhen}>{when(leg.firstMs)}</span>
                  <span className={styles.legWhat}>
                    <span className={styles.legModel}>
                      <ProviderIcon provider={leg.provider} resolvedTheme={resolvedTheme} />
                      <b>{modelName(leg.model) || providerTitle(leg.provider)}</b>
                    </span>
                    {asked(leg) && <small>{asked(leg)}</small>}
                  </span>
                  <span className={styles.legCount}>
                    {t('quota_usage.observed_attempts', { count: leg.attempts })} ·{' '}
                    {t('quota_usage.crossing_replies', { count: leg.attempts - leg.failed })}
                    {leg.failed > 0 && (
                      <small className={styles.legFailed}>
                        {t('quota_usage.crossing_failed', { count: leg.failed })}
                      </small>
                    )}
                  </span>
                  <span className={styles.legTokens}>
                    {t('quota_usage.crossing_tokens', {
                      value: formatTokens(allTokens(leg.tokens), locale),
                    })}
                  </span>
                </li>
              ))}
            </ol>
            <dl className={styles.crossingQuota}>
              {providers.map((p) => (
                <div key={p.provider}>
                  <dt>
                    {t('quota_usage.col_provider_quota', { provider: providerTitle(p.provider) })}
                  </dt>
                  <dd data-known={p.used !== null}>{quota(p)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))
      )}
    </div>
  );
}
