/**
 * Forecast view: each provider's quota left over time, pooled over its accounts, and that line
 * continued at a chosen pace, with when the week runs out and when no account can serve; a picked
 * point tells when it serves again. Each card's Details switch adds each account's line, every
 * account full, the resets, how each stretch was known and the accounts' list. The window, Weekly or
 * a model's own week, is the page's, shared with the Usage view. The dashed line uses the
 * same local projection as Ledger so that their dates agree at the opening pace and range.
 */

import {
  accountRows,
  buildLedger,
  inLedgerOrder,
  inUse,
  poolOf,
  waitingForReading,
  windowStop,
  type LedgerGroup,
} from '../ledgerModel';
import { canReturn, type Policy } from '../accountChoice';
import { hasHistory } from '../usageLens';
import { EmptyReport, ReadProblem } from './QuotaReadState';
import { projectedTimeline } from '../pages/outlook';
import { Navigation, useVisitState } from '../visit';
import {
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { ReadFailure } from '@/services/api';
import { Skeleton } from '@/components/ui/Skeleton';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import type {
  QuotaPilotSnapshot,
  QuotaPilotPace,
  QuotaPilotTimeline,
  QuotaPilotTimelineProvider,
  QuotaPilotTimelineRange,
  QuotaPilotTimelineView,
  ResolvedTheme,
} from '@/types';
import { getTypeLabel } from '@/utils/providers';
import { providerRank, type QuotaTabId } from '../constants';
import { useQuotaPilotTimeline, type QuotaPilotTimelineResult } from '../hooks/useQuotaPilotUsage';
import {
  DEFAULT_PACE,
  LABEL_GAP,
  PACES,
  accountsAt,
  areaPath,
  around,
  dayTicks,
  forecastCapacity,
  lineD,
  linePoints,
  marksAt,
  marksIn,
  nearestStop,
  nowStop,
  paceOf,
  percentTicks,
  placeLabel,
  refillsAt,
  servesAgainAt,
  sourceOf,
  spansOf,
  startsLater,
  stepAt,
  stepD,
  stepPoints,
  stepStop,
  stopsOf,
  tOf,
  UNKNOWN_CODES,
  unknownLabels,
  xOf,
  yOf,
  type Box,
  type Frame,
  type Stop,
} from '../timelineModel';
import { readQuotaUiState, writeQuotaUiState } from '../uiState';
import {
  formatDay,
  formatDayTime,
  formatQuotaDeadline,
  resetText,
  formatTime,
  formatShare,
  kindLabel,
  poolStopText,
  windowStopText,
  modelOf,
  planLabel,
  providerColour,
} from '../usageFormat';
import { ProviderIcon } from './QuotaUsage';
import { BarCard } from './QuotaUsageBars';
import styles from './QuotaForecast.module.scss';

const RANGES: QuotaPilotTimelineRange[] = ['7d', '14d', '38d'];

/** Whether the page words a pace's unknown code; any other reads as unknown alone (ADR-0007). */
const known = (code: string) => (UNKNOWN_CODES as readonly string[]).includes(code);

export interface QuotaForecastProps {
  policy?: Policy | null;
  /** Omit for an already projected timeline. Null withholds projections while reading accounts. */
  snapshot?: QuotaPilotSnapshot | null;
  saving?: boolean;
  accountFailure?: ReadFailure | null;
  tab: QuotaTabId;
  search: string;
  resolvedTheme: ResolvedTheme;
  /** The window picked on the page (`7d`, `7d_fable`), shared with the Usage view. */
  kind: string;
  onKind: (kind: string) => void;
}

export function QuotaForecast(props: QuotaForecastProps) {
  // Opens on the 24-hour pace and the last week, whatever was picked before; each card's Details
  // switch stays as it was left.
  const [range, setRange] = useVisitState<QuotaPilotTimelineRange>('range', '7d');
  const [pace, setPace] = useVisitState<QuotaPilotPace>('pace', DEFAULT_PACE);
  const [details, setDetails] = useVisitState('forecastDetails', () => readQuotaUiState()?.forecastDetails ?? []);
  const state = useQuotaPilotTimeline(range);
  return (
    <QuotaForecastView
      {...props}
      range={range}
      onRange={setRange}
      pace={pace}
      onPace={setPace}
      details={details}
      onDetails={(provider, on) => {
        const next = details.filter((p) => p !== provider).concat(on ? [provider] : []);
        setDetails(next);
        writeQuotaUiState({ forecastDetails: next });
      }}
      state={state}
    />
  );
}

export interface QuotaForecastViewProps extends QuotaForecastProps {
  range: QuotaPilotTimelineRange;
  onRange: (range: QuotaPilotTimelineRange) => void;
  pace: QuotaPilotPace;
  onPace: (pace: QuotaPilotPace) => void;
  /** The providers whose card has Details on. */
  details: string[];
  onDetails: (provider: string, on: boolean) => void;
  state: QuotaPilotTimelineResult;
}

export function QuotaForecastView({
  policy,
  snapshot,
  saving,
  accountFailure,
  tab,
  search,
  resolvedTheme,
  kind,
  onKind,
  range,
  onRange,
  pace,
  onPace,
  details,
  onDetails,
  state,
}: QuotaForecastViewProps) {
  const { t, i18n } = useTranslation();
  const target = useContext(Navigation)?.visit.target;
  const failure = (state.status !== 'loading' && state.failure) || accountFailure;
  const history = state.status === 'ready' ? state.timeline : state.latest;
  const timeline = useMemo(
    () => snapshot === undefined ? history : projectedTimeline(snapshot, history, pace),
    [snapshot, history, pace]
  );
  // Anchor the chart to the read time even when the first estimate comes later.
  const now = timeline?.toMs ?? snapshot?.generatedAtMs ?? 0;
  const groups = useMemo(
    () => snapshot ? buildLedger(snapshot, tab, '', now, policy).groups : [],
    [snapshot, tab, now, policy]
  );
  const providers = (timeline?.providers ?? [])
    .filter((p) => p.views.length > 0 && (tab === 'all' || p.provider === tab))
    .sort(
      (a, b) =>
        providerRank(a.provider) - providerRank(b.provider) || a.provider.localeCompare(b.provider)
    );

  const empty = !providers.length || (
    waitingForReading(snapshot, tab) &&
    providers.every((p) => p.views.every((v) =>
      !v.pooled.length && !paceOf(v, pace)?.unknownAccounts.length
    ))
  );
  const group = snapshot?.providers[tab];
  const selected = group?.credentials.filter((c) =>
    target?.account ? c.id === target.account : !c.sameAs
  );
  const charted = providers.some((p) => p.views.some((v) => v.kind === kind));
  const reported = selected?.some((c) => c.windows.some((w) => w.kind === kind));
  const explicit = target?.kind === kind && reported;
  if (selected && explicit && !charted && (timeline || !hasHistory(kind))) {
    return (
      <article className={`${styles.card} ${styles.noHistory}`}>
        <h2 className={styles.name}>
          {getTypeLabel(t, tab)} · {kindLabel(t, kind)}
        </h2>
        {selected.map((account) => {
          const reading = account.windows.find((w) => w.kind === kind);
          return (
            <p key={account.id} className={styles.note}>
              {account.label || '•••'} · {reading
                ? t('quota_forecast.account_left', {
                    value: formatShare(reading.remaining, i18n.resolvedLanguage),
                  })
                : t('quota_ledger.not_reported')}
              {reading?.stale && ` · ${t('quota_ledger.stale_status')}`}
              {reading?.resetAtMs && ' · ' + resetText(t, reading.resetAtMs, now, i18n.resolvedLanguage)}
            </p>
          );
        })}
        <strong>{t('quota_usage.no_history')}</strong>
        <div className={styles.scopes}>
          {providers[0]?.views.map((v) => (
            <button type="button" className="btn btn-secondary" key={v.kind}
              onClick={() => onKind(v.kind)}>
              {kindLabel(t, v.kind)}
            </button>
          ))}
        </div>
      </article>
    );
  }

  return (
    <section className={styles.forecast} aria-label={t('quota_forecast.title')}>
      {!empty && (
        <div className={styles.toolbar}>
          <div className={styles.control}>
            <span className={styles.controlLabel} id="forecast-pace-label">
              {t('quota_forecast.speed')}
            </span>
            <div className={styles.segmented} role="group" aria-labelledby="forecast-pace-label">
              {PACES.map((p) => (
                <button key={p} type="button" aria-pressed={pace === p} onClick={() => onPace(p)}>
                  {t(`quota_forecast.pace_${p}`)}
                </button>
              ))}
            </div>
          </div>
          <div className={styles.control}>
            <span className={styles.controlLabel} id="forecast-range-label">
              {t('quota_forecast.history')}
            </span>
            <div className={styles.segmented} role="group" aria-labelledby="forecast-range-label">
              {RANGES.map((r) => (
                <button key={r} type="button" aria-pressed={range === r} onClick={() => onRange(r)}>
                  {t(`quota_forecast.range_${r}`)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {failure && !empty && <ReadProblem failure={failure} retained />}
      {failure && empty ? (
        <ReadProblem failure={failure} />
      ) : !timeline || (snapshot === null && !providers.length) ? (
        <div className={styles.skeleton} aria-hidden="true">
          <Skeleton height={420} rounded={12} />
        </div>
      ) : empty ? (
        <EmptyReport
          snapshot={snapshot}
          tab={tab}
          saving={saving}
          title={t('quota_forecast.empty_title')}
        />
      ) : (
        providers.map((p) => (
          <ProviderForecast
            key={p.provider}
            provider={p}
            group={groups.find((group) => group.provider === p.provider)}
            timeline={timeline}
            pace={pace}
            now={now}
            search={search}
            resolvedTheme={resolvedTheme}
            details={details.includes(p.provider)}
            account={target?.account}
            onDetails={(on) => onDetails(p.provider, on)}
            kind={kind}
            onKind={onKind}
          />
        ))
      )}
    </section>
  );
}

function ProviderForecast({
  group,
  account,
  provider,
  timeline,
  pace,
  now,
  search,
  resolvedTheme,
  details,
  onDetails,
  kind,
  onKind,
}: {
  group?: LedgerGroup;
  account?: string;
  provider: QuotaPilotTimelineProvider;
  timeline: QuotaPilotTimeline;
  pace: QuotaPilotPace;
  now: number;
  search: string;
  resolvedTheme: ResolvedTheme;
  details: boolean;
  onDetails: (on: boolean) => void;
  kind: string;
  onKind: (kind: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  // The page's window where the provider has it, else its week.
  const view =
    provider.views.find((v) => v.kind === kind) ??
    provider.views.find((v) => v.kind === '7d') ??
    provider.views[0];
  const model = view.kind === '7d' ? '' : modelOf(view.kind);
  const noteId = useId();
  const [explained, setExplained] = useState(false);
  const run = paceOf(view, pace);
  const active = view.accounts.filter((a) =>
    !a.removed && (!run?.projection || view.forecast.includes(a.id))
  );
  const measured = active.filter((a) => a.counted);
  const held = measured.length;
  // Membership comes from the model history even if its pace cannot be projected.
  // Ledger and Usage still count only the dedicated model limits.
  const eligible = (model || run?.projection) && group
    ? group.rows.filter((row) => active.some((a) => a.id === row.key))
    : [];
  const sharedOnly = accountRows(eligible).filter((row) =>
    inUse(row) && canReturn(row.access) && row.absent.includes(view.kind) &&
    measured.some((a) => a.id === row.key)
  );
  const pool = group && (run?.projection || model)
    ? poolOf(eligible, view.kind, !!group.choice?.limited, now, !!model)
    : group?.pools[view.kind];
  const off = group && !accountRows(group.rows).some(inUse);
  // A historical balance can outlive every live reading for this provider.
  const unread = group && !off && !pool && !group.noLimit.includes(view.kind) &&
    !accountRows(group.rows).some((row) => inUse(row) && row.windows.length);
  const reasonText = (code: string, accounts: string) =>
    t(`quota_forecast.unknown_${known(code) ? code : 'other'}`, { accounts });
  const reason = run?.unknown
    ? reasonText(
        run.unknown,
        unknownLabels(view, run, group?.rows).join(t('quota_usage.list_separator'))
      )
    : null;
  const named = run?.unknownAccounts.length ? reason : null;
  const scheduledOnly = !!run?.projection && forecastCapacity(view, run, now) === 0;
  const none =
    scheduledOnly || off || unread || pool?.capacity === 0 || (!pool && !view.pooled.length && !!named);
  const stop = pool?.stop;
  const blocked = stop && stop.kind !== view.kind;
  const stopped = stop || (run?.weekEmptyAtMs != null && run.weekEmptyAtMs <= now);
  const excluded = pool?.excluded.filter((row) =>
    stopped || !run?.unknownAccounts.includes(row.key)
  );
  const raw = !!pool && (!run || !!run.unknown || !!stop);
  const balance = raw ? pool.left / 100 : view.left;
  const capacity = raw ? pool.capacity : view.capacity * 100;
  const paceName = t(`quota_forecast.pace_${pace}`);
  const stamp = (ms: number) => `${formatDay(ms, locale)} ${formatTime(ms, locale)}`;
  const pauses = run?.projection?.pauses ?? (
    run?.emptyAtMs && run.backAtMs && run.emptyAtMs > now && run.emptyAtMs !== run.weekEmptyAtMs
      ? [{ start: run.emptyAtMs, end: run.backAtMs }]
      : []
  );
  const date = (ms: number) => formatQuotaDeadline(ms, locale);
  const returnNotes = Array.from(run?.projection?.returns ?? [], ([id, entry]) => {
    const label = entry.label || '•••';
    if (entry.at === null && scheduledOnly) {
      return (
        <p key={id}>
          {reasonText(entry.reason, label)}
          {startsLater(run, now) && ` · ${t('quota_forecast.excluded')}`}
        </p>
      );
    }
    return (
      <p key={id}>
        {label} · {entry.at === null
          ? t('quota_forecast.excluded')
          : t('quota_forecast.return_at', { when: date(entry.at) })}
      </p>
    );
  });
  const pausesByDay = new Map<string, string[]>();
  if (details) {
    for (const { start, end } of pauses) {
      const day = formatDay(start, locale);
      const until = day === formatDay(end, locale) ? formatTime(end, locale) : stamp(end);
      const span = t('quota_forecast.pause_times', { from: formatTime(start, locale), to: until });
      const times = pausesByDay.get(day) ?? [];
      times.push(span);
      pausesByDay.set(day, times);
    }
  }
  const observed = Math.min(...measured.map((a) => a.observedAtMs ?? 0));
  const marks = marksIn(view, timeline.fromMs, now);
  const resets = marks.filter((m) => m.mark === 'reset').length;
  const needle = search.trim().toLowerCase();
  const matched = needle
    ? new Set(
        view.accounts
          .filter((a) => `${a.label} ${a.id}`.toLowerCase().includes(needle))
          .map((a) => a.id)
      )
    : null;
  const listed = inLedgerOrder(view.accounts, group).filter((a) => !matched || matched.has(a.id));
  const days = Number.parseInt(timeline.range, 10);

  return (
    <article className={styles.card} aria-label={getTypeLabel(t, provider.provider)}>
      <header className={styles.cardHead}>
        <span className={styles.name}>
          <ProviderIcon provider={provider.provider} resolvedTheme={resolvedTheme} />
          <strong>{getTypeLabel(t, provider.provider)}</strong>
        </span>
        {provider.views.length > 1 && (
          <span
            className={styles.segmented}
            role="group"
            aria-label={t('quota_forecast.model_label')}
          >
            {provider.views.map((v) => (
              <button
                key={v.kind}
                type="button"
                aria-pressed={v.kind === view.kind}
                onClick={() => onKind(v.kind)}
              >
                {kindLabel(t, v.kind, locale)}
              </button>
            ))}
          </span>
        )}
        <span className={styles.detailsSwitch}>
          <ToggleSwitch
            name={`forecast-details-${provider.provider}`}
            checked={details}
            onChange={onDetails}
            label={<span className={styles.detailsLabel}>{t('quota_forecast.details')}</span>}
          />
        </span>
      </header>

      {scheduledOnly ? (
        <div className={styles.notes}>{returnNotes}</div>
      ) : none ? (
        <p className={styles.note}>
          {named ?? t(off ? 'quota_ledger.none_on' : unread
            ? 'quota_ledger.reason_unknown'
            : 'quota_ledger.no_window')}
        </p>
      ) : (
        <div className={styles.headline}>
          <button
            type="button"
            className={styles.balance}
            data-explain=""
            aria-controls={noteId}
            aria-expanded={explained}
            onClick={() => setExplained(!explained)}
          >
            <span className={styles.caption}>
              {model
                ? t(raw ? 'quota_forecast.family_left' : 'quota_forecast.left_title_model', { model })
                : t('quota_forecast.left_title')}
            </span>
            <span className={styles.big} data-blocked={!!stopped || undefined}>
              <span className={styles.bigValue}>
                {(raw ? pool.known : held) ? formatShare(balance, locale) : '—'}
              </span>
              <span className={styles.bigOf}> / {capacity}%</span>
            </span>
          </button>
          {stopped ? (
            <p className={styles.pace}>
              {stop
                ? poolStopText(t, stop, pool.left, view.kind, now, locale)
                : t('quota_ledger.health_exhausted')}
            </p>
          ) : run && (view.forecast.length > 0 || run.unknown) && (
            <p className={styles.pace}>
              {reason ?? (run.weekEmptyAtMs ? (
                <span>{t('quota_forecast.pace_runs_out', { when: date(run.weekEmptyAtMs) })}</span>
              ) : (
                <strong>
                  {run.projection?.untilMs
                    ? t('quota_forecast.access_ends', { when: stamp(run.projection.untilMs) })
                    : t('quota_forecast.pace_lasts', { when: stamp(timeline.untilMs) })}
                </strong>
              ))}
            </p>
          )}
        </div>
      )}
      {!none && model && pool && pool.left > balance * 100 + 0.001 && (
        <p className={styles.familyNote}>
          {t('quota_forecast.model_cap', {
            model,
            remaining: formatShare(pool.left / 100, locale),
            usable: formatShare(balance, locale),
          })}
        </p>
      )}
      {!!excluded?.length && (
        <p className={styles.note}>
          {t('quota_ledger.pool_excluded', {
            list: excluded.map((row) => row.label).join(t('quota_usage.list_separator')),
          })}
        </p>
      )}
      <div id={noteId} hidden={none || !explained} className={styles.method}>
        <p>{t('quota_forecast.method_size')}</p>
        <p>{t('quota_forecast.method_pace')}</p>
        <p>{t('quota_forecast.method_order')}</p>
        <p>{t('quota_forecast.method_lines')}</p>
      </div>
      {view.pooled.length === 0 ? (
        !named && <p className={styles.note}>
          {model
            ? t('quota_forecast.no_readings_model', { model })
            : t('quota_forecast.no_readings')}
        </p>
      ) : (
        <ForecastChart
          view={view}
          timeline={timeline}
          pace={pace}
          now={now}
          colour={
            blocked || (none && !scheduledOnly)
              ? 'var(--text-secondary)'
              : providerColour(provider.provider)
          }
          matched={matched}
          details={details}
          title={`${getTypeLabel(t, provider.provider)} ${model ? t('quota_forecast.left_title_model', { model }) : t('quota_forecast.left_title')}`}
        />
      )}

      <div className={styles.notes}>
        {!scheduledOnly && returnNotes}
        {!stopped && run?.weekBackAtMs && (
          <p className={styles.recovery}>
            {t('quota_forecast.return_at', { when: date(run.weekBackAtMs) })}
          </p>
        )}
        {!stopped && run?.emptyAtMs && run.backAtMs && run.emptyAtMs <= now && (
          <p>{t('quota_forecast.return_at', { when: stamp(run.backAtMs) })}</p>
        )}
        {blocked && <p>{t('quota_forecast.blocked_chart')}</p>}
        {!stopped && run && !run.unknown && (
          <p>
            {run.projection
              ? t(run.projection.basis === 'combined'
                  ? model ? 'quota_forecast.model_pace' : 'quota_forecast.combined_pace'
                  : 'quota_forecast.active_pace', { pace: paceName, model })
              : t('quota_forecast.pace_burn', { value: formatShare(run.burn, locale) })}
          </p>
        )}
        {pausesByDay.size > 0 && (
          <div className={styles.pauses}>
            <strong>{t('quota_forecast.pauses')}</strong>
            <dl>
              {[...pausesByDay].map(([day, spans]) => (
                <div key={day}>
                  <dt>{day}</dt>
                  <dd>{spans.map((span) => <span key={span}>{span}</span>)}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        {details && sharedOnly.length > 0 && (
          <p>{t('quota_forecast.shared_only', {
            accounts: sharedOnly.map((row) => row.label).join(t('quota_usage.list_separator')),
            model,
          })}</p>
        )}
        {details && held > 0 && observed > 0 && (
          <p>{t('quota_forecast.last_read', { when: formatDayTime(observed, locale) })}</p>
        )}
        {details && marks.length > 0 && (
          <p>
            {t('quota_forecast.seen', {
              days,
              list: [
                resets > 0 && t('quota_forecast.seen_resets', { count: resets }),
                marks.length > resets &&
                  t('quota_forecast.seen_limits', { count: marks.length - resets }),
              ]
                .filter(Boolean)
                .join(t('quota_usage.list_separator')),
            })}
          </p>
        )}
        {view.sinceMs > timeline.fromMs && view.pooled.length > 0 && (
          <p>
            {t('quota_forecast.since_note', { model, when: formatDayTime(view.sinceMs, locale) })}
          </p>
        )}
      </div>

      {/* The Ledger lists every account: here they show with Details, or to answer a search. */}
      {(details || matched || account) && (
        <ul className={styles.accounts} aria-label={t('quota_forecast.accounts_label')}>
          {listed.map((a) => {
            const row = group?.rows.find((r) => r.key === a.id);
            const rate = run?.projection?.rates.get(a.id);
            const ownStop = row && windowStop(row.windows, view.kind, now);
            const ownLeft = row?.windows.find((w) => w.kind === view.kind)?.remaining;
            const missing = unread && !a.removed;
            const own = a.marks.filter((m) => m.atMs >= timeline.fromMs && m.atMs <= now);
            const ownResets = own.filter((m) => m.mark === 'reset').length;
            const seen = [
              ownResets > 0 && t('quota_forecast.seen_resets', { count: ownResets }),
              own.length > ownResets &&
                t('quota_forecast.seen_limits', { count: own.length - ownResets }),
            ]
              .filter(Boolean)
              .join(t('quota_usage.list_separator'));
            return (
              <li key={a.id} aria-current={account === a.id || undefined}>
                <span className={styles.accountName}>
                  {a.label}
                  {a.plan && <small>{planLabel(provider.provider, a.plan)}</small>}
                </span>
                <span className={styles.accountLeft} data-quiet={missing || !a.counted || !!ownStop || undefined}>
                  {missing ? t('quota_ledger.not_reported') : a.counted
                    ? t('quota_forecast.account_left', { value: formatShare(ownStop && ownLeft !== undefined ? ownLeft / 100 : a.left, locale) })
                    : t('quota_forecast.account_unread')}
                </span>
                <span className={styles.accountNote}>
                  {ownStop ? windowStopText(t, ownStop, view.kind, now, locale) : a.removed
                    ? t('quota_forecast.account_removed', {
                        when: a.untilMs ? formatDayTime(a.untilMs, locale) : '—',
                      })
                    : !missing && a.resetAtMs
                      ? resetText(t, a.resetAtMs, now, locale)
                      : ''}
                  {details && rate !== undefined && (
                    <span className={`${styles.accountSeen} ${styles.accountRate}`}>
                      {t('quota_forecast.pace_burn', { value: formatShare(rate, locale) })}
                    </span>
                  )}
                  {seen && <span className={styles.accountSeen}>{seen}</span>}
                </span>
              </li>
            );
          })}
          {listed.length === 0 && <li className={styles.muted}>{t('quota_forecast.no_match')}</li>}
        </ul>
      )}
    </article>
  );
}

const PAD = { top: 20, right: 14, bottom: 24, left: 42 };

/** How the pooled line is drawn in each stretch, with Details on. */
const LOOK = { read: styles.lineRead, unread: styles.lineUnread, estimated: styles.lineEstimated };
const HEIGHT = 232;

/** The space a point takes on the chart, for the label to keep off. */
const dot = (x: number, y: number): Box => ({ x: x - 6, y: y - 6, width: 12, height: 12 });

function ForecastChart({
  view,
  timeline,
  pace,
  now,
  colour,
  matched,
  details,
  title,
}: {
  view: QuotaPilotTimelineView;
  timeline: QuotaPilotTimeline;
  pace: QuotaPilotPace;
  now: number;
  colour: string;
  matched: Set<string> | null;
  details: boolean;
  title: string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    if (el.clientWidth) setWidth(Math.max(240, el.clientWidth));
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(240, Math.round(entry.contentRect.width)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const run = paceOf(view, pace);
  const stops = useMemo(() => stopsOf(view, run, now), [view, run, now]);
  const deferred = startsLater(run, now);
  const missing = deferred && !view.capacity;
  const historyEnd = missing ? view.pooled[view.pooled.length - 1][0] - 1 : now;
  // A pick is a time, so it stays put when the timeline is read again or the pace changes.
  const [picked, setPicked] = useVisitState<number | null>(`point:${title}`, null);
  const [hovered, setHovered] = useState<number | null>(null);
  // The keyboard is on the chart; a press of the pointer hands the card back to the pointer.
  const [focused, setFocused] = useState(false);
  const chosen = picked !== null ? nearestStop(stops, picked) : nowStop(stops, now);
  // At rest the chart says nothing of one moment: a point's card shows while it is pointed at or
  // the keyboard is on it, and stays while it is picked.
  const shown =
    hovered !== null && hovered < stops.length
      ? hovered
      : picked !== null || focused
        ? chosen
        : null;

  // Prefer weekly exhaustion over an earlier interruption when both fall within the chart.
  const firstEmpty = run?.weekEmptyAtMs ?? run?.emptyAtMs;
  const empty = firstEmpty && firstEmpty > now ? firstEmpty : null;
  const emptyText =
    empty === null
      ? ''
      : t(
          empty === run?.projection?.untilMs
            ? 'quota_forecast.access_ends'
            : empty === run?.weekEmptyAtMs ? 'quota_forecast.runs_out' : 'quota_forecast.empty_mark',
          { when: `${formatDay(empty, locale)} ${formatTime(empty, locale)}` }
        );
  const showLabel = details && width >= 400;
  const emptyRef = useRef<SVGTextElement>(null);
  // The words' measured size, their top from the baseline; guessed until the page has drawn them.
  const [measured, setMeasured] = useState({ text: '', width: 0, height: 0, top: 0 });
  useLayoutEffect(() => {
    const text = emptyRef.current;
    if (!text) return;
    const b = text.getBBox();
    const top = b.y - text.y.baseVal[0].value;
    setMeasured({ text: emptyText, width: b.width, height: b.height, top });
  }, [emptyText, showLabel]);
  const size =
    measured.text === emptyText ? measured : { width: emptyText.length * 6, height: 13, top: -10 };

  // Everything drawn, in pixels; the label's place depends on the lines and points, so it is worked
  // out only when something drawn changes, not as the pointer moves.
  const drawn = useMemo(() => {
    const capacityTop = Math.max(
      view.capacity,
      view.forecast.length,
      ...view.pooled.map((p) => p[2])
    );
    const { max, ticks } = percentTicks(capacityTop);
    const f: Frame = {
      width,
      height: HEIGHT,
      pad: PAD,
      from: timeline.fromMs,
      to: timeline.untilMs,
      max,
    };
    const since = Math.max(view.sinceMs, timeline.fromMs);
    const nowX = xOf(f, now);
    const pooled = stepPoints(f, view.pooled, since, historyEnd);
    const ahead = run && run.points.length > 1 ? linePoints(f, run.points) : [];
    const accounts = details
      ? view.accounts
          .filter((a) => a.counted && (!matched || matched.has(a.id)))
          .map((a) => ({
            id: a.id,
            corners: stepPoints(
              f,
              a.points,
              Math.max(since, a.points[0]?.[0] ?? since),
              Math.min(now, a.untilMs ?? now)
            ),
          }))
      : [];
    const changes = new Set(run?.projection?.expires?.values());
    if (!deferred) changes.add(now);
    run?.projection?.returns?.forEach(({ at }) => {
      if (at !== null) changes.add(at);
    });
    const capacity = details
      ? [
          stepPoints(
            f,
            view.pooled.map((p) => [p[0], p[2]]),
            since,
            historyEnd
          ),
          view.forecast.length > 0
            ? stepPoints(
                f,
                [...changes]
                  .sort((a, b) => a - b)
                  .map((at) => [at, forecastCapacity(view, run, at)]),
                now,
                timeline.untilMs
              )
            : [],
        ]
      : [];
    const marks = (details ? marksIn(view, since, now) : []).map((m) => ({
      ...m,
      x: xOf(f, m.atMs),
      y: yOf(f, stepAt(view.pooled, m.atMs) ?? 0),
    }));
    const point =
      run && empty !== null
        ? { x: xOf(f, empty), y: yOf(f, stepAt(run.points, empty) ?? 0) }
        : null;
    const label =
      !showLabel ? null : point &&
      placeLabel(
        f,
        point.x,
        point.y,
        size.width,
        size.height,
        // The pool's line and the pace's are never crossed; Details' fainter lines break around it.
        [pooled, ahead],
        [
          dot(point.x, point.y),
          dot(nowX, yOf(f, stepAt(view.pooled, now) ?? 0)),
          ...marks.map((m) => dot(m.x, m.y)),
        ],
        nowX
      );
    return { f, ticks, since, nowX, pooled, ahead, accounts, capacity, marks, point, label };
  }, [
    view, run, timeline, now, width, details, showLabel, matched, empty, size.width, size.height,
    deferred, historyEnd,
  ]);
  const { f, ticks, since, nowX, pooled, ahead, accounts, capacity, marks, point, label } = drawn;
  const spans = details ? spansOf(since, historyEnd, view.unread, view.estimated) : [];
  const stop: Stop | undefined = shown === null ? undefined : stops[shown];
  const mask = `forecast-label-${useId().replace(/[^\w-]/g, '')}`;
  const faint = label ? `url(#${mask})` : undefined;

  const card = stop ? cardOf(stop) : null;
  // The keyboard's stop names its point whether or not the card shows.
  const named = stops[chosen] ? cardOf(stops[chosen]) : null;
  function cardOf(s: Stop) {
    const source = sourceOf(view, s, now);
    const sourceText =
      source.kind === 'unread'
        ? source.read === 0
          ? t('quota_forecast.source_unread_none')
          : t('quota_forecast.source_unread', { read: source.read, of: source.of })
        : source.kind === 'forecast'
          ? t('quota_forecast.pace_head', { pace: t(`quota_forecast.pace_${pace}`) })
          : t(`quota_forecast.source_${source.kind}`);
    const accounts = accountsAt(view, run, s)
      .map((a) => `${a.label} ${formatShare(a.left, locale)}`)
      .join(t('quota_usage.list_separator'));
    const events = s.forecast
      ? refillsAt(view, run, s).map((label) => t('quota_forecast.event_refill', { account: label }))
      : marksAt(view, stops, stops.indexOf(s)).map((m) =>
          t(`quota_forecast.event_${m.mark}`, {
            account: m.label,
            before: formatShare(m.before, locale),
            after: formatShare(m.after, locale),
          })
        );
    const when =
      s.t === now
        ? `${t('quota_forecast.now')} · ${formatDayTime(s.t, locale)}`
        : formatDayTime(s.t, locale);
    const noEstimate = s.t === now && deferred;
    const waitingUntil =
      run?.projection && !s.capacity && s.t >= now && run.backAtMs && s.t < run.backAtMs
        ? run.backAtMs
        : null;
    const figure = s.capacity > 0
      ? t('quota_forecast.account_left', { value: formatShare(s.left, locale) }) +
        ' · ' + t('quota_forecast.accounts', { count: s.capacity })
      : waitingUntil
        ? t('quota_forecast.return_at', { when: formatQuotaDeadline(waitingUntil, locale) })
        : t(s.forecast ? 'quota_ledger.none_on' : 'quota_ledger.not_reported');
    const back = waitingUntil ? null : servesAgainAt(run, s);
    return {
      when,
      figure,
      sourceText: noEstimate
        ? (s.capacity ? `${sourceText} · ` : '') + t('quota_forecast.unknown_other')
        : sourceText,
      accounts,
      events: events.join(t('quota_usage.list_separator')),
      back: back === null ? null : formatDayTime(back, locale),
    };
  }

  const pick = (index: number | null) => {
    if (index === null || !stops[index]) return;
    setPicked(stops[index].t);
    setHovered(null);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && (picked !== null || focused || hovered !== null)) {
      e.preventDefault();
      setPicked(null);
      setHovered(null);
      setFocused(false);
      return;
    }
    const next = stepStop(stops, chosen, e.key);
    if (next === null) return;
    e.preventDefault();
    pick(next);
  };
  const stopAt = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return nearestStop(stops, tOf(f, ((e.clientX - rect.left) / rect.width) * width));
  };

  // With Details on, the legend names only what this chart draws.
  const legend = (
    [
      [LOOK.read, 'legend_read', spans.some((s) => s.look === 'read')],
      [LOOK.unread, 'legend_unread', spans.some((s) => s.look === 'unread')],
      [LOOK.estimated, 'legend_estimated', spans.some((s) => s.look === 'estimated')],
      [styles.account, 'legend_account', accounts.some((a) => a.corners.length > 0)],
      [styles.forecastLine, 'legend_forecast', ahead.length > 0],
      [styles.capacity, 'legend_capacity', capacity.some((c) => c.length > 0)],
      [styles.markReset, 'legend_reset', marks.some((m) => m.mark === 'reset')],
      [styles.markLimit, 'legend_limit', marks.some((m) => m.mark !== 'reset')],
    ] as const
  ).filter(([, , on]) => details && on);

  return (
    <div className={styles.chartBlock} style={{ '--line': colour } as CSSProperties}>
      <div
        ref={box}
        className={styles.chart}
        role="slider"
        tabIndex={0}
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, stops.length - 1)}
        aria-valuenow={chosen}
        aria-valuetext={named ? `${named.when}: ${named.figure} · ${named.sourceText}` : undefined}
        onKeyDown={onKey}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onPointerMove={(e) => stops.length && setHovered(stopAt(e))}
        onPointerLeave={() => setHovered(null)}
        onClick={(e) => {
          setFocused(false);
          setHovered(null);
          if (!stops.length) return;
          // Picking the picked point again lets it go.
          const at = stopAt(e);
          if (picked !== null && at === chosen) setPicked(null);
          else pick(at);
        }}
      >
        <svg width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true">
          {label && (
            <mask id={mask} maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={HEIGHT}>
              <rect width={width} height={HEIGHT} fill="white" />
              <rect
                x={label.x - LABEL_GAP}
                y={label.y - LABEL_GAP}
                width={label.width + 2 * LABEL_GAP}
                height={label.height + 2 * LABEL_GAP}
                fill="black"
              />
            </mask>
          )}
          {ticks.map((v) => (
            <g key={v}>
              <line
                className={styles.grid}
                x1={PAD.left}
                x2={width - PAD.right}
                y1={yOf(f, v)}
                y2={yOf(f, v)}
                mask={faint}
              />
              <text className={styles.axis} x={PAD.left - 6} y={yOf(f, v) + 3.5} textAnchor="end">
                {formatShare(v, locale)}
              </text>
            </g>
          ))}
          {dayTicks(f).map((d) => (
            <text key={d} className={styles.axis} x={xOf(f, d)} y={HEIGHT - 6} textAnchor="middle">
              {formatDay(d, locale)}
            </text>
          ))}
          {capacity.map((c, i) => (
            <path key={i} className={styles.capacity} d={stepD(c)} mask={faint} />
          ))}
          <path className={styles.area} d={areaPath(f, view.pooled, since, historyEnd)} />
          {accounts.map((a) => (
            <path
              key={a.id}
              className={matched ? styles.accountMatched : styles.account}
              d={stepD(a.corners)}
              mask={faint}
            />
          ))}
          {details ? (
            spans.map((s) => (
              <path
                key={`${s.look}${s.from}`}
                className={LOOK[s.look]}
                d={stepD(stepPoints(f, view.pooled, s.from, s.to))}
              />
            ))
          ) : (
            <path className={styles.lineRead} d={stepD(pooled)} />
          )}
          {ahead.length > 0 && <path className={styles.forecastLine} d={lineD(ahead)} />}
          {/* Now's line, and the picked point's below, break where they would run through the label. */}
          {around(nowX, PAD.top - 6, HEIGHT - PAD.bottom, label).map(([y1, y2]) => (
            <line key={y1} className={styles.now} x1={nowX} x2={nowX} y1={y1} y2={y2} />
          ))}
          <text className={styles.nowLabel} x={nowX} y={PAD.top - 9} textAnchor="middle">
            {t('quota_forecast.now')}
          </text>
          {marks.map((m) => (
            <circle
              key={`${m.label}${m.atMs}`}
              className={m.mark === 'reset' ? styles.markReset : styles.markLimit}
              cx={m.x}
              cy={m.y}
              r={3.5}
            />
          ))}
          {point && (
            <g className={styles.runOut}>
              <circle cx={point.x} cy={point.y} r={5} />
              {label && <text
                ref={emptyRef}
                x={label.x + label.width / 2}
                y={label.y - size.top}
                textAnchor="middle"
              >
                {emptyText}
              </text>}
            </g>
          )}
          {stop && (
            <g className={styles.cursor}>
              {around(xOf(f, stop.t), PAD.top, HEIGHT - PAD.bottom, label).map(([y1, y2]) => (
                <line key={y1} x1={xOf(f, stop.t)} x2={xOf(f, stop.t)} y1={y1} y2={y2} />
              ))}
              {!(missing && stop.t === now) && (
                <circle cx={xOf(f, stop.t)} cy={yOf(f, stop.left)} r={4} />
              )}
            </g>
          )}
        </svg>
      </div>
      {legend.length > 0 && (
        <ul className={styles.legend}>
          {legend.map(([look, key]) => (
            <li key={key}>
              {look === styles.markReset || look === styles.markLimit ? (
                <svg width="10" height="10" aria-hidden="true">
                  <circle className={look} cx="5" cy="5" r="3.5" />
                </svg>
              ) : (
                <svg width="22" height="8" aria-hidden="true">
                  <line className={look} x1="1" x2="21" y1="4" y2="4" />
                </svg>
              )}
              {t(`quota_forecast.${key}`)}
            </li>
          ))}
        </ul>
      )}
      {card && (
        // Pointed at, the card floats; with a point picked it takes its place in the page, covers
        // nothing, and the point pointed at borrows it.
        <div className={styles.pop} data-pinned={picked !== null ? '' : undefined}>
          <BarCard
            title={card.when}
            figure={card.figure}
            rows={[
              { label: t('quota_forecast.card_source'), value: card.sourceText },
              { label: t('quota_forecast.card_accounts'), value: card.accounts },
              { label: t('quota_forecast.card_events'), value: card.events },
              ...(card.back ? [{ label: t('quota_forecast.serves_again'), value: card.back }] : []),
            ]}
          />
        </div>
      )}
    </div>
  );
}
