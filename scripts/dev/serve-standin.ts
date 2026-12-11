// Serves the built quota-pilot page (plugin/page/index.html, from `bun run build` in ui/) with the
// stand-in data plugin/standin_test.go writes into STANDIN_OUT, on the management routes the page
// reads; every identity in it is fictional. See "Stand-in screenshots" in docs/architecture.md.
//   STANDIN_OUT=<dir> [PORT=18431] bun scripts/dev/serve-standin.ts
const out = process.env.STANDIN_OUT;
if (!out) throw new Error('STANDIN_OUT names the folder plugin/standin_test.go wrote');
const page = `${import.meta.dir}/../../plugin/page/index.html`;
const json = (name: string) =>
  new Response(Bun.file(`${out}/${name}`), { headers: { 'content-type': 'application/json' } });

const server = Bun.serve({
  port: Number(process.env.PORT ?? 18431),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/v0/management/quota-pilot/snapshot') return json('snapshot.json');
    if (url.pathname === '/v0/management/quota-pilot/timeline') {
      const range = url.searchParams.get('range') ?? '';
      return json(`timeline-${['14d', '38d'].includes(range) ? range : '7d'}.json`);
    }
    if (url.pathname.startsWith('/v0/management/'))
      return new Response('{"error":"not in this stand-in"}', { status: 404 });
    return new Response(Bun.file(page), { headers: { 'content-type': 'text/html' } });
  },
});
console.log(`stand-in page at ${server.url}`);
