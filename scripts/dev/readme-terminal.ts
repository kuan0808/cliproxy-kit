// The READMEs' terminal pictures as pages: one cell is 1ch, a wide character two. 103 columns of 13 px
// Menlo and the edges are 838 px, the width of GitHub's README column.
import type { Theme } from './chrome.ts';

export type Lang = 'en' | 'zh-TW';
/** A node of the tree the band prints (`ui.drawn()`). */
type Node = string | number | boolean | null | { type: string; props?: any; children?: Node[] };

/** Claude Code's own theme colours, and the window around them. */
const COLOURS: Record<Theme, Record<string, string>> = {
  dark: {
    paper: '#1a1a1a',
    dot: '#555',
    cursor: '#e6e6e6',
    outline: '#fabd2f',
    edge: '#3d3d3d',
    text: 'rgb(255,255,255)',
    inactive: 'rgb(168,168,168)',
    subtle: 'rgb(80,80,80)',
    success: 'rgb(78,186,101)',
    error: 'rgb(255,107,128)',
    warning: 'rgb(255,193,7)',
    permission: 'rgb(177,185,249)',
    claude: 'rgb(215,119,87)',
    userMessageBackground: 'rgb(50,50,50)',
    userMessageBackgroundHover: 'rgb(70,70,70)',
  },
  light: {
    paper: '#ffffff',
    dot: '#d0d0d0',
    cursor: '#333',
    outline: '#c08400',
    edge: '#d1d9e0',
    text: 'rgb(0,0,0)',
    inactive: 'rgb(95,95,95)',
    subtle: 'rgb(175,175,175)',
    success: 'rgb(44,122,57)',
    error: 'rgb(171,43,63)',
    warning: 'rgb(128,76,0)',
    permission: 'rgb(87,105,247)',
    claude: 'rgb(215,119,87)',
    userMessageBackground: 'rgb(240,240,240)',
    userMessageBackgroundHover: 'rgb(252,252,252)',
  },
};
const WORDS = {
  en: {
    ask: 'Add rate limiting to the public API',
    reply: 'Rate limiting is in: a token bucket per API key, 429 with Retry-After, and tests.',
    band: 'Quota band',
    footer: 'Footer, read only',
  },
  'zh-TW': {
    ask: '替公開 API 加上流量限制',
    reply: '流量限制已加上：每把 API 金鑰一個 token bucket，超過就回 429 和 Retry-After。',
    band: '額度列',
    footer: '狀態列，唯讀',
  },
};
/** The numbers of the controls, as the README's list numbers them. */
const NUMBERS: Record<string, number> = { 'to-claude-c': 1, 'prov-codex': 2, 'alert-handoff': 3 };

/** The edge every README picture has: rounded, 1 px, clear outside. `scale` is its pixels to one CSS px. */
export const frame = (theme: Theme, scale = 1) => `html,body{background:transparent}
#shot{position:relative;overflow:hidden;border-radius:${12 * scale}px}
#shot::after{content:'';position:absolute;inset:0;border:${scale}px solid ${COLOURS[theme].edge};border-radius:${12 * scale}px}`;

const cells = (text: string) =>
  [...text]
    .map((ch) => {
      if (ch === ' ') return '&nbsp;';
      return Bun.stringWidth(ch) === 2 ? `<i class=w>${ch}</i>` : Bun.escapeHTML(ch);
    })
    .join('');

