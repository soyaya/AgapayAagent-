import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { demo, N } from '../helpers.js';

describe('RBAC matrix (who can do what in an organization)', () => {
  const t = demo();
  const roles = { owner: t.ada, finance: t.tunde, procurement: t.bisi, accountant: t.chidi, director: t.addUser('Dayo', 'director'), operations: t.addUser('Ope', 'operations'), branch_manager: t.addUser('Bola', 'branch_manager') };
  const outsider = t.addUser('Stranger');
  const emergency = t.vault('Emergency').id;
  const actions = {
    pay: (u) => t.d('pay', { accountId: t.org, recipientId: t.rcp('Eko'), asset: 'NGN', amount: N('1000') }, u),
    deposit: (u) => t.d('deposit', { accountId: t.org, asset: 'NGN', amount: N('1000') }, u),
    fundVault: (u) => t.d('transfer', { accountId: t.org, asset: 'NGN', amount: N('10'), from: { kind: 'operating' }, to: { kind: 'vault', id: emergency } }, u),
    createVault: (u) => t.d('createVault', { accountId: t.org, name: 'R', asset: 'NGN', target: 100, targetDate: '2027-06-01', unlock: 'date' }, u),
    addRecipient: (u) => t.d('addRecipient', { accountId: t.org, name: 'S', bank: 'B', accountNumber: '0123456789' }, u),
    obligation: (u) => t.d('createObligation', { accountId: t.org, name: 'O', asset: 'NGN', amount: 100, dueDate: '2027-01-05' }, u),
    runAgents: (u) => t.d('runAgents', { accountId: t.org }, u),
    setMandate: (u) => t.d('setMandate', { accountId: t.org, agentId: 'agent_lending', autonomy: 1 }, u),
    settings: (u) => t.d('updateSettings', { accountId: t.org, approvalThreshold: { NGN: N('400000') } }, u),
  };
  // outcome: 'ok' (executed/queued), 'approval' (queued for sign-off), 'deny'
  const expected = {
    owner: { pay: 'ok', deposit: 'ok', fundVault: 'ok', createVault: 'ok', addRecipient: 'ok', obligation: 'ok', runAgents: 'ok', setMandate: 'ok', settings: 'ok' },
    director: { pay: 'ok', deposit: 'ok', fundVault: 'ok', createVault: 'ok', addRecipient: 'ok', obligation: 'ok', runAgents: 'ok', setMandate: 'deny', settings: 'deny' },
    finance: { pay: 'ok', deposit: 'ok', fundVault: 'ok', createVault: 'ok', addRecipient: 'ok', obligation: 'ok', runAgents: 'ok', setMandate: 'deny', settings: 'deny' },
    procurement: { pay: 'approval', deposit: 'deny', fundVault: 'deny', createVault: 'deny', addRecipient: 'ok', obligation: 'ok', runAgents: 'deny', setMandate: 'deny', settings: 'deny' },
    accountant: { pay: 'deny', deposit: 'deny', fundVault: 'deny', createVault: 'deny', addRecipient: 'deny', obligation: 'deny', runAgents: 'ok', setMandate: 'deny', settings: 'deny' },
    operations: { pay: 'deny', deposit: 'deny', fundVault: 'deny', createVault: 'deny', addRecipient: 'deny', obligation: 'ok', runAgents: 'deny', setMandate: 'deny', settings: 'deny' },
    branch_manager: { pay: 'deny', deposit: 'deny', fundVault: 'deny', createVault: 'deny', addRecipient: 'deny', obligation: 'deny', runAgents: 'deny', setMandate: 'deny', settings: 'deny' },
  };
  const outcome = (r) => (!r.ok ? 'deny' : r.result?.status === 'rejected' ? 'deny' : r.result?.status === 'awaiting_approval' ? 'approval' : 'ok');
  for (const [role, uid] of Object.entries(roles)) {
    for (const [action, fn] of Object.entries(actions)) {
      test(`${role} → ${action}: ${expected[role][action]}`, () => assert.equal(outcome(fn(uid)), expected[role][action]));
    }
  }
  test('outsiders cannot see or touch the organization', () => {
    assert.throws(() => t.app.view(outsider, t.org), /permission/);
    for (const fn of Object.values(actions)) assert.equal(outcome(fn(outsider)), 'deny');
    const rec = t.app.state.recommendations.find((r) => r.accountId === t.org);
    assert.equal(t.d('dismissRecommendation', { recommendationId: rec.id }, outsider).ok, false);
    assert.equal(t.d('markRead', { accountId: t.org }, outsider).ok, false);
    assert.equal(t.d('ask', { accountId: t.org, message: 'how much' }, outsider).ok, false);
  });
  test('view model hides journal and audit from roles without bookkeeping rights', () => {
    assert.equal(t.app.view(t.bisi, t.org).journal.length, 0);
    assert.equal(t.app.view(t.bisi, t.org).audit.length, 0);
    assert.ok(t.app.view(t.chidi, t.org).journal.length > 0);
    assert.ok(t.app.view(t.chidi, t.org).audit.length > 0);
  });
});

