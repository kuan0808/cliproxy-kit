import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BAND_SETTINGS,
  bandValue,
  cacheTtlFragment,
  POOL_ASK,
  POOL_INSTALL,
  poolCommand,
  poolKeys,
  poolWindows,
  SESSION_CODEX,
  SESSION_INSTALL,
  SESSION_REMOVE,
} from '@/features/quota/localExamples';

// Several tests start a shell for each command, which a busy machine can take seconds over.
setDefaultTimeout(30000);

const manifest = JSON.parse(
  readFileSync(new URL('../../mod/.claude-plugin/plugin.json', import.meta.url), 'utf8')
) as { userConfig: Record<string, { title: string; default: number }> };
const quotaPool = fileURLToPath(new URL('../../scripts/quota-pool.sh', import.meta.url));

/** Runs the agents' command as generated, with no proxy named, so it stops after its parser. */
const parse = (args: string[]) => {
  const run = spawnSync('bash', [quotaPool, ...args], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
  });
  return { status: run.status, out: run.stdout };
};

describe('Claude Code: the band settings the steps name', () => {
  test('are the band manifest’s own titles and defaults', () => {
    const band: Record<string, { title: string; defaultValue: number }> = BAND_SETTINGS;
    for (const key of ['handoffAt', 'confirmColdAbove']) {
      expect(band[key].title).toBe(manifest.userConfig[key].title);
      expect(band[key].defaultValue).toBe(manifest.userConfig[key].default);
    }
  });

  test('take a whole number in the band’s range, 0 included, and nothing else', () => {
    expect(bandValue('handoffAt', '0')).toBe(0);
    expect(bandValue('handoffAt', ' 75 ')).toBe(75);
    expect(bandValue('handoffAt', '100')).toBe(100);
    expect(bandValue('handoffAt', '101')).toBeNull();
    expect(bandValue('handoffAt', '')).toBeNull();
    expect(bandValue('handoffAt', '7.5')).toBeNull();
    expect(bandValue('confirmColdAbove', '10000000')).toBe(10_000_000);
    expect(bandValue('confirmColdAbove', '10000001')).toBeNull();
    expect(bandValue('confirmColdAbove', '-1')).toBeNull();
  });
});

describe('Claude Code: the cache lifetime', () => {
  test('is one env key in a JSON fragment to merge, and none on auto', () => {
    expect(JSON.parse(cacheTtlFragment('1h')!)).toEqual({
      env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' },
    });
    expect(JSON.parse(cacheTtlFragment('5m')!)).toEqual({
      env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' },
    });
    expect(cacheTtlFragment('auto')).toBeNull();
  });
});