function page(theme: Theme, lang: Lang, title: string, body: string) {
  const c = COLOURS[theme];
  return `<!doctype html><html lang="${lang}"><meta charset=utf-8><style>
*{box-sizing:border-box;margin:0}
${frame(theme)}
#shot{background:${c.paper};padding:14px 16px;width:838px}
.bar{display:flex;gap:8px;height:14px;align-items:center;margin:0 0 14px;padding-left:2px;position:relative}
.bar b{width:12px;height:12px;border-radius:50%;background:${c.dot}}
.bar span{position:absolute;inset:0;text-align:center;font:600 12.5px/14px -apple-system,'PingFang TC',sans-serif;color:${c.inactive}}
.term{font:13px/20px Menlo,'PingFang TC',monospace;color:${c.text};width:103ch;font-variant-ligatures:none}
.term span,.term div{white-space:nowrap}
.w{display:inline-block;width:2ch;height:20px;vertical-align:top;text-align:center;font-style:normal;font-family:'PingFang TC'}
.line{height:20px}
.gap{height:10px}
.in{border-top:1px solid ${c.inactive};border-bottom:1px solid ${c.inactive};padding:5px 0;margin-top:9px}
.cell,.read{display:inline-block;height:20px;vertical-align:top}
.press,.named,.read{position:relative}
.press::after,.read::after{content:'';position:absolute;inset:-1px -5px;border:1.5px solid ${c.outline};border-radius:6px}
.press::before{content:attr(data-n);position:absolute;z-index:1;left:-20px;top:2px;width:15px;height:15px;border-radius:50%;background:#fabd2f;color:#1a1a1a;font:700 11px/15px -apple-system,sans-serif;text-align:center}
.named::after{content:'';position:absolute;inset:-6px -8px;border:1.5px solid ${c.outline};border-radius:8px}
.named::before,.read::before{content:attr(data-name);position:absolute;background:#fabd2f;color:#1a1a1a;font:700 12.5px/22px -apple-system,'PingFang TC',sans-serif;padding:0 11px}
.named::before{right:12px;top:-27px;border-radius:7px 7px 0 0}
.read::before{left:calc(100% + 13px);top:-1px;border-radius:7px}
</style><div id=shot><div class=bar><b></b><b></b><b></b><span>${title}</span></div><div class=term>${body}</div></div></html>`;
}

/** `band` is the whole band under a reply, with its name on it; `buttons` the band alone, its controls numbered. */
export function bandPage(tree: Node, picture: 'band' | 'buttons', lang: Lang, theme: Theme) {
  const c = COLOURS[theme];
  const words = WORDS[lang];
  const colour = (name: string) => {
    if (!c[name]) throw new Error(`the band draws in ${name}, a colour this does not know`);
    return c[name];
  };
  const draw = (node: Node): string => {
    if (typeof node === 'string') return cells(node);
    if (!node || typeof node !== 'object') return '';
    const p = node.props ?? {};
    const inner = (node.children ?? []).map(draw).join('');
    if (node.type === 'Text') {
      const style = [
        p.color && `color:${colour(p.color)}`,
        p.backgroundColor && `background:${colour(p.backgroundColor)}`,
        p.bold && 'font-weight:700',
      ];
      return `<span style="${style.filter(Boolean).join(';')}">${inner}</span>`;
    }
    if (node.type === 'Button') {
      const mark =
        picture === 'buttons' && NUMBERS[p.key] ? ` class=press data-n=${NUMBERS[p.key]}` : '';
      return `<span${mark} style="color:${colour(p.dimColor ? 'inactive' : 'text')}">${cells(p.label ?? '')}</span>`;
    }
    if (node.type !== 'Box') return '';
    const style = [
      `display:flex;flex-direction:${p.flexDirection ?? 'row'}`,
      p.width !== undefined && `width:${p.width}ch;flex-shrink:0`,
      p.paddingX !== undefined && `padding:0 ${p.paddingX}ch`,
      p.paddingLeft !== undefined && `padding-left:${p.paddingLeft}ch`,
      p.paddingRight !== undefined && `padding-right:${p.paddingRight}ch`,
      p.gap !== undefined && `gap:${p.flexDirection === 'column' ? p.gap : 0}lh ${p.gap}ch`,
      p.columnGap !== undefined && `column-gap:${p.columnGap}ch`,
      p.justifyContent && `justify-content:${p.justifyContent}`,
      p.flexWrap && `flex-wrap:${p.flexWrap}`,
      p.flexShrink === 0 && 'flex-shrink:0',
      p.alignItems && `align-items:${p.alignItems}`,
      p.backgroundColor && `background:${colour(p.backgroundColor)}`,
    ];
    return `<div style="${style.filter(Boolean).join(';')}">${inner}</div>`;
  };
  const prompt = `<div class=in>${cells('❯ ')}<span style="background:${c.cursor}">&nbsp;</span></div>`;
  if (picture === 'buttons') return page(theme, lang, 'Claude Code', draw(tree) + prompt);
  return page(
    theme,
    lang,
    'Claude Code',
    `<div class=line><span style="background:${c.userMessageBackground}">${cells(`❯ ${words.ask} `)}</span></div><div class=gap></div>
<div class=line>${cells(`● ${words.reply}`)}</div><div class=gap></div>
<div class=line style="color:${c.inactive}">${cells('✻ Crunched for 8s')}</div><div style="height:16px"></div>
<div class=named data-name="${words.band}">${draw(tree)}</div><div style="height:8px"></div>${prompt}`
  );
}

