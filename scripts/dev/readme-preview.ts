// Draws both READMEs on this machine as GitHub shows them: GitHub-flavoured Markdown, the markup GitHub
// keeps, alerts, heading anchors and github-markdown-css, in GitHub's column on a wide window and on a
// phone, light and dark. Nothing is sent anywhere: Chrome can reach this machine only, and a picture from
// another site, such as a badge, is a grey label. Code has no syntax colours and an alert no icon.
//
//   bun scripts/dev/readme-preview.ts [folder]     (a new temporary folder by default)
//
// It fails when a picture is missing, GitHub would drop some markup, or a page is wider than its window.
// Needs Chrome and `bun install` done in ui/.
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { marked } from '../../ui/node_modules/marked';
import { openChrome, type Theme } from './chrome.ts';

const ROOT = resolve(import.meta.dir, '../..');
const TO = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(`${tmpdir()}/readme-preview-`);
const CSS = readFileSync(`${ROOT}/ui/node_modules/github-markdown-css/github-markdown.css`, 'utf8');
/** The tags and attributes GitHub keeps in a README (html-pipeline's allowlist). */
const TAGS =
  'h1 h2 h3 h4 h5 h6 br b i strong em a pre code img tt div ins del sup sub p picture ol ul table thead tbody tfoot blockquote dl dt dd kbd q samp var hr ruby rt rp li tr td th s strike summary details caption figure figcaption abbr bdo cite dfn mark small source span time wbr input';
const ATTRIBUTES =
  'abbr accept accept-charset accesskey action align alt aria-describedby aria-hidden aria-label aria-labelledby axis border char charoff charset checked clear cols colspan color compact coords datetime describedby dir disabled enctype for frame headers height hreflang hspace id ismap itemprop itemscope itemtype label labelledby lang maxlength media method multiple name nohref noshade nowrap open progress prompt readonly rel rev role rows rowspan rules scope selected shape size span start summary tabindex title type usemap valign value vspace width href src longdesc srcset';

const page = (lang: string, title: string, body: string) => `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>${CSS}</style><style>:root{color-scheme:light dark}body{margin:0;background:light-dark(#ffffff,#0d1117)}
.markdown-body{box-sizing:border-box;width:902px;max-width:100%;margin:0 auto;padding:32px}
@media(max-width:767px){.markdown-body{padding:16px}}</style></head>
<body><article class="markdown-body">${body}</article></body></html>`;

/** Runs in the page: does to the parsed Markdown what GitHub does, and returns what it had to drop. */
function asGitHub(root: string, tags: string[], attributes: string[]) {
  const article = document.querySelector('article')!;
  const dropped: string[] = [];
  for (const element of article.querySelectorAll('*')) {
    const tag = element.localName;
    if (!tags.includes(tag)) {
      dropped.push(`<${tag}>`);
      element.replaceWith(...element.childNodes);
      continue;
    }
    for (const { name } of [...element.attributes]) {
      if (attributes.includes(name) || (name === 'class' && ['code', 'li', 'input'].includes(tag)))
        continue;
      dropped.push(`${name} on <${tag}>`);
      element.removeAttribute(name);
    }
  }
  for (const quote of article.querySelectorAll('blockquote')) {
    const first = quote.querySelector('p')?.firstChild;
    const kind = first?.nodeValue?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/);
    if (!kind) continue;
    first!.nodeValue = first!.nodeValue!.slice(kind[0].length);
    const name = kind[1].toLowerCase();
    const alert = document.createElement('div');
    alert.className = `markdown-alert markdown-alert-${name}`;
    alert.innerHTML = `<p class="markdown-alert-title">${name[0].toUpperCase()}${name.slice(1)}</p>`;
    alert.append(...quote.childNodes);
    quote.replaceWith(alert);
  }
  const seen = new Map<string, number>();
  for (const heading of article.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const text = heading.textContent!.trim().toLowerCase();
    const slug = text.replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, '').replaceAll(' ', '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    if (slug) heading.id = n ? `${slug}-${n}` : slug;
  }
  const here = (path: string) =>
    /^([a-z]+:|#|\/\/)/i.test(path) ? path : `file://${root}/${path}`;
  for (const link of article.querySelectorAll('a[href]'))
    link.setAttribute('href', here(link.getAttribute('href')!));
  for (const source of article.querySelectorAll('source'))
    source.srcset = here(source.getAttribute('srcset')!);
  for (const image of article.querySelectorAll('img')) {
    const src = image.getAttribute('src')!;
    if (!/^(https?:)?\/\//.test(src)) {
      image.src = here(src);
      continue;
    }
    const wide = image.alt.match(/[\u2e80-\uffef]/g)?.length ?? 0;
    const width = Math.round((image.alt.length - wide) * 6.8 + wide * 11 + 12);
    const label = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20"><rect width="${width}" height="20" rx="3" fill="#6e7781"/><text x="${width / 2}" y="14" fill="#fff" font-family="Verdana,sans-serif" font-size="11" text-anchor="middle">${image.alt.replace(/[<&]/g, ' ')}</text></svg>`;
    image.src = `data:image/svg+xml,${encodeURIComponent(label)}`;
  }
  return { dropped, html: document.documentElement.outerHTML };
}

/** Runs in the page: its height, what is wider than the window, and the pictures that did not load. */
async function measure() {
  await document.fonts.ready;
  const images = [...document.images];
  await Promise.all(images.map((image) => image.decode().catch(() => {})));
  return {
    height: Math.ceil(document.documentElement.getBoundingClientRect().height),
    over: document.documentElement.scrollWidth - innerWidth,
    missing: images.filter((image) => !image.naturalWidth).map((image) => image.currentSrc),
  };
}

mkdirSync(TO, { recursive: true });
const problems = new Set<string>();
const chrome = await openChrome(mkdtempSync(`${tmpdir()}/readme-chrome-`));
try {
  for (const [name, lang] of [
    ['README', 'en'],
    ['README.zh-TW', 'zh-TW'],
  ]) {
    const file = `${TO}/${name}.html`;
    const markdown = readFileSync(`${ROOT}/${name}.md`, 'utf8');
    await Bun.write(
      file,
      page(lang, `${name}.md`, marked.parse(markdown, { async: false, gfm: true }))
    );
    await chrome.open(`file://${file}`);
    const { dropped, html } = await chrome.run(
      asGitHub,
      ROOT,
      TAGS.split(' '),
      ATTRIBUTES.split(' ')
    );
    for (const markup of dropped) problems.add(`${name}.md: GitHub drops ${markup}`);
    await Bun.write(file, `<!doctype html>\n${html}`);
    for (const width of [1280, 390])
      for (const theme of ['light', 'dark'] as Theme[]) {
        await chrome.window(width, 900, 1, theme);
        await chrome.open(`file://${file}`);
        const { height, over, missing } = await chrome.run(measure);
        for (const source of missing) problems.add(`${name}.md: no picture at ${source}`);
        if (over > 0) problems.add(`${name}.md is ${over} px wider than a window of ${width} px`);
        // Chrome draws no picture taller than 16,384 px.
        await chrome.window(width, height, width === 390 && height <= 8192 ? 2 : 1, theme);
        const png = await chrome.picture({ x: 0, y: 0, width, height });
        await Bun.write(`${TO}/${name}-${width}-${theme}.png`, png);
        console.log(`${TO}/${name}-${width}-${theme}.png  ${width} × ${height}`);
      }
    console.log(file);
  }
} finally {
  await chrome.close();
}
for (const problem of problems) console.error(problem);
process.exit(problems.size ? 1 : 0);
