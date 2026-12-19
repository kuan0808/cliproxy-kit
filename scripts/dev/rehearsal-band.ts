// Mounted by test_upgrade_rollback.py in the 0.4.1 band and in this one, with /band answers a
// rehearsal run gave: draws each on both surfaces and prints its words, for the script to compare.
import { mock, test } from 'claude-code/testing'
import type { Snap } from '../types'
import replies from './replies'

for (const [name, snap] of Object.entries(replies as Record<string, Snap>)) {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(name + ' ' + surface, async ($, on) => {
      mock.clock(on, { now: Date.parse(snap.generated_at) })
      const env: Record<string, string> = {
        HOME: '/fixture', ANTHROPIC_AUTH_TOKEN: 'sk-made-up-parity', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      }
      on('env.get', (_$, e) => ({ value: env[e.name] }))
      on('session.id', () => ({ value: 'bound' }))
      on('session.model', () => ({ value: name.includes('fable') ? 'claude-fable-5-2' : 'claude-opus-5-5' }))
      on('session.cwd', () => ({ value: '/fixture' }))
      on('session.root', () => ({ value: '/fixture' }))
      on('session.repo', () => ({ value: null }))
      on('session.usage', () => ({
        value: { context: { tokens: 120000, window: 1000000 }, rateLimits: [] },
      }) as never)
      on('session.start', () => ({ cwd: '/fixture' }))
      on('classic.SessionStart', () => ({}))
      on('command.register', () => ({ value: { command: 'quota' } }))
      on('ui.open', () => ({ value: undefined }))
      on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
      on('http.fetch', (_$, e) => {
        const list = e.url.endsWith('/v1/models')
        const text = JSON.stringify(list ? { data: [] } : snap)
        return { value: { status: 200, ok: true, headers: {}, text } }
      })
      await $.session.start({ cwd: '/fixture', surface, isInteractive: true } as never)
      const ui = await $.ui.mount({
        plugin: 'quota-band', surface, component: 'AbovePrompt',
        props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20,
          bodyColumns: 220, scroll: { offset: 0, bodyRows: 20 }, view: {} },
      })
      const words = (await ui.findAll({ type: 'Text' })).map(t => t.text).filter(Boolean)
      const buttons = (await ui.findAll({ type: 'Button' })).map(b => b.text)
      console.log('drawn ' + name + ' ' + surface + ' ' + JSON.stringify({ words, buttons }))
    })
  }
}
