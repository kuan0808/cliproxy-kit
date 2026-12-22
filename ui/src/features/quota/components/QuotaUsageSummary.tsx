/**
 * The usage view's chart: when the quota went. Each provider in the scope gets a block in its own
 * unit, a part of one of its accounts' window, never added to another provider's: the days of the
 * week, the 5-hour windows of the last day, or the days of the last 7 or 30, each coloured by
 * project as the table beneath is. A bar's figures show while it is pointed at or picked. What the
 * tokens were and how well the cache worked is told apart, on demand (UsageTokens).
 */

import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type {
  QuotaPilotComposition,
  QuotaPilotUsage,
  QuotaPilotUsageAccount,
  QuotaPilotUsageDay,
  QuotaPilotUsageProject,
  QuotaPilotUsageWindow,
} from '@/types';
import {
  averageContext,
  cacheHitRate,
  cacheWritesOf,
  coveredFrom,
  dayStartMs,
  formatDate,
  formatDay,
  formatDayTime,
  formatRate,
  formatShare,
  formatTime,
  formatTokens,
  isWindowRange,
  modelOf,
  projectColours,
  projectLabel,
  providerColour,
  REST_COLOUR,
  rangeKey,
  ranLine,
  scopeAccounts,
  sessionLabel,
  windowKey,
  type CacheWrites,
} from '../usageFormat';
import { getTypeLabel } from '@/utils/providers';
import { BarCard, PickableBars } from './QuotaUsageBars';
import { focusUsageSession } from '../usageFocus';
import styles from './QuotaUsage.module.scss';

/** A block names at most this many projects; the rest are its other projects. */
const NAMED = 5;

/**
 * The projects a block names: its largest that have a colour of their own, so a project keeps one
 * colour across blocks and the table, and grey only ever means the other projects.
 */
function namedProjects(
  parts: Record<string, number>,
  projects: QuotaPilotUsageProject[],
  colourOf: (name: string) => string
) {
  return projects
    .filter((p) => parts[p.name] > 0 && colourOf(p.name) !== REST_COLOUR)
    .sort((a, b) => parts[b.name] - parts[a.name])
    .slice(0, NAMED)
    .map((p) => p.name);
}

/** One provider's part of the scope. */
interface Block {
  provider: string;
  accounts: QuotaPilotUsageAccount[];
  /** Set when the scope is this one account. */
  account?: QuotaPilotUsageAccount;
  capacity: number;
  used: number;
  known: boolean;
  beforeLog: number;
  unplaced: number;
  undated: number;
  outside: number;
  unread: string[];
}

function blocksOf(usage: QuotaPilotUsage): Block[] {
  if (usage.mode === 'all') {
    // A provider whose quota is not read has no share to draw; its own scope shows its counts.
    return usage.providers.filter((p) => !p.observed).map((p) => ({
      provider: p.provider,
      accounts: p.accounts,
      ...(usage.totals[p.provider] ?? {
        capacity: p.accounts.length,
        used: 0,
        known: false,
        beforeLog: 0,
        unplaced: 0,
        undated: 0,
        outside: 0,
        unread: [],
      }),
    }));
  }
  const accounts = scopeAccounts(usage);
  return [
    {
      provider: usage.provider || accounts[0]?.provider || '',
      accounts,
      account: usage.mode === 'account' ? accounts[0] : undefined,
      capacity: usage.capacity,
      used: usage.used,
      known: usage.known,
      beforeLog: usage.beforeLog,
      unplaced: usage.unplaced,
      undated: usage.undated,
      unread: usage.unread,
      outside: usage.outside,
    },
  ];
}

/**
 * Whether a bar gets its label: every one of a short chart, else the first, the last and every
 * fifth that leaves the last its room. On a phone a bar is narrower than its label.
 */
const hasLabel = (i: number, bars: number) =>
  bars <= 7 || i === 0 || i === bars - 1 || (i % 5 === 4 && bars - 1 - i >= 3);

/** Under a model's own week a note's start is that model's first reading, not the log's. */
const noteKey = (key: string, kind: string) => `quota_usage.${key}${kind ? '_model' : ''}`;

export function UsageChart({ usage }: { usage: QuotaPilotUsage }) {
  const colourOf = projectColours(usage.projects);
  const blocks = blocksOf(usage);
  const all = usage.mode === 'all';
  return (
    <div className={styles.charts}>
      {blocks.map((block) => (
        <div key={block.provider} className={all ? styles.block : undefined}>
          {isWindowRange(usage.range) ? (
            <WindowBlock usage={usage} block={block} all={all} colourOf={colourOf} />
          ) : (
            <RangeBlock usage={usage} block={block} all={all} colourOf={colourOf} />
          )}
        </div>
      ))}
    </div>
  );
}

