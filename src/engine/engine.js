// Agapay financial core (PRD §4–§13). Deterministic, synchronous, isomorphic (Node + browser).
// The ledger is the source of truth; AI agents act only through the same commands as humans,
// and every command passes the Financial Control Layer.
import { ASSETS, assertAsset, assertAmount, format, bps } from './money.js';
import { DomainError, assertDate } from './errors.js';

export { DomainError, assertDate };
export const AGENT_ACTIONS = ['pay_obligation', 'pay', 'fund_vault'];
const ENDPOINTS = {
  // txn type -> [allowed source kinds, allowed destination kinds]
  deposit: [['external'], ['operating', 'vault']],
  refund: [['external'], ['operating']],
  transfer: [['operating'], ['vault']],
  vault_withdrawal: [['vault'], ['operating']],
  payout: [['operating'], ['external']],
  vault_payout: [['vault'], ['external']],
};

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const dateOf = (ms) => iso(ms).slice(0, 10);
const parseDate = (d) => Date.parse(String(d).length === 10 ? `${d}T00:00:00Z` : d);
const clone = (x) => JSON.parse(JSON.stringify(x));

export const ROLE_PERMISSIONS = {
  owner: ['*'],
  director: ['view', 'pay', 'approve', 'deposit', 'withdraw', 'vault.manage', 'budget.manage', 'obligation.manage', 'recipient.manage', 'agent.run', 'reconcile'],
  finance: ['view', 'pay', 'deposit', 'withdraw', 'vault.manage', 'budget.manage', 'obligation.manage', 'recipient.manage', 'agent.run'],
  accountant: ['view', 'reconcile', 'agent.run', 'audit.view'],
  procurement: ['view', 'pay', 'recipient.manage', 'obligation.manage'],
  operations: ['view', 'obligation.manage'],
  branch_manager: ['view'],
};
// Roles whose payments always go to an approver (maker-checker).
const ALWAYS_APPROVE_ROLES = ['procurement'];
// Sanctions / watch-list screening (PRD §18.1). Seeded with test entries; production loads the
// operator's list (names and wallet addresses) with setScreeningList (SANCTIONS_FILE on the server).
const normName = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
export const SCREENING = { names: new Set(['blocked entity ltd', 'sanctioned trading co'].map(normName)), addresses: new Set() };
export function setScreeningList({ names = [], addresses = [] } = {}) {
  for (const n of names) if (normName(n)) SCREENING.names.add(normName(n));
  for (const a of addresses) if (/^0x[0-9a-fA-F]{40}$/.test(a)) SCREENING.addresses.add(a.toLowerCase());
}
export function screenHit(...values) {
  return values.some((v) => v && (SCREENING.names.has(normName(v)) || SCREENING.addresses.has(String(v).toLowerCase())));
}

export const AGENTS = [
  { id: 'agent_orchestrator', name: 'Financial Orchestrator', role: 'Understands requests, delegates to specialist agents, coordinates approvals' },
  { id: 'agent_budget', name: 'Budget Agent', role: 'Proposes budgets, recommends allocations, detects variances' },
  { id: 'agent_payment', name: 'Payment Agent', role: 'Prepares and executes authorised payments, monitors status' },
  { id: 'agent_bookkeeping', name: 'Bookkeeping Agent', role: 'Reconciles records, checks ledger integrity, flags discrepancies' },
  { id: 'agent_treasury', name: 'Treasury Agent', role: 'Monitors liquidity, forecasts cash flow, recommends surplus use' },
  { id: 'agent_lending', name: 'Lending Agent', role: 'Evaluates vault-backed borrowing eligibility (read-only in Phase 1)' },
  { id: 'agent_monitor', name: 'Monitoring & Exceptions', role: 'Detects failures, low balances, overdue obligations; escalates' },
];

export function emptyState(startMs = Date.UTC(2026, 11, 4, 9)) {
  return {
    version: 1,
    clockMs: startMs,
    seq: {},
    users: [], organizations: [], memberships: [], accounts: [],
    ledgerAccounts: [], journal: [],
    vaults: [], allocations: [], allocationRuns: [], budgets: [], obligations: [], recipients: [],
    transactions: [], txnEvents: [], providerRecords: [], reconciliation: [],
    approvals: [], mandates: [], agentTasks: [], agentLogs: [], recommendations: [],
    exceptions: [], notifications: [], audit: [], idempotency: {},
  };
}

export class Engine {
  constructor(state) {
    this.s = state || emptyState();
    this.hooks = []; // post-event hooks (agents subscribe)
    // Running debit/credit totals per ledger account (O(1) balances). Rebuilt from the journal on load.
    this.rebuildBalanceCache();
  }
  rebuildBalanceCache() {
    const totals = new Map(this.s.ledgerAccounts.map((l) => [l.id, { dr: 0, cr: 0 }]));
    for (const je of this.s.journal) for (const l of je.lines) { const t = totals.get(l.gl); if (t) { t.dr += l.debit; t.cr += l.credit; } }
    for (const l of this.s.ledgerAccounts) { const t = totals.get(l.id); l.dr = t.dr; l.cr = t.cr; }
  }

  // ---------- infrastructure ----------
  get now() { return this.s.clockMs; }
  get today() { return dateOf(this.s.clockMs); }
  id(prefix) {
    this.s.seq[prefix] = (this.s.seq[prefix] || 0) + 1;
    return `${prefix}_${String(this.s.seq[prefix]).padStart(4, '0')}`;
  }
  find(coll, id, label) {
    const x = this.s[coll].find((r) => r.id === id);
    if (!x) throw new DomainError('NOT_FOUND', `${label || coll} ${id} not found`);
    return x;
  }
  notify(accountId, title, body, kind = 'info', refs = []) {
    this.s.notifications.unshift({ id: this.id('ntf'), accountId, at: iso(this.now), title, body, kind, refs, read: false });
  }
  audit(actor, accountId, command, outcome, detail) {
    this.s.audit.unshift({ id: this.id('aud'), at: iso(this.now), actor: actorLabel(actor), accountId, command, outcome, detail });
  }
  raiseException({ accountId, category, severity, records = [], reason, recommendedAction, assignee = 'owner', dedupKey }) {
    if (dedupKey) {
      const open = this.s.exceptions.find((e) => e.dedupKey === dedupKey && e.status === 'open');
      if (open) return open;
    }
    const days = severity === 'critical' ? 1 : severity === 'high' ? 2 : 5;
    const ex = {
      id: this.id('exc'), accountId, category, severity, records, reason, recommendedAction, assignee,
      deadline: dateOf(this.now + days * DAY), status: 'open', dedupKey,
      history: [{ at: iso(this.now), event: 'opened', by: 'system' }],
    };
    this.s.exceptions.unshift(ex);
    this.notify(accountId, `Exception: ${category}`, reason, severity === 'critical' ? 'danger' : 'warning', [{ type: 'exception', id: ex.id }]);
    return ex;
  }

  // ---------- identity, organizations, access ----------
  createUser({ name, email }) {
    const u = { id: this.id('usr'), name, email, kyc: 'pending', createdAt: iso(this.now) };
    this.s.users.push(u);
    return u;
  }
  createAccount({ ownerType, ownerId, name, baseCurrency = 'NGN', assets }) {
    assertAsset(baseCurrency);
    for (const a of assets || []) assertAsset(a);
    const acc = {
      id: this.id('acc'), ownerType, ownerId, name, baseCurrency,
      assets: assets || [baseCurrency],
      settings: {
        approvalThreshold: { NGN: 50000000, USDC: 500000000, USD: 50000000, KES: 5000000, GHS: 500000, EUR: 50000000 },
        perTxnLimit: { NGN: 1000000000, USDC: 10000000000, USD: 1000000000, KES: 100000000, GHS: 10000000, EUR: 1000000000 },
        dailyLimit: { NGN: 2000000000, USDC: 20000000000, USD: 2000000000, KES: 200000000, GHS: 20000000, EUR: 2000000000 },
        minOperatingBuffer: { NGN: 20000000, USDC: 0, USD: 0, KES: 0, GHS: 0, EUR: 0 },
        upcomingHorizonDays: 30,
      },
      createdAt: iso(this.now),
    };
    this.s.accounts.push(acc);
    for (const a of acc.assets) this.ensureCoreLedger(acc.id, a);
    return acc;
  }
  createOrganization(actor, { name, segment = 'wholesale', baseCurrency = 'NGN', assets }) {
    const org = { id: this.id('org'), name, segment, kyb: 'pending', baseCurrency, createdAt: iso(this.now) };
    this.s.organizations.push(org);
    this.s.memberships.push({ userId: actor.id, orgId: org.id, role: 'owner' });
    const acc = this.createAccount({ ownerType: 'org', ownerId: org.id, name: `${name} — Main`, baseCurrency, assets });
    return { org, account: acc };
  }
  addMember(actor, { orgId, userId, role }) {
    if (!ROLE_PERMISSIONS[role]) throw new DomainError('INVALID_ROLE', `Unknown role ${role}`);
    const mine = this.s.memberships.find((m) => m.orgId === orgId && m.userId === actor.id);
    if (!mine || mine.role !== 'owner') throw new DomainError('FORBIDDEN', 'Only the organization owner can manage members');
    if (role === 'owner') throw new DomainError('INVALID_ROLE', 'Ownership cannot be assigned through member management');
    this.find('users', userId, 'User');
    const existing = this.s.memberships.find((m) => m.orgId === orgId && m.userId === userId);
    if (existing && existing.role === 'owner') throw new DomainError('FORBIDDEN', "The owner's role cannot be changed; the organization must always have an owner");
    if (existing) existing.role = role; else this.s.memberships.push({ userId, orgId, role });
    this.audit(actor, null, 'member.set', 'ok', `${userId} -> ${role}`);
    return { orgId, userId, role };
  }
  verifyIdentity(actor, { subject, id }) {
    // Simulated KYC/KYB provider callback (PRD §18.1). A user may only complete their own
    // verification, and only an organization's owner may complete its KYB.
    if (!['user', 'org'].includes(subject)) throw new DomainError('VALIDATION', 'subject must be user or org');
    if (actor && actor.type === 'agent') throw new DomainError('AGENT_FORBIDDEN', 'Agents cannot verify identities');
    if (actor && actor.type === 'user') {
      const ok = subject === 'user' ? actor.id === id : this.s.memberships.some((m) => m.orgId === id && m.userId === actor.id && m.role === 'owner');
      if (!ok) throw new DomainError('FORBIDDEN', subject === 'user' ? 'You can only complete your own verification' : 'Only the organization owner can complete KYB');
    }
    if (subject === 'user') this.find('users', id, 'User').kyc = 'verified';
    else this.find('organizations', id, 'Organization').kyb = 'verified';
    return { subject, id, status: 'verified' };
  }
  roleFor(userId, account) {
    if (account.ownerType === 'user') return account.ownerId === userId ? 'owner' : null;
    const m = this.s.memberships.find((x) => x.orgId === account.ownerId && x.userId === userId);
    return m ? m.role : null;
  }
  permissionsFor(userId, account) {
    const role = this.roleFor(userId, account);
    if (!role) return [];
    const p = ROLE_PERMISSIONS[role];
    return p.includes('*') ? ['*'] : p;
  }
  can(actor, account, perm) {
    if (actor.type === 'system') return true;
    if (actor.type === 'agent') return false; // agents are governed by mandates, not roles
    const p = this.permissionsFor(actor.id, account);
    return p.includes('*') || p.includes(perm);
  }
  requireAccess(actor, accountId, perm = 'view') {
    const acc = this.find('accounts', accountId, 'Account');
    if (actor.type === 'user' && !this.can(actor, acc, perm)) {
      throw new DomainError('FORBIDDEN', `You do not have '${perm}' permission on this account`);
    }
    return acc;
  }
  isVerified(account) {
    if (account.ownerType === 'user') return this.find('users', account.ownerId).kyc === 'verified';
    return this.find('organizations', account.ownerId).kyb === 'verified';
  }
  accessibleAccounts(userId) {
    return this.s.accounts.filter((a) => this.roleFor(userId, a)).map((a) => ({ ...a, role: this.roleFor(userId, a) }));
  }

