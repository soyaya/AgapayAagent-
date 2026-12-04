// Command/query façade shared by the HTTP server and the standalone browser build.
import { Engine, DomainError, emptyState, AGENTS, ROLE_PERMISSIONS, describeTxn, iso } from './engine.js';
import * as agents from './agents.js';
import { format, toUnits, fromUnits, ASSETS, MoneyError, assertAmount } from './money.js';

export function createApp(state) {
  const eng = new Engine(state);
  const runAgents = (e) => agents.runAllAgents(e);

  const actorFor = (userId) => {
    const u = eng.s.users.find((x) => x.id === userId);
    if (!u) throw new DomainError('AUTH', 'Unknown user');
    return { type: 'user', id: u.id };
  };

  const commands = {
    deposit: (a, p) => eng.deposit(a, p),
    pay: (a, p) => eng.pay(a, p),
    transfer: (a, p) => eng.transfer(a, p),
    createVault: (a, p) => eng.createVault(a, p),
    updateVault: (a, p) => eng.updateVault(a, p),
    addRecipient: (a, p) => eng.addRecipient(a, p),
    createObligation: (a, p) => {
      const o = eng.createObligation(a, p);
      eng.runAllocation(o.accountId, o.asset, { kind: 'obligation_created', obligationId: o.id });
      return o;
    },
    proposeBudget: (a, p) => agents.proposeBudget(eng, a, p),
    updateBudget: (a, p) => eng.updateBudget(a, p),
    approveBudget: (a, p) => eng.approveBudget(a, p),
    decideApproval: (a, p) => eng.decideApproval(a, p),
    retryTransaction: (a, p) => eng.retryTransaction(a, p),
    cancelTransaction: (a, p) => eng.cancelTransaction(a, p),
    refundTransaction: (a, p) => eng.refundTransaction(a, p),
    setMandate: (a, p) => eng.setMandate(a, p),
    resolveException: (a, p) => eng.resolveException(a, p),
    runAllocation: (a, p) => { eng.requireAccess(a, p.accountId, 'budget.manage'); return eng.runAllocation(p.accountId, p.asset, { kind: 'manual', by: a.id }); },
    releaseAllocation: (a, p) => eng.releaseAllocation(a, p),
    advanceTime: (a, p) => eng.advanceTime(p.days ?? 1, runAgents),
    processProvider: () => eng.processProvider(),
    runAgents: (a, p) => { eng.requireAccess(a, p.accountId, 'agent.run'); return agents.runAllAgents(eng, [p.accountId]); },
    ask: (a, p) => agents.ask(eng, a, p),
    // Confirmed chat proposal: executed by the Payment Agent under its mandate.
    agentPay: (a, p) => {
      eng.requireAccess(a, p.accountId, 'pay');
      const t = eng.pay(agents.agentActor('agent_payment'), { ...p, memo: `${p.memo || ''} (confirmed by ${a.id})` });
      return t;
    },
    applyRecommendation: (a, p) => {
      const r = eng.find('recommendations', p.recommendationId, 'Recommendation');
      eng.requireAccess(a, r.accountId, 'view');
      if (r.status !== 'open') throw new DomainError('REC', `This recommendation was already ${r.status}`);
      if (!r.action) throw new DomainError('REC', 'This recommendation has no action');
      const res = commands[r.action.command](a, r.action.payload);
      if (res && res.status === 'rejected') return res; // stays open; the control layer said no
      r.status = 'applied'; r.appliedBy = a.id;
      return res;
    },
    dismissRecommendation: (a, p) => {
      const r = eng.find('recommendations', p.recommendationId, 'Recommendation');
      eng.requireAccess(a, r.accountId, 'view');
      r.status = 'dismissed'; r.dismissedBy = a.id;
      return r;
    },
    simulateUnmatchedCredit: (a, p) => {
      eng.requireAccess(a, p.accountId, 'reconcile');
      if (p.amount !== undefined) { assertAmount(p.amount); if (p.amount <= 0) throw new DomainError('VALIDATION', 'Amount must be positive'); }
      const rec = { id: eng.id('prv'), accountId: p.accountId, ref: `PSP-UNK-${eng.s.seq.prv}`, amount: p.amount || 1500000, asset: p.asset || 'NGN', direction: 'in', at: iso(eng.now), status: 'success' };
      eng.s.providerRecords.push(rec);
      return rec;
    },
    verifyIdentity: (a, p) => { const r = eng.verifyIdentity(a, p); eng.s.vaults.forEach((v) => eng.refreshVault(v)); return r; },
    addMember: (a, p) => eng.addMember(a, p),
    updateSettings: (a, p) => {
      const acc = eng.find('accounts', p.accountId);
      if (eng.roleFor(a.id, acc) !== 'owner') throw new DomainError('FORBIDDEN', 'Only the owner can change limits');
      for (const k of ['approvalThreshold', 'perTxnLimit', 'dailyLimit', 'minOperatingBuffer']) {
        for (const [asset, v] of Object.entries(p[k] || {})) {
          if (!acc.assets.includes(asset)) throw new DomainError('ASSET', `Account does not hold ${asset}`);
          assertAmount(v, k);
          if (v < 0) throw new DomainError('VALIDATION', `${k} cannot be negative`);
        }
      }
      for (const k of ['approvalThreshold', 'perTxnLimit', 'dailyLimit', 'minOperatingBuffer']) if (p[k]) Object.assign(acc.settings[k], p[k]);
      eng.audit(a, acc.id, 'settings.update', 'ok', JSON.stringify(p));
      return acc.settings;
    },
    markRead: (a, p) => { eng.requireAccess(a, p.accountId, 'view'); eng.s.notifications.filter((n) => n.accountId === p.accountId).forEach((n) => { n.read = true; }); return true; },
  };

  function dispatch(userId, command, payload = {}) {
    const fn = commands[command];
    if (!fn) return { ok: false, error: { code: 'UNKNOWN_COMMAND', message: `Unknown command ${command}` } };
    const snapshot = JSON.stringify(eng.s);
    try {
      const actor = actorFor(userId);
      const result = fn(actor, payload);
      return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
    } catch (e) {
      // Atomic commands: any domain error rolls back every partial change.
      eng.s = JSON.parse(snapshot);
      if (e instanceof DomainError || e instanceof MoneyError) {
        try { eng.audit({ type: 'user', id: userId }, payload.accountId, command, 'rejected', e.message); } catch { /* ignore */ }
        return { ok: false, error: { code: e.code || 'VALIDATION', message: e.message } };
      }
      return { ok: false, error: { code: 'INTERNAL', message: e.message } };
    }
  }

  function me(userId) {
    const u = eng.s.users.find((x) => x.id === userId);
    return { user: u, accounts: eng.accessibleAccounts(userId), users: eng.s.users, today: eng.today };
  }

  function view(userId, accountId) {
    const actor = actorFor(userId);
    const acc = eng.requireAccess(actor, accountId, 'view');
    const role = eng.roleFor(userId, acc);
    const perms = eng.permissionsFor(userId, acc);
    const has = (p) => perms.includes('*') || perms.includes(p);
    const mine = (r) => r.accountId === accountId;
    const balances = acc.assets.map((asset) => {
      const vaults = eng.s.vaults.filter((v) => mine(v) && v.asset === asset).map((v) => eng.vaultView(v));
      const pendingIn = eng.s.transactions.filter((t) => mine(t) && t.asset === asset && t.type === 'deposit' && t.status === 'pending_settlement').reduce((s, t) => s + t.amount, 0);
      return {
        asset, operating: eng.operatingBalance(accountId, asset), free: eng.freeOperating(accountId, asset),
        earmarked: eng.earmarked(accountId, asset), holds: eng.holds(accountId, asset), pendingIn,
        vaultTotal: vaults.reduce((s, v) => s + v.balance, 0), vaultLocked: vaults.reduce((s, v) => s + v.locked, 0),
        total: eng.operatingBalance(accountId, asset) + vaults.reduce((s, v) => s + v.balance, 0),
        forecast: agents.forecast(eng, accountId, asset, 30),
      };
    });
    const org = acc.ownerType === 'org' ? eng.s.organizations.find((o) => o.id === acc.ownerId) : null;
    return {
      today: eng.today, account: acc, role, permissions: perms, org,
      verified: eng.isVerified(acc),
      members: org ? eng.s.memberships.filter((m) => m.orgId === org.id).map((m) => ({ ...m, user: eng.s.users.find((u) => u.id === m.userId) })) : [],
      balances,
      vaults: eng.s.vaults.filter(mine).map((v) => eng.vaultView(v)),
      obligations: eng.s.obligations.filter(mine).map((o) => eng.obligationView(o)),
      budgets: eng.s.budgets.filter(mine).map((b) => ({ ...b, variance: agents.budgetVariance(eng, b) })),
      allocations: eng.s.allocations.filter(mine),
      allocationRuns: eng.s.allocationRuns.filter(mine).slice(0, 20),
      recipients: eng.s.recipients.filter(mine),
      transactions: eng.s.transactions.filter(mine).slice(0, 200).map((t) => ({ ...t, label: describeTxn(t, eng), events: eng.s.txnEvents.filter((e) => e.txnId === t.id) })),
      approvals: eng.s.approvals.filter(mine),
      exceptions: eng.s.exceptions.filter(mine),
      notifications: eng.s.notifications.filter(mine).slice(0, 50),
      recommendations: eng.s.recommendations.filter((r) => mine(r) && r.status === 'open'),
      agents: AGENTS.map((ag) => ({ ...ag, mandate: eng.s.mandates.find((m) => mine(m) && m.agentId === ag.id && m.status !== 'revoked') || null, lastLog: eng.s.agentLogs.find((l) => mine(l) && l.agentId === ag.id) || null })),
      agentLogs: eng.s.agentLogs.filter(mine).slice(0, 60),
      journal: has('reconcile') || has('*') || has('audit.view') || role === 'finance' ? eng.s.journal.filter(mine).slice(-150).reverse() : [],
      trialBalance: eng.trialBalance(accountId),
      reconciliation: { records: eng.s.providerRecords.filter(mine).slice(-100).reverse(), matched: eng.s.reconciliation.filter(mine).length },
      audit: has('*') || has('audit.view') ? eng.s.audit.filter(mine).slice(0, 100) : [],
      rolePermissions: ROLE_PERMISSIONS,
    };
  }

  function query(userId, name, params) {
    try {
      const actor = actorFor(userId);
      if (name === 'lendingEligibility') {
        const v = eng.find('vaults', params.vaultId, 'Vault');
        eng.requireAccess(actor, v.accountId, 'view');
        return { ok: true, result: agents.lendingEligibility(eng, params) };
      }
      return { ok: false, error: { code: 'UNKNOWN_QUERY', message: name } };
    } catch (e) { return { ok: false, error: { code: e.code || 'ERROR', message: e.message } }; }
  }

  return { eng, dispatch, view, me, query, get state() { return eng.s; } };
}

