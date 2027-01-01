// Takes every PNG the READMEs show again, in both languages and both themes, from this checkout and
// made-up data: the page's four cards from the offline stand-in, the band's two pictures from the band's
// own tree, and the footer from the installed Codex. Nothing is written unless all 28 are right and the
// words on them name nobody. The hero and connect SVGs are drawn by hand and are not touched.
//
//   bun scripts/dev/readme-pictures.ts     (writes into docs/images)
//   bun scripts/dev/readme-pictures.ts --panel-only   (16 cards and both panel guide pictures)
//
// What it needs is in docs/develop.md.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { openChrome, until, type Page, type Theme } from './chrome.ts';
import { readmeLabels, readmePage, readmeScene } from './readme-scene.ts';
import { machineNames, privateWords } from './private-words.ts';
import { codexModels, codexScreen, stopCodex } from './readme-codex.ts';
import { bandPage, codexPage, frame, type Lang } from './readme-terminal.ts';

const ROOT = resolve(import.meta.dir, '../..');
const TO = `${ROOT}/docs/images`;
const LANGS: Lang[] = ['en', 'zh-TW'];
const THEMES: Theme[] = ['dark', 'light'];
const panelOnly = Bun.argv.includes('--panel-only');
const usageHeading = '^(Quota used|已用額度)';
const CARDS = [
  { view: 'ledger', tab: 'all', heading: '^Claude$' },
  { view: 'usage', tab: 'claude', heading: usageHeading },
  { view: 'forecast', tab: 'claude', heading: '^Claude$' },
  { view: 'settings', tab: 'claude', heading: '^Claude$' },
];
/** The stand-in's accounts and policy: a file of plugin/testdata/scenes. */
const SCENE = 'readme';

if (process.platform !== 'darwin')
  throw new Error('the pictures need macOS: its fonts and sandbox-exec');
const tools = panelOnly ? ['go'] : ['go', 'claude', 'codex', 'tmux', 'python3'];
const missing = tools.filter((name) => !Bun.which(name));
if (missing.length) throw new Error(`not installed: ${missing.join(', ')}`);

const tmp = realpathSync(mkdtempSync(`${tmpdir()}/readme-`));
/** This shell without what points a client at a proxy or changes the stand-in. */
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE|CODEX|LAB|QUOTA)_/.test(name))
);
const names = machineNames();
const running: Bun.Subprocess[] = [];
const chromes: Page[] = [];
/** Where each of the four Codex screens keeps its files and its tmux server. */
const codexFolder = (lang: Lang, theme: Theme) => `${tmp}/codex/${lang}-${theme}`;

async function run(cmd: string[], cwd: string, more: Record<string, string> = {}) {
  const child = Bun.spawn(cmd, { cwd, env: { ...env, ...more }, stderr: 'pipe' });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (await child.exited) throw new Error(`${cmd.join(' ')} failed:\n${out}${err}`);
  return out + err; // `claude plugin test` prints a test's own lines to stderr
}

function clean(what: string, words: string) {
  const found = privateWords(words, names);
  if (found.length) throw new Error(`${what} shows ${found.join(', ')}`);
}

/** Keeps a finished picture until all are taken. */
async function keep(name: string, lang: Lang, theme: Theme, png: Buffer) {
  await Bun.write(`${tmp}/done/${lang === 'en' ? '' : 'zh-TW/'}readme/${name}-${theme}.png`, png);
  console.log(`${lang} ${name} ${theme}`);
}

/** Opens a page made here and shoots its `#shot`, whose edge is clear outside. */
async function shoot(
  chrome: Page,
  html: string,
  height?: number
): Promise<{ png: Buffer; words: string }> {
  const file = `${tmp}/${Bun.hash(html)}.html`;
  await Bun.write(file, html);
  await chrome.open(`file://${file}`);
  const { words, ...box } = await chrome.run(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((image) => image.decode()));
    const shot = document.querySelector<HTMLElement>('#shot')!;
    const { x, y, width, height } = shot.getBoundingClientRect();
    return { x, y, width, height: Math.ceil(height), words: shot.innerText };
  });
  return { png: await chrome.picture({ ...box, height: height ?? box.height }), words };
}

