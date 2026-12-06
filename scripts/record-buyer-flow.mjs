#!/usr/bin/env node
// Records the public buyer flow through the tunnel/gateway: discover → 402 → paid purchase → receipt on HashScan → public books.
// The purchase is made by a BUILDER account (rehearsal), and the captions say so.
//   PUBLIC_URL=https://….trycloudflare.com BUYER_ACCOUNT_ID=0.0.x BUYER_PRIVATE_KEY=0x… node scripts/record-buyer-flow.mjs
import { chromium } from 'playwright-core';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const URL_ = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
if (!URL_ || !process.env.BUYER_PRIVATE_KEY) { console.error('Set PUBLIC_URL, BUYER_ACCOUNT_ID, BUYER_PRIVATE_KEY'); process.exit(1); }
const TARGET = process.env.TARGET || '0x41aAc5949B90D94d68f76bbF9506933dA451B4a6';
const svcUrl = `${URL_}/api/x402/services/treasury-health-report?target=${TARGET}`;
const out = path.join('recordings', `buyer-flow-${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(out, { recursive: true });

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const panel = (title, body) => `data:text/html;charset=utf-8,${encodeURIComponent(`<body style="margin:0;background:#0d1117;color:#e6edf3;font:15px ui-monospace,Consolas,monospace"><div style="padding:24px 32px"><h2 style="font:600 22px system-ui;color:#58a6ff;margin:0 0 14px">${esc(title)}</h2><pre style="white-space:pre-wrap;line-height:1.45">${esc(body)}</pre></div></body>`)}`;
const run = () => new Promise((resolve) => execFile('node', ['scripts/x402-buy.mjs', svcUrl], { env: process.env, timeout: 240000 }, (e, so, se) => resolve({ ok: !e, out: so || '', err: se || '' })));

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: out, size: { width: 1440, height: 900 } } });
const page = await ctx.newPage();
let n = 0; const log = [];
const caption = (t) => page.evaluate((x) => { let el = document.getElementById('cap'); if (!el) { el = document.createElement('div'); el.id = 'cap'; el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#0b1f3a;color:#fff;font:600 18px system-ui;padding:12px 20px;text-align:center'; document.body.appendChild(el); } el.textContent = x; }, t).catch(() => {});
async function step(title, fn, hold = 3500) {
  n++; let note = '';
  try { await fn(); await caption(`${n}. ${title}`); } catch (e) { note = ' — FAILED: ' + e.message.split('\n')[0]; }
  await page.waitForTimeout(hold);
  await page.screenshot({ path: path.join(out, `${String(n).padStart(2, '0')}.png`) });
  log.push(`${note ? '✖' : '✔'} ${n} ${title}${note}`); console.log(log.at(-1));
}
const fetchJson = async (u) => { const r = await fetch(u); return { status: r.status, text: await r.text() }; };

await step('The agent is public: its registration file (ERC-8004 identity, x402 support)', async () => { await page.goto(`${URL_}/.well-known/agent-registration.json`); });
await step('It lists the paid services it sells, with price and payee (Hedera testnet)', async () => { await page.goto(`${URL_}/api/x402/services`); });
await step('A buyer asks for a report without paying: the agent answers 402 Payment Required', async () => {
  const r = await fetchJson(svcUrl);
  await page.goto(panel(`GET ${svcUrl.replace(URL_, '')}\n→ HTTP ${r.status} Payment Required`, r.text.slice(0, 1400) || '(payment requirements are in the PAYMENT-REQUIRED header)'));
});
let buy;
await step('The buyer pays $0.25 USDC over x402 and receives the report (running the real purchase now)', async () => {
  await page.goto(panel('Paying over x402 on Hedera testnet…', `buyer: ${process.env.BUYER_ACCOUNT_ID}\nNOTE: this is a BUILDER account (rehearsal), so the agent books it as builder revenue, not external revenue.`));
  buy = await run();
  await page.goto(panel(buy.ok ? 'Paid and delivered' : 'Purchase failed', buy.ok ? buy.out : buy.out + buy.err));
}, 6000);
await step('The payment is a real Hedera transaction on HashScan', async () => {
  const rx = buy?.out && JSON.parse(buy.out.slice(buy.out.indexOf('{')))?.result?.receipt;
  if (!rx?.url) throw new Error('no receipt url');
  await page.goto(rx.url, { timeout: 45000 }); await page.waitForTimeout(3000); await page.locator('button:has-text("Reject")').first().click({ timeout: 4000 }).catch(() => {}); await page.waitForTimeout(3000);
}, 4000);
await step('The agent publishes its books: this sale is booked as builder revenue, external revenue stays honest', async () => { await page.goto(`${URL_}/api/economy`); }, 6000);

await ctx.close(); await browser.close();
fs.writeFileSync(path.join(out, 'STEPS.md'), `# Buyer flow recording\n\n${log.join('\n')}\n`);
console.log(`\nSaved to ${out}`);
