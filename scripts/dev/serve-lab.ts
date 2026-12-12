// Serves the built page with what plugin/standin_lab_test.go wrote into LAB_OUT: the snapshot, the
// timelines, and every usage report and session detail the page asks for. PAGE serves another page
// build on the same data.
//   LAB_OUT=<dir> [PORT=18441] [PAGE=<index.html>] bun scripts/dev/serve-lab.ts
const out = process.env.LAB_OUT;
if (!out) throw new Error('LAB_OUT names the folder plugin/standin_lab_test.go wrote');
const page = process.env.PAGE ?? `${import.meta.dir}/../../plugin/page/index.html`;
const json = (name: string) =>
  new Response(Bun.file(`${out}/${name}`), { headers: { 'content-type': 'application/json' } });
// Read on every request, so the stand-in can be written again while this runs.
const docs = (name: string) => Bun.file(`${out}/${name}`).json() as Promise<Record<string, unknown>>;
const answer = (doc: unknown) =>
  doc
    ? Response.json(doc)
    : new Response('{"error":"not in this stand-in"}', { status: 404 });

const server = Bun.serve({
  port: Number(process.env.PORT ?? 18441),
  async fetch(req) {
    const url = new URL(req.url);
    const q = url.searchParams;
    const scope = q.get('account') || 'all';
    const range = q.get('range') || 'week';
    const key = `${scope}|${range}${q.get('kind') ? `|${q.get('kind')}` : ''}`;
    if (url.pathname === '/v0/management/quota-pilot/snapshot') return json('snapshot.json');
    if (url.pathname === '/v0/management/quota-pilot/timeline')
      return json(`timeline-${['14d', '38d'].includes(range) ? range : '7d'}.json`);
    if (url.pathname === '/v0/management/quota-pilot/usage/session')
      return answer((await docs('sessions.json'))[`${q.get('id')}|${key}`]);
    if (url.pathname === '/v0/management/quota-pilot/usage') return answer((await docs('usage.json'))[key]);
    if (url.pathname === '/v0/management/quota-pilot/refresh')
      return Response.json({ read: 5, failed: [], complete: true });
    if (url.pathname.startsWith('/v0/management/'))
      return new Response('{"error":"not in this stand-in"}', { status: 404 });
    if (url.pathname.startsWith('/lab/'))
      return new Response(Bun.file(`${out}/..${url.pathname.slice(4)}`));
    return new Response(Bun.file(page), { headers: { 'content-type': 'text/html' } });
  },
});
console.log(`lab stand-in page at ${server.url}`);
