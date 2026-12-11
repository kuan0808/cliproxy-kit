/**
 * Forecast view: each provider's quota left over time, pooled over its accounts, and that line
 * continued at a chosen pace, with when the week runs out, when it serves again and when no account
 * can serve. Figures come from quota-pilot's timeline route; the dashed line is a pace continued,
 * not a prediction, and the view says how it is made at the bottom.
 */

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/Skeleton';
import type {
  QuotaPilotPace,
  QuotaPilotTimeline,
  QuotaPilotTimelineProvider,
  QuotaPilotTimelineRange,
  QuotaPilotTimelineView,
  ResolvedTheme,
} from '@/types';
import { QUOTA_TAB_ORDER, type QuotaTabId } from '../constants';
import { useQuotaPilotTimeline, type QuotaPilotTimelineResult } from '../hooks/useQuotaPilotUsage';
import {
  DEFAULT_PACE,
  LABEL_LINE,
  PACES,
  accountsAt,
  areaPath,
  dayTicks,
  labelAt,
  linePath,
  marksAt,
  marksIn,
  mixedPlans,
  nearestStop,
  nowStop,
  paceOf,
  percentTicks,
  refillsAt,
  sourceOf,
  spansOf,
  stepAt,
  stepPath,
  stepStop,
  stopsOf,
  tOf,
  xOf,
  yOf,
  type Frame,
  type Stop,
} from '../timelineModel';
import {
  failureText,
  formatDay,
  formatDayTime,
  formatShare,
  formatTime,
  providerColour,
  providerTitle,
} from '../usageFormat';
import { ProviderIcon } from './QuotaUsage';
import { BarCard } from './QuotaUsageBars';
import styles from './QuotaForecast.module.scss';

const RANGES: QuotaPilotTimelineRange[] = ['7d', '14d', '38d'];

const rank = (provider: string) => {
  const index = QUOTA_TAB_ORDER.indexOf(provider);
  return index === -1 ? QUOTA_TAB_ORDER.length : index;
};

export interface QuotaForecastProps {
  tab: QuotaTabId;
  search: string;
  resolvedTheme: ResolvedTheme;
}

export function QuotaForecast(props: QuotaForecastProps) {
  // Opens on the 24-hour pace and the last week, whatever was picked before.
  const [range, setRange] = useState<QuotaPilotTimelineRange>('7d');
  const [pace, setPace] = useState<QuotaPilotPace>(DEFAULT_PACE);
  const state = useQuotaPilotTimeline(range);
  return (
    <QuotaForecastView
      {...props}
      range={range}
      onRange={setRange}
      pace={pace}
      onPace={setPace}
      state={state}
    />
  );
}

export interface QuotaForecastViewProps extends QuotaForecastProps {
  range: QuotaPilotTimelineRange;
  onRange: (range: QuotaPilotTimelineRange) => void;
  pace: QuotaPilotPace;
  onPace: (pace: QuotaPilotPace) => void;
  state: QuotaPilotTimelineResult;
}

