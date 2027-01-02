/**
 * Cards use the current snapshot. The chart and table use the log for the selected period,
 * so their estimates can include sessions on accounts that have since left the proxy.
 */

import { figure } from '../pages/outlook';
import { Navigation, useVisitState } from '../visit';
import { useContext, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyReport, ReadProblem } from './QuotaReadState';
import { Skeleton } from '@/components/ui/Skeleton';
import { useNow } from '@/hooks/useNow';
import type { QuotaPilotSnapshot, QuotaPilotUsage, ResolvedTheme } from '@/types';
import {
  getAuthFileIcon,
  getThemeSurfaceIconBackground,
  getTypeLabel,
  isThemeSurfaceIconProvider,
} from '@/utils/providers';
import { levelOf, type QuotaTabId } from '../constants';
import type { QuotaPilotSnapshotState } from '../hooks/useQuotaPilotSnapshot';
import { useQuotaPilotUsage, type QuotaPilotUsageResult } from '../hooks/useQuotaPilotUsage';
import { buildLedger, inLedgerOrder, waitingForReading, type LedgerGroup } from '../ledgerModel';
import type { Policy } from '../accountChoice';
import {
  USAGE_PERIODS,
  readQuotaUiState,
  writeQuotaUiState,
  type UsagePeriod,
  type UsageView,
} from '../uiState';
import { ALL_SCOPE, hasHistory, lensCards, providerScope, usageQuery, type LensCard } from '../usageLens';
import {
  formatCalendarDay,
  isWindowRange,
  windowKey,
  kindLabel,
  planLabel,
} from '../usageFormat';
import { UsageChart, UsageTokens } from './QuotaUsageSummary';
import { UsageTable } from './QuotaUsageTable';
import styles from './QuotaUsage.module.scss';

export interface QuotaUsageProps {
  policy?: Policy | null;
  snapshot: QuotaPilotSnapshotState;
  saving?: boolean;
  tab: QuotaTabId;
  search: string;
  onClearSearch?: () => void;
  resolvedTheme: ResolvedTheme;
  /** The window picked on the page (`5h`, `7d`, `7d_fable`), shared with the Forecast view. */
  kind: string;
  onKind: (kind: string) => void;
}

/** Picks a scope: an account id, `provider:<name>` or `all`, with its provider ('' for all). */
type OnPick = (scope: string, provider: string) => void;

/** A session can cross only where more than one provider is known. */
const canCross = (report: QuotaPilotUsage) => report.providers.length > 1;

function ledgerProvider(snapshot: QuotaPilotSnapshotState, scope: string) {
  if (snapshot.status !== 'live') return '';
  return Object.entries(snapshot.snapshot.providers).find(([, p]) =>
    p.credentials.some((c) => c.id === scope)
  )?.[0] ?? '';
}

/** Where a provider's visit starts: its only account, or its total where the picker offers one. */
function providerStart(snapshot: QuotaPilotSnapshotState, provider: string) {
  if (snapshot.status !== 'live') return providerScope(provider);
  const credentials = (snapshot.snapshot.providers[provider]?.credentials ?? []).filter(
    (c) => !c.sameAs
  );
  return credentials.length === 1 && !(provider in snapshot.snapshot.observed)
    ? credentials[0].id
    : providerScope(provider);
}

