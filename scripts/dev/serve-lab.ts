// Serves the built page with what plugin/standin_lab_test.go wrote into LAB_OUT: the snapshot, each
// model's preview, the timelines, and every usage report and session detail the page asks for, on
// this machine alone. With LAB_API, the address of that stand-in run with LAB_SERVE, the policy
// operations (schema, validate, preview, convert) go to it, so Settings checks a draft with the plugin's own
// code; without it they answer 404. LAB_POLICY, the settings file the stand-in loaded, answers the
// page's read of plugins.configs.quota-pilot, as the proxy's JSON view of it; without it that read
// answers 404, a file without the stanza. Every management answer names CLIProxyAPI LAB_HOST.
// LAB_CONFIG, a whole made-up config.yaml in its place, is read and written the way CLIProxyAPI
// 8.1.23 does it: the plugin settings by their path with the file's SHA-256 as a strong ETag, a
// PUT of them or of their policy only if If-Match still names it (412 otherwise), every answer
// naming the server LAB_SERVER; LAB_RELOAD_MS after a write the stand-in gets the new settings
// (with LAB_REJECT=1, a policy version it turns away), and the snapshot comes live from it.
// LAB_SAVE=1 makes schema offer saving, which no release does yet: for trying the save on this
// stand-in only.
//   LAB_OUT=<dir> [LAB_API=http://127.0.0.1:18442] [LAB_POLICY=<file> | LAB_CONFIG=<file>]
//   [LAB_HOST=8.1.21] [LAB_SAVE=1] [LAB_SERVER=lab-server] [LAB_RELOAD_MS=1500] [LAB_REJECT=1]
//   [PORT=18441] bun scripts/dev/serve-lab.ts
const out = process.env.LAB_OUT;
if (!out) throw new Error('LAB_OUT names the folder plugin/standin_lab_test.go wrote');
const page = `${import.meta.dir}/../../plugin/page/index.html`;
const json = (name: string) =>
  new Response(Bun.file(`${out}/${name}`), { headers: { 'content-type': 'application/json' } });
// Read on every request, so the stand-in can be written again while this runs.
const docs = (name: string) => Bun.file(`${out}/${name}`).json() as Promise<Record<string, unknown>>;
const answer = (doc: unknown) =>
  doc
    ? Response.json(doc)
    : new Response('{"error":"not in this stand-in"}', { status: 404 });

