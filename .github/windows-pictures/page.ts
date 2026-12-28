// TEMPORARY. Pictures of the page at PAGE_URL with the management key PAGE_KEY, into OUT.
import { existsSync, mkdirSync } from 'node:fs';
import { openChrome } from '../../scripts/dev/chrome.ts';
const out = process.env.OUT!;
mkdirSync(out, { recursive: true });
const chrome = await openChrome(`${process.env.RUNNER_TEMP}/chrome-${Date.now()}`);
try {
  for (const [lang, theme] of [['en', 'light'], ['zh-TW', 'dark']] as const)
    for (const view of ['ledger', 'usage', 'forecast', 'settings', 'help']) {
      await chrome.window(1180, 900, 1, theme);
      await chrome.open(process.env.PAGE_URL!);
      await chrome.run((view, language, theme, key) => {
        localStorage.clear();
        localStorage.setItem('quota-pilot.uiState', JSON.stringify({ view, tab: 'all' }));
        localStorage.setItem('cli-proxy-language', JSON.stringify({ state: { language } }));
        localStorage.setItem('cli-proxy-theme', JSON.stringify({ state: { theme } }));
        sessionStorage.setItem('quota-pilot.managementKey', key);
      }, view === 'help' ? 'settings' : view, lang, theme, process.env.PAGE_KEY!);
      await chrome.open(process.env.PAGE_URL!);
      await Bun.sleep(4000);
      if (view === 'help') {
        await chrome.run(() => {
          (document.querySelector('[aria-haspopup=dialog][class*=help]') as HTMLElement)?.click();
        });
        await Bun.sleep(800);
        await chrome.run(() => {
          const tools = [...document.querySelectorAll('details')];
          if (tools[1]) tools[1].open = true;
          tools[1]?.scrollIntoView();
        });
        await Bun.sleep(800);
      }
      const words = await chrome.run(() => document.body.innerText);
      await Bun.write(`${out}/${process.env.NAME}-${view}-${lang}.txt`, words);
      const png = await chrome.picture({ x: 0, y: 0, width: 1180, height: 900 });
      await Bun.write(`${out}/${process.env.NAME}-${view}-${lang}.png`, png);
      console.log(view, lang, words.length);
    }
} finally {
  await chrome.close();
}