  // ---------- double-entry ledger ----------
  ensureCoreLedger(accountId, asset) {
    this.ledgerAccount(accountId, 'operating', asset, 'asset', `Operating balance (${asset})`);
    this.ledgerAccount(accountId, 'external_in', asset, 'equity', `Funds received (${asset})`);
    this.ledgerAccount(accountId, 'external_out', asset, 'expense', `Payments made (${asset})`);
  }
  ledgerAccount(accountId, code, asset, type, name, vaultId) {
    let la = this.s.ledgerAccounts.find((l) => l.accountId === accountId && l.code === code && l.asset === asset);
    if (!la) {
      la = { id: this.id('gl'), accountId, code, asset, type, name, vaultId, dr: 0, cr: 0 };
      this.s.ledgerAccounts.push(la);
    }
    return la;
  }
  glBalance(ledgerAccountId) {
    const la = this.find('ledgerAccounts', ledgerAccountId);
    const dr = la.dr || 0; const cr = la.cr || 0;
    return la.type === 'asset' || la.type === 'expense' ? dr - cr : cr - dr;
  }
  post({ accountId, txnId, memo, lines }) {
    let dr = 0; let cr = 0; const assets = new Set();
    for (const l of lines) {
      assertAmount(l.debit, 'debit'); assertAmount(l.credit, 'credit');
      if (l.debit < 0 || l.credit < 0) throw new DomainError('LEDGER', 'Negative journal line');
      dr += l.debit; cr += l.credit;
      assets.add(this.find('ledgerAccounts', l.gl).asset);
    }
    if (dr !== cr || dr === 0) throw new DomainError('LEDGER_UNBALANCED', `Journal does not balance (Dr ${dr} / Cr ${cr})`);
    if (assets.size !== 1) throw new DomainError('LEDGER', 'A journal entry must use a single asset');
    // Net effect per ledger account must not push an asset account negative; all lines in one account.
    const net = new Map();
    for (const l of lines) net.set(l.gl, (net.get(l.gl) || 0) + l.debit - l.credit);
    for (const [gl, delta] of net) {
      const la = this.find('ledgerAccounts', gl);
      if (la.accountId !== accountId) throw new DomainError('ISOLATION', 'Journal lines must belong to one financial account');
      if (la.type === 'asset' && this.glBalance(gl) + delta < 0) throw new DomainError('INSUFFICIENT_FUNDS', `${la.name} would go negative`);
    }
    const je = { id: this.id('je'), accountId, txnId, memo, at: iso(this.now), asset: [...assets][0], lines };
    this.s.journal.push(je);
    for (const l of lines) { const la = this.find('ledgerAccounts', l.gl); la.dr += l.debit; la.cr += l.credit; }
    return je;
  }
  trialBalance(accountId) {
    // Recomputed independently from the journal, then compared with the running-balance cache.
    const sums = new Map();
    for (const je of this.s.journal) if (je.accountId === accountId) for (const x of je.lines) { const t = sums.get(x.gl) || { dr: 0, cr: 0 }; t.dr += x.debit; t.cr += x.credit; sums.set(x.gl, t); }
    let cacheConsistent = true;
    const rows = this.s.ledgerAccounts.filter((l) => l.accountId === accountId).map((l) => {
      const { dr, cr } = sums.get(l.id) || { dr: 0, cr: 0 };
      if (dr !== (l.dr || 0) || cr !== (l.cr || 0)) cacheConsistent = false;
      return { ...l, debits: dr, credits: cr, balance: l.type === 'asset' || l.type === 'expense' ? dr - cr : cr - dr };
    });
    const byAsset = {};
    for (const r of rows) {
      byAsset[r.asset] = byAsset[r.asset] || { debits: 0, credits: 0 };
      byAsset[r.asset].debits += r.debits; byAsset[r.asset].credits += r.credits;
    }
    const balanced = Object.values(byAsset).every((x) => x.debits === x.credits);
    return { rows, byAsset, balanced, cacheConsistent };
  }

  // ---------- balances ----------
  operatingGl(accountId, asset) { return this.ledgerAccount(accountId, 'operating', asset, 'asset', `Operating balance (${asset})`); }
  operatingBalance(accountId, asset) { return this.glBalance(this.operatingGl(accountId, asset).id); }
  holds(accountId, asset, sourceKind = 'operating', sourceId) {
    return this.s.transactions
      .filter((t) => t.accountId === accountId && t.asset === asset && t.source.kind === sourceKind && (sourceId ? t.source.id === sourceId : true)
        && ['submitted', 'pending_settlement'].includes(t.status) && t.type !== 'deposit')
      .reduce((s, t) => s + t.amount, 0);
  }
  earmarked(accountId, asset, filter = () => true) {
    return this.s.allocations
      .filter((a) => a.accountId === accountId && a.asset === asset && a.status === 'active' && filter(a))
      .reduce((s, a) => s + (a.amount - a.consumed), 0);
  }
  freeOperating(accountId, asset) {
    return this.operatingBalance(accountId, asset) - this.holds(accountId, asset) - this.earmarked(accountId, asset);
  }
  earmarkFor(accountId, asset, kind, targetId) {
    return this.s.allocations.find((a) => a.accountId === accountId && a.asset === asset && a.kind === kind && a.targetId === targetId && a.status === 'active');
  }