async function terminals(chrome: Page) {
  const mod = `${tmp}/mod`;
  cpSync(`${ROOT}/mod`, mod, { recursive: true });
  rmSync(`${mod}/tests`, { recursive: true });
  cpSync(`${ROOT}/scripts/dev/readme-band.ts`, `${mod}/tests/readme-band.test.ts`);
  const out = await run(['claude', 'plugin', 'test', '.'], mod, {
    HOME: `${tmp}/claude`,
    CLAUDE_CONFIG_DIR: `${tmp}/claude/.claude`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
  });
  const models = await codexModels(`${tmp}/codex/models`);
  const screens = await Promise.all(
    LANGS.flatMap((lang) =>
      THEMES.map((theme) => codexScreen(codexFolder(lang, theme), models, lang, theme))
    )
  );
  await chrome.window(838, 800, 2, 'dark');
  for (const lang of LANGS)
    for (const theme of THEMES) {
      for (const picture of ['band', 'buttons'] as const) {
        const start = `drawn ${lang} ${picture} `;
        const line = out.split('\n').find((text) => text.includes(start));
        if (!line) throw new Error(`the band did not print "${start}":\n${out}`);
        const tree = JSON.parse(line.slice(line.indexOf(start) + start.length));
        const { png, words } = await shoot(chrome, bandPage(tree, picture, lang, theme));
        clean(`${lang} ${picture}`, words);
        await keep(picture, lang, theme, png);
      }
      const { png, words } = await shoot(chrome, codexPage(screens.shift()!, lang, theme));
      clean(`${lang} codex`, words);
      await keep('codex', lang, theme, png);
    }
}

/** The offline stand-in behind the built page; returns the page's address. */
async function standIn() {
  await run(['bun', 'run', 'build'], `${ROOT}/ui`);
  await run(['go', 'test', '-c', '-o', `${tmp}/stand-in`, '.'], `${ROOT}/plugin`);
  const free = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const at = { hostname: '127.0.0.1', port: free.port! };
  const api = `${at.hostname}:${at.port}`;
  await free.stop(true);
  const out = `${tmp}/lab`;
  mkdirSync(out);
  const plugin = Bun.spawn([`${tmp}/stand-in`, '-test.run=^TestStandInLab$', '-test.timeout=0'], {
    cwd: `${ROOT}/plugin`,
    env: { ...env, LAB_OUT: out, LAB_SERVE: api, LAB_SCENE: SCENE },
    stdout: 'ignore',
  });
  running.push(plugin);
  await until('the stand-in', 300_000, async () => {
    if (plugin.exitCode !== null)
      throw new Error('the stand-in stopped: run TestStandInLab to see why');
    return Bun.connect({ ...at, socket: { open: (socket) => void socket.end(), data() {} } }).catch(
      () => false
    );
  });
  for (const name of readdirSync(out))
    clean(`the stand-in's ${name}`, readFileSync(`${out}/${name}`, 'utf8'));

  const boot = readmeScene(await Bun.file(`${out}/snapshot.json`).json());
  const page = Bun.spawn(['bun', `${ROOT}/scripts/dev/serve-lab.ts`], {
    env: {
      ...env,
      no_proxy: [env.no_proxy || env.NO_PROXY, at.hostname].filter(Boolean).join(','),
      LAB_OUT: out,
      LAB_SERVER: boot,
      LAB_API: `http://${api}`,
      LAB_CONFIG: `${out}/config.yaml`,
      PORT: '0',
    },
    stdout: 'pipe',
  });
  running.push(page);
  let said = '';
  for await (const chunk of page.stdout) {
    said += new TextDecoder().decode(chunk);
    const url = said.match(/^lab stand-in page at (\S+)\n/)?.[1];
    if (url) return { url: readmePage(url), boot };
    if (said.includes('\n')) throw new Error('Unexpected stand-in address');
  }
  throw new Error('serve-lab.ts stopped');
}

