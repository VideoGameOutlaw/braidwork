// Usage: node tests/browser/shots.mjs <url> <out dir>
import { chromium } from 'playwright';

const [url, out] = process.argv.slice(2);
const browser = await chromium.launch();
for (const [name, width, height, scale] of [['hero', 1440, 900, 1], ['mobile', 390, 844, 2]]) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(url);
  await page.waitForTimeout(1500);
  if (name === 'mobile') {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    if (wide > width) throw new Error(`page is ${wide}px wide`);
  }
  await page.screenshot({ path: `${out}/${name}.png` });
  if (errors.length > 0) throw new Error(errors.join('\n'));
  await page.close();
}
await browser.close();
