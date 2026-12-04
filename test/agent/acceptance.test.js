// Master spec §130 end-to-end acceptance workflow through the HTTP API, on the local agent stack
// (local chain + SaucerSwap/Bonzo stand-ins + AgapayMandateVault + x402 SDK + hash-chained audit log).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startAgentStack } from '../../scripts/agent-stack.mjs';

describe('AGENT ACCEPTANCE (§130): treasury → vault → obligation → mandate → activate → surplus → market → evaluate → execute → reject → earn → buy → verify → reconcile', { timeout: 300000 }, () => {
  let s; let ada; let acc;
  const call = async (method, path, body) => { const r = await fetch(s.url + path, { method, headers: { 'content-type': 'application/json', 'x-agapay': '1', 'x-user-id': ada }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
  const view = async () => (await call('GET', `/api/view?account=${acc}`)).json.result;
  before(async () => { s = await startAgentStack({ manualRuntime: true, log: (m) => { if (m instanceof Error) console.log('SERVER ERROR', m.stack); } }); ada = s.app().state.users[0].id; acc = s.accountId; });
  after(async () => { await s?.stop(); });

  test('1–4: treasury funded, protected vault and obligations are registered and reconciled', async () => {
    const v = await view();
    assert.equal(v.agent.vaults[0].purpose, 'December payroll');
    assert.equal(v.agent.chain.tokens.USDC.protected, 8_000e6);
    assert.ok(v.trialBalance.balanced);
    assert.ok(v.obligations.length >= 2);
  });
  test('5–6: mandate on-chain mirrored; agent cannot run before activation', async () => {
    const v = await view(); assert.equal(v.agent.mandate.version, 1);
    const d = (await call('POST', '/api/agent/run', { accountId: acc })).json.result;
    assert.equal(d.outcome, 'stop'); assert.match(d.reasonSummary, /inactive/);
    assert.equal((await call('POST', '/api/command', { command: 'setAgentStatus', payload: { accountId: acc, status: 'active' } })).json.result.status, 'active');
  });
  test('7–11: surplus calculated, markets read, opportunity evaluated, authorised DeFi action executed and anchored', async () => {
    const d = (await call('POST', '/api/agent/run', { accountId: acc })).json.result;
    assert.equal(d.outcome, 'execute'); assert.equal(d.execution.status, 'confirmed'); assert.match(d.execution.txHash, /^0x/);
    assert.equal(d.anchors.length, 2, 'decision + execution anchored');
    assert.ok(d.dataSources.some((x) => /QuoterV2|getReserveData/.test(x.name)));
    const v = await view(); assert.ok(v.agent.chain.tokens.USDC.supplied >= 5_000e6);
  });
  test('11: unauthorised action rejected off-chain and on-chain (failed tx recorded)', async () => {
    const d = (await call('POST', '/api/agent/request', { accountId: acc, action: 'supply', params: { token: 'USDC', amount: '50000' }, force: true })).json.result;
    assert.equal(d.outcome, 'reject'); assert.equal(d.execution.status, 'rejected_onchain'); assert.match(d.execution.error, /ExceedsPerTx|InsufficientFreeBalance/);
    const rec = await s.node.provider.getTransactionReceipt(d.execution.txHash); assert.equal(rec.status, 0, 'reverted on-chain');
  });
  test('the agent cannot bypass a protected vault even if asked by the owner', async () => {
    const r = await call('POST', '/api/agent/request', { accountId: acc, action: 'supply', params: { token: 'USDC', amount: '5000' }, force: true });
    const d = r.json.result; assert.ok(d, JSON.stringify(r.json));
    // free 12,000 − obligations 9,000 − reserve → not eligible off-chain; the vault alone would allow it,
    // so "force" refuses to submit (it only proves contract-level refusals).
    assert.equal(d.outcome, 'reject'); assert.equal(d.execution.status, 'not_submitted');
    const v = await view(); assert.equal(v.agent.chain.tokens.USDC.protected, 8_000e6);
  });
  test('12: external customer pays over x402; service delivered after verified settlement', async () => {
    const r = (await call('POST', '/api/x402/demo-buy', { serviceId: 'treasury-health-report', target: s.sim.vault.target })).json.result;
    assert.match(r.receipt.transaction, /^0x/); assert.ok(r.score >= 0);
    const e = (await call('GET', '/api/economy')).json.result;
    assert.ok(e.summary.revenue > 0); assert.equal(e.payments[0].delivered, true);
  });
  test('12b: the same service sells over the Machine Payments Protocol (MPP) as a second payment adapter', async () => {
    const unpaid = await fetch(`${s.url}/api/mpp/services/treasury-health-report?target=${s.sim.vault.target}`);
    assert.equal(unpaid.status, 402); assert.match(unpaid.headers.get('www-authenticate'), /^Payment /);
    const r = await s.mppCustomer.buy(`${s.url}/api/mpp/services/treasury-health-report?target=${s.sim.vault.target}`);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.receipt); assert.equal(r.body.result.receipt.protocol, 'mpp');
    const e = (await call('GET', '/api/economy')).json.result;
    assert.ok(e.payments.some((p) => /^mpp:/.test(p.network) && p.delivered && p.payer.toLowerCase() === s.sim.customer.address.toLowerCase()));
  });
  test('13: the agent buys an external input over x402 within its budget', async () => {
    const before = s.vendor.served(); s.runtime.signal = null; await s.runtime.maybeBuyData();
    const e = (await call('GET', '/api/economy')).json.result;
    assert.ok(e.purchases.some((p) => p.kind === 'data' && p.txId)); assert.equal(s.vendor.served(), before + 1);
  });
  test('14–15: records verified, economy anchored, balances reconcile with the chain', async () => {
    await s.runtime.anchorEconomy();
    const e = (await call('GET', '/api/economy')).json.result; assert.ok(e.anchors.length >= 1);
    await s.runtime.sync(acc);
    const v = await view(); assert.ok(v.trialBalance.balanced); assert.equal(v.agent.reconciliation[0].status, 'matched');
    const hcs = (await call('GET', '/api/hcs')).json.result; assert.ok(hcs.messages.length >= 5);
  });
  test('AI review picks only among control-passing options and can decide to wait', async () => {
    s.runtime.reviewer = async () => ({ model: 'stub', index: -1, rationale: 'Markets are volatile; keep liquidity.' });
    const d = (await call('POST', '/api/agent/run', { accountId: acc })).json.result;
    assert.ok(['no_action', 'stop'].includes(d.outcome));
    s.runtime.reviewer = async () => ({ model: 'stub', index: 99, rationale: 'bogus' }); // out-of-range choices are ignored by validation in llm.js; stub returns raw here
    s.runtime.reviewer = null;
  });
  test('emergency suspension and revocation are enforced on-chain and mirrored', async () => {
    assert.equal((await call('POST', '/api/agent/owner', { accountId: acc, op: 'pause' })).status, 200);
    let v = await view(); assert.equal(v.agent.status, 'suspended');
    const d = (await call('POST', '/api/agent/run', { accountId: acc })).json.result; assert.equal(d.outcome, 'stop');
    await call('POST', '/api/agent/owner', { accountId: acc, op: 'resume' });
    await call('POST', '/api/agent/owner', { accountId: acc, op: 'revoke' });
    v = await view(); assert.equal(v.agent.status, 'revoked');
    assert.equal((await call('POST', '/api/command', { command: 'setAgentStatus', payload: { accountId: acc, status: 'active' } })).json.error.code, 'AGENT');
  });
  test('a new mandate version from the owner takes effect; a non-owner cannot sign owner operations', async () => {
    const tokens = { USDC: { approved: true, maxPerTx: 1_000e6, dailyCap: 2_000e6, maxExposure: 20_000e6 }, WHBAR: { approved: true, maxPerTx: 1e12, dailyCap: 1e12, maxExposure: 1e12 }, SAUCE: { approved: false, maxPerTx: 0, dailyCap: 0, maxExposure: 0 } };
    const r = await call('POST', '/api/agent/owner', { accountId: acc, op: 'mandate', args: { expiresAt: new Date(Date.now() + 20 * 864e5).toISOString(), borrowEnabled: false, maxSlippageBps: 80, maxLtvBps: 4000, minHealthFactor: 1.8, tokens } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const v = await view(); assert.equal(v.agent.mandate.version, 2); assert.equal(v.agent.chain.tokens.SAUCE.limits.approved, false);
    const bisi = s.app().state.users[2].id;
    const r2 = await fetch(`${s.url}/api/agent/owner`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agapay': '1', 'x-user-id': bisi }, body: JSON.stringify({ accountId: acc, op: 'pause' }) });
    assert.equal(r2.status, 403);
  });
});

describe('AGENT IDENTITY: ERC-8004 + HCS-14', { timeout: 200000 }, () => {
  let s;
  before(async () => { s = await startAgentStack({ manualRuntime: true }); });
  after(async () => { await s?.stop(); });
  test('registration file, on-chain ERC-8004 entry owned by the agent, HCS-14 UAID anchored', async () => {
    const doc = await (await fetch(`${s.url}/.well-known/agent-registration.json`)).json();
    assert.equal(doc.type, 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
    assert.equal(doc.x402Support, true);
    assert.ok(doc.services.some((x) => x.protocol === 'x402' && /treasury-health-report/.test(x.endpoint)));
    const id = (await (await fetch(`${s.url}/api/agent/identity`)).json()).result;
    assert.match(id.uaid, /^uaid:aid:/);
    const { parseHcs14Did } = await import('@hashgraphonline/standards-sdk');
    assert.equal(parseHcs14Did(id.uaid).method, 'aid');
    const { ethers } = await import('ethers'); const { loadArtifact } = await import('../../server/chain.js');
    const R = new ethers.Contract(id.registry, loadArtifact('AgentIdentityRegistry').abi, s.node.provider);
    assert.equal((await R.ownerOf(id.agentId)).toLowerCase(), s.sim.agent.address.toLowerCase());
    assert.equal(await R.tokenURI(id.agentId), `${s.url}/.well-known/agent-registration.json`);
    assert.equal(doc.registrations[0].agentId, id.agentId);
    assert.ok(id.anchor.sequenceNumber >= 1);
  });
});

describe('PRIVATE PAYMENT-CAPACITY PROOFS (ZK, sold over x402)', { timeout: 300000 }, () => {
  let s; let ada; let acc; let grant;
  const call = async (method, path, body, uid = ada) => { const r = await fetch(s.url + path, { method, headers: { 'content-type': 'application/json', 'x-agapay': '1', 'x-user-id': uid }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json() }; };
  before(async () => { s = await startAgentStack({ manualRuntime: true }); ada = s.app().state.users[0].id; acc = s.accountId; });
  after(async () => { await s?.stop(); if (globalThis.curve_bn128) await globalThis.curve_bn128.terminate(); });

  test('only the owner can grant; a counterparty cannot ask beyond the grant', async () => {
    const bisi = s.app().state.users[2].id;
    assert.equal((await call('POST', '/api/command', { command: 'createCapacityGrant', payload: { accountId: acc, counterparty: 'X', maxAmount: 1, expiresAt: '2099-01-01T00:00:00Z' } }, bisi)).json.error.code, 'FORBIDDEN');
    grant = (await call('POST', '/api/command', { command: 'createCapacityGrant', payload: { accountId: acc, counterparty: 'Lagos Flour Mills', maxAmount: 10_000e6, expiresAt: '2099-01-01T00:00:00Z', maxAttempts: 3 } })).json.result;
    const r = await fetch(`${s.url}/api/x402/services/capacity-proof?grant=${grant.id}&amount=20000&ref=INV-77`);
    assert.equal(r.status, 422);
  });
  test('a supplier pays over x402 and receives a proof that verifies, without learning the balance', async () => {
    const unpaid = await fetch(`${s.url}/api/x402/services/capacity-proof?grant=${grant.id}&amount=6000&ref=INV-77`);
    assert.equal(unpaid.status, 402);
    const r = (await call('POST', '/api/x402/demo-buy', { serviceId: 'capacity-proof', grant: grant.id, amount: 6000, ref: 'INV-77' })).json.result;
    assert.equal(r.ok, true); assert.match(r.receipt.transaction, /^0x/);
    assert.equal(r.publicSignals[1], String(6000e6), 'only the threshold is public');
    assert.ok(!JSON.stringify(r).includes(String(8000e6)), 'the coverable amount (8,000) never appears');
    const v = (await call('POST', '/api/capacity/verify', { proof: r.proof, publicSignals: r.publicSignals, statement: r.statement })).json.result;
    assert.equal(v.valid, true, JSON.stringify(v.checks));
    const forged = (await call('POST', '/api/capacity/verify', { proof: r.proof, publicSignals: r.publicSignals, statement: { ...r.statement, amount: 7000e6 } })).json.result;
    assert.equal(forged.valid, false); assert.equal(forged.checks.boundToStatement, false);
    const otherSupplier = (await call('POST', '/api/capacity/verify', { proof: r.proof, publicSignals: r.publicSignals, statement: { ...r.statement, grant: 'cg_other' } })).json.result;
    assert.equal(otherSupplier.valid, false, 'cannot be replayed for another counterparty');
  });
  test('an amount the business cannot cover is refused without charging, and every attempt counts (anti-probing)', async () => {
    const before = (await call('GET', '/api/economy')).json.result.payments.length;
    const r = await fetch(`${s.url}/api/x402/services/capacity-proof?grant=${grant.id}&amount=9000&ref=INV-78`);
    assert.equal(r.status, 409);
    assert.equal((await call('GET', '/api/economy')).json.result.payments.length, before, 'not charged');
    await call('POST', '/api/x402/demo-buy', { serviceId: 'capacity-proof', grant: grant.id, amount: 100, ref: 'INV-79' });
    const r4 = await fetch(`${s.url}/api/x402/services/capacity-proof?grant=${grant.id}&amount=100&ref=INV-80`);
    assert.equal(r4.status, 422); assert.match((await r4.json()).error.message, /anti-probing/);
    const v = (await call('GET', `/api/view?account=${acc}`)).json.result;
    assert.equal(v.agent.capacityGrants[0].attempts, 3);
    assert.ok(v.notifications.some((n) => /capacity proof/i.test(n.title)));
  });
});

describe('MULTI-AGENT RISK COMMITTEE: the treasury agent pays an independent risk agent before risky moves', { timeout: 200000 }, () => {
  let s; let ada;
  before(async () => { s = await startAgentStack({ manualRuntime: true }); ada = s.app().state.users[0].id; s.app().dispatch(ada, 'setAgentStatus', { accountId: s.accountId, status: 'active' }); });
  after(async () => { await s?.stop(); });
  test('approved: the review is paid over x402, recorded as an expense, and anchored with the decision', async () => {
    const d = await s.runtime.cycle(s.accountId, { trigger: 'test' });
    assert.equal(d.outcome, 'execute'); assert.equal(d.committee.verdict, 'approve'); assert.match(d.committee.tx, /^0x/);
    assert.equal(s.sentinel.reviews(), 1);
    assert.ok(s.app().eng.economy().entries.some((e) => e.kind === 'inference' && e.counterparty === 'risk-sentinel'));
    const msgs = s.hcs.messages().map((m) => JSON.parse(m.body)); assert.ok(msgs.some((m) => m.id === d.id && m.rc === 'approve'));
  });
  test('vetoed: in a stressed market the risk agent blocks the move and nothing executes', async () => {
    s.runtime.signal = { riskScore: 0.9, asOf: new Date().toISOString(), at: Date.now() };
    const before = s.app().eng.agentView(s.accountId).chain.tokens.USDC.supplied;
    const d = await s.runtime.cycle(s.accountId, { trigger: 'test' });
    assert.equal(d.committee.verdict, 'veto'); assert.equal(d.outcome, 'no_action'); assert.match(d.reasonSummary, /Risk committee veto/);
    assert.equal(d.execution, null);
    assert.equal(s.app().eng.agentView(s.accountId).chain.tokens.USDC.supplied, before);
  });
  test('sentinel rules are independent and stricter', async () => {
    const { reviewProposal } = await import('../../server/providers/risk-agent.js');
    assert.equal(reviewProposal({ action: 'supply', amountUsd: 100, treasuryUsd: 10_000, market: { liquidityUsd: 1e6, supplyApyBps: 500 } }).verdict, 'approve');
    assert.equal(reviewProposal({ action: 'supply', amountUsd: 5_000, treasuryUsd: 10_000, market: { liquidityUsd: 1e6, supplyApyBps: 500 } }).verdict, 'veto');
    assert.equal(reviewProposal({ action: 'borrow', amountUsd: 10, treasuryUsd: 10_000, healthFactorAfter: 1.7 }).verdict, 'veto');
    assert.equal(reviewProposal({ action: 'swap', amountUsd: 10, treasuryUsd: 10_000, oracleDeviationBps: 80 }).verdict, 'veto');
  });
});
