/**
 * Quota Ledger view: one card per provider. Its windows are the columns, named once; the first row
 * is the provider's pool in each window, then one row per account in routing order, read from the
 * quota-pilot snapshot. Settings can show the same rows in a model's pick order.
 *
 * All maths lives in ledgerModel.ts and pickModel.ts; this file is layout only.
 */

import type { Policy } from '../accountChoice';
import { ScopeLink } from './ScopeLink';
import { Navigation, type SettingsPlace } from '../visit';
import type { TFunction } from 'i18next';
import { NoAccounts, ReadProblem } from './QuotaReadState';
import { useContext, useId, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/Skeleton';
import { useNow } from '@/hooks/useNow';
import type { ResolvedTheme } from '@/types';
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
  expiresDuringBlock,
  inUse,
  maskFileName,
  reasonKey,
  sameReset,
  type LedgerGroup,
  type LedgerPool,
  type LedgerRow,
  type LedgerWindow,
  observedQuota,
  usedOfShown,
  windowStop,
  type WindowStop,
} from '../ledgerModel';
import type { QuotaPilotSnapshotState } from '../hooks/useQuotaPilotSnapshot';
import { useQuotaPilotTimeline, useQuotaPilotUsage } from '../hooks/useQuotaPilotUsage';
import type { QuotaPilotPickState } from '../hooks/useQuotaPilotPick';
import {
  extraUsageKind,
  inPickOrder,
  type LedgerPick,
  type PickRow,
} from '../pickModel';
import type { QuotaPilotExtraUsage, QuotaPilotObserved, QuotaPilotSnapshot } from '@/types';
import {
  choiceText,
  coolingParts,
  rankParts,
  rankTone,
  retryWhen,
  updatedText,
} from '../pickText';
import { lastingOf, type Lasting } from '../timelineModel';
import {
  formatDayTime,
  formatDay,
  formatTime,
  kindLabel,
  ledgerReset,
  windowStopText,
  modelName,
  spentWindowReason,
} from '../usageFormat';
import { projectedTimeline, figure } from '../pages/outlook';
import styles from './QuotaLedger.module.scss';

const SKELETON_ROW_COUNT = 4;

export interface QuotaLedgerProps {
  showEmails: boolean;
  policy?: Policy | null;
  onClearSearch?: () => void;
  snapshot: QuotaPilotSnapshotState;
  tab: QuotaTabId;
  search: string;
  resolvedTheme: ResolvedTheme;
  /** Opens the Forecast view on a window (`7d`, `7d_fable`), from a pool's "runs out" line. */
  onOpenForecast?: (kind: string, provider?: string) => void;
  /** Opens the provider’s accounts in Settings. */
  onOpenSettings?: (to: SettingsPlace) => void;
  /** A change on Settings is not saved yet, so leaving for a page of the panel asks first. */
  saving?: boolean;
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
  const timeline = useQuotaPilotTimeline('7d');
  const live = props.snapshot.status === 'live' ? props.snapshot.snapshot : null;
  const history = timeline.status === 'ready' ? timeline.timeline : timeline.latest;
  const lasting = useMemo(
    () => lastingOf(projectedTimeline(live, history, '24h')),
    [live, history]
  );
  // Attempts through this proxy in the last 7 days.
  const observed = useQuotaPilotUsage(live && Object.keys(live.observed).length ? 'all' : '', '7d');
  return (
    <QuotaLedgerView
      {...props}
      lasting={lasting}
      observedSeen={
        observed.status === 'ready' && !observed.failure ? seenOf(observed.usage.attempts.paths) : null
      }
    />
  );
}

