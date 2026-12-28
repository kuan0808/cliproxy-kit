// A headless Chrome of its own for the README scripts, driven over its DevTools socket. It starts with an
// empty profile and can reach this machine only.
import { existsSync, readFileSync, rmSync } from 'node:fs';

const BINARIES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', // TEMPORARY
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', // TEMPORARY
  ...['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].map((n) =>
    Bun.which(n)
  ),
];

export type Theme = 'dark' | 'light';
export type Box = { x: number; y: number; width: number; height: number };
export type Page = Awaited<ReturnType<typeof openChrome>>;

/** Starts Chrome with `profile`, a folder it makes and `close` removes, and returns its one page. */
export async function openChrome(profile: string) {
  const binary = BINARIES.find((path) => path && existsSync(path));
  if (!binary) throw new Error('no Chrome or Chromium found');
  const chrome = Bun.spawn(
    [
      binary,
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--no-proxy-server',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--use-mock-keychain',
      '--password-store=basic',
      '--force-color-profile=srgb',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdout: 'ignore', stderr: 'ignore' }
  );
  const close = async () => {
    chrome.kill();
    await chrome.exited;
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    return { ...(await drive(chrome, profile)), close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function drive(chrome: Bun.Subprocess, profile: string) {
  const file = `${profile}/DevToolsActivePort`;
  await until('Chrome to start', 60_000, () => {
    if (chrome.exitCode !== null) throw new Error(`Chrome ended with ${chrome.exitCode}`);
    return existsSync(file) && readFileSync(file, 'utf8').includes('\n/');
  });
  const [port, path] = readFileSync(file, 'utf8').trim().split('\n');
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((open, fail) => {
    socket.onopen = open;
    socket.onerror = () => fail(new Error('Chrome refused its DevTools socket'));
  });

  type Reply = { result?: any; error?: { message: string } };
  const waiting = new Map<number, (reply: Reply) => void>();
  let loaded = () => {};
  let id = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.method === 'Page.loadEventFired') loaded();
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  socket.onclose = () => {
    for (const answer of waiting.values()) answer({ error: { message: 'Chrome closed' } });
    waiting.clear();
  };
  let sessionId: string | undefined;
  const send = async (method: string, params: object = {}) => {
    const reply = await new Promise<Reply>((answer) => {
      waiting.set(++id, answer);
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  };
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Page.enable');
  // What a page does not paint stays clear in the picture.
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });

  return {
    /** The window, in CSS px, at a device scale, with the reader's colour scheme. */
    async window(width: number, height: number, scale: number, theme: Theme) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: scale,
        mobile: false,
      });
      await send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: theme }],
      });
    },
    async open(url: string) {
      const load = new Promise<void>((done) => (loaded = done));
      const { errorText } = await send('Page.navigate', { url });
      if (errorText) throw new Error(`${url}: ${errorText}`);
      await Promise.race([
        load,
        Bun.sleep(60_000).then(() => Promise.reject(new Error(`${url} did not load in 60 s`))),
      ]);
    },
    /** Runs `code` in the page with JSON arguments and returns its JSON answer. */
    async run<A extends unknown[], T>(code: (...args: A) => T, ...args: A): Promise<Awaited<T>> {
      const { result, exceptionDetails: thrown } = await send('Runtime.evaluate', {
        expression: `(${code})(...${JSON.stringify(args)})`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (thrown) throw new Error(thrown.exception?.description ?? thrown.text);
      return result.value;
    },
    async picture(box: Box): Promise<Buffer> {
      const clip = { ...box, scale: 1 };
      return Buffer.from((await send('Page.captureScreenshot', { clip })).data, 'base64');
    },
  };
}

/** Asks `ready` every 200 ms until it says yes. */
export async function until(what: string, ms: number, ready: () => unknown) {
  for (const end = Date.now() + ms; !(await ready()); await Bun.sleep(200))
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${what}`);
}
