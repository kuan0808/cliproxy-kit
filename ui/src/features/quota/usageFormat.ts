import type { TFunction } from 'i18next';
import type { ReadFailure } from '@/services/api';
import type { WindowStop } from './ledgerModel';
import { formatRelativeInstant, unbroken } from '@/utils/time/relativeTime';
import type {
  QuotaPilotTokens,
  QuotaPilotUsage,
  QuotaPilotUsageAccount,
  QuotaPilotUsageProject,
} from '@/types';

/** A figure with that many decimals, with the reader's decimal mark. */
const decimals = (n: number, digits: number, locale?: string) =>
  n.toLocaleString(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  });

/** "30", "12.5", "12,5" in Russian: a percentage as the plugin gives it; '' without one. */
export const formatPercent = (percent: string | number | undefined, locale?: string) =>
  percent === undefined || percent === ''
    ? ''
    : Number(percent).toLocaleString(locale, { maximumFractionDigits: 2 });

/** "<0.1%", "4.2%", "52%": a share with one decimal while it is small. */
export function formatShare(fraction: number, locale?: string): string {
  const pct = fraction * 100;
  if (pct <= 0) return '0%';
  if (pct < 0.1) return `<${decimals(0.1, 1, locale)}%`;
  return `${decimals(pct, pct < 10 ? 1 : 0, locale)}%`;
}

/** "99.4%": a rate that sits near 100%, where whole percents would hide the difference. */
export function formatRate(fraction: number, locale?: string): string {
  return `${decimals(Math.min(1, Math.max(0, fraction)) * 100, 1, locale)}%`;
}

/** "387", "4.2k", "38k", "1.9M", "35.1B". */
export function formatTokens(n: number, locale?: string): string {
  if (n >= 1e9) return `${decimals(n / 1e9, 1, locale)}B`;
  if (n >= 1e6) return `${decimals(n / 1e6, 1, locale)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${decimals(n / 1e3, 1, locale)}k`;
  return String(Math.round(n));
}

/** To the nearest minute: a reset reported as 07:59:59.8 is the 08:00 reset. */
const nearestMinute = (ms: number) => Math.round(ms / 60_000) * 60_000;

/** Day, weekday and time in the reader's language, e.g. "10/10（週六）08:00" in zh-TW. */
export function formatDayTime(ms: number, locale?: string): string {
  const text = new Intl.DateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(nearestMinute(ms));
  return unbroken(text.replace('） ', '）')); // a full-width bracket carries its own space
}

/** Day and weekday, e.g. "10/10 週六". */
export function formatDate(ms: number, locale?: string): string {
  const text = new Intl.DateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
  }).format(ms);
  return unbroken(text);
}

/** A dated reset or run-out time, including the weekday on narrow cards. */
export function formatQuotaDeadline(ms: number, locale?: string): string {
  if (!locale?.startsWith('zh')) return formatDayTime(ms, locale);
  const date = formatDate(nearestMinute(ms), locale).replace(/[（(]([^）)]+)[）)]/, ' $1');
  return `${date} ${formatTime(ms, locale)}`;
}

/** "10/5" or "Oct 5", for chart axes. */
export function formatCalendarDay(ms: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' }).format(ms);
}

export function formatDay(ms: number, locale?: string): string {
  return formatCalendarDay(nearestMinute(ms), locale);
}

/**
 * A reset has a clock today and a date later: `text` standing alone, `inline` inside a sentence.
 * The tooltip gives the time until it resets.
 */
export const ledgerReset = (t: TFunction, atMs: number | null, now: number, locale?: string) => {
  if (atMs === null || atMs <= now) return null;
  const sameDay = new Date(nearestMinute(atMs)).toDateString() === new Date(now).toDateString();
  const time = formatTime(atMs, locale);
  const title = formatRelativeInstant(atMs, now, locale);
  if (sameDay) {
    return {
      text: t('quota_ledger.time_today', { time }),
      inline: t('quota_ledger.time_today_inline', { time }),
      title,
    };
  }
  const text = locale?.startsWith('zh')
    ? formatQuotaDeadline(atMs, locale)
    : `${formatDay(atMs, locale)} ${time}`;
  return { text, inline: text, title };
};

export function resetText(t: TFunction, atMs: number | null, now: number, locale?: string) {
  const when = ledgerReset(t, atMs, now, locale)?.inline;
  return when ? t('quota_usage.resets_at', { when }) : t('quota_ledger.reset_unknown');
}

