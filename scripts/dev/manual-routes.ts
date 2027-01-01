// Mounted by test_manual_routes.py with wire replies from each plugin build.
import { expect, mock, test } from 'claude-code/testing'
import type { Snap } from '../types'
import replies from './replies'

const source = 'claude-opus-5-5'
const initial = [
  { id: source, owned_by: 'anthropic' },
  { id: 'gpt-9-forged', owned_by: 'other' },
  { id: 'gpt-8-sol-20260101', owned_by: 'openai' },
  { id: 'gpt-5-sol', owned_by: 'openai', created: 99 },
  { id: 'gpt-6.1-sol', owned_by: 'openai', created: 1 },
  { id: 'gpt-6-astra', owned_by: 'openai' },
  { id: 'gpt-6-luna', owned_by: 'openai' },
  { id: 'gpt-5-terra', owned_by: 'openai' },
]
const choices = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna']
const registered = [...initial, { id: 'gpt-7-terra', owned_by: 'openai' }]

for (const entry of ['alert', 'menu'] as const) {
  for (const [surface, warm] of [
    ['terminal', false], ['terminal', true], ['desktop', false], ['desktop', true],
  ] as const) {
    const name = surface + '-' + entry + (warm ? '-warm' : '-cold')
    test(name, async ($, on) => {
      const [before, edited, refused, routed, back] = replies[entry] as [Snap, Snap, Snap, Snap, Snap]
      const target = entry === 'alert' ? 'gpt-5-sol' : 'gpt-6.1-sol'
      const now = Date.parse(before.generated_at)
      const clock = mock.clock(on, { now })
      const env: Record<string, string> = {
        HOME: '/fixture', ANTHROPIC_AUTH_TOKEN: 'owner', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      }
      const sent: Record<string, string>[] = []
      const prompts: string[] = []
      const requests = new Set<string>()
      let lists = 0
      const rows: unknown[] = []
      let snap = before
      let models = initial
      let failed = true
      on('env.get', (_$, e) => ({ value: env[e.name] }))
      on('session.id', () => ({ value: 's1' }))
      on('session.model', () => ({ value: source }))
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
      on('prompt.submit', (_$, e) => {
        prompts.push(e.text)
        return { text: e.text }
      })
      on('http.fetch', (_$, e) => {
        const h = e.init?.headers as Record<string, string>
        const list = e.url === env.ANTHROPIC_BASE_URL + '/v1/models'
        if (list) lists++
        const scope = [h['X-Band-Session'], h['X-Band-Model']].filter(Boolean)
        requests.add([e.url, h.Authorization, ...scope].join(' '))
        if (h['X-Band-Command']) {
          if (list) requests.add('command on model list')
          sent.push(JSON.parse(decodeURIComponent(h['X-Band-Command'])))
        }
        const ok = !list || !failed
        return { value: { status: ok ? 200 : 503, ok, headers: {}, text: JSON.stringify(list ? { data: models } : snap) } }
      })
      await $.session.start({ cwd: '/fixture', surface, isInteractive: true } as never)
      if (warm) await $.classic.SessionStart({
        session_id: 's1', source: 'resume', model: source, context_tokens: 120000, seconds_since_last_response: 2,
      } as never)
      const ui = await $.ui.mount({
        plugin: 'quota-band', surface, component: 'AbovePrompt',
        props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20,
          bodyColumns: 220, scroll: { offset: 0, bodyRows: 20 }, view: {} },
      })
      const press = (key: string) => ui.press({ key })
      const buttons = async () => (await ui.findAll({ type: 'Button' })).map(b => b.text)
      const row = async (key: string) => {
        const text = (await ui.find({ key }))?.text ?? ''
        rows.push([text, await buttons()])
        return text
      }
      const refresh = async () => {
        await $.command.run({ command: 'quota', args: '', origin: { kind: 'composer' }, presentation: 'inline' } as never)
      }
      const menu = async (expected: string[]) => {
        await press('switch')
        await row('ask')
        expect(await ui.find({ key: 'prov-claude' })).toBeUndefined()
        await press('prov-codex')
        await row('ask')
        const labels = await buttons()
        expect(labels).toContain('‹ back')
        expect(labels.slice(0, labels.indexOf('‹ back'))).toEqual(expected)
      }
      const alert = async () => {
        expect(await ui.find({ text: /gpt-9-forged/ })).toBeUndefined()
        const action = await ui.find({ key: 'route' })
        expect(action?.text).toBe(entry === 'alert' ? 'Use gpt-5-sol' : undefined)
        if (entry === 'alert') {
          const text = await row('alert')
          for (const part of ['Codex', 'full history', 'side requests', 'cache', '“Back to Opus 5.5”', 'Keep Opus 5.5', 'OpenAI', 'tool data']) expect(text).toContain(part)
        }
      }
      // First fetch fails. The alert still works, but there is no menu inventory.
      await alert()
      expect(await ui.find({ key: 'switch' })).toBeUndefined()
      failed = false
      await refresh()
      await menu(choices)
      await press('no')
      // No registered model for the other provider, even though it has an account.
      models = initial.slice(0, 3)
      await refresh()
      await alert()
      expect(await ui.find({ key: 'switch' })).toBeUndefined()
      models = initial
      snap = edited
      await refresh()
      await alert()
      await menu(choices)
      await press('no')
      models = registered
      await refresh()
      await alert()
      const newer = ['gpt-7-terra', 'gpt-6.1-sol', 'gpt-6-astra']
      await menu(newer)
      await press('no')
      models = initial
      failed = true
      await refresh()
      await alert()
      await menu(newer)
      await press('no')
      failed = false
      await refresh()
      await menu(choices)
      await press('no')

      // Use the cached list too. Neither opening the menu nor selecting a
      // destination may replace that list with another fetch.
      failed = true
      models = []
      await refresh()
      const refreshCount = lists
      const choose = async () => {
        if (entry === 'alert') await press('route')
        else {
          await menu(choices)
          await press('model-' + target)
        }
        if (entry === 'menu') {
          const consent = await row('ask')
          for (const part of ['OpenAI', 'full history', 'tool data', 'side requests', 'Back to Opus 5.5']) expect(consent).toContain(part)
          if (warm) expect(consent).toContain('rewrites')
        }
      }
      if (entry === 'menu') {
        await choose()
        await press('no')
      }
      expect(sent).toEqual([])
      const command = async (action: 'route' | 'unroute', index: number) => {
        await clock.settle()
        expect(sent).toHaveLength(index + 1)
        const cmd = sent[index]!
        expect(cmd.command_id).toBeTruthy()
        const fields = action === 'route' ? { provider: 'codex', model: target } : {}
        const doc = { ...cmd, command_id: index }
        expect(doc).toEqual({
          command_id: index, session: 's1', boot_id: 'boot',
          action: entry === 'alert' && action === 'route' ? 'use' : action,
          ...(entry === 'alert' && action === 'route' ? {
            generation: before.sessions.s1!.generation, episode: before.sessions.s1!.fallback!.episode, source,
          } : {}),
          created_at: new Date(clock.now()).toISOString(), ...fields,
        })
        rows.push(doc)
        return cmd.command_id!
      }
      const accept = async () => {
        const count = sent.length
        await choose()
        if (entry === 'menu') {
          expect(sent).toHaveLength(count)
          await press('yes-move')
        }
      }
      // Only substitute the random id on the corresponding acknowledgement.
      const acknowledge = async (answer: Snap, id: string) => {
        const acks = answer.acks.map((a, i) => i === answer.acks.length - 1 ? { ...a, command_id: id } : a)
        snap = { ...answer, acks }
        await clock.advance(10000)
        // An active alert takes priority over a completed notice.
        return (await row('notice')) || (await row('alert'))
      }
      await accept()
      expect(await row('notice')).toContain(target + '…')
      const rejection = await acknowledge(refused, await command('route', 0))
      expect(rejection).toContain(entry === 'alert' ? 'Restarted' : 'Not applied')
      if (entry === 'alert') await press('dismiss')
      await accept()
      expect(await acknowledge(routed, await command('route', 1))).toContain(entry === 'alert' ? 'Future turns' : target + ': done')
      expect(await ui.find({ key: 'unroute' })).toBeDefined()
      await menu(entry === 'menu' ? choices.slice(1) : choices)
      if (entry === 'menu') expect(await ui.find({ text: /^gpt-6\.1-sol \(now\)$/ })).toBeDefined()
      await press('no')
      await press('unroute')
      if (await ui.find({ key: 'yes-move' })) {
        await row('ask')
        await press('yes-move')
      }
      const returned = await acknowledge(back, await command('unroute', 2))
      expect(returned).toContain(entry === 'alert' ? 'Earliest retry' : 'Back to Claude: done')
      expect(await ui.find({ key: 'unroute' })).toBeUndefined()
      if (entry === 'alert') {
        expect(await ui.find({ key: 'route' })).toBeUndefined()
        expect(sent).toHaveLength(3)
      } else {
        await alert()
        await accept()
        await command('route', 3)
        await clock.advance(70000)
        const expired = (await row('notice')) || (await row('alert'))
        expect(expired).toContain('Unconfirmed. Check again.')
        expect(sent).toHaveLength(4)
      }
      expect(new Set(sent.map(c => c.command_id)).size).toBe(sent.length)
      expect(prompts).toEqual([])
      expect(lists).toBe(refreshCount)
      // Hooks may handle a failed fetch. Check every URL and caller outside the hook.
      const base = env.ANTHROPIC_BASE_URL
      expect([...requests]).toEqual([
        base + '/v1/models Bearer owner',
        base + '/v0/resource/plugins/quota-pilot/band Bearer owner s1 ' + source,
      ])
      console.log('transcript ' + name + ' ' + JSON.stringify(rows))
      await ui.unmount()
    })
  }
}
