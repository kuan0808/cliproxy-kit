// The Codex footer as the installed Codex draws it, for the READMEs: in a tmux server of its own, with
// the repository's `quota-session statusline`, against a made-up upstream in this process. Codex starts
// with empty homes, in a sandbox that keeps it on this machine and off a running proxy: no quota is spent.
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { until, type Theme } from './chrome.ts';
import type { Lang } from './readme-terminal.ts';

const ROOT = `${import.meta.dir}/../..`;
const MODEL = 'gpt-6.3-astra';
const TALK = {
  en: ['Add tests for the rate limiter', 'Added 6 tests for the rate limiter. All pass.'],
  'zh-TW': ['替流量限制補上測試', '已補上 6 個流量限制的測試，全部通過。'],
};

/** Codex's own model list without its notices about newer models, read offline. */
export async function codexModels(home: string): Promise<string> {
  mkdirSync(home, { recursive: true });
  const offline = '(version 1)(allow default)(deny network-outbound)';
  const codex = Bun.spawn(
    ['sandbox-exec', '-p', offline, 'codex', 'debug', 'models', '--bundled'],
    {
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home },
      stderr: 'ignore',
    }
  );
  const list = await new Response(codex.stdout).json();
  for (const model of list.models) model.availability_nux = model.upgrade = null;
  return JSON.stringify(list);
}

const iso = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

/** The plugin's answer about a linked thread, in the shape scripts/test_quota_statusline.py uses. */
function session(thread: string | null) {
  const window = (kind: string, remaining: number, resets: number) => ({
    kind,
    remaining,
    observed_at: iso(-22),
    reset_at: iso(resets),
  });
  const id = '0'.repeat(16);
  const account = {
    id,
    auth_index: '',
    label: 'm•••',
    order: 1,
    tier: 1,
    reason: 'ready',
    sessions: 1,
    limiting_window: '7d',
    windows: [window('5h', 0.81, 9000), window('7d', 0.59, 260000)],
  };
  return {
    schema_version: 1,
    boot_id: 'b',
    generated_at: iso(0),
    session: {
      id: thread,
      generation: 1,
      provider: 'codex',
      model: MODEL,
      auth_id: id,
      auth_label: account.label,
      binding_reason: '',
      switch_imminent: false,
      totals: {},
      last: {},
      last_seen: iso(-5),
    },
    pool: { codex: { health: 'healthy', credentials: [account] } },
  };
}

function upstream(models: string, reply: string) {
  const usage = {
    input_tokens: 1,
    input_tokens_details: null,
    output_tokens: 1,
    output_tokens_details: null,
    total_tokens: 2,
  };
  const content = [{ type: 'output_text', text: reply }];
  const events = [
    { type: 'response.created', response: { id: 'resp_stub' } },
    {
      type: 'response.output_item.done',
      item: { type: 'message', role: 'assistant', id: 'msg_stub', content },
    },
    { type: 'response.completed', response: { id: 'resp_stub', usage } },
  ];
  const turn = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      await request.arrayBuffer();
      if (pathname === '/v1/models')
        return new Response(models, { headers: { 'content-type': 'application/json' } });
      if (pathname === '/v0/resource/plugins/quota-pilot/session')
        return Response.json(session(request.headers.get('x-quota-session')));
      if (request.method === 'POST' && pathname.endsWith('/responses'))
        return new Response(turn, { headers: { 'content-type': 'text/event-stream' } });
      return Response.json({}, { status: 404 });
    },
  });
}

/** The whole Codex screen with its colours, once the footer is on it. */
export async function codexScreen(folder: string, models: string, lang: Lang, theme: Theme) {
  for (let tries = 1; ; tries++) {
    const screen = await capture(folder, models, lang, theme);
    // On a busy machine Codex can miss the terminal's answer about its background, and then draws the
    // prompt without one, in other colours.
    const wrong = !screen.includes('\x1b[48;2;')
      ? 'Codex did not learn the background'
      : screen.match(/\d+ warnings?/)?.[0];
    if (!wrong) return screen;
    if (tries === 3) throw new Error(`the ${lang} ${theme} Codex screen is not right: ${wrong}`);
  }
}

