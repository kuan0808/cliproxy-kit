import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BAND_SETTINGS,
  cacheTtlFragment,
  POOL_ASK,
  POWERSHELL,
  SHELL,
} from '@/features/quota/localExamples';
import en from '@/i18n/locales/en.json';
import ru from '@/i18n/locales/ru.json';
import zhCN from '@/i18n/locales/zh-CN.json';
import zhTW from '@/i18n/locales/zh-TW.json';

// Several tests start a shell for each command, which a busy machine can take seconds over.
setDefaultTimeout(30000);

const manifest = JSON.parse(
  readFileSync(new URL('../../mod/.claude-plugin/plugin.json', import.meta.url), 'utf8')
) as { userConfig: Record<string, { title: string; default: number }> };
const quotaPool = fileURLToPath(new URL('../../scripts/quota-pool.sh', import.meta.url));

/** Runs the agents' command as given, with no proxy named, so it stops after its parser. */
const parse = (args: string[]) => {
  const run = spawnSync('bash', [quotaPool, ...args], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
  });
  return { status: run.status, out: run.stdout };
};

describe('Claude Code: the band settings the steps name', () => {
  const named = [
    ['handoffAt', 't_claude_2'],
    ['confirmColdAbove', 't_claude_3'],
  ] as const;

  test('are the band manifest’s own titles and defaults', () => {
    for (const [key] of named) {
      const { title, default: defaultValue } = manifest.userConfig[key];
      expect<object>(BAND_SETTINGS[key]).toEqual({ title, defaultValue });
    }
  });

  test('stand in Help under that title and with that default, in every language', () => {
    for (const { quota_help: help } of [en, zhTW, zhCN, ru])
      for (const [key, line] of named) {
        expect(help[line]).toContain(BAND_SETTINGS[key].title);
        expect(help[line]).toContain(String(BAND_SETTINGS[key].defaultValue));
      }
  });
});

test('the cache lifetime is one env key in a JSON fragment to merge', () => {
  expect(JSON.parse(cacheTtlFragment('1h'))).toEqual({
    env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' },
  });
});

describe('the agents’ quota query', () => {
  // On Windows scripts/test_windows_commands.py runs what stands here for it.
  const inShell = process.platform === 'win32' ? test.skip : test;
  inShell('a clean shell can run the release asset after installation in a spaced path', () => {
    const home = mkdtempSync(join(process.cwd(), 'pool home '));
    try {
      const shell = [
        'curl() {',
        '  [ "$1" = -fsSL ] && [ "$2" = "$ASSET" ] && [ "$3" = -o ] &&',
        '  [ "$4" = "$HOME/.local/bin/quota-pool" ] && cat "$Q" > "$4"',
        '}',
        SHELL.poolInstall,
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
});

describe('the commands Help shows', () => {
  const guide = readFileSync(new URL('../../docs/clients.md', import.meta.url), 'utf8');
  /** Without the indent of the list a block stands in. */
  const lines = guide.replace(/^ +/gm, '');

  test('quota-session: as docs/clients.md has them', () => {
    expect(guide).toContain(`\n\`\`\`sh\n${SHELL.sessionInstall}\n\`\`\`\n`);
    expect(guide).toContain(`\n\`\`\`powershell\n${POWERSHELL.sessionInstall}\n\`\`\`\n`);
    expect(guide).toContain(`\n\`\`\`powershell\n${POWERSHELL.poolInstall}\n\`\`\`\n`);
    for (const { sessionCodex } of [SHELL, POWERSHELL])
      expect(lines).toContain(`\n${sessionCodex}\n`);
    // The guide shortens the path of this one, which ends the same.
    expect(guide).toContain('run `setup remove --codex`');
    for (const { sessionCodex, sessionRemove } of [SHELL, POWERSHELL])
      expect(sessionRemove).toBe(sessionCodex.replace('install', 'remove'));
  });

  test('each is one the shell can read, and starts nothing by itself', () => {
    const { sessionInstall, sessionCodex, sessionRemove, poolKeys } = SHELL;
    const keys = poolKeys('https://proxy.example', 'your key');
    for (const command of [sessionInstall, sessionCodex, sessionRemove, POOL_ASK, keys]) {
      const run = spawnSync('bash', ['-n'], { input: command, encoding: 'utf8' });
      expect([command, run.status, run.stderr]).toEqual([command, 0, '']);
    }
  });

  test('quota-pool: the query is one its parser takes', () => {
    const [name, ...args] = POOL_ASK.split(' ');
    expect([name, parse(args).status]).toEqual(['quota-pool', 3]);
  });
});