const api = process.env.LAB_API;
const settingsFile = process.env.LAB_POLICY;
const host = process.env.LAB_HOST ?? '8.1.21';
const configFile = process.env.LAB_CONFIG;
const serverId = process.env.LAB_SERVER ?? 'lab-server';
const reloadMs = Number(process.env.LAB_RELOAD_MS ?? 1500);
const SETTINGS = '/v8/management/config/plugins/configs/quota-pilot';
const operations = ['schema', 'validate', 'preview', 'convert'].map(
  (name) => `/v0/management/quota-pilot/${name}`
);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.PORT ?? 18441),
  async fetch(req) {
    const answer = await route(req);
    const url = new URL(req.url);
    if (!/^\/v(0|8)\/management\//.test(url.pathname)) return answer;
    const named = new Response(answer.body, answer);
    named.headers.set('X-CPA-VERSION', host);
    if (configFile) named.headers.set('X-CPA-SERVER-ID', serverId);
    return named;
  },
});

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const q = url.searchParams;
  const scope = q.get('account') || 'all';
  const range = q.get('range') || 'week';
  const key = `${scope}|${range}${q.get('kind') ? `|${q.get('kind')}` : ''}`;
  if (api && url.pathname.endsWith('/schema') && process.env.LAB_SAVE === '1') {
    const schema = await (await fetch(`${api}${url.pathname}`)).json();
    return Response.json({ ...schema, capabilities: { ...schema.capabilities, save: true } });
  }
  if (api && operations.includes(url.pathname))
    return fetch(`${api}${url.pathname}`, {
      method: req.method,
      body: (await req.text()) || undefined,
    });
  if (configFile && (url.pathname === SETTINGS || url.pathname === `${SETTINGS}/policy`))
    return hostConfig(req, url.pathname === SETTINGS ? 'settings' : 'policy');
  // A save changes what runs, so the snapshot comes live from the stand-in.
  if (
    api &&
    configFile &&
    url.pathname === '/v0/management/quota-pilot/snapshot' &&
    !q.has('model')
  )
    return fetch(`${api}${url.pathname}`);
  if (url.pathname === '/v0/management/quota-pilot/snapshot')
    return q.has('model')
      ? answer(
          (await docs('models.json'))[
            `${q.get('provider')}|${q.get('model')}|${q.get('session') ?? ''}`
          ]
        )
      : json('snapshot.json');
  if (url.pathname === '/v0/management/quota-pilot/timeline')
    return json(`timeline-${['14d', '38d'].includes(range) ? range : '7d'}.json`);
  if (url.pathname === '/v0/management/quota-pilot/usage/session')
    return answer((await docs('sessions.json'))[`${q.get('id')}|${key}`]);
  if (url.pathname === '/v0/management/quota-pilot/usage')
    return answer((await docs('usage.json'))[key]);
  if (url.pathname === '/v0/management/quota-pilot/refresh')
    return Response.json({ read: 5, failed: [], complete: true });
  if (
    req.method === 'GET' &&
    url.pathname === '/v8/management/config/plugins/configs/quota-pilot'
  ) {
    if (!settingsFile) return new Response('{"error":"not_found"}', { status: 404 });
    const text = await Bun.file(settingsFile).text();
    const tag = new Bun.CryptoHasher('sha256').update(text).digest('hex');
    return Response.json(Bun.YAML.parse(text), { headers: { ETag: `"${tag}"` } });
  }
  // The proxy's own settings: none is set here, which the proxy answers with 404.
  if (url.pathname.startsWith('/v0/management/') || url.pathname.startsWith('/v8/management/'))
    return new Response('{"error":"not in this stand-in"}', { status: 404 });
  return new Response(Bun.file(page), { headers: { 'content-type': 'text/html' } });
}
type Doc = { plugins?: { configs?: Record<string, Record<string, unknown>> } };
const fileNow = async () => {
  const text = await Bun.file(configFile!).text();
  const tag = `"${new Bun.CryptoHasher('sha256').update(text).digest('hex')}"`;
  return { doc: (Bun.YAML.parse(text) ?? {}) as Doc, tag };
};

/** The plugin settings of the made-up config.yaml, read and written as CLIProxyAPI 8.1.23 does. */
async function hostConfig(req: Request, at: 'settings' | 'policy'): Promise<Response> {
  const { doc, tag } = await fileNow();
  const tagged = { ETag: tag, 'Cache-Control': 'no-store' };
  if (req.method === 'GET') {
    const settings = doc.plugins?.configs?.['quota-pilot'];
    if (settings === undefined || at !== 'settings')
      return Response.json({ error: 'not_found' }, { status: 404 });
    return Response.json(settings ?? {}, { headers: tagged });
  }
  if (req.method !== 'PUT') return Response.json({ error: 'not_found' }, { status: 404 });
  if (req.headers.get('If-Match') !== tag)
    return Response.json({ error: 'precondition_failed' }, { status: 412, headers: tagged });
  const value = await req.json();
  const configs = ((doc.plugins ??= {}).configs ??= {});
  if (at === 'settings') configs['quota-pilot'] = value;
  else (configs['quota-pilot'] ??= {}).policy = value;
  await Bun.write(configFile!, Bun.YAML.stringify(doc, null, 2));
  setTimeout(() => void deliver(true), reloadMs);
  const written = await fileNow();
  return Response.json(
    { status: 'ok', 'config-version': 8, 'server-id': serverId },
    { headers: { ETag: written.tag } }
  );
}

/**
 * Hands the stand-in the plugin settings the file holds, as the host's reload does; with
 * LAB_REJECT=1, a reload after a write carries a policy version the plugin turns away.
 */
async function deliver(written = false) {
  if (!api) return;
  const settings = structuredClone((await fileNow()).doc.plugins?.configs?.['quota-pilot'] ?? {});
  if (
    written &&
    process.env.LAB_REJECT === '1' &&
    settings.policy &&
    typeof settings.policy === 'object'
  )
    (settings.policy as Record<string, unknown>).version = 99;
  await fetch(`${api}/lab/reconfigure`, { method: 'POST', body: Bun.YAML.stringify(settings) });
}
if (configFile) await deliver();

console.log(`lab stand-in page at ${server.url}`);
