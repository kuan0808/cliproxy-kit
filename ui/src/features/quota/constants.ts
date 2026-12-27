/** Provider tab order, and the order provider groups are listed in. */
export const QUOTA_TAB_ORDER: readonly string[] = [
  'claude',
  'antigravity',
  'codex',
  'xai',
  'kimi',
  'devin',
  'meta',
];

/** Where a provider goes in that order; one not in it goes after them all. */
export const providerRank = (provider: string) => {
  const index = QUOTA_TAB_ORDER.indexOf(provider);
  return index === -1 ? QUOTA_TAB_ORDER.length : index;
};

export type QuotaTabId = string;

/**
 * ledger = one dense row per credential in routing order; usage = what each session used;
 * forecast = each provider's quota left over time, and that line continued at a pace;
 * settings = which accounts are used and in what order; every change counts at once.
 */
export const QUOTA_VIEWS = ['ledger', 'usage', 'forecast', 'settings'] as const;

export type QuotaView = (typeof QUOTA_VIEWS)[number];

/** Remaining-quota levels, as the panel's quota meters colour them: high from 70%, medium from 30%. */
export const QUOTA_PROGRESS_HIGH_THRESHOLD = 70;
export const QUOTA_PROGRESS_MEDIUM_THRESHOLD = 30;

/** A quota meter's level by what is left, in percent. */
export const levelOf = (remaining: number) =>
  remaining >= QUOTA_PROGRESS_HIGH_THRESHOLD
    ? 'high'
    : remaining >= QUOTA_PROGRESS_MEDIUM_THRESHOLD
      ? 'medium'
      : 'low';
