// Treasury agent and agent economy: deterministic planning, the §63 control sequence, stop conditions,
// ledger mirroring, and §129 financial-rule tests, all without a chain (synthetic snapshots).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/engine/api.js';
import { emptyState } from '../../src/engine/engine.js';

const T0 = Date.UTC(2026, 11, 4, 9);
const U = (x, d = 6) => Math.round(x * 10 ** d);
const SYS = { type: 'system', id: 't' };

function world({ borrowEnabled = false, hf = Infinity, usdcFree = 17_000, usdcSupplied = 0, usdcDebt = 0, paused = false, expires = 30, dataAgeSec = 5 } = {}) {
  const app = createApp(emptyState(T0)); const eng = app.eng;
  const u = eng.createUser({ name: 'Owner', email: 'o@x' }); eng.verifyIdentity(null, { subject: 'user', id: u.id });
  const acc = eng.createAccount({ ownerType: 'user', ownerId: u.id, name: 'Hedera Treasury', baseCurrency: 'USDC', assets: ['USDC'] });
  const tokens = { USDC: { address: '0x' + '1'.repeat(40), decimals: 6 }, WHBAR: { address: '0x' + '2'.repeat(40), decimals: 8 } };
  assert.ok(app.dispatchSystem('registerAgentTreasury', { accountId: acc.id, network: 'local-sim', simulated: true, vault: '0x' + 'a'.repeat(40), owner: '0x' + 'b'.repeat(40), agent: '0x' + 'c'.repeat(40), tokens, protocols: {} }).ok);
  const mandate = { version: 1, expiresAt: new Date(T0 + expires * 864e5).toISOString(), revoked: false, paused, borrowEnabled, maxSlippageBps: 100, maxLtvBps: 5000, minHealthFactor: 1.6 };
  const lim = (perTx, daily, exp) => ({ approved: true, maxPerTx: perTx, dailyCap: daily, maxExposure: exp, remainingToday: daily });
  const chain = (over = {}) => ({
    tokens: {
      USDC: { ...tokens.USDC, free: U(usdcFree), protected: U(8_000), supplied: U(usdcSupplied), suppliedPrincipal: U(usdcSupplied), debt: U(usdcDebt), price: 1, limits: lim(U(5_000), U(10_000), U(12_000)) },
      WHBAR: { ...tokens.WHBAR, free: U(100_000, 8), protected: 0, supplied: 0, debt: 0, price: 0.25, limits: lim(U(40_000, 8), U(80_000, 8), U(80_000, 8)) },
    },
    account: { healthFactor: hf, collateralUsd: 10_000, debtUsd: usdcDebt, liqThreshold: 0.8 }, mandate, ...over,
  });
  const markets = { USDC: { active: true, supplyApyBps: 450, borrowAprBps: 700, liquidity: U(1_000_000), source: 'Bonzo' }, WHBAR: { active: true, supplyApyBps: 250, borrowAprBps: 500, liquidity: U(1e7, 8), source: 'Bonzo' } };
  const quotes = [{ from: 'WHBAR', to: 'USDC', amountIn: U(10_000, 8), amountOut: U(2_485), path: '0x', source: 'SaucerSwap' }, { from: 'USDC', to: 'WHBAR', amountIn: U(1_000), amountOut: U(3_976, 8), path: '0x', source: 'SaucerSwap' }];
  app.dispatchSystem('mandateApplied', { accountId: acc.id, version: 1, onchain: mandate });
  const ctx = (o = {}) => ({ chain: chain(o.chain), markets, quotes, dataTs: T0 - dataAgeSec * 1000, wallNow: T0, trigger: 'test', ...o, chainOverride: undefined });
  const obligation = (amount, days, extra = {}) => eng.createObligation({ type: 'user', id: u.id }, { accountId: acc.id, name: `Obl ${amount}`, asset: 'USDC', amount: U(amount), dueDate: new Date(T0 + days * 864e5).toISOString().slice(0, 10), ...extra });
  eng.agentTreasury(acc.id).status = 'active';
  return { app, eng, u, acc, ctx, obligation, chain };
}

