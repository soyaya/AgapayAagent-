// End-to-end tests: real Chromium driving the real UI against a real server (and the standalone build).
// Requires devDependency playwright-core and a Chromium (PLAYWRIGHT_BROWSERS_PATH or `npx playwright-core install chromium`).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from '../../server/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, 'test-results');

async function openApp(browser, url, viewport = { width: 1440, height: 950 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_CONNECTION_REFUSED|Failed to fetch/.test(m.text())) errors.push(`console: ${m.text()}`); });
  await page.goto(url);
  await page.waitForSelector('.stat.hero', { timeout: 15000 });
  return { ctx, page, errors };
}
const nav = (page, id) => page.click(`[data-act=nav][data-id=${id}]`);
const toastText = async (page, re) => { await page.waitForFunction((src) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(src).test(t.textContent)), re.source, { timeout: 8000 }); };
const shot = (page, name) => { fs.mkdirSync(SHOTS, { recursive: true }); return page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); };

describe('E2E: server mode', () => {
  let srv; let dir; let browser; let url;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agapay-e2e-'));
    srv = await startServer({ port: 0, dataDir: dir, log: () => {} });
    url = `http://127.0.0.1:${srv.port}/`;
    browser = await chromium.launch();
  });
  after(async () => { await browser?.close(); await srv?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('every workspace renders without errors', async () => {
    const { ctx, page, errors } = await openApp(browser, url);
    for (const id of ['dashboard', 'vaults', 'budgets', 'payments', 'obligations', 'treasury', 'approvals', 'agents', 'ledger', 'exceptions', 'settings']) {
      await nav(page, id);
      await page.waitForSelector('.content h1');
      assert.ok((await page.textContent('.content')).length > 100, id);
    }
    await nav(page, 'dashboard'); await shot(page, 'dashboard');
    assert.deepEqual(errors, []); await ctx.close();
  });

  test('happy: add funds → pending → settled and reflected on the dashboard', async () => {
    const { ctx, page, errors } = await openApp(browser, url);
    const total = async () => page.textContent('.stat.hero .value');
    const before0 = await total();
    await page.click('[data-act=modal][data-m=deposit]');
    await page.fill('#mf [name=amount]', '250000');
    await page.click('[data-act=submitModal]');
    await toastText(page, /Deposit submitted/);
    await toastText(page, /Settlement confirmed/);
    await page.waitForFunction((b) => document.querySelector('.stat.hero .value').textContent !== b, before0);
    assert.notEqual(await total(), before0);
    assert.deepEqual(errors, []); await ctx.close();
  });

  test('sad: empty / malformed amounts keep the modal open with a clear error', async () => {
    const { ctx, page } = await openApp(browser, url);
    await page.click('[data-act=modal][data-m=pay]');
    await page.click('[data-act=submitModal]');
    assert.equal(await page.$eval('#mf [name=amount]', (el) => el.validity.valueMissing), true, 'browser blocks an empty required amount');
    assert.equal(await page.$$eval('.toast', (ts) => ts.filter((x) => /Rejected/.test(x.textContent)).length), 0, 'no transaction was attempted');
    await page.fill('#mf [name=amount]', '12.345');
    await page.click('[data-act=submitModal]');
    await toastText(page, /decimal places/);
    assert.ok(await page.isVisible('.modal'));
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('.modal'), false, 'Escape closes the modal');
    await ctx.close();
  });

  test('sad: locked vault withdrawal is refused with the golden-rule message', async () => {
    const { ctx, page } = await openApp(browser, url);
    await nav(page, 'vaults');
    await page.click('.vault:has-text("Emergency fund") [data-act=withdrawVault]');
    await page.fill('#mf [name=amount]', '1000');
    await page.click('[data-act=submitModal]');
    await toastText(page, /No user, agent or administrator can override/);
    await ctx.close();
  });

  test('happy: approve the pending supplier payment; history records the approver', async () => {
    const { ctx, page } = await openApp(browser, url);
    await nav(page, 'approvals');
    await page.click('[data-act=approve]');
    await toastText(page, /Approved/);
    await page.waitForSelector('text=Nothing pending');
    assert.match(await page.textContent('.content'), /approved[\s\S]*Ada Okafor/);
    await ctx.close();
  });

  test('happy: create a vault and record a critical obligation through the forms', async () => {
    const { ctx, page } = await openApp(browser, url);
    await nav(page, 'vaults');
    await page.click('[data-act=modal][data-m=vault]');
    await page.fill('#mf [name=name]', 'Generator fund');
    await page.fill('#mf [name=target]', '750000');
    await page.fill('#mf [name=targetDate]', '2027-04-01');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('.vault:has-text("Generator fund")');
    await nav(page, 'obligations');
    await page.click('[data-act=modal][data-m=obligation]');
    await page.fill('#mf [name=name]', 'Diesel for trucks');
    await page.fill('#mf [name=amount]', '90000');
    await page.check('#mf [name=critical]');
    assert.ok(await page.isChecked('#mf [name=critical]'), 'checkboxes inside modals work');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('tr:has-text("Diesel for trucks") .pill:has-text("critical")');
    await ctx.close();
  });

  test('happy: failed payment → open transaction → retry safely → settled', async () => {
    const { ctx, page } = await openApp(browser, url);
    await nav(page, 'obligations');
    await page.click('tr:has-text("Aba Packaging") [data-act=payTo]');
    await page.fill('#mf [name=amount]', '5000');
    await page.click('[data-act=submitModal]');
    await toastText(page, /Payment failed|timeout/i);
    await nav(page, 'payments');
    await page.click('tr.click:has-text("Aba Packaging"):has-text("failed")');
    await page.click('[data-act=retry]');
    await toastText(page, /Retry submitted/);
    await page.click('.modal [data-act=closeModal]');
    await page.click('[data-act=settle]');
    await page.waitForSelector('tr.click:has-text("Aba Packaging"):has-text("settled")');
    await ctx.close();
  });

  test('double-clicking "Send payment" creates exactly one transaction', async () => {
    const { ctx, page } = await openApp(browser, url);
    await nav(page, 'payments');
    const count = async () => (await page.$$('tbody tr.click')).length;
    const n0 = await count();
    await page.click('[data-act=modal][data-m=pay]');
    await page.selectOption('#mf [name=recipientId]', { label: 'Eko Beverages Co · Access Bank' });
    await page.fill('#mf [name=amount]', '1234');
    await page.dblclick('[data-act=submitModal]');
    await page.waitForSelector('.modal', { state: 'detached' });
    await page.waitForTimeout(300);
    assert.equal(await count(), n0 + 1);
    await ctx.close();
  });

  test('AI chat answers with record links and confirmed payments go through controls', async () => {
    const { ctx, page } = await openApp(browser, url);
    await page.fill('.chat-in input', 'What payments are due this week?');
    await page.press('.chat-in input', 'Enter');
    await page.waitForSelector('.msg.ai >> nth=1');
    assert.ok(await page.$('.msg.ai .links button'));
    await page.fill('.chat-in input', 'Pay Eko Beverages 20k');
    await page.press('.chat-in input', 'Enter');
    await page.click('[data-act=confirmProp]');
    await page.waitForFunction(() => /settled|pending|approval/i.test([...document.querySelectorAll('.msg.ai')].at(-1).textContent));
    await ctx.close();
  });

  test('AI memory: "remember that…" is confirmed, recalled, corrected and deleted from Settings', async () => {
    const { ctx, page } = await openApp(browser, url);
    await page.fill('.chat-in input', 'Remember that Lagos Flour Mills gives 2% off within 7 days');
    await page.press('.chat-in input', 'Enter');
    await page.click('[data-act=confirmProp]');
    await page.fill('.chat-in input', 'What do you know about my business?');
    await page.press('.chat-in input', 'Enter');
    await page.waitForFunction(() => /2% off/.test([...document.querySelectorAll('.msg.ai')].at(-1).textContent));
    await page.click('[data-act=nav][data-id=settings]');
    await page.waitForSelector('#memory >> text=Lagos Flour Mills gives 2% off');
    await page.click('#memory [data-act=memEdit] >> nth=0');
    await page.fill('#mf textarea[name=content]', 'Lagos Flour Mills gives 3% off within 7 days');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('#memory >> text=edited 1×');
    await page.click('#memory [data-act=memDel] >> nth=0');
    await page.waitForFunction(() => !/3% off/.test(document.querySelector('#memory').textContent));
    await ctx.close();
  });

  test('roles: accountant sees no payment buttons and read-only limits; procurement payments need approval', async () => {
    const { ctx, page } = await openApp(browser, url);
    await page.selectOption('[data-change=user]', { label: 'Chidi Eze' });
    await page.waitForSelector('.pill.brand:has-text("accountant")');
    assert.equal(await page.$('[data-act=modal][data-m=pay]'), null);
    await nav(page, 'settings');
    assert.ok(await page.isDisabled('[name="approvalThreshold.NGN"]'));
    await page.selectOption('[data-change=user]', { label: 'Bisi Adeyemi' });
    await page.waitForSelector('.pill.brand:has-text("procurement")');
    await nav(page, 'payments');
    await page.click('[data-act=modal][data-m=pay]');
    await page.fill('#mf [name=amount]', '1000');
    await page.click('[data-act=submitModal]');
    await toastText(page, /Sent for approval/);
    await ctx.close();
  });

  test('security: hostile names render as text (no script execution)', async () => {
    const { ctx, page } = await openApp(browser, url);
    await nav(page, 'obligations');
    await page.click('[data-act=modal][data-m=recipient]');
    await page.fill('#mf [name=name]', '<img src=x onerror="window.__xss=1">Evil Ltd');
    await page.fill('#mf [name=accountNumber]', '0123456789');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('td:has-text("Evil Ltd")');
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(await page.$('td img'), null);
    await ctx.close();
  });

  test('time travel runs schedules and agents', async () => {
    const { ctx, page } = await openApp(browser, url);
    const day0 = await page.textContent('.clock b');
    await page.click('[data-act=tick][data-days="7"]');
    await toastText(page, /Advanced to/);
    assert.notEqual(await page.textContent('.clock b'), day0);
    await ctx.close();
  });

  test('mobile (390px): no horizontal overflow, navigation usable', async () => {
    const { ctx, page, errors } = await openApp(browser, url, { width: 390, height: 844 });
    for (const id of ['dashboard', 'vaults', 'payments', 'approvals']) {
      await nav(page, id);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${id} overflows by ${overflow}px`);
    }
    await nav(page, 'dashboard'); await shot(page, 'mobile-dashboard');
    assert.deepEqual(errors, []); await ctx.close();
  });

  test('resilience: server goes away → friendly error, nothing breaks', async () => {
    const { ctx, page } = await openApp(browser, url);
    await srv.close();
    await page.click('[data-act=tick][data-days="1"]');
    await toastText(page, /Network error/);
    assert.ok(await page.isVisible('.stat.hero'));
    srv = await startServer({ port: srv.port, dataDir: dir, log: () => {} }); // restore for after()
    await ctx.close();
  });
});

describe('E2E: standalone build (no server)', () => {
  let browser; let file;
  before(async () => {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-standalone.js')], { stdio: 'pipe' });
    file = pathToFileURL(path.join(ROOT, 'dist/agapay-standalone.html')).href;
    browser = await chromium.launch();
  });
  after(async () => { await browser?.close(); });

  test('boots in demo mode, runs the engine in-browser, and survives a reload', async () => {
    const { ctx, page, errors } = await openApp(browser, file);
    assert.match(await page.textContent('.banner'), /running in your browser/);
    await nav(page, 'approvals');
    await page.click('[data-act=approve]');
    await toastText(page, /Approved/);
    await page.reload(); await page.waitForSelector('.stat.hero');
    await nav(page, 'approvals');
    await page.waitForSelector('text=Nothing pending');
    await nav(page, 'settings');
    await page.click('[data-act=reset]');
    await toastText(page, /reset/i);
    await nav(page, 'approvals');
    await page.waitForSelector('[data-act=approve]');
    assert.deepEqual(errors, []); await ctx.close();
  });
  test('minified build reports domain errors with their real codes (no constructor-name checks)', async () => {
    const { ctx, page } = await openApp(browser, file);
    await page.click('[data-act=modal][data-m=pay]');
    await page.fill('#mf [name=amount]', '999999999999');
    await page.click('[data-act=submitModal]');
    await toastText(page, /Rejected|limit|available/);
    await ctx.close();
  });
});
