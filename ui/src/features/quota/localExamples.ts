/**
 * Settings' Local tools: what the page generates for a reader to copy into a client on their own
 * machine. Everything here is text built from the reader's choices in the page; nothing is read
 * from or sent to the proxy, and no key, address or file of the reader's goes into it
 * (docs/architecture.md, "Local examples").
 */

/**
 * The band's two settings as Claude Code's `/config` lists them: the manifest's titles, defaults
 * and the range the band keeps a value to (mod/hooks/logic.ts, settingsOf).
 */
export const BAND_SETTINGS = {
  handoffAt: { title: 'Suggest a handoff at (% of context)', defaultValue: 60, max: 100 },
  confirmColdAbove: {
    title: 'Ask before a switch above (tokens)',
    defaultValue: 100_000,
    max: 10_000_000,
  },
} as const;
export type BandSetting = keyof typeof BAND_SETTINGS;

/** A whole number the band keeps as typed, 0 included; null for anything else or nothing. */
export function bandValue(key: BandSetting, text: string): number | null {
  const typed = text.trim();
  if (!/^\d{1,9}$/.test(typed)) return null;
  const value = Number(typed);
  return value <= BAND_SETTINGS[key].max ? value : null;
}

/** Claude Code's prompt cache lifetime for the main conversation; `auto` sets nothing. */
export type CacheTtl = 'auto' | '5m' | '1h';
export const CACHE_TTLS: readonly CacheTtl[] = ['auto', '5m', '1h'];

/** The `env` fragment to merge into Claude Code's settings.json; null when nothing is set. */
export function cacheTtlFragment(ttl: CacheTtl): string | null {
  if (ttl === 'auto') return null;
  return JSON.stringify({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: ttl } }, null, 2);
}

/**
 * The window the agents' query judges: '' for the weekly document (schema 1), else a schema 2
 * window by its canonical name (scripts/quota-pool.sh, "Schema 2").
 */
export type PoolWindow = '' | '5h' | '30d';
export const POOL_WINDOWS: readonly PoolWindow[] = ['', '5h', '30d'];

export interface PoolChoice {
  /** Models as the proxy lists them for clients; none asks for the accounts alone. */
  models: string[];
  /** A percent from 0 to 100 as typed; '' asks for no verdict. */
  floor: string;
  window: PoolWindow;
}

export type PoolProblem = 'floor_needs_model' | 'window_needs_model' | 'floor_range';
export type PoolCommand =
  | { ok: true; command: string; args: string[]; example: string }
  | { ok: false; problem: PoolProblem };

/**
 * What a schema 2 call carries for the agent that runs it (scripts/quota-pool.sh, "Schema 2"): the
 * answer is checked with python3, and an older quota-pilot leaves the window unmeasured.
 */
export const POOL_V2_NOTE = [
  '# Schema 2 needs python3, which checks the answer before it is printed.',
  '# Exit 3 POOL_SCHEMA_UNSUPPORTED (an older quota-pilot), POOL_RESPONSE_INVALID or',
  '# POOL_V2_UNAVAILABLE leaves this window unmeasured: never decide on the weekly answer instead.',
].join('\n');

/** The floor the CLI takes: digits with an optional fraction, 0 to 100. */
const floorOk = (floor: string) => /^\d{1,3}(\.\d+)?$/.test(floor) && Number(floor) <= 100;

/** A word the shell passes as written: plain words bare, anything else in single quotes. */
const shellWord = (word: string) =>
  /^[A-Za-z0-9._:/@+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;

/**
 * The `quota-pool` call for a choice, as the CLI parses it: each model judged on its own against
 * the one floor and window, or what is missing for the CLI to take it.
 */
export function poolCommand({ models, floor: typed, window }: PoolChoice): PoolCommand {
  const floor = typed.trim();
  if (floor && !floorOk(floor)) return { ok: false, problem: 'floor_range' };
  if (floor && models.length === 0) return { ok: false, problem: 'floor_needs_model' };
  if (window && models.length === 0) return { ok: false, problem: 'window_needs_model' };
  const args = [
    ...(window ? ['--schema-version', '2'] : []),
    ...models.flatMap((model) => ['--model', model]),
    ...(window ? ['--window', window] : []),
    ...(floor ? ['--floor', floor] : []),
  ];
  const command = ['quota-pool', ...args.map(shellWord)].join(' ');
  return { ok: true, args, command, example: window ? `${command}\n${POOL_V2_NOTE}` : command };
}

/** How Codex shows a session: the terminal commands alone, or with the experimental footer too. */
export type CodexSurface = 'command' | 'codex_statusline';

/** Where a handoff note's prompt comes from: the band's own, or a file of the reader's. */
export type HandoffPrompt = 'built_in' | 'local_file';

/** Every choice of the Local tools section; the policy draft holds none of them. */
export interface LocalChoices {
  handoffAt: string;
  confirmColdAbove: string;
  cacheTtl: CacheTtl;
  handoffPrompt: HandoffPrompt;
  pool: PoolChoice;
  codex: CodexSurface;
}

export const LOCAL_DEFAULTS: LocalChoices = {
  handoffAt: String(BAND_SETTINGS.handoffAt.defaultValue),
  confirmColdAbove: String(BAND_SETTINGS.confirmColdAbove.defaultValue),
  cacheTtl: 'auto',
  handoffPrompt: 'built_in',
  pool: { models: [], floor: '', window: '' },
  codex: 'command',
};

/** The terminal commands for one Codex thread, with its id left for the reader to fill in. */
export const CODEX_READ = [
  'quota-session show --session codex:<thread id>',
  'quota-session watch --session codex:<thread id>',
].join('\n');
export const CODEX_SWITCH = 'quota-session switch <account id> --session codex:<thread id>';
export const CODEX_FOOTER_SETUP =
  '~/.local/share/cliproxy-kit/quota-session/current/setup install --codex';
export const CODEX_FOOTER_REMOVE =
  '~/.local/share/cliproxy-kit/quota-session/current/setup remove --codex';

/**
 * Gemini CLI through the proxy with an API key: the two variables it reads for the Gemini API's
 * address and key (Gemini CLI docs/reference/configuration.md, GOOGLE_GEMINI_BASE_URL and
 * GEMINI_API_KEY), as placeholders the reader fills in. Plain lines, never a command: no key and
 * no shell expansion is ever in it.
 */
export const GEMINI_ENV = [
  'GOOGLE_GEMINI_BASE_URL="<proxy address>"',
  'GEMINI_API_KEY="<client key>"',
].join('\n');