export interface QuotaLedgerViewProps extends QuotaLedgerProps {
  /** By provider, then window kind: when its pool runs out at the last 24 hours' pace. */
  lasting?: Record<string, Record<string, Lasting>>;
  /** Injectable for tests and screenshots; defaults to the real clock. */
  now?: number;
  pick?: QuotaPilotPickState;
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
  policy,
  lasting,
  onOpenForecast,
  onOpenSettings,
  saving = false,
  now: nowProp,
  pick: pickState = { status: 'idle' },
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
    () => (live ? buildLedger(live, tab, search, now, policy) : { kinds: [], groups: [] }),
    [live, tab, search, now, policy]
  );
  const identityOf: IdentityOf = (row) => {
    if (showEmails) {
      return { name: row.email || row.fileName, file: row.fileName, ref: row.fileName };
    }
    const masked = maskFileName(row.fileName, row.email);
    return { name: row.label, file: masked === '•••' ? '' : masked, ref: row.label };
  };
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
  return (
    <section className={styles.ledger} aria-label={t('quota_ledger.title')}>
      {snapshot.status === 'live' && snapshot.failure && (
        <ReadProblem failure={snapshot.failure} retained />
      )}
      {lastError}
      {snapshot.status === 'loading' ? (
        <div className={styles.skeleton} aria-hidden="true">
          {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
            <Skeleton key={index} height={index === 0 ? 150 : 64} rounded={12} />
          ))}
        </div>
      ) : snapshot.status === 'unavailable' ? (
        <ReadProblem failure={snapshot.failure} />
      ) : !listed && !search.trim() ? (
        <NoAccounts saving={saving} />
      ) : !listed ? (
        <EmptyState
          title={t('quota_ledger.empty_title')}
          description={t('quota_ledger.empty_live_desc')}
          action={
            <button type="button" className="btn btn-secondary" onClick={onClearSearch}>
              {t('quota_management.search_clear')}
            </button>
          }
        />
      ) : (
        ledger.groups.map((group) => (
          <ProviderCard
            key={group.provider}
            pick={pick?.provider === group.provider ? pick : null}
            group={group}
            kinds={ledger.kinds}
            now={now}
            locale={locale}
            resolvedTheme={resolvedTheme}
            identityOf={identityOf}
            lasting={lasting?.[group.provider]}
            onOpenSettings={onOpenSettings}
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
    </section>
  );
}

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
  onOpenSettings?: QuotaLedgerProps['onOpenSettings'];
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
  onOpenSettings,
  onOpenForecast,
}: ProviderCardProps) {
  const { t } = useTranslation();
  const providerName = getTypeLabel(t, group.provider);
  // Keep every visible provider on the same grid. The folded layout skips empty columns.
  const style = { '--ledger-kinds': Math.max(1, kinds.length) } as CSSProperties;
  // Kinds some account of this provider reports: another account missing one says so.
  const groupKinds = new Set(group.rows.flatMap((row) => row.windows.map((window) => window.kind)));
  const accounts = accountRows(group.rows);
  const part = usedOfShown(group);
  const none = !accounts.some(inUse);
  const totals = !pick && accounts.length > 1 && !none && groupKinds.size > 0;
  const excluded = new Set(Object.values(group.pools).flatMap((pool) => pool?.excluded ?? []));
  const noteId = useId();
  const [explained, setExplained] = useState(false);

  return (
    <section
      className={styles.card}
      aria-label={providerName}
      style={style}
      data-kinds={kinds.length > 6 ? 'many' : Math.max(1, kinds.length)}
    >
      <header className={styles.cardHead}>
        <ProviderName provider={group.provider} resolvedTheme={resolvedTheme} />
        {none && <span className={styles.plan}>{t('quota_ledger.none_on')}</span>}
        {!none && group.health === 'exhausted' && (
          <span className={styles.pill} data-tone="exhausted">
            {t('quota_ledger.health_exhausted')}
          </span>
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
      {/* The windows, named once for every row beneath; the figures are what remains. */}
      <div className={`${styles.row} ${styles.headRow}`} aria-hidden="true">
        <span />
        {kinds.map((kind) => (
          <span key={kind}>{groupKinds.has(kind) ? kindLabel(t, kind, locale) : ''}</span>
        ))}
        <span />
      </div>

      {totals && (
        <div className={`${styles.row} ${styles.poolRow}`}>
          <div className={styles.account}>
            <button
              type="button"
              data-explain=""
              className={styles.identity}
              aria-controls={noteId}
              aria-expanded={explained}
              onClick={() => setExplained(!explained)}
            >
              {t('quota_ledger.group_left')}
            </button>
            {part && <span className={styles.plan}>{t('quota_ledger.mean_part', part)}</span>}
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
                now={now}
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

      {totals && excluded.size > 0 && (
        <p className={styles.method}>
          {t('quota_ledger.pool_excluded', {
            list: Array.from(excluded, (row) => identityOf(row).name)
              .join(t('quota_usage.list_separator')),
          })}
        </p>
      )}
      {totals && (
        <p id={noteId} hidden={!explained} className={styles.method}>
          {t('quota_ledger.method_note')}
        </p>
      )}
      <ol className={styles.rows} role="list">
        {(pick ? inPickOrder(group.rows, (row) => row.key, pick) : group.rows).map((row) => (
          <LedgerRowItem
            key={row.key}
            provider={group.provider}
            row={row}
            onManage={
              onOpenSettings && ['claude', 'codex'].includes(group.provider)
                ? () => onOpenSettings({ provider: group.provider, account: row.sameAs || row.key })
                : undefined
            }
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
            lasting={!none && group.accounts === 1 && accounts[0] === row ? lasting : undefined}
            onOpenForecast={onOpenForecast && ((kind) => onOpenForecast(kind, group.provider))}
          />
        ))}
      </ol>
    </section>
  );
}

/**
 * A provider's pool in one window: what remains across all its accounts, one segment per
 * account, and for a weekly window when it runs out at the last 24 hours' pace, which opens the
 * Forecast view on that window.
 */
function PoolCell({
  provider,
  kind,
  label,
  pool,
  now,
  identityOf,
  lasting,
  locale,
  onOpenForecast,
}: {
  kind: string;
  label: string;
  provider: string;
  pool: LedgerPool;
  now: number;
  identityOf: IdentityOf;
  lasting?: Lasting;
  locale?: string;
  onOpenForecast?: (kind: string, provider?: string) => void;
}) {
  const { t } = useTranslation();
  const counted = pool.known + pool.unread.length;
  const left = figure(pool.left);
  return (
    <div
      className={styles.poolCell}
      data-label={label}
      data-empty={counted === 0 || undefined}
      data-stopped={!!pool.stop || undefined}
    >
      <div className={styles.poolFigure}>
        {pool.known === 0 ? (
          <strong>—</strong>
        ) : (
          <ScopeLink
            view="usage"
            provider={provider}
            kind={kind}
            value={`${t('quota_ledger.left_value', { value: left })} / ${pool.capacity}%`}
          >
            <span className={styles.prefix}>{t('quota_ledger.left_label')}</span>
            <strong>{left}%</strong>
            <span className={styles.capacity}>/ {pool.capacity}%</span>
          </ScopeLink>
        )}
        {counted > 0 && pool.stale && <span>{t('quota_ledger.stale_status')}</span>}
      </div>
      <div className={styles.segments} aria-hidden="true">
        {pool.segments.map(({ label, used, blocked }, index) => (
          <span key={index} className={styles.segment} title={used === null ? label : `${label} · ${figure(100 - used)}%`}>
            {used !== null && (
              <span
                className={styles.fill}
                data-level={blocked ? 'blocked' : levelOf(100 - used)}
                style={{ width: `${100 - used}%` }}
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
      {pool.known > 0 && (
        <RunsOut
          kind={kind}
          now={now}
          stop={pool.stop}
          lasting={lasting}
          locale={locale}
          onOpenForecast={onOpenForecast}
        />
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
  now,
  stop,
  lasting,
  locale,
  onOpenForecast,
}: {
  kind: string;
  now: number;
  stop?: WindowStop;
  lasting?: Lasting;
  locale?: string;
  onOpenForecast?: (kind: string, provider?: string) => void;
}) {
  const { t } = useTranslation();
  const at = lasting && !lasting.unknown ? lasting.weekEmptyAtMs ?? lasting.untilMs : null;
  if (!stop && (!at || at <= now)) return null;
  const when = at ? `${formatDay(at, locale)} ${formatTime(at, locale)}` : '';
  const text = stop
    ? windowStopText(t, stop, kind, now, locale)
    : lasting?.temporary && !lasting.weekEmptyAtMs
      ? t('quota_forecast.access_ends', { when })
      : t(lasting?.weekEmptyAtMs ? 'quota_forecast.runs_out' : 'quota_forecast.lasts', { when });
  if (!lasting || !onOpenForecast) return <span className={styles.stop}>{text}</span>;
  return (
    <button
      type="button"
      className={styles.lasting}
      data-tone={lasting.weekEmptyAtMs ? 'empty' : undefined}
      title={t('quota_forecast.pace_head', { pace: t('quota_forecast.pace_24h') })}
      onClick={() => onOpenForecast(kind)}
    >
      {text}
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
  onManage?: () => void;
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
  onManage,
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
  const { access } = row;
  const blocked = row.unavailable;
  const state = choiceText(t, { use: row.use, untilMs: row.useUntilMs }, now, locale);
  const stateId = useId();
  const priority = row.next && !soleAccount && !pickOutcome;
  const available = !pickOutcome && inUse(row) && !blocked && !access && !row.readFailure &&
    row.windows.some((w) => !w.kind.startsWith('7d_') && !w.kind.includes('@')) &&
    row.windows.every((w) => w.kind.startsWith('7d_') || w.kind.includes('@') ||
      (!w.stale && w.remaining > 0 && (w.resetAtMs === null || w.resetAtMs > now)));
  const unread = !groupKinds.size && !row.credits && !row.readFailure && !row.sameAs &&
    row.reason === 'quota unknown';
  const hasState =
    state || blocked || access?.why === 'cooling' || access?.why === 'rest' || available;
  const manage = (content: ReactNode) => (
    <button
      type="button"
      className={styles.choose}
      aria-label={t('quota_ledger.manage', { account: identity.name })}
      aria-describedby={hasState ? stateId : undefined}
      aria-haspopup="dialog"
      onClick={onManage}
    >
      {content}
      <Chevron />
    </button>
  );
  const status = (
    <>
      {state && (
        <span className={styles.limit} data-tone={inUse(row) ? undefined : 'off'}>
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
      ) : access?.why === 'cooling' ? (
        <span className={styles.blocked}>
          {coolingParts(t, access.until, now, locale).join(' · ')}
        </span>
      ) : blocked ? (
        <span className={styles.blocked}>{reason}</span>
      ) : access?.why === 'rest' && access.until !== null ? (
        <span className={styles.resting}>
          {t('quota_ledger.resting', {
            count: access.failures,
            when: retryWhen(access.until, now, locale),
          })}
        </span>
      ) : available ? (
        <span className={styles.next} title={priority ? t('quota_ledger.next_title') : undefined}>
          {t('quota_ledger.available')}
          {priority && ` · ${t('quota_ledger.next')}`}
        </span>
      ) : unread || row.reason === 'non-weekly quota measured' ? (
        <span>{reason}</span>
      ) : null}
    </>
  );
  const name = <span className={styles.identity}>{identity.name}</span>;
  return (
    <li
      className={styles.row}
      aria-current={target?.account === row.key || undefined}
      data-unused={!inUse(row) || undefined}
    >
      <div className={styles.account} title={identity.file || undefined}>
        {onManage && !hasState ? manage(name) : name}
        {row.plan && <span className={styles.plan}>{row.plan}</span>}

        {row.credits && !onManage && (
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
          const stop = windowStop(row.windows, kind, now);
          return (
            <LedgerMeter
              key={kind}
              label={kindLabel(t, kind, locale)}
              quotaWindow={quotaWindow}
              returns={row.returnsOn === kind}
              blocker={stop && stop.kind !== kind ? stop : null}
              spent={!!stop && stop.kind === kind && (!blocked || kind.startsWith('7d_'))}
              now={now}
              locale={locale}
              commonTime={commonTime}
              selected={target?.kind === kind && (!target.account || target.account === row.key)}
              link={(value) => (
                <ScopeLink
                  view="usage"
                  label={row.label}
                  value={t('quota_ledger.left_value', { value: figure(quotaWindow.remaining) })}
                  provider={provider}
                  account={row.sameAs || row.key}
                  kind={kind}
                >
                  {value}
                </ScopeLink>
              )}
              runsOut={
                !stop && lasting?.[kind] && (
                  <RunsOut
                    kind={kind}
                    now={now}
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
        if (groupKinds.has(kind) && row.absent.includes(kind)) {
          return (
            <div key={kind} className={styles.absent} data-label={kindLabel(t, kind, locale)}>
              <span>{t('quota_ledger.no_window')}</span>
            </div>
          );
        }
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
        {onManage && hasState ? manage(<span id={stateId}>{status}</span>) : status}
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
        {row.serving && (!blocked || pickRow) && (
          <span title={t('quota_ledger.serving_title', { sessions: row.sessions })}>
            {t('quota_ledger.serving_count', { count: row.sessions })}
          </span>
        )}
      </div>
      {extraUsage && (pickRow || (
        !['extra_usage_absent', 'extra_usage_off'].includes(extraUsage.reasonCode) &&
        !(unread && extraUsage.reasonCode === 'extra_usage_unread')
      )) && (
        <ExtraUsageLine reading={extraUsage} rowReadAt={readAt} now={now} />
      )}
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
  returns,
  blocker,
  spent,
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
  returns: boolean;
  blocker: WindowStop | null;
  spent: boolean;
  now: number;
  locale?: string;
  /** For a provider's only account: when the window runs out. */
  runsOut?: ReactNode;
}) {
  const { t } = useTranslation();
  const reset = ledgerReset(t, quotaWindow.resetAtMs, now, locale);
  // A fall held until a reading confirms it: when it counts at the latest.
  const { confirming, reading, stale } = quotaWindow;
  const counted = confirming &&
    confirming.byMs > now && {
      value: confirming.used,
      minutes: Math.ceil((confirming.byMs - now) / 60_000),
    };
  const left = quotaWindow.remaining;
  // A blocked balance can disappear before it ever becomes usable.
  const expires = expiresDuringBlock(quotaWindow, blocker);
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
          <span className={styles.meterValue} data-blocked={!!blocker || undefined}>
            <span className={styles.srOnly}>{label} </span>
            {t('quota_ledger.left_value', { value: figure(left) })}
            {stale && <StaleMark />}
          </span>
        )}
        {blocker ? (
          <span className={styles.stop} title={expires ? reset?.text : undefined}>
            {expires
              ? t('quota_ledger.expires_blocked')
              : windowStopText(t, blocker, quotaWindow.kind, now, locale)}
            {reset && !sameReset(blocker.resetAtMs, quotaWindow.resetAtMs) && (
              <span>{label} · {reset.text} {t('quota_ledger.resets')}</span>
            )}
          </span>
        ) : spent ? (
          <span className={styles.stop}>
            {windowStopText(t, quotaWindow, quotaWindow.kind, now, locale)}
          </span>
        ) : returns && reset ? (
          <span className={styles.back} title={reset.title}>
            {t('quota_accounts.back', { when: reset.text })}
          </span>
        ) : counted ? (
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
            {reset && <span className={styles.resetWord}> {t('quota_ledger.resets')}</span>}
          </span>
        )}
      </div>
      <div className={styles.track} aria-hidden="true">
        <span
          className={styles.fill}
          data-level={blocker ? 'blocked' : levelOf(quotaWindow.remaining)}
          style={{ width: `${left}%` }}
        />
      </div>
      <ReadingAge
        at={!status || commonTime ? null : quotaWindow.observedAtMs}
        now={now}
        status={status || ''}
      />
      {runsOut}
    </div>
  );
}