describe('eligible surplus (§22, §129 treasury tests)', () => {
  test('protected funds, reserved obligations, the operating reserve and pending are excluded; inputs are stored', () => {
    const w = world(); w.obligation(6_000, 5); w.obligation(3_000, 20); w.obligation(50_000, 60);
    const s = w.eng.eligibleSurplus(w.acc.id, w.chain()).USDC;
    assert.equal(s.reservedObligations, U(9_000), 'only obligations inside the 30-day horizon');
    assert.equal(s.eligible, U(17_000 - 9_000 - 100));
    assert.equal(s.protected, U(8_000)); assert.ok(s.at && s.formula);
  });
});

describe('planner + Financial Control Layer (§35, §63)', () => {
  test('idle surplus → supply to the best market within limits; every check recorded', () => {
    const w = world(); w.obligation(6_000, 5);
    const d = w.eng.planCycle(w.acc.id, w.ctx());
    assert.equal(d.outcome, 'execute'); assert.equal(d.chosen.action, 'supply'); assert.equal(d.chosen.params.token, 'USDC');
    assert.equal(d.chosen.params.amount, U(5_000), 'capped by the per-transaction limit');
    const names = d.candidates[0].checks.map((c) => c.name);
    for (const n of ['ownership', 'account authorisation', 'mandate status', 'mandate version', 'action permission', 'asset & network', 'protocol / counterparty', 'available balance', 'reserve requirements', 'transaction limits', 'vault restrictions', 'DeFi risk limits', 'spending limits', 'transaction parameters']) assert.ok(names.includes(n), n);
  });
  test('a request above the per-transaction cap is rejected with the failing checks named', () => {
    const w = world();
    const d = w.eng.planCycle(w.acc.id, w.ctx({ request: { action: 'supply', params: { token: 'USDC', amount: U(50_000) } } }));
    assert.equal(d.outcome, 'reject'); assert.match(d.reasonSummary, /transaction limits/); assert.match(d.reasonSummary, /available balance/);
  });
  test('borrowing must be enabled; a swap outside the oracle slippage band is refused', () => {
    const w = world();
    assert.match(w.eng.planCycle(w.acc.id, w.ctx({ request: { action: 'borrow', params: { token: 'USDC', amount: U(100) } } })).reasonSummary, /borrowing is not enabled/);
    const swap = w.eng.planCycle(w.acc.id, w.ctx({ request: { action: 'swap', params: { from: 'USDC', to: 'WHBAR', amountIn: U(1_000), quoteOut: U(3_976, 8), slippageBps: 500 } } }));
    assert.equal(swap.outcome, 'reject'); assert.match(swap.reasonSummary, /below the oracle price/);
  });
});

describe('stop conditions (§43)', () => {
  test('stale market data stops new execution', () => { const w = world({ dataAgeSec: 900 }); const d = w.eng.planCycle(w.acc.id, w.ctx()); assert.equal(d.outcome, 'stop'); assert.match(d.reasonSummary, /old/); });
  test('emergency suspension stops execution', () => { const w = world({ paused: true }); assert.match(w.eng.planCycle(w.acc.id, w.ctx()).reasonSummary, /suspension/); });
  test('an expired mandate stops execution; an inactive agent does nothing on its own', () => {
    const w = world({ expires: -1 }); assert.match(w.eng.planCycle(w.acc.id, w.ctx()).reasonSummary, /expired/);
    const w2 = world(); w2.eng.agentTreasury(w2.acc.id).status = 'paused'; assert.equal(w2.eng.planCycle(w2.acc.id, w2.ctx()).outcome, 'stop');
  });
});