/** One turn, then `/statusline`. */
async function capture(folder: string, models: string, lang: Lang, theme: Theme) {
  rmSync(folder, { recursive: true, force: true });
  const [ask, reply] = TALK[lang];
  const server = upstream(models, reply);
  const url = `http://127.0.0.1:${server.port}`;
  const locale = lang === 'en' ? 'en_US.UTF-8' : 'zh_TW.UTF-8';
  for (const name of ['home', 'codex', 'project'])
    mkdirSync(`${folder}/${name}`, { recursive: true });
  const project = realpathSync(`${folder}/project`);
  writeFileSync(
    `${folder}/codex/config.toml`,
    `model = "${MODEL}"
model_provider = "cliproxyapi"
check_for_update_on_startup = false
[model_providers.cliproxyapi]
name = "OpenAI"
base_url = "${url}/v1"
model_catalog_url = "${url}/v1/models"
experimental_bearer_token = "stub"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[features]
api_key_model_discovery = true
daemon_auto_start = false
[projects."${project}"]
trust_level = "trusted"
[mcp_servers.quota-pilot]
command = "${Bun.which('python3')}"
args = ["${realpathSync(ROOT)}/scripts/quota-session.py", "statusline"]
env = { QUOTA_POOL_URL = "${url}", QUOTA_POOL_KEY = "stub", LC_ALL = "${locale}", PYTHONDONTWRITEBYTECODE = "1" }
`
  );
  // This machine only, where Codex also reaches a server of its own, and never a proxy's usual port.
  const only = `(version 1)(allow default)(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))(deny network-outbound (remote ip "localhost:8317"))`;
  const start = [
    ...[
      'env',
      '-i',
      `PATH=${process.env.PATH}`,
      `HOME=${folder}/home`,
      `CODEX_HOME=${folder}/codex`,
    ],
    ...[`LANG=${locale}`, `LC_ALL=${locale}`, 'TERM=tmux-256color', 'COLORTERM=truecolor'],
    ...['sandbox-exec', '-p', only, 'codex'],
  ];
  const tmux = (...args: string[]) => {
    const run = Bun.spawnSync(['tmux', '-S', `${folder}/tmux`, '-f', '/dev/null', ...args]);
    if (!run.success) throw new Error(`tmux ${args[0]}: ${run.stderr}`);
    return run.stdout.toString();
  };
  const screen = () => tmux('capture-pane', '-p', '-t', 'c');
  const see = (words: string) =>
    until(`Codex to show "${words}"`, 120_000, () => screen().includes(words)).catch((error) => {
      throw new Error(`${error.message}; its screen:\n${screen().trimEnd()}`);
    });
  const press = async (key: string) => {
    tmux('send-keys', '-t', 'c', key);
    await Bun.sleep(600);
  };
  const say = async (words: string) => {
    tmux('send-keys', '-t', 'c', '-l', '--', words);
    await Bun.sleep(800); // Codex takes an Enter right behind the words as part of a paste
    await press('Enter');
  };
  try {
    // The pane waits until tmux has its colours: Codex asks for the background and picks its own by it.
    const shell = `until [ -e ../coloured ]; do sleep 0.1; done; exec ${start.map((word) => Bun.$.escape(word)).join(' ')}`;
    tmux('new-session', '-d', '-x', '103', '-y', '34', '-s', 'c', '-c', project, shell);
    const look = theme === 'dark' ? 'fg=#ffffff,bg=#1a1a1a' : 'fg=#000000,bg=#ffffff';
    tmux('set', '-g', 'window-style', look);
    tmux('set', '-g', 'window-active-style', look);
    tmux('set', '-g', 'status', 'off');
    writeFileSync(`${folder}/coloured`, '');
    await see('Ask Codex');
    await Bun.sleep(1000);
    await say(ask);
    await see(reply);
    await Bun.sleep(1000);
    await say('/statusline');
    await see('Choose a status line provider');
    await press('Enter');
    await see('Quota Pilot');
    await press('Down');
    await see('› 2. Quota Pilot');
    await press('Enter');
    await see('Configure Status Line');
    await press('Escape');
    await see('Quota Pilot  ');
    await Bun.sleep(1500);
    return tmux('capture-pane', '-e', '-N', '-p', '-t', 'c');
  } finally {
    stopCodex(folder);
    server.stop(true);
  }
}

/** Ends a screen's tmux server, and Codex in it. Nothing happens when it is not running. */
export const stopCodex = (folder: string) =>
  Bun.spawnSync(['tmux', '-S', `${folder}/tmux`, 'kill-server'], { stderr: 'ignore' });
