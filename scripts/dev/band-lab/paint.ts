// The band's tree as a page: character cells in a terminal, the desktop app's own rules in the app.
import type { Theme } from '../chrome.ts'

type Node = string | number | boolean | null | undefined | { type: string; props?: any; children?: Node[] }
type Look = { cols: number; scene: string; lang: string; colors?: 256; id: string }

/** The colours Claude Code 2.1.358 sends a terminal of true colour in its `dark` and `light` themes, as `real.ts` caught them. */
const TERM: Record<Theme, Record<string, string>> = {
  dark: {
    paper: 'rgb(26,26,26)', text: 'rgb(255,255,255)', inactive: 'rgb(168,168,168)', subtle: 'rgb(80,80,80)', success: 'rgb(78,186,101)', error: 'rgb(255,107,128)',
    warning: 'rgb(255,193,7)', permission: 'rgb(177,185,249)', claude: 'rgb(215,119,87)', userMessageBackground: 'rgb(50,50,50)', userMessageBackgroundHover: 'rgb(70,70,70)', promptBorder: 'rgb(136,136,136)',
  },
  light: {
    paper: 'rgb(255,255,255)', text: 'rgb(0,0,0)', inactive: 'rgb(95,95,95)', subtle: 'rgb(175,175,175)', success: 'rgb(44,122,57)', error: 'rgb(171,0,63)',
    warning: 'rgb(128,76,0)', permission: 'rgb(76,76,238)', claude: 'rgb(215,119,87)', userMessageBackground: 'rgb(240,240,240)', userMessageBackgroundHover: 'rgb(252,252,252)', promptBorder: 'rgb(153,153,153)',
  },
}
/** The desktop app's, resolved from the stylesheet of version 20.3155.1. */
const DESK: Record<Theme, Record<string, string>> = {
  dark: {
    page: 'rgb(11,11,11)', text: 'rgba(255,255,255,.93)', inactive: 'rgba(255,255,255,.57)', subtle: 'rgba(255,255,255,.57)', error: 'rgb(244,144,144)', success: 'rgb(83,197,86)', warning: 'rgb(228,156,6)',
    permission: 'rgb(106,171,241)', claude: 'rgb(186,91,60)', rate_limit_empty: 'rgba(37,125,224,.12)', rate_limit_fill: 'rgb(37,125,224)', userMessageBackground: 'rgb(25,25,25)', userMessageBackgroundHover: 'rgb(31,31,31)',
    promptBorder: 'rgba(255,255,255,.2)', border: 'rgba(255,255,255,.1)', primary: 'rgb(239,239,239)', onPrimary: 'rgb(25,25,25)', secondary: 'rgba(255,255,255,.09)', composer: 'rgb(31,31,31)',
  },
  light: {
    page: 'rgb(249,249,249)', text: 'rgba(0,0,0,.9)', inactive: 'rgba(0,0,0,.6)', subtle: 'rgba(0,0,0,.6)', error: 'rgb(164,37,40)', success: 'rgb(0,108,16)', warning: 'rgb(137,89,2)',
    permission: 'rgb(23,87,172)', claude: 'rgb(186,91,60)', rate_limit_empty: 'rgba(37,125,224,.12)', rate_limit_fill: 'rgb(37,125,224)', userMessageBackground: 'rgb(255,255,255)', userMessageBackgroundHover: 'rgb(255,255,255)',
    promptBorder: 'rgba(0,0,0,.2)', border: 'rgba(0,0,0,.1)', primary: 'rgb(25,25,25)', onPrimary: 'rgb(255,255,255)', secondary: 'rgba(0,0,0,.06)', composer: 'rgb(255,255,255)',
  },
}

/** A colour as a terminal of 256 colours shows it. */
function in256(colour: string): string {
  const [r, g, b] = (colour.startsWith('#') ? colour.match(/\w\w/g)!.map(h => parseInt(h, 16)) : colour.match(/\d+/g)!.map(Number)) as [number, number, number]
  if (r === g && g === b) {
    if (r < 8) return 'rgb(0,0,0)'
    if (r > 248) return 'rgb(255,255,255)'
    const v = 8 + 10 * Math.round(((r - 8) / 247) * 24)
    return `rgb(${v},${v},${v})`
  }
  const step = (v: number) => [0, 95, 135, 175, 215, 255][Math.round((v / 255) * 5)]!
  return `rgb(${step(r)},${step(g)},${step(b)})`
}

const wide = (ch: string) => Bun.stringWidth(ch) === 2
const cells = (text: string) => [...text].map(ch => ch === ' ' || ch === '\u00a0' ? (ch === ' ' ? ' ' : '&nbsp;') : wide(ch) ? `<i class=w>${ch}</i>` : Bun.escapeHTML(ch)).join('')