type Rgb = [number, number, number];
const rgb = (colour: string): Rgb =>
  (colour.startsWith('#')
    ? [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16))
    : colour.match(/\d+/g)!.map(Number)) as Rgb;

/** The end of a Codex screen as `tmux capture-pane -e` prints it: the prompt and the footer, with its name. */
export function codexPage(screen: string, lang: Lang, theme: Theme) {
  const c = COLOURS[theme];
  let ink: Rgb | undefined;
  let paper: Rgb | undefined;
  let bold = false;
  let dim = false;
  const style = (escape: string) => {
    const codes = escape.slice(2, -1).split(';').map(Number);
    while (codes.length) {
      const code = codes.shift()!;
      if (code === 0) {
        ink = paper = undefined;
        bold = dim = false;
      } else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 22) bold = dim = false;
      else if (code === 39) ink = undefined;
      else if (code === 49) paper = undefined;
      else if (code === 38 && codes[0] === 5 && [1, 2, 3].includes(codes[1]!)) {
        const index = codes.splice(0, 2)[1]!;
        ink = rgb(c[['error', 'success', 'warning'][index - 1]!]);
      } else if ((code === 38 || code === 48) && codes[0] === 2) {
        const colour = codes.splice(0, 4).slice(1) as Rgb;
        if (code === 38) ink = colour;
        else paper = colour;
      } else
        throw new Error(`Codex draws with ${JSON.stringify(escape)}, a code this does not know`);
    }
  };
  const drawn = (text: string) => {
    const under = paper ?? rgb(c.paper);
    const over = (ink ?? rgb(c.text)).map((v, i) =>
      dim ? Math.round(0.6 * v + 0.4 * under[i]) : v
    );
    const look = [
      `color:rgb(${over})`,
      paper && `background:rgb(${paper})`,
      bold && 'font-weight:700',
    ];
    return `<span class=cell style="${look.filter(Boolean).join(';')}">${cells(text)}</span>`;
  };
  const rows = screen
    .trimEnd()
    .split('\n')
    .map((row) => {
      const parts: { text: string; html: string }[] = [];
      // The footer's last text run can also contain tmux padding. Keep the callout beside the text.
      const line = row.includes('Quota Pilot') ? row.trimEnd() : row;
      for (const part of line.split(/(\x1b\[[\d;]*m)/)) {
        if (part.startsWith('\x1b[')) style(part);
        else if (part) parts.push({ text: part, html: drawn(part) });
      }
      return parts;
    });
  const starting = (words: string) => {
    const at = rows.findIndex((row) =>
      row
        .map((p) => p.text)
        .join('')
        .trim()
        .startsWith(words)
    );
    if (at < 0) throw new Error(`the Codex screen has no line that starts with "${words}"`);
    return at;
  };
  const box = starting('› Ask Codex');
  const footer = starting('Quota Pilot');
  const written = rows[footer].filter((part) => part.text.trim());
  written[0].html = `<span class=read data-name="${WORDS[lang].footer}">${written[0].html}`;
  written.at(-1)!.html += '</span>';
  const lines = (from: number, to: number) =>
    rows
      .slice(from, to)
      .map((row) => `<div class=line>${row.map((part) => part.html).join('')}</div>`)
      .join('');
  return page(
    theme,
    lang,
    'Codex',
    `${lines(box - 1, box + 2)}<div style="height:5px"></div>${lines(footer, rows.length)}`
  );
}