export function QuotaUsage({
  policy,
  snapshot,
  saving,
  tab,
  search,
  onClearSearch,
  resolvedTheme,
  kind,
  onKind,
}: QuotaUsageProps) {
  // A pick stands while its provider's tab shows; it may be an account the proxy no longer holds,
  // which the report still names.
  const navigation = useContext(Navigation);
  const target = navigation?.visit.target;
  const opened =
    target &&
    (target.usageScope ?? target.account ??
      (target.provider === 'all' ? ALL_SCOPE : providerStart(snapshot, target.provider)));
  const [picked, setPicked] = useVisitState<{ scope: string; provider: string } | null>(
    'picked',
    target && opened
      ? { scope: opened, provider: target.provider === 'all' ? '' : target.provider }
      : null
  );
  const [period, setPeriod] = useVisitState<UsagePeriod>(
    'period',
    () => (target ? target.usagePeriod : readQuotaUiState()?.usagePeriod) ?? 'now'
  );
  // Cross-provider sessions are available in All when the report has multiple providers.
  const [view, setView] = useVisitState<UsageView>('usageView', () =>
    target ? 'providers' : readQuotaUiState()?.usageView ?? 'providers'
  );
  const [crossable, setCrossable] = useState(true);
  const crossing = view === 'crossing' && crossable;
  const tick = useNow();

  // The snapshot only chooses where to start and fills the window cards; the breakdown comes from
  // the usage report.
  const fallback = useMemo(() => {
    if (snapshot.status !== 'live') return '';
    if (tab === 'all') return ALL_SCOPE;
    const first = Object.entries(snapshot.snapshot.providers)
      .filter(([provider, view]) => provider === tab && view.credentials.length > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([provider]) => providerStart(snapshot, provider))[0];
    if (first) return first;
    // Start an observed product on its combined attempts.
    const observed = Object.entries(snapshot.snapshot.observed)
      .filter(([provider, o]) => provider === tab && o.accounts > 0)
      .map(([provider]) => provider)
      .sort()[0];
    return observed ? providerScope(observed) : '';
  }, [snapshot, tab]);
  // A reload opens on the same accounts. Their ids can hold an email, so only references are saved.
  const live = snapshot.status === 'live';
  const held = (live && snapshot.snapshot.providers[tab]?.credentials) || [];
  const isTotal = (value: string) => value.startsWith(providerScope(''));
  const left = live && navigation?.visit.left?.tab === tab ? navigation.visit.left.scope : '';
  const back = isTotal(left) ? left : held.find((c) => c.reference === left && !c.sameAs)?.id;
  const scope =
    picked && (tab === 'all' || (picked.provider !== '' && picked.provider === tab))
      ? picked.scope
      : left && back
        ? back
        : fallback;
  const place = isTotal(scope) ? scope : (held.find((c) => c.id === scope)?.reference ?? '');
  useEffect(() => {
    if (scope) writeQuotaUiState({ usage: { tab, window: kind, scope: place } });
  }, [scope, tab, kind, place]);
  // An observed product has no historical quota allocation, so the view looks
  // over days.
  const scopeProvider = scope.startsWith(providerScope(''))
    ? scope.slice(providerScope('').length)
    : picked?.scope === scope
      ? picked.provider
      : tab === 'all' ? ledgerProvider(snapshot, scope) : tab;
  const observed =
    !crossing && snapshot.status === 'live' && scopeProvider in snapshot.snapshot.observed
      ? scopeProvider
      : '';
  const shownPeriod = observed && period === 'now' ? '7d' : period;
  const ledger = useMemo(
    () => (snapshot.status === 'live' ? buildLedger(snapshot.snapshot, 'all', '', tick, policy) : null),
    [snapshot, tick, policy]
  );
  const cards = useMemo(() => (ledger ? lensCards(ledger, scope) : []), [ledger, scope]);
  // A pick names an account or provider, not a limit it may not have.
  const exact = target?.kind === kind && scope === opened && !target.usageScope;
  const query = usageQuery(scope, cards, kind, shownPeriod, exact);
  const activityOnly = !crossing && (!!observed || !hasHistory(query.lens));
  const usage = useQuotaPilotUsage(
    crossing ? ALL_SCOPE : scope,
    crossing ? (period === 'now' ? 'week' : period) : query.range,
    crossing ? '' : query.kind
  );
  const known = usage.latest ? canCross(usage.latest) : crossable;
  if (known !== crossable) setCrossable(known);

  return (
    <QuotaUsageView
      snapshot={snapshot.status === 'live' ? snapshot.snapshot : null}
      saving={saving}
      order={ledger?.groups}
      provider={scopeProvider}
      scope={scope}
      onPick={(next, provider) => {
        if (tab === 'all' && provider && navigation) {
          navigation.open({
            view: 'usage',
            kind: '7d',
            provider,
            usageScope: next,
            usagePeriod: period,
          });
        } else {
          setPicked({ scope: next, provider });
        }
      }}
      view={view}
      onView={(next) => {
        setView(next);
        writeQuotaUiState({ usageView: next });
      }}
      cards={crossing ? [] : cards}
      lens={query.lens}
      onLens={onKind}
      observed={observed}
      period={activityOnly && shownPeriod === 'now' ? '7d' : shownPeriod}
      onPeriod={(next) => {
        setPeriod(next);
        writeQuotaUiState({ usagePeriod: next });
      }}
      state={
        snapshot.status === 'unavailable'
          ? { status: 'unavailable', failure: snapshot.failure, latest: null }
          : snapshot.status === 'live' && snapshot.failure && usage.status === 'ready'
            ? { ...usage, failure: usage.failure ?? snapshot.failure }
            : usage
      }
      tab={tab}
      search={search}
      onClearSearch={onClearSearch}
      resolvedTheme={resolvedTheme}
    />
  );
}