/** What the tokens were and how well the cache worked: beside the point of the view, so folded. */
export function UsageTokens({ usage }: { usage: QuotaPilotUsage }) {
  const { t } = useTranslation();
  if (usage.composition.requests === 0) return null;
  const anyBefore = blocksOf(usage).some((b) => b.accounts.some((a) => a.beforeLog > 0));
  return (
    <details className={styles.method}>
      <summary>{t('quota_usage.tokens_title')}</summary>
      <div className={styles.split}>
        <Composition
          composition={usage.composition}
          note={
            isWindowRange(usage.range) && anyBefore
              ? usage.kind
                ? t('quota_usage.composition_week_model', { model: modelOf(usage.kind) })
                : t(windowKey('composition_week', usage.range))
              : t(rangeKey(usage.range))
          }
          cacheWrites={cacheWritesOf(
            usage.projects.flatMap((p) => p.sessions.flatMap((x) => x.providers))
          )}
        />
        <Efficiency composition={usage.composition} />
      </div>
    </details>
  );
}

/** Among all providers, the provider a block is for, and what it used over a range of days. */
function BlockHead({ block, figure }: { block: Block; figure?: string }) {
  const { t } = useTranslation();
  return (
    <div className={styles.blockHead}>
      <div className={styles.crumb}>
        <span
          className={styles.providerDot}
          style={{ background: providerColour(block.provider) }}
          aria-hidden="true"
        />
        <strong>{getTypeLabel(t, block.provider)}</strong>
      </div>
      {figure && <span className={styles.period}>{figure}</span>}
    </div>
  );
}

/**
 * Over the current week or 5-hour window: the readings out of the accounts' quota, and each
 * account's window. Over 5h an account with a weekly quota only has no window to show.
 */
