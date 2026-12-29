// The band in the installed Claude Code itself: a session of its own in a tmux server of its own, against a
// made-up proxy in this process, with an empty home. It may reach this machine only, and never a proxy's usual port.
//   bun scripts/dev/band-lab/real.ts <mod folder> <out folder> <scene> <lang> <cols> [step...]
// A step is a tmux key (`C-x`, `Tab`, `Enter`), `say:words`, `type:words`, `wait:ms` or `shot:name`, which keeps the screen.
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

process.env.BAND_LAB_NOW = String(Date.now())
const { scenes, MODELS } = await import('./scenes.ts')
const [from, out, name, lang, cols, ...steps] = process.argv.slice(2)
const scene = scenes[name!]!
const folder = realpathSync(mkdtempSync(`${tmpdir()}/band-real-`))
const seen: string[] = []

const answer = () => {
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 178_000, cache_creation_input_tokens: 6_000 }
  return [
    event('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage } }),
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Rate limiting is in, with tests.' } }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } }),
    event('message_stop', {}),
  ].join('')
}
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 120,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    const body = await request.text()
    if (pathname.endsWith('/band')) {
      const command = request.headers.get('x-band-command')
      if (command) seen.push(decodeURIComponent(command))
      if (scene.status) return new Response('', { status: scene.status })
      const id = decodeURIComponent(request.headers.get('x-band-session') ?? '')
      const { s1, ...others } = (scene.snap?.sessions ?? {}) as Record<string, any>
      return Response.json({ ...scene.snap, generated_at: new Date().toISOString(), sessions: s1 ? { ...others, [id]: s1 } : others })
    }
    if (pathname === '/v1/models') return Response.json({ data: MODELS })
    if (pathname.endsWith('/count_tokens')) return Response.json({ input_tokens: 184_000 })
    if (pathname.endsWith('/messages')) {
      if (body.includes('take your time')) await Bun.sleep(6_000)
      return new Response(answer(), { headers: { 'content-type': 'text/event-stream' } })
    }
    return Response.json({}, { status: 404 })
  },
})

for (const part of ['home', 'config', 'project']) mkdirSync(`${folder}/${part}`)
cpSync(from!, `${folder}/mod`, { recursive: true })
const project = `${folder}/project`
writeFileSync(`${folder}/config/.claude.json`, JSON.stringify({ hasCompletedOnboarding: true, lastOnboardingVersion: '9.9.9', theme: process.env.BAND_LAB_THEME ?? 'dark', projects: { [project]: { hasTrustDialogAccepted: true, projectOnboardingSeenCount: 9 } } }))
writeFileSync(`${folder}/config/settings.json`, JSON.stringify({ theme: process.env.BAND_LAB_THEME ?? 'dark', model: 'claude-opus-5-6[1m]' }))
const only = `(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:${server.port}"))(allow network-outbound (remote unix-socket))`
const locale = { en: 'en_US.UTF-8', 'zh-TW': 'zh_TW.UTF-8', 'zh-CN': 'zh_CN.UTF-8', ru: 'ru_RU.UTF-8' }[lang!]!
const start = ['env', '-i', `PATH=${process.env.PATH}`, `HOME=${folder}/home`, `CLAUDE_CONFIG_DIR=${folder}/config`, `LANG=${locale}`, `LC_ALL=${locale}`, 'TERM=tmux-256color', 'COLORTERM=truecolor',
  ...(scene.direct ? [] : [`ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port}`, 'ANTHROPIC_AUTH_TOKEN=made-up']), 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', 'DISABLE_AUTOUPDATER=1',
  'sandbox-exec', '-p', only, Bun.which('claude')!, '--plugin-dir', `${folder}/mod`]
const tmux = (...args: string[]) => {
  const run = Bun.spawnSync(['tmux', '-S', `${folder}/tmux`, '-f', '/dev/null', ...args])
  if (!run.success) throw new Error(`tmux ${args[0]}: ${run.stderr}`)
  return run.stdout.toString()
}
const screen = () => tmux('capture-pane', '-p', '-t', 'c').trimEnd()
const until = async (what: string, ok: () => boolean, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200)) if (ok()) return
  console.log(`did not see ${what}; the screen:\n${screen()}`)
}
let failed = false
try {
  mkdirSync(out!, { recursive: true })
  tmux('new-session', '-d', '-x', cols!, '-y', '40', '-s', 'c', '-c', project, start.map(w => Bun.$.escape(w)).join(' '))
  tmux('set', '-g', 'status', 'off')
  await until('the prompt', () => screen().includes('❯'))
  // When TMPDIR is inside this repo, Claude may offer to import the checkout's parent rules.
  if (screen().includes('❯ No, disable external imports')) {
    await Bun.sleep(900)
    tmux('send-keys', '-t', 'c', 'Escape')
    await until('the quota band', () => screen().includes('[-]'))
  }
  await Bun.sleep(2_500)
  for (const step of steps) {
    const [verb, rest] = step.includes(':') ? [step.slice(0, step.indexOf(':')), step.slice(step.indexOf(':') + 1)] : ['key', step]
    if (verb === 'shot') {
      await Bun.write(`${out}/${rest}.txt`, screen() + '\n')
      await Bun.write(`${out}/${rest}.ansi`, tmux('capture-pane', '-e', '-N', '-p', '-t', 'c'))
      console.log(`--- ${rest}\n${screen()}`)
    } else if (verb === 'wait') await Bun.sleep(Number(rest))
    else if (verb === 'say' || verb === 'type') {
      tmux('send-keys', '-t', 'c', '-l', '--', rest)
      await Bun.sleep(500)
      if (verb === 'say') { tmux('send-keys', '-t', 'c', 'Enter'); await Bun.sleep(3_000) }
    } else { tmux('send-keys', '-t', 'c', rest); await Bun.sleep(500) }
  }
  await Bun.write(`${out}/commands.json`, JSON.stringify(seen))
  if (seen.length) console.log('commands the proxy got:', seen.join('\n'))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  failed = true
} finally {
  try { tmux('kill-server') } catch { /* gone already */ }
  server.stop(true)
  rmSync(folder, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