export function QuotaForecastView({
  tab,
  search,
  resolvedTheme,
  range,
  onRange,
  pace,
  onPace,
  state,
}: QuotaForecastViewProps) {
  const { t } = useTranslation();
  const timeline = state.status === 'ready' ? state.timeline : state.latest;
  // Now is when the timeline was read: the forecast starts there. It is read again every minute.
  const now = timeline?.toMs ?? 0;
  const providers = (timeline?.providers ?? [])
    .filter((p) => p.views.length > 0 && (tab === 'all' || p.provider === tab))
    .sort((a, b) => rank(a.provider) - rank(b.provider) || a.provider.localeCompare(b.provider));

  return (
    <section className={styles.forecast} aria-label={t('quota_forecast.title')}>
      <div className={styles.toolbar}>
        <div className={styles.control}>
          <span className={styles.controlLabel} id="forecast-pace-label">
            {t('quota_forecast.pace_label')}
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
            {t('quota_forecast.range_label')}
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
      {/* A failed read with a chart still drawn: this range's last one, or another range's. */}
      {state.status !== 'loading' && timeline && state.failure && (
        <p className={styles.notUpdated} role="status">
          {t('quota_pilot.not_updated', { why: failureText(t, state.failure) })}
        </p>
      )}
      {!timeline ? (
        state.status === 'unavailable' ? (
          <EmptyState
            title={t('quota_forecast.unavailable_title')}
            description={t('quota_forecast.unavailable_desc', {
              why: failureText(t, state.failure),
            })}
          />
        ) : (
          <div className={styles.skeleton} aria-hidden="true">
            <Skeleton height={420} rounded={12} />
          </div>
        )
      ) : providers.length === 0 ? (
        <EmptyState
          title={t('quota_forecast.empty_title')}
          description={t('quota_forecast.empty_desc')}
        />
      ) : (
        providers.map((p) => (
          <ProviderForecast
            key={p.provider}
            provider={p}
            timeline={timeline}
            pace={pace}
            now={now}
            search={search}
            resolvedTheme={resolvedTheme}
          />
        ))
      )}
      <details className={styles.method}>
        <summary>{t('quota_forecast.method_title')}</summary>
        <p>{t('quota_forecast.method_pace')}</p>
        <p>{t('quota_forecast.method_order')}</p>
        <p>{t('quota_forecast.method_size')}</p>
        <p>{t('quota_forecast.method_lines')}</p>
      </details>
    </section>
  );
}

/** A model's name from its week's kind: `7d_fable` is Fable. */
const modelOf = (kind: string) => providerTitle(kind.replace(/^7d_/, ''));

