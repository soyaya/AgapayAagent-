// Zero-knowledge proofs (PRD §18.3): correctness, soundness attacks, and on-chain verification.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import * as zk from '../../zk/lib.mjs';
import { startHardhatNode } from '../../scripts/live-stack.mjs';
import { deployAgapay } from '../../scripts/deploy-lib.mjs';
import { loadArtifact } from '../../server/chain.js';

const U = (n) => BigInt(Math.round(n * 1e6));

describe('ZK: balance-threshold (credit eligibility / private collateral)', { timeout: 300000 }, () => {
  let snap; let ctx;
  before(async () => {
    snap = await zk.buildBalanceSnapshot([{ accountId: 'acc_A', balance: U(5000) }, { accountId: 'acc_B', balance: U(120) }, { accountId: 'acc_C', balance: 0n }]);
    ctx = await zk.contextFor('lender:LagosCapital', 'request:42');
  });
  test('happy: account A proves ≥ 4,000 USDC without revealing its 5,000 balance or identity', async () => {
    const p = await zk.proveThreshold(snap.credentials[0], snap.root, U(4000), ctx);
    assert.equal(await zk.verify('balance_threshold', p.proof, p.publicSignals), true);
    assert.deepEqual(p.publicSignals, [snap.root.toString(), U(4000).toString(), ctx.toString()]);
    assert.ok(!JSON.stringify(p).includes(U(5000).toString()), 'balance not in proof or public signals');
  });
  test('sad: cannot prove a threshold above the balance (no witness exists)', async () => {
    await assert.rejects(zk.proveThreshold(snap.credentials[1], snap.root, U(121), ctx));
    // force past the JS guard: the circuit itself refuses
    const cheat = { ...snap.credentials[1], balance: U(120) };
    await assert.rejects(zk.proveThreshold({ ...cheat, balance: U(1000) }, snap.root, U(500), ctx), /Assert Failed|Error/);
  });
  test('attack: claiming a higher balance than committed breaks the Merkle check', async () => {
    const lie = { ...snap.credentials[1], balance: U(9999) };
    await assert.rejects(zk.proveThreshold(lie, snap.root, U(1000), ctx));
  });
  test('attack: tampering with public signals (threshold, root, context) invalidates the proof', async () => {
    const p = await zk.proveThreshold(snap.credentials[0], snap.root, U(1000), ctx);
    const t = (i, v) => { const s = [...p.publicSignals]; s[i] = v; return s; };
    assert.equal(await zk.verify('balance_threshold', p.proof, t(1, U(4999).toString())), false, 'raise threshold');
    assert.equal(await zk.verify('balance_threshold', p.proof, t(0, (snap.root + 1n).toString())), false, 'other snapshot');
    assert.equal(await zk.verify('balance_threshold', p.proof, t(2, (await zk.contextFor('other-lender')).toString())), false, 'replay to another lender');
  });
  test('attack: field-overflow threshold (p - 1) cannot be proven (64-bit range checks)', async () => {
    await assert.rejects(zk.proveThreshold({ ...snap.credentials[2], balance: 0n }, snap.root, zk.FIELD - 1n, ctx));
  });
});

describe('ZK: proof of solvency', { timeout: 300000 }, () => {
  test('happy: Σ liabilities ≤ reserves; each customer can verify their own inclusion', async () => {
    const balances = [U(100), U(250.5), U(0), U(7000)];
    const p = await zk.proveSolvency(balances, U(7400));
    assert.equal(await zk.verify('solvency', p.proof, p.publicSignals), true);
    for (const item of p.inclusion) assert.equal(await zk.verifyInclusion(item, p.commitmentsRoot), true);
    assert.equal(await zk.verifyInclusion({ ...p.inclusion[3], balance: U(1) }, p.commitmentsRoot), false, 'a customer whose balance was under-reported detects it');
  });
  test('sad: insolvent (liabilities > reserves) cannot be proven', async () => {
    await assert.rejects(zk.proveSolvency([U(100), U(200)], U(299)));
  });
  test('attack: hiding liabilities with a "negative" balance (p − x) is blocked by range checks', async () => {
    await assert.rejects(zk.proveSolvency([U(1000), zk.FIELD - U(900)], U(100)));
  });
  test('attack: proof against a different reserves figure is invalid', async () => {
    const p = await zk.proveSolvency([U(10)], U(50));
    assert.equal(await zk.verify('solvency', p.proof, [p.publicSignals[0], U(1000).toString()]), false);
  });
});

