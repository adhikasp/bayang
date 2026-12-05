import { newSeededContext } from './seed.mjs';
import { chromium, devices } from 'playwright-core';
const EXE = process.env.CHROME_PATH || chromium.executablePath();
const URL = process.env.APP_URL || 'http://127.0.0.1:8791/';

const browser = await chromium.launch({ executablePath: EXE, headless: true, args: ['--no-sandbox'] });
const ctx = await newSeededContext(browser, { ...devices['iPhone 13'] });
const page = await ctx.newPage();
await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#boot .card');
await page.waitForTimeout(700);
await page.screenshot({ path: '/tmp/m-boot.png' });
await page.waitForFunction(() => document.querySelector('#status')?.className === 'ok', { timeout: 240000 });
await page.waitForTimeout(300);

await page.fill('#prompt', 'Write a bash one-liner that prints the 8 largest files under /etc, then run it. Also give a fenced code block of the command and a markdown link to https://example.com.');
await page.click('#send');
await page.waitForFunction(() => ['ready', 'last turn failed'].includes(document.querySelector('#status')?.className + '') || document.querySelector('#status')?.textContent !== 'ready', { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(1500);
// wait for the turn to end
await page.waitForFunction(() => !window.__kelir.busy, { timeout: 420000 });
await page.waitForTimeout(600);

const m = await page.evaluate(() => {
  const main = document.querySelector('#main');
  const f = document.querySelector('footer').getBoundingClientRect();
  const bodies = [...document.querySelectorAll('.msg .body')].map(b => Math.round(b.getBoundingClientRect().width));
  const bad = [...document.querySelectorAll('#main *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).map(e => e.className || e.tagName);
  return { vw: innerWidth, vh: innerHeight, docScrollW: document.documentElement.scrollWidth, footerTop: Math.round(f.top), bodies, overflowing: [...new Set(bad)].slice(0, 5), mainScrollH: main.scrollHeight, mainClientH: main.clientHeight };
});
console.log('AFTER_TURN', JSON.stringify(m));
await page.screenshot({ path: '/tmp/m-chat.png' });
// scroll to top of the turn
await page.evaluate(() => { document.querySelector('#main').scrollTop = 0; });
await page.waitForTimeout(400);
await page.screenshot({ path: '/tmp/m-chat-top.png' });
await browser.close();