function ProviderForecast({
  provider,
  timeline,
  pace,
  now,
  search,
  resolvedTheme,
}: {
  provider: QuotaPilotTimelineProvider;
  timeline: QuotaPilotTimeline;
  pace: QuotaPilotPace;
  now: number;
  search: string;
  resolvedTheme: ResolvedTheme;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const [kind, setKind] = useState('7d');
  const view = provider.views.find((v) => v.kind === kind) ?? provider.views[0];
  const model = view.kind === '7d' ? '' : modelOf(view.kind);
  const run = paceOf(view, pace);
  const held = view.accounts.filter((a) => a.counted && !a.removed).length;
  const marks = marksIn(view, timeline.fromMs, now);
  const resets = marks.filter((m) => m.mark === 'reset').length;
  const plans = mixedPlans(view);
  const needle = search.trim().toLowerCase();
  const matched = needle
    ? new Set(
        view.accounts
          .filter((a) => `${a.label} ${a.id}`.toLowerCase().includes(needle))
          .map((a) => a.id)
      )
    : null;
  const listed = view.accounts.filter((a) => !matched || matched.has(a.id));
  const days = Number.parseInt(timeline.range, 10);

  return (
    <article className={styles.card} aria-label={providerTitle(provider.provider)}>
      <header className={styles.cardHead}>
        <span className={styles.name}>
          <ProviderIcon provider={provider.provider} resolvedTheme={resolvedTheme} />
          <strong>{providerTitle(provider.provider)}</strong>
          <span className={styles.muted}>{t('quota_forecast.accounts', { count: held })}</span>
        </span>
        {provider.views.length > 1 && (
          <span className={styles.chips} role="group" aria-label={t('quota_forecast.model_label')}>
            {provider.views.map((v) => (
              <button
                key={v.kind}
                type="button"
                aria-pressed={v.kind === view.kind}
                onClick={() => setKind(v.kind)}
              >
                {v.kind === '7d' ? t('quota_forecast.all_models') : modelOf(v.kind)}
              </button>
            ))}
          </span>
        )}
      </header>

      <div className={styles.headline}>
        <div>
          <span className={styles.caption}>
            {model
              ? t('quota_forecast.left_title_model', { model })
              : t('quota_forecast.left_title')}
          </span>
          <div className={styles.big}>
            <span className={styles.bigValue}>{held > 0 ? formatShare(view.left) : '—'}</span>
            <span className={styles.bigOf}>
              {t('quota_ledger.of_capacity', { capacity: Math.round(view.capacity * 100) })}
            </span>
          </div>
        </div>
        {run && view.forecast.length > 0 && (
          <dl className={styles.pace}>
            <dt>{t('quota_forecast.pace_head', { pace: t(`quota_forecast.pace_${pace}`) })}</dt>
            <dd className={styles.burn}>
              {run.burn > 0
                ? t('quota_forecast.burn', { value: formatShare(run.burn) })
                : t('quota_forecast.idle')}
            </dd>
            <dd data-tone={run.weekEmptyAtMs ? 'empty' : undefined}>
              {run.weekEmptyAtMs
                ? t('quota_forecast.runs_out', { when: formatDayTime(run.weekEmptyAtMs, locale) })
                : t('quota_forecast.lasts', { when: formatDayTime(timeline.untilMs, locale) })}
            </dd>
            {run.weekEmptyAtMs && run.weekBackAtMs && (
              <dd>
                {t('quota_forecast.serves_again', {
                  when: formatDayTime(run.weekBackAtMs, locale),
                })}
              </dd>
            )}
          </dl>
        )}
      </div>

      {view.pooled.length === 0 ? (
        <p className={styles.note}>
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
          colour={providerColour(provider.provider)}
          matched={matched}
          title={`${providerTitle(provider.provider)} ${model ? t('quota_forecast.left_title_model', { model }) : t('quota_forecast.left_title')}`}
        />
      )}

      <div className={styles.notes}>
        <p>
          {t('quota_forecast.seen', {
            days,
            list: [
              t('quota_forecast.seen_resets', { count: resets }),
              t('quota_forecast.seen_limits', { count: marks.length - resets }),
            ].join(t('quota_usage.list_separator')),
          })}
        </p>
        {view.sinceMs > timeline.fromMs && view.pooled.length > 0 && (
          <p>
            {t('quota_forecast.since_note', { model, when: formatDayTime(view.sinceMs, locale) })}
          </p>
        )}
        {plans.length > 0 && (
          <p>
            {t('quota_forecast.plans_differ', {
              list: plans.join(t('quota_usage.list_separator')),
            })}
          </p>
        )}
      </div>

      <ul className={styles.accounts} aria-label={t('quota_forecast.accounts_label')}>
        {listed.map((a) => {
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
            <li key={a.id}>
              <span className={styles.accountName}>
                {a.label}
                {a.plan && <small>{a.plan}</small>}
              </span>
              <span className={styles.accountLeft} data-quiet={!a.counted || undefined}>
                {a.counted
                  ? t('quota_forecast.account_left', { value: formatShare(a.left) })
                  : t('quota_forecast.account_unread')}
              </span>
              <span className={styles.accountNote}>
                {a.removed
                  ? t('quota_forecast.account_removed', {
                      when: a.untilMs ? formatDayTime(a.untilMs, locale) : '—',
                    })
                  : a.resetAtMs
                    ? t('quota_usage.resets_at', { when: formatDayTime(a.resetAtMs, locale) })
                    : ''}
                {seen && <span className={styles.accountSeen}>{seen}</span>}
              </span>
            </li>
          );
        })}
        {listed.length === 0 && <li className={styles.muted}>{t('quota_forecast.no_match')}</li>}
      </ul>
    </article>
  );
}

const PAD = { top: 20, right: 14, bottom: 24, left: 42 };

/** How the pooled line is drawn in each stretch. */
const LOOK = { read: styles.lineRead, unread: styles.lineUnread, estimated: styles.lineEstimated };
const HEIGHT = 232;