export interface QuotaUsageViewProps {
  snapshot?: QuotaPilotSnapshot | null;
  saving?: boolean;
  order?: LedgerGroup[];
  provider?: string;
  scope: string;
  onPick: OnPick;
  /** By provider (the scope's breakdown) or across providers (the sessions that crossed). */
  view?: UsageView;
  onView?: (view: UsageView) => void;
  cards: LensCard[];
  lens: string;
  onLens: (kind: string) => void;
  /** The product of an observed scope, '' otherwise: its counts, never a share. */
  observed?: string;
  period: UsagePeriod;
  onPeriod: (period: UsagePeriod) => void;
  state: QuotaPilotUsageResult;
  tab: QuotaTabId;
  search: string;
  onClearSearch?: () => void;
  resolvedTheme: ResolvedTheme;
  /** Injectable for tests; defaults to the real clock. */
  now?: number;
}

export function QuotaUsageView({
  snapshot,
  saving,
  order,
  scope,
  onPick,
  view = 'providers',
  onView,
  cards,
  lens,
  onLens,
  observed = '',
  period,
  onPeriod,
  state,
  tab,
  search,
  onClearSearch,
  resolvedTheme,
  now: nowProp,
}: QuotaUsageViewProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const tick = useNow(nowProp === undefined);
  const loading = state.status === 'loading';
  const report = state.status === 'ready' ? state.usage : state.latest;
  const crossable = report !== null && canCross(report);
  const crossing = view === 'crossing' && crossable;
  // Only a report of every provider carries legs; while one loads, a provider's or an account's
  // report is not drawn as crossings.
  const activityOnly = !crossing && (!!observed || !hasHistory(lens));
  // Keep the period buttons mounted while switching ranges. Old figures stay hidden.
  const usage = !crossing || state.status !== 'ready' || report?.mode === 'all' ? report : null;
  // The clock ticks by the minute; a report read since is newer, and nothing in it is in the future.
  const now = Math.max(nowProp ?? tick, report?.toMs ?? 0);
  // The last report supplies the picker only, never figures for a new filter.
  const drawn = state.status === 'ready' && usage
    ? usage.kind || (usage.range === '5h' ? '5h' : '7d')
    : lens;
  const views = onView && crossable && (tab === 'all' || crossing);
  // What a period needs in place of rows: why it failed, or that it holds nothing.
  const empty =
    state.status === 'unavailable' ||
    (state.status === 'ready' &&
      !state.usage.projects.length &&
      !state.usage.attempts.total &&
      (!state.usage.providers.length ||
        (!state.usage.known && !observed && waitingForReading(snapshot, tab))));
  const failure = state.status === 'loading' ? null : state.failure;
  // The line above the card keeps its place while a period loads or fails, without the old figures.
  const place = state.status !== 'ready' ? ({ visibility: 'hidden' } as const) : undefined;
  const asked = crossing || lens !== '5h' ? period : 'now';
  const message = empty &&
    (failure ? (
      <ReadProblem failure={failure} title={t(`quota_usage.failed_${asked}`)} />
    ) : (
      <EmptyReport
        snapshot={snapshot}
        saving={saving}
        tab={tab}
        title={t('quota_usage.empty_scope')}
      />
    ));
  const periods = (crossing || lens !== '5h') && (
    <div className={styles.segmented} role="group" aria-label={t('quota_usage.range_label')}>
      {USAGE_PERIODS.filter((p) => !activityOnly || p !== 'now').map((p) => (
        <button key={p} type="button" aria-pressed={period === p} onClick={() => onPeriod(p)}>
          {t(`quota_usage.period_${p}`)}
        </button>
      ))}
    </div>
  );

  return (
    <section className={styles.usage} aria-label={t('quota_usage.title')}>
      {report && report.providers.length > 0 ? (
        <div className={styles.viewBar}>
          {views && (
            <button
              type="button"
              className={styles.scopeChip}
              aria-pressed={crossing}
              onClick={() => onView(crossing ? 'providers' : 'crossing')}
            >
              {t('quota_usage.view_crossing')}
            </button>
          )}
          {!crossing && (
            <ScopeChips
              order={order}
              report={report}
              scope={scope}
              onPick={onPick}
              tab={tab}
              resolvedTheme={resolvedTheme}
            />
          )}
        </div>
      ) : (
        state.status === 'loading' && <Skeleton height={32} rounded={12} />
      )}
      {!crossing && cards.length > 0 && (
        <div className={styles.lens} role="group" aria-label={t('quota_usage.lens_label')}>
          {cards.filter((card) => scope !== ALL_SCOPE || card.kind === '7d').map((card) => {
            const label = kindLabel(t, card.kind, locale);
            const name = card.provider ? `${getTypeLabel(t, card.provider)} ${label}` : label;
            const known = card.known ?? 1;
            return (
              <button
                key={JSON.stringify([card.provider, card.kind])}
                type="button"
                className={styles.lensCard}
                aria-pressed={!card.provider && lens === card.kind}
                onClick={() => {
                  const group = report?.providers.find((p) => p.provider === card.provider);
                  const lone = group?.accounts.length === 1 && !group.observed;
                  if (card.provider) {
                    onPick(
                      lone ? group.accounts[0].id : providerScope(card.provider),
                      card.provider
                    );
                  }
                  onLens(card.kind);
                }}
              >
                <span className={styles.lensName}>{name}</span>
                <span className={styles.lensFigure}>
                  {known === 0 ? (
                    <strong>—</strong>
                  ) : (
                    <>
                      <span className={styles.lensUsed}>
                        {t('quota_usage.used_label')}{' '}
                        <strong>{figure(card.used)}%</strong>
                      </span>
                      <span>/ {card.capacity}%</span>
                    </>
                  )}
                  {card.stale && <span>{t('quota_ledger.stale_status')}</span>}
                </span>
                {!!card.unread?.length && (
                  <span className={styles.lensName}>
                    {t('quota_ledger.pool_unread', {
                      list: card.unread.join(t('quota_usage.list_separator')),
                    })}
                  </span>
                )}
                {!!card.excluded?.length && (
                  <span className={styles.lensName}>
                    {t('quota_ledger.pool_excluded', {
                      list: card.excluded.join(t('quota_usage.list_separator')),
                    })}
                  </span>
                )}
                <span className={styles.lensSegments} aria-hidden="true">
                  {card.segments.map((segment, index) => (
                    <i
                      key={index}
                      title={`${segment.label} ${segment.used === null ? '–' : `${figure(segment.used)}%`}`}
                    >
                      {segment.used !== null && (
                        <b
                          data-level={levelOf(100 - segment.used)}
                          style={{ width: `${segment.used}%` }}
                        />
                      )}
                    </i>
                  ))}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {usage?.mode === 'all' && crossing && (
        <span className={styles.muted} style={place}>
          {t('quota_usage.activity', {
            from: formatCalendarDay(usage.fromMs, locale),
            to: formatCalendarDay(usage.toMs, locale),
          })}
        </span>
      )}
      {usage ? (
        <div className={styles.report} aria-busy={loading || undefined}>
          {!empty && failure && <ReadProblem failure={failure} retained />}
          {(!empty || state.status === 'unavailable') && activityOnly && <div className={styles.observedSummary} style={place}>
            {activityOnly && !observed && <strong>{t('quota_usage.no_history')}</strong>}
            <span>
              {t('quota_usage.activity', {
                from: formatCalendarDay(usage.fromMs, locale),
                to: formatCalendarDay(usage.toMs, locale),
              })}
            </span>
            <strong>
              {t('quota_usage.observed_attempts', { count: usage.attempts.total })}
              {usage.attempts.failed > 0 &&
                ` · ${t('quota_usage.observed_failed', { count: usage.attempts.failed })}`}
              {` · ${t('quota_usage.crossing_replies', {
                count: usage.attempts.total - usage.attempts.failed,
              })}`}
            </strong>
            {observed && <span>{t('quota_usage.observed_note')}</span>}
          </div>}
          <UsageTable
            loading={loading}
            controls={periods}
            message={message}
            crossing={crossing ? { period, tab, resolvedTheme } : undefined}
            explanation={(!activityOnly || usage.composition.requests > 0) && (
              <div className={styles.method}>
                {!activityOnly && (
                  <p>
                    {t('quota_usage.activity', {
                      from: formatCalendarDay(usage.fromMs, locale),
                      to: formatCalendarDay(usage.toMs, locale),
                    })} ·{' '}
                    {t('quota_usage.observed_attempts', { count: usage.attempts.total })} ·{' '}
                    {t('quota_usage.observed_failed', { count: usage.attempts.failed })} ·{' '}
                    {t('quota_usage.crossing_replies', {
                      count: usage.attempts.total - usage.attempts.failed,
                    })}
                  </p>
                )}
                {usage.projects.length > 0 && <UsageTokens usage={usage} />}
                {!activityOnly && (
                  <>
                    <p>{t('quota_usage.method_quota')}</p>
                    {cards.length > 0 && <p>{t('quota_usage.method_cards')}</p>}
                    {usage.kind && (
                      <p>{t('quota_usage.method_model', { window: kindLabel(t, usage.kind) })}</p>
                    )}
                    {usage.mode !== 'account' && isWindowRange(usage.range) && (
                      <p>{t(windowKey('method_total', usage.range))}</p>
                    )}
                    {usage.range === '5h' && <p>{t('quota_usage.method_5h')}</p>}
                    {!isWindowRange(usage.range) && <p>{t('quota_usage.method_range')}</p>}
                    <p>{t('quota_usage.method_tier')}</p>
                    {usage.outside > 0 && (
                      <p>{t('quota_usage.outside')} · {t('quota_usage.outside_hint')}</p>
                    )}
                  </>
                )}
              </div>
            )}
            usage={usage}
            chartTitle={
              activityOnly
                ? undefined
                : (state.status === 'ready' ? usage.mode === 'all' : scope === ALL_SCOPE)
                  ? t('quota_usage.chart_all')
                  : t('quota_usage.chart_title', { window: kindLabel(t, drawn, locale) })
            }
            windowLabel={t(`quota_usage.col_share_${drawn}`, {
              defaultValue: t('quota_usage.col_share', { window: kindLabel(t, drawn, locale) }),
            })}
            lead={!activityOnly && usage.providers.length > 0 && <UsageChart usage={usage} />}
            search={search}
            now={now}
            onClearSearch={onClearSearch}
            tokensOnly={activityOnly}
          />
        </div>
      ) : state.status === 'unavailable' ? (
        message
      ) : (
        loading && (
          <div className={styles.skeleton} aria-busy={report ? true : undefined}>
            <Skeleton height={220} rounded={12} />
            <Skeleton height={260} rounded={12} />
          </div>
        )
      )}
    </section>
  );
}

/**
 * Whose usage: each provider's accounts added up, then each account, and among all providers the
 * providers together, which stand apart because their quotas are not in the same unit.
 */
function ScopeChips({
  order,
  report,
  scope,
  onPick,
  tab,
  resolvedTheme,
}: {
  order?: LedgerGroup[];
  report: QuotaPilotUsage;
  scope: string;
  onPick: OnPick;
  tab: QuotaTabId;
  resolvedTheme: ResolvedTheme;
}) {
  const { t } = useTranslation();
  // A provider with no account to pick (only its tokens, over a range) shows in the report, not here.
  const groups = report.providers
    .filter((p) => p.accounts.length > 0 && (tab === 'all' || p.provider === tab))
    .map((p) => ({
      ...p,
      accounts: inLedgerOrder(p.accounts, order?.find((g) => g.provider === p.provider)),
    }));
  if (
    tab !== 'all' &&
    groups.length === 1 &&
    groups[0].observed &&
    groups[0].accounts.length === 1
  ) {
    return null;
  }
  // Preserve a short comparison row for small pools. Larger inventories use one picker.
  if (groups.length > 3) {
    const options = groups.flatMap(({ accounts, provider, observed }) => {
      const name = getTypeLabel(t, provider);
      const total = {
        id: providerScope(provider),
        provider,
        text: observed ? name : `${name} · ${t('quota_usage.total')}`,
      };
      return [
        ...((accounts.length > 1 || observed) ? [total] : []),
        ...accounts.map((a) => ({
          id: a.id,
          provider,
          text: [name, a.label, a.offProxy ? t('quota_usage.account_removed') : planLabel(provider, a.plan)]
            .filter(Boolean).join(' · '),
        })),
      ];
    });
    options.unshift({ id: ALL_SCOPE, provider: '', text: t('quota_usage.all_providers') });
    return (
      <select
        className={styles.scopePicker}
        aria-label={t('quota_usage.scope_label')}
        value={options.findIndex((item) => item.id === scope)}
        onChange={(event) => {
          const item = options[Number(event.target.value)];
          if (item) onPick(item.id, item.provider);
        }}
      >
        {options.map((item, index) => (
          <option key={item.id} value={index}>{item.text}</option>
        ))}
      </select>
    );
  }
  return (
    <div className={styles.scopes} role="group" aria-label={t('quota_usage.scope_label')}>
      {groups.map(({ provider, accounts, observed }) => (
        <span key={provider} className={styles.scopeGroup}>
          {/* Only name the product where the global filter does not. */}
          {(accounts.length > 1 || observed) && (
            <button
              type="button"
              className={styles.scopeChip}
              aria-pressed={scope === providerScope(provider)}
              onClick={() => onPick(providerScope(provider), provider)}
            >
              <ProviderIcon provider={provider} resolvedTheme={resolvedTheme} />
              {observed && tab === 'all'
                ? getTypeLabel(t, provider)
                : groups.length > 1
                  ? `${getTypeLabel(t, provider)} ${t('quota_usage.total')}`
                  : t('quota_usage.total')}
            </button>
          )}
          {accounts.map((account) => (
            <button
              key={account.id}
              type="button"
              className={styles.scopeChip}
              aria-pressed={scope === account.id}
              data-off={account.offProxy ? 'true' : undefined}
              title={
                account.offProxy
                  ? t('quota_usage.account_removed')
                  : planLabel(provider, account.plan) || undefined
              }
              onClick={() => onPick(account.id, account.provider)}
            >
              {accounts.length === 1 && !observed && (
                <ProviderIcon provider={provider} resolvedTheme={resolvedTheme} />
              )}
              {account.label}
            </button>
          ))}
        </span>
      ))}
    </div>
  );
}

export function ProviderIcon({
  provider,
  resolvedTheme,
}: {
  provider: string;
  resolvedTheme: ResolvedTheme;
}) {
  const src = getAuthFileIcon(provider, resolvedTheme);
  if (!src) return null;
  return (
    <span
      className={styles.icon}
      style={
        isThemeSurfaceIconProvider(provider)
          ? { background: getThemeSurfaceIconBackground(resolvedTheme) }
          : undefined
      }
    >
      <img src={src} alt="" />
    </span>
  );
}
