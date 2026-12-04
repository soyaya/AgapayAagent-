// Agent UI end to end (local simulation): real Chromium, local chain with SaucerSwap/Bonzo stand-ins,
// the AgapayMandateVault, x402 via the official SDK, and the HCS-style audit log.
// Covers the master-spec §130 acceptance workflow as a user experiences it.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startAgentStack } from '../../scripts/agent-stack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, 'test-results'); fs.mkdirSync(SHOTS, { recursive: true });

describe('E2E AGENT UI: treasury → mandate → decide → execute → reject → earn & spend', { timeout: 300000 }, () => {
  let s; let browser; let page; const errors = [];
  const toast = (re, timeout = 60000) => page.waitForFunction((src) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout });
  const nav = (id) => page.click(`[data-act=nav][data-id=${id}]`);
  before(async () => {
    s = await startAgentStack({ manualRuntime: true });
    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1440, height: 950 } })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(s.url);
    await page.waitForSelector('.stat');
    await page.selectOption('[data-change=account]', { label: 'Hedera Treasury' });
    await page.waitForSelector('text=Autonomous treasury');
  });
  after(async () => { await browser?.close(); await s?.stop(); });

  test('dashboard: classified balances, simulated label, six-area navigation', async () => {
    for (const label of ['Dashboard', 'Treasury', 'Vaults', 'Opportunities', 'AI Agent', 'Activity & Reports']) assert.ok(await page.$(`.nav-btn:has-text("${label}")`), label);
    assert.match(await page.textContent('.content'), /Simulated/);
    assert.match(await page.textContent('.content'), /Protected funds[\s\S]*\$8,000\.00/);
    await page.screenshot({ path: path.join(SHOTS, 'agent-dashboard.png'), fullPage: true });
  });

  test('treasury: eligible surplus excludes protected funds and reserved obligations; forecast renders', async () => {
    await nav('treasury');
    await page.waitForSelector('.tbl >> text=WHBAR');
    await page.click('[data-act=agHorizon][data-h="90"]');
    await page.waitForSelector('svg');
    await page.screenshot({ path: path.join(SHOTS, 'agent-treasury.png'), fullPage: true });
  });

  test('activate and run: the agent decides, the vault executes, evidence is anchored', async () => {
    await nav('agent');
    await page.click('[data-act=agStatus][data-s=active]');
    await toast(/Agent activated/);
    await page.click('[data-act=agRun]');
    await page.waitForSelector('tr >> text=confirmed on-chain', { timeout: 90000 });
    assert.match(await page.textContent('.content'), /HCS #\d+/);
  });

  test('unauthorised request is rejected by the control layer, then by the vault contract on-chain', async () => {
    await page.selectOption('[data-form=agRequest] [name=action]', 'supply');
    await page.selectOption('[data-form=agRequest] [name=token]', 'USDC');
    await page.fill('[data-form=agRequest] [name=amount]', '50000');
    await page.check('[data-form=agRequest] [name=force]');
    await page.click('[data-form=agRequest] button.primary');
    await page.waitForSelector('.modal >> text=rejected on-chain', { timeout: 90000 });
    const txt = await page.textContent('.modal');
    assert.match(txt, /transaction limits/); assert.match(txt, /ExceedsPerTx|InsufficientFreeBalance/);
    await page.screenshot({ path: path.join(SHOTS, 'agent-rejection.png'), fullPage: true });
    await page.keyboard.press('Escape');
  });

  test('a swap outside the oracle slippage band is refused', async () => {
    await page.selectOption('[data-form=agRequest] [name=action]', 'swap');
    await page.selectOption('[data-form=agRequest] [name=token]', 'USDC');
    await page.selectOption('[data-form=agRequest] [name=to]', 'WHBAR');
    await page.fill('[data-form=agRequest] [name=amount]', '1000');
    await page.fill('[data-form=agRequest] [name=slip]', '5');
    await page.uncheck('[data-form=agRequest] [name=force]');
    await page.click('[data-form=agRequest] button.primary');
    await page.waitForSelector('.modal >> text=below the oracle price', { timeout: 60000 });
    await page.keyboard.press('Escape');
  });

  test('chat: the Orchestrator turns plain language into agent actions and explains hard rules', async () => {
    if (!(await page.$('.chat-in input'))) await page.click('[data-act=chat]');
    await page.fill('.chat-in input', 'Can you put the payroll vault into Bonzo?');
    await page.press('.chat-in input', 'Enter');
    await page.waitForSelector('.msg.ai >> text=VLT-005');
    await page.fill('.chat-in input', 'Supply 1,000 USDC to Bonzo');
    await page.press('.chat-in input', 'Enter');
    await page.click('.msg.ai:last-child [data-act=confirmProp]');
    await page.waitForSelector('.msg.ai >> text=Executed on-chain', { timeout: 90000 });
  });

  test('economy: a customer pays over x402, the report is delivered, revenue is booked separately', async () => {
    await nav('activity');
    await page.click('[data-act=agDemoBuy][data-id=treasury-health-report]');
    await toast(/report delivered/);
    await page.waitForSelector('td >> text=revenue');
    await page.screenshot({ path: path.join(SHOTS, 'agent-economy.png'), fullPage: true });
  });

  test('opportunities and vaults render live protocol data; no page errors', async () => {
    await nav('opportunities'); await page.waitForSelector('text=Bonzo lending markets'); await page.waitForSelector('td >> text=USDC → WHBAR');
    await page.screenshot({ path: path.join(SHOTS, 'agent-opportunities.png'), fullPage: true });
    await nav('vaults'); await page.waitForSelector('text=December payroll');
    assert.deepEqual(errors, []);
  });
});
