/**
 * The usage view's table: projects that open onto their sessions, and a session that opens onto
 * its own detail. One switch trades the quota column for token columns.
 */

import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconChevronDown, IconLaptop, IconZap } from '@/components/ui/icons';
import type {
  ResolvedTheme,
  QuotaPilotTokens,
  QuotaPilotUsage,
  QuotaPilotUsageProject,
  QuotaPilotUsageRange,
  QuotaPilotUsageBucket,
  QuotaPilotUsageSession,
  QuotaPilotUsageSessionDetail,
} from '@/types';
import { getTypeLabel } from '@/utils/providers';
import { formatRelativeInstant } from '@/utils/time/relativeTime';
import { useQuotaPilotUsageSession } from '../hooks/useQuotaPilotUsage';
import { chartBlocks } from '../usageChart';
import { Navigation, useVisitState } from '../visit';
import { searchText } from '../searchText';
import { crossings } from '../usageCrossing';
import type { UsagePeriod } from '../uiState';
import { UsageCrossing } from './QuotaUsageCrossing';
import { useUsageFocus } from '../usageFocus';
import {
  averageContext,
  cacheHitRate,
  cacheWritesOf,
  failureText,
  formatDate,
  formatDay,
  formatDayTime,
  formatRate,
  formatShare,
  formatTime,
  formatTokens,
  coveredFrom,
  modelName,
  projectLabel,
  projectSources,
  providerColour,
  modelOf,
  rangeKey,
  ranLine,
  scopeAccounts,
  sessionLabel,
  sessionSources,
  sourceTag,
  splitAutomated,
  windowKey,
  type ProjectSources,
  type SessionSource,
} from '../usageFormat';
import { eventText } from '../usageEvents';
import { BarCard, PickableBars } from './QuotaUsageBars';
import { Composition } from './QuotaUsageSummary';
import styles from './QuotaUsage.module.scss';

/** Sessions listed under an open project before "show N more". */
const SESSION_PREVIEW = 8;

const temporary = (project: QuotaPilotUsageProject) =>
  /^(\/private)?(\/tmp|\/var\/folders|\/var\/tmp)\//.test(project.path);

/** The open state of a project's automated row, kept beside the projects': no folder name holds a NUL. */
const autoKey = (key: string) => `\u0000${key}`;

type Columns = 'quota' | 'tokens';

interface Row {
  used: number;
  /** False when only its tokens are known: no quota reading covers it. */
  metered: boolean;
  usedBy: Record<string, number>;
  requests: number;
  lastMs: number | null;
  tokens: QuotaPilotTokens;
  /** A session whose every attempt failed: its row says so in place of its share. */
  noSuccess?: boolean;
}

interface RowsProps {
  usage: QuotaPilotUsage;
  /** The share column's head: the window the shares are parts of. */
  windowLabel: string;
  now: number;
  /** Clears the page's search, so a session the chart asks for that it hides shows. */
  onClearSearch?: () => void;
  /** No quota is read for the scope: tokens are all a row can show, so there is no switch. */
  tokensOnly?: boolean;
  loading?: boolean;
}

export function UsageTable({
  chartTitle,
  explanation,
  controls,
  message,
  crossing,
  lead,
  search,
  ...rows
}: RowsProps & {
  chartTitle?: string;
  explanation?: ReactNode;
  /** Shown in the table's bar, before its own switch: the view's period. */
  controls?: ReactNode;
  /** Shown in place of the rows: the period failed or holds nothing. The controls keep their place. */
  message?: ReactNode;
  crossing?: { period: UsagePeriod; tab: string; resolvedTheme: ResolvedTheme };
  /** Shown between the bar and the rows: when the quota went, above where it went. */
  lead?: ReactNode;
  search: string;
}) {
  const { usage, tokensOnly, loading = false, now } = rows;
  const { t } = useTranslation();
  const noteId = useId();
  const [explained, setExplained] = useState(false);
  const [picked, setColumns] = useVisitState<Columns>('columns', 'quota');
  // Among all providers, none of whose quota is read, there is no quota column either.
  const noQuota =
    tokensOnly ||
    (usage.mode === 'all' && usage.providers.length > 0 && usage.providers.every((p) => p.observed));
  // Without projects there is no column switch. Keep any quota-only rows reachable.
  const columns: Columns = noQuota ? 'tokens' : usage.projects.length ? picked : 'quota';
  const query = searchText(search);
  const showProjects = !message && !crossing;
  // While a period loads or after it failed, the bar keeps its size: the note is only out of reach.
  const noteReady = !loading && !message;
  // A project the search finds by name shows whole; one it finds by some sessions shows those, and
  // its figures are theirs.
  const projects = useMemo(() => {
    if (!showProjects) return [];
    if (!query) return usage.projects;
    return usage.projects
      .map((project) => {
        if (searchText(projectLabel(t, project.name)).includes(query)) return project;
        if (temporary(project) && searchText(t('quota_usage.folders')).includes(query)) {
          return project;
        }
        const sessions = project.sessions.filter(
          (s) => searchText(s.title).includes(query) || s.id.includes(query)
        );
        return { ...project, ...sumRows(sessions), sessions };
      })
      .filter((project) => project.sessions.length > 0);
  }, [showProjects, usage.projects, query, t]);

  const folders = projects.filter(temporary);
  const regular = projects.filter((project) => !temporary(project));
  const list = crossing && !message && !loading ? crossings(usage, crossing.tab, search) : [];
  // Without a provider there is no period to choose.
  if (message && !usage.providers.length) return message;
  return (
    <div className={styles.tableBlock} data-observed-usage={tokensOnly || undefined}>
      <div className={styles.tableBar}>
        <h3 className={styles.tableTitle}>
          {crossing ? (
            <>
              {t('quota_usage.crossing_title')}
              {list.length > 0 && <span>{t('quota_usage.sessions', { count: list.length })}</span>}
            </>
          ) : explanation ? (
            <button
              type="button"
              data-explain=""
              aria-controls={noteId}
              aria-expanded={explained && noteReady}
              disabled={!noteReady}
              onClick={() => setExplained(!explained)}
            >
              {chartTitle || t('quota_usage.table_title')}
            </button>
          ) : chartTitle || t('quota_usage.table_title')}
          {showProjects && !loading && query && regular.length > 0 && (
            <span>{t('quota_usage.projects_count', { count: regular.length })}</span>
          )}
        </h3>
        <div className={styles.tableControls}>
          {controls}
          {!crossing && usage.projects.length > 0 && !noQuota && (
            <div
              className={styles.segmented}
              role="group"
              aria-label={t('quota_usage.columns_label')}
            >
              <button
                type="button"
                aria-pressed={columns === 'quota'}
                onClick={() => setColumns('quota')}
              >
                {t('quota_usage.columns_quota')}
              </button>
              <button
                type="button"
                aria-pressed={columns === 'tokens'}
                onClick={() => setColumns('tokens')}
              >
                {t('quota_usage.columns_tokens')}
              </button>
            </div>
          )}
        </div>
      </div>
      {showProjects && !loading && explanation && (
        <div id={noteId} hidden={!explained}>{explanation}</div>
      )}
      {showProjects && !loading && lead}

      {message ? (
        <div className={styles.tableMessage}>{message}</div>
      ) : crossing ? (
        <UsageCrossing {...crossing} list={list} loading={loading} now={now} />
      ) : (
        <ProjectRows
          {...rows}
          projects={projects}
          folders={folders}
          regular={regular}
          query={query}
          columns={columns}
        />
      )}
    </div>
  );
}