describe('ZK: on-chain verification via AgapayAttestations', { timeout: 300000 }, () => {
  let node; let d; let att; let treasury; let usdc; let admin; let snap;
  before(async () => {
    node = await startHardhatNode();
    admin = await node.provider.getSigner(0);
    d = await deployAgapay(admin, { log: () => {} });
    att = new ethers.Contract(d.contracts.AgapayAttestations, loadArtifact('AgapayAttestations').abi, admin);
    treasury = new ethers.Contract(d.contracts.AgapayTreasury, loadArtifact('AgapayTreasury').abi, admin);
    usdc = new ethers.Contract(d.usdc, ['function mint(address,uint256)', 'function approve(address,uint256)'], admin);
    snap = await zk.buildBalanceSnapshot([{ accountId: 'x', balance: U(800) }]);
  });
  after(() => node?.stop());
  test('eligibility proof verifies on-chain only against a published, fresh snapshot; single-use attestations', async () => {
    const ctx = await zk.contextFor('pool:1');
    const p = await zk.proveThreshold(snap.credentials[0], snap.root, U(500), ctx);
    const cd = zk.toCalldata(p.proof);
    await assert.rejects(att.checkEligibility(snap.root, U(500), ctx, cd.a, cd.b, cd.c), /UnknownSnapshot|reverted/);
    await (await att.publishSnapshot(snap.root)).wait();
    assert.equal(await att.checkEligibility(snap.root, U(500), ctx, cd.a, cd.b, cd.c), true);
    assert.equal(await att.checkEligibility(snap.root, U(600), ctx, cd.a, cd.b, cd.c), false, 'tampered threshold');
    await (await att.attestEligibility(snap.root, U(500), ctx, cd.a, cd.b, cd.c)).wait();
    await assert.rejects(att.attestEligibility(snap.root, U(500), ctx, cd.a, cd.b, cd.c), /ProofReused|reverted/);
    // malleability: root + r is the same field element but a different uint
    await assert.rejects(att.checkEligibility(snap.root + zk.FIELD, U(500), ctx, cd.a, cd.b, cd.c), /UnknownSnapshot|NotCanonical|reverted/);
    await node.provider.send('evm_increaseTime', [31 * 86400]); await node.provider.send('evm_mine', []);
    await assert.rejects(att.checkEligibility(snap.root, U(500), ctx, cd.a, cd.b, cd.c), /StaleSnapshot|reverted/);
  });
  test('non-attestors cannot publish snapshots', async () => {
    const stranger = await node.provider.getSigner(5);
    await assert.rejects(att.connect(stranger).publishSnapshot(123n));
  });
  test('solvency is verified against the treasury\'s LIVE token balance (reserves cannot be faked)', async () => {
    const user = await node.provider.getSigner(3);
    await (await usdc.mint(await user.getAddress(), U(1000))).wait();
    await (await usdc.connect(user).approve(d.contracts.AgapayTreasury, ethers.MaxUint256)).wait();
    const id = await treasury.connect(user).openAccount.staticCall(ethers.ZeroHash);
    await (await treasury.connect(user).openAccount(ethers.ZeroHash)).wait();
    await (await treasury.connect(user).deposit(id, U(1000))).wait();
    const good = await zk.proveSolvency([U(1000)], U(1000));
    const cd = zk.toCalldata(good.proof);
    await (await att.proveSolvency(good.publicSignals[0], 1, cd.a, cd.b, cd.c)).wait();
    await assert.rejects(att.connect(user).proveSolvency(good.publicSignals[0], 1, cd.a, cd.b, cd.c), /AccessControl|reverted/, 'only an attestor may publish solvency');
    const rec = await att.latestSolvency();
    assert.equal(rec.reserves, U(1000));
    // A proof made with inflated reserves fails because the contract reads the real balance.
    const fake = await zk.proveSolvency([U(1500)], U(2000));
    const cf = zk.toCalldata(fake.proof);
    await assert.rejects(att.proveSolvency(fake.publicSignals[0], 1, cf.a, cf.b, cf.c), /InvalidProof|reverted/);
  });
});

// snarkjs keeps bn128 worker threads alive; release them so the test process exits.
after(async () => { if (globalThis.curve_bn128) await globalThis.curve_bn128.terminate(); });