async function cards(chrome: Page) {
  const { url, boot } = await standIn();
  const projects = { view: 'projects', tab: 'claude', heading: usageHeading };
  for (const lang of LANGS)
    for (const theme of THEMES)
      for (const card of panelOnly && theme === 'light' ? [...CARDS, projects] : CARDS) {
        const guide = card === projects;
        await chrome.window(guide ? 1100 : 540, 1700, 2, theme);
        await chrome.open(url);
        await chrome.run(
          (view, tab, language, theme, expected, kind) => {
            if (location.href !== expected) throw new Error('Unexpected stand-in page');
            localStorage.clear();
            localStorage.setItem('quota-pilot.uiState', JSON.stringify({ view, tab, window: kind }));
            localStorage.setItem('cli-proxy-language', JSON.stringify({ state: { language } }));
            localStorage.setItem('cli-proxy-theme', JSON.stringify({ state: { theme } }));
            sessionStorage.setItem('quota-pilot.managementKey', 'lab');
          },
          guide ? 'usage' : card.view,
          card.tab,
          lang,
          theme,
          url,
          guide ? '7d_fable' : '7d'
        );
        await chrome.open(url);
        const what = `${lang} ${card.view} ${theme}`;
        const { box, under } = await settled(chrome, what, card.heading);
        for (const side of ['x', 'y', 'width', 'height'] as const)
          box[side] = Math.round(box[side] * 2) / 2;
        const source = await chrome.run(async (expected, server, guide) => {
          if (location.href !== expected) throw new Error('Unexpected stand-in page');
          const response = await fetch('/v0/management/quota-pilot/snapshot?ledger=1', {
            cache: 'no-store',
            redirect: 'error',
          });
          if (!response.ok || response.headers.get('X-CPA-SERVER-ID') !== server)
            throw new Error('Unexpected stand-in server');
          const snapshot = await response.json();
          if (location.href !== expected) throw new Error('Unexpected stand-in page');
          const selected = document.querySelectorAll('button[aria-pressed="true"]');
          if (guide && ![...selected].some((button) => button.textContent?.includes('Fable')))
            throw new Error('Expected the Weekly Fable view');
          return { snapshot, words: document.body.innerText };
        }, url, boot, guide);
        readmeScene(source.snapshot, boot);
        clean(what, source.words);
        readmeLabels(source.words, card.view === 'ledger' || card.view === 'settings');
        const image = await chrome.picture(box);
        if (guide) {
          const dir = lang === 'en' ? '' : 'zh-TW/';
          await Bun.write(`${tmp}/done/${dir}projects.png`, image);
          console.log(`${lang} projects`);
          continue;
        }
        // One CSS px is one pixel of the picture here: Chrome sets an image on whole CSS px, and would
        // stretch a card that ends on half of one.
        const high = Math.ceil(box.height) + 40;
        const height = high * 2 + 40;
        await chrome.window(1080, height, 1, theme);
        const { png } = await shoot(chrome, tile(image, under, theme, high), height);
        await keep(card.view, lang, theme, png);
      }
}

/** The card under a heading, framed or a plain tray, with the page's colour under it and its words
 *  without their numbers. */