function ProjectRows({
  usage,
  windowLabel,
  now,
  onClearSearch,
  tokensOnly,
  loading,
  projects,
  folders,
  regular,
  query,
  columns,
}: RowsProps & {
  projects: QuotaPilotUsageProject[];
  folders: QuotaPilotUsageProject[];
  regular: QuotaPilotUsageProject[];
  query: string;
  columns: Columns;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const [open, setOpen] = useVisitState<Record<string, boolean>>('open', {});
  const [more, setMore] = useVisitState<Record<string, boolean>>('more', {});
  const [detail, setDetail] = useVisitState<string | null>('detail', null);

  const [openFor, setOpenFor] = useState(query);
  if (openFor !== query) {
    setOpenFor(query);
    setOpen({});
  }
  const folderKey = '\u0000\u0000folders';
  const expanded = open[folderKey] ?? Boolean(query);
  const visible = [...regular, ...(expanded ? folders : [])];
  const all = usage.mode === 'all';
  const codexView =
    usage.mode !== 'all' && scopeAccounts(usage).every((a) => a.provider === 'codex');
  // A Claude Code session that used Codex did so through the proxy, whichever scope lists it.
  const sourcesOf = useCallback(
    (session: QuotaPilotUsageSession) =>
      session.id === ''
        ? []
        : sessionSources(
            session.origin,
            codexView || (all && session.providers.includes('codex')),
            session.remote,
            session.device
          ),
    [codexView, all]
  );

  // A session asked for from the chart above opens here: its project, its row even past the first
  // few (in its project's automated row too), and its detail; a search that hides it is cleared
  // first. Each ask is handled once, so the list refreshing does not open it again; the row is
  // brought into view once it is drawn.
  const visit = useContext(Navigation)?.visit;
  const focus = useUsageFocus();
  const entry = useRef(visit?.choices.has('detail') ? undefined : visit?.target?.session);
  const handled = useRef(focus.ask);
  const reveal = useRef<string | null>(null);
  useEffect(() => {
    if (!entry.current && focus.ask === handled.current) return;
    const id = entry.current ?? focus.id;
    entry.current = undefined;
    const project = projects.find((p) => p.sessions.some((x) => x.id === id));
    if (!project) {
      const hidden = usage.projects.some((p) => p.sessions.some((x) => x.id === id));
      if (hidden && query && onClearSearch) {
        onClearSearch(); // asked again once the list shows it
        return;
      }
      handled.current = focus.ask;
      return;
    }
    handled.current = focus.ask;
    const key = project.name || '-';
    if (temporary(project)) setOpen((o) => ({ ...o, [folderKey]: true }));
    const { listed, automated } = splitAutomated(project.sessions, sourcesOf);
    const inGroup = automated.some((x) => x.id === id);
    const at = (inGroup ? automated : listed).findIndex((x) => x.id === id);
    const listKey = inGroup ? autoKey(key) : key;
    setOpen((o) => ({ ...o, [key]: true, ...(inGroup ? { [listKey]: true } : {}) }));
    if (at >= SESSION_PREVIEW) setMore((m) => ({ ...m, [listKey]: true }));
    setDetail(id);
    reveal.current = id;
  }, [focus, projects, sourcesOf, usage.projects, query, onClearSearch, setOpen, setMore, setDetail]);
  useEffect(() => {
    if (reveal.current === null) return;
    const row = document.querySelector(`[data-session="${CSS.escape(reveal.current)}"]`);
    if (!row) return;
    reveal.current = null;
    row.querySelector('button')?.focus({ preventScroll: true });
    row.scrollIntoView({
      block: 'start',
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  }, [open, more, detail]);

  const { colourOf } = useMemo(() => chartBlocks(usage), [usage]);
  // One quota column per provider whose quota is read; another's tokens show under Tokens.
  const providers = usage.providers.filter((p) => !p.observed).map((p) => p.provider);
  const covered = coveredFrom(scopeAccounts(usage).filter((a) => a.beforeLog > 0));
  const subtotal = sumRows(folders);
  const showTotals = !all && columns === 'quota' && !query;
  const largestTotal = showTotals ? Math.max(usage.beforeLog, usage.outside) : 0;
  const peak = projects.reduce(
    (max, project) => Math.max(max, project.used),
    Math.max(subtotal.used, largestTotal)
  );
  const width = (used: number) => `${peak > 0 ? (used / peak) * 100 : 0}%`;
  const layout = columns === 'tokens' ? 'tokens' : all ? 'quotaAll' : 'quota';
  const when = (ms: number | null) =>
    ms ? formatRelativeInstant(ms, now, locale).replace(/\u00a0/g, ' ') : '—';
  const unread = (
    <span className={styles.value} title={t('quota_usage.no_reading')}>
      —
    </span>
  );

  // In mode all, one column per provider, each in its own unit: blank where a row did not use the
  // provider, "—" where it did but no reading covers it.
  const providerCell = (row: Row, provider: string, used: boolean) => (
    <span key={provider} role="cell" className={styles.num}>
      {row.usedBy[provider] !== undefined ? (
        <span className={styles.value}>{formatShare(row.usedBy[provider], locale)}</span>
      ) : used ? (
        unread
      ) : null}
    </span>
  );

  // Which accounts served a session is said in its detail, not in a column of every row.
  const cells = (row: Row, colour: string, usedProviders?: string[]) =>
    columns === 'quota' ? (
      <>
        {row.noSuccess ? (
          <span
            role="cell"
            className={styles.noSuccess}
            style={all ? { gridColumn: `span ${providers.length}` } : undefined}
          >
            {t('quota_usage.no_success')}
          </span>
        ) : all ? (
          providers.map((p) => providerCell(row, p, Boolean(usedProviders?.includes(p))))
        ) : row.metered ? (
          <span role="cell" className={styles.share}>
            <span className={styles.track} aria-hidden="true">
              <span
                className={styles.fill}
                style={{ width: width(row.used), background: colour }}
              />
            </span>
            <span className={styles.value}>{formatShare(row.used, locale)}</span>
          </span>
        ) : (
          <span role="cell" className={styles.share}>
            <span />
            {unread}
          </span>
        )}
        <span role="cell" className={`${styles.num} ${styles.muted} ${styles.lastUse}`}>
          {when(row.lastMs)}
        </span>
      </>
    ) : (
      <>
        <span role="cell" className={`${styles.num} ${styles.optional}`}>
          {row.requests.toLocaleString(locale)}
        </span>
        <span role="cell" className={styles.num}>
          {formatTokens(row.tokens.output, locale)}
        </span>
        {cacheWriteCell(row, usedProviders)}
        <span role="cell" className={styles.num}>
          {formatTokens(row.tokens.cacheRead, locale)}
        </span>
        <span role="cell" className={`${styles.num} ${styles.optional}`}>
          {rate(cacheHitRate(row.tokens), locale)}
        </span>
        <span role="cell" className={`${styles.num} ${styles.optional}`}>
          {tokensOrDash(averageContext(row.tokens, row.requests), locale)}
        </span>
      </>
    );

  // Codex reports no cache writes: a row only it served has none to show, and one it shared
  // counts the others'.
  const cacheWriteCell = (row: Row, usedProviders?: string[]) => {
    const known = cacheWritesOf(usedProviders ?? []);
    return (
      <span
        role="cell"
        className={`${styles.num} ${styles.optional}`}
        title={known === 'some' ? t('quota_usage.kind_cacheWrite_partial') : undefined}
      >
        {known === 'none' ? '—' : formatTokens(row.tokens.cacheWrite, locale)}
      </span>
    );
  };

  const special = (
    key: 'before' | 'outside',
    label: string,
    hint: string,
    used: number,
    note: string
  ) => (
    <div
      key={key}
      role="row"
      className={`${styles.row} ${styles.specialRow}`}
      data-layout={layout}
      title={hint}
    >
      <span role="cell" className={styles.specialName}>
        {label}
      </span>
      <span role="cell" className={styles.share}>
        <span className={styles.track} aria-hidden="true">
          <span
            className={`${styles.fill} ${key === 'before' ? styles.hatch : ''}`}
            style={{
              width: width(used),
              background: key === 'before' ? undefined : 'var(--usage-other)',
            }}
          />
        </span>
        <span className={styles.value}>{formatShare(used, locale)}</span>
      </span>
      <span role="cell" className={`${styles.num} ${styles.muted} ${styles.optional}`}>
        {note}
      </span>
    </div>
  );

  function folderRow() {
    return (
      <div role="row" className={`${styles.row} ${styles.projectRow}`} data-layout={layout}>
        <span role="cell" className={styles.name}>
          <button
            type="button"
            className={styles.rowButton}
            aria-expanded={expanded}
            onClick={() => setOpen({ ...open, [folderKey]: !expanded })}
          >
            <IconChevronDown size={14} className={styles.chevron} data-open={expanded} />
            <span className={styles.dot} style={{ background: 'var(--usage-other)' }} />
            <span className={styles.projectText}>
              <span className={styles.projectName}>{t('quota_usage.folders')}</span>
              <span className={styles.projectSummary}>
                {t('quota_usage.folder_count', { count: folders.length })}
              </span>
            </span>
          </button>
        </span>
        {cells(subtotal, 'var(--usage-other)', [...new Set(folders.flatMap((p) =>
          p.sessions.flatMap((session) => session.providers)
        ))])}
      </div>
    );
  }

  return (
    <>
      {loading ? (
        <Skeleton height={220} rounded={12} />
      ) : usage.projects.length === 0 && !largestTotal ? (
        <p className={styles.foot}>{t('quota_usage.empty_scope')}</p>
      ) : query && projects.length === 0 ? (
        <EmptyState
          title={t('quota_usage.empty_title')}
          action={
            <button type="button" className="btn btn-secondary" onClick={onClearSearch}>
              {t('quota_management.search_clear')}
            </button>
          }
        />
      ) : (
        <div
          className={styles.table}
          role="table"
          aria-label={t('quota_usage.table_label')}
          style={{ '--providers': providers.length } as CSSProperties}
        >
          <div role="row" className={`${styles.row} ${styles.head}`} data-layout={layout}>
            <span role="columnheader">{t('quota_usage.col_name')}</span>
            {columns === 'quota' ? (
              <>
                {all ? (
                  providers.map((p) => (
                    <span key={p} role="columnheader" className={styles.num}>
                      {t('quota_usage.col_provider_quota', { provider: getTypeLabel(t, p) })}
                    </span>
                  ))
                ) : (
                  <span role="columnheader">{windowLabel}</span>
                )}
                <span role="columnheader" className={`${styles.num} ${styles.lastUse}`}>
                  {t('quota_usage.col_last')}
                </span>
              </>
            ) : (
              <>
                <span role="columnheader" className={`${styles.num} ${styles.optional}`}>
                  {t('quota_usage.col_requests')}
                </span>
                <span role="columnheader" className={styles.num}>
                  {t('quota_usage.col_output')}
                </span>
                <span role="columnheader" className={`${styles.num} ${styles.optional}`}>
                  {t('quota_usage.col_cache_write')}
                </span>
                <span role="columnheader" className={styles.num}>
                  {t('quota_usage.col_cache_read')}
                </span>
                <span role="columnheader" className={`${styles.num} ${styles.optional}`}>
                  {t('quota_usage.col_hit')}
                </span>
                <span role="columnheader" className={`${styles.num} ${styles.optional}`}>
                  {t('quota_usage.col_context')}
                </span>
              </>
            )}
          </div>

          {visible.map((project, index) => {
            const key = project.name || '-';
            const isOpen = open[key] ?? (index === 0 || Boolean(query));
            const colour = colourOf(project.name);
            const summary = projectSources(project.sessions, sourcesOf);
            // State a shared source once. Mixed devices stay beside their sessions.
            const showSource = summary.shared && (!tokensOnly || summary.sessions === 1);
            const tagsOf = (x: QuotaPilotUsageSession) => (showSource ? [] : sourcesOf(x));
            const { listed, automated } = splitAutomated(project.sessions, sourcesOf);
            const groupKey = autoKey(key);
            const groupOpen = open[groupKey] ?? Boolean(query);
            const sessionRow = (session: QuotaPilotUsageSession, inner: boolean, tag: boolean) => (
              <SessionRows
                key={session.id || 'none'}
                session={session}
                tags={tagsOf(session).filter((source) => tag || source.kind !== 'auto')}
                inner={inner}
                project={project}
                layout={layout}
                tokensOnly={tokensOnly}
                scope={usage.scope}
                range={usage.range}
                kind={usage.kind}
                open={detail === session.id}
                onToggle={() => setDetail(detail === session.id ? null : session.id)}
              >
                {cells(session, colour, session.providers)}
              </SessionRows>
            );
            const page = (list: QuotaPilotUsageSession[], listKey: string) =>
              more[listKey] ? list : list.slice(0, SESSION_PREVIEW);
            const moreButton = (list: QuotaPilotUsageSession[], listKey: string, inner: boolean) =>
              list.length > SESSION_PREVIEW &&
              !more[listKey] && (
                <button
                  type="button"
                  className={`${styles.more} ${inner ? styles.moreInner : ''}`}
                  onClick={() => setMore({ ...more, [listKey]: true })}
                >
                  {t('quota_usage.show_more', { count: list.length - SESSION_PREVIEW })}
                </button>
              );
            return (
              <div key={key} role="rowgroup" className={styles.projectGroup}>
                {expanded && folders[0] === project && folderRow()}
                <div role="row" className={`${styles.row} ${styles.projectRow}`} data-layout={layout}>
                  <span role="cell" className={styles.name}>
                    <button
                      type="button"
                      className={styles.rowButton}
                      aria-expanded={isOpen}
                      onClick={() => setOpen({ ...open, [key]: !isOpen })}
                      title={project.path || undefined}
                    >
                      <IconChevronDown
                        size={14}
                        className={styles.chevron}
                        data-open={isOpen ? 'true' : undefined}
                        aria-hidden="true"
                      />
                      <span
                        className={styles.dot}
                        style={{ background: colour }}
                        aria-hidden="true"
                      />
                      <span className={styles.projectText}>
                        <span className={styles.projectName}>{projectLabel(t, project.name)}</span>
                        {(tokensOnly || (isOpen && !showSource)) && summary.sessions > 1 && !summary.none ? (
                          <span className={styles.projectSummary}>
                            {t('quota_usage.sessions', { count: summary.sessions })}
                          </span>
                        ) : (
                          <ProjectSummary summary={summary} />
                        )}
                      </span>
                    </button>
                  </span>
                  {cells(project, colour, [
                    ...new Set(project.sessions.flatMap((x) => x.providers)),
                  ])}
                </div>
                {isOpen && page(listed, key).map((session) => sessionRow(session, false, true))}
                {isOpen && moreButton(listed, key, false)}
                {isOpen && automated.length > 0 && (
                  <>
                    <div
                      role="row"
                      className={`${styles.row} ${styles.sessionRow}`}
                      data-layout={layout}
                    >
                      <span role="cell" className={styles.sessionName}>
                        <button
                          type="button"
                          className={styles.rowButton}
                          aria-expanded={groupOpen}
                          onClick={() => setOpen({ ...open, [groupKey]: !groupOpen })}
                        >
                          <IconChevronDown
                            size={14}
                            className={styles.chevron}
                            data-open={groupOpen ? 'true' : undefined}
                            aria-hidden="true"
                          />
                          <SourceTag source={sourcesOf(automated[0]).find((x) => x.kind === 'auto')!} />
                          <span>{t('quota_usage.sessions', { count: automated.length })}</span>
                        </button>
                      </span>
                      {cells(sumRows(automated), colour, [
                        ...new Set(automated.flatMap((x) => x.providers)),
                      ])}
                    </div>
                    {groupOpen &&
                      page(automated, groupKey).map((session) => sessionRow(session, true, false))}
                    {groupOpen && moreButton(automated, groupKey, true)}
                  </>
                )}
              </div>
            );
          })}

          {!expanded && folders.length > 0 && folderRow()}
          {showTotals && (
            <>
              {usage.beforeLog > 0 &&
                special(
                  'before',
                  t('quota_usage.before_log'),
                  t('quota_usage.before_log_hint'),
                  usage.beforeLog,
                  // The day fits the column; the summary above gives the time.
                  covered ? t('quota_usage.before_when', { when: formatDay(covered, locale) }) : ''
                )}
              {usage.outside > 0 &&
                special(
                  'outside',
                  t('quota_usage.outside'),
                  t('quota_usage.outside_hint'),
                  usage.outside,
                  ''
                )}
            </>
          )}
        </div>
      )}
    </>
  );
}

const rate = (r: number | null, locale?: string) => (r === null ? '—' : formatRate(r, locale));
const tokensOrDash = (n: number | null, locale?: string) =>
  n === null ? '—' : formatTokens(n, locale);

/**
 * The tag of a session's source: a program, another device, or another app by name. What exactly
 * ran a session is said once, in its detail.
 */
function SourceTag({ source }: { source: SessionSource }) {
  const { t } = useTranslation();
  const Icon = source.kind === 'auto' ? IconZap : source.kind === 'device' ? IconLaptop : null;
  return (
    <span className={styles.sourceTag}>
      {Icon && <Icon size={12} aria-hidden="true" />}
      {sourceTag(t, source)}
    </span>
  );
}

/** A session's tags, side by side. */
function SourceTags({ sources }: { sources: SessionSource[] }) {
  return sources.map((source) => <SourceTag key={source.kind} source={source} />);
}

/** "75 sessions · [Automated] 74 sessions", "[Other device] 3 sessions", "Requests not in any session". */
function ProjectSummary({ summary }: { summary: ProjectSources }) {
  const { t } = useTranslation();
  const sessions = summary.sessions > 1
    ? t('quota_usage.sessions', { count: summary.sessions })
    : null;
  if (!sessions && !summary.shared && !summary.none) return null;
  const parts: ReactNode[] = summary.shared
    ? [
        <>
          <SourceTags sources={summary.sources[0].source} />
          {sessions}
        </>,
      ]
    : summary.sessions > 0
      ? [
          ...(sessions ? [sessions] : []),
          ...summary.sources.map(({ source, count }) => (
            <>
              <SourceTags sources={source} />
              {t('quota_usage.source_count', { count })}
            </>
          )),
        ]
      : [];
  if (summary.none)
    parts.push(t(summary.sessions > 0 ? 'quota_usage.session_none_also' : 'quota_usage.session_none'));
  return (
    <span className={styles.projectSummary}>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && ' · '}
          <span className={styles.summaryPart}>{part}</span>
        </Fragment>
      ))}
    </span>
  );
}