function WindowBlock({
  usage,
  block,
  all,
  colourOf,
}: {
  usage: QuotaPilotUsage;
  block: Block;
  all: boolean;
  colourOf: (name: string) => string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const range = usage.range;
  const accounts = block.accounts.filter((a) => !a.noWindow);
  const anyKnown = accounts.some((a) => a.known);
  const parts: Record<string, number> = {};
  accounts.forEach((a) =>
    Object.entries(a.projects).forEach(([name, x]) => (parts[name] = (parts[name] ?? 0) + x))
  );
  const named = namedProjects(parts, usage.projects, colourOf);

  const notes: string[] = [];
  const before = accounts.filter((a) => a.beforeLog > 0);
  const covered = coveredFrom(before);
  if (before.length > 0 && covered) {
    notes.push(
      t(noteKey('before_note', usage.kind), {
        model: modelOf(usage.kind),
        when: formatDayTime(covered, locale),
        value: formatShare(before.reduce((sum, a) => sum + a.beforeLog, 0), locale),
      })
    );
  }
  // A change of limit starts a new accounting window.
  accounts
    .filter((a) => a.restartedAtMs !== null)
    .forEach((a) =>
      notes.push(
        t('quota_usage.restart_note',
          { account: a.label, when: formatDayTime(a.restartedAtMs ?? 0, locale) }
        )
      )
    );
  if (!anyKnown) notes.push(t('quota_usage.not_read_note'));
  // Nothing used is said only when every account was read.
  else if (block.used === 0 && accounts.every((a) => a.known))
    notes.push(t('quota_usage.unused_note'));
  else if (Object.keys(parts).length === 0 && block.used > block.beforeLog + block.outside) {
    notes.push(t('quota_usage.not_logged_note'));
  }
  // The cards above read the accounts the proxy holds; one it no longer holds still counts here.
  const gone = accounts.filter((a) => a.offProxy && a.known && a.used > 0);
  if (usage.mode !== 'account' && gone.length > 0)
    notes.push(
      t('quota_usage.off_proxy_note', {
        list: gone
          .map((a) => `${a.label} ${formatShare(a.used, locale)}`)
          .join(t('quota_usage.list_separator')),
      })
    );

  // Among all providers a block says whose it is; what it used is on the view's cards.
  const head = all && <BlockHead block={block} />;
  if (accounts.length === 0) {
    // Over 5h: accounts with a weekly quota only.
    return (
      <>
        {head}
        <p className={styles.foot}>{t('quota_usage.five_none_note')}</p>
      </>
    );
  }
  return (
    <>
      {head}
      {range === '5h' ? (
        <WindowsChart usage={usage} block={block} named={named} colourOf={colourOf} />
      ) : (
        <DailyChart usage={usage} block={block} named={named} colourOf={colourOf} />
      )}
      {notes.length > 0 && (
        <details className={styles.method}>
          <summary>{t('quota_forecast.details')}</summary>
          {notes.map((note) => <p key={note} className={styles.foot}>{note}</p>)}
        </details>
      )}
    </>
  );
}

/** Over 7 or 30 days: what the range used, across the weeks it touches, and each day of it. */
function RangeBlock({
  usage,
  block,
  all,
  colourOf,
}: {
  usage: QuotaPilotUsage;
  block: Block;
  all: boolean;
  colourOf: (name: string) => string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const days = usage.daily[block.provider] ?? [];
  const parts: Record<string, number> = {};
  days.forEach((d) =>
    Object.entries(d.projects).forEach(([name, x]) => (parts[name] = (parts[name] ?? 0) + x))
  );
  const covered = coveredFrom(block.accounts);
  const unread = unreadDays(block);
  const top = namedProjects(parts, usage.projects, colourOf);
  const anyUnread = days.some((d) => unread(d.day));

  // Accounts whose readings begin inside the range, each when it does.
  const late = block.accounts.filter(
    (a) => a.coveredFromMs !== null && a.coveredFromMs > usage.fromMs
  );
  const minutes = new Set(late.map((a) => Math.floor((a.coveredFromMs ?? 0) / 60_000)));
  const since =
    late.length === 0
      ? ''
      : late.length === block.accounts.length && minutes.size === 1
        ? t(noteKey('range_since', usage.kind), {
            model: modelOf(usage.kind),
            when: formatDayTime(late[0].coveredFromMs ?? 0, locale),
          })
        : t(noteKey('range_since_accounts', usage.kind), {
            model: modelOf(usage.kind),
            list: late
              .map((a) => `${a.label} ${formatDayTime(a.coveredFromMs ?? 0, locale)}`)
              .join(t('quota_usage.list_separator')),
          });

  const notes: string[] = [];
  if (!block.known) notes.push(t('quota_usage.range_unknown_note'));
  else if (anyUnread && covered) {
    const when = formatDayTime(covered, locale);
    const model = modelOf(usage.kind);
    notes.push(
      block.beforeLog > 0
        ? t(noteKey('range_unread_before_note', usage.kind), {
            when,
            model,
            value: formatShare(block.beforeLog, locale),
          })
        : t(noteKey('range_unread_note', usage.kind), { when, model })
    );
  }
  if (block.known && block.unread.length > 0) {
    const label = (id: string) => block.accounts.find((a) => a.id === id)?.label ?? id;
    notes.push(
      t('quota_usage.range_unread_accounts_note', {
        accounts: block.unread.map(label).join(t('quota_usage.list_separator')),
      })
    );
  }
  if (block.unplaced > 0)
    notes.push(
      t('quota_usage.range_unplaced_note', { value: formatShare(block.unplaced, locale) })
    );
  if (block.undated > 0)
    notes.push(t('quota_usage.range_undated_note', { value: formatShare(block.undated, locale) }));
  // Nothing used is said only when every account was read and nothing lies outside the figure.
  if (
    block.known &&
    block.used === 0 &&
    !anyUnread &&
    block.unread.length === 0 &&
    block.unplaced === 0
  )
    notes.push(t('quota_usage.range_unused_note'));

  // What the range used, and from when it is logged, in one line: among all providers on the
  // provider's head.
  const figure = [
    t(noteKey('range_used', usage.kind), { model: modelOf(usage.kind) }),
    !block.known ? '—' : anyUnread || block.unread.length || block.unplaced > 0
      ? t('quota_usage.partial_used', { value: formatShare(block.used, locale) })
      : formatShare(block.used, locale),
    since,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      {all ? (
        <BlockHead block={block} figure={figure} />
      ) : (
        <p className={styles.rangeFigure}>{figure}</p>
      )}
      <DailyChart usage={usage} block={block} named={top} colourOf={colourOf} />
      {notes.length > 0 && (
        <details className={styles.method}>
          <summary>{t('quota_forecast.details')}</summary>
          {notes.map((note) => <p key={note} className={styles.foot}>{note}</p>)}
        </details>
      )}
    </>
  );
}

/**
 * Days wholly before the log could read any account of the block, or every day when no reading
 * fell in the block's period: only their tokens are known.
 */
function unreadDays(block: Block) {
  const covered = coveredFrom(block.accounts);
  return (day: string) =>
    !block.known || (covered !== null && dayStartMs(day) + 86_400_000 <= covered);
}

/**
 * A provider's days, each coloured by project as the block's legend is. Picking a day shows what
 * it used, by project; its largest sessions, each of which opens in the table below; and what its
 * requests ran.
 */
function DailyChart({
  usage,
  block,
  named,
  colourOf,
}: {
  usage: QuotaPilotUsage;
  block: Block;
  named: string[];
  colourOf: (name: string) => string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const days = usage.daily[block.provider] ?? [];
  const unread = unreadDays(block);
  const segmentsOf = (d: QuotaPilotUsageDay) =>
    [
      ...named.map((name) => ({
        name: projectLabel(t, name),
        project: true,
        colour: colourOf(name),
        x: d.projects[name] ?? 0,
      })),
      {
        name: t('quota_usage.other_projects'),
        project: false,
        colour: REST_COLOUR,
        x: Object.entries(d.projects)
          .filter(([name]) => !named.includes(name))
          .reduce((a, [, x]) => a + x, 0),
      },
      {
        name: t('quota_usage.outside'),
        project: false,
        colour: 'var(--usage-other)',
        x: d.outside,
      },
    ].filter((s) => s.x > 0);
  const totals = days.map((d) => segmentsOf(d).reduce((a, s) => a + s.x, 0));
  const peak = Math.max(...totals, 0);
  if (days.length === 0) return null;

  // A day some use read across midnight may lie on shows what it holds at least, or that its use is
  // not known when it holds nothing else.
  const unknown = (i: number) => days[i].undated && totals[i] === 0;
  const used = (key: string, i: number) =>
    t(noteKey(key, usage.kind), {
      value: formatShare(totals[i], locale),
      model: modelOf(usage.kind),
    });
  const figureOf = (i: number) =>
    !block.known
      ? t('quota_usage.day_no_reading')
      : unread(days[i].day)
        ? t(noteKey('day_unread', usage.kind), { model: modelOf(usage.kind) })
        : unknown(i)
          ? t('quota_usage.day_unknown')
          : days[i].undated
            ? used('day_used_partial', i)
            : used('day_used', i);
  // The day's projects largest first; the other projects and what no request explains last.
  const projectsOf = (d: QuotaPilotUsageDay) => {
    const segments = segmentsOf(d);
    return [
      ...segments.filter((s) => s.project).sort((a, b) => b.x - a.x),
      ...segments.filter((s) => !s.project),
    ]
      .map((s) => `${s.name} ${formatShare(s.x, locale)}`)
      .join(t('quota_usage.list_separator'));
  };
  const sessionName = (s: QuotaPilotUsageDay['sessions'][number]) =>
    sessionLabel(t, s.id, s.title) + (s.used !== null ? ` ${formatShare(s.used, locale)}` : '');
  const dateOf = (i: number) => formatDate(dayStartMs(days[i].day), locale);

  return (
    <PickableBars
      label={t('quota_usage.daily_label')}
      bars={days.map((d, i) => ({
        key: d.day,
        label: [
          `${dateOf(i)}: ${figureOf(i)}`,
          projectsOf(d),
          d.sessions.map(sessionName).join(t('quota_usage.list_separator')),
          ranLine(t, d.requests, d.tokens, locale),
        ]
          .filter((x) => x && x !== '—')
          .join(' · '),
        segments: segmentsOf(d),
        muted: unread(d.day) || unknown(i),
      }))}
      peak={peak}
      axis={
        <div className={styles.chartAxis} aria-hidden="true">
          {days.map((d, i) => (
            <span key={d.day}>
              {hasLabel(i, days.length) ? formatDay(dayStartMs(d.day), locale) : ''}
            </span>
          ))}
        </div>
      }
      detail={(i) => {
        const d = days[i];
        return (
          <BarCard
            title={dateOf(i)}
            figure={figureOf(i)}
            quiet={!block.known || unread(d.day) || unknown(i)}
            rows={[
              { label: t('quota_usage.readout_projects'), value: projectsOf(d) },
              {
                label: t('quota_usage.readout_sessions'),
                value: d.sessions.map((x, j) => (
                  <Fragment key={x.id || '-'}>
                    {j > 0 && t('quota_usage.list_separator')}
                    <button
                      type="button"
                      className={styles.barCardLink}
                      title={sessionLabel(t, x.id, x.title)}
                      onClick={() => focusUsageSession(x.id)}
                    >
                      {sessionLabel(t, x.id, x.title)}
                    </button>
                    {x.used !== null && ` ${formatShare(x.used, locale)}`}
                  </Fragment>
                )),
              },
              {
                label: t('quota_usage.readout_use'),
                value: ranLine(t, d.requests, d.tokens, locale),
              },
            ]}
          />
        );
      }}
    />
  );
}

/** A window's parts as a bar's segments: the block's named projects, the others, then outside. */
function windowSegments(
  w: QuotaPilotUsageWindow,
  named: string[],
  colourOf: (name: string) => string,
  t: TFunction
) {
  return [
    ...named.map((name) => ({
      name: projectLabel(t, name),
      project: true,
      colour: colourOf(name),
      x: w.projects[name] ?? 0,
    })),
    {
      name: t('quota_usage.other_projects'),
      project: false,
      colour: REST_COLOUR,
      x: Object.entries(w.projects)
        .filter(([name]) => !named.includes(name))
        .reduce((a, [, x]) => a + x, 0),
    },
    {
      name: t('quota_usage.before_log'),
      project: false,
      colour: 'var(--usage-hatch)',
      x: w.beforeLog,
    },
    { name: t('quota_usage.outside'), project: false, colour: 'var(--usage-other)', x: w.outside },
  ].filter((s) => s.x > 0);
}

/**
 * The 5-hour windows of the last day, one bar each on the scale of one window, coloured by project
 * as the block's legend is. Picking one shows when it ran, what it used by project, its largest
 * sessions (those of the running window open in the table below) and what its requests ran.
 */
function WindowsChart({
  usage,
  block,
  named,
  colourOf,
}: {
  usage: QuotaPilotUsage;
  block: Block;
  named: string[];
  colourOf: (name: string) => string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const windows = usage.windows[block.provider] ?? [];
  const labels = new Map(block.accounts.map((a) => [a.id, a.label]));
  const many = new Set(windows.map((w) => w.account)).size > 1;
  const listed = new Set(usage.projects.flatMap((p) => p.sessions.map((s) => s.id)));
  const since =
    usage.windowsFromMs !== null
      ? t('quota_usage.windows_from_note', { when: formatDayTime(usage.windowsFromMs, locale) })
      : '';
  if (windows.length === 0) return since ? <p className={styles.foot}>{since}</p> : null;

  const segmentsOf = (w: QuotaPilotUsageWindow) => windowSegments(w, named, colourOf, t);
  const spanOf = (w: QuotaPilotUsageWindow) =>
    `${formatDayTime(w.fromMs, locale)}–${formatTime(w.toMs, locale)}`;
  const titleOf = (w: QuotaPilotUsageWindow) =>
    [many ? labels.get(w.account) : '', spanOf(w), w.running ? t('quota_usage.window_running') : '']
      .filter(Boolean)
      .join(' · ');
  const figureOf = (w: QuotaPilotUsageWindow) =>
    t('quota_usage.window_used', { value: formatShare(w.used, locale) });
  const projectsOf = (w: QuotaPilotUsageWindow) => {
    const segments = segmentsOf(w);
    return [
      ...segments.filter((s) => s.project).sort((a, b) => b.x - a.x),
      ...segments.filter((s) => !s.project),
    ]
      .map((s) => `${s.name} ${formatShare(s.x, locale)}`)
      .join(t('quota_usage.list_separator'));
  };
  const sessionName = (s: QuotaPilotUsageWindow['sessions'][number]) =>
    sessionLabel(t, s.id, s.title) + (s.used !== null ? ` ${formatShare(s.used, locale)}` : '');

  return (
    <>
      <PickableBars
        label={t('quota_usage.windows_label')}
        bars={windows.map((w) => ({
          key: `${w.account}-${w.fromMs}`,
          label: [
            `${titleOf(w)}: ${figureOf(w)}`,
            projectsOf(w),
            w.sessions.map(sessionName).join(t('quota_usage.list_separator')),
            ranLine(t, w.requests, w.tokens, locale),
          ]
            .filter((x) => x && x !== '—')
            .join(' · '),
          segments: segmentsOf(w),
        }))}
        peak={Math.max(1, ...windows.map((w) => w.used))}
        axis={
          <div className={styles.chartAxis} aria-hidden="true">
            {windows.map((w, i) => (
              <span key={`${w.account}-${w.fromMs}`}>
                {hasLabel(i, windows.length) ? formatTime(w.fromMs, locale) : ''}
              </span>
            ))}
          </div>
        }
        detail={(i) => {
          const w = windows[i];
          return (
            <BarCard
              title={titleOf(w)}
              figure={figureOf(w)}
              rows={[
                { label: t('quota_usage.readout_projects'), value: projectsOf(w) },
                {
                  label: t('quota_usage.readout_sessions'),
                  value: w.sessions.map((x, j) => (
                    <Fragment key={x.id || '-'}>
                      {j > 0 && t('quota_usage.list_separator')}
                      {w.running && listed.has(x.id) ? (
                        <button
                          type="button"
                          className={styles.barCardLink}
                          title={sessionLabel(t, x.id, x.title)}
                          onClick={() => focusUsageSession(x.id)}
                        >
                          {sessionLabel(t, x.id, x.title)}
                        </button>
                      ) : (
                        sessionLabel(t, x.id, x.title)
                      )}
                      {x.used !== null && ` ${formatShare(x.used, locale)}`}
                    </Fragment>
                  )),
                },
                {
                  label: t('quota_usage.readout_use'),
                  value: ranLine(t, w.requests, w.tokens, locale),
                },
              ]}
            />
          );
        }}
      />
      {since && <p className={styles.foot}>{since}</p>}
    </>
  );
}

const KINDS = ['cacheRead', 'cacheWrite', 'output', 'input'] as const;

/** Each kind of token: how many, and what part of the estimated use it makes. */
export function Composition({
  composition,
  note,
  cacheWrites = 'all',
}: {
  composition: QuotaPilotComposition;
  note: string;
  /** Codex reports no cache writes: none known when only it served, the others' in a mix. */
  cacheWrites?: CacheWrites;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const w = composition.weights;
  const total = w.input + w.output + w.cacheRead + w.cacheWrite;
  return (
    <div>
      <div className={styles.subhead}>
        {t('quota_usage.composition')}
        <span>{note}</span>
      </div>
      <div className={`${styles.kind} ${styles.kindHead}`} aria-hidden="true">
        <span />
        <span>{t('quota_usage.col_tokens')}</span>
        <span>{t('quota_usage.col_estimated')}</span>
      </div>
      {KINDS.map((kind) => {
        const share = total > 0 ? w[kind] / total : 0;
        const missing = kind === 'cacheWrite' && cacheWrites === 'none';
        const partial = kind === 'cacheWrite' && cacheWrites === 'some';
        return (
          <div key={kind} className={styles.kind}>
            <span className={styles.kindName}>
              {t(`quota_usage.kind_${kind}`)}
              <small>
                {partial ? t('quota_usage.kind_cacheWrite_partial') : t(`quota_usage.kind_${kind}_hint`)}
              </small>
            </span>
            <span className={styles.kindCount}>
              {missing
                ? t('quota_usage.not_reported')
                : formatTokens(composition.tokens[kind], locale)}
            </span>
            <span className={styles.kindBar} aria-hidden="true">
              {!missing && <span style={{ width: `${share * 100}%` }} />}
            </span>
            <span className={styles.kindShare}>{missing ? '—' : formatShare(share, locale)}</span>
          </div>
        );
      })}
    </div>
  );
}

export function Efficiency({ composition }: { composition: QuotaPilotComposition }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const hit = cacheHitRate(composition.tokens);
  const context = averageContext(composition.tokens, composition.requests);
  return (
    <div>
      <div className={styles.subhead}>{t('quota_usage.efficiency')}</div>
      <div className={styles.kpis}>
        <div>
          <strong>{hit === null ? '—' : formatRate(hit, locale)}</strong>
          <span>{t('quota_usage.hit_rate')}</span>
        </div>
        <div>
          <strong>{composition.requests.toLocaleString(i18n.resolvedLanguage)}</strong>
          <span>{t('quota_usage.requests_unit', { count: composition.requests })}</span>
        </div>
        <div>
          <strong>{context === null ? '—' : formatTokens(context, locale)}</strong>
          <span>{t('quota_usage.avg_context')}</span>
        </div>
      </div>
      <p className={styles.foot}>{t('quota_usage.efficiency_hint')}</p>
    </div>
  );
}
