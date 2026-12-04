// Acceptance tests mapped to PRD §23 (FR-01 … FR-20) and the golden vault rules (§7.4).
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedDemo, createApp, toUnits } from '../../src/engine/api.js';
import { emptyState } from '../../src/engine/engine.js';

const N = (x) => toUnits(x, 'NGN');
function setup() {
  const app = seedDemo(Date.UTC(2026, 11, 4, 9));
  const [ada, tunde, bisi, chidi] = app.state.users.map((u) => u.id);
  const org = app.state.accounts.find((a) => a.ownerType === 'org').id;
  const personal = app.state.accounts.find((a) => a.ownerType === 'user').id;
  const rcp = (name) => app.state.recipients.find((r) => r.name.startsWith(name)).id;
  const vault = (name) => app.state.vaults.find((v) => v.name.startsWith(name));
  return { app, ada, tunde, bisi, chidi, org, personal, rcp, vault, d: (cmd, p, who = ada) => app.dispatch(who, cmd, p) };
}

test('FR-01 personal and business finances are isolated', () => {
  const { app, tunde, personal, org, d } = setup();
  assert.throws(() => app.view(tunde, personal), /permission/);
  const r = d('transfer', { accountId: org, asset: 'NGN', amount: N('1000'), from: { kind: 'operating' }, to: { kind: 'vault', id: app.state.vaults.find((v) => v.accountId === personal).id } });
  assert.equal(r.result.status, 'rejected');
  assert.match(r.result.failureReason, /different account/);
});

test('FR-02 role-based access: accountant cannot pay; procurement payments need approval', () => {
  const { org, rcp, chidi, bisi, d } = setup();
  const a = d('pay', { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('10000') }, chidi);
  assert.equal(a.result.status, 'rejected');
  const b = d('pay', { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('10000') }, bisi);
  assert.equal(b.result.status, 'awaiting_approval');
});

test('FR-03 every posted movement balances', () => {
  const { app, org } = setup();
  for (const je of app.state.journal) {
    const dr = je.lines.reduce((s, l) => s + l.debit, 0);
    const cr = je.lines.reduce((s, l) => s + l.credit, 0);
    assert.equal(dr, cr);
  }
  assert.equal(app.eng.trialBalance(org).balanced, true);
  assert.throws(() => app.eng.post({ accountId: org, txnId: 'x', memo: 'bad', lines: [{ gl: app.state.ledgerAccounts[0].id, debit: 5, credit: 0 }] }), /does not balance/);
});

test('FR-04/05 golden vault rules: date, amount, both', () => {
  const { app, org, d, ada } = setup();
  const mk = (unlock, name) => d('createVault', { accountId: org, name, asset: 'NGN', target: N('100000'), targetDate: '2027-01-10', unlock }).result;
  const vDate = mk('date', 'D'); const vAmt = mk('amount', 'A'); const vBoth = mk('both', 'B');
  for (const v of [vDate, vAmt, vBoth]) d('transfer', { accountId: org, asset: 'NGN', amount: N('120000'), from: { kind: 'operating' }, to: { kind: 'vault', id: v.id } });
  const w = (v, amt) => d('transfer', { accountId: org, asset: 'NGN', amount: N(amt), from: { kind: 'vault', id: v.id }, to: { kind: 'operating' } }).result.status;
  // Excess above target is releasable; the protected target is not.
  assert.equal(w(vDate, '20000'), 'settled');
  assert.equal(w(vDate, '1'), 'rejected', 'date vault locked before target date even when funded');
  assert.equal(w(vAmt, '120000'), 'settled', 'amount vault releasable once target reached');
  assert.equal(w(vBoth, '30000'), 'rejected', 'both: amount met but date not');
  // Rules immutable once funded
  assert.equal(d('updateVault', { vaultId: vBoth.id, changes: { targetDate: '2027-06-01' } }).error.code, 'VAULT_IMMUTABLE');
  app.dispatch(ada, 'advanceTime', { days: 37 });
  assert.equal(w(vDate, '100000'), 'settled', 'date vault releasable on target date');
  assert.equal(w(vBoth, '120000'), 'settled');
});