describe('the agents’ quota query', () => {
  const ok = (choice: Parameters<typeof poolCommand>[0]) => {
    const result = poolCommand(choice);
    if (!result.ok) throw new Error(`expected a command, got ${result.problem}`);
    return result;
  };

  test('with no model is the accounts alone, on the weekly document', () => {
    expect(ok({ models: [], floor: '', window: '' }).command).toBe('quota-pool');
  });

  test('a blank floor asks for no verdict, and 0 is a floor of its own', () => {
    const models = ['gpt-6.3-astra', 'claude-opus-5-5'];
    expect(ok({ models, floor: '', window: '' }).command).toBe(
      'quota-pool --model gpt-6.3-astra --model claude-opus-5-5'
    );
    expect(ok({ models, floor: '0', window: '' }).command).toBe(
      'quota-pool --model gpt-6.3-astra --model claude-opus-5-5 --floor 0'
    );
  });

  test('another window asks schema 2 by name, with or without a floor (N4)', () => {
    const scoped = ok({ models: ['gpt-6.3-astra'], floor: '25', window: '30d' });
    expect(scoped.command).toBe(
      'quota-pool --schema-version 2 --model gpt-6.3-astra --window 30d --floor 25'
    );
    expect(ok({ models: ['claude-fable'], floor: '', window: '7d@fable' }).command).toBe(
      'quota-pool --schema-version 2 --model claude-fable --window 7d@fable'
    );
    // The weekly call stays as the CLI has always taken it, with nothing added.
    const weekly = ok({ models: ['gpt-6.3-astra'], floor: '25', window: '' });
    expect(weekly.command).toBe('quota-pool --model gpt-6.3-astra --floor 25');
    expect(ok({ models: ['gpt-6.3-astra'], floor: '', window: '5h' }).command).toBe(
      'quota-pool --schema-version 2 --model gpt-6.3-astra --window 5h'
    );
  });

  test('says what is missing rather than give a command the CLI turns away', () => {
    expect(poolCommand({ models: [], floor: '25', window: '' })).toEqual({
      ok: false,
      problem: 'window_needs_model',
    });
    expect(poolCommand({ models: [], floor: '', window: '30d' })).toEqual({
      ok: false,
      problem: 'window_needs_model',
    });
    expect(poolCommand({ models: ['m'], floor: '100.5', window: '' })).toEqual({
      ok: false,
      problem: 'floor_range',
    });
    expect(poolCommand({ models: ['m'], floor: 'lots', window: '' })).toEqual({
      ok: false,
      problem: 'floor_range',
    });
    // The CLI itself: a floor without a model is a usage error, exit 2.
    expect(parse(['--floor', '25']).status).toBe(2);
  });

  test('a name the shell would read is quoted, so it reaches the CLI as written', () => {
    expect(ok({ models: ["team's-$(opus)"], floor: '', window: '' }).command).toBe(
      `quota-pool --model 'team'\\''s-$(opus)'`
    );
  });

  test('a clean shell can run the release asset after installation in a spaced path', () => {
    const home = mkdtempSync(join(process.cwd(), 'pool home '));
    try {
      const shell = [
        'curl() {',
        '  [ "$1" = -fsSL ] && [ "$2" = "$ASSET" ] && [ "$3" = -o ] &&',
        '  [ "$4" = "$HOME/.local/bin/quota-pool" ] && cat "$Q" > "$4"',
        '}',
        POOL_INSTALL,
        'command -v quota-pool && quota-pool',
      ].join('\n');
      const run = spawnSync('bash', ['-c', shell], {
        env: {
          HOME: home,
          PATH: '/usr/bin:/bin',
          ASSET: 'https://github.com/kuan0808/cliproxy-kit/releases/latest/download/quota-pool',
          Q: quotaPool,
        },
        encoding: 'utf8',
      });
      const [path, ...out] = run.stdout.split('\n');
      expect(path).toBe(join(home, '.local/bin/quota-pool'));
      expect(run.status).toBe(3);
      expect(JSON.parse(out.join('\n')).code).toBe('NO_PROXY_URL');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('every command it gives passes the CLI’s own parser', () => {
    const choices: Parameters<typeof poolCommand>[0][] = [
      { models: [], floor: '', window: '' },
      { models: ['claude-opus-5-5'], floor: '', window: '' },
      { models: ['claude-opus-5-5', 'gpt-6.3-astra'], floor: '0', window: '' },
      { models: ['claude-opus-5-5'], floor: '15.5', window: '' },
      { models: ['gpt-6.3-astra'], floor: '25', window: '30d' },
      { models: ['gpt-6.3-astra'], floor: '', window: '5h' },
    ];
    for (const choice of choices) {
      const { args, command } = ok(choice);
      // Past the parser, the CLI stops at the missing proxy: exit 3, never a usage error.
      const run = parse(args);
      expect(run.status).toBe(3);
      expect(JSON.parse(run.out).code).toBe('NO_PROXY_URL');
      // The example as copied, pasted into a shell where quota-pool is the CLI, does the same.
      const pasted = spawnSync('bash', ['-c', `quota-pool() { bash "$Q" "$@"; }\n${command}`], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', Q: quotaPool },
        encoding: 'utf8',
      });
      expect(pasted.status).toBe(3);
      expect(JSON.parse(pasted.stdout).code).toBe('NO_PROXY_URL');
    }
  });

  test('a quoted name reaches the CLI as written when the example is pasted', () => {
    const { command } = ok({ models: ["team's-$(opus)"], floor: '', window: '' });
    // A stand-in for the CLI that prints its arguments, one per line.
    const pasted = spawnSync('bash', ['-c', `quota-pool() { printf '%s\\n' "$@"; }\n${command}`], {
      encoding: 'utf8',
    });
    expect(pasted.stdout).toBe("--model\nteam's-$(opus)\n");
  });
});

test('only canonical pool names reach the chooser', () => {
  // A plain `7d` is the week '' already offers, so it adds no second one.
  expect(
    poolWindows(['7d', '168h', '60s', '120m', 'day@pacific', '7d_fable', '30d#secondary'])
  ).toEqual([
    '',
    '5h',
    '30d',
    'day@pacific',
    '7d@fable',
  ]);
});

describe('the commands Help shows', () => {
  const guide = readFileSync(new URL('../../docs/clients.md', import.meta.url), 'utf8');
  /** Without the indent of the list a block stands in. */
  const lines = guide.replace(/^ +/gm, '');

  test('quota-session: as docs/clients.md has them', () => {
    expect(guide).toContain(`\n\`\`\`sh\n${SESSION_INSTALL}\n\`\`\`\n`);
    expect(lines).toContain(`\n${SESSION_CODEX}\n`);
    // The guide shortens the path of this one, which ends the same.
    expect(guide).toContain('run `setup remove --codex`');
    expect(SESSION_REMOVE).toBe(SESSION_CODEX.replace('install', 'remove'));
  });

  test('each is one the shell can read, and starts nothing by itself', () => {
    const keys = poolKeys('https://proxy.example', 'your key');
    for (const command of [SESSION_INSTALL, SESSION_CODEX, SESSION_REMOVE, POOL_ASK, keys]) {
      const run = spawnSync('bash', ['-n'], { input: command, encoding: 'utf8' });
      expect([command, run.status, run.stderr]).toEqual([command, 0, '']);
    }
  });

  test('quota-pool: the query is one its parser takes', () => {
    const [name, ...args] = POOL_ASK.split(' ');
    expect([name, parse(args).status]).toEqual(['quota-pool', 3]);
  });
});
