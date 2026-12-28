// TEMPORARY. Draws the HTML files in OUT as PNGs.
import { readdirSync } from 'node:fs';
import { openChrome } from '../../scripts/dev/chrome.ts';
const out = process.env.OUT!;
const chrome = await openChrome(`${process.env.RUNNER_TEMP}/chrome-${Date.now()}`);
try {
  for (const file of readdirSync(out).filter((f) => f.endsWith('.html'))) {
    await chrome.window(1180, 900, 1, 'dark');
    await chrome.open(`file:///${out.replaceAll('\\', '/')}/${file}`);
    const box = await chrome.run(() => {
      const { x, y, width, height } = document.querySelector('pre')!.getBoundingClientRect();
      return { x, y, width, height };
    });
    await Bun.write(`${out}/${file.replace('.html', '.png')}`, await chrome.picture(box));
  }
} finally {
  await chrome.close();
}