describe('membership & identity governance', () => {
  test('ownership cannot be removed, assigned, or held by a non-existent user', () => {
    const t = demo();
    assert.equal(t.d('addMember', { orgId: t.orgId, userId: t.ada, role: 'operations' }).error.code, 'FORBIDDEN');
    assert.equal(t.d('addMember', { orgId: t.orgId, userId: t.tunde, role: 'owner' }).error.code, 'INVALID_ROLE');
    assert.equal(t.d('addMember', { orgId: t.orgId, userId: 'usr_9999', role: 'finance' }).error.code, 'NOT_FOUND');
    assert.equal(t.d('addMember', { orgId: t.orgId, userId: t.tunde, role: 'janitor' }).error.code, 'INVALID_ROLE');
    assert.equal(t.d('addMember', { orgId: t.orgId, userId: t.chidi, role: 'director' }, t.tunde).error.code, 'FORBIDDEN');
    assert.ok(t.d('addMember', { orgId: t.orgId, userId: t.chidi, role: 'director' }).ok);
  });
  test('KYC/KYB: only self or org owner; agents never', () => {
    const t = demo();
    assert.equal(t.d('verifyIdentity', { subject: 'org', id: t.orgId }, t.chidi).error.code, 'FORBIDDEN');
    assert.equal(t.d('verifyIdentity', { subject: 'user', id: t.ada }, t.chidi).error.code, 'FORBIDDEN');
    assert.ok(t.d('verifyIdentity', { subject: 'user', id: t.chidi }, t.chidi).ok);
    assert.equal(t.d('verifyIdentity', { subject: 'planet', id: 'x' }).error.code, 'VALIDATION');
    assert.throws(() => t.eng.verifyIdentity({ type: 'agent', id: 'agent_monitor' }, { subject: 'org', id: t.orgId }), /Agents cannot/);
  });
});