/** Rows added together: an automated row's figures are those of the sessions under it. */
function sumRows(rows: Row[]): Row {
  const usedBy: Record<string, number> = {};
  for (const row of rows)
    for (const [provider, x] of Object.entries(row.usedBy)) usedBy[provider] = (usedBy[provider] ?? 0) + x;
  const last = rows.map((r) => r.lastMs).filter((ms): ms is number => ms !== null);
  return {
    used: rows.reduce((sum, r) => sum + r.used, 0),
    metered: rows.some((r) => r.metered),
    usedBy,
    requests: rows.reduce((sum, r) => sum + r.requests, 0),
    lastMs: last.length ? Math.max(...last) : null,
    tokens: {
      input: rows.reduce((sum, r) => sum + r.tokens.input, 0),
      output: rows.reduce((sum, r) => sum + r.tokens.output, 0),
      cacheRead: rows.reduce((sum, r) => sum + r.tokens.cacheRead, 0),
      cacheWrite: rows.reduce((sum, r) => sum + r.tokens.cacheWrite, 0),
    },
  };
}

function SessionRows({
  session,
  tags,
  inner,
  project,
  layout,
  tokensOnly,
  scope,
  range,
  kind,
  open,
  onToggle,
  children,
}: {
  session: QuotaPilotUsageSession;
  /** Shown beside the title: the session's tags where its project's sessions differ. */
  tags: SessionSource[];
  /** Listed under its project's automated row. */
  inner: boolean;
  project: QuotaPilotUsageProject;
  layout: string;
  tokensOnly?: boolean;
  scope: string;
  range: QuotaPilotUsageRange;
  kind: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const title = sessionLabel(t, session.id, session.title);
  const repeated = project.sessions.some((s) => s.id !== session.id && s.title === session.title);
  const name = repeated && session.lastMs
    ? `${title} · ${formatDayTime(session.lastMs, i18n.resolvedLanguage)}`
    : title;
  return (
    <>
      <div
        role="row"
        className={`${styles.row} ${styles.sessionRow}`}
        data-layout={layout}
        data-open={open ? 'true' : undefined}
        data-session={session.id}
      >
        <span role="cell" className={`${styles.sessionName} ${inner ? styles.inner : ''}`}>
          <button
            type="button"
            className={styles.rowButton}
            aria-expanded={open}
            onClick={onToggle}
            title={name}
          >
            <span className={styles.sessionTitle}>
              {name}
            </span>
            {tags.length > 0 && (
              <span className={styles.sessionOrigin}>
                <SourceTags sources={tags} />
              </span>
            )}
          </button>
        </span>
        {children}
      </div>
      {open && (
        <div className={inner ? styles.innerDetail : undefined}>
          <SessionDetail
            sources={sessionSources(
              session.origin,
              session.providers.includes('codex'),
              session.remote,
              session.device
            )}
            id={session.id}
            title={name}
            project={project.name}
            tokensOnly={tokensOnly}
            scope={scope}
            range={range}
            kind={kind}
          />
        </div>
      )}
    </>
  );
}

const UNIT_KEY = { '10m': 'unit_10m', hour: 'unit_hour', day: 'unit_day' } as const;
const UNIT_MS = { '10m': 600_000, hour: 3_600_000, day: 86_400_000 } as const;

/** Everything about one session within the view's scope and range, read when it opens. */
function SessionDetail({
  sources,
  id,
  title,
  project,
  tokensOnly,
  scope,
  range,
  kind,
}: {
  sources: SessionSource[];
  id: string;
  title: string;
  project: string;
  tokensOnly?: boolean;
  scope: string;
  range: QuotaPilotUsageRange;
  kind: string;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const state = useQuotaPilotUsageSession(id, scope, range, kind);
  if (state.status !== 'ready') {
    return (
      <div className={styles.detail} aria-live="polite">
        <p className={styles.foot}>
          {state.status === 'loading'
            ? t('quota_usage.detail_loading')
            : `${t('quota_usage.unavailable_title')}: ${failureText(t, state.failure)}`}
        </p>
      </div>
    );
  }
  return (
    <>
      {state.failure && (
        <p className={styles.notUpdated} role="status">
          {t('quota_pilot.not_updated', { why: failureText(t, state.failure) })}
        </p>
      )}
      <SessionDetailView
        tokensOnly={tokensOnly}
        sources={sources}
        detail={state.detail}
        title={title}
        project={project}
        range={range}
        kind={kind}
        locale={locale}
      />
    </>
  );
}

/** What a provider serves a request that names no tier: nothing to say about. */
const USUAL_TIERS = new Set(['', 'auto', 'default', 'standard']);

/** Service tiers with a name of their own in the locales (quota_usage.tier_*). */
const TIER_NAMES = new Set([
  'fast',
  'priority',
  'default',
  'standard',
  'auto',
  'flex',
  'scale',
  'batch',
]);

export function SessionDetailView({
  tokensOnly,
  sources = [],
  detail: d,
  title,
  project,
  range,
  kind,
  locale,
}: {
  tokensOnly?: boolean;
  sources?: SessionSource[];
  detail: QuotaPilotUsageSessionDetail;
  title: string;
  project: string;
  /** Where the session ran and what ran it, said in plain words; none for Claude Code run here. */
  range: QuotaPilotUsageRange;
  /** A model's own week the detail counts (`7d_fable`); '' for the window itself. */
  kind: string;
  locale?: string;
}) {
  const { t } = useTranslation();
  const total = d.models.reduce((sum, m) => sum + m.weight, 0);
  const peak = Math.max(...d.buckets.map((b) => b.weight), 0);
  const label = (ms: number) => (d.unit === 'day' ? formatDay(ms, locale) : formatTime(ms, locale));
  // A stretch said in full: its day, and its hours when shorter than a day.
  const stretch = (ms: number) =>
    d.unit === 'day'
      ? formatDate(ms, locale)
      : `${formatDate(ms, locale)} ${formatTime(ms, locale)}–${formatTime(ms + UNIT_MS[d.unit], locale)}`;
  const mid = d.buckets[Math.floor(d.buckets.length / 2)];
  const accountTotal = d.accounts.reduce((sum, a) => sum + a.weight, 0);
  const accountName = (id: string) => {
    const a = d.accounts.find((x) => x.id === id);
    if (!id) return t('quota_usage.account_unknown');
    if (!a?.label) return t('quota_usage.account_removed');
    return `${a.label}${a.provider !== 'claude' ? ` (${getTypeLabel(t, a.provider)})` : ''}`;
  };
  const oneProvider = new Set(d.accounts.map((a) => a.provider)).size <= 1;
  // A stretch's quota: each provider's part where readings settled its requests, or why not.
  const quotaOf = (b: QuotaPilotUsageBucket) => {
    if (tokensOnly)
      return { text: t('quota_usage.requests', {
        count: b.requests, n: b.requests.toLocaleString(locale),
      }), quiet: !b.requests };
    const parts = Object.entries(b.quota);
    if (b.requests === 0) return { text: t('quota_usage.stretch_idle'), quiet: true };
    if (parts.length === 0) return { text: t('quota_usage.stretch_unsettled'), quiet: true };
    if (parts.length === 1 && oneProvider)
      return {
        text: t(kind ? 'quota_usage.day_used_model' : windowKey('day_used', range), {
          value: formatShare(parts[0][1], locale),
          model: modelOf(kind),
        }),
        quiet: false,
      };
    return {
      text: parts.map(([p, x]) => `${getTypeLabel(t, p)} ${formatShare(x, locale)}`).join(' · '),
      quiet: false,
    };
  };
  const share = (x: number, of: number) => formatShare(of > 0 ? x / of : 0, locale);
  // The service tier its requests asked for and the one the provider reported, by its share of the
  // requests when they differ. Shown only once some request asked for a tier, or was served one
  // other than the usual: requests that named none and got the usual one have nothing to say.
  const tierTotal = d.tiers.reduce((sum, x) => sum + x.requests, 0);
  const tierProviders = new Set(d.tiers.map((x) => x.provider)).size;
  const tierShown = d.tiers.some(
    (x) => (x.asked !== '' && x.asked !== 'auto') || !USUAL_TIERS.has(x.served)
  );
  const tierName = (provider: string, tier: string, side: 'asked' | 'served') => {
    if (!tier) return t('quota_usage.tier_none');
    if (tier === 'auto' && side === 'asked') return t('quota_usage.tier_unnamed');
    // Codex calls its priority tier Fast; a tier with no name of ours shows as the provider names it.
    const key = tier === 'priority' && provider === 'codex' ? 'fast' : tier;
    const name = TIER_NAMES.has(key) ? t(`quota_usage.tier_${key}`) : tier;
    return tierProviders > 1 ? `${getTypeLabel(t, provider)} ${name}` : name;
  };
  const tierRow = (side: 'asked' | 'served') => {
    const counts = new Map<string, number>();
    d.tiers.forEach((x) => {
      const name = tierName(x.provider, x[side], side);
      counts.set(name, (counts.get(name) ?? 0) + x.requests);
    });
    const list = [...counts].sort((a, b) => b[1] - a[1]);
    const mixed = list.length > 1;
    return {
      text: list.map(([name, n]) => (mixed ? `${name} ${share(n, tierTotal)}` : name)).join(' · '),
      mixed,
    };
  };
  const tierRows = tierShown
    ? (['asked', 'served'] as const)
        .filter((side) => d.tiers.some((x) => x[side]) &&
          (side === 'served' || d.tiers.some((x) => x.asked !== x.served)))
        .map((side) => ({ side, ...tierRow(side) }))
    : [];
  const modelsOf = (b: QuotaPilotUsageBucket) =>
    [
      b.models
        .map((m) => `${modelName(m.name)} ${share(m.weight, b.weight)}`)
        .join(t('quota_usage.list_separator')),
      b.agent > 0 && t('quota_usage.agent', { value: share(b.agent, b.weight) }),
    ]
      .filter(Boolean)
      .join(' · ');
  const accountsOf = (b: QuotaPilotUsageBucket) =>
    b.accounts
      .map((a) => `${accountName(a.name)} ${share(a.weight, b.weight)}`)
      .join(t('quota_usage.list_separator'));
  const meta = [
    projectLabel(t, project || d.project),
    d.firstMs && d.lastMs
      ? [d.firstMs, d.lastMs].map((ms) => formatDayTime(ms, locale)).join(' → ')
      : '',
    d.attempts ? t('quota_usage.observed_attempts', { count: d.attempts.total }) :
    t('quota_usage.requests', {
      count: d.composition.requests,
      n: d.composition.requests.toLocaleString(locale),
    }),
    d.attempts?.failed ? t('quota_usage.crossing_failed', { count: d.attempts.failed }) : '',
    d.attempts ? t('quota_usage.crossing_replies', { count: d.attempts.total - d.attempts.failed }) : '',
    d.accounts.length > 0
      ? t('quota_usage.detail_accounts', {
          list: d.accounts
            .map((a) =>
              d.accounts.length > 1 && accountTotal > 0
                ? `${accountName(a.id)} ${formatShare(a.weight / accountTotal, locale)}`
                : accountName(a.id)
            )
            .join(t('quota_usage.list_separator')),
        })
      : '',
  ].filter(Boolean);

  return (
    <div className={styles.detail}>
      <div className={styles.detailHead}>
        <strong>{d.title || title}</strong>
        <span>{meta.join(' · ')}</span>
        {sources.length > 0 && (
          <span className={styles.detailSource}>
            <SourceTags sources={sources} />
            {sources.filter((source) => source.kind === 'auto')
              .map((source) => t(`quota_usage.${source.key}`)).join(' ')}
          </span>
        )}
      </div>
      <div className={styles.detailGrid}>
        <Composition
          composition={d.composition}
          note={t(rangeKey(range))}
          cacheWrites={cacheWritesOf(d.buckets.flatMap((b) => b.providers.map((p) => p.name)))}
        />
        <div>
          <div className={styles.subhead}>
            {t('quota_usage.timeline')}
            <span>{t(`quota_usage.${UNIT_KEY[d.unit]}`)}</span>
          </div>
          <PickableBars
            className={styles.timeline}
            label={t('quota_usage.timeline')}
            bars={d.buckets.map((b) => ({
              key: String(b.atMs),
              label: [
                `${stretch(b.atMs)}: ${quotaOf(b).text}`,
                ranLine(t, b.requests, b.tokens, locale),
                modelsOf(b),
                d.accounts.length > 1 ? accountsOf(b) : '',
              ]
                .filter((x) => x && x !== '—')
                .join(' · '),
              // Coloured by provider: a session that used two shows both.
              segments: b.providers.map((p) => ({ colour: providerColour(p.name), x: p.weight })),
            }))}
            peak={peak}
            axis={
              d.buckets.length > 0 && (
                <div className={styles.timelineAxis} aria-hidden="true">
                  <span>{label(d.buckets[0].atMs)}</span>
                  {d.buckets.length > 2 && <span>{label(mid.atMs)}</span>}
                  {d.buckets.length > 1 && <span>{label(d.buckets[d.buckets.length - 1].atMs)}</span>}
                </div>
              )
            }
            detail={(i) => {
              const b = d.buckets[i];
              const quota = quotaOf(b);
              return (
                <BarCard
                  title={stretch(b.atMs)}
                  figure={quota.text}
                  quiet={quota.quiet}
                  rows={[
                    {
                      label: t('quota_usage.readout_use'),
                      value: ranLine(t, b.requests, b.tokens, locale),
                    },
                    { label: t('quota_usage.readout_models'), value: modelsOf(b) },
                    // Which account served shows only for a session that moved between accounts.
                    ...(d.accounts.length > 1
                      ? [{ label: t('quota_usage.readout_accounts'), value: accountsOf(b) }]
                      : []),
                  ]}
                />
              );
            }}
          />

          {/* A session whose every attempt failed used nothing: no models, no split to show. */}
          {total > 0 && (
            <>
              <div className={styles.subhead}>
                {t('quota_usage.models')}
                <span>{t('quota_usage.col_estimated')}</span>
              </div>
              {d.models.map((m) => (
                <div key={m.name} className={styles.mix}>
                  <span>{modelName(m.name)}</span>
                  <span className={styles.kindBar} aria-hidden="true">
                    <span style={{ width: `${total > 0 ? (m.weight / total) * 100 : 0}%` }} />
                  </span>
                  <strong>{formatShare(total > 0 ? m.weight / total : 0, locale)}</strong>
                </div>
              ))}

              {tierRows.length > 0 && (
                <>
                  <div className={styles.subhead}>
                    {t('quota_usage.tiers')}
                    {tierRows.some((row) => row.mixed) && (
                      <span>{t('quota_usage.tiers_note')}</span>
                    )}
                  </div>
                  <dl className={`${styles.facts} ${styles.tierFacts}`}>
                    {tierRows.map((row) => (
                      <div key={row.side}>
                        <dt>{t(`quota_usage.tier_${row.side}`)}</dt>
                        <dd>{row.text}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              )}

              <div className={styles.subhead}>{t('quota_usage.main_vs_agent')}</div>
              <div className={styles.duo} aria-hidden="true">
                <span style={{ width: `${total > 0 ? (1 - d.agent / total) * 100 : 100}%` }} />
                <span style={{ width: `${total > 0 ? (d.agent / total) * 100 : 0}%` }} />
              </div>
              <div className={styles.duoLegend}>
                <span>
                  {t('quota_usage.main', {
                    value: formatShare(total > 0 ? 1 - d.agent / total : 1, locale),
                  })}
                </span>
                <span>
                  {t('quota_usage.agent', {
                    value: formatShare(total > 0 ? d.agent / total : 0, locale),
                  })}
                </span>
              </div>
            </>
          )}

          {d.events.length > 0 && (
            <>
              <div className={styles.subhead}>{t('quota_usage.events_title')}</div>
              <ol className={styles.events}>
                {d.events.map((e, i) => {
                  const line = eventText(t, d.events, i, locale);
                  const tone =
                    line.tone === 'failure'
                      ? styles.eventFailure
                      : line.tone === 'kept'
                        ? styles.eventKept
                        : undefined;
                  // A move names both accounts in its words; the others, where they happened.
                  const words = [
                    modelName(e.model),
                    e.event === 'move' ? '' : line.account,
                    line.text,
                  ];
                  return (
                    <li key={`${e.atMs}-${i}`} className={tone}>
                      <span className={styles.eventTime}>{formatDayTime(e.atMs, locale)}</span>
                      <span>{words.filter(Boolean).join(' · ')}</span>
                    </li>
                  );
                })}
              </ol>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