describe('smart decisions', () => {
  test('health factor near the floor → repay first; new supply is blocked while de-risking', () => {
    const w = world({ hf: 1.7, borrowEnabled: true, usdcDebt: 2_000 });
    const d = w.eng.planCycle(w.acc.id, w.ctx());
    assert.equal(d.chosen.action, 'repay'); assert.equal(d.chosen.priority, 1);
    assert.ok(!d.candidates.some((c) => c.action === 'supply'));
  });
  test('obligation shortfall within 7 days → the cheapest cover (withdraw from Bonzo beats selling WHBAR)', () => {
    const w = world({ usdcFree: 1_000, usdcSupplied: 5_000 }); w.obligation(4_000, 3);
    const d = w.eng.planCycle(w.acc.id, w.ctx());
    assert.equal(d.chosen.action, 'withdraw_supply'); assert.equal(d.chosen.params.amount, U(3_000));
    assert.ok(d.chosen.alternatives.some((a) => a.action === 'swap'), 'alternatives recorded');
  });
  test('without anything in Bonzo, the shortfall is covered by swapping surplus WHBAR on SaucerSwap', () => {
    const w = world({ usdcFree: 1_000 }); w.obligation(2_000, 3);
    const d = w.eng.planCycle(w.acc.id, w.ctx());
    assert.equal(d.chosen.action, 'swap'); assert.equal(d.chosen.params.from, 'WHBAR');
  });
});

describe('verified execution → ledger (§23, §129)', () => {
  const run = (w, action, params, result) => {
    const d = w.app.dispatchSystem('recordDecision', { ...w.eng.planCycle(w.acc.id, w.ctx()), outcome: 'execute', chosen: { action, params, capability: 'defi' } }).result;
    return w.app.dispatchSystem('recordExecution', { decisionId: d.id, status: 'confirmed', txHash: `0x${action}`, result });
  };
  test('supply, withdraw-with-interest, borrow (liability), repay-with-interest keep the ledger balanced', () => {
    const w = world();
    w.app.dispatchSystem('reconcileAgentTreasury', { accountId: w.acc.id, chain: w.chain(), evidence: { block: 1 } });
    assert.equal(w.eng.operatingBalance(w.acc.id, 'USDC'), U(17_000), 'deposit verified from chain');
    assert.ok(run(w, 'supply', { token: 'USDC', amount: U(5_000) }).ok);
    assert.ok(run(w, 'withdraw_supply', { token: 'USDC', amount: U(5_100) }, { amount: U(5_100) }).ok);
    const gl = (code) => w.eng.s.ledgerAccounts.find((l) => l.accountId === w.acc.id && l.code === code && l.asset === 'USDC');
    assert.equal(w.eng.glBalance(gl('defi_income').id), U(100), 'yield realised on withdrawal');
    assert.ok(run(w, 'borrow', { token: 'USDC', amount: U(1_000) }).ok);
    assert.equal(w.eng.glBalance(gl('defi_debt').id), U(1_000), 'borrowed funds are a liability');
    assert.ok(!w.eng.s.ledgerAccounts.some((l) => l.code === 'defi_income' && w.eng.glBalance(l.id) > U(100)), 'borrowed funds are never income');
    assert.ok(run(w, 'repay', { token: 'USDC', amount: U(1_020) }, { amount: U(1_020) }).ok);
    assert.equal(w.eng.glBalance(gl('defi_debt').id), 0); assert.equal(w.eng.glBalance(gl('defi_interest').id), U(20));
    const tb = w.eng.trialBalance(w.acc.id); assert.ok(tb.balanced && tb.cacheConsistent);
  });
  test('confirmed execution is idempotent; failures post nothing and stay visible as exceptions', () => {
    const w = world();
    w.app.dispatchSystem('reconcileAgentTreasury', { accountId: w.acc.id, chain: w.chain(), evidence: { block: 1 } });
    const d = w.app.dispatchSystem('recordDecision', { ...w.eng.planCycle(w.acc.id, w.ctx()), outcome: 'execute', chosen: { action: 'supply', params: { token: 'USDC', amount: U(100) } } }).result;
    const je = w.eng.s.journal.length;
    w.app.dispatchSystem('recordExecution', { decisionId: d.id, status: 'confirmed', txHash: '0x1' });
    w.app.dispatchSystem('recordExecution', { decisionId: d.id, status: 'confirmed', txHash: '0x1' });
    assert.equal(w.eng.s.journal.length, je + 1);
    const d2 = w.app.dispatchSystem('recordDecision', { ...w.eng.planCycle(w.acc.id, w.ctx()), outcome: 'execute', chosen: { action: 'supply', params: { token: 'USDC', amount: U(100) } } }).result;
    w.app.dispatchSystem('recordExecution', { decisionId: d2.id, status: 'unknown', txHash: '0x2', error: 'timeout' });
    assert.equal(w.eng.s.journal.length, je + 1);
    assert.ok(w.eng.s.exceptions.some((e) => /reconcile/i.test(e.recommendedAction)), 'unknown result → reconcile before retry (§70)');
  });
});

