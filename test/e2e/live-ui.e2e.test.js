// LIVE UI end-to-end: real Chromium + real EVM chain + deployed contracts + Paycrest mock + live server.
// An EIP-1193 wallet is injected into the page (backed by a real key), so the UI exercises the same
// code paths as with MetaMask: connect, personal_sign, eth_sendTransaction.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { ethers } from 'ethers';
import { startLiveStack } from '../../scripts/live-stack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, 'test-results');

async function injectWallet(ctx, stack, wallet) {
  const chainHex = '0x' + (await stack.node.provider.getNetwork()).chainId.toString(16);
  await ctx.exposeBinding('__agapayRpc', async (_src, method, params) => {
    try { return { result: await handle(method, params) }; } catch (e) {
      // Preserve revert data like a real wallet does (EIP-1193 error.data)
      const data = e?.data || e?.info?.error?.data || e?.error?.data || null;
      return { error: { message: e.shortMessage || e.message, code: e.code === 'ACTION_REJECTED' ? 4001 : -32603, data } };
    }
  });
  async function handle(method, params) {
    switch (method) {
      case 'eth_requestAccounts': case 'eth_accounts': return [wallet.address];
      case 'eth_chainId': return chainHex;
      case 'net_version': return String(BigInt(chainHex));
      case 'wallet_switchEthereumChain': return null;
      case 'personal_sign': return wallet.signMessage(ethers.isHexString(params[0]) ? ethers.getBytes(params[0]) : params[0]);
      case 'eth_sendTransaction': {
        const t = params[0];
        const sent = await wallet.sendTransaction({ to: t.to, data: t.data, value: t.value || 0, ...(t.gas ? { gasLimit: t.gas } : {}) });
        return sent.hash;
      }
      default: return stack.node.provider.send(method, params || []);
    }
  }
  await ctx.addInitScript(() => {
    window.ethereum = {
      isMetaMask: true,
      request: async ({ method, params }) => { const r = await window.__agapayRpc(method, params || []); if (r.error) { const err = new Error(r.error.message); err.code = r.error.code; err.data = r.error.data; throw err; } return r.result; },
      on() {}, removeListener() {},
    };
  });
}