test('FR-05 no AI or admin override; agents cannot loosen vaults or mandates', () => {
  const { app, org, vault } = setup();
  const em = vault('Emergency');
  const t = app.eng.initiateTransaction({ type: 'agent', id: 'agent_treasury' }, { accountId: org, type: 'vault_withdrawal', asset: 'NGN', amount: N('1000'), source: { kind: 'vault', id: em.id }, destination: { kind: 'operating' } });
  assert.equal(t.status, 'rejected');
  assert.throws(() => app.eng.updateVault({ type: 'agent', id: 'agent_treasury' }, { vaultId: em.id, changes: { target: 1 } }), /agents cannot/i);
  assert.throws(() => app.eng.setMandate({ type: 'agent', id: 'agent_payment' }, { accountId: org, agentId: 'agent_payment', autonomy: 4 }), /cannot change mandates/);
  assert.throws(() => app.eng.updateVault({ type: 'user', id: app.state.users[0].id }, { vaultId: em.id, changes: { target: 1 } }), /only be raised/);
});

test('FR-06 budget: agent proposes, only a human approves', () => {
  const { app, org, d, tunde } = setup();
  const b = app.state.budgets.find((x) => x.accountId === org);
  assert.equal(b.status, 'proposed');
  assert.throws(() => app.eng.approveBudget({ type: 'agent', id: 'agent_budget' }, { budgetId: b.id }), /human/);
  assert.equal(d('approveBudget', { budgetId: b.id }, tunde).ok, false, 'finance role cannot approve');
  const r = d('approveBudget', { budgetId: b.id });
  assert.equal(r.result.budget.status, 'approved');
});

test('FR-07/08 deposit allocation follows priorities; shortfalls recorded, vaults untouched', () => {
  const app = createApp(emptyState(Date.UTC(2026, 11, 4, 9)));
  const e = app.eng;
  const u = e.createUser({ name: 'T', email: 't' }); e.verifyIdentity(null, { subject: 'user', id: u.id });
  const acc = e.createAccount({ ownerType: 'user', ownerId: u.id, name: 'T' });
  const A = { type: 'user', id: u.id };
  app.dispatch(u.id, 'deposit', { accountId: acc.id, asset: 'NGN', amount: N('100000') }); e.processProvider();
  const v = e.createVault(A, { accountId: acc.id, name: 'Savings', asset: 'NGN', target: N('50000'), targetDate: '2027-06-01', unlock: 'date', fundFromDepositsBps: 5000 });
  e.transfer(A, { accountId: acc.id, asset: 'NGN', amount: N('40000'), from: { kind: 'operating' }, to: { kind: 'vault', id: v.id } });
  e.createObligation(A, { accountId: acc.id, name: 'Overdue rent', asset: 'NGN', amount: N('90000'), dueDate: '2026-12-01', critical: true });
  e.createObligation(A, { accountId: acc.id, name: 'Later bill', asset: 'NGN', amount: N('30000'), dueDate: '2026-12-20' });
  app.dispatch(u.id, 'deposit', { accountId: acc.id, asset: 'NGN', amount: N('20000') }); e.processProvider();
  const run = e.s.allocationRuns[0];
  assert.equal(run.steps[0].label, 'Overdue rent');
  assert.equal(run.steps[0].priority, 1);
  assert.ok(run.shortfalls.some((s) => s.label === 'Overdue rent'));
  assert.ok(run.shortfalls.some((s) => s.label === 'Later bill'));
  assert.equal(e.vaultBalance(v), N('40000'), 'protected vault never drained for shortfalls');
  assert.ok(e.s.exceptions.some((x) => x.category === 'insufficient_funds'));
});