describe('approvals', () => {
  test('maker-checker: a director cannot approve their own request; owner can', () => {
    const t = demo(); const dir = t.addUser('Dayo', 'director');
    t.eng.find('accounts', t.org).settings.approvalThreshold.NGN = N('100');
    const tx = t.d('pay', { accountId: t.org, recipientId: t.rcp('Eko'), asset: 'NGN', amount: N('500') }, dir).result;
    const ap = t.app.state.approvals.find((a) => a.txnId === tx.id);
    assert.match(t.d('decideApproval', { approvalId: ap.id, decision: 'approve' }, dir).error.message, /own request/);
    assert.equal(t.d('decideApproval', { approvalId: ap.id, decision: 'approve' }, t.tunde).error.code, 'FORBIDDEN', 'finance cannot approve');
    assert.equal(t.d('decideApproval', { approvalId: ap.id, decision: 'approv' }).error.code, 'VALIDATION');
    assert.equal(t.d('decideApproval', { approvalId: ap.id, decision: 'approve' }).result.transaction.status, 'pending_settlement');
    assert.equal(t.d('decideApproval', { approvalId: ap.id, decision: 'reject' }).error.code, 'APPROVAL', 'cannot decide twice');
  });
  test('approval re-validates funds at execution time', () => {
    const t = demo();
    const ap = t.app.state.approvals.find((a) => a.status === 'pending' && a.accountId === t.org);
    // drain free funds so the approved payment can no longer be covered
    t.eng.find('accounts', t.org).settings.perTxnLimit.NGN = N('100000000');
    for (const o of t.app.state.allocations) o.status = 'released';
    const free = t.eng.freeOperating(t.org, 'NGN');
    t.d('transfer', { accountId: t.org, asset: 'NGN', amount: free, from: { kind: 'operating' }, to: { kind: 'vault', id: t.vault('Emergency').id } });
    const r = t.d('decideApproval', { approvalId: ap.id, decision: 'approve' });
    assert.equal(r.result.transaction.status, 'rejected');
    assert.match(r.result.transaction.failureReason, /available/);
  });
  test('reject cancels the transaction; nothing is debited', () => {
    const t = demo(); const before = t.eng.operatingBalance(t.org, 'NGN');
    const ap = t.app.state.approvals.find((a) => a.status === 'pending');
    t.d('decideApproval', { approvalId: ap.id, decision: 'reject' });
    t.eng.processProvider();
    assert.equal(t.eng.find('transactions', ap.txnId).status, 'cancelled');
    assert.equal(t.eng.operatingBalance(t.org, 'NGN'), before);
  });
  test('limits: per-transaction limit denies outright; daily limit and threshold escalate', () => {
    const t = demo(); const s = t.eng.find('accounts', t.org).settings;
    s.perTxnLimit.NGN = N('300000'); s.dailyLimit.NGN = N('250000'); s.approvalThreshold.NGN = N('200000');
    const pay = (amt) => t.d('pay', { accountId: t.org, recipientId: t.rcp('Eko'), asset: 'NGN', amount: N(amt) }).result;
    assert.equal(pay('300001').status, 'rejected');
    const a = pay('200001'); assert.equal(a.status, 'awaiting_approval');
    assert.ok(t.app.state.approvals.find((x) => x.txnId === a.id).reasons.some((r) => /threshold/.test(r)));
    assert.equal(pay('150000').status, 'pending_settlement');
    const c = pay('150000'); assert.equal(c.status, 'awaiting_approval');
    assert.ok(t.app.state.approvals.find((x) => x.txnId === c.id).reasons.some((r) => /Daily limit/.test(r)));
  });
  test('settings validation', () => {
    const t = demo();
    assert.equal(t.d('updateSettings', { accountId: t.org, dailyLimit: { NGN: -1 } }).error.code, 'VALIDATION');
    assert.equal(t.d('updateSettings', { accountId: t.org, dailyLimit: { NGN: 1.5 } }).ok, false);
    assert.equal(t.d('updateSettings', { accountId: t.org, dailyLimit: { EUR: 100 } }).error.code, 'ASSET');
  });
});