describe('E2E LIVE UI: onboarding → wallet → Paycrest payout → on-chain vault → ZK proof', { timeout: 360000 }, () => {
  let s; let browser; let page; let adminPage; let errors = [];
  const toast = async (p, re, timeout = 30000) => { await p.waitForFunction((src) => [...document.querySelectorAll('.toast')].some((t) => new RegExp(src, 'i').test(t.textContent)), re.source, { timeout }); };
  const nav = (p, id) => p.click(`[data-act=nav][data-id=${id}]`);
  before(async () => {
    s = await startLiveStack({});
    browser = await chromium.launch();
    const w = await s.wallet('20000');
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
    await injectWallet(ctx, s, w);
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    if (process.env.E2E_DEBUG) page.on('console', (m) => console.log('BROWSER', m.type(), m.text().slice(0, 300)));
    // platform compliance officer (admin email from the stack)
    const actx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
    adminPage = await actx.newPage();
  });
  after(async () => { await browser?.close(); await s?.stop(); if (globalThis.curve_bn128) await globalThis.curve_bn128.terminate(); });

  test('sign up, create business, submit KYC & KYB', async () => {
    await page.goto(s.url);
    await page.waitForSelector('.auth-card');
    await page.click('[data-act=authMode][data-id=signup]');
    await page.fill('[name=name]', 'Ada Okafor'); await page.fill('[name=email]', 'ada@okafor.ng'); await page.fill('[name=password]', 'correct-horse-9');
    await page.click('.auth-card button.primary');
    await page.waitForSelector('text=Get set up');
    await page.click('[data-act=setup][data-id=createOrg]');
    await page.fill('#mf [name=name]', 'Okafor Distribution Ltd');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('[data-change=account] option:has-text("Okafor Distribution Ltd")', { state: 'attached' });
    await page.click('[data-act=setup][data-id=kyc]');
    await page.fill('#mf [name=dateOfBirth]', '1990-05-01'); await page.fill('#mf [name=phone]', '08031234567');
    await page.fill('#mf [name=bvn]', '22123456789'); await page.fill('#mf [name=nin]', '12345678901'); await page.fill('#mf [name=address]', '12 Allen Avenue, Ikeja');
    await page.click('[data-act=submitModal]');
    await toast(page, /Submitted/);
    await page.click('[data-act=setup][data-id=kyb]');
    await page.fill('#mf [name=rcNumber]', 'RC1234567'); await page.fill('#mf [name=tin]', '12345678-0001'); await page.fill('#mf [name=address]', '5 Broad Street, Lagos'); await page.fill('#mf [name=directors]', 'Ada Okafor');
    await page.click('[data-act=submitModal]');
    await toast(page, /Submitted/);
  });

  test('compliance officer approves from the Compliance console', async () => {
    await adminPage.goto(s.url);
    await adminPage.click('[data-act=authMode][data-id=signup]');
    await adminPage.fill('[name=name]', 'Compliance Officer'); await adminPage.fill('[name=email]', 'admin@agapay.test'); await adminPage.fill('[name=password]', 'correct-horse-9');
    await adminPage.click('.auth-card button.primary');
    await adminPage.waitForSelector('[data-act=nav][data-id=admin]');
    await nav(adminPage, 'admin');
    await adminPage.waitForSelector('text=KYC reviews');
    assert.match(await adminPage.textContent('.content'), /BVN ••••6789/);
    await adminPage.click('[data-act=review][data-s=user][data-d=approve]');
    await adminPage.waitForSelector('[data-act=review][data-s=org][data-d=approve]');
    await adminPage.click('[data-act=review][data-s=org][data-d=approve]');
    await adminPage.waitForFunction(() => document.querySelectorAll('[data-act=review]').length === 0);
  });

  test('connect wallet → treasury account opened on-chain → authorise limits → deposit USDC', async () => {
    await page.reload(); await page.waitForSelector('text=Get set up');
    await page.click('[data-act=setup][data-id=walletLink]');
    await toast(page, /Treasury account connected/, 60000);
    await page.click('[data-act=setup][data-id=operator]');
    await page.fill('#mf [name=maxPerTx]', '1000'); await page.fill('#mf [name=dailyCap]', '3000');
    await page.click('[data-act=submitModal]');
    await toast(page, /can now make payments/, 60000);
    await page.click('[data-act=setup][data-id=fund]');
    await page.fill('#mf [name=amount]', '5000');
    await page.click('#mf button.primary');
    await toast(page, /Deposit confirmed/, 60000);
    assert.match(await page.textContent('.stat.hero .value'), /5,000\.00 USDC/);
  });

  test('add a supplier (bank verified via Paycrest) and pay ₦150,000 → settles via Paycrest', async () => {
    await nav(page, 'obligations');
    await page.click('[data-act=modal][data-m=recipient]');
    await page.fill('#mf [name=name]', 'Northern Grains');
    await page.waitForSelector('#rcpBank option[value=GTBINGLA]', { state: 'attached' });
    await page.selectOption('#rcpBank', 'GTBINGLA');
    await page.fill('#mf [name=accountNumber]', '0123456781');
    await page.click('[data-act=verifyBank]');
    await page.waitForSelector('#resolved >> text=Northern Grains Co');
    await page.click('[data-act=submitModal]');
    await toast(page, /Added: Northern Grains Co/);
    await page.click('tr:has-text("Northern Grains") [data-act=payTo]');
    await page.fill('#mf [name=amount]', '150000');
    await page.click('[data-act=submitModal]');
    await toast(page, /Submitted/);
    await nav(page, 'payments');
    try { await page.waitForSelector('tr.click:has-text("Northern Grains"):has-text("settled")', { timeout: 60000 }); } catch (e) {
      console.log('PAYMENTS TABLE:', (await page.textContent('table.tbl')).replace(/\s+/g, ' ').slice(0, 1500));
      console.log('OUTBOX:', JSON.stringify(s.server.app.state.outbox), 'TXNS:', JSON.stringify(s.server.app.state.transactions.slice(0, 3).map((t) => [t.id, t.status, t.failureReason, t.paycrest])));
      throw e;
    }
    await page.click('tr.click:has-text("Northern Grains")');
    assert.match(await page.textContent('.modal'), /bank payout confirmed/);
    await page.click('.modal [data-act=closeModal]');
  });

  test('create an on-chain vault with the wallet, fund it; locked release refused by the contract', async () => {
    await nav(page, 'vaults');
    await page.click('[data-act=modal][data-m=vault]');
    await page.fill('#mf [name=name]', 'Rent reserve'); await page.fill('#mf [name=target]', '1500');
    await page.fill('#mf [name=targetDate]', new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10));
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('.vault:has-text("Rent reserve")', { timeout: 60000 });
    await page.click('.vault:has-text("Rent reserve") [data-act=fundVault]');
    await page.fill('#mf [name=amount]', '1500');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('.vault:has-text("Rent reserve") >> text=1,500.00 USDC /', { timeout: 60000 });
    await page.click('.vault:has-text("Rent reserve") [data-act=withdrawVault]');
    await page.fill('#mf [name=amount]', '10');
    await page.click('[data-act=submitModal]');
    try { await toast(page, /still locked/); } catch (e) { console.log('TOASTS:', await page.$$eval('.toast', (ts) => ts.map((t) => t.textContent))); await page.screenshot({ path: path.join(SHOTS, 'debug-release.png') }); throw e; } finally { await page.keyboard.press('Escape'); }
    await page.screenshot({ path: path.join(SHOTS, 'live-vaults.png'), fullPage: true });
  });

  test('receivables: customer and invoice', async () => {
    await nav(page, 'receivables');
    await page.click('[data-act=modal][data-m=customer]');
    await page.fill('#mf [name=name]', 'ShopRite Lekki');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('.modal', { state: 'detached' });
    await page.click('[data-act=modal][data-m=invoice]');
    await page.fill('#mf [name=d0]', 'Flour 50kg'); await page.fill('#mf [name=q0]', '10'); await page.fill('#mf [name=p0]', '30');
    await page.click('[data-act=submitModal]');
    await page.waitForSelector('td >> text=INV-00001');
  });

  test('zero-knowledge: admin publishes a snapshot; business proves ≥ 3,000 USDC; anyone verifies', async () => {
    await adminPage.click('[data-act=adminRefresh]');
    await adminPage.click('[data-act=zkAdmin][data-id=snapshot]');
    await toast(adminPage, /Snapshot published/, 90000);
    await adminPage.click('[data-act=zkAdmin][data-id=solvency]');
    await toast(adminPage, /Solvency proven/, 120000);
    await page.reload(); await page.waitForSelector('.stat.hero');
    await nav(page, 'proofs');
    await page.fill('[data-form=zkProve] [name=threshold]', '3000');
    await page.fill('[data-form=zkProve] [name=context]', 'Lagos Capital · request 42');
    await page.click('[data-form=zkProve] button');
    await page.waitForSelector('#zkOut', { timeout: 90000 });
    const proof = await page.inputValue('#zkOut');
    // The exact balance (≈3,348 USDC) must not be disclosed: it is not among the public signals.
    const pub = JSON.stringify(JSON.parse(proof).publicSignals || JSON.parse(proof).proof?.publicSignals || []);
    assert.ok(!/"334[0-9]{7}"/.test(pub) && !/"3348(\.\d+)?"/.test(pub), 'exact balance not in the public signals');
    await page.fill('[data-form=zkVerify] [name=proof]', proof);
    await page.click('[data-form=zkVerify] button');
    await page.waitForSelector('text=on-chain verifier contract');
    await page.screenshot({ path: path.join(SHOTS, 'live-proofs.png'), fullPage: true });
  });

  test('lending: publish an offer, deposit to the liquidity pool from the wallet; treasury what-if scenario', async () => {
    await nav(page, 'lending');
    await page.click('[data-act=modal][data-m=offer]');
    await page.fill('#mf [name=amount]', '250'); await page.fill('#mf [name=rate]', '15'); await page.fill('#mf [name=days]', '45');
    await page.click('[data-act=submitModal]');
    await toast(page, /Offer published/);
    await page.waitForSelector('text=up to 45 days');
    await page.fill('[data-form=poolDeposit] [name=amount]', '100');
    await page.click('[data-form=poolDeposit] button.primary');
    await toast(page, /liquidity pool/, 60000);
    await page.waitForSelector('#poolPos >> text=Your position');
    assert.match(await page.textContent('#poolPos'), /100(\.00)?/);
    await page.click('[data-act=withdrawOffer]');
    await toast(page, /Offer withdrawn/);
    await page.screenshot({ path: path.join(SHOTS, 'live-lending.png'), fullPage: true });
    await nav(page, 'treasury');
    await page.fill('[data-form=scenario] [name=amount]', '-999999');
    await page.fill('[data-form=scenario] [name=label]', 'New delivery van');
    await page.click('[data-form=scenario] button');
    await page.waitForSelector('text=Lowest projected balance');
    assert.match(await page.textContent('.callout.bad'), /Shortfall/);
  });

  test('dashboard reflects everything; sign out returns to login; no page errors', async () => {
    await nav(page, 'dashboard');
    await page.screenshot({ path: path.join(SHOTS, 'live-dashboard.png'), fullPage: true });
    await page.click('[data-act=logout]');
    await page.waitForSelector('.auth-card');
    assert.deepEqual(errors, []);
  });
});
