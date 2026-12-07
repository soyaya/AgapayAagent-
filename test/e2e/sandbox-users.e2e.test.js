// Real people, one browser each: sign up, log in, fund, plan a budget, make a vault, and never see each other's data.
// Runs the app in live mode with simulated (sandbox) settlement, so it needs no chain, database or API keys.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startServer } from '../../server/server.js';

describe('E2E: sandbox users (live mode)', () => {
  let srv; let dir; let browser; let url;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agapay-users-'));
    let n = 0; // a stand-in for the Hedera account creator, so this test needs no network
    const provisioner = { network: 'testnet', create: async () => { n++; return { accountId: `0.0.99900${n}`, evmAddress: '0x' + String(n).repeat(40), privateKeyHex: 'ab'.repeat(32), drip: 1, createdTx: `0.0.1@1.${n}` }; } };
    srv = await startServer({ port: 0, mode: 'live', allowEphemeralKey: true, provisioner, hederaBalance: async () => ({ usdc: 1000000 }), hederaSyncMs: 300, dataDir: dir, log: () => {} });
    url = `http://127.0.0.1:${srv.port}/`;
    browser = await chromium.launch();
  });
  after(async () => { await browser?.close(); await srv?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const open = async () => { const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } }); const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(String(e))); await page.goto(url); return { ctx, page, errors }; };
  const signUp = async (page, name, email) => {
    await page.click('[data-act=authMode][data-id=signup]');
    await page.fill('input[name=name]', name); await page.fill('input[name=email]', email); await page.fill('input[name=password]', 'CorrectHorse99');
    await page.click('[data-form=auth] button'); await page.waitForSelector('[data-act=nav][data-id=budgets]');
  };
  const toast = (page, re) => page.waitForFunction((src) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout: 15000 }).catch(async (e) => { throw new Error(`toast ${re} not seen; toasts=${JSON.stringify(await page.$$eval('.toast', (x) => x.map((t) => t.textContent)))}; ${e.message.split('\n')[0]}`); });

  test('a new person signs up, funds, creates and approves a budget, and makes a vault', async () => {
    const { ctx, page, errors } = await open();
    await signUp(page, 'Amaka Test', 'amaka@example.com');
    // the starter USDC in the person's Hedera account is credited to their workspace automatically
    await page.waitForFunction(async () => { const me = await (await fetch('/api/me')).json(); const j = await (await fetch('/api/view?account=' + me.result.accounts[0].id)).json(); return j.result.balances.find((b) => b.asset === 'USDC')?.operating === 1000000; }, null, { timeout: 30000, polling: 700 });
    await page.click('[data-m=deposit]'); await page.waitForSelector('[data-form=deposit]'); await page.fill('[data-form=deposit] [name=amount]', '500000'); await page.click('.modal button.primary');
    await page.waitForFunction(() => /₦500,000\.00/.test(document.querySelector('.content')?.innerText || ''), null, { timeout: 20000 });
    await page.click('[data-act=nav][data-id=budgets]'); await page.click('[data-m=newBudget]'); await page.waitForSelector('[data-form=newBudget]');
    await page.fill('[name=amount]', '100000'); await page.fill('[name=c0name]', 'Rent'); await page.fill('[name=c0amt]', '40000'); await page.fill('[name=c1name]', 'Stock'); await page.fill('[name=c1amt]', '30000');
    await page.click('.modal button.primary'); await toast(page, /Budget saved/);
    await page.click('[data-act=approveBudget]'); await toast(page, /Budget approved/);
    assert.match(await page.textContent('.content'), /Rent/);
    await page.click('[data-act=nav][data-id=vaults]'); await page.click('[data-m=vault]'); await page.waitForSelector('.modal form');
    await page.fill('[name=name]', 'Emergency fund'); await page.fill('[name=target]', '200000'); await page.fill('[name=targetDate]', '2027-06-30'); await page.click('.modal button.primary');
    await toast(page, /Vault activated/);
    // every person has their own Hedera custody account, with the key protected
    await page.click('[data-act=nav][data-id=hedera]'); await page.waitForFunction(() => /0\.0\.999001/.test(document.querySelector('.content')?.innerText || ''), null, { timeout: 15000 });
    const me = await page.evaluate(async () => JSON.stringify((await (await fetch('/api/me')).json())));
    assert.ok(!/keyEnc|abab/.test(me), 'the private key never appears in /api/me');
    const wrong = await page.evaluate(async () => (await fetch('/api/hedera/export-key', { method: 'POST', headers: { 'content-type': 'application/json', 'x-agapay': '1' }, body: JSON.stringify({ password: 'nope-nope-1' }) })).status);
    assert.equal(wrong, 401);
    await page.click('[data-m=hedExport]'); await page.fill('[data-form=hedExport] [name=password]', 'CorrectHorse99'); await page.click('.modal button.primary');
    await page.waitForFunction((k) => (document.querySelector('.content')?.innerText || '').includes(k), 'ab'.repeat(32), { timeout: 10000 });
    // log out and back in
    await page.click('[data-act=logout]'); await page.waitForSelector('[data-form=auth]');
    await page.fill('input[name=email]', 'amaka@example.com'); await page.fill('input[name=password]', 'CorrectHorse99'); await page.click('[data-form=auth] button'); await page.waitForSelector('[data-act=nav][data-id=budgets]');
    await page.click('[data-act=nav][data-id=budgets]'); assert.match(await page.textContent('.content'), /Rent/, 'the budget is still there after signing in again');
    assert.deepEqual(errors, []); await ctx.close();
  });

  test('a wrong password is refused, and a second person cannot see or open the first person\'s data', async () => {
    const bad = await open();
    await bad.page.fill('input[name=email]', 'amaka@example.com'); await bad.page.fill('input[name=password]', 'WrongPassword1'); await bad.page.click('[data-form=auth] button');
    await bad.page.waitForFunction(() => /incorrect/i.test(document.body.innerText), null, { timeout: 15000 });
    assert.equal(await bad.page.locator('[data-act=nav][data-id=budgets]').count(), 0, 'not signed in'); await bad.ctx.close();

    const a = await open(); await a.page.fill('input[name=email]', 'amaka@example.com'); await a.page.fill('input[name=password]', 'CorrectHorse99'); await a.page.click('[data-form=auth] button'); await a.page.waitForSelector('[data-act=nav][data-id=budgets]');
    const aAccount = await a.page.evaluate(async () => (await (await fetch('/api/me')).json()).result.accounts[0].id); await a.ctx.close();

    const b = await open(); await signUp(b.page, 'Bola Two', 'bola@example.com');
    await b.page.click('[data-act=nav][data-id=hedera]'); await b.page.waitForFunction(() => /0\.0\.999002/.test(document.querySelector('.content')?.innerText || ''), null, { timeout: 15000 }); // her own, different account
    await b.page.click('[data-act=nav][data-id=budgets]'); assert.doesNotMatch(await b.page.textContent('.content'), /Rent/);
    const r = await b.page.evaluate(async (id) => { const x = await fetch('/api/view?account=' + id); return { status: x.status, body: await x.json() }; }, aAccount);
    assert.equal(r.status, 403); assert.equal(r.body.error.code, 'FORBIDDEN');
    await b.ctx.close();
  });
});