function find(heading: string) {
  const seen = (element: HTMLElement) => element.offsetParent && element.children.length < 3;
  const texts = [...document.querySelectorAll<HTMLElement>('h1,h2,h3,h4,legend,strong,span,div')];
  for (const text of texts.filter((t) => seen(t) && new RegExp(heading).test(t.innerText.trim())))
    for (let card: HTMLElement | null = text; card; card = card.parentElement) {
      const { backgroundColor, borderTopWidth, borderTopLeftRadius } = getComputedStyle(card);
      const { x, y, width, height } = card.getBoundingClientRect();
      const plain = !parseFloat(borderTopWidth) && /^rgba\(.*, 0\)$/.test(backgroundColor);
      if (plain || parseFloat(borderTopLeftRadius) < 8) continue;
      if (width < 440 || height < 200) continue;
      let under = card.parentElement;
      while (under && /^rgba\(.*, 0\)$/.test(getComputedStyle(under).backgroundColor))
        under = under.parentElement;
      const rows = card.querySelectorAll('[role="table"] [role="row"][data-layout="quota"]');
      const bottom = innerWidth === 540 ? rows[4]?.getBoundingClientRect().bottom : undefined;
      return {
        box: { x, y, width, height: bottom ? bottom - y : height },
        under: under ? getComputedStyle(under).backgroundColor : '',
        words: card.innerText.replace(/\d+/g, '#'),
        loading: /Loading|Reading quotas|Reading settings|正在讀取|正在載入|讀取中/.test(
          card.innerText
        ),
      };
    }
  return null;
}

/** The card once its place and words are the same three times in a row and nothing in it still loads. */
async function settled(chrome: Page, what: string, heading: string) {
  for (let last = '', same = 0, tries = 0; tries < 80; tries++, await Bun.sleep(600)) {
    const card = await chrome.run(find, heading);
    const now = JSON.stringify(card);
    same = card && !card.loading && now === last ? same + 1 : 0;
    last = now;
    if (card && same === 3) return card;
  }
  throw new Error(`${what}: no card under ${heading} settled`);
}

/** A card, taken at scale 2, on a tile in the page's colour, 540 CSS px wide and as high as given: 20 px from
 *  the top and the sides, or in the middle when it is shorter. The clear 20 px under the tile are a phone's
 *  gap above the text. */
function tile(card: Buffer, under: string, theme: Theme, high: number) {
  const [width, height] = [card.readUInt32BE(16), card.readUInt32BE(20)]; // as its PNG header says
  const top = Math.max(40, Math.floor((high * 2 - height) / 2));
  return `<!doctype html><style>*{margin:0;box-sizing:border-box}${frame(theme, 2)}
#shot{width:1080px;height:${high * 2}px;background:${under}}
img{position:absolute;left:${(1080 - width) / 2}px;top:${top}px}</style>
<div id=shot><img src="data:image/png;base64,${card.toString('base64')}"></div>`;
}

async function stop() {
  for (const child of running) child.kill();
  if (!panelOnly)
    for (const lang of LANGS) for (const theme of THEMES) stopCodex(codexFolder(lang, theme));
  await Promise.all(chromes.map((chrome) => chrome.close()));
  rmSync(tmp, { recursive: true, force: true });
}

let failed = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => stop().then(() => process.exit(1)));
try {
  chromes.push(await openChrome(`${tmp}/chrome-cards`));
  if (panelOnly) await cards(chromes[0]);
  else {
    chromes.push(await openChrome(`${tmp}/chrome-terminals`));
    await Promise.all([cards(chromes[0]), terminals(chromes[1])]);
  }
  const files = readdirSync(`${tmp}/done`, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.png'));
  if (files.length !== (panelOnly ? 18 : 28)) throw new Error('Incomplete picture set');
  for (const file of files) {
    mkdirSync(dirname(`${TO}/${file}`), { recursive: true });
    cpSync(`${tmp}/done/${file}`, `${TO}/${file}`);
  }
  console.log(`${files.length} pictures in ${TO}. Look at each one before you commit it.`);
} catch (error) {
  console.error(`No picture was written. ${error instanceof Error ? error.message : error}`);
  failed = true;
}
await stop();
process.exit(failed ? 1 : 0); // the half that did not fail may still be waiting for something