const flex = (p: any) => [
  `display:flex;flex-direction:${p.flexDirection ?? 'row'}`,
  p.flexGrow !== undefined && `flex-grow:${p.flexGrow}`, p.flexShrink !== undefined && `flex-shrink:${p.flexShrink}`,
  p.flexWrap && `flex-wrap:${p.flexWrap}`, p.alignItems && `align-items:${p.alignItems}`, p.alignSelf && `align-self:${p.alignSelf}`, p.justifyContent && `justify-content:${p.justifyContent}`,
]
const css = (rules: (string | false | undefined)[]) => rules.filter(Boolean).join(';')

const CHAT: Record<string, { ask: string; reply: string; busy: string; done: string }> = {
  en: { ask: 'Add rate limiting to the public API', reply: 'Rate limiting is in: a token bucket per API key, 429 with Retry-After, and tests.', busy: 'Baking… (48s · ↓ 2.1k tokens · esc to interrupt)', done: 'Crunched for 8s' },
  'zh-TW': { ask: '替公開 API 加上流量限制', reply: '流量限制已加上：每把 API 金鑰一個 token bucket，超過就回 429 和 Retry-After。', busy: 'Baking… (48s · ↓ 2.1k tokens · esc to interrupt)', done: 'Crunched for 8s' },
}

const BUSY = /working|retry|hang/

export function terminalPage(tree: Node, theme: Theme, look: Look, setting: string) {
  const c = look.colors ? Object.fromEntries(Object.entries(TERM[theme]).map(([k, v]) => [k, in256(v)])) : TERM[theme]
  // Bands before 0.6 painted colours of their own.
  const colour = (name: string) => {
    if (name.startsWith('#')) return look.colors ? in256(name) : name
    if (!c[name]) throw new Error(`the band draws in ${name}, a colour the lab does not know`)
    return c[name]
  }
  const size = (v: any, unit: string) => (typeof v === 'number' ? `${v}${unit}` : v)
  const draw = (node: Node, inText = false): string => {
    if (typeof node === 'string' || typeof node === 'number') return cells(String(node))
    if (!node || typeof node !== 'object') return ''
    const p = node.props ?? {}
    const inner = (text: boolean) => (node.children ?? []).map(n => draw(n, text)).join('')
    if (node.type === 'Text') {
      const style = css([
        p.color && `color:${colour(p.color)}`, !p.color && p.dimColor && `color:${c.inactive}`, p.backgroundColor && `background:${colour(p.backgroundColor)}`, p.bold && 'font-weight:700',
        p.inverse && `background:${p.color ? colour(p.color) : c.text};color:${c.paper}`, p.underline && 'text-decoration:underline', p.wrap && p.wrap !== 'wrap' && 'white-space:pre;overflow:hidden',
      ])
      return inText ? `<span style="${style}">${inner(true)}</span>` : `<div class=t style="${style}">${inner(true)}</div>`
    }
    if (node.type === 'Button') {
      const words = node.children?.length ? inner(true) : cells(p.label ?? '')
      const key = p.hotkey ? `<span style="color:${c.claude}">${cells(p.hotkey)}</span>${cells(': ')}` : ''
      return `<div class="t b" style="color:${p.dimColor ? c.inactive : p.variant === 'primary' && !p.plain ? c.permission : c.text}${p.plain ? '' : ';font-weight:700'}">${p.plain ? key + words : `${cells('[ ')}${key}${words}${cells(' ]')}`}</div>`
    }
    if (node.type !== 'Box') return ''
    return `<div style="${css([
      ...flex(p), p.width !== undefined && `width:${size(p.width, 'ch')}`, p.minWidth !== undefined && `min-width:${size(p.minWidth, 'ch')}`, p.height !== undefined && `height:${size(p.height, 'lh')}`,
      `padding:${p.paddingTop ?? p.paddingY ?? p.padding ?? 0}lh ${p.paddingRight ?? p.paddingX ?? p.padding ?? 0}ch ${p.paddingBottom ?? p.paddingY ?? p.padding ?? 0}lh ${p.paddingLeft ?? p.paddingX ?? p.padding ?? 0}ch`,
      `margin:${p.marginTop ?? p.marginY ?? 0}lh ${p.marginRight ?? p.marginX ?? 0}ch ${p.marginBottom ?? p.marginY ?? 0}lh ${p.marginLeft ?? p.marginX ?? 0}ch`,
      `row-gap:${p.rowGap ?? p.gap ?? 0}lh;column-gap:${p.columnGap ?? p.gap ?? 0}ch`, p.backgroundColor && `background:${colour(p.backgroundColor)}`,
    ])}">${inner(false)}</div>`
  }
  const chat = CHAT[look.lang] ?? CHAT.en!
  const pane = look.scene === 'pane'
  // Claude Code keeps five cells at the right of a band, for its own [-].
  const band = pane ? `<div id=band style="width:${look.cols}ch">${draw(tree)}</div>`
    : `<div style="position:relative;width:${look.cols}ch"><div id=band style="width:${look.cols - 5}ch">${draw(tree)}</div><div class=t style="position:absolute;top:0;right:1ch;color:${c.inactive}">${cells('[-]')}</div></div>`
  const rule = `<div style="border-top:1px solid ${c.promptBorder}"></div>`
  const body = setting === 'chat' && !pane
    ? `<div class=t><span style="background:${c.userMessageBackground}">${cells(`❯ ${chat.ask} `)}</span></div><br><div class=t>${cells(`● ${chat.reply}`)}</div><br>
<div class=t style="color:${BUSY.test(look.scene) ? c.claude : c.inactive}">${cells(`✻ ${BUSY.test(look.scene) ? chat.busy : chat.done}`)}</div><br>${band}${rule}<div class=t style="padding:3px 0">${cells('❯ ')}<span style="background:${c.text}">&nbsp;</span></div>${rule}
<div class=t style="color:${c.inactive}">${cells('  ? for shortcuts')}</div>`
    : `${band}${pane ? '' : `<div style="height:3px"></div>${rule}<div class=t style="padding:3px 0">${cells('❯ ')}<span style="background:${c.text}">&nbsp;</span></div>${rule}`}`
  const width = Math.ceil(look.cols * 7.83) + 28
  return {
    width,
    html: `<!doctype html><meta charset=utf-8><style>*{box-sizing:border-box;margin:0}html,body{background:${c.paper}}
#shot{background:${c.paper};padding:12px 14px;width:${width}px}
.term{font:13px/19px Menlo,'PingFang TC',monospace;color:${c.text};font-variant-ligatures:none}
.term div{min-width:0}.t{white-space:pre-wrap;overflow-wrap:anywhere}.b{white-space:pre;flex-shrink:0}
.w{display:inline-block;width:2ch;height:19px;vertical-align:top;text-align:center;font-style:normal;font-family:'PingFang TC'}</style><div id=shot><div class=term>${body}</div></div>`,
  }
}