function ForecastChart({
  view,
  timeline,
  pace,
  now,
  colour,
  matched,
  title,
}: {
  view: QuotaPilotTimelineView;
  timeline: QuotaPilotTimeline;
  pace: QuotaPilotPace;
  now: number;
  colour: string;
  matched: Set<string> | null;
  title: string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(240, Math.round(entry.contentRect.width)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const run = paceOf(view, pace);
  const stops = useMemo(() => stopsOf(view, run, now), [view, run, now]);
  // A pick is a time, so it stays put when the timeline is read again or the pace changes.
  const [picked, setPicked] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const chosen = picked !== null ? nearestStop(stops, picked) : nowStop(stops, now);
  const shown = hovered !== null && hovered < stops.length ? hovered : chosen;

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
  const spans = spansOf(since, now, view.unread, view.estimated);
  const capacityLine = view.pooled.map((p) => [p[0], p[2]]);
  const stop: Stop | undefined = stops[shown];
  const nowX = xOf(f, now);
  // When no account can serve and when one can again: marked on the forecast line, its label
  // kept inside the plot.
  const empty = run?.emptyAtMs ?? null;
  const back = run?.backAtMs ?? null;
  const dayTime = (ms: number) => `${formatDay(ms, locale)} ${formatTime(ms, locale)}`;
  const emptyLines =
    empty === null
      ? []
      : [
          `${t('quota_forecast.empty_mark')} ${dayTime(empty)}`,
          ...(back === null ? [] : [t('quota_forecast.serves_again', { when: dayTime(back) })]),
        ];
  const emptyText = emptyLines.join('\n');
  const emptyRef = useRef<SVGTextElement>(null);
  // The label's measured size, its top from its first baseline, for the plate behind it.
  const [emptyBox, setEmptyBox] = useState({ width: 0, top: 0, height: 0 });
  useLayoutEffect(() => {
    const text = emptyRef.current;
    if (!text) return;
    const box = text.getBBox();
    setEmptyBox({ width: box.width, top: box.y - text.y.baseVal[0].value, height: box.height });
  }, [emptyText]);
  const emptyX = empty === null ? 0 : xOf(f, empty);
  const emptyY = run && empty !== null ? yOf(f, stepAt(run.points, empty) ?? 0) : 0;
  const emptyLabel = labelAt(f, emptyX, emptyY, emptyBox.width, emptyLines.length);

  const card = stop ? cardOf(stop) : null;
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
      .map((a) => `${a.label} ${formatShare(a.left)}`)
      .join(t('quota_usage.list_separator'));
    const events = s.forecast
      ? refillsAt(view, run, s).map((label) => t('quota_forecast.event_refill', { account: label }))
      : marksAt(view, stops, stops.indexOf(s)).map((m) =>
          t(`quota_forecast.event_${m.mark}`, {
            account: m.label,
            before: formatShare(m.before),
            after: formatShare(m.after),
          })
        );
    const when =
      s.t === now
        ? `${t('quota_forecast.now')} · ${formatDayTime(s.t, locale)}`
        : formatDayTime(s.t, locale);
    const figure = `${formatShare(s.left)} ${t('quota_ledger.of_capacity', { capacity: Math.round(s.capacity * 100) })}`;
    return {
      when,
      figure,
      sourceText,
      accounts,
      events: events.join(t('quota_usage.list_separator')),
    };
  }

  const pick = (index: number | null) => {
    if (index === null || !stops[index]) return;
    setPicked(stops[index].t);
    setHovered(null);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = stepStop(stops, chosen, e.key);
    if (next === null) return;
    e.preventDefault();
    pick(next);
  };
  const stopAt = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return nearestStop(stops, tOf(f, ((e.clientX - rect.left) / rect.width) * width));
  };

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
        aria-valuetext={card ? `${card.when}: ${card.figure} · ${card.sourceText}` : undefined}
        onKeyDown={onKey}
        onPointerMove={(e) => stops.length && setHovered(stopAt(e))}
        onPointerLeave={() => setHovered(null)}
        onClick={(e) => stops.length && pick(stopAt(e))}
      >
        <svg width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true">
          {ticks.map((v) => (
            <g key={v}>
              <line
                className={styles.grid}
                x1={PAD.left}
                x2={width - PAD.right}
                y1={yOf(f, v)}
                y2={yOf(f, v)}
              />
              <text className={styles.axis} x={PAD.left - 6} y={yOf(f, v) + 3.5} textAnchor="end">
                {`${Math.round(v * 100)}%`}
              </text>
            </g>
          ))}
          {dayTicks(f).map((d) => (
            <text key={d} className={styles.axis} x={xOf(f, d)} y={HEIGHT - 6} textAnchor="middle">
              {formatDay(d, locale)}
            </text>
          ))}
          <path className={styles.capacity} d={stepPath(f, capacityLine, since, now)} />
          {view.forecast.length > 0 && (
            <line
              className={styles.capacity}
              x1={nowX}
              x2={xOf(f, timeline.untilMs)}
              y1={yOf(f, view.forecast.length)}
              y2={yOf(f, view.forecast.length)}
            />
          )}
          <path className={styles.area} d={areaPath(f, view.pooled, since, now)} />
          {view.accounts
            .filter((a) => a.counted && (!matched || matched.has(a.id)))
            .map((a) => (
              <path
                key={a.id}
                className={matched ? styles.accountMatched : styles.account}
                d={stepPath(
                  f,
                  a.points,
                  Math.max(since, a.points[0]?.[0] ?? since),
                  Math.min(now, a.untilMs ?? now)
                )}
              />
            ))}
          {spans.map((s) => (
            <path
              key={`${s.look}${s.from}`}
              className={LOOK[s.look]}
              d={stepPath(f, view.pooled, s.from, s.to)}
            />
          ))}
          {run && run.points.length > 1 && (
            <path className={styles.forecastLine} d={linePath(f, run.points)} />
          )}
          <line
            className={styles.now}
            x1={nowX}
            x2={nowX}
            y1={PAD.top - 6}
            y2={HEIGHT - PAD.bottom}
          />
          <text className={styles.nowLabel} x={nowX} y={PAD.top - 9} textAnchor="middle">
            {t('quota_forecast.now')}
          </text>
          {marksIn(view, since, now).map((m) => (
            <circle
              key={`${m.label}${m.atMs}`}
              className={m.mark === 'reset' ? styles.markReset : styles.markLimit}
              cx={xOf(f, m.atMs)}
              cy={yOf(f, stepAt(view.pooled, m.atMs) ?? 0)}
              r={3.5}
            />
          ))}
          {empty !== null && (
            <g className={styles.empty}>
              <rect
                x={emptyLabel.x - emptyBox.width / 2 - 4}
                y={emptyLabel.y + emptyBox.top - 2}
                width={emptyBox.width + 8}
                height={emptyBox.height + 4}
                rx={3}
              />
              <circle cx={emptyX} cy={emptyY} r={4} />
              <text ref={emptyRef} x={emptyLabel.x} y={emptyLabel.y} textAnchor="middle">
                {emptyLines.map((line, i) => (
                  <tspan key={line} x={emptyLabel.x} dy={i ? LABEL_LINE : 0}>
                    {line}
                  </tspan>
                ))}
              </text>
            </g>
          )}
          {stop && (
            <g className={styles.cursor}>
              <line x1={xOf(f, stop.t)} x2={xOf(f, stop.t)} y1={PAD.top} y2={HEIGHT - PAD.bottom} />
              <circle cx={xOf(f, stop.t)} cy={yOf(f, stop.left)} r={4} />
            </g>
          )}
        </svg>
      </div>
      <Legend />
      {card && (
        <BarCard
          title={card.when}
          figure={card.figure}
          rows={[
            { label: t('quota_forecast.card_source'), value: card.sourceText },
            { label: t('quota_forecast.card_accounts'), value: card.accounts },
            { label: t('quota_forecast.card_events'), value: card.events },
          ]}
        />
      )}
    </div>
  );
}

function Legend() {
  const { t } = useTranslation();
  const items: [string, string][] = [
    [LOOK.read, 'legend_read'],
    [LOOK.unread, 'legend_unread'],
    [LOOK.estimated, 'legend_estimated'],
    [styles.forecastLine, 'legend_forecast'],
    [styles.capacity, 'legend_capacity'],
  ];
  return (
    <ul className={styles.legend}>
      {items.map(([look, key]) => (
        <li key={key}>
          <svg width="22" height="8" aria-hidden="true">
            <line className={look} x1="1" x2="21" y1="4" y2="4" />
          </svg>
          {t(`quota_forecast.${key}`)}
        </li>
      ))}
      <li>
        <svg width="10" height="10" aria-hidden="true">
          <circle className={styles.markReset} cx="5" cy="5" r="3.5" />
        </svg>
        {t('quota_forecast.legend_reset')}
      </li>
      <li>
        <svg width="10" height="10" aria-hidden="true">
          <circle className={styles.markLimit} cx="5" cy="5" r="3.5" />
        </svg>
        {t('quota_forecast.legend_limit')}
      </li>
    </ul>
  );
}