  // ---------- vaults (PRD §7) ----------
  vaultGl(v) { return this.ledgerAccount(v.accountId, `vault:${v.id}`, v.asset, 'asset', `Vault: ${v.name}`, v.id); }
  vaultBalance(v) { return this.glBalance(this.vaultGl(v).id); }
  vaultConditions(v) {
    const dateMet = this.now >= parseDate(v.targetDate);
    const amountMet = !!v.reachedTargetAt;
    const unlocked = v.unlock === 'date' ? dateMet : v.unlock === 'amount' ? amountMet : dateMet && amountMet;
    return { dateMet, amountMet, unlocked };
  }
  vaultView(v) {
    const balance = this.vaultBalance(v);
    const cond = this.vaultConditions(v);
    const pending = this.s.transactions.filter((t) => t.destination.kind === 'vault' && t.destination.id === v.id && ['submitted', 'pending_settlement'].includes(t.status)).reduce((s, t) => s + t.amount, 0);
    const held = this.holds(v.accountId, v.asset, 'vault', v.id);
    const reserved = held; // committed to in-flight payouts
    let locked; let available;
    if (cond.unlocked) { locked = 0; available = balance - reserved; } else {
      locked = Math.min(balance, v.target);
      available = Math.max(0, balance - locked - reserved); // excess above target is held outside the protected allocation
    }
    return {
      ...v, balance, pending, reserved, locked, available, ...cond,
      excess: Math.max(0, balance - v.target),
      progressBps: v.target ? Math.min(10000, Math.floor((balance * 10000) / v.target)) : 0,
      immutable: !!v.fundedAt,
    };
  }
  createVault(actor, p) {
    const acc = this.requireAccess(actor, p.accountId, 'vault.manage');
    if (acc.settlement === 'chain') throw new DomainError('CHAIN', 'On-chain vaults are created with your wallet so the treasury contract enforces their rules');
    assertAsset(p.asset);
    if (!acc.assets.includes(p.asset)) throw new DomainError('ASSET', `Account does not hold ${p.asset}`);
    assertAmount(p.target, 'target');
    if (p.target <= 0) throw new DomainError('VALIDATION', 'Target amount must be positive');
    if (!['date', 'amount', 'both'].includes(p.unlock)) throw new DomainError('VALIDATION', 'Unlock condition must be date, amount or both');
    if (!String(p.name || '').trim()) throw new DomainError('VALIDATION', 'Vault name is required');
    assertDate(p.targetDate, 'Target date');
    if (parseDate(p.targetDate) <= this.now) throw new DomainError('VALIDATION', 'Target date must be in the future');
    const funding = { ...(p.funding || { method: 'manual' }) };
    if (!['manual', 'auto'].includes(funding.method)) throw new DomainError('VALIDATION', 'Funding method must be manual or auto');
    if (funding.method === 'auto') {
      if (!['daily', 'weekly', 'monthly'].includes(funding.frequency)) throw new DomainError('VALIDATION', 'Auto-funding needs daily, weekly or monthly');
      assertAmount(funding.amount, 'funding amount');
      if (funding.amount <= 0) throw new DomainError('VALIDATION', 'Auto-funding amount must be positive');
      funding.nextRunAt = dateOf(this.now + DAY);
    }
    const ffd = p.fundFromDepositsBps || 0;
    if (!Number.isInteger(ffd) || ffd < 0 || ffd > 10000) throw new DomainError('VALIDATION', 'Deposit share must be between 0% and 100%');
    const payout = p.payout || { mode: 'none' };
    if (!['none', 'self', 'recipient'].includes(payout.mode)) throw new DomainError('VALIDATION', 'Unknown payout mode');
    if (payout.mode === 'recipient') this.ownRecipient(acc.id, payout.recipientId);
    const v = {
      id: this.id('vlt'), accountId: acc.id, name: p.name, purpose: p.purpose || '', asset: p.asset,
      target: p.target, targetDate: p.targetDate, unlock: p.unlock, funding, payout,
      fundFromDeposits: { enabled: ffd > 0, bps: ffd },
      status: this.isVerified(acc) ? 'active' : 'pending_verification',
      reachedTargetAt: null, fundedAt: null, unlockedNotified: false, createdAt: iso(this.now), createdBy: actorLabel(actor),
      history: [{ at: iso(this.now), event: 'created', by: actorLabel(actor) }],
    };
    this.vaultGl(v);
    this.s.vaults.push(v);
    this.notify(acc.id, 'Vault created', `${v.name} — target ${format(v.target, v.asset)} by ${v.targetDate} (${v.unlock === 'both' ? 'date and amount' : v.unlock} unlock)`, 'success', [{ type: 'vault', id: v.id }]);
    return this.vaultView(v);
  }
  updateVault(actor, { vaultId, changes }) {
    const v = this.find('vaults', vaultId, 'Vault');
    if (actor.type === 'agent') throw new DomainError('AGENT_FORBIDDEN', 'AI agents cannot change vault rules');
    this.requireAccess(actor, v.accountId, 'vault.manage');
    const ruleKeys = ['target', 'targetDate', 'unlock'];
    const touchesRules = ruleKeys.some((k) => k in changes);
    if (touchesRules && v.fundedAt) throw new DomainError('VAULT_IMMUTABLE', 'This vault is fully funded: its target and unlock conditions can no longer change');
    if ('target' in changes) assertAmount(changes.target, 'target');
    if ('targetDate' in changes) assertDate(changes.targetDate, 'Target date');
    if ('unlock' in changes && !['date', 'amount', 'both'].includes(changes.unlock)) throw new DomainError('VALIDATION', 'Unlock condition must be date, amount or both');
    if ('name' in changes && !String(changes.name || '').trim()) throw new DomainError('VALIDATION', 'Vault name is required');
    if ('payout' in changes && changes.payout?.mode === 'recipient') this.ownRecipient(v.accountId, changes.payout.recipientId);
    if ('funding' in changes || 'fundFromDeposits' in changes) throw new DomainError('VALIDATION', 'Funding schedules are set when the vault is created');
    if ('target' in changes && changes.target < v.target) throw new DomainError('VAULT_PROTECTED', 'The target can only be raised; lowering it would weaken an existing commitment');
    if ('targetDate' in changes && parseDate(changes.targetDate) < parseDate(v.targetDate)) throw new DomainError('VAULT_PROTECTED', 'The target date can only move later');
    if ('unlock' in changes && changes.unlock !== v.unlock && changes.unlock !== 'both') throw new DomainError('VAULT_PROTECTED', 'The unlock condition can only be tightened to "both"');
    const allowed = ['name', 'purpose', 'payout', ...ruleKeys];
    for (const [k, val] of Object.entries(changes)) if (allowed.includes(k)) v[k] = val;
    v.history.push({ at: iso(this.now), event: 'updated', by: actorLabel(actor), changes });
    this.refreshVault(v);
    return this.vaultView(v);
  }
  refreshVault(v) {
    const bal = this.vaultBalance(v);
    if (bal >= v.target && !v.reachedTargetAt) {
      v.reachedTargetAt = iso(this.now);
      v.fundedAt = iso(this.now); // target + conditions become immutable
      v.history.push({ at: iso(this.now), event: 'target_reached' });
      this.notify(v.accountId, 'Vault fully funded', `${v.name} reached ${format(v.target, v.asset)}. Its rules are now locked in.`, 'success', [{ type: 'vault', id: v.id }]);
    }
    if (v.status === 'pending_verification' && this.isVerified(this.find('accounts', v.accountId))) v.status = 'active';
  }