export function desktopPage(tree: Node, theme: Theme, look: Look, setting: string) {
  const c = DESK[theme]
  const colour = (name: string) => {
    if (/^#|^rgb/.test(name)) return name
    if (!c[name]) throw new Error(`the band draws in ${name}, a colour the lab does not know`)
    return c[name]
  }
  const tokens: Record<string, [string, string]> = { xs: ['8px', '6px'], sm: ['12px', '8px'], md: ['16px', '12px'], lg: ['28px', '16px'], xl: ['44px', '22px'] }
  const across = (v: any, pad = 0) => (v === undefined ? undefined : typeof v === 'string' ? tokens[v]![pad] : `${v}ch`)
  const down = (v: any, pad = 0) => (v === undefined ? undefined : typeof v === 'string' ? tokens[v]![pad] : `calc(${v} * .5lh)`)
  const size = (v: any, unit: string) => (typeof v === 'number' ? `${v}${unit}` : v)
  const fonts: Record<string, string> = { caption: '12px/17px', footnote: '13px/17px', body: '14px/20px', heading: '15px/20px', title: '22px/28px' }
  const weights: Record<string, number> = { regular: 400, medium: 500, semibold: 580, bold: 600 }
  const draw = (node: Node, inText = false): string => {
    if (typeof node === 'string' || typeof node === 'number') return Bun.escapeHTML(String(node))
    if (!node || typeof node !== 'object') return ''
    const p = node.props ?? {}
    const inner = (text: boolean) => (node.children ?? []).map(n => draw(n, text)).join('')
    if (node.type === 'Text') {
      const [fontSize, line] = (fonts[p.size] ?? '').split('/')
      const style = css([
        p.color && `color:${colour(p.color)}`, !p.color && p.dimColor && `color:${c.inactive}`, p.backgroundColor && `background:${colour(p.backgroundColor)}`,
        p.size && `font-size:${fontSize};line-height:${line}`, (p.weight || p.bold) && `font-weight:${weights[p.weight ?? 'semibold']}`, p.tabular && 'font-variant-numeric:tabular-nums',
        p.wrap && p.wrap !== 'wrap' ? 'white-space:pre;overflow:hidden;text-overflow:ellipsis' : 'white-space:pre-wrap;overflow-wrap:anywhere',
      ])
      return inText ? `<span style="${style}">${inner(true)}</span>` : `<div style="${style}">${inner(true)}</div>`
    }
    if (node.type === 'Svg') return `<img alt="" style="display:block;flex:none;width:${p.width}px;height:${p.height}px" src="data:image/svg+xml;base64,${Buffer.from(p.source).toString('base64')}">`
    if (node.type === 'Button') {
      const close = p.role === 'dismiss'
      const kind = p.plain ? 'plain' : p.variant === 'primary' ? 'primary' : 'secondary'
      return `<button class=${kind} style="${p.dimColor ? `color:${c.inactive}` : ''}">${close && !p.label ? '✕' : node.children?.length ? inner(true) : Bun.escapeHTML(p.label ?? '')}</button>`
    }
    if (node.type !== 'Box') return ''
    const border = typeof p.borderStyle === 'string'
    const pad = (side: string, axis: string, unit: typeof across) => unit(p[`padding${side}`] ?? p[`padding${axis}`] ?? p.padding, 1)
    const around = border ? { v: '12px', h: '16px' } : { v: '0', h: '0' }
    return `<div style="${css([
      ...flex(p), p.width !== undefined && `width:${size(p.width, 'ch')}`, p.minWidth !== undefined && `min-width:${size(p.minWidth, 'ch')}`, p.height !== undefined && `height:${size(p.height, 'lh')}`,
      `padding:${pad('Top', 'Y', down) ?? around.v} ${pad('Right', 'X', across) ?? around.h} ${pad('Bottom', 'Y', down) ?? around.v} ${pad('Left', 'X', across) ?? around.h}`,
      `margin:${down(p.marginTop ?? p.marginY) ?? 0} ${across(p.marginRight ?? p.marginX) ?? 0} ${down(p.marginBottom ?? p.marginY) ?? 0} ${across(p.marginLeft ?? p.marginX) ?? 0}`,
      `row-gap:${down(p.rowGap ?? p.gap) ?? 0};column-gap:${across(p.columnGap ?? p.gap) ?? 0}`, p.backgroundColor && `background:${colour(p.backgroundColor)}`, p.overflow && `overflow:${p.overflow}`,
      border && `border:1px solid ${p.borderColor ? colour(p.borderColor) : c.border};border-radius:12px`,
    ])}">${inner(false)}</div>`
  }
  const width = Math.round(look.cols * 7.6) + 40
  const chat = CHAT[look.lang] ?? CHAT.en!
  const busy = BUSY.test(look.scene)
  const placeholder = look.lang === 'zh-TW' ? '回覆…' : 'Reply…'
  return {
    width,
    html: `<!doctype html><meta charset=utf-8><style>*{box-sizing:border-box;margin:0}html,body{background:${c.page}}
#shot{background:${c.page};padding:18px 20px;width:${width}px;font:14px/20px -apple-system,'PingFang TC',sans-serif;color:${c.text}}
button{font:inherit;border:0;border-radius:8px;height:28px;padding:0 10px;white-space:nowrap;color:${c.text};flex-shrink:0}
.plain{background:none}.secondary{background:${c.secondary}}.primary{background:${c.primary};color:${c.onPrimary};font-weight:500}
#composer{background:${c.composer};border:1px solid ${c.border};border-radius:16px;padding:14px 16px;margin-top:10px;color:${c.inactive}}</style>
<div id=shot>${setting === 'chat' && look.scene !== 'pane' ? `<div style="background:${c.secondary};border-radius:14px;padding:8px 14px;width:fit-content;margin:0 0 14px auto">${chat.ask}</div><div style="margin-bottom:10px">${chat.reply}</div><div style="color:${c.inactive};margin-bottom:18px">${busy ? chat.busy : ''}</div>` : ''}<div id=band>${draw(tree)}</div>${look.scene === 'pane' ? '' : `<div id=composer>${placeholder}</div>`}</div>`,
  }
}

/** The words of a tree, one line per row it draws. */
export function textOf(node: Node): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  if (node.type === 'Button') return `[${node.props?.label ?? (node.children ?? []).map(textOf).join('')}]`
  if (node.type === 'Text') return (node.children ?? []).map(textOf).join('')
  if (node.type === 'Svg') return ''
  const kids = (node.children ?? []).map(textOf).filter(Boolean)
  return kids.join(node.props?.flexDirection === 'column' ? '\n' : '  ')
}