describe('agent mandates (PRD §13.3)', () => {
  const agent = { type: 'agent', id: 'agent_payment' };
  const pay = (t, amt, extra = {}) => t.eng.pay(agent, { accountId: t.org, recipientId: t.rcp('Eko'), asset: 'NGN', amount: N(amt), ...extra });
  test('autonomy 3 within caps executes automatically and records the mandate', () => {
    const t = demo(); const r = pay(t, '10000');
    assert.equal(r.status, 'pending_settlement'); assert.ok(r.mandateId);
    assert.equal(r.authorization.method, 'agent_mandate');
  });
  test('outside caps escalates to a human (never auto-executes)', () => {
    const t = demo(); const r = pay(t, '1600000');
    assert.equal(r.status, 'awaiting_approval');
  });
  test('outside caps with escalation disabled is denied', () => {
    const t = demo();
    t.d('setMandate', { accountId: t.org, agentId: 'agent_payment', autonomy: 3, actions: ['pay'], maxPerTxn: { NGN: N('1000') }, dailyCap: { NGN: N('1000') }, monthlyCap: { NGN: N('1000') }, escalateOutsideMandate: false });
    assert.equal(pay(t, '5000').status, 'rejected');
  });
  test('autonomy 1 denies; autonomy 2 always asks', () => {
    const t = demo();
    const set = (autonomy) => t.d('setMandate', { accountId: t.org, agentId: 'agent_payment', autonomy, actions: ['pay'], maxPerTxn: { NGN: N('50000') }, dailyCap: { NGN: N('50000') }, monthlyCap: { NGN: N('50000') } });
    set(1); assert.equal(pay(t, '100').status, 'rejected');
    set(2); assert.equal(pay(t, '100').status, 'awaiting_approval');
  });
  test('action not in mandate, recipient allow-list, expiry, no mandate', () => {
    const t = demo();
    t.d('setMandate', { accountId: t.org, agentId: 'agent_payment', autonomy: 3, actions: ['pay_obligation'], maxPerTxn: { NGN: N('50000') }, dailyCap: { NGN: N('50000') }, monthlyCap: { NGN: N('50000') } });
    assert.match(pay(t, '100').failureReason, /does not permit/);
    t.d('setMandate', { accountId: t.org, agentId: 'agent_payment', autonomy: 3, actions: ['pay'], maxPerTxn: { NGN: N('50000') }, dailyCap: { NGN: N('50000') }, monthlyCap: { NGN: N('50000') }, allowedRecipientIds: [t.rcp('Lagos')] });
    assert.equal(pay(t, '100').status, 'awaiting_approval');
    t.d('setMandate', { accountId: t.org, agentId: 'agent_payment', autonomy: 3, actions: ['pay'], maxPerTxn: { NGN: N('50000') }, dailyCap: { NGN: N('50000') }, monthlyCap: { NGN: N('50000') }, expiresAt: '2026-12-05' });
    t.eng.advanceTime(2);
    assert.match(pay(t, '100').failureReason, /no active mandate/);
    assert.match(t.eng.pay({ type: 'agent', id: 'agent_lending' }, { accountId: t.org, recipientId: t.rcp('Eko'), asset: 'NGN', amount: 100 }).failureReason, /no active mandate/);
  });
  test('daily cap accumulates across agent payments', () => {
    const t = demo(); t.eng.find('accounts', t.org).settings.approvalThreshold.NGN = N('5000000'); // isolate the agent's own cap
    assert.equal(pay(t, '1400000').status, 'pending_settlement');
    assert.equal(pay(t, '1200000').status, 'awaiting_approval', '2.6m > 2.5m daily cap');
  });
  test('suspension after 3 consecutive failures; a success resets; owner re-enable resets', () => {
    const t = demo(); const m = t.app.state.mandates.find((x) => x.agentId === 'agent_payment');
    pay(t, '99999999'); pay(t, '99999999'); pay(t, '100'); pay(t, '99999999');
    assert.equal(m.status, 'active');
    pay(t, '99999999'); pay(t, '99999999');
    assert.equal(m.status, 'suspended');
    assert.ok(t.app.state.exceptions.some((e) => e.category === 'agent_suspended'));
    assert.match(pay(t, '100').failureReason, /no active mandate/);
    t.d('setMandate', { accountId: t.org, agentId: 'agent_payment', autonomy: 3, actions: ['pay'], maxPerTxn: { NGN: N('50000') }, dailyCap: { NGN: N('50000') }, monthlyCap: { NGN: N('50000') } });
    assert.equal(m.failures, 0); assert.equal(pay(t, '100').status, 'pending_settlement');
  });
  test('agents can never approve, change mandates, change vault rules, approve budgets', () => {
    const t = demo(); const ap = t.app.state.approvals.find((a) => a.status === 'pending');
    assert.throws(() => t.eng.decideApproval(agent, { approvalId: ap.id, decision: 'approve' }), /human/);
    assert.throws(() => t.eng.setMandate(agent, { accountId: t.org, agentId: 'agent_payment', autonomy: 4 }), /cannot change mandates/);
    assert.throws(() => t.eng.approveBudget(agent, { budgetId: t.app.state.budgets[0].id }), /human/);
  });
  test('mandate input validation', () => {
    const t = demo(); const base = { accountId: t.org, agentId: 'agent_payment', autonomy: 3, actions: ['pay'] };
    for (const [p, re] of [[{ autonomy: 5 }, /1–4/], [{ actions: ['launch'] }, /Unknown agent action/], [{ maxPerTxn: { NGN: 1.5 } }, /integer/], [{ maxPerTxn: { NGN: -1 } }, /negative/], [{ maxPerTxn: { BTC: 1 } }, /Unsupported/], [{ expiresAt: 'never' }, /valid date/], [{ status: 'zombie' }, /active or suspended/], [{ agentId: 'agent_x' }, /Unknown agent/], [{ allowedRecipientIds: ['rcp_9999'] }, /not found/]]) {
      const r = t.d('setMandate', { ...base, ...p });
      assert.equal(r.ok, false, JSON.stringify(p)); assert.match(r.error.message, re);
    }
    assert.equal(t.d('setMandate', base, t.tunde).error.code, 'FORBIDDEN', 'only the owner');
  });
});
