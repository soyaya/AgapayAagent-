// Live-mode extensions of the financial core:
//   - identity: registration, KYC/KYB submission and platform review, invitations
//   - on-chain settlement: wallet-linked treasury accounts, vault mirroring, chain-event ingestion
//   - Paycrest off-ramp payouts (outbox) and on-ramp deposits, with an "in transit" clearing account
//   - fiat-denominated obligations funded in USDC (FX-aware reservations)
//   - receivables (customers & invoices), payroll runs, departments & branches
// All chain/provider effects enter the engine only through *system* commands issued by the server
// after it has verified the evidence (signatures, receipts, confirmations).
import { DomainError, assertDate, iso, dateOf, parseDate, DAY, describeTxn, ROLE_PERMISSIONS, screenHit } from './engine.js';
import { format, assertAmount, assertAsset, ASSETS } from './money.js';

const SYS = { type: 'system', id: 'live' };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const lower = (a) => String(a || '').toLowerCase();
const ceilDiv = (a, b) => Math.ceil(a / b);

export const liveMethods = {
  // ======================================================== identity & onboarding (Flow A)
  registerUser({ name, email, passwordHash, platformAdmin = false, settlement = 'simulated' }) {
    name = String(name || '').trim(); email = lower(String(email || '').trim());
    if (name.length < 2) throw new DomainError('VALIDATION', 'Please enter your full name');
    if (!EMAIL_RE.test(email)) throw new DomainError('VALIDATION', 'Please enter a valid email address');
    if (this.s.users.some((u) => lower(u.email) === email)) throw new DomainError('EMAIL_TAKEN', 'An account with this email already exists');
    const u = { id: this.id('usr'), name, email, passwordHash, kyc: 'unsubmitted', platformAdmin: !!platformAdmin, createdAt: iso(this.now) };
    this.s.users.push(u);
    const acc = this.createAccount({ ownerType: 'user', ownerId: u.id, name: `${name} — Personal`, baseCurrency: 'NGN', assets: settlement === 'chain' ? ['USDC'] : ['NGN', 'USDC'] });
    acc.settlement = settlement;
    this.acceptInvitations(u);
    return { user: u, account: acc };
  },
  acceptInvitations(user) {
    for (const inv of (this.s.invitations ||= []).filter((i) => i.status === 'pending' && lower(i.email) === lower(user.email))) {
      if (!this.s.memberships.some((m) => m.orgId === inv.orgId && m.userId === user.id)) this.s.memberships.push({ userId: user.id, orgId: inv.orgId, role: inv.role, departmentId: inv.departmentId || null });
      inv.status = 'accepted'; inv.acceptedAt = iso(this.now);
    }
  },
  createOrg(actor, { name, segment = 'wholesale', baseCurrency = 'NGN', settlement }) {
    if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 'Only people can create organizations');
    if (String(name || '').trim().length < 2) throw new DomainError('VALIDATION', 'Organization name is required');
    assertAsset(baseCurrency);
    const mode = settlement || this.s.platform?.settlement || 'simulated';
    const { org, account } = this.createOrganization(actor, { name: String(name).trim(), segment, baseCurrency, assets: mode === 'chain' ? ['USDC'] : [baseCurrency, 'USDC'].filter((v, i, a) => a.indexOf(v) === i) });
    org.kyb = 'unsubmitted'; account.settlement = mode;
    this.audit(actor, account.id, 'org.create', 'ok', org.name);
    return { org, account };
  },
  inviteMember(actor, { orgId, email, role, departmentId }) {
    if (!ROLE_PERMISSIONS[role] || role === 'owner') throw new DomainError('INVALID_ROLE', `Invalid role ${role}`);
    email = lower(String(email || '').trim());
    if (!EMAIL_RE.test(email)) throw new DomainError('VALIDATION', 'Please enter a valid email address');
    const mine = this.s.memberships.find((m) => m.orgId === orgId && m.userId === actor.id);
    if (!mine || mine.role !== 'owner') throw new DomainError('FORBIDDEN', 'Only the organization owner can invite members');
    if (departmentId) this.findDepartment(orgId, departmentId);
    const existing = this.s.users.find((u) => lower(u.email) === email);
    if (existing) { this.addMember(actor, { orgId, userId: existing.id, role }); if (departmentId) this.s.memberships.find((m) => m.orgId === orgId && m.userId === existing.id).departmentId = departmentId; return { status: 'added', userId: existing.id }; }
    (this.s.invitations ||= []).push({ id: this.id('inv'), orgId, email, role, departmentId: departmentId || null, invitedBy: actor.id, status: 'pending', createdAt: iso(this.now) });
    return { status: 'invited', email };
  },
  removeMember(actor, { orgId, userId }) {
    const mine = this.s.memberships.find((m) => m.orgId === orgId && m.userId === actor.id);
    if (!mine || mine.role !== 'owner') throw new DomainError('FORBIDDEN', 'Only the organization owner can remove members');
    const m = this.s.memberships.find((x) => x.orgId === orgId && x.userId === userId);
    if (!m) throw new DomainError('NOT_FOUND', 'Member not found');
    if (m.role === 'owner') throw new DomainError('FORBIDDEN', 'The owner cannot be removed');
    this.s.memberships = this.s.memberships.filter((x) => x !== m);
    return { removed: userId };
  },
  /** KYC (PRD §18.1). Sensitive numbers arrive already encrypted by the server; only last-4 are kept in clear. */
  submitKyc(actor, { fullName, dateOfBirth, bvnLast4, ninLast4, encrypted, address, phone }) {
    const u = this.find('users', actor.id, 'User');
    if (u.kyc === 'verified') throw new DomainError('KYC', 'Your identity is already verified');
    if (String(fullName || '').trim().length < 3) throw new DomainError('VALIDATION', 'Full legal name is required');
    assertDate(dateOfBirth, 'Date of birth');
    const age = (this.now - parseDate(dateOfBirth)) / (365.25 * DAY);
    if (age < 18) throw new DomainError('VALIDATION', 'You must be at least 18 years old');
    if (!/^\d{4}$/.test(bvnLast4 || '') || !/^\d{4}$/.test(ninLast4 || '')) throw new DomainError('VALIDATION', 'BVN and NIN are required');
    if (!/^(\+?234|0)\d{10}$/.test(String(phone || '').replace(/\s/g, ''))) throw new DomainError('VALIDATION', 'Enter a Nigerian phone number');
    if (String(address || '').trim().length < 8) throw new DomainError('VALIDATION', 'Residential address is required');
    u.kycSubmission = { fullName, dateOfBirth, bvnLast4, ninLast4, encrypted, address, phone, submittedAt: iso(this.now), screening: { hit: screenHit(fullName), at: iso(this.now) } };
    u.kyc = 'pending_review';
    return { status: u.kyc };
  },
  submitKyb(actor, { orgId, legalName, rcNumber, tin, address, directors }) {
    const org = this.find('organizations', orgId, 'Organization');
    if (!this.s.memberships.some((m) => m.orgId === orgId && m.userId === actor.id && m.role === 'owner')) throw new DomainError('FORBIDDEN', 'Only the owner can submit KYB');
    if (org.kyb === 'verified') throw new DomainError('KYC', 'This business is already verified');
    if (String(legalName || '').trim().length < 2) throw new DomainError('VALIDATION', 'Registered business name is required');
    if (!/^(RC|BN|IT)?\s?\d{4,8}$/i.test(String(rcNumber || '').trim())) throw new DomainError('VALIDATION', 'Enter a valid CAC registration number (e.g. RC123456 or BN1234567)');
    if (!/^\d{8,14}(-\d{4})?$/.test(String(tin || '').trim())) throw new DomainError('VALIDATION', 'Enter a valid Tax Identification Number');
    if (String(address || '').trim().length < 8) throw new DomainError('VALIDATION', 'Business address is required');
    if (!Array.isArray(directors) || !directors.filter((d) => String(d).trim()).length) throw new DomainError('VALIDATION', 'List at least one director');
    org.kybSubmission = { legalName, rcNumber: String(rcNumber).toUpperCase().replace(/\s/g, ''), tin, address, directors: directors.filter((d) => String(d).trim()), submittedBy: actor.id, submittedAt: iso(this.now), screening: { hit: screenHit(legalName, ...directors), at: iso(this.now) } };
    org.kyb = 'pending_review';
    return { status: org.kyb };
  },
  reviewIdentity(actor, { subject, id, decision, note }) {
    const reviewer = this.find('users', actor.id, 'User');
    if (!reviewer.platformAdmin) throw new DomainError('FORBIDDEN', 'Only platform compliance staff can review identities');
    if (!['approve', 'reject'].includes(decision)) throw new DomainError('VALIDATION', 'Decision must be approve or reject');
    const rec = subject === 'user' ? this.find('users', id, 'User') : this.find('organizations', id, 'Organization');
    const field = subject === 'user' ? 'kyc' : 'kyb';
    if (rec[field] !== 'pending_review') throw new DomainError('KYC', 'Nothing is awaiting review');
    if (subject === 'user' && id === actor.id) throw new DomainError('FORBIDDEN', 'You cannot review your own identity');
    const sub = subject === 'user' ? rec.kycSubmission : rec.kybSubmission;
    if (decision === 'approve' && sub?.screening?.hit) throw new DomainError('COMPLIANCE', 'This applicant matched the sanctions screening list and cannot be approved');
    rec[field] = decision === 'approve' ? 'verified' : 'rejected';
    rec.review = { by: actor.id, at: iso(this.now), decision, note: note || '' };
    for (const v of this.s.vaults) this.refreshVault(v);
    const accs = this.s.accounts.filter((a) => (subject === 'user' ? a.ownerType === 'user' && a.ownerId === id : a.ownerType === 'org' && a.ownerId === id));
    for (const a of accs) this.notify(a.id, decision === 'approve' ? 'Verification approved' : 'Verification needs attention', decision === 'approve' ? 'You can now send payments.' : `Reason: ${note || 'see compliance notes'}. Please resubmit.`, decision === 'approve' ? 'success' : 'warning');
    this.audit(actor, accs[0]?.id || null, 'identity.review', decision, `${subject}:${id}`);
    return { subject, id, status: rec[field] };
  },

  // ======================================================== departments & branches (PRD §12.5)
  findDepartment(orgId, id) {
    const d = (this.s.departments ||= []).find((x) => x.id === id && x.orgId === orgId);
    if (!d) throw new DomainError('NOT_FOUND', 'Department or branch not found');
    return d;
  },
  createDepartment(actor, { orgId, name, kind = 'department' }) {
    if (!this.s.memberships.some((m) => m.orgId === orgId && m.userId === actor.id && ['owner', 'director'].includes(m.role))) throw new DomainError('FORBIDDEN', 'Only owners and directors manage departments');
    if (!['department', 'branch'].includes(kind)) throw new DomainError('VALIDATION', 'Kind must be department or branch');
    if (String(name || '').trim().length < 2) throw new DomainError('VALIDATION', 'Name is required');
    const d = { id: this.id('dep'), orgId, name: String(name).trim(), kind, createdAt: iso(this.now) };
    (this.s.departments ||= []).push(d);
    return d;
  },

  // ======================================================== receivables (PRD §12.1)
  addCustomer(actor, { accountId, name, email, phone }) {
    const acc = this.requireAccess(actor, accountId, 'obligation.manage');
    if (String(name || '').trim().length < 2) throw new DomainError('VALIDATION', 'Customer name is required');
    if (email && !EMAIL_RE.test(email)) throw new DomainError('VALIDATION', 'Invalid customer email');
    const c = { id: this.id('cus'), accountId: acc.id, name: String(name).trim(), email: email || null, phone: phone || null, createdAt: iso(this.now) };
    (this.s.customers ||= []).push(c);
    return c;
  },
  createInvoice(actor, { accountId, customerId, items, asset, dueDate, departmentId, notes }) {
    const acc = this.requireAccess(actor, accountId, 'obligation.manage');
    const cus = (this.s.customers ||= []).find((c) => c.id === customerId && c.accountId === acc.id);
    if (!cus) throw new DomainError('NOT_FOUND', 'Customer not found');
    assertAsset(asset); assertDate(dueDate, 'Due date');
    if (!Array.isArray(items) || !items.length) throw new DomainError('VALIDATION', 'Add at least one line item');
    let total = 0;
    const lines = items.map((it) => {
      const qty = Number(it.quantity); assertAmount(it.unitPrice, 'unit price');
      if (!String(it.description || '').trim()) throw new DomainError('VALIDATION', 'Each line needs a description');
      if (!Number.isInteger(qty) || qty <= 0) throw new DomainError('VALIDATION', 'Quantity must be a positive whole number');
      if (it.unitPrice <= 0) throw new DomainError('VALIDATION', 'Unit price must be positive');
      const amount = qty * it.unitPrice; assertAmount(amount); total += amount;
      return { description: String(it.description).trim(), quantity: qty, unitPrice: it.unitPrice, amount };
    });
    assertAmount(total);
    if (departmentId && acc.ownerType === 'org') this.findDepartment(acc.ownerId, departmentId);
    const seq = (this.s.invoices ||= []).filter((i) => i.accountId === acc.id).length + 1;
    const inv = { id: this.id('ivc'), accountId: acc.id, number: `INV-${String(seq).padStart(5, '0')}`, customerId, lines, amount: total, paid: 0, asset, dueDate, departmentId: departmentId || null, notes: notes || '', status: 'issued', payments: [], issuedAt: iso(this.now), createdBy: actor.id };
    this.s.invoices.push(inv);
    return inv;
  },
  /** Match money received (a settled deposit) to an invoice, fully or partly. */
  recordInvoicePayment(actor, { invoiceId, txnId, amount }) {
    const inv = this.find('invoices', invoiceId, 'Invoice');
    this.requireAccess(actor, inv.accountId, 'reconcile');
    if (['paid', 'void'].includes(inv.status)) throw new DomainError('INVOICE', `Invoice is ${inv.status}`);
    const t = this.find('transactions', txnId, 'Transaction');
    if (t.accountId !== inv.accountId || t.type !== 'deposit' || t.status !== 'settled') throw new DomainError('INVOICE', 'Choose a settled deposit on this account');
    if (t.asset !== inv.asset) throw new DomainError('ASSET', 'Deposit and invoice currencies differ');
    const used = (this.s.invoices || []).flatMap((i) => i.payments).filter((p) => p.txnId === txnId).reduce((s, p) => s + p.amount, 0);
    const amt = amount ?? Math.min(t.amount - used, inv.amount - inv.paid);
    assertAmount(amt);
    if (amt <= 0 || amt > t.amount - used) throw new DomainError('INVOICE', 'That deposit has no unmatched amount left');
    if (amt > inv.amount - inv.paid) throw new DomainError('INVOICE', 'Amount exceeds the invoice balance');
    inv.payments.push({ txnId, amount: amt, at: iso(this.now), by: actor.id });
    inv.paid += amt;
    inv.status = inv.paid >= inv.amount ? 'paid' : 'partially_paid';
    return inv;
  },
  voidInvoice(actor, { invoiceId, reason }) {
    const inv = this.find('invoices', invoiceId, 'Invoice');
    this.requireAccess(actor, inv.accountId, 'obligation.manage');
    if (inv.paid > 0) throw new DomainError('INVOICE', 'An invoice with payments cannot be voided');
    inv.status = 'void'; inv.voidReason = reason || '';
    return inv;
  },
  invoiceView(inv) {
    const outstanding = inv.amount - inv.paid;
    const overdue = !['paid', 'void'].includes(inv.status) && parseDate(inv.dueDate) < parseDate(this.today);
    return { ...inv, outstanding, overdue, customer: (this.s.customers || []).find((c) => c.id === inv.customerId) || null };
  },

  // ======================================================== payroll (PRD §12.4)
  createPayrollRun(actor, { accountId, period, payDate, lines, departmentId }) {
    const acc = this.requireAccess(actor, accountId, 'obligation.manage');
    assertDate(payDate, 'Pay date');
    if (!/^\d{4}-\d{2}$/.test(String(period || ''))) throw new DomainError('VALIDATION', 'Period must look like 2026-12');
    if (!Array.isArray(lines) || !lines.length) throw new DomainError('VALIDATION', 'Add at least one employee');
    const asset = acc.assets.includes(acc.baseCurrency) ? acc.baseCurrency : acc.assets[0];
    const seen = new Set();
    const run = { id: this.id('pay'), accountId: acc.id, period, payDate, departmentId: departmentId || null, lines: [], total: 0, createdBy: actor.id, createdAt: iso(this.now) };
    for (const l of lines) {
      const r = this.ownRecipient(acc.id, l.recipientId);
      if (r.kind !== 'employee') throw new DomainError('VALIDATION', `${r.name} is not registered as an employee`);
      if (seen.has(r.id)) throw new DomainError('VALIDATION', `${r.name} appears twice`);
      seen.add(r.id);
      const amount = l.fiatAmount ?? l.amount;
      assertAmount(amount); if (amount <= 0) throw new DomainError('VALIDATION', 'Salary must be positive');
      const o = this.createObligation(actor, acc.settlement === 'chain'
        ? { accountId: acc.id, name: `Salary ${period} — ${r.name}`, category: 'payroll', asset: 'USDC', fiat: { currency: 'NGN', amount }, dueDate: payDate, recipientId: r.id, critical: true, departmentId }
        : { accountId: acc.id, name: `Salary ${period} — ${r.name}`, category: 'payroll', asset, amount, dueDate: payDate, recipientId: r.id, critical: true, departmentId });
      run.lines.push({ recipientId: r.id, name: r.name, amount, obligationId: o.id });
      run.total += amount;
    }
    (this.s.payrollRuns ||= []).push(run);
    for (const a of acc.assets) this.runAllocation(acc.id, a, { kind: 'payroll', runId: run.id });
    return run;
  },

  // ======================================================== FX (PRD §17)
  setFxRate(actor, { base = 'USDC', quote = 'NGN', rate, source = 'paycrest' }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Rates come from the rate provider');
    const r = Number(rate);
    if (!(r > 0) || !Number.isFinite(r)) throw new DomainError('VALIDATION', 'Invalid rate');
    (this.s.fx ||= {})[`${base}/${quote}`] = { rate: String(rate), source, at: iso(this.now) };
    for (const acc of this.s.accounts.filter((a) => a.settlement === 'chain')) this.refreshFxObligations(acc.id);
    return this.s.fx[`${base}/${quote}`];
  },
  fxRate(base, quote) {
    const fx = (this.s.fx || {})[`${base}/${quote}`];
    if (!fx) throw new DomainError('FX', `No ${base}/${quote} rate available yet`);
    return Number(fx.rate);
  },
  /** USDC (6dp) needed to deliver `fiatUnits` (2dp) at `rate` fiat-per-USDC, plus a 1% headroom for fees/movement. */
  usdcForFiat(fiatUnits, rate, headroomBps = 100) {
    const usdc = ceilDiv(fiatUnits * 10000, Math.round(rate * 100)); // (fiat/100) / rate * 1e6
    return usdc + ceilDiv(usdc * headroomBps, 10000);
  },
  refreshFxObligations(accountId) {
    let rate; try { rate = this.fxRate('USDC', 'NGN'); } catch { return; }
    for (const o of this.s.obligations.filter((x) => x.accountId === accountId && x.status === 'open' && x.fiat)) {
      o.amount = o.paid + this.usdcForFiat(o.fiat.amount - (o.fiat.paid || 0), rate);
    }
  },

  // ======================================================== on-chain treasury link
  /** Called by the server after verifying a wallet signature (SIWE-style). */
  walletVerified(actor, { accountId, address, salt }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Wallets are linked by signature verification');
    if (!ADDR_RE.test(address || '')) throw new DomainError('VALIDATION', 'Invalid wallet address');
    const acc = this.find('accounts', accountId, 'Account');
    if (screenHit(address)) {
      this.raiseException({ accountId, category: 'compliance', severity: 'critical', records: [], reason: `Wallet ${address} matched the sanctions screening list`, recommendedAction: 'Do not link. Review with compliance.' });
      throw new DomainError('COMPLIANCE', 'This wallet cannot be linked (screening)');
    }
    if (acc.chain?.chainAccountId) throw new DomainError('CHAIN', 'This account is already linked to an on-chain treasury account');
    acc.chain = { ownerAddress: lower(address), salt, chainAccountId: null, operator: null, verifiedAt: iso(this.now) };
    return acc.chain;
  },
  prepareChainVault(actor, { accountId, name, purpose, target, targetDate, unlock }) {
    const acc = this.requireAccess(actor, accountId, 'vault.manage');
    if (acc.settlement !== 'chain') throw new DomainError('CHAIN', 'This account does not settle on-chain');
    if (!String(name || '').trim()) throw new DomainError('VALIDATION', 'Vault name is required');
    assertAmount(target); if (target <= 0) throw new DomainError('VALIDATION', 'Target must be positive');
    assertDate(targetDate, 'Target date'); if (parseDate(targetDate) <= this.now) throw new DomainError('VALIDATION', 'Target date must be in the future');
    if (!['date', 'amount', 'both'].includes(unlock)) throw new DomainError('VALIDATION', 'Unlock must be date, amount or both');
    const p = { id: this.id('pvl'), accountId, name: String(name).trim(), purpose: purpose || '', target, targetDate, unlock, createdBy: actor.id, at: iso(this.now) };
    (this.s.pendingChainVaults ||= []).push(p);
    return p;
  },
  accountByChainId(chainAccountId) { return this.s.accounts.find((a) => a.chain?.chainAccountId && lower(a.chain.chainAccountId) === lower(chainAccountId)); },

  /** Ingest one verified, confirmed treasury event. Idempotent by (txHash, logIndex). */
  chainEvent(actor, ev) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Chain events are ingested by the indexer');
    const key = `${lower(ev.txHash)}:${ev.logIndex}`;
    if ((this.s.chainSeen ||= {})[key]) return { duplicate: true };
    this.s.chainSeen[key] = ev.blockNumber;
    const a = ev.args;
    const units = (x) => { const n = Number(x); if (!Number.isSafeInteger(n) || n < 0) throw new DomainError('CHAIN', 'Amount out of range'); return n; };
    const evidence = { txHash: ev.txHash, blockNumber: ev.blockNumber, logIndex: ev.logIndex };
    switch (ev.name) {
      case 'AccountOpened': {
        const acc = this.s.accounts.find((x) => x.chain && !x.chain.chainAccountId && x.chain.ownerAddress === lower(a.owner) && lower(x.chain.salt) === lower(a.salt));
        if (!acc) return { ignored: 'unlinked account' };
        acc.chain.chainAccountId = lower(a.accountId);
        acc.chain.openedTx = ev.txHash;
        this.notify(acc.id, 'Treasury account connected', 'Your on-chain treasury account is linked. Deposits sent to it will appear here after confirmation.', 'success');
        return { linked: acc.id };
      }
      case 'OwnershipTransferred': {
        const acc = this.accountByChainId(a.accountId); if (!acc) return { ignored: true };
        acc.chain.ownerAddress = lower(a.to); acc.chain.operator = null;
        this.raiseException({ accountId: acc.id, category: 'treasury_owner_changed', severity: 'high', reason: `Treasury account ownership moved to ${a.to}`, recommendedAction: 'Confirm this was intended; operator authority was revoked on-chain' });
        return { ok: true };
      }
      case 'OperatorSet': case 'OperatorRevoked': {
        const acc = this.accountByChainId(a.accountId); if (!acc) return { ignored: true };
        acc.chain.operator = ev.name === 'OperatorSet' ? { address: lower(a.operator), maxPerTx: units(a.maxPerTx), dailyCap: units(a.dailyCap), expiresAt: Number(a.expiresAt) } : null;
        return { ok: true };
      }
      case 'Deposited': {
        const acc = this.accountByChainId(a.accountId); if (!acc) return { ignored: 'unknown account' };
        const amount = units(a.amount);
        // A refund being returned by the operator (Paycrest refund) or an on-ramp delivery?
        const pending = (this.s.paycrestOrders || []).find((o) => o.accountId === acc.id && o.awaitingRedeposit && o.redepositAmount === amount && lower(a.from) === lower(this.s.platform?.operatorAddress));
        if (pending) return this.completeRedeposit(pending, amount, evidence);
        return this.recordChainDeposit(acc, amount, { from: lower(a.from), ...evidence });
      }
      case 'Withdrawal': {
        const acc = this.accountByChainId(a.accountId); if (!acc) return { ignored: true };
        return this.mirrorTxn(acc, { type: 'wallet_withdrawal', amount: units(a.amount), source: { kind: 'operating' }, destination: { kind: 'external', address: lower(a.to) }, memo: `Withdrawn by owner wallet to ${a.to}`, evidence });
      }
      case 'Payout': {
        const acc = this.accountByChainId(a.accountId); if (!acc) return { ignored: true };
        const txn = this.s.transactions.find((t) => t.accountId === acc.id && t.payoutRef && lower(t.payoutRef) === lower(a.ref));
        if (!txn) {
          // The treasury moved money that Agapay never asked for: operator key compromise or bug. Record it and escalate.
          this.raiseException({ accountId: acc.id, category: 'unrecognised_operator_payout', severity: 'critical', reason: `Operator payout of ${format(units(a.amount), 'USDC')} to ${a.to} has no matching Agapay transaction`, recommendedAction: 'Revoke the operator in your wallet immediately and contact Agapay security', records: [{ type: 'chain', id: ev.txHash }] });
          return this.mirrorTxn(acc, { type: 'wallet_withdrawal', amount: units(a.amount), source: { kind: 'operating' }, destination: { kind: 'external', address: lower(a.to) }, memo: 'UNRECOGNISED operator payout', evidence });
        }
        return this.markFunded(txn, units(a.amount), evidence);
      }
      case 'VaultCreated': {
        const acc = this.accountByChainId(a.accountId); if (!acc) return { ignored: true };
        if (this.s.vaults.some((v) => v.chainVaultId === String(a.vaultId))) return { duplicate: true };
        const unlock = ['date', 'amount', 'both'][Number(a.unlock)];
        const targetDate = dateOf(Number(a.targetDate) * 1000);
        const pend = (this.s.pendingChainVaults || []).find((p) => p.accountId === acc.id && p.target === units(a.target) && p.targetDate === targetDate && p.unlock === unlock);
        if (pend) this.s.pendingChainVaults = this.s.pendingChainVaults.filter((p) => p !== pend);
        const v = {
          id: this.id('vlt'), accountId: acc.id, chainVaultId: String(a.vaultId), name: pend?.name || `On-chain vault #${a.vaultId}`, purpose: pend?.purpose || '', asset: 'USDC',
          target: units(a.target), targetDate, unlock, funding: { method: 'manual' }, payout: { mode: 'none' }, fundFromDeposits: { enabled: false, bps: 0 },
          status: 'active', reachedTargetAt: null, fundedAt: null, unlockedNotified: false, createdAt: iso(this.now), createdBy: `wallet:${acc.chain.ownerAddress}`,
          history: [{ at: iso(this.now), event: 'created on-chain', tx: ev.txHash }],
        };
        this.vaultGl(v); this.s.vaults.push(v);
        this.notify(acc.id, 'Vault created on-chain', `${v.name}: ${format(v.target, 'USDC')} by ${v.targetDate}. The treasury contract enforces its release rules.`, 'success', [{ type: 'vault', id: v.id }]);
        return { vault: v.id };
      }
      case 'VaultFunded': case 'VaultReleased': {
        const v = this.s.vaults.find((x) => x.chainVaultId === String(a.vaultId)); if (!v) return { ignored: true };
        const acc = this.find('accounts', v.accountId);
        const amount = units(a.amount);
        const pendingTxn = ev.name === 'VaultFunded' && this.s.transactions.find((t) => t.accountId === acc.id && t.status === 'pending_settlement' && t.destination.kind === 'vault' && t.destination.id === v.id && t.amount === amount);
        if (pendingTxn) { this.postInternal(pendingTxn, evidence); return { settled: pendingTxn.id }; }
        return this.mirrorTxn(acc, ev.name === 'VaultFunded'
          ? { type: 'transfer', amount, source: { kind: 'operating' }, destination: { kind: 'vault', id: v.id }, memo: `Moved into ${v.name} (wallet)`, evidence }
          : { type: 'vault_withdrawal', amount, source: { kind: 'vault', id: v.id }, destination: { kind: 'operating' }, memo: `Released from ${v.name} (wallet)`, evidence });
      }
      case 'VaultTightened': {
        const v = this.s.vaults.find((x) => x.chainVaultId === String(a.vaultId)); if (!v) return { ignored: true };
        v.target = units(a.target); v.targetDate = dateOf(Number(a.targetDate) * 1000); v.unlock = ['date', 'amount', 'both'][Number(a.unlock)];
        v.history.push({ at: iso(this.now), event: 'tightened on-chain', tx: ev.txHash });
        this.refreshVault(v);
        return { ok: true };
      }
      case 'LoanRequested': case 'LoanApproved': case 'LoanFunded': case 'LoanRepaid': case 'LoanForgiven':
        return this.loanEvent(ev, units);
      default: return { ignored: ev.name };
    }
  },
  recordChainDeposit(acc, amount, evidence) {
    const t = this.mirrorTxn(acc, { type: 'deposit', amount, source: { kind: 'external', dir: 'in', channel: 'onchain', from: evidence.from }, destination: { kind: 'operating' }, memo: `USDC received from ${evidence.from}`, evidence });
    return t;
  },
  /** Record an action that already happened on-chain (self-custody). Controls don't apply: we reconcile. */
  mirrorTxn(acc, { type, amount, source, destination, memo, evidence }) {
    const txn = {
      id: this.id('txn'), accountId: acc.id, type, asset: 'USDC', amount, network: this.s.platform?.network || 'evm', source, destination,
      initiator: type === 'deposit' ? `chain:${evidence.from || 'unknown'}` : `wallet:${acc.chain?.ownerAddress}`, initiatorType: 'chain',
      obligationId: null, budgetRef: null, memo, idempotencyKey: `chain:${evidence.txHash}:${evidence.logIndex}`,
      authorization: { method: 'on-chain signature', by: acc.chain?.ownerAddress, at: iso(this.now) }, status: 'initiated', providerRef: evidence.txHash,
      attempts: 1, earmarkUsed: 0, budgetEarmarkUsed: 0, createdAt: iso(this.now), settledAt: null, failureReason: null, evidence,
    };
    this.s.transactions.unshift(txn);
    this.s.idempotency[`${acc.id}:${txn.idempotencyKey}`] = txn.id;
    this.event(txn, 'pending_settlement', `observed on-chain in block ${evidence.blockNumber}`);
    this.postInternal(txn, evidence);
    return txn;
  },
  glFor(acc, end, asset, dirIn) {
    if (end.kind === 'operating') return this.operatingGl(acc.id, asset);
    if (end.kind === 'vault') return this.vaultGl(this.find('vaults', end.id));
    return dirIn ? this.ledgerAccount(acc.id, 'external_in', asset, 'equity', `Funds received (${asset})`) : this.ledgerAccount(acc.id, 'external_out', asset, 'expense', `Payments made (${asset})`);
  },
  postInternal(txn, evidence) {
    const acc = this.find('accounts', txn.accountId);
    this.post({ accountId: acc.id, txnId: txn.id, memo: txn.memo, lines: [
      { gl: this.glFor(acc, txn.destination, txn.asset, false).id, debit: txn.amount, credit: 0 },
      { gl: this.glFor(acc, txn.source, txn.asset, true).id, debit: 0, credit: txn.amount },
    ] });
    this.s.providerRecords.push({ id: this.id('prv'), accountId: acc.id, ref: txn.providerRef || evidence?.txHash, amount: txn.amount, asset: txn.asset, direction: txn.destination.kind === 'external' ? 'out' : 'in', at: iso(this.now), status: 'success', chain: evidence || null });
    txn.settledAt = iso(this.now);
    this.event(txn, 'settled', evidence ? `confirmed on-chain (${String(evidence.txHash).slice(0, 10)}…)` : 'settled');
    this.s.reconciliation.push({ id: this.id('rec'), accountId: acc.id, txnId: txn.id, providerRef: txn.providerRef, status: 'matched', at: iso(this.now) });
    this.afterSettle(txn);
  },

  // ======================================================== Paycrest off-ramp payouts (outbox)
  clearingGl(accountId, asset = 'USDC') { return this.ledgerAccount(accountId, 'paycrest_clearing', asset, 'asset', `In transit with Paycrest (${asset})`); },
  /** Hook from Engine.execute for accounts that settle on-chain. */
  executeLive(txn, acc) {
    if (txn.type === 'deposit') throw new DomainError('CHAIN', 'Deposits arrive on-chain. Send USDC to your treasury account, or use "Fund with naira" (Paycrest on-ramp).');
    if (txn.source.kind === 'vault') throw new DomainError('CHAIN', 'Vault funds are released by your own wallet; the treasury contract enforces the release rules.');
    if (txn.destination.kind === 'vault') {
      const v = this.find('vaults', txn.destination.id);
      if (!v.chainVaultId) throw new DomainError('CHAIN', 'Vault is not on-chain');
      if (txn.initiatorType === 'user') throw new DomainError('CHAIN', 'Move money into a vault with your own wallet (Vaults → Fund with wallet).');
      // scheduled / agent top-ups go through the capped operator, only for vaults the owner opted in on-chain
    }
    if (txn.asset !== 'USDC') throw new DomainError('CHAIN', 'This account settles in USDC');
    if (!acc.chain?.chainAccountId) throw new DomainError('CHAIN', 'Connect your treasury account (Settings → Wallet) before moving money');
    if (txn.destination.kind === 'external') {
      const r = this.find('recipients', txn.destination.id);
      if (r.network) { // direct USDC transfer to an address via the operator
        txn.payoutTo = lower(r.address);
      } else if (!r.institution) throw new DomainError('PAYCREST', 'This recipient has no Paycrest bank details');
    }
    txn.attempts += 1;
    txn.payoutRef = null; // set by the worker when it submits on-chain
    this.event(txn, 'submitted', txn.destination.kind === 'external' && !txn.payoutTo ? 'queued for Paycrest off-ramp' : 'queued for on-chain operator');
    if (txn.type !== 'refund') this.consumeEarmarks(txn);
    (this.s.outbox ||= []).push({ id: this.id('obx'), kind: txn.destination.kind === 'vault' ? 'fund_vault' : txn.payoutTo ? 'usdc_transfer' : 'offramp', txnId: txn.id, accountId: acc.id, status: 'pending', attempts: 0, createdAt: iso(this.now) });
    this.event(txn, 'pending_settlement', 'awaiting on-chain execution');
  },
  pendingOutbox() { return (this.s.outbox || []).filter((o) => o.status === 'pending'); },
  /** Worker gave up on an outbox item (provider rejection, on-chain revert, retries exhausted). */
  outboxFailed(actor, { id, reason, retryable = false }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Workers only');
    const o = (this.s.outbox || []).find((x) => x.id === id); if (!o) throw new DomainError('NOT_FOUND', 'Outbox item not found');
    o.status = 'failed'; o.lastError = reason; o.updatedAt = iso(this.now);
    if (o.txnId) {
      const txn = this.find('transactions', o.txnId);
      if (!txn.fundedAt && !['failed', 'cancelled', 'settled'].includes(txn.status)) this.failTxn(txn, reason, retryable);
    } else {
      this.raiseException({ accountId: o.accountId, category: 'worker_failure', severity: 'high', reason: `${o.kind} failed: ${reason}`, recommendedAction: 'Check provider and chain status, then retry', dedupKey: `obx:${o.id}` });
    }
    return o;
  },
  outboxUpdate(actor, { id, status, error, data }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Workers only');
    const o = (this.s.outbox || []).find((x) => x.id === id); if (!o) throw new DomainError('NOT_FOUND', 'Outbox item not found');
    o.status = status; o.attempts += status === 'pending' ? 1 : 0; o.lastError = error || null; o.updatedAt = iso(this.now);
    if (data) o.data = { ...(o.data || {}), ...data };
    return o;
  },
  /** Worker created a Paycrest order. Re-quote the hold to the exact amount Paycrest asks for. */
  offrampOrderCreated(actor, { txnId, order }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Workers only');
    const txn = this.find('transactions', txnId);
    const need = Number(order.amountToTransferUnits);
    if (!Number.isSafeInteger(need) || need <= 0) throw new DomainError('PAYCREST', 'Invalid amountToTransfer');
    const acc = this.find('accounts', txn.accountId);
    if (need > txn.amount) {
      const extra = need - txn.amount;
      if (this.freeOperating(acc.id, 'USDC') < extra) {
        this.failTxn(txn, `Rate moved: Paycrest needs ${format(need, 'USDC')} but only ${format(txn.amount + Math.max(0, this.freeOperating(acc.id, 'USDC')), 'USDC')} is available`, true);
        return { ok: false };
      }
    }
    txn.amount = need; // hold exactly what will leave the treasury
    txn.paycrest = { orderId: order.id, receiveAddress: lower(order.receiveAddress), amountToTransfer: need, rate: order.rate || null, fee: order.transactionFee || null, validUntil: order.validUntil || null };
    (this.s.paycrestOrders ||= []).push({ id: order.id, txnId, accountId: acc.id, direction: 'offramp', status: 'initiated', receiveAddress: lower(order.receiveAddress), amountUnits: need, createdAt: iso(this.now) });
    this.event(txn, 'pending_settlement', `Paycrest order ${order.id} created; ${format(need, 'USDC')} to ${order.receiveAddress}`);
    return { ok: true };
  },
  /** Worker is about to call operatorPayout; remember the single-use reference so the chain event can be matched. */
  payoutSubmitted(actor, { txnId, ref, txHash }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Workers only');
    const txn = this.find('transactions', txnId);
    txn.payoutRef = lower(ref); txn.chainTx = txHash || txn.chainTx || null;
    return { ok: true };
  },
  markFunded(txn, amount, evidence) {
    if (txn.fundedAt) return { duplicate: true };
    if (amount !== txn.amount) this.raiseException({ accountId: txn.accountId, category: 'reconciliation', severity: 'high', reason: `On-chain payout ${format(amount, 'USDC')} differs from expected ${format(txn.amount, 'USDC')} for ${txn.id}`, recommendedAction: 'Investigate the payout transaction', records: [{ type: 'transaction', id: txn.id }] });
    const acc = this.find('accounts', txn.accountId);
    if (txn.destination.kind === 'vault') { this.postInternal(txn, evidence); return { settled: txn.id }; }
    if (txn.payoutTo) { // direct USDC transfer: final once confirmed
      this.post({ accountId: acc.id, txnId: txn.id, memo: txn.memo || 'USDC transfer', lines: [{ gl: this.glFor(acc, txn.destination, 'USDC', false).id, debit: amount, credit: 0 }, { gl: this.operatingGl(acc.id, 'USDC').id, debit: 0, credit: amount }] });
      txn.fundedAt = iso(this.now); txn.settledAt = iso(this.now); txn.chainTx = evidence.txHash;
      this.s.providerRecords.push({ id: this.id('prv'), accountId: acc.id, ref: evidence.txHash, amount, asset: 'USDC', direction: 'out', at: iso(this.now), status: 'success', chain: evidence });
      this.s.reconciliation.push({ id: this.id('rec'), accountId: acc.id, txnId: txn.id, providerRef: evidence.txHash, status: 'matched', at: iso(this.now) });
      txn.providerRef = evidence.txHash;
      this.event(txn, 'settled', `confirmed on-chain (${evidence.txHash.slice(0, 10)}…)`);
      this.afterSettle(txn);
      return { settled: txn.id };
    }
    // Off-ramp: money left the treasury → in transit with Paycrest until the bank payout is confirmed.
    this.post({ accountId: acc.id, txnId: txn.id, memo: `${txn.memo || 'Payout'} (sent to Paycrest)`, lines: [{ gl: this.clearingGl(acc.id).id, debit: amount, credit: 0 }, { gl: this.operatingGl(acc.id, 'USDC').id, debit: 0, credit: amount }] });
    txn.fundedAt = iso(this.now); txn.chainTx = evidence.txHash;
    this.event(txn, 'pending_settlement', `USDC sent to Paycrest on-chain (${evidence.txHash.slice(0, 10)}…); awaiting bank payout`);
    // Replay any provider events that arrived before the funding was confirmed.
    const order = (this.s.paycrestOrders || []).find((o) => o.txnId === txn.id && o.deferred?.length);
    if (order) { const pending = order.deferred; order.deferred = []; for (const d of pending) this.paycrestEvent({ type: 'system', id: 'replay' }, { event: d.event, data: d.data }); }
    return { funded: txn.id };
  },
  /** Verified Paycrest webhook. */
  paycrestEvent(actor, { event, data }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Webhooks only');
    const order = (this.s.paycrestOrders || []).find((o) => o.id === data.id);
    if (!order) return { ignored: 'unknown order' };
    const key = `${data.id}:${event}`;
    if ((this.s.webhookSeen ||= {})[key]) return { duplicate: true };
    if (order.direction === 'onramp') { this.s.webhookSeen[key] = iso(this.now); order.status = data.status || order.status; return this.onrampEvent(order, event, data); }
    const txn = this.find('transactions', order.txnId);
    const acc = this.find('accounts', txn.accountId);
    if (['payment_order.settled', 'payment_order.refunded'].includes(event) && !txn.fundedAt) {
      // Race: the provider can report before our indexer has confirmed the on-chain funding.
      // Hold the event on the order and replay it from markFunded(); do NOT mark it as seen yet.
      (order.deferred ||= []).push({ event, data, at: iso(this.now) });
      return { deferred: true };
    }
    this.s.webhookSeen[key] = iso(this.now);
    order.status = data.status || order.status;
    if (event === 'payment_order.settled') {
      if (txn.status === 'settled') return { duplicate: true };
      this.post({ accountId: acc.id, txnId: txn.id, memo: `${txn.memo || 'Payout'} (bank payout confirmed)`, lines: [{ gl: this.glFor(acc, txn.destination, 'USDC', false).id, debit: txn.amount, credit: 0 }, { gl: this.clearingGl(acc.id).id, debit: 0, credit: txn.amount }] });
      txn.settledAt = iso(this.now); txn.paycrest.paymentReference = data.paymentReference || null;
      this.s.providerRecords.push({ id: this.id('prv'), accountId: acc.id, ref: txn.providerRef = `PAYCREST:${order.id}`, amount: txn.amount, asset: 'USDC', direction: 'out', at: iso(this.now), status: 'success', paymentReference: data.paymentReference || null });
      this.s.reconciliation.push({ id: this.id('rec'), accountId: acc.id, txnId: txn.id, providerRef: txn.providerRef, status: 'matched', at: iso(this.now) });
      this.event(txn, 'settled', `bank payout confirmed${data.paymentReference ? ` (${data.paymentReference})` : ''}`);
      this.afterSettle(txn);
      return { settled: txn.id };
    }
    if (event === 'payment_order.refunded' || event === 'payment_order.expired') {
      if (!txn.fundedAt) { // nothing left the treasury
        if (!['failed', 'cancelled'].includes(txn.status)) this.failTxn(txn, `Paycrest order ${event.split('.')[1]} before funding`, true);
        return { failed: txn.id };
      }
      if (event === 'payment_order.expired') return { awaiting: 'refund' };
      order.awaitingRedeposit = true; order.redepositAmount = txn.amount;
      (this.s.outbox ||= []).push({ id: this.id('obx'), kind: 'redeposit', txnId: txn.id, accountId: acc.id, status: 'pending', attempts: 0, createdAt: iso(this.now), data: { amount: txn.amount, orderId: order.id } });
      this.event(txn, 'pending_settlement', 'Paycrest refunded the payout; returning USDC to the treasury');
      return { refunding: txn.id };
    }
    return { noted: event };
  },
  completeRedeposit(order, amount, evidence) {
    order.awaitingRedeposit = false;
    const txn = this.find('transactions', order.txnId);
    const acc = this.find('accounts', txn.accountId);
    this.post({ accountId: acc.id, txnId: txn.id, memo: `Refund returned to treasury (${order.id})`, lines: [{ gl: this.operatingGl(acc.id, 'USDC').id, debit: amount, credit: 0 }, { gl: this.clearingGl(acc.id).id, debit: 0, credit: amount }] });
    this.failTxn(txn, 'Paycrest could not complete the bank payout and refunded it. Funds are back in your treasury.', false);
    txn.refundTx = evidence.txHash;
    return { refunded: txn.id };
  },

  // ======================================================== Paycrest on-ramp (fund with naira)
  requestOnramp(actor, { accountId, fiatAmount, refundAccount }) {
    const acc = this.requireAccess(actor, accountId, 'deposit');
    if (acc.settlement !== 'chain' || !acc.chain?.chainAccountId) throw new DomainError('CHAIN', 'Connect your treasury account first');
    if (!this.isVerified(acc)) throw new DomainError('COMPLIANCE', 'Complete KYC/KYB before funding with naira');
    assertAmount(fiatAmount); if (fiatAmount < 100000) throw new DomainError('VALIDATION', 'Minimum on-ramp is ₦1,000');
    if (!refundAccount?.institution || !/^\d{10}$/.test(refundAccount.accountIdentifier || '')) throw new DomainError('VALIDATION', 'Add the bank account you will pay from (for refunds)');
    const r = { id: this.id('onr'), accountId, fiatAmount, refundAccount, status: 'requested', requestedBy: actor.id, at: iso(this.now) };
    (this.s.onramps ||= []).push(r);
    (this.s.outbox ||= []).push({ id: this.id('obx'), kind: 'onramp', accountId, status: 'pending', attempts: 0, createdAt: iso(this.now), data: { onrampId: r.id } });
    return r;
  },
  onrampOrderCreated(actor, { onrampId, order }) {
    if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Workers only');
    const r = this.find('onramps', onrampId);
    r.status = 'awaiting_payment'; r.orderId = order.id; r.payTo = order.providerAccount;
    (this.s.paycrestOrders ||= []).push({ id: order.id, accountId: r.accountId, onrampId, direction: 'onramp', status: 'initiated', createdAt: iso(this.now) });
    this.notify(r.accountId, 'Naira funding instructions ready', `Transfer ${format(r.fiatAmount, 'NGN')} to ${order.providerAccount.accountName}, ${order.providerAccount.accountIdentifier} (${order.providerAccount.institution}) before ${order.providerAccount.validUntil}.`, 'info');
    return r;
  },
  onrampEvent(order, event, data) {
    const r = this.find('onramps', order.onrampId);
    if (event === 'payment_order.settled') {
      r.status = 'delivering';
      order.awaitingRedeposit = true; order.redepositAmount = Number(data.amountUnits);
      (this.s.outbox ||= []).push({ id: this.id('obx'), kind: 'onramp_deposit', accountId: r.accountId, status: 'pending', attempts: 0, createdAt: iso(this.now), data: { amount: order.redepositAmount, orderId: order.id } });
      return { delivering: r.id };
    }
    if (['payment_order.expired', 'payment_order.refunded'].includes(event)) { r.status = event.split('.')[1]; return { closed: r.id }; }
    return { noted: event };
  },

  // ======================================================== lending offers marketplace (PRD §10.4)
  createLendingOffer(actor, { accountId, amount, minVaultValue = 0, maxDurationDays, annualRateBps, feeBps = 0, preferredPurpose = '', visibility = 'public', earlyRepayment = 'no_penalty' }) {
    const acc = this.requireAccess(actor, accountId, 'pay');
    if (acc.settlement !== 'chain' || !acc.chain?.chainAccountId) throw new DomainError('CHAIN', 'Lending runs on on-chain treasury accounts');
    if (!this.isVerified(acc)) throw new DomainError('COMPLIANCE', 'Complete KYC/KYB before lending');
    assertAmount(amount); assertAmount(minVaultValue);
    if (amount <= 0) throw new DomainError('VALIDATION', 'Offer amount must be positive');
    if (!Number.isInteger(maxDurationDays) || maxDurationDays < 1 || maxDurationDays > 730) throw new DomainError('VALIDATION', 'Duration must be 1–730 days');
    if (!Number.isInteger(annualRateBps) || annualRateBps < 0 || annualRateBps > 20000) throw new DomainError('VALIDATION', 'Rate must be between 0% and 200% a year');
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000) throw new DomainError('VALIDATION', 'Platform fee must be at most 10%');
    if (!['public', 'private'].includes(visibility)) throw new DomainError('VALIDATION', 'Visibility must be public or private');
    const o = { id: this.id('lof'), accountId: acc.id, lenderChainId: acc.chain.chainAccountId, lenderName: acc.name, amount, minVaultValue, maxDurationDays, annualRateBps, feeBps, preferredPurpose, visibility, earlyRepayment, status: 'open', createdAt: iso(this.now), createdBy: actor.id };
    (this.s.lendingOffers ||= []).push(o);
    return o;
  },
  withdrawLendingOffer(actor, { offerId }) {
    const o = this.find('lendingOffers', offerId, 'Offer');
    this.requireAccess(actor, o.accountId, 'pay');
    if (o.status !== 'open') throw new DomainError('OFFER', 'Offer is not open');
    // Committed liquidity stays committed on-chain; withdrawing only stops new requests (PRD §10.4).
    o.status = 'withdrawn';
    return o;
  },
  /** Lending Agent (AI-assisted matching, PRD §10.2): rank offers a borrower's vaults qualify for. */
  matchLendingOffers(accountId) {
    const vaults = this.s.vaults.filter((v) => v.accountId === accountId && v.chainVaultId && v.status === 'active');
    const offers = (this.s.lendingOffers || []).filter((o) => o.status === 'open' && o.visibility === 'public' && o.accountId !== accountId);
    const out = [];
    for (const v of vaults) {
      const view = this.vaultView(v);
      const value = view.balance;
      const daysLeft = Math.floor((parseDate(v.targetDate) - this.now) / DAY) - 1;
      for (const o of offers) {
        if (value < o.minVaultValue || daysLeft < 1) continue;
        const days = Math.min(o.maxDurationDays, daysLeft);
        // largest principal with principal + interest + fee ≤ 80% of vault value
        const cap = Math.floor((value * 8000) / 10000) - (view.reserved || 0);
        const costOf = (p) => ({ interest: Math.ceil((p * o.annualRateBps * days) / (10000 * 365)), fee: Math.ceil((p * o.feeBps) / 10000) });
        // exact: P·(1 + r·d/365 + f) ≤ cap, then correct for rounding (repayment must never exceed the on-chain limit)
        let principal = Math.max(0, Math.min(o.amount, Math.floor((cap * 10000 * 365) / (10000 * 365 + o.annualRateBps * days + o.feeBps * 365))));
        while (principal > 0) { const c = costOf(principal); if (principal + c.interest + c.fee <= cap) break; principal--; }
        if (principal <= 0) continue;
        const { interest, fee } = costOf(principal);
        const k = 10000 + Math.round(((interest + fee) * 10000) / principal);
        const purposeMatch = o.preferredPurpose && (v.purpose || v.name).toLowerCase().includes(o.preferredPurpose.toLowerCase());
        out.push({ offerId: o.id, lenderName: o.lenderName, lenderChainId: o.lenderChainId, vaultId: v.id, vaultName: v.name, chainVaultId: v.chainVaultId, principal, interest, fee, repayAmount: principal + interest + fee, repayAt: dateOf(this.now + days * DAY), days, annualRateBps: o.annualRateBps, costBps: k - 10000, score: (k - 10000) - (purposeMatch ? 50 : 0) });
      }
    }
    return out.sort((a, b) => a.score - b.score || b.principal - a.principal);
  },

  // ======================================================== on-chain loans mirror (PRD §10)
  loanEvent(ev, units) {
    const a = ev.args; const id = String(a.loanId);
    const loans = (this.s.chainLoans ||= []);
    let l = loans.find((x) => x.id === id);
    if (ev.name === 'LoanRequested') {
      const v = this.s.vaults.find((x) => x.chainVaultId === String(a.vaultId));
      const lender = this.accountByChainId(a.lenderAccountId);
      l = { id, vaultId: v?.id || null, borrowerAccountId: v?.accountId || null, lenderAccountId: lender?.id || null, principal: units(a.principal), repayAmount: units(a.repayAmount), repayAt: dateOf(Number(a.repayAt) * 1000), status: 'requested', history: [{ at: iso(this.now), event: 'requested', tx: ev.txHash }] };
      loans.push(l);
      if (lender) this.notify(lender.id, 'Loan request received', `A borrower requested ${format(l.principal, 'USDC')} (repay ${format(l.repayAmount, 'USDC')} by ${l.repayAt}).`, 'info');
      return { loan: id };
    }
    if (!l) return { ignored: 'unknown loan' };
    const status = { LoanApproved: 'approved', LoanFunded: 'active', LoanRepaid: 'repaid', LoanForgiven: 'forgiven' }[ev.name];
    l.status = status; l.history.push({ at: iso(this.now), event: status, tx: ev.txHash });
    const borrower = l.borrowerAccountId && this.find('accounts', l.borrowerAccountId);
    const lender = l.lenderAccountId && this.find('accounts', l.lenderAccountId);
    const evidence = { txHash: ev.txHash, blockNumber: ev.blockNumber, logIndex: ev.logIndex };
    if (ev.name === 'LoanFunded' && borrower && lender) {
      this.mirrorTxn(lender, { type: 'loan_disbursement', amount: l.principal, source: { kind: 'operating' }, destination: { kind: 'external', address: 'loan:' + id }, memo: `Loan #${id} disbursed`, evidence: { ...evidence, logIndex: `${ev.logIndex}a` } });
      this.mirrorTxn(borrower, { type: 'loan_receipt', amount: l.principal, source: { kind: 'external', dir: 'in', from: 'loan:' + id }, destination: { kind: 'operating' }, memo: `Loan #${id} received`, evidence: { ...evidence, logIndex: `${ev.logIndex}b` } });
    }
    if (ev.name === 'LoanRepaid' && borrower && lender) {
      const auto = a.automatic === true || a.automatic === 'true';
      const v = this.s.vaults.find((x) => x.id === l.vaultId);
      this.mirrorTxn(borrower, { type: 'loan_repayment', amount: units(a.amount), source: auto && v ? { kind: 'vault', id: v.id } : { kind: 'operating' }, destination: { kind: 'external', address: 'loan:' + id }, memo: `Loan #${id} repaid${auto ? ' (automatic, from vault)' : ''}`, evidence: { ...evidence, logIndex: `${ev.logIndex}a` } });
      this.mirrorTxn(lender, { type: 'loan_repayment_received', amount: units(a.amount), source: { kind: 'external', dir: 'in', from: 'loan:' + id }, destination: { kind: 'operating' }, memo: `Loan #${id} repayment received`, evidence: { ...evidence, logIndex: `${ev.logIndex}b` } });
    }
    return { loan: id, status };
  },
};

export function installLive(EngineClass) {
  Object.assign(EngineClass.prototype, liveMethods);
}
