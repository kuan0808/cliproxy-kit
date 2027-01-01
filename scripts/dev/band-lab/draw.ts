// Copied beside `scenes.ts` and `jobs.ts` into the tests of a scratch copy of the band: prints the tree the
// band draws for every job, as `drawn <id> <json>`.
import { mock, test } from 'claude-code/testing'
import { H, MIN, MODELS, NOW, scenes } from './scenes'
import { jobs } from './jobs'

const LANGS: Record<string, string> = { en: 'en_US.UTF-8', 'zh-TW': 'zh_TW.UTF-8', 'zh-CN': 'zh_CN.UTF-8', ru: 'ru_RU.UTF-8' }

for (const [scene, lang] of [...new Set(jobs.map(j => `${j.scene} ${j.lang}`))].map(k => k.split(' ') as [string, string])) {
  test(`${scene} ${lang}`, { timeoutMs: 120_000 }, async ($, on) => {
    const s = scenes[scene]!
    const tokens = s.tokens ?? 184_000
    const clock = mock.clock(on, { now: NOW - (s.idle ?? 1) * MIN - (s.silent ?? 0) * 1000 })
    const env: Record<string, string> = {
      HOME: '/fixture', LANG: LANGS[lang]!, CLAUDE_CODE_PROMPT_CACHE_TTL: '1h',
      ...(s.direct ? {} : { ANTHROPIC_AUTH_TOKEN: 'sk-made-up', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' }),
    }
    let hold = false
    let release = () => {}
    const held = new Promise<void>(done => { release = done })
    on('env.get', (_$, e) => ({ value: env[e.name] }))
    on('session.id', () => ({ value: 's1' }))
    on('session.surfaces', () => ({ value: ['terminal'] }) as never)
    on('session.model', () => ({ value: s.model ?? 'opus[1m]' }))
    on('session.cwd', () => ({ value: '/fixture' }))
    on('session.root', () => ({ value: '/fixture' }))
    on('session.repo', () => ({ value: null }))
    on('session.usage', () => ({
      value: { startedAt: NOW - H, context: { tokens, window: 1_000_000, percent: tokens / 10_000 }, rateLimits: s.direct ?? [], cost: { usd: 1 } },
    }) as never)
    on('session.start', () => ({ cwd: '/fixture' }))
    on('command.register', (_$, e) => ({ value: { command: e.name } }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
    on('http.fetch', (_$, e) => {
      if (!e.url.endsWith('/band')) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: MODELS }) } }
      if (s.status) return { value: { status: s.status, ok: false, headers: {}, text: '' } }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ ...s.snap, generated_at: new Date(clock.now()).toISOString() }) } }
    })
    on('turn.start', (_$, e) => ({ turnId: e.turnId }))
    on('turn.step', async function* (_$, e) {
      if (hold) await held
      const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: tokens - 6_010, cache_creation_input_tokens: 6_000 }
      return { turnId: e.turnId, index: e.index, answer: 'Done.', toolUses: [], stopReason: 'end_turn', usage } as never
    })
    on('turn.complete', (_$, e) => ({ text: e.answer }))
    on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))

    await $.session.start({ cwd: '/fixture', surface: 'terminal', isInteractive: true } as never)
    const turn = async (turnId: string) => {
      await $.turn.start({ text: 'go on', turnId } as never)
      for await (const chunk of $.turn.step({ turnId, index: 0, model: s.model ?? 'claude-opus-5-6', effort: 'high' } as never)) void chunk
      await $.turn.complete({ turnId, answer: 'Done.', durationMs: 1, isAborted: false, reason: 'answer' } as never)
    }
    if (!s.fresh) await turn('t1')
    let running: Promise<void> | undefined
    for (let left = (s.idle ?? 1) * MIN; left > 0; left -= MIN) await clock.advance(Math.min(left, MIN))
    if (s.silent) {
      hold = true
      running = turn('t2')
      for (let n = 0; n < s.silent; n += 2) await clock.advance(2_000)
    }
    for (const job of jobs.filter(j => j.scene === scene && j.lang === lang)) {
      const ui = await $.ui.mount((s.pane
        ? { plugin: 'quota-band', surface: job.surface, component: 'Pane', requestId: 'quota',
            props: { title: 'Accounts and quota', isFocused: true, bodyColumns: job.cols, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} } }
        : { plugin: 'quota-band', surface: job.surface, component: 'AbovePrompt',
            props: { hasSurvey: false, isCollapsed: false, isWorking: s.working ?? false, maxRows: job.rows ?? 20, bodyColumns: job.surface === 'terminal' ? job.cols - 5 : job.cols, scroll: { offset: 0, bodyRows: 20 }, view: {} } }) as never)
      const open = [...(s.press ?? []), ...(job.press ?? [])]
      for (const key of open) await ui.press({ key }).catch((e: unknown) => console.log(`no control ${key} in ${job.id}: ${e}`))
      console.log(`drawn ${job.id} ${JSON.stringify(await ui.drawn())}`)
      // Restore the cards even when a single job folded a different scene.
      if (open.length) await ui.press({ key: open.at(-1) === 'view-line' ? 'view-cards' : 'no' }).catch(() => undefined)
      await ui.unmount()
    }
    release()
    await running
  })
}
