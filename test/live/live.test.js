// LIVE end-to-end: real EVM chain + deployed contracts + Paycrest mock + server in live mode.
// Real user wallets sign real transactions; every effect is checked in the ledger AND on-chain.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { startLiveStack } from '../../scripts/live-stack.mjs';
import { loadArtifact } from '../../server/chain.js';

const U = (x) => ethers.parseUnits(String(x), 6);
function client(base) {
  let cookie = '';
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-agapay': '1', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
    return { status: res.status, json, text };
  };
  return {
    call, get cookie() { return cookie; },
    signup: (name, email, password = 'correct-horse-9') => call('POST', '/api/auth/signup', { name, email, password }),
    login: (email, password = 'correct-horse-9') => call('POST', '/api/auth/login', { email, password }),
    cmd: (command, payload) => call('POST', '/api/command', { command, payload }),
    view: (account) => call('GET', `/api/view?account=${account}`),
    me: () => call('GET', '/api/me'),
  };
}

describe('LIVE: on-chain treasury + Paycrest end to end', { timeout: 240000 }, () => {
  let s; let admin; let ada; let lender; let wAda; let wLender; let treasury; let org; let orgId; let rt;
  const until = async (fn, ms = 20000, label = 'condition') => {
    const t0 = Date.now();
    for (;;) { await rt.tick(); const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`); await new Promise((r) => setTimeout(r, 250)); }
  };
  const view = async (c = ada, acc = org) => (await c.view(acc)).json.result;

  before(async () => {
    s = await startLiveStack({ manualRuntime: true });
    rt = s.server.runtime;
    treasury = new ethers.Contract(s.deployment.contracts.AgapayTreasury, loadArtifact('AgapayTreasury').abi, s.node.provider);
    admin = client(s.url); ada = client(s.url); lender = client(s.url);
    wAda = await s.wallet('20000'); wLender = await s.wallet('20000');
  });
  after(async () => { await s?.stop(); if (globalThis.curve_bn128) await globalThis.curve_bn128.terminate(); });

  test('auth: sign-up, duplicate email, weak password, wrong password, session required', async () => {
    assert.equal((await admin.signup('Compliance Officer', 'admin@agapay.test')).status, 201);
    assert.equal((await ada.signup('Ada Okafor', 'ada@okafor.ng')).status, 201);
    assert.equal((await lender.signup('Lagos Capital', 'desk@lagoscap.ng')).status, 201);
    assert.equal((await client(s.url).signup('Dup', 'ADA@okafor.ng')).status, 409);
    assert.equal((await client(s.url).signup('Weak', 'weak@x.ng', 'short')).status, 422);
    assert.equal((await client(s.url).login('ada@okafor.ng', 'wrong-password-1')).status, 401);
    assert.equal((await client(s.url).call('GET', '/api/me')).status, 401);
    const noCsrf = await fetch(`${s.url}/api/command`, { method: 'POST', headers: { cookie: ada.cookie, 'content-type': 'application/json' }, body: '{"command":"markRead","payload":{}}' });
    assert.equal(noCsrf.status, 403, 'state changes need the X-Agapay header (CSRF)');
    assert.equal((await ada.me()).json.result.user.passwordHash, undefined, 'password hash never leaves the server');
    assert.equal((await ada.me()).json.result.users.length, 0, 'no user directory in live mode');
  });

  test('onboarding: organization, KYC + KYB submitted and reviewed by platform compliance', async () => {
    const o = await ada.cmd('createOrg', { name: 'Okafor Distribution Ltd', segment: 'FMCG distribution' });
    assert.equal(o.status, 200); org = o.json.result.account.id; orgId = o.json.result.org.id;
    assert.equal((await ada.cmd('submitKyc', { fullName: 'Ada Okafor', dateOfBirth: '1990-05-01', bvn: '123', nin: '12345678901', address: '12 Allen Avenue, Ikeja', phone: '08031234567' })).status, 422);
    assert.equal((await ada.cmd('submitKyc', { fullName: 'Ada Okafor', dateOfBirth: '1990-05-01', bvn: '22123456789', nin: '12345678901', address: '12 Allen Avenue, Ikeja', phone: '08031234567', bvnLast4: '0000', encrypted: 'forged' })).status, 200);
    assert.equal((await ada.cmd('submitKyb', { orgId, legalName: 'Okafor Distribution Ltd', rcNumber: 'RC1234567', tin: '12345678-0001', address: '5 Broad Street, Lagos', directors: ['Ada Okafor'] })).status, 200);
    assert.equal((await ada.call('GET', '/api/admin')).status, 403, 'customers cannot open the compliance console');
    const q = (await admin.call('GET', '/api/admin')).json.result;
    const sub = q.pendingKyc.find((x) => x.email === 'ada@okafor.ng');
    assert.equal(sub.submission.bvnLast4, '6789', 'server derived last-4; client value ignored');
    assert.equal(sub.submission.encrypted, undefined, 'ciphertext never shown');
    const raw = s.server.app.state.users.find((u) => u.email === 'ada@okafor.ng').kycSubmission.encrypted;
    assert.match(raw, /^v1\./); assert.ok(!raw.includes('22123456789'), 'BVN encrypted at rest');
    assert.equal((await ada.cmd('reviewIdentity', { subject: 'user', id: sub.id, decision: 'approve' })).status, 403, 'no self-approval');
    assert.equal((await admin.cmd('reviewIdentity', { subject: 'user', id: sub.id, decision: 'approve' })).status, 200);
    assert.equal((await admin.cmd('reviewIdentity', { subject: 'org', id: orgId, decision: 'approve' })).status, 200);
    assert.equal((await view()).verified, true);
  });

  test('wallet link by signature → on-chain account opened → linked by the indexer', async () => {
    const ch = (await ada.call('POST', '/api/wallet/challenge', { accountId: org, address: wAda.address })).json.result;
    assert.equal((await ada.call('POST', '/api/wallet/verify', { nonce: ch.nonce, signature: await wLender.signMessage(ch.message) })).status, 401, 'wrong wallet signature rejected');
    const ch2 = (await ada.call('POST', '/api/wallet/challenge', { accountId: org, address: wAda.address })).json.result;
    const v = (await ada.call('POST', '/api/wallet/verify', { nonce: ch2.nonce, signature: await wAda.signMessage(ch2.message) })).json.result;
    assert.equal((await ada.call('POST', '/api/wallet/verify', { nonce: ch2.nonce, signature: await wAda.signMessage(ch2.message) })).status, 401, 'challenge is single-use');
    await (await treasury.connect(wAda).openAccount(v.salt)).wait();
    await until(async () => (await view()).chain?.chainAccountId === v.expectedAccountId.toLowerCase(), 20000, 'account link');
  });

  test('deposit USDC on-chain → ledger credited after confirmation → allocated', async () => {
    const chainId = (await view()).chain.chainAccountId;
    await (await s.usdc.connect(wAda).approve(treasury.target, ethers.MaxUint256)).wait();
    await (await treasury.connect(wAda).deposit(chainId, U(5000))).wait();
    const v = await until(async () => { const x = await view(); return x.balances.find((b) => b.asset === 'USDC').operating === Number(U(5000)) && x; }, 20000, 'deposit');
    assert.ok(v.transactions.some((t) => t.type === 'deposit' && t.status === 'settled' && t.evidence?.txHash));
    assert.ok(v.trialBalance.balanced);
    assert.equal((await ada.cmd('deposit', { accountId: org, asset: 'USDC', amount: 100 })).json.result?.status ?? 'refused', 'refused', 'cannot claim deposits that did not happen on-chain');
  });

  test('payout without an on-chain operator mandate fails with a clear reason; with mandate it works', async () => {
    const r = await ada.cmd('addRecipient', { accountId: org, name: 'Supplier', institution: 'GTBINGLA', bank: 'Guaranty Trust Bank', accountNumber: '0123456781', kind: 'supplier', resolvedName: 'Spoofed Name' });
    assert.equal(r.status, 200);
    assert.equal(r.json.result.accountName, 'Northern Grains Co', 'name comes from Paycrest verification, not the client');
    assert.equal((await ada.cmd('addRecipient', { accountId: org, name: 'Bad', institution: 'GTBINGLA', bank: 'GTB', accountNumber: '0123450000' })).status, 422, 'unknown bank account rejected by name lookup');
    const p = await ada.cmd('pay', { accountId: org, recipientId: r.json.result.id, fiat: { currency: 'NGN', amount: 15000000 }, memo: 'Flour INV-1' });
    assert.equal(p.json.result.status, 'pending_settlement', p.json.result.failureReason);
    const failed = await until(async () => (await view()).transactions.find((t) => t.id === p.json.result.id && t.status === 'failed'), 20000, 'operator revert');
    assert.match(failed.failureReason, /not \(or no longer\) an authorised operator/);
    const chainId = (await view()).chain.chainAccountId;
    const now = (await s.node.provider.getBlock('latest')).timestamp;
    await (await treasury.connect(wAda).setOperator(chainId, s.operator.address, U(1000), U(3000), now + 90 * 86400)).wait();
    await until(async () => (await view()).chain.operator, 10000, 'operator mirrored');
  });

  test('NGN supplier payment via Paycrest: order → on-chain funding → bank payout → settled', async () => {
    const rcp = (await view()).recipients.find((x) => x.institution === 'GTBINGLA');
    const before = await s.usdc.balanceOf(treasury.target);
    const o = await ada.cmd('createObligation', { accountId: org, name: 'Flour supply INV-2291', category: 'supplier', asset: 'USDC', fiat: { currency: 'NGN', amount: 15000000 }, dueDate: '2026-12-31', recipientId: rcp.id, critical: true });
    assert.equal(o.status, 200, JSON.stringify(o.json));
    const p = await ada.cmd('pay', { accountId: org, recipientId: rcp.id, fiat: { currency: 'NGN', amount: 15000000 }, obligationId: o.json.result.id, memo: 'Flour INV-2291' });
    const settled = await until(async () => (await view()).transactions.find((t) => t.id === p.json.result.id && t.status === 'settled'), 30000, 'paycrest settlement');
    assert.ok(settled.paycrest.paymentReference?.startsWith('NIP-'));
    assert.equal(settled.amount, Number(U(100.5)), '₦150,000 at ₦1,500/USDC + 0.5% fee = 100.5 USDC, exactly what left the treasury');
    assert.equal(before - (await s.usdc.balanceOf(treasury.target)), U(100.5));
    const v = await view();
    assert.equal(v.obligations.find((x) => x.id === o.json.result.id).status, 'paid');
    assert.equal(v.trialBalance.rows.find((r) => r.code === 'paycrest_clearing').balance, 0, 'nothing stuck in transit');
    assert.ok(v.trialBalance.balanced);
  });

  test('Paycrest refund: USDC comes back on-chain and the payment is marked refunded', async () => {
    const r = (await ada.cmd('addRecipient', { accountId: org, name: 'Flaky', institution: 'ZEIBNGLA', bank: 'Zenith', accountNumber: '0123451111', kind: 'supplier' })).json.result;
    const opBefore = (await view()).balances.find((b) => b.asset === 'USDC').operating;
    const p = await ada.cmd('pay', { accountId: org, recipientId: r.id, fiat: { currency: 'NGN', amount: 3000000 } });
    const t = await until(async () => (await view()).transactions.find((x) => x.id === p.json.result.id && x.status === 'failed' && x.refundTx), 30000, 'refund');
    assert.match(t.failureReason, /refunded/);
    const v = await view();
    assert.equal(v.balances.find((b) => b.asset === 'USDC').operating, opBefore, 'balance restored');
    assert.equal(v.trialBalance.rows.find((x) => x.code === 'paycrest_clearing').balance, 0);
  });

  test('on-chain caps are enforced by the contract, not just the app', async () => {
    const rcp = (await view()).recipients.find((x) => x.institution === 'GTBINGLA');
    await ada.cmd('updateSettings', { accountId: org, approvalThreshold: { USDC: Number(U(100000)) } });
    const p = await ada.cmd('pay', { accountId: org, recipientId: rcp.id, fiat: { currency: 'NGN', amount: 300000000 } }); // ₦3m ≈ 2,000 USDC > 1,000 per-tx cap
    const t = await until(async () => (await view()).transactions.find((x) => x.id === p.json.result.id && x.status === 'failed'), 20000, 'cap revert');
    assert.match(t.failureReason, /per-payment limit/);
  });

  test('vault: created and funded by the owner wallet, mirrored with its name; locked funds cannot leave', async () => {
    const chainId = (await view()).chain.chainAccountId;
    const now = (await s.node.provider.getBlock('latest')).timestamp;
    const targetDate = new Date((now + 60 * 86400) * 1000).toISOString().slice(0, 10);
    const tsec = Math.floor(Date.parse(`${targetDate}T00:00:00Z`) / 1000);
    assert.equal((await ada.cmd('createVault', { accountId: org, name: 'X', asset: 'USDC', target: 1, targetDate, unlock: 'date' })).status, 422, 'app cannot create unenforced vaults on chain accounts');
    assert.equal((await ada.cmd('prepareChainVault', { accountId: org, name: 'Rent reserve', purpose: 'Warehouse rent', target: Number(U(1500)), targetDate, unlock: 'both' })).status, 200);
    await (await treasury.connect(wAda).createVault(chainId, U(1500), tsec, 2)).wait();
    const vId = await treasury.nextVaultId() - 1n;
    await (await treasury.connect(wAda).fundVault(vId, U(1500))).wait();
    const vault = await until(async () => (await view()).vaults.find((x) => x.name === 'Rent reserve' && x.balance === Number(U(1500))), 20000, 'vault mirror');
    assert.equal(vault.unlocked, false);
    assert.equal((await ada.cmd('transfer', { accountId: org, asset: 'USDC', amount: 1, from: { kind: 'vault', id: vault.id }, to: { kind: 'operating' } })).json.result.status, 'rejected');
    await assert.rejects(treasury.connect(wAda).releaseFromVault(vId, 1), /ExceedsReleasable|reverted/);
  });

  test('a payout the app never requested is flagged as a critical exception', async () => {
    const chainId = (await view()).chain.chainAccountId;
    const t = new ethers.Contract(treasury.target, loadArtifact('AgapayTreasury').abi, s.operator);
    await (await t.operatorPayout(chainId, s.operator.address, U(1), ethers.id('rogue'))).wait();
    await until(async () => (await view()).exceptions.find((e) => e.category === 'unrecognised_operator_payout'), 15000, 'rogue payout alert');
  });

  test('receivables, payroll and departments', async () => {
    const dep = await ada.cmd('createDepartment', { orgId, name: 'Ikeja branch', kind: 'branch' });
    assert.equal(dep.status, 200);
    const cus = (await ada.cmd('addCustomer', { accountId: org, name: 'ShopRite Lekki', email: 'ap@shoprite.ng' })).json.result;
    const inv = await ada.cmd('createInvoice', { accountId: org, customerId: cus.id, asset: 'USDC', dueDate: '2026-12-20', departmentId: dep.json.result.id, items: [{ description: 'Flour 50kg', quantity: 10, unitPrice: Number(U(30)) }] });
    assert.equal(inv.json.result.amount, Number(U(300)));
    const dep2 = (await view()).transactions.find((t) => t.type === 'deposit');
    const paid = await ada.cmd('recordInvoicePayment', { invoiceId: inv.json.result.id, txnId: dep2.id });
    assert.equal(paid.json.result.status, 'paid');
    const emp = (await ada.cmd('addRecipient', { accountId: org, name: 'Tunde Bakare', institution: 'ABNGNGLA', bank: 'Access', accountNumber: '0123456782', kind: 'employee' })).json.result;
    const run = await ada.cmd('createPayrollRun', { accountId: org, period: '2026-12', payDate: '2026-12-28', lines: [{ recipientId: emp.id, fiatAmount: 25000000 }] });
    assert.equal(run.status, 200); assert.equal(run.json.result.lines.length, 1);
    const csv = await ada.call('GET', `/api/reports/invoices.csv?account=${org}`);
    assert.match(csv.text, /INV-00001/);
  });

  test('members: invite by email, accept on sign-up, role enforced', async () => {
    assert.equal((await ada.cmd('inviteMember', { orgId, email: 'chidi@okafor.ng', role: 'accountant' })).json.result.status, 'invited');
    const chidi = client(s.url);
    await chidi.signup('Chidi Eze', 'chidi@okafor.ng');
    const me = (await chidi.me()).json.result;
    assert.ok(me.accounts.some((a) => a.id === org && a.role === 'accountant'));
    const rcp = (await view()).recipients[0];
    assert.equal((await chidi.cmd('pay', { accountId: org, recipientId: rcp.id, fiat: { currency: 'NGN', amount: 100000 } })).json.result?.status ?? 'denied', 'rejected');
    assert.equal((await lender.view(org)).status, 403, 'strangers cannot see the org');
  });

  test('lending marketplace: offer → AI match within the 80% limit → request → desk approval → funded; liquidity pool', async () => {
    // Lender onboards: KYC, wallet, on-chain account, deposit.
    const lacc = (await lender.me()).json.result.accounts[0].id;
    assert.equal((await lender.cmd('createLendingOffer', { accountId: lacc, amount: Number(U(500)), maxDurationDays: 30, annualRateBps: 1800 })).status, 422, 'offers need an on-chain, verified account');
    await lender.cmd('submitKyc', { fullName: 'Lagos Capital', dateOfBirth: '1985-01-01', bvn: '22100000001', nin: '10000000001', address: '1 Marina, Lagos', phone: '08030000001' });
    const lu = (await admin.call('GET', '/api/admin')).json.result.pendingKyc.find((x) => x.email === 'desk@lagoscap.ng');
    await admin.cmd('reviewIdentity', { subject: 'user', id: lu.id, decision: 'approve' });
    const ch = (await lender.call('POST', '/api/wallet/challenge', { accountId: lacc, address: wLender.address })).json.result;
    const v = (await lender.call('POST', '/api/wallet/verify', { nonce: ch.nonce, signature: await wLender.signMessage(ch.message) })).json.result;
    await (await treasury.connect(wLender).openAccount(v.salt)).wait();
    const lchain = (await until(async () => (await view(lender, lacc)).chain?.chainAccountId, 20000, 'lender link')).toLowerCase?.() || (await view(lender, lacc)).chain.chainAccountId;
    await (await s.usdc.connect(wLender).approve(treasury.target, ethers.MaxUint256)).wait();
    await (await treasury.connect(wLender).deposit(lchain, U(3000))).wait();

    assert.equal((await lender.cmd('createLendingOffer', { accountId: lacc, amount: Number(U(5000)), maxDurationDays: 30, annualRateBps: 99999 })).status, 422, 'rate bounds');
    const offer = (await lender.cmd('createLendingOffer', { accountId: lacc, amount: Number(U(5000)), maxDurationDays: 30, annualRateBps: 1800, feeBps: 100, preferredPurpose: 'rent' })).json.result;
    assert.equal(offer.status, 'open');
    assert.ok((await view()).lendingOffers.some((o) => o.id === offer.id), 'borrowers see public offers');

    // Lending Agent matches Ada's locked "Rent reserve" vault (1,500 USDC): principal capped so repayment ≤ 80%.
    const m = (await ada.call('POST', '/api/query', { name: 'lendingMatches', params: { accountId: org } })).json.result.find((x) => x.offerId === offer.id);
    assert.ok(m, 'match found');
    assert.ok(m.repayAmount <= Number(U(1200)) && m.repayAmount > Number(U(1150)), `repay ${m.repayAmount} near the 80% cap`);
    assert.equal(m.principal + m.interest + m.fee, m.repayAmount);
    assert.equal((await lender.call('POST', '/api/query', { name: 'lendingMatches', params: { accountId: org } })).status, 403, 'others cannot probe your vaults');

    // Request exactly the matched terms on-chain; the contract agrees they're within the limit.
    const repayAt = Math.floor(Date.parse(`${m.repayAt}T00:00:00Z`) / 1000);
    await assert.rejects(treasury.connect(wAda).requestLoan(BigInt(m.chainVaultId), m.lenderChainId, m.principal, m.repayAmount + Number(U(100)), repayAt), /CommitmentExceeded|reverted/, 'over 80% is refused on-chain');
    wAda.reset();
    await (await treasury.connect(wAda).requestLoan(BigInt(m.chainVaultId), m.lenderChainId, m.principal, m.repayAmount, repayAt)).wait();
    const loan = await until(async () => (await view()).loans?.find((l) => l.status === 'requested'), 20000, 'loan mirror');
    await assert.rejects(treasury.connect(wLender).fundLoan(BigInt(loan.id)), /BadLoanState|reverted/, 'cannot fund before desk approval');
    wLender.reset();
    assert.equal((await ada.call('POST', '/api/admin/approve-loan', { loanId: loan.id })).status, 403);
    assert.equal((await admin.call('POST', '/api/admin/approve-loan', { loanId: loan.id })).status, 200);
    await until(async () => (await view()).loans.find((l) => l.id === loan.id).status === 'approved', 20000, 'approved');
    await (await treasury.connect(wLender).fundLoan(BigInt(loan.id))).wait();
    const after = await until(async () => { const x = await view(); return x.loans.find((l) => l.id === loan.id).status === 'active' && x; }, 20000, 'funded');
    assert.ok(after.transactions.some((t) => t.type === 'loan_receipt' && t.amount === m.principal));
    assert.equal((await lender.cmd('withdrawLendingOffer', { offerId: offer.id })).json.result.status, 'withdrawn');
    assert.equal((await ada.cmd('withdrawLendingOffer', { offerId: offer.id })).status, 403);

    // Liquidity pool: deposit, value reflects shares, redeem.
    const pool = new ethers.Contract(s.deployment.contracts.AgapayLendingPool, loadArtifact('AgapayLendingPool').abi, wLender);
    assert.equal((await s.server.app.platformInfo?.())?.poolAddress ?? (await (await fetch(`${s.url}/api/config`)).json()).result?.chain?.poolAddress ?? s.deployment.contracts.AgapayLendingPool, s.deployment.contracts.AgapayLendingPool);
    await (await s.usdc.connect(wLender).approve(pool.target, ethers.MaxUint256)).wait();
    await (await pool.deposit(U(1000))).wait();
    assert.equal(await pool.previewRedeem(await pool.shares(wLender.address)), U(1000));
    await (await pool.redeem(await pool.shares(wLender.address))).wait();
    assert.equal(await pool.shares(wLender.address), 0n);
  });

  test('webhook security: unsigned or forged webhooks are rejected', async () => {
    const body = JSON.stringify({ event: 'payment_order.settled', data: { id: 'x' } });
    assert.equal((await fetch(`${s.url}/api/webhooks/paycrest`, { method: 'POST', body })).status, 401);
    assert.equal((await fetch(`${s.url}/api/webhooks/paycrest`, { method: 'POST', body, headers: { 'x-paycrest-signature': 'ab'.repeat(32) } })).status, 401);
  });

  test('zero-knowledge: snapshot published on-chain, private ≥ threshold proof verified on-chain, solvency proven against live reserves', async () => {
    assert.equal((await ada.call('POST', '/api/zk/snapshot', {})).status, 403, 'only platform staff publish snapshots');
    const snap = await admin.call('POST', '/api/zk/snapshot', {});
    assert.equal(snap.status, 200, JSON.stringify(snap.json));
    assert.ok(snap.json.result.tx, 'snapshot root published on-chain');
    const bal = (await view()).balances.find((b) => b.asset === 'USDC');
    const total = bal.operating + bal.vaultTotal;
    const proof = await ada.call('POST', '/api/zk/prove-threshold', { accountId: org, threshold: String(total - 1), context: 'Lagos Capital · loan request 42' });
    assert.equal(proof.status, 200, JSON.stringify(proof.json));
    assert.ok(!JSON.stringify(proof.json.result).includes(String(total)), 'exact balance not revealed');
    const ver = (await lender.call('POST', '/api/zk/verify', proof.json.result)).json.result;
    assert.deepEqual([ver.valid, ver.onchain, ver.snapshotKnown], [true, true, true]);
    const tampered = { ...proof.json.result, publicSignals: [proof.json.result.publicSignals[0], String(total * 10), proof.json.result.publicSignals[2]] };
    assert.equal((await lender.call('POST', '/api/zk/verify', tampered)).json.result.valid, false);
    assert.equal((await ada.call('POST', '/api/zk/prove-threshold', { accountId: org, threshold: String(total + 1) })).status, 422, 'cannot prove more than you have');
    const sol = await admin.call('POST', '/api/zk/solvency', {});
    assert.equal(sol.status, 200, JSON.stringify(sol.json));
    assert.equal(sol.json.result.reserves, (await s.usdc.balanceOf(treasury.target)).toString(), 'reserves read from chain');
    assert.ok(sol.json.result.tx, 'solvency proof verified and recorded on-chain');
  });

  test('ledger and chain agree after everything', async () => {
    const v = await view();
    const ledgerUsdc = v.balances.find((b) => b.asset === 'USDC');
    const chainId = v.chain.chainAccountId;
    const onchain = await treasury.accounts(chainId);
    const vaultsOnchain = v.vaults.reduce((s2, x) => s2 + x.balance, 0);
    assert.equal(ledgerUsdc.operating, Number(onchain.available), 'operating == on-chain available');
    assert.equal(ledgerUsdc.vaultTotal, vaultsOnchain);
    assert.ok(v.trialBalance.balanced && v.trialBalance.cacheConsistent);
  });
});