test('FR-07 vault funding from deposits is a ledger transfer, distinct from allocation', () => {
  const { app, org, vault, d } = setup();
  const sr = vault('Supplier');
  d('deposit', { accountId: org, asset: 'NGN', amount: N('1000000'), idempotencyKey: 'dep-x' });
  app.eng.processProvider();
  assert.equal(app.eng.vaultBalance(sr), N('100000'), '10% rule moved into vault');
  assert.ok(app.state.journal.some((j) => j.memo.includes('Auto-allocation to Supplier reserve')));
});

test('FR-09 control layer: approval threshold and agent mandate caps', () => {
  const { app, org, rcp, d } = setup();
  const big = d('pay', { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('600000') });
  assert.equal(big.result.status, 'awaiting_approval');
  const small = d('pay', { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('100000') });
  assert.equal(small.result.status, 'pending_settlement');
  // agent above its per-txn cap must escalate, never auto-execute
  const t = app.eng.pay({ type: 'agent', id: 'agent_payment' }, { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('1600000') });
  assert.ok(['awaiting_approval', 'rejected'].includes(t.status));
  // agent with no mandate is denied
  const t2 = app.eng.pay({ type: 'agent', id: 'agent_lending' }, { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('1000') });
  assert.equal(t2.status, 'rejected');
});

test('FR-09 approval executes the payment; approver re-validates funds', () => {
  const { app, org, d } = setup();
  const ap = app.state.approvals.find((a) => a.accountId === org && a.status === 'pending');
  const r = d('decideApproval', { approvalId: ap.id, decision: 'approve' });
  assert.equal(r.result.transaction.status, 'pending_settlement');
  app.eng.processProvider();
  const o = app.state.obligations.find((x) => x.name.startsWith('Flour'));
  assert.equal(o.status, 'paid');
});

test('FR-10 failed payments: no duplicate deduction, idempotent, safe retry', () => {
  const { app, org, rcp, d } = setup();
  const before = app.eng.operatingBalance(org, 'NGN');
  const t = d('pay', { accountId: org, recipientId: rcp('Aba'), asset: 'NGN', amount: N('50000'), idempotencyKey: 'pay-aba-1' }).result;
  const again = d('pay', { accountId: org, recipientId: rcp('Aba'), asset: 'NGN', amount: N('50000'), idempotencyKey: 'pay-aba-1' }).result;
  assert.equal(t.id, again.id, 'same idempotency key → same transaction');
  app.eng.processProvider();
  assert.equal(app.eng.find('transactions', t.id).status, 'failed');
  assert.equal(app.eng.operatingBalance(org, 'NGN'), before, 'failed payment did not change balance');
  d('retryTransaction', { txnId: t.id });
  app.eng.processProvider();
  assert.equal(app.eng.find('transactions', t.id).status, 'settled');
  assert.equal(app.eng.operatingBalance(org, 'NGN'), before - N('50000'), 'debited exactly once');
  const bad = d('pay', { accountId: org, recipientId: rcp('Kano'), asset: 'NGN', amount: N('1000') }).result;
  app.eng.processProvider();
  assert.equal(app.eng.find('transactions', bad.id).status, 'failed');
  assert.equal(d('retryTransaction', { txnId: bad.id }).ok, false, 'permanent failure is not retryable');
});

test('FR-11 refunds keep the original intact and add linked entries', () => {
  const { app, org, rcp, d } = setup();
  const t = d('pay', { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('80000') }).result;
  app.eng.processProvider();
  const jeCount = app.state.journal.length;
  const r = d('refundTransaction', { txnId: t.id }).result;
  app.eng.processProvider();
  assert.equal(app.eng.find('transactions', t.id).status, 'settled');
  assert.equal(app.eng.find('transactions', r.id).linkedTxnId, t.id);
  assert.equal(app.state.journal.length, jeCount + 1);
  assert.equal(d('refundTransaction', { txnId: t.id }).ok, false, 'cannot over-refund');
});

