// Serves the built page with what plugin/standin_lab_test.go wrote into LAB_OUT: the snapshot, each
// model's preview, the timelines, and every usage report and session detail the page asks for, on
// this machine alone. With LAB_API, the address of that stand-in run with LAB_SERVE, the policy
// operations (schema, validate, preview) go to it, so Settings checks a draft with the plugin's own
// code; without it they answer 404. LAB_POLICY, the settings file the stand-in loaded, answers the
// page's read of plugins.configs.quota-pilot, as the proxy's JSON view of it; without it that read
// answers 404, a file without the stanza. Every management answer names CLIProxyAPI LAB_HOST.
//   LAB_OUT=<dir> [LAB_API=http://127.0.0.1:18442] [LAB_POLICY=<file>] [LAB_HOST=8.1.21]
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
const operations = ['schema', 'validate', 'preview'].map(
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
    return named;
  },
});

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const q = url.searchParams;
  const scope = q.get('account') || 'all';
  const range = q.get('range') || 'week';
  const key = `${scope}|${range}${q.get('kind') ? `|${q.get('kind')}` : ''}`;
  if (api && operations.includes(url.pathname))
    return fetch(`${api}${url.pathname}`, {
      method: req.method,
      body: (await req.text()) || undefined,
    });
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
console.log(`lab stand-in page at ${server.url}`);
