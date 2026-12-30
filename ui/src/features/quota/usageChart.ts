import type { QuotaPilotUsage, QuotaPilotUsageAccount, QuotaPilotUsageProject } from '@/types';
import { isWindowRange, projectColours, REST_COLOUR, scopeAccounts } from './usageFormat';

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
interface ProviderBlock {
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

export function blocksOf(usage: QuotaPilotUsage): ProviderBlock[] {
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

export interface Block extends ProviderBlock {
  parts: Record<string, number>;
  named: string[];
}

/** Only projects with a distinct segment in this report get a colour in its table. */
export function chartBlocks(usage: QuotaPilotUsage) {
  const palette = projectColours(usage.projects);
  const named = new Set<string>();
  const blocks = blocksOf(usage).map((block) => {
    const rows = isWindowRange(usage.range)
      ? block.accounts.filter((a) => !a.noWindow)
      : usage.daily[block.provider] ?? [];
    const parts: Record<string, number> = Object.create(null);
    for (const row of rows) {
      for (const [name, value] of Object.entries(row.projects)) {
        parts[name] = (parts[name] ?? 0) + value;
      }
    }
    const projects = namedProjects(parts, usage.projects, palette);
    projects.forEach((name) => named.add(name));
    return { ...block, parts, named: projects };
  });
  const colourOf = (name: string) => (named.has(name) ? palette(name) : REST_COLOUR);
  return { blocks, colourOf };
}