export function windowStopText(
  t: TFunction,
  stop: WindowStop,
  kind: string,
  now: number,
  locale?: string
) {
  const when = ledgerReset(t, stop.resetAtMs, now, locale)?.inline;
  const why = stop.kind === kind
    ? t('quota_ledger.health_exhausted')
    : t('quota_ledger.blocked_by', { window: kindLabel(t, stop.kind, locale) });
  return when ? `${why} · ${t('quota_usage.resets_at', { when })}` : why;
}

/**
 * What a total says while every account is blocked. With quota left and no block that all share, the
 * first account back may return by another limit's reset, so it says when quota can be used again.
 */
export function poolStopText(
  t: TFunction,
  stop: WindowStop,
  left: number,
  kind: string,
  now: number,
  locale?: string
) {
  if (left <= 0 || stop.kind !== kind) return windowStopText(t, stop, kind, now, locale);
  const when = ledgerReset(t, stop.resetAtMs, now, locale)?.inline;
  return when ? t('quota_forecast.return_at', { when }) : t('quota_ledger.reset_unknown');
}

/** "08:40". */
export function formatTime(ms: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(nearestMinute(ms));
}

/** Local midnight of a YYYY-MM-DD day. */
export function dayStartMs(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/** Input that went through the cache, as a part of all input. */
/**
 * What some requests ran, in one line: how many, each kind of token they used, and how much of
 * their input the cache served.
 */
export function ranLine(
  t: TFunction,
  requests: number,
  tokens: QuotaPilotTokens,
  locale?: string
): string {
  if (requests === 0) return '—';
  const hit = cacheHitRate(tokens);
  return [
    t('quota_usage.requests', { count: requests, n: requests.toLocaleString(locale) }),
    tokens.output > 0 &&
      t('quota_usage.tokens_output', { value: formatTokens(tokens.output, locale) }),
    tokens.cacheWrite > 0 &&
      t('quota_usage.tokens_cache_write', { value: formatTokens(tokens.cacheWrite, locale) }),
    tokens.cacheRead > 0 &&
      t('quota_usage.tokens_cache_read', { value: formatTokens(tokens.cacheRead, locale) }),
    tokens.input > 0 &&
      t('quota_usage.tokens_input', { value: formatTokens(tokens.input, locale) }),
    hit !== null && t('quota_usage.tokens_hit', { value: formatRate(hit, locale) }),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function cacheHitRate(t: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}): number | null {
  const all = t.input + t.cacheRead + t.cacheWrite;
  return all > 0 ? t.cacheRead / all : null;
}

/** Input tokens per request: how much context each turn sent. */
export function averageContext(
  t: { input: number; cacheRead: number; cacheWrite: number },
  requests: number
): number | null {
  return requests > 0 ? (t.input + t.cacheRead + t.cacheWrite) / requests : null;
}

/** "Opus 5.5" for Anthropic model ids; other ids as they are. */
export function modelName(id: string): string {
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

/** "Claude", "Codex". */
export const providerTitle = (provider: string) =>
  provider.charAt(0).toUpperCase() + provider.slice(1);

export const planLabel = (provider: string, plan: string) =>
  provider === 'codex' ? plan.replace(/_/g, ' ') : plan;

/** The model of a model's own week: `7d_fable` is "Fable", `7d_claude_haiku` "Claude Haiku". */
export const modelOf = (kind: string) =>
  kind.replace(/^7d_/, '').split('_').map(providerTitle).join(' ');

const durationUnits: Record<string, [string, number]> = {
  d: ['day', 86400],
  h: ['hour', 3600],
  m: ['minute', 60],
  s: ['second', 1],
};

export function kindLabel(t: TFunction, kind: string, locale?: string): string {
  if (kind.startsWith('7d_')) return t('quota_ledger.kind_model', { model: modelOf(kind) });
  const [window, slot] = kind.split('#');
  const [duration, family] = window.split('@');
  let label = duration;
  if (['5h', '7d', '30d'].includes(duration)) {
    label = t(`quota_ledger.kind_${duration}`);
  } else {
    const match = /^(\d+)([dhms])$/.exec(duration);
    if (match) label = windowDuration(Number(match[1]) * durationUnits[match[2]][1], locale);
  }
  const name = family ? `${label} ${modelOf(family)}` : label;
  return slot === 'secondary' ? `${name} · ${t('quota_ledger.secondary')}` : name;
}

/** A reason is written for inside a sentence; one that stands alone begins with a capital. */
export const asTitle = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function spentWindowReason(t: TFunction, reason: string, locale?: string): string | null {
  const spent = /^(\d+[dhms](?:#secondary)?) quota used up$/.exec(reason);
  if (!spent) return null;
  // English joins a length to the noun after it: "8 hours" on its own, "8-hour quota".
  const window = kindLabel(t, spent[1], locale).replace(
    /^(\d+) (day|hour|minute|second)s?\b/,
    '$1-$2'
  );
  return t('quota_ledger.reason_window_used', { window });
}

function windowDuration(seconds: number, locale?: string) {
  if (seconds <= 0 || !Number.isInteger(seconds)) return '';
  const [unit, size] = Object.values(durationUnits).find(([, n]) => seconds % n === 0)!;
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(
    seconds / size
  );
}

/** Meter colour by how much is used. */
export const usedLevel = (used: number) => (used >= 0.9 ? 'high' : used >= 0.7 ? 'mid' : undefined);

/** Projects drawn in their own colour; the rest share one. */
const COLOURED = 8;

export const REST_COLOUR = 'var(--usage-rest)';

const PROVIDER_COLOUR: Record<string, string> = {
  claude: 'var(--usage-claude)',
  codex: 'var(--usage-codex)',
};

/** A provider's own colour, the same on its blocks and on a session's bars. */
export const providerColour = (provider: string) => PROVIDER_COLOUR[provider] ?? REST_COLOUR;

/** A project's colour by its rank in the scope, the same in the bar, the legend and the table. */
export function projectColours(projects: QuotaPilotUsageProject[]) {
  const rank = new Map(projects.map((p, i) => [p.name, i]));
  return (name: string) => {
    const i = rank.get(name);
    return i !== undefined && i < COLOURED ? `var(--usage-${i + 1})` : REST_COLOUR;
  };
}

export function projectLabel(t: TFunction, name: string) {
  if (name === '') return t('quota_usage.project_unknown');
  if (name === '~') return t('quota_usage.project_home');
  if (name === '/') return t('quota_usage.project_root');
  return name;
}

/** The accounts a quota scope covers, in picker order. */
export function scopeAccounts(usage: QuotaPilotUsage): QuotaPilotUsageAccount[] {
  if (usage.mode === 'provider')
    return usage.providers.find((p) => p.provider === usage.provider)?.accounts ?? [];
  if (usage.mode === 'account')
    return usage.providers.flatMap((p) => p.accounts).filter((a) => a.id === usage.scope);
  return [];
}

export function sessionLabel(t: TFunction, id: string, title: string) {
  if (id === '') return t('quota_usage.session_none');
  return title || t('quota_usage.session_untitled');
}

/**
 * One thing a session's tags say, when it is not Claude Code a person ran on this machine: it ran
 * on another device, a program ran it, or another app. `key` names an app (its tag) or explains a
 * program or a device (its detail); `raw` keeps an origin this page does not know, or the device's
 * name, shown as given.
 */
export interface SessionSource {
  kind: 'auto' | 'device' | 'app';
  key: string;
  raw?: string;
}

const DEVICE: SessionSource = { kind: 'device', key: 'why_remote' };

const SOURCES: Record<string, SessionSource> = {
  // Run by a program: one tag for all, and the session's detail says which.
  'sdk-ts': { kind: 'auto', key: 'why_sdk_ts' },
  'sdk-py': { kind: 'auto', key: 'why_sdk_py' },
  'sdk-cli': { kind: 'auto', key: 'why_print' },
  codex_exec: { kind: 'auto', key: 'why_codex_exec' },
  'Claude Code': { kind: 'auto', key: 'why_claude_code' },
  // Opened by a person in another app.
  'claude-desktop': { kind: 'app', key: 'origin_claude_desktop' },
  'codex-tui': { kind: 'app', key: 'origin_codex_cli' },
  'Codex Desktop': { kind: 'app', key: 'origin_codex_app' },
  'codex-chrome-extension-sidepanel': { kind: 'app', key: 'origin_codex_chrome' },
};

/**
 * A session's tags: where it ran (another device, by its name where known), then what ran it; none
 * for Claude Code a person ran on this machine. In a Codex view, Claude Code run by a person
 * reached Codex through the proxy, and says so; a program's run and another app keep their own tag.
 */
export function sessionSources(
  origin: string,
  onCodex: boolean,
  remote = false,
  device = ''
): SessionSource[] {
  const app: SessionSource | null = origin
    ? (SOURCES[origin] ?? { kind: 'app', key: '', raw: origin })
    : onCodex
      ? { kind: 'app', key: 'origin_proxy' }
      : null;
  const where: SessionSource[] = !remote
    ? []
    : device
      ? [{ kind: 'device', key: 'why_remote_named', raw: device }]
      : [DEVICE];
  return [...where, ...(app ? [app] : [])];
}

/** Why a read of the proxy failed, in words. */
export function failureText(t: TFunction, failure: ReadFailure): string {
  const values = failure.kind === 'payer_field' ? { rule: failure.rule } : {};
  return t(`quota_pilot.failure_${failure.kind}`, values);
}

/** A tag's text: "Automated", the device's name or "Other device", or the app's name. */
export function sourceTag(t: TFunction, source: SessionSource): string {
  if (source.kind === 'auto') return t('quota_usage.source_auto');
  if (source.kind === 'device') return source.raw ?? t('quota_usage.source_device');
  return source.raw ?? t(`quota_usage.${source.key}`);
}

// Sessions whose tags read the same count as one source: every program run is "Automated".
const tagsOf = (sources: SessionSource[]) =>
  sources.map((s) => (s.kind === 'auto' ? s.kind : `${s.kind}:${s.raw ?? s.key}`)).join('+');

export interface ProjectSources {
  /** Sessions, not counting the requests that came without one. */
  sessions: number;
  /** Each set of tags the sessions carry, with how many, most first; none for Claude Code run here. */
  sources: { source: SessionSource[]; count: number }[];
  /** Every session carries the one set of tags listed: it is said for the project, not on each row. */
  shared: boolean;
  /** Some requests came without a session. */
  none: boolean;
}

/**
 * Where a project's sessions came from, for its summary: "75 sessions · [Automated] 74 sessions",
 * and "[Other device] 3 sessions" when all share one source.
 */
export function projectSources<S extends { id: string }>(
  sessions: S[],
  sourcesOf: (session: S) => SessionSource[]
): ProjectSources {
  const counts = new Map<string, { source: SessionSource[]; count: number }>();
  for (const session of sessions) {
    if (session.id === '') continue;
    const source = sourcesOf(session);
    const entry = counts.get(tagsOf(source));
    if (entry) entry.count += 1;
    else counts.set(tagsOf(source), { source, count: 1 });
  }
  const sources = [...counts.values()]
    .filter((c) => c.source.length > 0)
    .sort((a, b) => b.count - a.count);
  return {
    sessions: [...counts.values()].reduce((sum, c) => sum + c.count, 0),
    sources,
    shared: counts.size === 1 && sources.length === 1,
    none: sessions.some((session) => session.id === ''),
  };
}

/** Whether a session's tags say a program ran it. */
export const isAutomated = (sources: SessionSource[]) => sources.some((s) => s.kind === 'auto');

/**
 * A project's sessions as its rows list them. Two or more run by programs beside sessions a person
 * ran gather under one row, so those are not lost among them.
 */
export function splitAutomated<S extends { id: string }>(
  sessions: S[],
  sourcesOf: (session: S) => SessionSource[]
): { listed: S[]; automated: S[] } {
  const automated = sessions.filter((s) => s.id !== '' && isAutomated(sourcesOf(s)));
  const listed = sessions.filter((s) => !automated.includes(s));
  return automated.length >= 2 && listed.some((s) => s.id !== '')
    ? { listed, automated }
    : { listed: sessions, automated: [] };
}

/**
 * Which token counts the providers report for cache writes: all, some (Codex reports none, so a
 * mix counts only the others'), or none.
 */
export type CacheWrites = 'all' | 'some' | 'none';

export function cacheWritesOf(providers: Iterable<string>): CacheWrites {
  const list = [...new Set(providers)];
  const codex = list.filter((p) => p === 'codex').length;
  return codex === 0 ? 'all' : codex === list.length ? 'none' : 'some';
}

/** The earliest time the log began to see any of these accounts. */
export function coveredFrom(accounts: QuotaPilotUsageAccount[]): number | null {
  const times = accounts.map((a) => a.coveredFromMs).filter((ms): ms is number => ms !== null);
  return times.length ? Math.min(...times) : null;
}

/** The i18n key naming a range as the period control does: the current window, or its days. */
export const rangeKey = (range: string) =>
  range === '7d' || range === '30d' ? `quota_usage.period_${range}` : 'quota_usage.period_now';

/** Whether a range is each account's current window (week or 5-hour), not a run of days. */
export const isWindowRange = (range: string) => range === 'week' || range === '5h';

/**
 * The key of a text that speaks of the current window: the week's, or over 5h its own (`_5h`).
 * Keys given here have both forms in every locale.
 */
export const windowKey = (key: string, range: string) =>
  `quota_usage.${key}${range === '5h' ? '_5h' : ''}`;
