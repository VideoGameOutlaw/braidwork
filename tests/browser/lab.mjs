// Drives the built lab in Chromium. Usage: npm run build && npm run test:browser
import assert from 'node:assert/strict';
import { preview } from 'vite';
import { chromium } from 'playwright';

const server = await preview({ preview: { port: 4391, strictPort: true }, logLevel: 'error' });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto('http://localhost:4391/');
const surface = (i) => page.locator('.surface').nth(i);
const text = (i) => page.evaluate((k) => window.lab.net.stations[k].doc.text(), i);
const dom = (i) => surface(i).evaluate((e) => e.textContent);
const agree = () => page.waitForFunction(() => window.lab.net.converged, null, { timeout: 60000 });
const ok = (name) => console.log(`ok - ${name}`);

async function blank() {
  await surface(0).click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await agree();
  assert.equal(await text(3), '');
}

await blank();
await page.keyboard.type('Hello weaver');
await page.keyboard.press('Enter');
await page.keyboard.type('two');
assert.equal(await text(0), 'Hello weaver\ntwo');
assert.equal(await dom(0), 'Hello weaver\ntwo');
await agree();
assert.equal(await text(2), 'Hello weaver\ntwo');
ok('typing, Enter and delivery');

await page.keyboard.press('Shift+ArrowLeft');
await page.keyboard.press('Shift+ArrowLeft');
await page.keyboard.type('en');
assert.equal(await text(0), 'Hello weaver\nten');
await page.keyboard.press('Alt+Backspace');
assert.equal(await text(0), 'Hello weaver\n');
await page.keyboard.type('x');
assert.equal(await text(0), 'Hello weaver\nx');
ok('selection replace, word delete, caret on an empty last line');

await page.keyboard.insertText('\u{1F9F5}');
await page.keyboard.press('Backspace');
assert.equal(await text(0), 'Hello weaver\nx');
ok('an emoji is deleted whole');

await page.evaluate(() => {
  const dt = new DataTransfer();
  dt.setData('text/plain', ' pasted\r\nlines');
  document.activeElement.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertFromPaste', dataTransfer: dt, bubbles: true, cancelable: true }));
});
assert.equal(await text(0), 'Hello weaver\nx pasted\nlines');
ok('paste');

const cdp = await page.context().newCDPSession(page);
await agree();
await page.waitForTimeout(300);
await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
await page.evaluate(() => window.lab.net.stations[1].doc.insert(0, 'REMOTE '));
await page.waitForTimeout(1200);
await cdp.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
await cdp.send('Input.insertText', { text: '日本' });
await agree();
assert.equal(await text(0), 'REMOTE Hello weaver\nx pasted\nlines日本');
await page.waitForTimeout(200);
assert.equal(await dom(0), await text(0));
ok('IME composition survives a remote edit');

await page.keyboard.type('!');
assert.ok((await text(0)).endsWith('日本!'));
await page.evaluate(() => window.lab.net.stations[2].doc.insert(0, '>> '));
await agree();
await page.waitForTimeout(200);
await page.keyboard.type('?');
assert.ok((await text(0)).endsWith('日本!?'));
ok('the caret keeps its place under remote edits');

await page.keyboard.press('ControlOrMeta+A');
await page.keyboard.press('ControlOrMeta+B');
await agree();
assert.equal(await page.evaluate(() => window.lab.net.stations[3].doc.attrsAt(0).bold), 'on');
await page.keyboard.press('ControlOrMeta+Z');
await agree();
assert.equal(await page.evaluate(() => window.lab.net.stations[3].doc.attrsAt(0).bold), undefined);
ok('bold and undo from the keyboard');

await page.keyboard.press('ControlOrMeta+A');
await page.keyboard.type('the cat');
await agree();
for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
await page.waitForTimeout(200);
await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
await page.waitForTimeout(200);
await page.keyboard.type('-');
assert.equal(await text(0), 'the- cat');
await page.keyboard.press('Backspace');
ok('a cancelled composition leaves the caret in place');

await page.keyboard.press('ControlOrMeta+B');
await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
await cdp.send('Input.insertText', { text: '日' });
await page.waitForTimeout(200);
assert.equal(await text(0), 'the日 cat');
assert.equal(await page.evaluate(() => window.lab.net.stations[0].doc.attrsAt(3).bold), 'on');
assert.equal(await page.evaluate(() => window.lab.net.stations[0].doc.attrsAt(4).bold), undefined);
ok('composed text takes the pending format');

await page.keyboard.press('ArrowRight');
for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
await agree();
await page.waitForTimeout(200);
await page.evaluate(() => window.lab.net.stations[1].doc.insert(5, 'big '));
await agree();
await page.waitForTimeout(300);
await page.keyboard.press('Backspace');
assert.equal(await text(0), 'the日 big ');
ok('a selection does not swallow text that arrives before it');

await page.click('#split');
await surface(0).click();
await page.keyboard.press('ControlOrMeta+ArrowUp');
await page.keyboard.type('L');
await surface(3).click();
await page.keyboard.type('R');
await page.waitForTimeout(2500);
assert.equal(await page.evaluate(() => window.lab.net.converged), false);
assert.equal(await page.textContent('#agree'), 'The copies differ');
await page.click('#heal');
await agree();
ok('partition and heal');

await page.evaluate(() => { const l = document.querySelector('#loss'); l.value = '60'; l.dispatchEvent(new Event('input')); });
await surface(1).click();
await page.keyboard.type('lossy link');
await agree();
await page.evaluate(() => { const l = document.querySelector('#loss'); l.value = '0'; l.dispatchEvent(new Event('input')); });
ok('60% loss still converges');

const box = await page.locator('#braid').boundingBox();
await page.mouse.click(box.x + 400, box.y + 100);
await page.waitForTimeout(200);
assert.match(await page.textContent('#cloth-title'), /^The cloth after \d+ of \d+ passes$/);
await page.locator('#scrub').fill('1');
await page.waitForTimeout(200);
assert.equal(await page.textContent('#cloth'), 'Notes for the spring blanket\n');
await page.click('#live');
await page.waitForTimeout(200);
assert.equal(await page.textContent('#cloth'), await text(0));
ok('scrubbing through history');

const expected = {
  interleave: (t) => [' blue silk', ' red wool', ' gold linen', ' brown hemp'].every((s) => t.includes(s)),
  bold: (t) => t === 'Wash the finished cloth in cold water.',
  delete: (t) => t === 'Cut weft  today.',
  undo: (t) => t === 'Dye the red yarn.',
};
for (const [id, good] of Object.entries(expected)) {
  await page.evaluate((d) => window.lab.start(d), id);
  await agree();
  const t = await text(0);
  assert.ok(good(t), `${id}: ${t}`);
  ok(`demo ${id}: ${t}`);
}

await page.evaluate(() => window.lab.net.stations.forEach((s) => s.undo.clear()));
await page.waitForTimeout(2500);
await page.click('#gc');
await page.waitForTimeout(300);
assert.match(await page.textContent('#caption'), /Collected \d+ tombstones on 4 of 4 peers/);
await surface(0).click();
await page.keyboard.type('z');
await agree();
ok('collection, then more typing');

assert.deepEqual(errors, []);
await browser.close();
await server.close();
