// Draws the band's scenes with any copy of the mod and photographs them:
//   bun scripts/dev/band-lab/lab.ts <mod folder> <out folder> <jobs.json> [chat|bare] [line|gauges]
// The mod is copied to a scratch folder and runs in `claude plugin test` with a configuration folder of its own.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { openChrome, type Theme } from '../chrome.ts'
import { desktopPage, terminalPage, textOf } from './paint.ts'

export type Job = { id: string; scene: string; lang: string; surface: 'terminal' | 'desktop'; cols: number; rows?: number; press?: string[]; themes?: Theme[]; colors?: 256 }

const [from, out, list, setting = 'bare', look] = process.argv.slice(2)
if (!from || !out || !list) throw new Error('usage: lab.ts <mod folder> <out folder> <jobs.json> [chat|bare] [line|gauges]')
const jobs = JSON.parse(readFileSync(list, 'utf8')) as Job[]
let failed = false
const tmp = realpathSync(mkdtempSync(`${tmpdir()}/band-lab-`))
try {
  const mod = `${tmp}/mod`
  cpSync(from, mod, { recursive: true })
  for (const name of readdirSync(`${mod}/tests`)) rmSync(`${mod}/tests/${name}`, { recursive: true })
  // Up to 0.5.0 a provider had one replacement, written as `provider:model`.
  const { version } = await Bun.file(`${mod}/.claude-plugin/plugin.json`).json()
  const scenes = await Bun.file(`${import.meta.dir}/scenes.ts`).text()
  const old = scenes.replace(/fallback_map: \{.*\},\n/, "fallback_map: { claude: 'codex:gpt-6.3-astra' } as any,\n").replace(/ *fallback: \{.*'accepted' \},\n/, '')
  await Bun.write(`${mod}/tests/scenes.ts`, /^0\.[0-5]\./.test(version) ? old : scenes)
  cpSync(`${import.meta.dir}/draw.test.ts`, `${mod}/tests/draw.test.ts`)
  // While two directions are compared, the copy is told which one to draw.
  if (look) await Bun.write(`${mod}/hooks/look.ts`, `export const LOOK: 'line' | 'gauges' = '${look}'\n`)
  await Bun.write(`${mod}/tests/jobs.ts`, `export const jobs: any[] = ${JSON.stringify(jobs)}\n`)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE|CODEX|QUOTA)_/.test(name)))
  mkdirSync(`${tmp}/home/.claude`, { recursive: true })
  const child = Bun.spawn(['claude', 'plugin', 'test', '.'], {
    cwd: mod, stderr: 'pipe',
    env: { ...env, HOME: `${tmp}/home`, CLAUDE_CONFIG_DIR: `${tmp}/home/.claude`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
  })
  const said = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join('\n')
  if (await child.exited) console.log(said.split('\n').filter(l => !l.startsWith('drawn ')).join('\n').slice(0, 6000))
  for (const line of said.split('\n')) if (line.startsWith('no control')) console.log(line)
  const trees = new Map(said.split('\n').filter(l => l.startsWith('drawn ')).map(l => {
    const [, id] = l.split(' ', 2)
    return [id!, JSON.parse(l.slice(`drawn ${id} `.length))]
  }))
  mkdirSync(out, { recursive: true })
  const chrome = await openChrome(`${tmp}/chrome`)
  try {
    for (const job of jobs) {
      const tree = trees.get(job.id)
      if (!tree) { console.log(`not drawn: ${job.id}`); continue }
      await Bun.write(`${out}/${job.id}.txt`, `${textOf(tree)}\n`)
      for (const theme of job.themes ?? (['dark', 'light'] as Theme[])) {
        const page = job.surface === 'desktop' ? desktopPage(tree, theme, job, setting) : terminalPage(tree, theme, job, setting)
        const file = `${tmp}/${job.id}-${theme}.html`
        await Bun.write(file, page.html)
        await chrome.window(page.width, 900, 2, theme)
        await chrome.open(`file://${file}`)
        const box = await chrome.run(async () => {
          await document.fonts.ready
          await Promise.all([...document.images].map(image => image.decode().catch(() => undefined)))
          const { x, y, width, height } = document.querySelector('#shot')!.getBoundingClientRect()
          const term = document.querySelector('#band')
          return { x, y, width, height: Math.ceil(height), over: term ? term.scrollWidth - term.clientWidth : 0, rows: term ? Math.round(term.getBoundingClientRect().height / 19) : 0 }
        })
        if (box.over > 1) console.log(`${job.id} ${theme}: ${box.over} px wider than its place`)
        if (box.rows && theme === (job.themes ?? ['dark'])[0]) console.log(`rows ${job.id} ${box.rows}`)
        const { over: _over, rows: _rows, ...clip } = box
        await Bun.write(`${out}/${job.id}-${theme}.png`, await chrome.picture(clip))
      }
    }
  } finally {
    await chrome.close()
  }
  console.log(`${jobs.length} jobs in ${out}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  failed = true
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
// Bun stays up for a while after Chrome's socket closed.
process.exit(failed ? 1 : 0)
