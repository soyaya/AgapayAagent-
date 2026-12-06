#!/usr/bin/env node
// One continuous ~3.5 minute recording for the submission: owner flow → role limits (accountant, procurement) → public buyer flow → continuity → honest close.
// Each step is padded to a target length so the video lands near 210s. Captions are burned into the page (no audio: see VIDEO_SCRIPT.md for narration).
//   PUBLIC_URL=https://….trycloudflare.com BUYER_ACCOUNT_ID=0.0.x BUYER_PRIVATE_KEY=0x…  node scripts/record-final.mjs
//   Optional: LOCAL_URL (default http://127.0.0.1:3000), TARGET (vault address), EARLIER_RECEIPT (HashScan URL of a REAL earlier purchase, used only if the live purchase fails; it is labelled as earlier).
import { chromium } from 'playwright-core';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const LOCAL = process.env.LOCAL_URL || 'http://127.0.0.1:3000';
const PUB = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
if (!PUB) { console.error('Set PUBLIC_URL'); process.exit(1); }
const TARGET = process.env.TARGET || '0x41aAc5949B90D94d68f76bbF9506933dA451B4a6';
const svcUrl = `${PUB}/api/x402/services/treasury-health-report?target=${TARGET}`;
const out = path.join('recordings', `final-${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(out, { recursive: true });
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const card = (title, body, color = '#58a6ff') => `data:text/html;charset=utf-8,${encodeURIComponent(`<body style="margin:0;background:#0d1117;color:#e6edf3;font:16px ui-monospace,Consolas,monospace"><div style="padding:28px 40px"><h2 style="font:600 26px system-ui;color:${color};margin:0 0 16px">${esc(title)}</h2><pre style="white-space:pre-wrap;line-height:1.5">${esc(body)}</pre></div></body>`)}`;
const buy = () => new Promise((resolve) => execFile('node', ['scripts/x402-buy.mjs', svcUrl], { env: process.env, timeout: 240000 }, (e, so, se) => resolve({ ok: !e, out: so || '', err: se || '' })));

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: out, size: { width: 1440, height: 900 } } });
const page = await ctx.newPage();
const T0 = Date.now(); const log = []; let n = 0; let suffix = '';
const caption = (t) => page.evaluate((x) => { let el = document.getElementById('cap'); if (!el) { el = document.createElement('div'); el.id = 'cap'; el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#0b1f3a;color:#fff;font:600 19px system-ui;padding:12px 20px;text-align:center'; document.body.appendChild(el); } el.textContent = x; }, t).catch(() => {});
async function step(title, seconds, fn) {
  n++; const t = Date.now(); let note = '';
  await caption(`${n}. ${title}`);
  try { await fn(); await caption(`${n}. ${title}${suffix}`); } catch (e) { note = ' — FAILED: ' + e.message.split('\n')[0]; }
  const left = seconds * 1000 - (Date.now() - t); if (left > 0) await page.waitForTimeout(left);
  await page.screenshot({ path: path.join(out, `${String(n).padStart(2, '0')}.png`) });
  const line = `${note ? '✖' : '✔'} [${String(Math.round((Date.now() - T0) / 1000)).padStart(3)}s] ${n} ${title}${note}`; log.push(line); console.log(line);
}
const nav = (id) => page.click(`[data-act=nav][data-id=${id}]`);
const actAs = async (name) => { await page.selectOption('[data-change=user]', { label: name }); await page.waitForTimeout(1500); };
const closeModal = async () => { await page.waitForTimeout(800); const c = page.locator('.modal button:has-text("Cancel")'); if (await c.count()) await c.first().click(); await page.waitForTimeout(500); };
const toastSeen = (re, ms = 20000) => page.waitForFunction((src) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout: ms });
const fillRequest = async (f) => { for (const [k, v] of Object.entries(f)) { const sel = `[data-form=agRequest] [name=${k}]`; if (k === 'action' || k === 'token' || k === 'to') await page.selectOption(sel, v); else if (k === 'force') await page.check(sel); else await page.fill(sel, v); } };

await page.goto(LOCAL); await page.waitForSelector('.stat');
await page.selectOption('[data-change=account]', { label: 'Hedera Treasury' }); await page.waitForSelector('text=Autonomous treasury');
await actAs('Ada Okafor');

await step('Ada (owner) opens the Hedera Treasury: what is free, protected and deployed', 8, async () => { await page.waitForSelector('text=Protected funds'); });
await step('Treasury: eligible surplus = free − obligations − reserve, with a 90-day forecast', 10, async () => { await nav('treasury'); await page.click('[data-act=agHorizon][data-h="90"]'); await page.waitForSelector('svg'); });
await step('AI Agent: the on-chain mandate the owner signed (caps, slippage ≤ 1%, expiry) and the agent key', 10, async () => { await nav('agent'); });
await step('The agent decides: deterministic checks, a paid risk-committee opinion, and the result anchored on HCS', 18, async () => {
  const done = page.waitForResponse((r) => /\/api\/agent\/run/.test(r.url()), { timeout: 180000 }); await page.click('[data-act=agRun]'); await done; await page.waitForTimeout(2500);
  await page.click('tr[data-act=agDecision] >> nth=0'); await page.waitForSelector('.modal');
});
await closeModal();
await step('An unsafe request (50,000 USDC supply) is refused by the control layer, naming each failed check', 12, async () => {
  await fillRequest({ action: 'supply', token: 'USDC', amount: '50000' }); await page.click('[data-form=agRequest] button.primary'); await page.waitForSelector('.modal', { timeout: 90000 }); await page.waitForTimeout(1200);
});
await closeModal();
await step('Forced on-chain anyway: the vault CONTRACT reverts it (ExceedsPerTx), with a real transaction on HashScan', 20, async () => {
  await page.check('[data-form=agRequest] [name=force]'); await fillRequest({ action: 'swap', token: 'USDC', to: 'WHBAR', amount: '1000' });
  await page.click('[data-form=agRequest] button.primary'); await toastSeen(/Refused on-chain/, 120000); await closeModal();
  await page.click('tr[data-act=agDecision]:has-text("rejected on-chain") >> nth=0'); await page.waitForSelector('.modal >> text=ExceedsPerTx', { timeout: 15000 });
});
await closeModal();

await step('Chidi (accountant): can audit and reconcile the same treasury', 6, async () => { await actAs('Chidi Eze'); await nav('agent'); });
await step('…but cannot order on-chain actions: the server refuses (403)', 10, async () => {
  await fillRequest({ action: 'supply', token: 'USDC', amount: '1' }); await page.click('[data-form=agRequest] button.primary'); await toastSeen(/do not have 'pay' permission/, 20000); await page.waitForTimeout(2500);
});
await step('Bisi (procurement): can request payments, but cannot run reviews or sign owner actions', 10, async () => {
  await actAs('Bisi Adeyemi'); await nav('agent'); await page.click('[data-act=agRun]'); await toastSeen(/do not have 'agent.run' permission/, 20000); await page.waitForTimeout(2500);
});
await actAs('Ada Okafor');

await step('The agent is public: ERC-8004 identity and the services it sells over x402', 6, async () => { await page.goto(`${PUB}/.well-known/agent-registration.json`); });
await step('A buyer asks without paying: HTTP 402 Payment Required (price, asset, payee)', 6, async () => {
  const r = await fetch(svcUrl); await page.goto(card(`GET /api/x402/services/treasury-health-report\n→ HTTP ${r.status} Payment Required`, (await r.text()).slice(0, 1300)));
});
let bought;
await step('The buyer pays $0.25 USDC over x402 and gets the report (live purchase)', 18, async () => {
  await page.goto(card('Paying over x402 on Hedera testnet…', `buyer ${process.env.BUYER_ACCOUNT_ID}\nA BUILDER account (rehearsal): booked as builder revenue, not external revenue.`));
  bought = await buy(); await page.goto(card(bought.ok ? 'Paid and delivered' : 'Live purchase failed', bought.ok ? bought.out : (bought.out + bought.err), bought.ok ? '#3fb950' : '#f85149'));
});
await step('The payment is a real Hedera transaction on HashScan', 10, async () => {
  let url; try { url = JSON.parse(bought.out.slice(bought.out.indexOf('{')))?.result?.receipt?.url; } catch { /* none */ }
  if (!url && process.env.EARLIER_RECEIPT) { url = process.env.EARLIER_RECEIPT; suffix = '  [live purchase failed this take: this is a REAL EARLIER purchase]'; }
  if (!url) throw new Error('no receipt');
  await page.goto(url, { timeout: 45000 }); await page.waitForTimeout(3000); await page.locator('button:has-text("Reject")').first().click({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(2000);
});
await step('Public books: revenue, spend and net, with builder accounts excluded from external revenue', 9, async () => {
  const e = (await (await fetch(`${PUB}/api/economy`)).json()).result.summary;
  await page.goto(card('GET /api/economy (public)', `external revenue : $${e.revenue.toFixed(2)}\nbuilder revenue  : $${e.builderRevenue.toFixed(2)}  (our own accounts: not counted as external)\nexpenses         : $${e.expenses.toFixed(2)}  (risk reviews, data, network fees)\nnet              : $${e.net.toFixed(2)}\npaying customers : ${e.customers}`));
});
await step('Continuity: the same engine already ran our simulated NGN business (Okafor Distribution): not on-chain', 6, async () => {
  await page.goto(LOCAL); await page.waitForSelector('.stat'); await page.selectOption('[data-change=account]', { label: 'Okafor Distribution Ltd — Main' }); await page.waitForTimeout(2500);
});
await step('Honest close: derived testnet price feed, Bonzo gated on testnet, outside buyers so far, $0.25 per report', 16, async () => {
  await page.goto(card('What is real, and what is not', 'REAL on Hedera testnet: swaps, obligation payment, vault reverts, HCS anchors, x402 payments, agent-pays-agent.\nNOT claimed: external revenue (builder purchases only so far); yield from Bonzo (testnet pool is permissioned);\nan independent oracle (testnet price feed is derived from the SaucerSwap pool and disclosed).', '#d29922'));
});

const secs = Math.round((Date.now() - T0) / 1000);
await ctx.close(); await browser.close();
fs.writeFileSync(path.join(out, 'STEPS.md'), `# Final recording (${secs}s)\n\n${log.join('\n')}\n`);
console.log(`\nSaved to ${out} (${secs}s)`);
