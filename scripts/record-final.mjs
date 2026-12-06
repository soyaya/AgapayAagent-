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
await actAs('Ada Okafor');
const pickAcct = async (label) => { await page.selectOption('[data-change=account]', { label }); await page.waitForTimeout(2500); };
await pickAcct('Okafor Distribution Ltd — Main');
await step("The owner's plan: Okafor Distribution, the company's money in one place", 10, async () => { await page.waitForSelector('.stat'); });
await step('Budgets: the owner decides what money is for', 10, async () => { await nav('budgets'); });
await step('Obligations: what must be paid is reserved first', 9, async () => { await nav('obligations'); });
await step('Treasury: only true surplus is recommended for the agent', 12, async () => { await nav('treasury'); });
await page.goto(LOCAL); await page.waitForSelector('.stat'); await pickAcct('Hedera Treasury'); await page.waitForSelector('text=Autonomous treasury');
await step('Hedera Treasury: protected funds are never touched, surplus is deployed', 10, async () => { await page.waitForSelector('text=Protected funds'); });
await step('Eligible surplus = free − obligations − reserve, with a 90-day forecast', 10, async () => { await nav('treasury'); await page.click('[data-act=agHorizon][data-h="90"]'); await page.waitForSelector('svg'); });
await step('The on-chain mandate the owner signed (caps, slippage ≤ 1%, expiry) and the agent key', 12, async () => { await nav('agent'); });
await step('The agent decides: deterministic checks, a paid risk-committee opinion, and the result anchored on HCS', 18, async () => {
  const done = page.waitForResponse((r) => /\/api\/agent\/run/.test(r.url()), { timeout: 180000 }); await page.click('[data-act=agRun]'); await done; await page.waitForTimeout(2500);
  await page.click('tr[data-act=agDecision] >> nth=0'); await page.waitForSelector('.modal');
});
await closeModal();
await step('An unsafe request (50,000 USDC supply) is refused by the control layer, naming each failed check', 12, async () => {
  // The agent may still be finishing the review: the UI then says "mid-review". Wait and retry instead of hanging.
  for (let attempt = 0; attempt < 8; attempt++) {
    await fillRequest({ action: 'supply', token: 'USDC', amount: '50000' }); await page.click('[data-form=agRequest] button.primary');
    const got = await Promise.race([page.waitForSelector('.modal', { timeout: 180000 }).then(() => 'modal'), toastSeen(/mid-review|middle of a review/i, 180000).then(() => 'busy')]);
    if (got === 'modal') break; await page.waitForTimeout(6000);
  }
  await page.waitForSelector('.modal', { timeout: 30000 }); await page.waitForTimeout(1200);
});
await closeModal();
await step('Forced on-chain anyway: the vault CONTRACT reverts it (ExceedsPerTx), with a real transaction on HashScan', 20, async () => {
  for (let attempt = 0; attempt < 8; attempt++) {
    await page.check('[data-form=agRequest] [name=force]'); await fillRequest({ action: 'swap', token: 'USDC', to: 'WHBAR', amount: '1000' });
    await page.click('[data-form=agRequest] button.primary');
    const got = await Promise.race([toastSeen(/Refused on-chain/, 240000).then(() => 'ok'), toastSeen(/mid-review|middle of a review/i, 240000).then(() => 'busy')]);
    if (got === 'ok') break; await page.waitForTimeout(6000);
  }
  await closeModal();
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
if (process.env.OUTSIDE_TX) {
  // The purchase was made earlier by a person outside the team (own account and key). Show the real transfer, read live from the public mirror node.
  const tx = process.env.OUTSIDE_TX; const mirrorId = tx.replace('@', '-').replace(/\.(\d+)$/, '-$1');
  await step('An OUTSIDE buyer (own Hedera account and key) paid $0.25 USDC over x402 and received the report', 18, async () => {
    const t = (await (await fetch(`https://testnet.mirrornode.hedera.com/api/v1/transactions/${mirrorId}`)).json()).transactions[0];
    const lines = (t.token_transfers || []).map((x) => `${x.account}  ${x.token_id}  ${x.amount > 0 ? '+' : ''}${x.amount / 1e6} USDC`).join('\n');
    await page.goto(card(`Outside purchase: ${t.name} ${t.result}`, `transaction ${tx}

${lines}

buyer 0.0.11761721 is not on our builder list.
Disclosure: the team funded this buyer's starting balance (5.30 USDC), see EVIDENCE.md.`, '#3fb950'));
  });
  bought = { ok: true, out: JSON.stringify({ result: { receipt: { url: `https://hashscan.io/testnet/transaction/${tx}` } } }) };
} else {
  await step('The buyer pays $0.25 USDC over x402 and gets the report (live purchase)', 18, async () => {
    await page.goto(card('Paying over x402 on Hedera testnet…', `buyer ${process.env.BUYER_ACCOUNT_ID}
A BUILDER account (rehearsal): booked as builder revenue, not external revenue.`));
    bought = await buy(); await page.goto(card(bought.ok ? 'Paid and delivered' : 'Live purchase failed', bought.ok ? bought.out : (bought.out + bought.err), bought.ok ? '#3fb950' : '#f85149'));
  });
}
await step('The payment is a real Hedera transaction on HashScan', 10, async () => {
  let url; try { url = JSON.parse(bought.out.slice(bought.out.indexOf('{')))?.result?.receipt?.url; } catch { /* none */ }
  if (!url && process.env.EARLIER_RECEIPT) { url = process.env.EARLIER_RECEIPT; suffix = '  [live purchase failed this take: this is a REAL EARLIER purchase]'; }
  if (!url) throw new Error('no receipt');
  await page.goto(url, { timeout: 45000 }); await page.waitForTimeout(3000); await page.locator('button:has-text("Reject")').first().click({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(2000);
});
await step('Public books: external revenue, builder revenue and spend', 9, async () => {
  const e = (await (await fetch(`${PUB}/api/economy`)).json()).result.summary;
  await page.goto(card('GET /api/economy (public)', `external revenue : $${e.revenue.toFixed(2)}\nbuilder revenue  : $${e.builderRevenue.toFixed(2)}  (our own accounts: not counted as external)\nexpenses         : $${e.expenses.toFixed(2)}  (risk reviews, data, network fees)\nnet              : $${e.net.toFixed(2)}\npaying customers : ${e.customers}`));
});
await step('Agapay: the treasury layer for savers and companies on Hedera', 16, async () => {
  await page.goto(card('Agapay', ['The owner sets the plan: budgets, vaults, obligations.', 'Only true surplus reaches the agent.', "Every move is enforced on-chain, audited on Hedera, and paid for by the agent's own commerce.", '', 'The treasury layer for savers and companies on Hedera.'].join(String.fromCharCode(10)), '#3fb950'));
});

const secs = Math.round((Date.now() - T0) / 1000);
await ctx.close(); await browser.close();
fs.writeFileSync(path.join(out, 'STEPS.md'), `# Final recording (${secs}s)\n\n${log.join('\n')}\n`);
console.log(`\nSaved to ${out} (${secs}s)`);
