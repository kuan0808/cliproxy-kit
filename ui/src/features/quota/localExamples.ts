/**
 * What the page gives a reader to copy into a client on their own machine, for Settings' Local
 * tools and for Help: fixed commands, and text built from the reader's choices in the page. Nothing
 * is read from or sent to the proxy, and no key, address or file of the reader's goes into it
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

export const POOL_INSTALL = [
  'mkdir -p "$HOME/.local/bin"',
  'curl -fsSL https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-pool -o "$HOME/.local/bin/quota-pool"',
  'chmod +x "$HOME/.local/bin/quota-pool"',
  'export PATH="$HOME/.local/bin:$PATH"',
].join(' &&\n');

/**
 * The window the agents' query judges: '' for the weekly document (schema 1), else a schema 2
 * window by its canonical name (scripts/quota-pool.sh, "Schema 2").
 */
export type PoolWindow = string;

/** What the chooser offers. '' already asks for the week, so an account's `7d` adds no second one. */
export function poolWindows(kinds: string[]): string[] {
  const names = new Set(['', '5h', '30d']);
  for (const kind of kinds) {
    const name = kind.split('#')[0].replace(/^7d_/, '7d@');
    const duration = /^([1-9]\d{0,8})([dhms])(@[a-z][a-z0-9_-]{0,47})?$/.exec(name);
    if (duration) {
      const [, amount, unit] = duration;
      if (unit !== 'd' && Number(amount) % (unit === 'h' ? 24 : 60) === 0) continue;
    }
    if (name !== '7d' && (duration || name === 'day@pacific')) {
      names.add(name);
    }
  }
  return [...names];
}

export interface PoolChoice {
  /** Models as the proxy lists them for clients; none asks for the accounts alone. */
  models: string[];
  /** A percent from 0 to 100 as typed; '' asks for no verdict. */
  floor: string;
  window: PoolWindow;
}

export type PoolProblem = 'window_needs_model' | 'floor_range';
export type PoolCommand =
  | { ok: true; command: string; args: string[] }
  | { ok: false; problem: PoolProblem };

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
  if (floor && models.length === 0) return { ok: false, problem: 'window_needs_model' };
  if (window && models.length === 0) return { ok: false, problem: 'window_needs_model' };
  const args = [
    ...(window ? ['--schema-version', '2'] : []),
    ...models.flatMap((model) => ['--model', model]),
    ...(window ? ['--window', window] : []),
    ...(floor ? ['--floor', floor] : []),
  ];
  const command = ['quota-pool', ...args.map(shellWord)].join(' ');
  return { ok: true, args, command };
}

/** How Codex shows a session: the terminal commands alone, or with the experimental footer too. */
export type CodexSurface = 'command' | 'watch' | 'switch' | 'codex_statusline';

/** Where a handoff note's prompt comes from: the band's own, or a file of the reader's. */
export type HandoffPrompt = 'built_in' | 'local_file';

/** Every choice of the Local tools section; the policy draft holds none of them. */
export interface LocalChoices {
  handoffAt: string;
  confirmColdAbove: string;
  cacheTtl: CacheTtl;
  handoffPrompt: HandoffPrompt;
  pool: PoolChoice;
  client: 'claude' | 'pool' | 'codex' | 'gemini';
  thread: string;
  account: string;
  codex: CodexSurface;
}

export const LOCAL_DEFAULTS: LocalChoices = {
  handoffAt: String(BAND_SETTINGS.handoffAt.defaultValue),
  confirmColdAbove: String(BAND_SETTINGS.confirmColdAbove.defaultValue),
  cacheTtl: 'auto',
  handoffPrompt: 'built_in',
  pool: { models: [], floor: '', window: '' },
  client: 'claude',
  thread: '',
  account: '',
  codex: 'command',
};

export function codexCommand({ codex, thread, account }: LocalChoices) {
  const validThread = /^[A-Za-z0-9._:-]{1,240}$/.test(thread);
  const validAccount = codex !== 'switch' || /^[0-9a-f]{16}$/.test(account);
  const run = (verb: string) =>
    validThread ? `quota-session ${verb} --session 'codex:${thread}'` : '';
  const verify = run('show');
  let command = '';
  if (codex === 'watch') command = run('watch');
  if (codex === 'switch' && validAccount) command = run(`switch ${account}`);
  return { validThread, validAccount, verify, command };
}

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

/** What a command takes as the reader's own address and key: never filled in by the page. */
export const poolKeys = (address: string, key: string) =>
  `export QUOTA_POOL_URL='${address}'\nexport QUOTA_POOL_KEY='${key}'`;
export const geminiEnv = (address: string, key: string) =>
  GEMINI_ENV.replace('<proxy address>', address).replace('<client key>', key);

export const POOL_ASK = 'quota-pool --model claude-fable-5-2 --floor 25';

/** As docs/clients.md has them. Each file is checked before it is unpacked. */
export const SESSION_INSTALL = [
  'p=darwin_arm64',
  'release=https://github.com/kuan0808/cliproxy-kit/releases/latest',
  'file=quota-session_$p.tar.gz',
  'curl -fsSLo "$file" "$release/download/$file" &&',
  '  curl -fsSLo checksums.txt "$release/download/checksums.txt" &&',
  `  awk -v file="$file" '$2 == file { print }' checksums.txt > archive.sha256 &&`,
  '  shasum -a 256 -c archive.sha256 &&',
  '  tar -xzf "$file" && quota-session/setup install --link',
].join('\n');
const SESSION_SETUP =
  '"${XDG_DATA_HOME:-$HOME/.local/share}/cliproxy-kit/quota-session/current/setup"';
export const SESSION_CODEX = `${SESSION_SETUP} install --codex`;
export const SESSION_REMOVE = `${SESSION_SETUP} remove --codex`;