  // ---------- recipients / suppliers ----------
  ownRecipient(accountId, recipientId) {
    const r = this.find('recipients', recipientId, 'Recipient');
    if (r.accountId !== accountId) throw new DomainError('ISOLATION', 'Recipient belongs to a different account');
    return r;
  }
  addRecipient(actor, { accountId, name, bank, accountNumber, kind = 'supplier', network, address, institution, resolvedName, salary, hederaAccountId }) {
    const acc = this.requireAccess(actor, accountId, 'recipient.manage');
    if (!['supplier', 'employee', 'customer', 'other'].includes(kind)) throw new DomainError('VALIDATION', 'Unknown recipient type');
    if (acc.settlement === 'chain' && !network) {
      // Live payouts go through Paycrest: the bank code and a server-verified account name are mandatory.
      if (!institution) throw new DomainError('VALIDATION', 'Choose the bank');
      if (!resolvedName) throw new DomainError('VALIDATION', 'Account name could not be verified with the bank');
    }
    if (!String(name || '').trim()) throw new DomainError('VALIDATION', 'Recipient name is required');
    if (hederaAccountId) {
      if (!/^0\.0\.\d{1,12}$/.test(String(hederaAccountId).trim())) throw new DomainError('VALIDATION', 'A Hedera account id looks like 0.0.123456');
    } else if (network && network !== 'arbitrum') throw new DomainError('VALIDATION', 'Only Arbitrum is supported in this release');
    if (hederaAccountId) { /* paid on Hedera: no bank or EVM address needed */ } else if (network) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(address || '')) throw new DomainError('VALIDATION', 'Invalid EVM address');
    } else if (!/^\d{10}$/.test(accountNumber || '')) {
      throw new DomainError('VALIDATION', 'Nigerian bank account numbers (NUBAN) have 10 digits');
    }
    const screened = screenHit(name, resolvedName, address);
    const r = {
      id: this.id('rcp'), accountId: acc.id, name, bank, accountNumber, network: hederaAccountId ? 'hedera' : network, hederaAccountId: hederaAccountId ? String(hederaAccountId).trim() : undefined, address: address ? address.toLowerCase() : address, kind, institution: institution || null, accountName: resolvedName || null,
      verified: !screened, // simulated name enquiry
      sanctioned: screened, createdAt: iso(this.now),
    };
    this.s.recipients.push(r);
    if (screened) this.raiseException({ accountId, category: 'compliance', severity: 'critical', records: [{ type: 'recipient', id: r.id }], reason: `${name}${address ? ` (${address})` : ''} matched the sanctions screening list`, recommendedAction: 'Do not pay. Review with compliance.' });
    return r;
  }

  // ---------- obligations ----------
  createObligation(actor, p) {
    const acc = this.requireAccess(actor, p.accountId, 'obligation.manage');
    p = { ...p };
    assertAsset(p.asset);
    let fiat = null;
    if (p.fiat) {
      if (p.asset !== 'USDC') throw new DomainError('VALIDATION', 'Fiat-denominated obligations are funded in USDC');
      assertAmount(p.fiat.amount); if (p.fiat.amount <= 0 || p.fiat.currency !== 'NGN') throw new DomainError('VALIDATION', 'Enter a naira amount');
      fiat = { currency: 'NGN', amount: p.fiat.amount, paid: 0 };
      p.amount = this.usdcForFiat(p.fiat.amount, this.fxRate('USDC', 'NGN'));
    }
    assertAmount(p.amount);
    if (p.amount <= 0) throw new DomainError('VALIDATION', 'Amount must be positive');
    if (!acc.assets.includes(p.asset)) throw new DomainError('ASSET', `Account does not hold ${p.asset}`);
    if (!String(p.name || '').trim()) throw new DomainError('VALIDATION', 'Obligation name is required');
    assertDate(p.dueDate, 'Due date');
    if (p.recipientId) this.ownRecipient(acc.id, p.recipientId);
    if (p.beneficiaryAddress && !/^0x[0-9a-fA-F]{40}$/.test(p.beneficiaryAddress)) throw new DomainError('VALIDATION', 'Beneficiary must be an EVM address');
    if (p.recurrence && !['weekly', 'monthly', 'quarterly'].includes(p.recurrence)) throw new DomainError('VALIDATION', 'Recurrence must be weekly, monthly or quarterly');
    if (p.departmentId && acc.ownerType === 'org' && this.findDepartment) this.findDepartment(acc.ownerId, p.departmentId);
    const o = {
      id: this.id('obl'), accountId: acc.id, name: p.name, category: p.category || 'other', asset: p.asset,
      amount: p.amount, paid: 0, dueDate: p.dueDate, critical: !!p.critical, recipientId: p.recipientId || null,
      invoiceRef: p.invoiceRef || null, status: 'open', createdAt: iso(this.now), createdBy: actorLabel(actor), fiat, departmentId: p.departmentId || null,
      beneficiaryAddress: p.beneficiaryAddress ? p.beneficiaryAddress.toLowerCase() : null, beneficiaryName: p.beneficiaryName || null, recurrence: p.recurrence || null, priority: Number.isInteger(p.priority) ? p.priority : 3,
    };
    this.s.obligations.push(o);
    return o;
  }
  obligationView(o) {
    const e = this.earmarkFor(o.accountId, o.asset, 'obligation', o.id);
    const reserved = e ? e.amount - e.consumed : 0;
    const outstanding = o.amount - o.paid;
    const due = parseDate(o.dueDate);
    const daysToDue = Math.ceil((due - parseDate(this.today)) / DAY);
    return { ...o, reserved, outstanding, shortfall: Math.max(0, outstanding - reserved), daysToDue, overdue: o.status === 'open' && daysToDue < 0 };
  }

  // ---------- budgets (PRD §8.1) ----------
  validateCategories(categories) {
    if (!Array.isArray(categories) || !categories.length) throw new DomainError('VALIDATION', 'A budget needs at least one category');
    for (const c of categories) {
      if (!String(c.name || '').trim()) throw new DomainError('VALIDATION', 'Every category needs a name');
      assertAmount(c.planned, `planned amount for ${c.name}`);
      if (c.planned < 0) throw new DomainError('VALIDATION', `Planned amount for ${c.name} cannot be negative`);
      if (!['obligation', 'expense', 'savings', 'buffer'].includes(c.kind)) throw new DomainError('VALIDATION', `Unknown category kind ${c.kind}`);
      if (!Number.isInteger(c.priority) || c.priority < 1) throw new DomainError('VALIDATION', 'Priority must be a positive integer');
    }
  }
  saveBudgetProposal(actor, p) {
    this.validateCategories(p.categories);
    const acc = this.requireAccess(actor.type === 'agent' ? { type: 'system' } : actor, p.accountId, 'budget.manage');
    const b = {
      id: this.id('bud'), accountId: acc.id, name: p.name, asset: p.asset, periodStart: p.periodStart, periodEnd: p.periodEnd,
      amount: p.amount, categories: p.categories.map((c, i) => ({ id: `cat_${i + 1}`, spent: 0, ...c })),
      status: 'proposed', proposedBy: actorLabel(actor), rationale: p.rationale || '', createdAt: iso(this.now),
    };
    const total = b.categories.reduce((s, c) => s + c.planned, 0);
    if (total > b.amount) throw new DomainError('VALIDATION', 'Planned categories exceed the budget amount');
    this.s.budgets.push(b);
    return b;
  }
  updateBudget(actor, { budgetId, categories, amount }) {
    const b = this.find('budgets', budgetId, 'Budget');
    this.requireAccess(actor, b.accountId, 'budget.manage');
    if (b.status !== 'proposed') throw new DomainError('BUDGET', 'Only a proposed budget can be edited; create a new one instead');
    if (amount != null) { b.amount = assertAmount(amount); if (amount < 0) throw new DomainError('VALIDATION', 'Budget amount cannot be negative'); }
    if (categories) this.validateCategories(categories);
    if (categories) b.categories = categories.map((c, i) => ({ id: c.id || `cat_${i + 1}`, spent: 0, ...c }));
    if (b.categories.reduce((s, c) => s + c.planned, 0) > b.amount) throw new DomainError('VALIDATION', 'Planned categories exceed the budget amount');
    return b;
  }
  approveBudget(actor, { budgetId }) {
    const b = this.find('budgets', budgetId, 'Budget');
    if (actor.type !== 'user') throw new DomainError('AGENT_FORBIDDEN', 'Only a human approver can approve a budget');
    const acc = this.requireAccess(actor, b.accountId, 'approve');
    for (const other of this.s.budgets) {
      if (other.accountId === b.accountId && other.asset === b.asset && other.status === 'approved') {
        other.status = 'archived';
        for (const a of this.s.allocations) if (a.kind === 'budget' && a.targetId.startsWith(other.id + ':') && a.status === 'active') a.status = 'released';
      }
    }
    b.status = 'approved'; b.approvedBy = actorLabel(actor); b.approvedAt = iso(this.now);
    this.notify(acc.id, 'Budget approved', `${b.name} is now active`, 'success', [{ type: 'budget', id: b.id }]);
    const run = this.runAllocation(acc.id, b.asset, { kind: 'budget_approved', budgetId: b.id });
    return { budget: b, allocationRun: run };
  }
  activeBudget(accountId, asset) {
    return this.s.budgets.find((b) => b.accountId === accountId && b.asset === asset && b.status === 'approved');
  }

  // ---------- allocation engine (PRD §8.2–8.6, Flow F) ----------
  runAllocation(accountId, asset, trigger = { kind: 'manual' }) {
    const acc = this.find('accounts', accountId);
    if (!acc.assets.includes(asset)) throw new DomainError('ASSET', `Account does not hold ${asset}`);
    const horizon = acc.settings.upcomingHorizonDays;
    const today = parseDate(this.today);
    let free = Math.max(0, this.freeOperating(accountId, asset));
    const steps = []; const shortfalls = [];
    const earmark = (kind, targetId, label, need, priority) => {
      if (need <= 0) return;
      const give = Math.min(need, free);
      if (give > 0) {
        let a = this.earmarkFor(accountId, asset, kind, targetId);
        if (!a) {
          a = { id: this.id('alc'), accountId, asset, kind, targetId, label, amount: 0, consumed: 0, status: 'active', createdAt: iso(this.now), history: [] };
          this.s.allocations.push(a);
        }
        a.amount += give; a.history.push({ at: iso(this.now), add: give, trigger: trigger.kind });
        free -= give;
        steps.push({ priority, kind, targetId, label, amount: give, need });
      }
      if (give < need) shortfalls.push({ priority, kind, targetId, label, shortfall: need - give });
    };
    const open = this.s.obligations.filter((o) => o.accountId === accountId && o.asset === asset && o.status === 'open')
      .map((o) => this.obligationView(o)).sort((a, b) => (b.critical - a.critical) || (parseDate(a.dueDate) - parseDate(b.dueDate)));
    // 1. Due and overdue obligations, 2. Upcoming obligations (within horizon)
    for (const o of open.filter((o) => parseDate(o.dueDate) <= today)) earmark('obligation', o.id, o.name, o.outstanding - o.reserved, 1);
    for (const o of open.filter((o) => parseDate(o.dueDate) > today && parseDate(o.dueDate) <= today + horizon * DAY)) earmark('obligation', o.id, o.name, o.outstanding - o.reserved, 2);
    // 3. Active budget commitments (expense categories, by priority)
    const b = this.activeBudget(accountId, asset);
    if (b) {
      for (const c of [...b.categories].filter((c) => c.kind === 'expense').sort((x, y) => x.priority - y.priority)) {
        const tid = `${b.id}:${c.id}`;
        const e = this.earmarkFor(accountId, asset, 'budget', tid);
        const have = e ? e.amount - e.consumed : 0;
        earmark('budget', tid, `${b.name} · ${c.name}`, c.planned - c.spent - have, 3);
      }
    }
    // 4. Vault funding targets (only vaults with an approved deposit-funding rule). This is a transfer, not an allocation.
    if (trigger.kind === 'deposit' && trigger.amount) {
      for (const v of this.s.vaults.filter((v) => v.accountId === accountId && v.asset === asset && v.status === 'active' && v.fundFromDeposits?.enabled)) {
        const remaining = Math.max(0, v.target - this.vaultBalance(v));
        const want = Math.min(remaining, bps(trigger.amount, v.fundFromDeposits.bps));
        const amt = Math.min(want, free);
        if (amt > 0) {
          const t = this.initiateTransaction({ type: 'system', id: 'allocation_engine' }, {
            accountId, type: 'transfer', asset, amount: amt, source: { kind: 'operating' }, destination: { kind: 'vault', id: v.id },
            memo: `Auto-allocation to ${v.name}`, idempotencyKey: `alloc:${trigger.txnId}:${v.id}`, authorization: { method: 'vault_rule', ruleBy: v.createdBy },
          });
          if (t.status === 'settled') { free -= amt; steps.push({ priority: 4, kind: 'vault', targetId: v.id, label: v.name, amount: amt, need: want, txnId: t.id }); }
        }
        if (amt < want) shortfalls.push({ priority: 4, kind: 'vault', targetId: v.id, label: v.name, shortfall: want - amt });
      }
    }
    // 5. Operating liquidity buffer, 6. Eligible surplus
    const buffer = acc.settings.minOperatingBuffer[asset] || 0;
    const surplus = Math.max(0, free - buffer);
    const run = { id: this.id('arun'), accountId, asset, at: iso(this.now), trigger, steps, shortfalls, operatingKept: Math.min(free, buffer), surplus };
    this.s.allocationRuns.unshift(run);
    const critical = shortfalls.filter((s) => s.priority === 1);
    if (shortfalls.length) {
      const total = shortfalls.reduce((s, x) => s + x.shortfall, 0);
      this.notify(accountId, 'Allocation shortfall', `Short by ${format(total, asset)} across ${shortfalls.length} allocation(s). Protected vaults were not touched.`, critical.length ? 'danger' : 'warning', [{ type: 'allocationRun', id: run.id }]);
      if (critical.length) this.raiseException({ accountId, category: 'insufficient_funds', severity: 'critical', records: critical.map((c) => ({ type: c.kind, id: c.targetId })), reason: `Due obligations are under-funded by ${format(critical.reduce((s, x) => s + x.shortfall, 0), asset)}`, recommendedAction: 'Add funds or reprioritise; protected vaults cannot be used.', dedupKey: `shortfall:${accountId}:${asset}:${this.today}` });
    }
    return run;
  }
  releaseAllocation(actor, { allocationId }) {
    const a = this.find('allocations', allocationId, 'Allocation');
    if (actor.type === 'user') this.requireAccess(actor, a.accountId, 'budget.manage');
    a.history.push({ at: iso(this.now), released: a.amount - a.consumed, by: actorLabel(actor) });
    a.status = 'released';
    return a;
  }

  // ---------- transaction engine (PRD §9) ----------
  event(txn, status, note) {
    txn.status = status;
    this.s.txnEvents.push({ id: this.id('tev'), txnId: txn.id, at: iso(this.now), status, note });
  }
  initiateTransaction(actor, p) {
    const acc = this.find('accounts', p.accountId, 'Account');
    const scopedKey = p.idempotencyKey ? `${acc.id}:${p.idempotencyKey}` : null; // keys never collide across accounts
    if (scopedKey && this.s.idempotency[scopedKey]) {
      const prev = this.find('transactions', this.s.idempotency[scopedKey]);
      const ends = (src, dst) => JSON.stringify([src?.kind, src?.id || null, dst?.kind, dst?.id || null]);
      const same = prev.type === p.type && prev.asset === p.asset && prev.amount === p.amount && ends(prev.source, prev.destination) === ends(p.source, p.destination);
      if (!same) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This idempotency key was already used for a different transaction');
      return prev; // no duplicate execution
    }
    if (!ENDPOINTS[p.type]) throw new DomainError('VALIDATION', `Unknown transaction type ${p.type}`);
    assertAsset(p.asset);
    assertAmount(p.amount); // malformed requests are refused outright, never recorded
    const txn = {
      id: this.id('txn'), accountId: acc.id, type: p.type, asset: p.asset, amount: p.amount,
      network: p.asset === 'USDC' ? 'arbitrum' : null,
      source: p.source, destination: p.destination, initiator: actorLabel(actor), initiatorType: actor.type,
      obligationId: p.obligationId || null, budgetRef: p.budgetRef || null, memo: p.memo || '', fiat: p.fiat || null, departmentId: p.departmentId || null,
      idempotencyKey: p.idempotencyKey || `auto:${(this.s.seq.txn || 0) + 1}`,
      authorization: null, status: 'initiated', providerRef: null, attempts: 0, earmarkUsed: 0, budgetEarmarkUsed: 0,
      createdAt: iso(this.now), settledAt: null, failureReason: null, linkedTxnId: p.linkedTxnId || null,
      mandateId: null,
    };
    this.s.transactions.unshift(txn);
    this.s.idempotency[`${acc.id}:${txn.idempotencyKey}`] = txn.id;
    this.event(txn, 'initiated', `by ${txn.initiator}`);
    try {
      this.validate(txn, actor);
      this.event(txn, 'validated');
      const auth = this.authorize(txn, actor, p.authorization);
      if (auth.decision === 'deny') throw new DomainError('CONTROL_DENIED', auth.reasons.join('; '));
      if (auth.decision === 'approval_required') {
        const ap = {
          id: this.id('apr'), accountId: acc.id, kind: 'transaction', txnId: txn.id, reasons: auth.reasons,
          requestedBy: txn.initiator, requestedByType: actor.type, requestedById: actor.id, status: 'pending', createdAt: iso(this.now),
          summary: describeTxn(txn, this),
        };
        this.s.approvals.unshift(ap);
        txn.authorization = { method: 'pending_approval', approvalId: ap.id };
        this.event(txn, 'awaiting_approval', auth.reasons.join('; '));
        this.notify(acc.id, 'Approval needed', `${ap.summary} — ${auth.reasons.join('; ')}`, 'warning', [{ type: 'approval', id: ap.id }, { type: 'transaction', id: txn.id }]);
        this.audit(actor, acc.id, 'transaction.initiate', 'awaiting_approval', txn.id);
        return txn;
      }
      txn.authorization = { method: auth.method, by: txn.initiator, at: iso(this.now), mandateId: auth.mandateId || null };
      txn.mandateId = auth.mandateId || null;
      this.execute(txn);
      if (actor.type === 'agent' && txn.mandateId) this.find('mandates', txn.mandateId).failures = 0; // suspension counts consecutive failures
      this.audit(actor, acc.id, 'transaction.initiate', txn.status, txn.id);
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      txn.failureReason = e.message;
      this.event(txn, 'rejected', e.message);
      this.audit(actor, acc.id, 'transaction.initiate', 'rejected', `${txn.id}: ${e.message}`);
      if (actor.type === 'agent') this.agentFailure(actor, txn, e.message);
    }
    return txn;
  }
  validate(txn, actor) {
    const acc = this.find('accounts', txn.accountId);
    assertAsset(txn.asset);
    if (!acc.assets.includes(txn.asset)) throw new DomainError('ASSET', `Account does not hold ${txn.asset}`);
    assertAmount(txn.amount);
    if (txn.amount <= 0) throw new DomainError('VALIDATION', 'Amount must be positive');
    const [srcKinds, dstKinds] = ENDPOINTS[txn.type];
    if (!txn.source || !srcKinds.includes(txn.source.kind)) throw new DomainError('VALIDATION', `A ${txn.type.replace('_', ' ')} must come from ${srcKinds.join(' or ')}`);
    if (!txn.destination || !dstKinds.includes(txn.destination.kind)) throw new DomainError('VALIDATION', `A ${txn.type.replace('_', ' ')} must go to ${dstKinds.join(' or ')}`);
    if (['deposit', 'refund'].includes(txn.type) && actor.type === 'agent') throw new DomainError('AGENT_FORBIDDEN', 'Agents cannot create inbound money');
    if (txn.type === 'refund' && actor.type !== 'system') throw new DomainError('VALIDATION', 'Refunds are recorded through the refund workflow');
    if (txn.destination.kind === 'external' && !txn.destination.id) throw new DomainError('VALIDATION', 'Choose a recipient');
    if (actor.type === 'user') {
      const perm = txn.type === 'deposit' ? 'deposit' : txn.source.kind === 'vault' ? 'withdraw' : txn.destination.kind === 'vault' ? 'deposit' : 'pay';
      if (!this.can(actor, acc, perm)) throw new DomainError('FORBIDDEN', `Your role cannot perform '${perm}'`);
    }
    const out = txn.destination.kind === 'external';
    if (out && !this.isVerified(acc)) throw new DomainError('COMPLIANCE', 'Complete KYC/KYB before sending money out');
    // vaults: ownership, status, asset compatibility
    for (const end of [txn.source, txn.destination]) {
      if (end.kind === 'vault') {
        const v = this.find('vaults', end.id, 'Vault');
        if (v.accountId !== acc.id) throw new DomainError('ISOLATION', 'Vault belongs to a different account');
        if (v.asset !== txn.asset) throw new DomainError('ASSET', `Vault holds ${v.asset}, not ${txn.asset}`);
        if (v.status !== 'active') throw new DomainError('VAULT', `Vault is ${v.status.replace('_', ' ')}`);
      }
    }
    if (out) {
      const r = this.find('recipients', txn.destination.id, 'Recipient');
      if (r.accountId !== acc.id) throw new DomainError('ISOLATION', 'Recipient belongs to a different account');
      if (r.sanctioned) throw new DomainError('COMPLIANCE', 'Recipient is blocked by sanctions screening');
      if (!r.verified) throw new DomainError('VALIDATION', 'Recipient details are not verified');
      const offramp = !r.network && r.institution && txn.asset === 'USDC'; // Paycrest converts USDC → bank payout
      if ((r.network && txn.asset !== 'USDC') || (!r.network && txn.asset === 'USDC' && !offramp)) throw new DomainError('ASSET', 'Recipient cannot receive this asset');
    }
    if (txn.obligationId) {
      const o = this.obligationView(this.find('obligations', txn.obligationId, 'Obligation'));
      if (o.accountId !== acc.id || o.status !== 'open') throw new DomainError('OBLIGATION', 'Obligation is not open on this account');
      if (txn.amount > o.outstanding) throw new DomainError('OBLIGATION', `Amount exceeds the outstanding ${format(o.outstanding, o.asset)}`);
    }
    this.checkFunds(txn);
  }
  checkFunds(txn) {
    if (txn.type === 'deposit' || txn.source.kind === 'external') return;
    if (txn.source.kind === 'operating') {
      let usable = this.freeOperating(txn.accountId, txn.asset);
      if (txn.obligationId) { const e = this.earmarkFor(txn.accountId, txn.asset, 'obligation', txn.obligationId); if (e) usable += e.amount - e.consumed; }
      if (txn.budgetRef) { const e = this.earmarkFor(txn.accountId, txn.asset, 'budget', txn.budgetRef); if (e) usable += e.amount - e.consumed; }
      if (txn.amount > usable) {
        throw new DomainError('INSUFFICIENT_FUNDS', `Only ${format(Math.max(0, usable), txn.asset)} is available. Money reserved for obligations and protected vaults cannot be used.`);
      }
    } else if (txn.source.kind === 'vault') {
      const v = this.vaultView(this.find('vaults', txn.source.id));
      if (txn.amount > v.available) {
        const why = v.unlocked ? 'exceeds the vault balance' : `is locked until ${v.unlock === 'date' ? v.targetDate : v.unlock === 'amount' ? 'the target amount is reached' : `${v.targetDate} and the target amount is reached`}`;
        throw new DomainError('VAULT_LOCKED', `${format(txn.amount, txn.asset)} from ${v.name} ${why}. Only ${format(v.available, v.asset)} is releasable. No user, agent or administrator can override this.`);
      }
    }
  }
  // Financial Control Layer (PRD §4F, §9.5, §13.3)
  authorize(txn, actor, preAuth) {
    const acc = this.find('accounts', txn.accountId);
    const reasons = [];
    if (txn.type === 'deposit') return { decision: 'allow', method: 'deposit' };
    const outgoing = txn.destination.kind === 'external';
    const perTxn = acc.settings.perTxnLimit[txn.asset];
    if (perTxn && txn.amount > perTxn) return { decision: 'deny', reasons: [`Above the per-transaction limit of ${format(perTxn, txn.asset)}`] };
    if (actor.type === 'system') {
      if (preAuth && ['vault_rule', 'standing_instruction', 'vault_payout_rule'].includes(preAuth.method)) return { decision: 'allow', method: preAuth.method };
      return { decision: 'deny', reasons: ['System actions need a pre-approved rule'] };
    }
    if (outgoing) {
      const today = this.today;
      const spentToday = this.s.transactions.filter((t) => t.accountId === acc.id && t.asset === txn.asset && t.id !== txn.id && t.destination.kind === 'external' && t.createdAt.slice(0, 10) === today && ['submitted', 'pending_settlement', 'settled'].includes(t.status)).reduce((s, t) => s + t.amount, 0);
      const daily = acc.settings.dailyLimit[txn.asset];
      if (daily && spentToday + txn.amount > daily) reasons.push(`Daily limit of ${format(daily, txn.asset)} would be exceeded`);
      const thr = acc.settings.approvalThreshold[txn.asset];
      if (thr && txn.amount > thr) reasons.push(`Above the approval threshold of ${format(thr, txn.asset)}`);
    }
    if (actor.type === 'agent') {
      const m = this.activeMandate(acc.id, actor.id);
      if (!m) return { decision: 'deny', reasons: ['Agent has no active mandate on this account'] };
      if (m.autonomy <= 1) return { decision: 'deny', reasons: ['Agent mandate is observe-only'] };
      const action = txn.destination.kind === 'vault' ? 'fund_vault' : txn.obligationId ? 'pay_obligation' : 'pay';
      if (!m.actions.includes(action)) return { decision: 'deny', reasons: [`Mandate does not permit '${action}'`] };
      if (m.autonomy === 2) reasons.push('Agent mandate is recommend-only');
      const cap = m.maxPerTxn[txn.asset] || 0;
      if (txn.amount > cap) reasons.push(`Above the agent's per-transaction cap of ${format(cap, txn.asset)}`);
      const used = this.mandateUsage(m, txn.asset);
      if (used.day + txn.amount > (m.dailyCap[txn.asset] || 0)) reasons.push("Agent's daily cap would be exceeded");
      if (used.month + txn.amount > (m.monthlyCap[txn.asset] || 0)) reasons.push("Agent's monthly cap would be exceeded");
      if (outgoing && m.allowedRecipientIds && !m.allowedRecipientIds.includes(txn.destination.id)) reasons.push('Recipient is outside the agent mandate');
      if (m.autonomy === 3 && reasons.length && !m.escalateOutsideMandate) return { decision: 'deny', reasons };
      return reasons.length ? { decision: 'approval_required', reasons, mandateId: m.id } : { decision: 'allow', method: 'agent_mandate', mandateId: m.id };
    }
    // human
    const role = this.roleFor(actor.id, acc);
    if (outgoing && ALWAYS_APPROVE_ROLES.includes(role)) reasons.push(`${role} payments need approval`);
    return reasons.length ? { decision: 'approval_required', reasons } : { decision: 'allow', method: 'user' };
  }
  execute(txn) {
    this.checkFunds(txn);
    const acc = this.find('accounts', txn.accountId);
    if (acc.settlement === 'chain' && this.executeLive) { this.executeLive(txn, acc); return; }
    const glFor = (end) => end.kind === 'operating' ? this.operatingGl(acc.id, txn.asset)
      : end.kind === 'vault' ? this.vaultGl(this.find('vaults', end.id))
        : this.ledgerAccount(acc.id, end.dir === 'in' ? 'external_in' : 'external_out', txn.asset, end.dir === 'in' ? 'equity' : 'expense', '');
    const internal = txn.source.kind !== 'external' && txn.destination.kind !== 'external';
    if (internal) {
      this.event(txn, 'submitted');
      this.consumeEarmarks(txn);
      this.post({ accountId: acc.id, txnId: txn.id, memo: txn.memo || txn.type, lines: [
        { gl: glFor(txn.destination).id, debit: txn.amount, credit: 0 },
        { gl: glFor(txn.source).id, debit: 0, credit: txn.amount },
      ] });
      txn.settledAt = iso(this.now);
      this.event(txn, 'settled', 'internal ledger transfer');
      this.afterSettle(txn);
      return;
    }
    // External leg: submit to (simulated) payment provider / chain; settle on verified confirmation.
    txn.attempts += 1;
    txn.providerRef = `${txn.asset === 'USDC' ? 'ARB-0x' : 'PSP-'}${txn.id.replace('txn_', '')}${txn.attempts > 1 ? '-r' + txn.attempts : ''}`;
    this.event(txn, 'submitted', `to ${txn.asset === 'USDC' ? 'Arbitrum' : 'payment provider'} (${txn.providerRef})`);
    if (txn.type !== 'deposit' && txn.type !== 'refund') this.consumeEarmarks(txn);
    this.event(txn, 'pending_settlement', 'awaiting provider/chain confirmation');
  }
  consumeEarmarks(txn) {
    if (txn.obligationId) {
      const e = this.earmarkFor(txn.accountId, txn.asset, 'obligation', txn.obligationId);
      if (e) { const use = Math.min(txn.amount, e.amount - e.consumed); e.consumed += use; txn.earmarkUsed = use; }
    }
    if (txn.budgetRef) {
      const e = this.earmarkFor(txn.accountId, txn.asset, 'budget', txn.budgetRef);
      if (e) { const use = Math.min(txn.amount - txn.earmarkUsed, e.amount - e.consumed); e.consumed += use; txn.budgetEarmarkUsed = use; }
    }
  }
  restoreEarmarks(txn) {
    if (txn.earmarkUsed) { const e = this.earmarkFor(txn.accountId, txn.asset, 'obligation', txn.obligationId); if (e) e.consumed -= txn.earmarkUsed; txn.earmarkUsed = 0; }
    if (txn.budgetEarmarkUsed) { const e = this.earmarkFor(txn.accountId, txn.asset, 'budget', txn.budgetRef); if (e) e.consumed -= txn.budgetEarmarkUsed; txn.budgetEarmarkUsed = 0; }
  }
  // Simulated provider / chain confirmations. Deterministic outcomes for demo:
  //  - recipient account ending 0000 → permanent failure (invalid account)
  //  - recipient account ending 9999 → transient timeout on first attempt (retryable)
  providerOutcome(txn) {
    if (txn.destination.kind !== 'external') return { ok: true };
    const r = this.find('recipients', txn.destination.id);
    const acctNo = r.accountNumber || r.address || '';
    if (acctNo.endsWith('0000')) return { ok: false, retryable: false, reason: 'Beneficiary account is invalid or closed (provider code 07)' };
    if (acctNo.endsWith('9999') && txn.attempts < 2) return { ok: false, retryable: true, reason: 'Provider timeout (code 91). Safe to retry; no money left the account.' };
    return { ok: true };
  }
  processProvider() {
    const done = [];
    for (const txn of [...this.s.transactions].reverse().filter((t) => t.status === 'pending_settlement' && this.s.accounts.find((a) => a.id === t.accountId)?.settlement !== 'chain')) {
      const out = this.providerOutcome(txn);
      if (!out.ok) { this.failTxn(txn, out.reason, out.retryable); done.push(txn.id); continue; }
      this.settleExternal(txn);
      done.push(txn.id);
    }
    return { processed: done };
  }
  settleExternal(txn) {
    const acc = this.find('accounts', txn.accountId);
    const from = txn.source.kind === 'external' ? this.ledgerAccount(acc.id, txn.type === 'refund' ? 'external_out' : 'external_in', txn.asset, txn.type === 'refund' ? 'expense' : 'equity', '')
      : txn.source.kind === 'operating' ? this.operatingGl(acc.id, txn.asset) : this.vaultGl(this.find('vaults', txn.source.id));
    const to = txn.destination.kind === 'external' ? this.ledgerAccount(acc.id, 'external_out', txn.asset, 'expense', '')
      : txn.destination.kind === 'operating' ? this.operatingGl(acc.id, txn.asset) : this.vaultGl(this.find('vaults', txn.destination.id));
    // Settlement evidence from the provider/chain is recorded first; the ledger posts only on verified settlement.
    this.s.providerRecords.push({ id: this.id('prv'), accountId: acc.id, ref: txn.providerRef, amount: txn.amount, asset: txn.asset, direction: txn.destination.kind === 'external' ? 'out' : 'in', at: iso(this.now), status: 'success', confirmations: txn.asset === 'USDC' ? 12 : null });
    this.post({ accountId: acc.id, txnId: txn.id, memo: txn.memo || txn.type, lines: [
      { gl: to.id, debit: txn.amount, credit: 0 },
      { gl: from.id, debit: 0, credit: txn.amount },
    ] });
    txn.settledAt = iso(this.now);
    this.event(txn, 'settled', txn.hederaTx ? `confirmed on Hedera (${txn.hederaTx})` : `confirmed by ${txn.asset === 'USDC' ? 'Arbitrum (12 confirmations)' : 'provider'}`);
    this.s.reconciliation.push({ id: this.id('rec'), accountId: acc.id, txnId: txn.id, providerRef: txn.providerRef, status: 'matched', at: iso(this.now) });
    this.afterSettle(txn);
  }
  afterSettle(txn) {
    const acc = this.find('accounts', txn.accountId);
    if (txn.obligationId) {
      const o = this.find('obligations', txn.obligationId);
      o.paid += txn.amount;
      if (o.fiat && txn.fiat) o.fiat.paid += txn.fiat.amount;
      if (o.fiat ? o.fiat.paid >= o.fiat.amount : o.paid >= o.amount) {
        if (o.fiat) o.amount = o.paid;
        o.status = 'paid'; o.paidAt = iso(this.now);
        const e = this.earmarkFor(acc.id, o.asset, 'obligation', o.id);
        if (e) e.status = 'consumed';
      }
    }
    if (txn.budgetRef) {
      const [bid, cid] = txn.budgetRef.split(':');
      const b = this.s.budgets.find((x) => x.id === bid);
      const c = b?.categories.find((x) => x.id === cid);
      if (c) c.spent += txn.amount;
    }
    for (const end of [txn.source, txn.destination]) if (end.kind === 'vault') this.refreshVault(this.find('vaults', end.id));
    const label = describeTxn(txn, this);
    this.notify(acc.id, txn.type === 'deposit' ? 'Deposit received' : 'Transaction settled', label, 'success', [{ type: 'transaction', id: txn.id }]);
    if (txn.type === 'deposit' && txn.destination.kind === 'operating') {
      const run = this.runAllocation(acc.id, txn.asset, { kind: 'deposit', txnId: txn.id, amount: txn.amount });
      txn.allocationRunId = run.id;
    }
    for (const h of this.hooks) h('settled', txn);
  }
  failTxn(txn, reason, retryable) {
    this.restoreEarmarks(txn);
    txn.failureReason = reason; txn.retryable = !!retryable;
    this.event(txn, 'failed', reason);
    this.notify(txn.accountId, 'Payment failed', `${describeTxn(txn, this)} — ${reason}`, 'danger', [{ type: 'transaction', id: txn.id }]);
    this.raiseException({ accountId: txn.accountId, category: 'failed_transaction', severity: retryable ? 'medium' : 'high', records: [{ type: 'transaction', id: txn.id }], reason, recommendedAction: retryable ? 'Retry the payment (same idempotency key, no duplicate debit)' : 'Correct the recipient details, then initiate a new payment', dedupKey: `fail:${txn.id}` });
    for (const h of this.hooks) h('failed', txn);
  }
  retryTransaction(actor, { txnId }) {
    const txn = this.find('transactions', txnId, 'Transaction');
    if (actor.type === 'user') this.requireAccess(actor, txn.accountId, 'pay');
    if (txn.status !== 'failed') throw new DomainError('RETRY', 'Only failed transactions can be retried');
    if (!txn.retryable) throw new DomainError('RETRY', 'This failure is not retryable');
    if (txn.attempts >= 3) throw new DomainError('RETRY', 'Retry limit reached');
    this.validate(txn, actor);
    this.execute(txn);
    const ex = this.s.exceptions.find((e) => e.dedupKey === `fail:${txn.id}` && e.status === 'open');
    if (ex) ex.history.push({ at: iso(this.now), event: 'retried', by: actorLabel(actor) });
    this.audit(actor, txn.accountId, 'transaction.retry', txn.status, txn.id);
    return txn;
  }
  cancelTransaction(actor, { txnId }) {
    const txn = this.find('transactions', txnId, 'Transaction');
    if (actor.type === 'user') this.requireAccess(actor, txn.accountId, 'pay');
    if (!['awaiting_approval', 'failed'].includes(txn.status)) throw new DomainError('CANCEL', `A ${txn.status} transaction cannot be cancelled`);
    const ap = this.s.approvals.find((a) => a.txnId === txn.id && a.status === 'pending');
    if (ap) { ap.status = 'cancelled'; ap.decidedAt = iso(this.now); }
    this.event(txn, 'cancelled', `by ${actorLabel(actor)}`);
    for (const e of this.s.exceptions) if (e.dedupKey === `fail:${txn.id}` && e.status === 'open') { e.status = 'resolved'; e.history.push({ at: iso(this.now), event: 'resolved: transaction cancelled' }); }
    return txn;
  }
  refundTransaction(actor, { txnId, amount }) {
    const orig = this.find('transactions', txnId, 'Transaction');
    if (actor.type === 'user') this.requireAccess(actor, orig.accountId, 'pay');
    if (orig.status !== 'settled' || orig.destination.kind !== 'external') throw new DomainError('REFUND', 'Only settled outgoing payments can be refunded');
    const already = this.s.transactions.filter((t) => t.linkedTxnId === orig.id && t.type === 'refund' && t.status !== 'rejected' && t.status !== 'failed').reduce((s, t) => s + t.amount, 0);
    const amt = amount ?? orig.amount - already;
    if (amt <= 0 || amt + already > orig.amount) throw new DomainError('REFUND', 'Refund exceeds the original amount');
    const t = this.initiateTransaction({ type: 'system', id: 'refunds' }, {
      accountId: orig.accountId, type: 'refund', asset: orig.asset, amount: amt,
      source: { kind: 'external', id: orig.destination.id }, destination: { kind: 'operating' },
      linkedTxnId: orig.id, memo: `Refund of ${orig.id}`, idempotencyKey: `refund:${orig.id}:${already}`,
      authorization: { method: 'standing_instruction' },
    });
    t.type = 'refund';
    this.audit(actor, orig.accountId, 'transaction.refund', t.status, `${t.id} for ${orig.id}`);
    return t;
  }
  // Deposit (Flow C) — fiat via provider, or USDC on Arbitrum. Pending until verified.
  deposit(actor, { accountId, asset, amount, destination = { kind: 'operating' }, channel = 'bank_transfer', idempotencyKey, memo }) {
    const dacc = this.requireAccess(actor, accountId, 'deposit');
    if (dacc.settlement === 'chain') throw new DomainError('CHAIN', 'Deposits arrive on-chain. Send USDC to your treasury account, or use "Fund with naira" (Paycrest on-ramp).');
    return this.initiateTransaction(actor, {
      accountId, type: 'deposit', asset, amount, source: { kind: 'external', dir: 'in', channel }, destination,
      memo: memo || `${asset === 'USDC' ? 'USDC deposit (Arbitrum)' : 'Bank deposit'}${destination.kind === 'vault' ? ' to vault' : ''}`,
      idempotencyKey,
    });
  }
  pay(actor, { accountId, recipientId, asset, amount, fiat, obligationId, budgetRef, memo, departmentId, source = { kind: 'operating' }, idempotencyKey }) {
    const pacc = this.find('accounts', accountId, 'Account');
    if (fiat) {
      // Pay an exact naira amount from USDC via Paycrest: hold the USDC estimate (+1% headroom); the worker re-quotes exactly.
      if (pacc.settlement !== 'chain') throw new DomainError('VALIDATION', 'Fiat-amount payouts are for on-chain (USDC) accounts');
      if (fiat.currency !== 'NGN') throw new DomainError('VALIDATION', 'Paycrest payouts are enabled for NGN');
      assertAmount(fiat.amount); if (fiat.amount <= 0) throw new DomainError('VALIDATION', 'Amount must be positive');
      asset = 'USDC'; amount = this.usdcForFiat(fiat.amount, this.fxRate('USDC', 'NGN'));
    }
    return this.initiateTransaction(actor, {
      accountId, type: source.kind === 'vault' ? 'vault_payout' : 'payout', asset, amount, source, fiat: fiat || null, departmentId,
      destination: { kind: 'external', id: recipientId }, obligationId, budgetRef, memo, idempotencyKey,
    });
  }
  transfer(actor, { accountId, asset, amount, from, to, memo, idempotencyKey }) {
    return this.initiateTransaction(actor, {
      accountId, type: from?.kind === 'vault' ? 'vault_withdrawal' : 'transfer', asset, amount, source: from, destination: to, memo, idempotencyKey,
    });
  }

  // ---------- approvals ----------
  decideApproval(actor, { approvalId, decision, note }) {
    const ap = this.find('approvals', approvalId, 'Approval');
    if (!['approve', 'reject'].includes(decision)) throw new DomainError('VALIDATION', 'Decision must be approve or reject');
    if (actor.type !== 'user') throw new DomainError('AGENT_FORBIDDEN', 'Only a human can approve or reject');
    const acc = this.requireAccess(actor, ap.accountId, 'approve');
    if (ap.status !== 'pending') throw new DomainError('APPROVAL', `Already ${ap.status}`);
    if (ap.requestedByType === 'user' && ap.requestedById === actor.id && this.roleFor(actor.id, acc) !== 'owner') {
      throw new DomainError('APPROVAL', 'You cannot approve your own request');
    }
    ap.status = decision === 'approve' ? 'approved' : 'rejected';
    ap.decidedBy = actorLabel(actor); ap.decidedAt = iso(this.now); ap.note = note || '';
    const txn = this.find('transactions', ap.txnId);
    if (ap.status === 'rejected') {
      this.event(txn, 'cancelled', `rejected by ${ap.decidedBy}`);
    } else {
      txn.authorization = { method: 'approval', by: ap.decidedBy, at: ap.decidedAt, approvalId: ap.id };
      try { this.execute(txn); } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        txn.failureReason = e.message; this.event(txn, 'rejected', `re-validation failed: ${e.message}`);
      }
    }
    this.audit(actor, ap.accountId, 'approval.decide', ap.status, `${ap.id} → ${txn.id} ${txn.status}`);
    return { approval: ap, transaction: txn };
  }

  // ---------- agent mandates (PRD §13.3) ----------
  activeMandate(accountId, agentId) {
    return this.s.mandates.find((m) => m.accountId === accountId && m.agentId === agentId && m.status === 'active' && (!m.expiresAt || parseDate(m.expiresAt) > this.now));
  }
  mandateUsage(m, asset) {
    const ts = this.s.transactions.filter((t) => t.mandateId === m.id && t.asset === asset && ['submitted', 'pending_settlement', 'settled'].includes(t.status));
    const day = ts.filter((t) => t.createdAt.slice(0, 10) === this.today).reduce((s, t) => s + t.amount, 0);
    const month = ts.filter((t) => t.createdAt.slice(0, 7) === this.today.slice(0, 7)).reduce((s, t) => s + t.amount, 0);
    return { day, month };
  }
  setMandate(actor, p) {
    // AI agents can never create or widen their own (or any) authority.
    if (actor.type !== 'user') throw new DomainError('AGENT_CANNOT_CHANGE_AUTHORITY', 'Agents cannot change mandates or permissions');
    const acc = this.find('accounts', p.accountId, 'Account');
    if (this.roleFor(actor.id, acc) !== 'owner') throw new DomainError('FORBIDDEN', 'Only the owner can grant or change agent mandates');
    if (!AGENTS.find((a) => a.id === p.agentId)) throw new DomainError('NOT_FOUND', 'Unknown agent');
    let m = this.s.mandates.find((x) => x.accountId === acc.id && x.agentId === p.agentId && x.status !== 'revoked');
    const fields = {
      autonomy: p.autonomy, actions: p.actions || [], maxPerTxn: p.maxPerTxn || {}, dailyCap: p.dailyCap || {}, monthlyCap: p.monthlyCap || {},
      allowedRecipientIds: p.allowedRecipientIds || null, expiresAt: p.expiresAt || null, escalateOutsideMandate: p.escalateOutsideMandate !== false,
      status: p.status || 'active',
    };
    if (![1, 2, 3, 4].includes(fields.autonomy)) throw new DomainError('VALIDATION', 'Autonomy must be 1–4');
    if (!['active', 'suspended'].includes(fields.status)) throw new DomainError('VALIDATION', 'Status must be active or suspended');
    for (const a of fields.actions) if (!AGENT_ACTIONS.includes(a)) throw new DomainError('VALIDATION', `Unknown agent action ${a}`);
    for (const k of ['maxPerTxn', 'dailyCap', 'monthlyCap']) for (const [asset, v] of Object.entries(fields[k])) { assertAsset(asset); assertAmount(v, k); if (v < 0) throw new DomainError('VALIDATION', `${k} cannot be negative`); }
    if (fields.expiresAt) assertDate(fields.expiresAt, 'Expiry date');
    if (fields.allowedRecipientIds) for (const r of fields.allowedRecipientIds) this.ownRecipient(acc.id, r);
    if (m) {
      m.history.push({ at: iso(this.now), by: actorLabel(actor), before: pick(m, Object.keys(fields)) });
      Object.assign(m, fields);
      m.failures = 0;
    } else {
      m = { id: this.id('mdt'), accountId: acc.id, agentId: p.agentId, createdBy: actorLabel(actor), createdAt: iso(this.now), history: [], failures: 0, ...fields };
      this.s.mandates.push(m);
    }
    this.audit(actor, acc.id, 'mandate.set', 'ok', `${p.agentId} autonomy ${m.autonomy}`);
    return m;
  }
  agentFailure(actor, txn, reason) {
    const m = this.activeMandate(txn.accountId, actor.id);
    if (!m) return;
    m.failures = (m.failures || 0) + 1;
    if (m.failures >= 3) {
      m.status = 'suspended';
      this.raiseException({ accountId: txn.accountId, category: 'agent_suspended', severity: 'high', records: [{ type: 'mandate', id: m.id }], reason: `${actor.id} was suspended after 3 failed actions (last: ${reason})`, recommendedAction: 'Review the agent log and re-enable the mandate if appropriate', dedupKey: `susp:${m.id}` });
    }
  }

  // ---------- exceptions ----------
  resolveException(actor, { exceptionId, note }) {
    const ex = this.find('exceptions', exceptionId, 'Exception');
    if (actor.type === 'user') {
      const acc = this.requireAccess(actor, ex.accountId, 'view');
      if (!this.can(actor, acc, 'reconcile') && !this.can(actor, acc, 'approve')) throw new DomainError('FORBIDDEN', 'Only owners, directors and accountants can resolve exceptions');
    }
    if (ex.status !== 'open') throw new DomainError('EXCEPTION', 'Exception is already resolved');
    ex.status = 'resolved';
    ex.history.push({ at: iso(this.now), event: 'resolved', by: actorLabel(actor), note: note || '' });
    return ex;
  }

  // ---------- time & schedules ----------
  advanceTime(days = 1, runAgents) {
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new DomainError('VALIDATION', 'Days must be a whole number from 1 to 90');
    const log = [];
    for (let i = 0; i < days; i++) {
      this.s.clockMs += DAY;
      log.push(...this.runScheduled(runAgents));
    }
    return { today: this.today, log };
  }
  runScheduled(runAgents) {
    const log = [];
    log.push({ job: 'provider', ...this.processProvider() });
    // Vault auto-funding (standing instruction approved at vault creation)
    for (const v of this.s.vaults.filter((v) => v.status === 'active' && !v.chainVaultId && v.funding?.method === 'auto' && v.funding.nextRunAt <= this.today)) {
      const step = { daily: 1, weekly: 7, monthly: 30 }[v.funding.frequency];
      v.funding.nextRunAt = dateOf(parseDate(v.funding.nextRunAt) + step * DAY);
      const remaining = Math.max(0, v.target - this.vaultBalance(v));
      if (!remaining) continue;
      const amt = Math.min(v.funding.amount, remaining);
      const t = this.initiateTransaction({ type: 'system', id: 'scheduler' }, {
        accountId: v.accountId, type: 'transfer', asset: v.asset, amount: amt, source: { kind: 'operating' }, destination: { kind: 'vault', id: v.id },
        memo: `Scheduled ${v.funding.frequency} funding — ${v.name}`, idempotencyKey: `autofund:${v.id}:${this.today}`, authorization: { method: 'standing_instruction' },
      });
      if (t.status !== 'settled') this.notify(v.accountId, 'Vault funding skipped', `${v.name}: ${t.failureReason}`, 'warning', [{ type: 'vault', id: v.id }]);
      log.push({ job: 'autofund', vault: v.id, status: t.status });
    }
    // Unlock checks & configured payouts
    for (const v of this.s.vaults.filter((v) => v.status === 'active')) {
      const view = this.vaultView(v);
      if (view.unlocked && !v.unlockedNotified) {
        v.unlockedNotified = true;
        v.history.push({ at: iso(this.now), event: 'release_eligible' });
        this.notify(v.accountId, 'Vault release conditions met', `${v.name} is now eligible for release (${format(view.balance, v.asset)}).`, 'success', [{ type: 'vault', id: v.id }]);
        if (v.chainVaultId) { /* released by the owner's wallet */ } else if (v.payout?.mode === 'recipient' && view.available > 0) {
          this.initiateTransaction({ type: 'system', id: 'vault_payout' }, { accountId: v.accountId, type: 'vault_payout', asset: v.asset, amount: view.available, source: { kind: 'vault', id: v.id }, destination: { kind: 'external', id: v.payout.recipientId }, memo: `Configured payout — ${v.name}`, idempotencyKey: `payout:${v.id}`, authorization: { method: 'vault_payout_rule' } });
        } else if (v.payout?.mode === 'self' && view.available > 0) {
          this.initiateTransaction({ type: 'system', id: 'vault_payout' }, { accountId: v.accountId, type: 'vault_withdrawal', asset: v.asset, amount: view.available, source: { kind: 'vault', id: v.id }, destination: { kind: 'operating' }, memo: `Configured release to operating — ${v.name}`, idempotencyKey: `payout:${v.id}`, authorization: { method: 'vault_payout_rule' } });
        }
        log.push({ job: 'unlock', vault: v.id });
      }
    }
    if (runAgents) log.push(...runAgents(this));
    return log;
  }
}

export function actorLabel(actor) {
  if (!actor) return 'unknown';
  return actor.type === 'user' ? actor.id : `${actor.type}:${actor.id}`;
}
function pick(o, keys) { const r = {}; for (const k of keys) r[k] = clone(o[k] ?? null); return r; }
export function describeTxn(t, eng) {
  const amt = format(t.amount, t.asset);
  const name = (end) => {
    if (end.kind === 'operating') return 'Operating';
    if (end.kind === 'vault') return `Vault “${eng.s.vaults.find((v) => v.id === end.id)?.name}”`;
    if (end.kind === 'external' && end.id) return eng.s.recipients.find((r) => r.id === end.id)?.name || 'External';
    if (end.kind === 'external' && (end.address || end.from)) { const a = end.address || end.from; return a.startsWith('loan:') ? `Loan #${a.slice(5)}` : `${a.slice(0, 6)}…${a.slice(-4)}`; }
    return t.asset === 'USDC' ? 'Arbitrum wallet' : 'Bank';
  };
  return `${amt} · ${name(t.source)} → ${name(t.destination)}`;
}
export { DAY, iso, dateOf, parseDate, ASSETS };
