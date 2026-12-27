/**
 * Quota Ledger view: one card per provider. Its windows are the columns, named once; the first row
 * is the provider's pool in each window, then one row per account in routing order, read from the
 * quota-pilot snapshot. With a model chosen, the likely pick heads the page and that provider's
 * rows follow the pick's order, each with why it ranks there, and a Claude account's extra usage
 * reading as a line of its own.
 *
 * All maths lives in ledgerModel.ts and pickModel.ts; this file is layout only.
 */

import { ScopeLink } from './ScopeLink';
import { Navigation, useVisitState } from '../visit';
import type { TFunction } from 'i18next';
import { bumpUsageVersion } from '../usageRefresh';
import { useContext, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/Skeleton';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { useNow } from '@/hooks/useNow';
import { openPanelRoute, openPluginsPage } from '@/host';
import type { ResolvedTheme } from '@/types';
import { formatRelativeInstant } from '@/utils/time/relativeTime';
import { SECOND_CLOCK } from '@/utils/time/sharedClock';
import {
  getAuthFileIcon,
  getThemeSurfaceIconBackground,
  getTypeLabel,
  isThemeSurfaceIconProvider,
} from '@/utils/providers';
import { levelOf, type QuotaTabId } from '../constants';
import {
  accountRows,
  buildLedger,
  inUse,
  maskFileName,
  reasonKey,
  type LedgerGroup,
  type LedgerPool,
  type LedgerRow,
  type LedgerWindow,
  observedQuota,
  usedOfShown,
} from '../ledgerModel';
import type { QuotaPilotSnapshotState } from '../hooks/useQuotaPilotSnapshot';
import { useQuotaPilotTimeline, useQuotaPilotUsage } from '../hooks/useQuotaPilotUsage';
import {
  useClaudeModelCooling,
  useQuotaPilotPick,
  type QuotaPilotPickState,
} from '../hooks/useQuotaPilotPick';
import {
  extraUsageKind,
  inPickOrder,
  previewedSession,
  standingOf,
  withinClaude,
  type LedgerPick,
  type PickRow,
} from '../pickModel';
import type { QuotaPilotExtraUsage, QuotaPilotObserved, QuotaPilotSnapshot } from '@/types';
import {
  choiceText,
  fallbackSource,
  rankParts,
  rankTone,
  retryWhen,
  updatedText,
} from '../pickText';
import { PickPanel } from './QuotaPick';
import { lastingOf, type Lasting } from '../timelineModel';
import {
  failureText,
  formatDayTime,
  kindLabel,
  modelName,
  resetsText,
  spentWindowReason,
} from '../usageFormat';
import { DAY_MS } from '../timelineModel';
import { readQuotaUiState, writeQuotaUiState } from '../uiState';
import styles from './QuotaLedger.module.scss';

const SKELETON_ROW_COUNT = 4;

// The ledger reads as used, as the band and the usage view do: a meter fills as quota goes, and
// its colour still warns as what is left runs low.
const usedOf = (remaining: number) => 100 - remaining;

export interface QuotaLedgerProps {
  onClearSearch?: () => void;
  snapshot: QuotaPilotSnapshotState;
  tab: QuotaTabId;
  search: string;
  resolvedTheme: ResolvedTheme;
  /** Opens the Forecast view on a window (`7d`, `7d_fable`), from a pool's "runs out" line. */
  onOpenForecast?: (kind: string, provider?: string) => void;
  /** Opens Settings, on a model (`provider|model`) when one is chosen, else ''. */
  onOpenSettings?: (choice: string, permissions?: boolean) => void;
  /** Settings holds an unsaved draft, so leaving for Plugin settings asks first. */
  draftDirty?: boolean;
  /** Opens the Usage view on a provider whose quota is not read. */
  onOpenUsage?: (provider: string) => void;
}

/** Google products with enabled sign-ins in this tab. */
function observedShown(
  snapshot: QuotaPilotSnapshot | null,
  tab: QuotaTabId,
  label: (provider: string) => string
): [string, QuotaPilotObserved][] {
  return Object.entries(snapshot?.observed ?? {})
    .filter(([provider, o]) => o.accounts > 0 && (tab === 'all' || tab === provider))
    .sort(([a], [b]) => label(a).localeCompare(label(b)));
}

export function QuotaLedger(props: QuotaLedgerProps) {
  const [showEmails, setShowEmails] = useState(() => readQuotaUiState()?.showEmails ?? false);
  // The model and session are not kept in the browser: they are chosen again each time.
  const [choice, setChoice] = useVisitState('choice', '');
  const [chosenSession, setSession] = useVisitState('session', '');
  const timeline = useQuotaPilotTimeline('7d');
  const live = props.snapshot.status === 'live' ? props.snapshot.snapshot : null;
  // Attempts through this proxy in the last 7 days.
  const observed = useQuotaPilotUsage(live && Object.keys(live.observed).length ? 'all' : '', '7d');
  const session = previewedSession(live?.sessions ?? [], choice, chosenSession);
  const pick = useQuotaPilotPick(choice, session, live?.generatedAtMs ?? null);
  const cooling = useClaudeModelCooling(
    Object.entries(live?.config.fallbackMap ?? {}).some(([from, steps]) =>
      steps.some((step) => withinClaude(from, step.provider))
    ),
    live?.generatedAtMs ?? null
  );
  return (
    <QuotaLedgerView
      {...props}
      lasting={lastingOf(timeline.status === 'ready' ? timeline.timeline : timeline.latest)}
      showEmails={showEmails}
      onShowEmailsChange={(value) => {
        setShowEmails(value);
        writeQuotaUiState({ showEmails: value });
      }}
      choice={choice}
      onChoice={setChoice}
      session={session}
      onSession={setSession}
      pick={pick}
      cooling={cooling}
      observedSeen={
        observed.status === 'ready' && !observed.failure ? seenOf(observed.usage.attempts.paths) : null
      }
    />
  );
}

export interface QuotaLedgerViewProps extends QuotaLedgerProps {
  /** By provider, then window kind: when its pool runs out at the last 24 hours' pace. */
  lasting?: Record<string, Record<string, Lasting>>;
  showEmails: boolean;
  onShowEmailsChange: (value: boolean) => void;
  /** Injectable for tests and screenshots; defaults to the real clock. */
  now?: number;
  /** The model whose likely pick heads the page, `provider|model`, '' for none. */
  choice?: string;
  onChoice?: (choice: string) => void;
  /** A session in use whose next request the pick is for, '' for a new session. */
  session?: string;
  onSession?: (session: string) => void;
  pick?: QuotaPilotPickState;
  /** The proxy's model-level cooling for Claude, when a rule needs it; null when not read. */
  cooling?: boolean | 'unknown' | null;
  /** By provider, the attempts the proxy sent over the last 7 days; null when not read. */
  observedSeen?: Record<string, Seen> | null;
}

interface Seen {
  attempts: number;
  failed: number;
}

const seenOf = (paths: { provider: string; attempts: number; failed: number }[]) =>
  paths.reduce<Record<string, Seen>>((out, path) => {
    const seen = (out[path.provider] ??= { attempts: 0, failed: 0 });
    seen.attempts += path.attempts;
    seen.failed += path.failed;
    return out;
  }, {});

/** How a row names its account: its label, or its email when emails are shown. */
type IdentityOf = (row: Pick<LedgerRow, 'fileName' | 'email' | 'label'>) => {
  name: string;
  /** The auth file, for the tooltip: masked unless emails are shown; '' when nothing is left. */
  file: string;
  /** How another row names this sign-in: its file while emails are shown, else its label. */
  ref: string;
};

export function QuotaLedgerView({
  tab,
  onClearSearch,
  search,
  resolvedTheme,
  snapshot,
  showEmails,
  onShowEmailsChange,
  lasting,
  onOpenForecast,
  onOpenSettings,
  draftDirty = false,
  now: nowProp,
  choice = '',
  onChoice = () => {},
  session = '',
  onSession = () => {},
  pick: pickState = { status: 'idle' },
  cooling = null,
  onOpenUsage,
  observedSeen = null,
}: QuotaLedgerViewProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const live = snapshot.status === 'live' ? snapshot.snapshot : null;
  const tick = useNow(nowProp === undefined, SECOND_CLOCK);
  // A refresh can arrive between ticks. Its readings are already in force.
  const now = nowProp ?? Math.max(tick, live?.generatedAtMs ?? 0);
  const ledger = useMemo(
    () => (live ? buildLedger(live, tab, search, now) : { kinds: [], groups: [] }),
    [live, tab, search, now]
  );
  const identityOf: IdentityOf = (row) => {
    if (showEmails) {
      return { name: row.email || row.fileName, file: row.fileName, ref: row.fileName };
    }
    const masked = maskFileName(row.fileName, row.email);
    return { name: row.label, file: masked === '•••' ? '' : masked, ref: row.label };
  };
  const orders = live && ledger.groups.length ? Object.entries(live.config.fallbackMap) : [];
  const needle = search.trim().toLowerCase();
  const observed = observedShown(live, tab, (p) => getTypeLabel(t, p)).filter(
    ([provider]) => !needle || getTypeLabel(t, provider).toLowerCase().includes(needle)
  );
  const listed = ledger.groups.length > 0 || observed.length > 0;
  const lastError = live?.lastError && (
    <p className={styles.lastError} role="status">
      {t('quota_ledger.last_error')}
      {live.lastErrorAtMs && ' · ' + formatDayTime(live.lastErrorAtMs, locale)}
    </p>
  );
  const pick = pickState.status === 'live' ? pickState.pick : null;
  // An account the pick names, as its row names it, else by the plugin's masked label.
  const nameOf = (id: string, label: string) => {
    const cred =
      live && pick ? live.providers[pick.provider]?.credentials.find((c) => c.id === id) : null;
    return cred
      ? identityOf({ fileName: cred.id, email: cred.email, label: cred.label || label }).name
      : label || '•••';
  };

  return (
    <section className={styles.ledger} aria-label={t('quota_ledger.title')}>
      {snapshot.status === 'live' && snapshot.failure && (
        <p className={styles.notUpdated} role="status">
          {t('quota_pilot.not_updated', { why: failureText(t, snapshot.failure) })}
        </p>
      )}
      {/* A Google product's tab has no pick to preview: the proxy picks its sign-ins. */}
      {live && !live.observed[tab] && ledger.groups.length > 0 && (
        <PickPanel
          snapshot={live}
          choice={choice}
          onChoice={onChoice}
          session={session}
          onSession={onSession}
          state={pickState}
          nameOf={nameOf}
          now={now}
          onOpenSettings={onOpenSettings && (() => onOpenSettings(choice))}
        />
      )}

      {snapshot.status === 'loading' ? (
        <div className={styles.skeleton} aria-hidden="true">
          {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
            <Skeleton key={index} height={index === 0 ? 150 : 64} rounded={12} />
          ))}
        </div>
      ) : !live ? (
        <EmptyState
          title={snapshot.status === 'unavailable' ? failureText(t, snapshot.failure) : ''}
          action={
            <button type="button" className="btn btn-secondary" onClick={bumpUsageVersion}>
              {t('quota_settings.retry')}
            </button>
          }
        />
      ) : !listed ? (
        <EmptyState
          action={
            <button
              type="button"
              className="btn btn-secondary"
              onClick={search ? onClearSearch : () => {
                if (!draftDirty || window.confirm(t('quota_settings.leave_confirm')))
                  openPanelRoute('/oauth');
              }}
            >
              {t(search ? 'quota_management.search_clear' : 'quota_ledger.connect')}
            </button>
          }
          title={t('quota_ledger.empty_title')}
          description={t(
            !search.trim()
              ? 'quota_ledger.empty_none_desc'
              : 'quota_ledger.empty_live_desc'
          )}
        />
      ) : (
        ledger.groups.map((group) => (
          <ProviderCard
            key={group.provider}
            pick={pick?.provider === group.provider ? pick : null}
            group={group}
            kinds={ledger.kinds.filter((kind) => kind in group.pools)}
            now={now}
            locale={locale}
            resolvedTheme={resolvedTheme}
            identityOf={identityOf}
            lasting={lasting?.[group.provider]}
            onChooseAccounts={onOpenSettings && (() => onOpenSettings(''))}
            onOpenForecast={onOpenForecast && ((kind) => onOpenForecast(kind, group.provider))}
          />
        ))
      )}
      {observed.length > 0 && (
        <section className={styles.card}>
          <h2 className={styles.googleTitle}>{t('quota_ledger.observed_period')}</h2>
          {(['readings', 'unsupported', 'none'] as const).map((shows) => {
            const rows = observed.filter(([, o]) => observedQuota(o) === shows);
            if (!rows.length) return null;
            return (
              <div key={shows}>
                {shows === 'unsupported' && (
                  <p className={styles.groupNote}>
                    {t('quota_ledger.observed_usage_only_unsupported', {
                      count: rows.reduce((n, [, o]) => n + o.quota.length, 0),
                    })}
                  </p>
                )}
                {shows === 'none' && (
                  <p className={styles.groupNote}>{t('quota_ledger.observed_usage_only')}</p>
                )}
                {rows.map(([provider, o]) => (
                  <ObservedRow
                    key={provider}
                    provider={provider}
                    observed={o}
                    now={now}
                    seen={
                      observedSeen ? (observedSeen[provider] ?? { attempts: 0, failed: 0 }) : null
                    }
                    resolvedTheme={resolvedTheme}
                    onOpenUsage={onOpenUsage}
                  />
                ))}
              </div>
            );
          })}
        </section>
      )}

      {live && !listed && lastError}
      {live && listed && (
        <footer className={styles.foot}>
          {lastError}
          {orders.map(([from, steps]) => (
            <span key={from} className={styles.footOrder}>
              <span>{t('quota_ledger.fallback_order', { source: fallbackSource(t, from) })}</span>
              {steps.map(({ provider, model, stop, offer, after }, index) => {
                const step =
                  offer === 'used_up'
                    ? 'fallback_step_used_up'
                    : offer === 'offered'
                      ? 'fallback_step_ask'
                      : 'fallback_step';
                const reason =
                  stop === 'unserved' || stop === 'unchecked' ? `target_${stop}` : stop;
                const note = after
                  ? t('quota_settings.step_after', { n: after })
                  : stop
                    ? t(`quota_settings.reason_${reason}`, {
                        defaultValue: t('quota_settings.step_inactive'),
                      })
                    : offer || !withinClaude(from, provider) || cooling === true || cooling === null
                      ? ''
                      : cooling === false
                        ? t('quota_ledger.fallback_cooling_off')
                        : t('quota_ledger.fallback_cooling_unchecked');
                return (
                  <span key={index}>
                    {t(`quota_ledger.${step}`, {
                      n: index + 1,
                      model: modelName(model),
                      provider: getTypeLabel(t, provider),
                    })}
                    {note && ` · ${note}`}
                  </span>
                );
              })}
            </span>
          ))}
          <span className={styles.footEnd}>
            {ledger.groups.some((g) => g.rows.some((r) => r.email)) && <ToggleSwitch
              name="show-emails"
              checked={showEmails}
              onChange={onShowEmailsChange}
              label={t('quota_ledger.show_emails')}
            />}
            {onOpenSettings && ledger.groups.some((g) => g.provider === 'claude') && (
              <button
                type="button"
                className={styles.pluginLink}
                onClick={() => {
                  const model = live.providers.claude.models[0];
                  const selected = choice.startsWith('claude|') ? choice : model ? 'claude|' + model : '';
                  onOpenSettings(selected, true);
                }}
              >
                {t('quota_ledger.extra_edit')}
                <Chevron />
              </button>
            )}
            <button
              type="button"
              className={styles.pluginLink}
              onClick={() => openPluginsPage(draftDirty, t('quota_settings.leave_confirm'))}
            >
              {t('quota_ledger.plugin_settings')}
              <Chevron />
            </button>
          </span>
        </footer>
      )}
    </section>
  );
}