describe('obligations (§32)', () => {
  test('the agent pays a due obligation to its approved beneficiary; recurring ones create the next instance (OBL-002)', () => {
    const w = world();
    w.app.dispatchSystem('reconcileAgentTreasury', { accountId: w.acc.id, chain: w.chain(), evidence: { block: 1 } });
    const o = w.obligation(1_000, 0, { beneficiaryAddress: '0x' + 'e'.repeat(40), recurrence: 'monthly' });
    const d = w.eng.planCycle(w.acc.id, w.ctx());
    assert.equal(d.chosen.action, 'pay_obligation'); assert.equal(d.chosen.params.obligationId, o.id);
    const rec = w.app.dispatchSystem('recordDecision', d).result;
    w.app.dispatchSystem('recordExecution', { decisionId: rec.id, status: 'confirmed', txHash: '0xpay' });
    const all = w.eng.s.obligations.filter((x) => x.parentId === o.id || x.id === o.id);
    assert.equal(all.length, 2); assert.equal(all[0].status, 'paid'); assert.equal(all[0].settlementTx, '0xpay');
    assert.equal(all[1].status, 'open'); assert.equal(all[1].instance, 2);
    assert.equal(all[1].dueDate, new Date(Date.UTC(2027, 0, 4)).toISOString().slice(0, 10));
  });
});

describe('mandates (§64–65)', () => {
  test('only the owner proposes; the agent can never change its mandate; versions are kept', () => {
    const w = world();
    const r = w.app.dispatch(w.u.id, 'proposeMandate', { accountId: w.acc.id, expiresAt: new Date(T0 + 10 * 864e5).toISOString(), maxSlippageBps: 50, maxLtvBps: 4000, minHealthFactor: 1.8, tokens: { USDC: { approved: true, maxPerTx: 1, dailyCap: 1, maxExposure: 1 } } });
    assert.ok(r.ok);
    assert.throws(() => w.eng.proposeMandate({ type: 'agent', id: 'agent_orchestrator' }, { accountId: w.acc.id }), /owner/);
    w.app.dispatchSystem('mandateApplied', { accountId: w.acc.id, version: 2, onchain: {} });
    const t = w.eng.agentTreasury(w.acc.id);
    assert.deepEqual(t.mandates.map((m) => [m.version, m.status]), [[1, 'superseded'], [2, 'active']]);
    assert.equal(w.eng.activeAgentMandate(w.acc.id).terms.maxSlippageBps, 50);
  });
  test('activation needs an active mandate; revocation is mirrored and blocks re-activation', () => {
    const w = world();
    w.app.dispatchSystem('agentControlObserved', { accountId: w.acc.id, revoked: true });
    assert.equal(w.app.dispatch(w.u.id, 'setAgentStatus', { accountId: w.acc.id, status: 'active' }).error.code, 'AGENT');
  });
});

