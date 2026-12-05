import { newSeededContext } from './seed.mjs';
import { chromium, devices } from 'playwright-core';
const EXE = process.env.CHROME_PATH || chromium.executablePath();
const URL = process.env.APP_URL || 'http://127.0.0.1:8791/';
const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox'] });

// desktop sanity
{
  const page = await (await newSeededContext(browser, { viewport: { width: 1440, height: 900 } })).newPage();
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#status')?.className === 'ok', { timeout: 240000 });
  const d = await page.evaluate(() => {
    const h = document.querySelector('header').getBoundingClientRect();
    const f = document.querySelector('footer').getBoundingClientRect();
    return { headerH: Math.round(h.height), footerBottom: Math.round(f.bottom), vh: innerHeight, scrollW: document.documentElement.scrollWidth };
  });
  console.log('DESKTOP', JSON.stringify(d));
  await page.screenshot({ path: '/tmp/d-first.png' });
  await page.close();
}

// phone: simulate the on-screen keyboard by shrinking the visual viewport
{
  const ctx = await newSeededContext(browser, { ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#status')?.className === 'ok', { timeout: 240000 });
  await page.fill('#prompt', 'hello from the phone keyboard');
  await page.evaluate(() => document.querySelector('#prompt').focus());
  await page.setViewportSize({ width: 390, height: 340 });
  await page.waitForTimeout(500);
  const k = await page.evaluate(() => {
    const f = document.querySelector('footer').getBoundingClientRect();
    const t = document.querySelector('#prompt').getBoundingClientRect();
    return { vh: innerHeight, appH: getComputedStyle(document.documentElement).getPropertyValue('--app-h').trim(), footer: [Math.round(f.top), Math.round(f.bottom)], textarea: [Math.round(t.top), Math.round(t.bottom)], visible: f.bottom <= innerHeight + 1 };
  });
  console.log('KEYBOARD', JSON.stringify(k));
  await page.screenshot({ path: '/tmp/m-keyboard.png' });
  await ctx.close();
}
await browser.close();
