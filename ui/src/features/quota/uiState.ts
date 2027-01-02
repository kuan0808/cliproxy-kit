import { QUOTA_VIEWS, type QuotaTabId, type QuotaView } from './constants';

/** The page's choices, kept in this browser so the page opens the way it was left. */
export type QuotaUiState = {
  tab?: QuotaTabId;
  view?: QuotaView;
  /** Ledger shows full emails instead of masked labels. */
  showEmails?: boolean;
  /** The providers whose Forecast card has Details on. */
  forecastDetails?: string[];
  /** The quota window Usage and Forecast look at: `5h`, `7d` or a model's own week (`7d_fable`). */
  window?: string;
  /** What Usage breaks down: the window's current run, or the last 7 or 30 days. */
  usagePeriod?: UsagePeriod;
  /** Usage by provider, or the sessions that crossed providers. */
  usageView?: UsageView;
  /** What Usage showed last, for a reload of it. */
  usage?: UsagePlace;
};

/** Whose usage: `scope` is a provider's total or an account's opaque reference, else empty. */
export type UsagePlace = { tab: QuotaTabId; window: string; scope: string };

export type UsagePeriod = 'now' | '7d' | '30d';
export const USAGE_PERIODS: readonly UsagePeriod[] = ['now', '7d', '30d'];

export type UsageView = 'providers' | 'crossing';
export const USAGE_VIEWS: readonly UsageView[] = ['providers', 'crossing'];

const isWindow = (value: unknown): value is string =>
  typeof value === 'string' && /^(7d(_[a-z0-9]+)*|[1-9]\d*[dhms](@[a-z0-9_.-]+)?(#secondary)?)$/.test(value);

const QUOTA_UI_STATE_KEY = 'quota-pilot.uiState';

const QUOTA_VIEW_SET = new Set<string>(QUOTA_VIEWS);

export const isQuotaView = (value: unknown): value is QuotaView =>
  typeof value === 'string' && QUOTA_VIEW_SET.has(value);

export const readQuotaUiState = (): QuotaUiState | null => {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(QUOTA_UI_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as QuotaUiState;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      // A provider tab is checked against the providers on screen when the page draws.
      tab: typeof parsed.tab === 'string' && parsed.tab ? parsed.tab : undefined,
      view: isQuotaView(parsed.view) ? parsed.view : undefined,
      showEmails: typeof parsed.showEmails === 'boolean' ? parsed.showEmails : undefined,
      forecastDetails: Array.isArray(parsed.forecastDetails)
        ? parsed.forecastDetails.filter((p) => typeof p === 'string')
        : undefined,
      window: isWindow(parsed.window) ? parsed.window : undefined,
      usagePeriod: USAGE_PERIODS.includes(parsed.usagePeriod as UsagePeriod)
        ? parsed.usagePeriod
        : undefined,
      usageView: USAGE_VIEWS.includes(parsed.usageView as UsageView) ? parsed.usageView : undefined,
      usage:
        typeof parsed.usage?.tab === 'string' &&
        typeof parsed.usage.scope === 'string' &&
        isWindow(parsed.usage.window)
          ? parsed.usage
          : undefined,
    };
  } catch {
    return null;
  }
};

/**
 * Merge into whatever is already stored: callers write one preference at a time, so a
 * whole-object write would drop the others.
 */
export const writeQuotaUiState = (state: QuotaUiState) => {
  if (typeof window === 'undefined') return;
  try {
    const next = { ...readQuotaUiState(), ...state };
    window.localStorage.setItem(QUOTA_UI_STATE_KEY, JSON.stringify(next));
  } catch {
    // Without storage the page opens on its defaults.
  }
};