// ---------------- demo seed ----------------
export function seedDemo(startMs) {
  const app = createApp(emptyState(startMs));
  const { eng } = app;
  const ada = eng.createUser({ name: 'Ada Okafor', email: 'ada@okafordistribution.ng' });
  const tunde = eng.createUser({ name: 'Tunde Bakare', email: 'tunde@okafordistribution.ng' });
  const bisi = eng.createUser({ name: 'Bisi Adeyemi', email: 'bisi@okafordistribution.ng' });
  const chidi = eng.createUser({ name: 'Chidi Eze', email: 'chidi@okafordistribution.ng' });
  for (const u of [ada, tunde, bisi, chidi]) eng.verifyIdentity(null, { subject: 'user', id: u.id });
  const A = { type: 'user', id: ada.id };
  const personal = eng.createAccount({ ownerType: 'user', ownerId: ada.id, name: 'Ada — Personal', baseCurrency: 'NGN', assets: ['NGN', 'USDC'] });
  const { org, account } = eng.createOrganization(A, { name: 'Okafor Distribution Ltd', segment: 'FMCG distribution', assets: ['NGN', 'USDC'] });
  eng.verifyIdentity(A, { subject: 'org', id: org.id });
  eng.addMember(A, { orgId: org.id, userId: tunde.id, role: 'finance' });
  eng.addMember(A, { orgId: org.id, userId: bisi.id, role: 'procurement' });
  eng.addMember(A, { orgId: org.id, userId: chidi.id, role: 'accountant' });
  const acc = account.id;
  const d = (n) => new Date(eng.now + n * 86400000).toISOString().slice(0, 10);
  const N = (x) => toUnits(x, 'NGN');

  const flour = eng.addRecipient(A, { accountId: acc, name: 'Lagos Flour Mills', bank: 'GTBank', accountNumber: '0123456781', kind: 'supplier' });
  const bev = eng.addRecipient(A, { accountId: acc, name: 'Eko Beverages Co', bank: 'Access Bank', accountNumber: '0456789012', kind: 'supplier' });
  const landlord = eng.addRecipient(A, { accountId: acc, name: 'Ikeja Warehouse Properties', bank: 'Zenith Bank', accountNumber: '1012345678', kind: 'other' });
  eng.addRecipient(A, { accountId: acc, name: 'Kano Grains Ltd', bank: 'First Bank', accountNumber: '3012340000', kind: 'supplier' });
  eng.addRecipient(A, { accountId: acc, name: 'Aba Packaging Works', bank: 'UBA', accountNumber: '2098769999', kind: 'supplier' });
  const firs = eng.addRecipient(A, { accountId: acc, name: 'FIRS (VAT remittance)', bank: 'CBN TSA', accountNumber: '0020000001', kind: 'other' });
  eng.addRecipient(A, { accountId: acc, name: 'Treasury wallet (Arbitrum)', network: 'arbitrum', address: '0x4b1c3e9a2f6d8b7c5e0a1d2f3b4c5d6e7f8a9b0c', kind: 'other' });

  // Opening balance via verified deposit
  app.dispatch(ada.id, 'deposit', { accountId: acc, asset: 'NGN', amount: N('9500000'), channel: 'bank_transfer', idempotencyKey: 'seed-open' });
  app.dispatch(ada.id, 'deposit', { accountId: acc, asset: 'USDC', amount: toUnits('2500', 'USDC'), channel: 'onchain', idempotencyKey: 'seed-usdc' });
  eng.processProvider();

  eng.createObligation(A, { accountId: acc, name: 'Flour supply — INV-2291', category: 'supplier', asset: 'NGN', amount: N('1200000'), dueDate: d(2), recipientId: flour.id, invoiceRef: 'INV-2291', critical: true });
  eng.createObligation(A, { accountId: acc, name: 'Beverage restock — EB-778', category: 'supplier', asset: 'NGN', amount: N('850000'), dueDate: d(9), recipientId: bev.id, invoiceRef: 'EB-778' });
  eng.createObligation(A, { accountId: acc, name: 'Warehouse rent (Jan)', category: 'rent', asset: 'NGN', amount: N('600000'), dueDate: d(27), recipientId: landlord.id, critical: true });
  eng.createObligation(A, { accountId: acc, name: 'VAT remittance (Nov)', category: 'tax', asset: 'NGN', amount: N('310000'), dueDate: d(17), recipientId: firs.id, critical: true });
  eng.createObligation(A, { accountId: acc, name: 'Staff salaries (Dec)', category: 'payroll', asset: 'NGN', amount: N('1400000'), dueDate: d(24), critical: true });
  eng.runAllocation(acc, 'NGN', { kind: 'setup' });

  eng.createVault(A, { accountId: acc, name: 'Supplier reserve', purpose: 'Buffer for bulk supplier orders', asset: 'NGN', target: N('2000000'), targetDate: d(60), unlock: 'date', funding: { method: 'auto', frequency: 'weekly', amount: N('150000') }, fundFromDepositsBps: 1000 });
  eng.createVault(A, { accountId: acc, name: 'Emergency fund', purpose: 'Six weeks of operating costs', asset: 'NGN', target: N('3000000'), targetDate: d(180), unlock: 'both' });
  eng.createVault(A, { accountId: acc, name: 'Q1 import fund', purpose: 'USDC for Q1 import payments', asset: 'USDC', target: toUnits('2000', 'USDC'), targetDate: d(90), unlock: 'amount' });
  const emergency = eng.s.vaults.find((v) => v.name === 'Emergency fund');
  app.dispatch(ada.id, 'transfer', { accountId: acc, asset: 'NGN', amount: N('400000'), from: { kind: 'operating' }, to: { kind: 'vault', id: emergency.id }, memo: 'Initial emergency savings' });
  const imp = eng.s.vaults.find((v) => v.name === 'Q1 import fund');
  app.dispatch(ada.id, 'transfer', { accountId: acc, asset: 'USDC', amount: toUnits('1200', 'USDC'), from: { kind: 'operating' }, to: { kind: 'vault', id: imp.id }, memo: 'Import savings' });

  eng.setMandate(A, { accountId: acc, agentId: 'agent_payment', autonomy: 3, actions: ['pay_obligation', 'pay'], maxPerTxn: { NGN: N('1500000'), USDC: toUnits('500', 'USDC') }, dailyCap: { NGN: N('2500000'), USDC: toUnits('1000', 'USDC') }, monthlyCap: { NGN: N('8000000'), USDC: toUnits('5000', 'USDC') }, escalateOutsideMandate: true, expiresAt: d(365) });
  eng.setMandate(A, { accountId: acc, agentId: 'agent_treasury', autonomy: 2, actions: ['fund_vault'], maxPerTxn: { NGN: N('500000') }, dailyCap: { NGN: N('500000') }, monthlyCap: { NGN: N('2000000') } });
  eng.setMandate(A, { accountId: acc, agentId: 'agent_budget', autonomy: 2, actions: [], maxPerTxn: {}, dailyCap: {}, monthlyCap: {} });
  eng.setMandate(A, { accountId: acc, agentId: 'agent_bookkeeping', autonomy: 1, actions: [], maxPerTxn: {}, dailyCap: {}, monthlyCap: {} });
  eng.setMandate(A, { accountId: acc, agentId: 'agent_monitor', autonomy: 1, actions: [], maxPerTxn: {}, dailyCap: {}, monthlyCap: {} });

  // Personal account
  const P = personal.id;
  app.dispatch(ada.id, 'deposit', { accountId: P, asset: 'NGN', amount: N('650000'), idempotencyKey: 'seed-personal' });
  eng.processProvider();
  eng.createVault(A, { accountId: P, name: 'School fees — Jan term', purpose: 'Children’s school fees', asset: 'NGN', target: N('450000'), targetDate: d(40), unlock: 'both', funding: { method: 'auto', frequency: 'weekly', amount: N('50000') } });
  personal.settings.minOperatingBuffer.NGN = N('50000');

  agents.proposeBudget(eng, A, { accountId: acc, asset: 'NGN' });
  agents.runAllAgents(eng);
  eng.s.notifications.forEach((n) => { n.read = true; });
  return app;
}

export { format, toUnits, fromUnits, ASSETS, agents };