/**
 * When a window resets, in one form: how long from now within a day, the day and time beyond; the
 * other form is the tooltip. Null when the instant has passed or is unknown.
 */
const resetOf = (t: TFunction, atMs: number | null, now: number, locale?: string) => {
  if (atMs === null || atMs <= now) return null;
  const relative = formatRelativeInstant(atMs, now, locale);
  const day = formatDayTime(atMs, locale);
  const [when, title] = atMs - now < DAY_MS ? [relative, day] : [day, relative];
  return { text: resetsText(t, when), title };
};

function ProviderName({ provider, resolvedTheme }: { provider: string; resolvedTheme: ResolvedTheme }) {
  const { t } = useTranslation();
  const iconSrc = getAuthFileIcon(provider, resolvedTheme);
  return (
    <span className={styles.provider}>
      {iconSrc && (
        <span
          className={styles.providerIcon}
          style={
            isThemeSurfaceIconProvider(provider)
              ? { background: getThemeSurfaceIconBackground(resolvedTheme) }
              : undefined
          }
        >
          <img src={iconSrc} alt="" />
        </span>
      )}
      <span className={styles.providerName}>{getTypeLabel(t, provider)}</span>
    </span>
  );
}

function ObservedRow({
  provider,
  observed,
  now,
  seen,
  resolvedTheme,
  onOpenUsage,
}: {
  provider: string;
  observed: QuotaPilotObserved;
  now: number;
  seen: Seen | null;
  resolvedTheme: ResolvedTheme;
  onOpenUsage?: (provider: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const facts = [
    t('quota_ledger.observed_signins', { count: observed.accounts }),
    observed.projects > 0 && t('quota_ledger.observed_projects', { count: observed.projects }),
    observed.disabled > 0 && t('quota_ledger.observed_disabled', { count: observed.disabled }),
  ].filter(Boolean);
  const locale = i18n.resolvedLanguage;
  const instant = (ms: number) =>
    new Date(ms).toLocaleString(locale, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
  const share = new Intl.NumberFormat(locale, { style: 'percent', maximumSignificantDigits: 6 });
  const amount = new Intl.NumberFormat(locale);

  return (
    <section
      className={styles.googleRow}
      aria-label={getTypeLabel(t, provider)}
      data-observed="true"
    >
      <div className={styles.googleName}>
        <ProviderName provider={provider} resolvedTheme={resolvedTheme} />
        <span>{facts.join(' · ')}</span>
      </div>
      <span className={styles.googleAttempts}>
        {!seen
          ? t('quota_ledger.observed_unread')
          : seen.attempts
            ? t('quota_usage.observed_attempts', { count: seen.attempts })
            : t('quota_ledger.observed_empty')}
        {seen && seen.failed > 0 &&
          ` · ${t('quota_usage.observed_failed', { count: seen.failed })}`}
      </span>
      {onOpenUsage && (
        <button
          type="button"
          className={styles.pluginLink}
          aria-label={t('quota_ledger.observed_link', { provider: getTypeLabel(t, provider) })}
          onClick={() => onOpenUsage(provider)}
        >
          {t('quota_ledger.observed_see_usage')}
          <Chevron />
        </button>
      )}
      {observedQuota(observed) === 'readings' && (
        <>
          <strong className={styles.googleSource}>Antigravity Business</strong>
          {observed.quota.map((q) => {
            const name = t('quota_ledger.observed_project', { n: q.project });
            if (q.state === 'unsupported') {
              return (
                <span key={q.project} className={styles.googleQuiet}>
                  {name} · {t('quota_ledger.observed_unsupported')}
                </span>
              );
            }
            const expired = now - q.readAt >= 300_000 && q.buckets.length > 0;
            const status = expired ? 'stale' : q.state;
            const shown = expired ? [] : q.buckets;
            return (
              <div key={q.project} className={styles.googleProject}>
                <span>{name}</span>
                {status !== 'fresh' && <strong>{t(`quota_ledger.observed_${status}`)}</strong>}
                {shown.map((b) => (
                  <div key={b.bucket + '/' + b.window}>
                    <strong>
                      {b.bucket} · {b.window}
                    </strong>
                    {b.metric === 'reset' || b.reset <= now ? (
                      <span>
                        {t('quota_ledger.observed_bucket_reset', { time: instant(b.reset) })}
                      </span>
                    ) : b.metric === 'disabled' ? (
                      <strong>{t('quota_ledger.observed_bucket_disabled')}</strong>
                    ) : (
                      <>
                        <strong>
                          {b.metric === 'share'
                            ? t('quota_ledger.observed_left', { value: share.format(b.remaining) })
                            : t('quota_ledger.observed_left_count', {
                                count: b.remaining,
                                value: amount.format(b.remaining),
                              })}
                        </strong>
                        <span>{t('quota_ledger.observed_reset', { time: instant(b.reset) })}</span>
                      </>
                    )}
                  </div>
                ))}
                {shown.length > 0 && (
                  <span>{t('quota_ledger.observed_read', { time: instant(q.readAt) })}</span>
                )}
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}

interface ProviderCardProps {
  /** The likely pick for a model of this provider, when one is chosen. */
  pick: LedgerPick | null;
  group: LedgerGroup;
  kinds: string[];
  now: number;
  locale?: string;
  resolvedTheme: ResolvedTheme;
  identityOf: IdentityOf;
  lasting?: Record<string, Lasting>;
  /** Opens Settings, the one place that changes which accounts are used. */
  onChooseAccounts?: () => void;
  onOpenForecast?: (kind: string, provider?: string) => void;
}

/**
 * A provider: its windows named once as column heads, its pool in each window, then its accounts
 * in routing order under the same columns.
 */
function ProviderCard({
  pick,
  group,
  kinds,
  now,
  locale,
  resolvedTheme,
  identityOf,
  lasting,
  onChooseAccounts,
  onOpenForecast,
}: ProviderCardProps) {
  const { t } = useTranslation();
  const providerName = getTypeLabel(t, group.provider);
  const style = { '--ledger-kinds': Math.max(1, kinds.length) } as CSSProperties;
  // Kinds some account of this provider reports: another account missing one says so.
  const groupKinds = new Set(group.rows.flatMap((row) => row.windows.map((window) => window.kind)));
  const accounts = accountRows(group.rows);
  const part = usedOfShown(group);

  return (
    <section
      className={styles.card}
      aria-label={providerName}
      style={style}
      data-kinds={kinds.length > 6 ? 'many' : Math.max(1, kinds.length)}
    >
      <header className={styles.cardHead}>
        <ProviderName provider={group.provider} resolvedTheme={resolvedTheme} />
        {group.health === 'exhausted' && (
          <span className={styles.pill} data-tone="exhausted">
            {t('quota_ledger.health_exhausted')}
          </span>
        )}
        {onChooseAccounts && (
          <button
            type="button"
            className={styles.choose}
            aria-label={`${t('quota_choice.open_accounts')} · ${providerName}`}
            onClick={onChooseAccounts}
          >
            {t('quota_choice.open_accounts')}
          </button>
        )}
      </header>
      {group.fallbacks.map((fallback) => (
        <p key={`${fallback.from}:${fallback.model}`} className={styles.groupNote}>
          {t('quota_ledger.fallback_sessions', {
            count: fallback.sessions,
            model: modelName(fallback.model),
            from: modelName(fallback.from),
          })}
        </p>
      ))}
      {group.noLimit.length > 0 && (
        // Said once for the provider: a limit none of its accounts has gets no column of dashes.
        <p className={styles.groupNote}>
          {t('quota_ledger.no_limits', {
            list: group.noLimit
              .map((kind) => kindLabel(t, kind, locale))
              .join(t('quota_usage.list_separator')),
          })}
        </p>
      )}

      {/* The windows, named once for every row beneath; the figures are the part used. */}
      <div className={`${styles.row} ${styles.headRow}`} aria-hidden="true">
        <span>{t('quota_ledger.col_used')}</span>
        {kinds.map((kind) => (
          <span key={kind}>{groupKinds.has(kind) ? kindLabel(t, kind, locale) : ''}</span>
        ))}
        <span />
      </div>

      {accounts.length > 1 && (
        <div className={`${styles.row} ${styles.poolRow}`}>
          <div className={styles.account}>
            <span className={styles.identity}>{t('quota_ledger.mean')}</span>
            <span className={styles.plan}>
              {part
                ? t('quota_ledger.mean_part', part)
                : t('quota_forecast.accounts', { count: accounts.length })}
            </span>
          </div>
          {kinds.map((kind) => {
            const pool = group.pools[kind];
            return pool ? (
              <PoolCell
                key={kind}
                kind={kind}
                label={kindLabel(t, kind, locale)}
                provider={group.provider}
                pool={pool}
                identityOf={identityOf}
                lasting={accounts.length === group.accounts ? lasting?.[kind] : undefined}
                locale={locale}
                onOpenForecast={onOpenForecast}
              />
            ) : (
              <span key={kind} className={styles.meterEmpty} aria-hidden="true" />
            );
          })}
          <span className={styles.meterEmpty} aria-hidden="true" />
        </div>
      )}

      <ol className={styles.rows} role="list">
        {(pick ? inPickOrder(group.rows, (row) => row.key, pick) : group.rows).map((row) => (
          <LedgerRowItem
            key={row.key}
            provider={group.provider}
            row={row}
            pickRow={pick?.rows.get(row.key) ?? null}
            pickOutcome={pick?.decision.outcome ?? null}
            extraUsage={
              row.extraUsage ?? (group.rows.some((r) => r.extraUsage)
                ? null
                : pick?.extraUsage.get(row.key))
            }
            kinds={kinds}
            groupKinds={groupKinds}
            soleAccount={group.rows.length === 1}
            now={now}
            locale={locale}
            identity={identityOf(row)}
            twin={row.twin && identityOf(row.twin).ref}
            // A provider of one account has no pool row: its own row says when it runs out.
            lasting={group.accounts === 1 && accounts[0] === row ? lasting : undefined}
            onOpenForecast={onOpenForecast && ((kind) => onOpenForecast(kind, group.provider))}
          />
        ))}
      </ol>
    </section>
  );
}

/**
 * A provider's pool in one window: what its accounts used out of all of them, one segment per
 * account, and for a weekly window when it runs out at the last 24 hours' pace, which opens the
 * Forecast view on that window.
 */
function PoolCell({
  provider,
  kind,
  label,
  pool,
  identityOf,
  lasting,
  locale,
  onOpenForecast,
}: {
  kind: string;
  label: string;
  provider: string;
  pool: LedgerPool;
  identityOf: IdentityOf;
  lasting?: Lasting;
  locale?: string;
  onOpenForecast?: (kind: string, provider?: string) => void;
}) {
  const { t } = useTranslation();
  const counted = pool.known + pool.unread.length;
  return (
    <div className={styles.poolCell} data-label={label}>
      <div className={styles.poolFigure}>
        {pool.known === 0 ? (
          <strong>—</strong>
        ) : pool.comparable ? (
          <ScopeLink
            view="usage"
            provider={provider}
            kind={kind}
            value={t('quota_ledger.mean_percent', { value: Math.round(pool.used / pool.known) })}
          >
            <strong>{Math.round(pool.used / pool.known)}%</strong>
          </ScopeLink>
        ) : (
          <span>{t('quota_ledger.mixed_plans')}</span>
        )}
        {counted > 0 && (
          <span>
            {t('quota_ledger.read_count', { known: pool.known, total: counted })}
            {pool.stale && ` · ${t('quota_ledger.stale_status')}`}
          </span>
        )}
      </div>
      <div className={styles.segments} aria-hidden="true">
        {pool.segments.map(({ label, used }, index) => (
          <span key={index} className={styles.segment} title={label}>
            {used !== null && (
              <span
                className={styles.fill}
                data-level={levelOf(100 - used)}
                style={{ width: `${used}%` }}
              />
            )}
          </span>
        ))}
      </div>
      {pool.unread.length > 0 && (
        <span className={styles.meterReset}>
          {t('quota_ledger.pool_unread', {
            list: pool.unread
              .map((row) => identityOf(row).name)
              .join(t('quota_usage.list_separator')),
          })}
        </span>
      )}
      {lasting && (
        <RunsOut kind={kind} lasting={lasting} locale={locale} onOpenForecast={onOpenForecast} />
      )}
    </div>
  );
}

/**
 * When a weekly window's pool runs out at the last 24 hours' pace, that it lasts the week, or that
 * the readings cannot tell, in plain words; pressing it opens the Forecast view on that window,
 * which says why.
 */
function RunsOut({
  kind,
  lasting,
  locale,
  onOpenForecast,
}: {
  kind: string;
  lasting: Lasting;
  locale?: string;
  onOpenForecast?: (kind: string, provider?: string) => void;
}) {
  const { t } = useTranslation();
  const at = lasting.unknown ? null : (lasting.weekEmptyAtMs ?? lasting.untilMs);
  const when = at === null ? '' : formatDayTime(at, locale);
  return (
    <button
      type="button"
      className={styles.lasting}
      data-tone={lasting.weekEmptyAtMs ? 'empty' : undefined}
      title={t('quota_forecast.pace_head', { pace: t('quota_forecast.pace_24h') })}
      onClick={() => onOpenForecast?.(kind)}
      disabled={!onOpenForecast}
    >
      {when
        ? t(lasting.weekEmptyAtMs ? 'quota_forecast.runs_out' : 'quota_forecast.lasts', { when })
        : t('quota_forecast.runs_out_unknown')}
      <Chevron />
    </button>
  );
}

/** A plugin reason in the panel's language; an unknown one as the plugin wrote it. */
function reasonText(reason: string, t: TFunction, locale?: string): string {
  const spent = spentWindowReason(t, reason, locale);
  if (spent) return spent;
  const known = reasonKey(reason);
  return known ? t(`quota_ledger.${known.key}`, known.family ? { family: known.family } : undefined) : t('quota_ledger.unknown');
}

interface LedgerRowItemProps {
  provider: string;
  row: LedgerRow;
  /** Its place in the likely pick for the model chosen, null when none is. */
  pickRow?: PickRow | null;
  /** The outcome of the pick for the model chosen, `pick` when a new session gets an account. */
  pickOutcome?: string | null;
  /** Its seat's extra usage reading, on the row it is counted on; null for none. */
  extraUsage?: QuotaPilotExtraUsage | null;
  kinds: string[];
  groupKinds: Set<string>;
  /** The provider has one account, so saying new sessions get it adds nothing. */
  soleAccount: boolean;
  now: number;
  locale?: string;
  identity: ReturnType<IdentityOf>;
  /** The counted credential of the same provider account, as shown; null for none. */
  twin: string | null;
  /** For the provider's only account, by window kind: when it runs out at the last 24 h's pace. */
  lasting?: Record<string, Lasting>;
  onOpenForecast?: (kind: string, provider?: string) => void;
}

function LedgerRowItem({
  provider,
  row,
  pickRow = null,
  pickOutcome = null,
  extraUsage = null,
  kinds,
  groupKinds,
  soleAccount,
  now,
  locale,
  identity,
  twin,
  lasting,
  onOpenForecast,
}: LedgerRowItemProps) {
  const { t } = useTranslation();
  const reason = reasonText(row.reason, t, locale);

  // Only what needs attention: an account that cannot serve, the one new sessions get, the
  // sessions on it. Its routing order is the order of the rows.
  const target = useContext(Navigation)?.visit.target;
  // When every limit was read, if at one time; said once, under the account when it has several.
  const readAt = row.windows.every((w) => w.observedAtMs === row.windows[0].observedAtMs)
    ? (row.windows[0]?.observedAtMs ?? null)
    : null;
  const commonTime = row.windows.length > 1 ? readAt : null;
  const blocked = row.unavailable;
  const use = standingOf(row, pickRow?.row ?? null);
  const state = choiceText(t, use, now, locale);
  return (
    <li
      className={styles.row}
      aria-current={target?.account === row.key || undefined}
      data-unused={!inUse(use) || undefined}
    >
      <div className={styles.account} title={identity.file || undefined}>
        <span className={styles.identity}>{identity.name}</span>
        {row.plan && <span className={styles.plan}>{row.plan}</span>}
        {commonTime && <ReadingAge at={commonTime} now={now} />}
        {row.credits && (
          <div className={styles.credits}>
            {t('quota_ledger.credits')} ·{' '}
            {row.credits.state === 'unlimited'
              ? t('quota_ledger.unlimited')
              : row.credits.balance === null
                ? t('quota_ledger.unknown')
                : t('quota_ledger.credits_left', {
                    value: row.credits.balance.toLocaleString(locale),
                  })}
            <ReadingAge
              at={row.credits.readAtMs}
              said={readAt}
              now={now}
              status={row.credits.stale ? t('quota_ledger.stale_status') : ''}
            />
          </div>
        )}
        {twin && (
          <span className={styles.plan} title={twin}>
            {t('quota_ledger.same_as', { account: twin })}
          </span>
        )}
      </div>

      {kinds.map((kind) => {
        const quotaWindow = row.windows.find((item) => item.kind === kind);
        if (quotaWindow) {
          return (
            <LedgerMeter
              key={kind}
              label={kindLabel(t, kind, locale)}
              quotaWindow={quotaWindow}
              now={now}
              locale={locale}
              commonTime={commonTime}
              selected={target?.kind === kind && (!target.account || target.account === row.key)}
              link={(value) => (
                <ScopeLink
                  view="usage"
                  label={row.label}
                  value={t('quota_ledger.used_percent', { value: usedOf(quotaWindow.remaining) })}
                  provider={provider}
                  account={row.sameAs || row.key}
                  kind={kind}
                >
                  {value}
                </ScopeLink>
              )}
              runsOut={
                lasting?.[kind] && (
                  <RunsOut
                    kind={kind}
                    lasting={lasting[kind]}
                    locale={locale}
                    onOpenForecast={onOpenForecast}
                  />
                )
              }
            />
          );
        }
        // A window another account of the provider has: this one has none, or it was not read.
        return groupKinds.has(kind) ? (
          <div
            key={kind}
            className={styles.meter}
            data-missing="true"
            data-label={kindLabel(t, kind, locale)}
          >
            <div className={styles.meterHead}>
              <span className={styles.meterValue}>—</span>
              <span className={styles.meterReset}>
                {row.absent.includes(kind) ? t('quota_ledger.no_window') : t('quota_ledger.not_reported')}
              </span>
            </div>
            <div className={styles.track} aria-hidden="true" />
          </div>
        ) : (
          <span key={kind} className={styles.meterEmpty} aria-hidden="true" />
        );
      })}

      <div className={styles.routing}>
        {state && (
          <span className={styles.limit} data-tone={inUse(use) ? undefined : 'off'}>
            {state}
          </span>
        )}
        {pickRow ? (
          // The pick for the model chosen: why it ranks here, and the session's facts apart.
          <>
            {pickRow.row.chosen && pickOutcome === 'pick' && (
              <span className={styles.next}>{t('quota_ledger.pick_likely')}</span>
            )}
            {pickRow.bound && <span className={styles.tag}>{t('quota_ledger.pick_bound')}</span>}
            {pickRow.takeover && (
              <span className={styles.tag}>{t('quota_ledger.pick_takes_over')}</span>
            )}
            {pickRow.row.reasonCode !== 'not_in_use' &&
              rankParts(t, pickRow.row, now, locale).map((part) => (
                <span
                  key={part}
                  className={styles.rank}
                  data-tone={rankTone(pickRow.row.reasonCode)}
                >
                  {part}
                </span>
              ))}
          </>
        ) : blocked ? (
          <span className={styles.blocked}>{reason}</span>
        ) : row.resting ? (
          <span className={styles.resting}>
            {t('quota_ledger.resting', {
              count: row.resting.moments,
              when: retryWhen(row.resting.untilMs, now, locale),
            })}
          </span>
        ) : row.next && !soleAccount && !pickOutcome ? (
          // With a model chosen, the pick says who is first; the provider's order does not.
          <span className={styles.next} title={t('quota_ledger.next_title')}>
            {t('quota_ledger.next')}
          </span>
        ) : row.reason === 'non-weekly quota measured' ? (
          <span>{reason}</span>
        ) : null}
        {row.readFailure && (
          // Its figures are the last ones read; the next poll tries again.
          <span className={styles.readFailed}>
            {t('quota_ledger.read_failed', {
              why: t(`quota_pilot.refresh_why_${row.readFailure.why}`, {
                status: row.readFailure.status,
                defaultValue: t('quota_ledger.unknown'),
              }),
            })}
          </span>
        )}
        {row.serving && (
          <span title={t('quota_ledger.serving_title', { sessions: row.sessions })}>
            {t('quota_ledger.serving_count', { count: row.sessions })}
          </span>
        )}
      </div>
      {extraUsage && <ExtraUsageLine reading={extraUsage} rowReadAt={readAt} now={now} />}
    </li>
  );
}

function ExtraUsageLine({
  reading,
  rowReadAt,
  now,
}: {
  reading: QuotaPilotExtraUsage;
  /** When the account's limits were read, null when at more than one time. */
  rowReadAt: number | null;
  now: number;
}) {
  const { t, i18n } = useTranslation();
  const a = reading.amounts;
  const money = new Intl.NumberFormat(i18n.resolvedLanguage, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const kind = extraUsageKind(reading);
  const stale = reading.stale && reading.reasonCode !== 'extra_usage_unread';
  const text = kind.known ? t(`quota_ledger.extra_${kind.key}`) : t('quota_ledger.extra_other');
  return (
    <div className={styles.extra} data-stale={stale ? 'true' : undefined}>
      <span className={styles.extraReading}>
        {t('quota_ledger.extra_heading')} · {stale && t('quota_ledger.extra_last') + ' · '}{text}
        <ReadingAge at={reading.readAtMs} said={stale ? null : rowReadAt} now={now} />
      </span>
      {a && (
        <dl className={styles.amounts}>
          {(['monthlyLimit', 'used', 'left'] as const).map((key) => (
            <div key={key}>
              <dt>{t(`quota_ledger.extra_${key}`)}</dt>
              <dd>
                {a.currency} {money.format(a[key] / 100)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {kind.on && <span className={styles.extraNote}>{t('quota_ledger.extra_note')}</span>}
    </div>
  );
}

/** After a no-break space, so a narrow row never leaves it alone on a line. */
const Chevron = () => <span aria-hidden="true">{'\u00a0›'}</span>;

function StaleMark() {
  const { t } = useTranslation();
  return (
    <>
      <span aria-hidden="true">~</span>
      <span className={styles.srOnly}> {t('quota_ledger.stale')}</span>
    </>
  );
}

/** What is out of the ordinary about a reading, if anything, and how old it is. */
function ReadingAge({
  at,
  said = null,
  now,
  status = '',
}: {
  at: number | null;
  /** The reading whose age the account's row says already: the same words say nothing new. */
  said?: number | null;
  now: number;
  status?: string;
}) {
  const { t, i18n } = useTranslation();
  const age = (time: number | null) =>
    time === null ? '' : updatedText(t, time, now, i18n.resolvedLanguage);
  const updated = age(at);
  if (!status && (!updated || updated === age(said))) return null;
  return (
    <span className={styles.age}>
      {status}
      {status && updated ? (
        <>
          {' '}
          <span className={styles.ageValue}>{updated}</span>
        </>
      ) : (
        updated
      )}
    </span>
  );
}

function LedgerMeter({
  label,
  quotaWindow,
  now,
  locale,
  link,
  selected,
  commonTime,
  runsOut,
}: {
  link: (value: ReactNode) => ReactNode;
  selected: boolean;
  commonTime: number | null;
  label: string;
  quotaWindow: LedgerWindow;
  now: number;
  locale?: string;
  /** For a provider's only account: when the window runs out. */
  runsOut?: ReactNode;
}) {
  const { t } = useTranslation();
  const reset = resetOf(t, quotaWindow.resetAtMs, now, locale);
  // A fall held until a reading confirms it: when it counts at the latest.
  const { confirming, reading, stale } = quotaWindow;
  const counted = confirming &&
    confirming.byMs > now && {
      value: confirming.used,
      minutes: Math.ceil((confirming.byMs - now) / 60_000),
    };
  const used = usedOf(quotaWindow.remaining);
  // A measured reading needs no word, and one still confirming has its own line while it counts down.
  const status = stale
    ? t('quota_ledger.stale_status')
    : reading?.coverage === 'confirming'
      ? !counted && t('quota_ledger.confirming')
      : reading?.coverage === 'unknown' && t('quota_ledger.extra_unverified');
  return (
    <div
      className={styles.meter}
      data-label={label}
      data-selected={selected || undefined}
      data-stale={stale ? 'true' : undefined}
      title={stale ? t('quota_ledger.stale_title') : undefined}
    >
      <div className={styles.meterHead}>
        {link(
          <span className={styles.meterValue}>
            <span className={styles.srOnly}>{label} </span>
            {used}%
            {stale && <StaleMark />}
          </span>
        )}
        {counted ? (
          <span
            className={styles.meterReset}
            data-confirming="true"
            title={t('quota_ledger.reset_counted_title', counted)}
          >
            {t('quota_ledger.reset_counted', counted)}
          </span>
        ) : (
          <span className={styles.meterReset} title={reset?.title}>
            {reset?.text ??
              t(
                // A stale reading without a reset is one whose reset has passed.
                quotaWindow.resetAtMs === null && !stale
                  ? 'quota_ledger.no_reset'
                  : 'quota_ledger.reset_unknown'
              )}
          </span>
        )}
      </div>
      <div className={styles.track} aria-hidden="true">
        <span
          className={styles.fill}
          data-level={levelOf(quotaWindow.remaining)}
          style={{ width: `${used}%` }}
        />
      </div>
      <ReadingAge
        at={commonTime ? null : quotaWindow.observedAtMs}
        now={now}
        status={status || ''}
      />
      {runsOut}
    </div>
  );
}