describe('agent economy (§45–54, §129 agent economy tests)', () => {
  const eco = () => { const w = world(); w.app.dispatchSystem('registerAgentAccount', { network: 'local-sim', accountId: '0.0.777', evmAddress: '0x' + 'c'.repeat(40), builderAccounts: ['0.0.111'], providers: [{ id: 'market-signal', name: 'x' }] }); w.eng.economy().startingUsd = 5; return w; };
  test('verified payment → revenue; delivery only after settlement; duplicates are idempotent', () => {
    const w = eco();
    assert.equal(w.app.dispatchSystem('economyPaymentVerified', { serviceId: 'treasury-health-report', payer: '0.0.222', asset: 'USDC', amount: 250000, usd: 0.25 }).error.code, 'SETTLEMENT_UNVERIFIED');
    const p = w.app.dispatchSystem('economyPaymentVerified', { serviceId: 'treasury-health-report', payer: '0.0.222', asset: 'USDC', amount: 250000, usd: 0.25, txId: '0.0.222@1.1', network: 'hedera:testnet' }).result;
    w.app.dispatchSystem('economyPaymentVerified', { serviceId: 'treasury-health-report', payer: '0.0.222', asset: 'USDC', amount: 250000, usd: 0.25, txId: '0.0.222@1.1', network: 'hedera:testnet' });
    assert.equal(w.eng.economy().payments.length, 1);
    assert.ok(w.app.dispatchSystem('economyServiceDelivered', { paymentId: p.id, outputHash: 'h' }).ok);
    assert.equal(w.eng.economySummary().revenue, 0.25);
  });
  test('self-payments and customer treasury funds are never revenue; builder payments are reported separately', () => {
    const w = eco();
    assert.equal(w.app.dispatchSystem('economyPaymentVerified', { payer: '0.0.777', asset: 'USDC', amount: 1, usd: 1, txId: 'a' }).ok, false);
    assert.equal(w.app.dispatchSystem('economyPaymentVerified', { payer: '0x' + 'a'.repeat(40), asset: 'USDC', amount: 1, usd: 1, txId: 'b' }).ok, false);
    w.app.dispatchSystem('economyPaymentVerified', { payer: '0.0.111', asset: 'USDC', amount: 1e6, usd: 1, txId: 'c' });
    const s = w.eng.economySummary(); assert.equal(s.revenue, 0); assert.equal(s.builderRevenue, 1);
  });
  test('input purchases respect approval, per-request and daily budgets; the agent cannot raise its budget', () => {
    const w = eco();
    assert.equal(w.eng.authorizePurchase({ providerId: 'unknown', usdAmount: 0.01 }).ok, false);
    assert.equal(w.eng.authorizePurchase({ providerId: 'market-signal', usdAmount: 1 }).ok, false);
    assert.equal(w.eng.authorizePurchase({ providerId: 'market-signal', usdAmount: 0.01 }).ok, true);
    assert.throws(() => w.eng.setAgentBudget({ type: 'agent', id: 'agent_orchestrator' }, { dailyDataUsd: 1000 }), /never increase its own budget/);
    w.app.dispatchSystem('economyPurchaseRecorded', { kind: 'data', providerId: 'market-signal', asset: 'USDC', amount: 10000, usd: 0.01, txId: 'd' });
    assert.equal(w.eng.economySummary().expenses, 0.01);
  });
  test('adaptive economics: low runway → conserve mode raises prices and halves the data budget', () => {
    const w = eco(); w.eng.economy().startingUsd = 0.05;
    for (let i = 0; i < 3; i++) w.app.dispatchSystem('economyPurchaseRecorded', { kind: 'data', providerId: 'market-signal', asset: 'USDC', amount: 10000, usd: 0.01, txId: `x${i}` });
    const p = w.eng.economyPolicy(); assert.equal(p.mode, 'conserve'); assert.equal(p.priceMultiplier, 1.5);
    assert.equal(w.eng.priceFor('treasury-health-report').price, 375000);
  });
});

describe('operating reserve is held in USDC, not in whichever token is listed first', () => {
  test('happy: with WHBAR listed first the reserve still comes out of USDC', () => {
    const w = world(); const c = w.chain();
    const reordered = { ...c, tokens: { WHBAR: c.tokens.WHBAR, USDC: c.tokens.USDC } };
    const s = w.eng.eligibleSurplus(w.acc.id, reordered);
    assert.ok(s.USDC.reserve > 0, 'USDC carries the reserve');
    assert.equal(s.WHBAR.reserve, 0, 'WHBAR carries none');
    assert.equal(s.USDC.eligible, w.eng.eligibleSurplus(w.acc.id, c).USDC.eligible, 'token order does not change the answer');
  });
  test('sad: with no USDC at all the reserve falls back to the first token rather than disappearing', () => {
    const w = world(); const c = w.chain();
    const s = w.eng.eligibleSurplus(w.acc.id, { ...c, tokens: { WHBAR: c.tokens.WHBAR } });
    assert.ok(s.WHBAR.reserve > 0);
  });
});
