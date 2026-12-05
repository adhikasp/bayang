import { newSeededContext } from './seed.mjs';
import { chromium, devices } from 'playwright-core';
const EXE = process.env.CHROME_PATH || chromium.executablePath();
const URL = process.env.APP_URL || 'http://127.0.0.1:8791/';
const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox'] });

for (const [label, opts] of [['iphone13', devices['iPhone 13']], ['narrow320', { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]]) {
  const ctx = await newSeededContext(browser, { ...opts });
  const page = await ctx.newPage();
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#status')?.className === 'ok', { timeout: 240000 });
  await page.fill('#prompt', 'run `uname -a` and `nproc`, then say done in one line');
  await page.click('#send');
  await page.waitForTimeout(2500);
  const s = await page.evaluate(() => {
    const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return [Math.round(b.left), Math.round(b.right), Math.round(b.width)]; };
    return { vw: innerWidth, scrollW: document.documentElement.scrollWidth, send: r('#send'), stop: r('#stop'), prompt: r('#prompt'), footerBottom: Math.round(document.querySelector('footer').getBoundingClientRect().bottom) };
  });
  console.log('RUNNING', label, JSON.stringify(s));
  await page.screenshot({ path: `/tmp/m-running-${label}.png` });
  await page.waitForFunction(() => !window.__kelir.busy, { timeout: 300000 });
  await page.waitForTimeout(400);
  const done = await page.evaluate(() => {
    const main = document.querySelector('#main');
    return { scrollW: document.documentElement.scrollWidth, vw: innerWidth, overflowRight: [...document.querySelectorAll('#main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).length, atBottom: Math.round(main.scrollHeight - main.scrollTop - main.clientHeight) };
  });
  console.log('DONE', label, JSON.stringify(done));
  await page.screenshot({ path: `/tmp/m-done-${label}.png` });
  await ctx.close();
}
await browser.close();
