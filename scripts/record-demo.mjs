#!/usr/bin/env node
// Drives the RUNNING testnet app through the demo flow and records it: one video plus a numbered screenshot per step.
//   node scripts/record-demo.mjs [http://127.0.0.1:3000]      output: recordings/<timestamp>/
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const URL_ = process.argv[2] || 'http://127.0.0.1:3000';
const out = path.join('recordings', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(out, { recursive: true });
const log = [];
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: out, size: { width: 1440, height: 900 } } });
const page = await ctx.newPage();
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
let n = 0;
const caption = (t) => page.evaluate((txt) => {
  let el = document.getElementById('demo-cap');
  if (!el) { el = document.createElement('div'); el.id = 'demo-cap'; el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#0b1f3a;color:#fff;font:600 18px system-ui;padding:12px 20px;text-align:center'; document.body.appendChild(el); }
  el.textContent = txt;
}, t).catch(() => {});
async function step(title, fn, hold = 2500) {
  n++; const id = String(n).padStart(2, '0');
  await caption(`${n}. ${title}`);
  let status = 'ok'; let note = '';
  try { await fn(); } catch (e) { status = 'FAILED'; note = e.message.split('\n')[0]; }
  await page.waitForTimeout(hold);
  await page.screenshot({ path: path.join(out, `${id}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}.png`) });
  log.push(`${status === 'ok' ? '✔' : '✖'} ${id} ${title}${note ? ' — ' + note : ''}`); console.log(log.at(-1));
}
const closeModal = async () => { await page.waitForTimeout(800); const c = page.locator('.modal button:has-text("Cancel")'); if (await c.count()) await c.first().click(); await page.waitForTimeout(500); };
const nav = (id) => page.click(`[data-act=nav][data-id=${id}]`);

await page.goto(URL_);
await step('Open the app and choose the Hedera Treasury account', async () => {
  await page.waitForSelector('.stat'); await page.selectOption('[data-change=account]', { label: 'Hedera Treasury' }); await page.waitForSelector('text=Autonomous treasury');
});
await step('Dashboard: total, available, protected and deployed funds', async () => { await page.waitForSelector('text=Protected funds'); });
await step('Treasury: eligible surplus, obligations and 90-day forecast', async () => { await nav('treasury'); await page.click('[data-act=agHorizon][data-h="90"]'); await page.waitForSelector('svg'); }, 4000);
await step('Opportunities: live Bonzo and SaucerSwap data', async () => { await nav('opportunities'); }, 4000);
await step('AI Agent: vault, agent key, owner and the signed mandate', async () => { await nav('agent'); }, 4000);
await step('Run a review now: the agent decides inside the mandate', async () => {
  const done = page.waitForResponse((r) => /\/api\/agent\/run/.test(r.url()), { timeout: 180000 }); await page.click('[data-act=agRun]'); await done; await page.waitForTimeout(3000);
}, 4000);
await step('Ask for an over-limit action: refused by the control layer', async () => {
  await page.selectOption('[data-form=agRequest] [name=action]', 'supply');
  await page.selectOption('[data-form=agRequest] [name=token]', 'USDC');
  await page.fill('[data-form=agRequest] [name=amount]', '50000');
  await page.uncheck('[data-form=agRequest] [name=force]').catch(() => {});
  await page.click('[data-form=agRequest] button.primary'); await page.waitForSelector('.modal', { timeout: 90000 }); await page.waitForTimeout(2500);
}, 5000);
await closeModal();
await step('Force it on-chain anyway: the vault contract reverts it', async () => {
  await page.check('[data-form=agRequest] [name=force]');
  await page.selectOption('[data-form=agRequest] [name=action]', 'swap');
  await page.selectOption('[data-form=agRequest] [name=token]', 'USDC');
  await page.selectOption('[data-form=agRequest] [name=to]', 'WHBAR');
  await page.fill('[data-form=agRequest] [name=amount]', '1000');
  console.log('   form:', await page.evaluate(() => JSON.stringify([...new FormData(document.querySelector('[data-form=agRequest]')).entries()])));
  await page.click('[data-form=agRequest] button.primary'); await page.waitForSelector('tr[data-act=agDecision] >> text=rejected on-chain', { timeout: 120000 }); await closeModal(); await page.click('tr[data-act=agDecision]:has-text("rejected on-chain")'); await page.waitForSelector('.modal >> text=ExceedsPerTx', { timeout: 15000 });
}, 6000);
await closeModal();
await step('A swap outside the oracle slippage band is refused', async () => {
  await page.selectOption('[data-form=agRequest] [name=action]', 'swap');
  await page.selectOption('[data-form=agRequest] [name=to]', 'WHBAR');
  await page.fill('[data-form=agRequest] [name=amount]', '1000'); await page.fill('[data-form=agRequest] [name=slip]', '5');
  await page.uncheck('[data-form=agRequest] [name=force]');
  await page.click('[data-form=agRequest] button.primary'); await page.waitForSelector('.modal >> text=/oracle|slippage/i', { timeout: 60000 });
}, 5000);
await closeModal();
await step('Activity & Reports: services, x402 revenue, paid inputs, ledger', async () => { await nav('activity'); }, 5000);
await step('HashScan: the confirmed swap transaction', async () => {
  const p2 = await ctx.newPage();
  await p2.goto('https://hashscan.io/testnet/transaction/0x82a2be192dfda72722f8f7837a7ca9ee646d64dbc8e3a74683ed99386668421d', { timeout: 45000 });
  await p2.waitForTimeout(3000); await p2.locator('button:has-text("Reject")').first().click({ timeout: 4000 }).catch(() => {}); await p2.waitForTimeout(3000); await p2.screenshot({ path: path.join(out, 'hashscan-swap.png') }); await p2.close();
});

await ctx.close(); await browser.close();
fs.writeFileSync(path.join(out, 'STEPS.md'), `# Demo recording\n\n${log.join('\n')}\n\npage errors: ${errors.length ? errors.join('; ') : 'none'}\n`);
console.log(`\nSaved to ${out}  (page errors: ${errors.length})`);