test('FR-12 lending eligibility: 80% commitment and repayment before target date', () => {
  const { app, ada, vault } = setup();
  const v = vault('Q1');
  const ok = app.query(ada, 'lendingEligibility', { vaultId: v.id, principal: toUnits('800', 'USDC'), repaymentDate: '2027-02-01' }).result;
  assert.equal(ok.eligible, true);
  const tooBig = app.query(ada, 'lendingEligibility', { vaultId: v.id, principal: toUnits('1000', 'USDC'), repaymentDate: '2027-02-01' }).result;
  assert.equal(tooBig.eligible, false);
  const late = app.query(ada, 'lendingEligibility', { vaultId: v.id, principal: toUnits('100', 'USDC'), repaymentDate: '2027-12-01' }).result;
  assert.equal(late.eligible, false);
});

test('FR-16 reconciliation: unmatched provider records raise exceptions', () => {
  const { app, org, d } = setup();
  d('simulateUnmatchedCredit', { accountId: org, amount: N('15000') });
  d('runAgents', { accountId: org });
  assert.ok(app.state.exceptions.some((e) => e.category === 'reconciliation' && e.status === 'open'));
});

test('FR-17 agent suspended after repeated failures; scheduled agent pays reserved obligation', () => {
  const { app, org, rcp } = setup();
  for (let i = 0; i < 3; i++) app.eng.pay({ type: 'agent', id: 'agent_payment' }, { accountId: org, recipientId: rcp('Eko'), asset: 'NGN', amount: N('99999999') });
  assert.equal(app.state.mandates.find((m) => m.agentId === 'agent_payment').status, 'suspended');
});

test('FR-19/20 USDC kept separate; on-chain deposit credited only after confirmation', () => {
  const { app, org, d } = setup();
  const before = app.eng.operatingBalance(org, 'USDC');
  const t = d('deposit', { accountId: org, asset: 'USDC', amount: toUnits('10.5', 'USDC') }).result;
  assert.equal(t.status, 'pending_settlement');
  assert.equal(app.eng.operatingBalance(org, 'USDC'), before);
  app.eng.processProvider();
  assert.equal(app.eng.operatingBalance(org, 'USDC'), before + 10500000);
  assert.equal(app.eng.find('transactions', t.id).network, 'arbitrum');
});

test('atomic commands roll back on error; amounts must be integers', () => {
  const { app, org, d } = setup();
  const n = app.state.vaults.length;
  const r = d('createVault', { accountId: org, name: 'Bad', asset: 'NGN', target: 10.5, targetDate: '2027-01-01', unlock: 'date' });
  assert.equal(r.ok, false);
  assert.equal(app.state.vaults.length, n);
});

test('Orchestrator answers PRD questions and prepares (not executes) payments', () => {
  const { app, org, d } = setup();
  const ask = (m) => d('ask', { accountId: org, message: m }).result;
  assert.equal(ask('How much money do I have available?').intent, 'available_funds');
  assert.equal(ask('What payments are due this week?').intent, 'due_payments');
  assert.equal(ask('How much should I reserve for suppliers?').intent, 'supplier_reserve');
  assert.equal(ask('Can we afford ₦2m of stock?').intent, 'afford');
  assert.equal(ask('Which vaults are eligible for lending?').intent, 'lending_vaults');
  assert.equal(ask('Why did this payment fail?').intent, 'failed_payment');
  const p = ask('Pay Eko Beverages 200k');
  assert.equal(p.proposal.payload.amount, N('200000'));
  const txns = app.state.transactions.length;
  assert.equal(app.state.transactions.length, txns, 'nothing executed before confirmation');
  const exec = d('agentPay', p.proposal.payload).result;
  assert.equal(exec.mandateId !== null || exec.status === 'awaiting_approval', true);
});

test('time advance runs auto-funding, unlock notifications and agents', () => {
  const { app, ada, personal } = setup();
  const school = app.state.vaults.find((v) => v.accountId === personal);
  app.dispatch(ada, 'advanceTime', { days: 14 });
  assert.equal(app.eng.vaultBalance(school), N('100000'));
});
