// Live-mode UI: authentication, onboarding (KYC/KYB), wallet + on-chain treasury, Paycrest payments and
// naira funding, on-chain vaults & lending, receivables, payroll, departments, ZK proofs, compliance console.
import { Wallet, hasWallet } from './wallet.js';

export function install(ctx) {
  const { S, NAV, PAGES, ACTIONS, FORMS, MODALS, render, refresh, cmd, toast, openModal, closeModal, header, esc, fm, pill, can, byId, fmtDate, fmtTime, units, unitsOr0, format, fromUnits, $root } = ctx;
  const api = (method, path, body) => S.client.raw(method, path, body);
  const live = () => S.v?.settlement === 'chain';
  const isAdmin = () => !!S.v?.me?.platformAdmin;
  const opt = (v, l, sel) => `<option value="${esc(v)}" ${sel ? 'selected' : ''}>${esc(l)}</option>`;
  const rate = () => Number(S.v?.fx?.['USDC/NGN']?.rate || 0);
  const usdc = (u) => fm(u, 'USDC');
  const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
  const explorer = (hash) => (S.cfg.explorerUrl && hash ? `<a href="${esc(S.cfg.explorerUrl)}/tx/${esc(hash)}" target="_blank" rel="noopener">${esc(short(hash))}</a>` : esc(short(hash || '')));
  let wallet = null;
  async function getWallet() { if (!wallet) wallet = new Wallet(S.cfg); if (!wallet.address) await wallet.connect(); return wallet; }
  async function withBusy(label, fn) {
    toast(`${label}… confirm in your wallet if asked`);
    try { const r = await fn(); await refresh(); render(); return r; } catch (e) { console.warn('wallet action failed', e?.code, e?.message); toast(e.message, 'bad'); return null; }
  }
  async function waitFor(pred, label, ms = 60000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { await refresh(); if (pred()) { render(); return true; } await new Promise((r) => setTimeout(r, 1500)); }
    toast(`Still waiting for ${label}: it will appear once the chain confirms.`); render(); return false;
  }

  // ---------------------------------------------------------------- auth
  let authMode = 'login';
  function showAuth(msg) {
    $root.innerHTML = `<div class="auth"><div class="auth-card"><div class="logo" style="color:var(--brand-ink);padding:0 0 18px"><div class="logo-mark">A</div><div>Agapay<small style="color:var(--ink-3)">by MihasPay</small></div></div>
      <h1>${authMode === 'login' ? 'Sign in' : 'Create your account'}</h1>
      <p class="sub">${authMode === 'login' ? 'Manage, protect and grow your money.' : 'Every amount has an allocation. Every vault has a purpose.'}</p>
      ${msg ? `<div class="callout bad" style="margin-bottom:12px">${esc(msg)}</div>` : ''}
      <form class="form" data-form="auth">
        ${authMode === 'signup' ? '<label class="field"><span>Full name</span><input name="name" required autocomplete="name"></label>' : ''}
        <label class="field"><span>Email</span><input name="email" type="email" required autocomplete="email"></label>
        <label class="field"><span>Password</span><input name="password" type="password" required minlength="10" autocomplete="${authMode === 'login' ? 'current-password' : 'new-password'}"><span class="help">${authMode === 'signup' ? 'At least 10 characters, with letters and numbers.' : ''}</span></label>
        <button class="btn primary" style="justify-content:center">${authMode === 'login' ? 'Sign in' : 'Create account'}</button>
      </form>
      <p class="small muted" style="margin-top:14px">${authMode === 'login' ? 'New to Agapay? <a href="#" data-act="authMode" data-id="signup">Create an account</a>' : 'Already have an account? <a href="#" data-act="authMode" data-id="login">Sign in</a>'}</p>
    </div></div>`;
  }
  ACTIONS.authMode = (d) => { authMode = d.id; showAuth(); };
  FORMS.auth = async (f) => {
    const body = Object.fromEntries(f.entries());
    const r = await api('POST', authMode === 'login' ? '/api/auth/login' : '/api/auth/signup', body);
    if (!r.ok) return showAuth(r.error.message);
    await afterLogin();
  };
  ACTIONS.logout = async () => { await api('POST', '/api/auth/logout'); S.v = null; S.me = null; wallet = null; authMode = 'login'; showAuth(); };
  async function ensureSession() {
    const r = await api('GET', '/api/me');
    if (!r.ok) { showAuth(); return false; }
    return true;
  }
  async function afterLogin() {
    S.me = (await api('GET', '/api/me')).result;
    const accs = S.me.accounts;
    S.accountId = accs.find((a) => a.ownerType === 'org')?.id || accs[0]?.id;
    await refresh();
    syncAdminNav();
    if (!S.chat.length) ctx.chatGreeting();
    render();
  }

  // ---------------------------------------------------------------- navigation
  const insertAt = NAV.findIndex((n) => n[0] === 'treasury');
  NAV.splice(insertAt, 0, ['receivables', '₦', 'Receivables'], ['payroll', '☷', 'Payroll']);
  NAV.splice(NAV.findIndex((n) => n[0] === 'approvals'), 0, ['lending', '⇆', 'Lending'], ['proofs', '◈', 'ZK Proofs']);
  const origRender = render; // eslint-disable-line no-unused-vars
  Object.defineProperty(NAV, 'adminEntry', { value: ['admin', '⚖', 'Compliance'], enumerable: false });
  const syncAdminNav = () => { const has = NAV.some((n) => n[0] === 'admin'); if (isAdmin() && !has) NAV.push(NAV.adminEntry); if (!isAdmin() && has) NAV.splice(NAV.findIndex((n) => n[0] === 'admin'), 1); };

  // ---------------------------------------------------------------- onboarding checklist
  function steps() {
    const v = S.v; const isOrg = v.account.ownerType === 'org';
    const kyc = v.me.kyc;
    return [
      { done: kyc === 'verified', label: 'Verify your identity (KYC)', detail: kyc === 'pending_review' ? 'Submitted: compliance is reviewing' : kyc === 'rejected' ? 'Needs attention: resubmit' : 'BVN, NIN, address', act: kyc === 'verified' || kyc === 'pending_review' ? null : 'kyc' },
      ...(isOrg ? [{ done: v.org.kyb === 'verified', label: 'Verify your business (KYB)', detail: v.org.kyb === 'pending_review' ? 'Submitted: compliance is reviewing' : 'CAC number, TIN, directors', act: ['verified', 'pending_review'].includes(v.org.kyb) || v.role !== 'owner' ? null : 'kyb' }] : [{ done: S.me.orgs.length > 0, label: 'Create your business account (optional)', detail: 'For teams, approvals and payroll', act: S.me.orgs.length ? null : 'createOrg' }]),
      ...(live() ? [
        { done: !!v.chain?.chainAccountId, label: 'Connect your wallet & open your treasury account', detail: v.chain && !v.chain.chainAccountId ? 'Waiting for on-chain confirmation…' : 'Your wallet owns the account; Agapay never holds your keys', act: v.chain?.chainAccountId || v.role !== 'owner' ? null : 'walletLink' },
        { done: !!v.chain?.operator, label: 'Authorise Agapay to make payments within your limits', detail: 'Per-payment and daily caps you set on-chain; revocable any time', act: !v.chain?.chainAccountId || v.chain?.operator || v.role !== 'owner' ? null : 'operator' },
        { done: v.balances.some((b) => b.total > 0), label: 'Fund your treasury', detail: 'Send USDC, or pay naira via Paycrest', act: v.chain?.chainAccountId && !v.balances.some((b) => b.total > 0) ? 'fund' : null },
      ] : []),
    ];
  }
  const origDashboard = PAGES.dashboard;
  PAGES.dashboard = () => {
    syncAdminNav();
    const st = steps(); const left = st.filter((x) => !x.done).length;
    const list = left ? `<div class="card" style="margin-bottom:16px;border-color:#c3e0d3"><div class="card-h"><h2 class="grow">Get set up</h2><span class="pill brand">${st.length - left}/${st.length} done</span></div>
      <div class="list">${st.map((x) => `<div class="li"><span class="pill ${x.done ? 'good' : ''}">${x.done ? '✓' : '○'}</span><div class="grow"><div class="t">${esc(x.label)}</div><div class="d">${esc(x.detail)}</div></div>${x.act ? `<button class="btn sm primary" data-act="setup" data-id="${x.act}">Start</button>` : ''}</div>`).join('')}</div></div>` : '';
    return list + origDashboard();
  };
  ACTIONS.setup = (d) => ({ kyc: () => openModal('kyc'), kyb: () => openModal('kyb'), createOrg: () => openModal('createOrg'), walletLink: () => ACTIONS.walletLink(), operator: () => openModal('operator'), fund: () => openModal('deposit') })[d.id]();

  // ---------------------------------------------------------------- identity & organization modals
  MODALS.kyc = () => ({ title: 'Verify your identity', body: `<form class="form" data-form="kyc" id="mf">
    <div class="callout">We use these to meet Nigerian KYC rules. BVN and NIN are encrypted, and only the last 4 digits are shown to staff.</div>
    <label class="field"><span>Full legal name</span><input name="fullName" required value="${esc(S.me.user.name)}"></label>
    <div class="row"><label class="field"><span>Date of birth</span><input type="date" name="dateOfBirth" required></label><label class="field"><span>Phone</span><input name="phone" required placeholder="0803 123 4567"></label></div>
    <div class="row"><label class="field"><span>BVN</span><input name="bvn" required inputmode="numeric" maxlength="11" pattern="\\d{11}"></label><label class="field"><span>NIN</span><input name="nin" required inputmode="numeric" maxlength="11" pattern="\\d{11}"></label></div>
    <label class="field"><span>Residential address</span><input name="address" required></label></form>`, submit: 'Submit for review' });
  FORMS.kyc = async (f) => { if (await cmd('submitKyc', Object.fromEntries(f.entries()), 'Submitted. Compliance will review shortly.')) closeModal(); };
  MODALS.kyb = () => ({ title: `Verify ${S.v.org?.name || 'your business'}`, body: `<form class="form" data-form="kyb" id="mf">
    <label class="field"><span>Registered business name</span><input name="legalName" required value="${esc(S.v.org?.name || '')}"></label>
    <div class="row"><label class="field"><span>CAC registration number</span><input name="rcNumber" required placeholder="RC1234567"></label><label class="field"><span>Tax ID (TIN)</span><input name="tin" required placeholder="12345678-0001"></label></div>
    <label class="field"><span>Business address</span><input name="address" required></label>
    <label class="field"><span>Directors (one per line)</span><textarea name="directors" rows="3" required></textarea></label></form>`, submit: 'Submit for review' });
  FORMS.kyb = async (f) => { const p = Object.fromEntries(f.entries()); p.directors = p.directors.split('\n').map((x) => x.trim()).filter(Boolean); p.orgId = S.v.org.id; if (await cmd('submitKyb', p, 'Submitted. Compliance will review shortly.')) closeModal(); };
  MODALS.createOrg = () => ({ title: 'Create a business account', body: `<form class="form" data-form="createOrg" id="mf"><label class="field"><span>Business name</span><input name="name" required></label>
    <label class="field"><span>Segment</span><select name="segment">${['FMCG distribution', 'Food & agriculture', 'Pharmaceuticals', 'Building materials', 'Import & wholesale', 'Retail', 'Services', 'Other'].map((x) => opt(x, x)).join('')}</select></label></form>`, submit: 'Create' });
  FORMS.createOrg = async (f) => { const r = await cmd('createOrg', Object.fromEntries(f.entries()), 'Business created'); if (r) { S.accountId = r.account.id; S.me = (await api('GET', '/api/me')).result; await refresh(); closeModal(); } };
  MODALS.invite = () => ({ title: 'Invite a team member', body: `<form class="form" data-form="invite" id="mf"><label class="field"><span>Email</span><input type="email" name="email" required></label>
    <div class="row"><label class="field"><span>Role</span><select name="role">${['director', 'finance', 'accountant', 'procurement', 'operations', 'branch_manager'].map((r) => opt(r, r.replace('_', ' '))).join('')}</select></label>
    <label class="field"><span>Department / branch</span><select name="departmentId">${opt('', 'Whole organization')}${S.v.departments.map((d) => opt(d.id, `${d.name} (${d.kind})`)).join('')}</select></label></div>
    <div class="callout">They join automatically when they sign up or sign in with this email.</div></form>`, submit: 'Send invite' });
  FORMS.invite = async (f) => { const p = Object.fromEntries(f.entries()); p.orgId = S.v.org.id; if (!p.departmentId) delete p.departmentId; if (await cmd('inviteMember', p, (r) => (r.status === 'added' ? 'Added to your organization' : `Invitation saved for ${r.email}`))) closeModal(); };
  MODALS.department = () => ({ title: 'Add a department or branch', body: `<form class="form" data-form="department" id="mf"><div class="row"><label class="field"><span>Name</span><input name="name" required placeholder="Ikeja branch"></label><label class="field"><span>Type</span><select name="kind">${opt('branch', 'Branch')}${opt('department', 'Department')}</select></label></div></form>`, submit: 'Add' });
  FORMS.department = async (f) => { if (await cmd('createDepartment', { ...Object.fromEntries(f.entries()), orgId: S.v.org.id }, 'Added')) closeModal(); };
  ACTIONS.removeMember = (d) => cmd('removeMember', { orgId: S.v.org.id, userId: d.id }, 'Member removed');

  // ---------------------------------------------------------------- wallet & treasury
  ACTIONS.walletLink = async () => {
    await withBusy('Connecting wallet', async () => {
      const w = await getWallet();
      const ch = await api('POST', '/api/wallet/challenge', { accountId: S.accountId, address: w.address });
      if (!ch.ok) throw new Error(ch.error.message);
      const sig = await w.signMessage(ch.result.message);
      const v = await api('POST', '/api/wallet/verify', { nonce: ch.result.nonce, signature: sig });
      if (!v.ok) throw new Error(v.error.message);
      toast('Wallet verified. Opening your treasury account on-chain…');
      await w.openAccount(v.result.salt);
      await waitFor(() => !!S.v.chain?.chainAccountId, 'the treasury account');
      toast('Treasury account connected', 'good');
    });
  };
  MODALS.operator = () => {
    const op = S.v.chain?.operator;
    const exp = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
    return { title: 'Authorise Agapay payments', body: `<form class="form" data-form="operator" id="mf">
      <div class="callout">Agapay's payment key (${esc(short(S.cfg.operatorAddress))}) can only pay from your <b>unlocked</b> USDC, within these limits. It can never touch vault funds. Change or revoke it at any time from your wallet.</div>
      <div class="row"><label class="field"><span>Max per payment (USDC)</span><input name="maxPerTx" required value="${op ? fromUnits(op.maxPerTx, 'USDC') : '1000'}"></label><label class="field"><span>Daily cap (USDC)</span><input name="dailyCap" required value="${op ? fromUnits(op.dailyCap, 'USDC') : '3000'}"></label></div>
      <label class="field"><span>Expires</span><input type="date" name="expires" required value="${exp}"></label></form>`, submit: 'Sign in wallet' };
  };
  FORMS.operator = async (f) => {
    const p = Object.fromEntries(f.entries());
    const r = await withBusy('Setting limits', async () => { const w = await getWallet(); await w.setOperator(S.v.chain.chainAccountId, S.cfg.operatorAddress, units(p.maxPerTx, 'USDC'), units(p.dailyCap, 'USDC'), p.expires); return true; });
    if (r) { closeModal(); await waitFor(() => !!S.v.chain?.operator, 'the mandate'); toast('Agapay can now make payments within your limits', 'good'); }
  };
  ACTIONS.revokeOperator = () => withBusy('Revoking', async () => { const w = await getWallet(); await w.revokeOperator(S.v.chain.chainAccountId); await waitFor(() => !S.v.chain?.operator, 'revocation'); });

  // ---------------------------------------------------------------- funding (deposit)
  const origDeposit = MODALS.deposit;
  MODALS.deposit = (p = {}) => {
    if (!live()) return origDeposit(p);
    if (!S.v.chain?.chainAccountId) return { title: 'Fund your treasury', body: '<div class="callout warn">Connect your wallet and open your treasury account first (Dashboard → Get set up).</div>', noSubmit: true };
    return { title: 'Fund your treasury', body: `<div class="tabs"><button class="${S.fundTab !== 'naira' ? 'on' : ''}" data-act="fundTab" data-id="usdc">USDC from my wallet</button><button class="${S.fundTab === 'naira' ? 'on' : ''}" data-act="fundTab" data-id="naira">Naira (Paycrest)</button></div>
      ${S.fundTab === 'naira' ? `<form class="form" data-form="onramp" id="mf"><div class="callout">Pay naira by bank transfer. Paycrest converts it to USDC and it lands in your treasury after confirmation.</div>
        <label class="field"><span>Amount (₦)</span><input name="amount" required placeholder="250000"></label>
        <div class="row"><label class="field"><span>Paying from bank</span><select name="institution" id="bankSel"><option>Loading…</option></select></label><label class="field"><span>Your account number (refunds)</span><input name="accountIdentifier" required maxlength="10"></label></div>
        <button class="btn primary">Get payment instructions</button></form>
        ${S.v.onramps.slice(-3).reverse().map((o) => `<div class="li"><div class="grow"><div class="t">${fm(o.fiatAmount, 'NGN')} · ${esc(o.status.replace('_', ' '))}</div>${o.payTo ? `<div class="d">Pay to <b>${esc(o.payTo.accountName)}</b>, ${esc(o.payTo.accountIdentifier)} (${esc(o.payTo.institution)}), before ${fmtTime(o.payTo.validUntil)}</div>` : '<div class="d">Preparing instructions…</div>'}</div></div>`).join('')}`
      : `<form class="form" data-form="walletDeposit" id="mf"><div class="callout">Deposits from your wallet are credited after on-chain confirmation, then allocated automatically by your priorities.</div>
        <label class="field"><span>Amount (USDC)</span><input name="amount" required placeholder="1000"></label>
        <div class="small muted">Others can pay you by depositing into treasury ${esc(short(S.cfg.treasuryAddress))} for account <span class="mono">${esc(short(S.v.chain.chainAccountId))}</span>.</div>
        <button class="btn primary">Deposit with wallet</button></form>`}`, noSubmit: true };
  };
  ACTIONS.fundTab = (d) => { S.fundTab = d.id; render(); if (d.id === 'naira') loadBanks('#bankSel'); };
  FORMS.walletDeposit = async (f) => {
    const amt = units(f.get('amount'), 'USDC'); const before = S.v.balances.find((b) => b.asset === 'USDC').operating;
    const ok = await withBusy('Depositing', async () => { const w = await getWallet(); await w.deposit(S.v.chain.chainAccountId, amt); return true; });
    if (ok) { closeModal(); await waitFor(() => S.v.balances.find((b) => b.asset === 'USDC').operating > before, 'the deposit'); toast('Deposit confirmed and allocated', 'good'); }
  };
  FORMS.onramp = async (f) => { await cmd('requestOnramp', { accountId: S.accountId, fiatAmount: units(f.get('amount'), 'NGN'), refundAccount: { institution: f.get('institution'), accountIdentifier: f.get('accountIdentifier') } }, 'Preparing payment instructions…'); setTimeout(async () => { await refresh(); render(); }, 3000); };

  // ---------------------------------------------------------------- banks / recipients (Paycrest)
  let banks = null;
  async function loadBanks(sel) {
    if (!banks) { const r = await api('GET', '/api/banks'); banks = r.ok ? r.result : []; }
    const el = document.querySelector(sel); if (el) el.innerHTML = banks.map((b) => opt(b.code, b.name)).join('');
  }
  const origRecipient = MODALS.recipient;
  MODALS.recipient = (p = {}) => {
    if (!live()) return origRecipient(p);
    setTimeout(() => loadBanks('#rcpBank'), 0);
    return { title: p.kind === 'employee' ? 'Add an employee' : 'Add a supplier or recipient', body: `<form class="form" data-form="liveRecipient" id="mf">
      <div class="row"><label class="field"><span>Name</span><input name="name" required></label><label class="field"><span>Type</span><select name="kind">${['supplier', 'employee', 'customer', 'other'].map((k) => opt(k, k, k === (p.kind || 'supplier'))).join('')}</select></label></div>
      <div class="row"><label class="field"><span>Bank</span><select name="institution" id="rcpBank"><option>Loading…</option></select></label><label class="field"><span>Account number</span><input name="accountNumber" required maxlength="10" inputmode="numeric"></label></div>
      <div class="row"><button type="button" class="btn sm" data-act="verifyBank">Check account name</button><span id="resolved" class="small muted"></span></div>
      <div class="section-t">or a USDC wallet</div><label class="field"><span>Wallet address</span><input name="address" placeholder="0x…"></label>
      <div class="callout">Bank details are verified with Paycrest before saving, and every recipient is screened against sanctions lists.</div></form>`, submit: 'Verify & add' };
  };
  ACTIONS.verifyBank = async () => {
    const f = document.getElementById('mf');
    const r = await api('POST', '/api/banks/verify', { institution: f.institution.value, accountIdentifier: f.accountNumber.value });
    document.getElementById('resolved').textContent = r.ok ? (r.result.accountName ? `✓ ${r.result.accountName}` : 'Name lookup unavailable for this bank') : `✕ ${r.error.message}`;
  };
  FORMS.liveRecipient = async (f) => {
    const p = Object.fromEntries(f.entries());
    const bank = (banks || []).find((b) => b.code === p.institution);
    const payload = p.address ? { accountId: S.accountId, name: p.name, kind: p.kind, network: 'evm', address: p.address } : { accountId: S.accountId, name: p.name, kind: p.kind, institution: p.institution, bank: bank?.name || p.institution, accountNumber: p.accountNumber };
    if (p.address) payload.network = 'arbitrum';
    if (await cmd('addRecipient', payload, (r) => `Added: ${r.accountName || r.name}`)) closeModal();
  };

  // ---------------------------------------------------------------- payments (naira via Paycrest)
  const origPay = MODALS.pay;
  MODALS.pay = (p = {}) => {
    if (!live()) return origPay(p);
    const obl = p.obligationId ? byId('obligations', p.obligationId) : null;
    const r = rate();
    return { title: 'Send payment', body: `<form class="form" data-form="livePay" id="mf">
      <label class="field"><span>Recipient</span><select name="recipientId" required>${S.v.recipients.filter((x) => !x.sanctioned).map((x) => opt(x.id, `${x.accountName || x.name}${x.address ? ' (USDC wallet)' : ` · ${x.bank || x.institution}`}`, x.id === p.recipientId)).join('')}</select></label>
      <div class="row"><label class="field"><span>Amount</span><input name="amount" required value="${obl?.fiat ? fromUnits(obl.fiat.amount - (obl.fiat.paid || 0), 'NGN') : ''}" placeholder="150000"></label>
      <label class="field"><span>Currency</span><select name="currency">${opt('NGN', '₦ Naira (bank payout via Paycrest)', true)}${opt('USDC', 'USDC (to a wallet)')}</select></label></div>
      ${r ? `<div class="small muted">Rate ₦${esc(Number(r).toLocaleString())} / USDC. The exact USDC is quoted by Paycrest when the payment is submitted.</div>` : '<div class="callout warn">Waiting for a live rate from Paycrest.</div>'}
      <label class="field"><span>Settles obligation (optional)</span><select name="obligationId">${opt('', 'None')}${S.v.obligations.filter((o) => o.status === 'open').map((o) => opt(o.id, o.name, o.id === p.obligationId)).join('')}</select></label>
      <label class="field"><span>Memo</span><input name="memo" value="${esc(p.memo || obl?.name || '')}"></label></form>`, submit: 'Send payment' };
  };
  FORMS.livePay = async (f) => {
    const p = Object.fromEntries(f.entries());
    S.modal.key ||= `ui:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const payload = { accountId: S.accountId, recipientId: p.recipientId, memo: p.memo, obligationId: p.obligationId || undefined, idempotencyKey: S.modal.key };
    if (p.currency === 'NGN') payload.fiat = { currency: 'NGN', amount: units(p.amount, 'NGN') }; else { payload.asset = 'USDC'; payload.amount = units(p.amount, 'USDC'); }
    const r = await cmd('pay', payload);
    if (r && r.status === 'rejected') S.modal.key = null;
    if (r && r.status !== 'rejected') { closeModal(); toast(r.status === 'awaiting_approval' ? 'Sent for approval' : 'Submitted: Paycrest order and on-chain funding in progress', 'good'); }
  };

  // ---------------------------------------------------------------- on-chain vaults
  const origVault = MODALS.vault;
  MODALS.vault = (p) => (!live() ? origVault(p) : { title: 'Create an on-chain vault', body: `<form class="form" data-form="liveVault" id="mf">
    <div class="callout">The treasury contract enforces this vault's rules. Nobody (not Agapay, an admin or an AI agent) can release funds before its condition is met.</div>
    <div class="row"><label class="field"><span>Vault name</span><input name="name" required></label><label class="field"><span>Purpose</span><input name="purpose"></label></div>
    <div class="row"><label class="field"><span>Target (USDC)</span><input name="target" required></label><label class="field"><span>Target date</span><input type="date" name="targetDate" required min="${S.v.today}"></label></div>
    <label class="field"><span>Unlock when</span><select name="unlock">${opt('date', 'Target date is reached')}${opt('amount', 'Target amount is reached')}${opt('both', 'Both are reached', true)}</select></label></form>`, submit: 'Create with wallet' });
  FORMS.liveVault = async (f) => {
    const p = Object.fromEntries(f.entries()); const target = units(p.target, 'USDC');
    if (!(await cmd('prepareChainVault', { accountId: S.accountId, name: p.name, purpose: p.purpose, target, targetDate: p.targetDate, unlock: p.unlock }))) return;
    const n = S.v.vaults.length;
    const ok = await withBusy('Creating vault', async () => { const w = await getWallet(); await w.createVault(S.v.chain.chainAccountId, target, p.targetDate, p.unlock); return true; });
    if (ok) { closeModal(); await waitFor(() => S.v.vaults.length > n, 'the vault'); }
  };
  MODALS.walletVault = (p) => { const v = byId('vaults', p.id); return { title: `${p.mode === 'fund' ? 'Fund' : 'Release from'} “${v.name}”`, body: `<form class="form" data-form="walletVault" id="mf" data-id="${v.id}" data-mode="${p.mode}">
    <label class="field"><span>Amount (USDC)</span><input name="amount" required></label>
    <div class="small muted">${p.mode === 'fund' ? `Unlocked balance: ${usdc(S.v.balances.find((b) => b.asset === 'USDC').operating)}` : `Releasable now: ${usdc(v.available)}. Locked funds stay locked by the contract.`}</div></form>`, submit: 'Sign in wallet' }; };
  FORMS.walletVault = async (f, el) => {
    const v = byId('vaults', el.dataset.id); const amt = units(f.get('amount'), 'USDC'); const before = v.balance;
    const ok = await withBusy(el.dataset.mode === 'fund' ? 'Funding vault' : 'Releasing', async () => { const w = await getWallet(); await (el.dataset.mode === 'fund' ? w.fundVault(v.chainVaultId, amt) : w.releaseFromVault(v.chainVaultId, amt)); return true; });
    if (ok) { closeModal(); await waitFor(() => byId('vaults', v.id).balance !== before, 'the vault update'); }
  };
  const origFund = ACTIONS.fundVault; const origWithdraw = ACTIONS.withdrawVault;
  ACTIONS.fundVault = (d) => (byId('vaults', d.id)?.chainVaultId ? openModal('walletVault', { id: d.id, mode: 'fund' }) : origFund(d));
  ACTIONS.withdrawVault = (d) => (byId('vaults', d.id)?.chainVaultId ? openModal('walletVault', { id: d.id, mode: 'release' }) : origWithdraw(d));
  const origEdit = ACTIONS.editVault;
  ACTIONS.editVault = (d) => (byId('vaults', d.id)?.chainVaultId ? toast('On-chain vault rules can only be tightened from your wallet, and they freeze once funded.') : origEdit(d));

  // ---------------------------------------------------------------- receivables (PRD §12.1)
  PAGES.receivables = () => {
    const inv = S.v.invoices; const owed = inv.filter((i) => !['paid', 'void'].includes(i.status));
    const assetOf = live() ? 'USDC' : 'NGN';
    const total = owed.reduce((s, i) => s + i.outstanding, 0);
    return `${header('Receivables', 'Customers, invoices and who owes you money. Match money received to invoices to keep receivables accurate.', `${can('obligation.manage') ? '<button class="btn" data-act="modal" data-m="customer">+ Customer</button><button class="btn primary" data-act="modal" data-m="invoice">+ Invoice</button>' : ''}`)}
    <div class="grid g3"><div class="card stat"><div class="label">Outstanding</div><div class="value">${fm(total, assetOf)}</div><div class="hint">${owed.length} open invoice(s)</div></div>
    <div class="card stat"><div class="label">Overdue</div><div class="value" style="color:var(--bad)">${fm(owed.filter((i) => i.overdue).reduce((s, i) => s + i.outstanding, 0), assetOf)}</div><div class="hint">${owed.filter((i) => i.overdue).length} overdue</div></div>
    <div class="card stat"><div class="label">Customers</div><div class="value">${S.v.customers.length}</div></div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Invoices</h2><a class="btn sm" href="/api/reports/invoices.csv?account=${esc(S.accountId)}">Export CSV</a></div>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Invoice</th><th>Customer</th><th>Due</th><th class="r">Amount</th><th class="r">Outstanding</th><th>Status</th><th></th></tr></thead><tbody>
    ${inv.map((i) => `<tr><td class="mono">${esc(i.number)}</td><td>${esc(i.customer?.name)}</td><td>${fmtDate(i.dueDate)}</td><td class="r">${fm(i.amount, i.asset)}</td><td class="r">${fm(i.outstanding, i.asset)}</td><td>${i.overdue ? pill('failed', 'overdue') : pill(i.status === 'paid' ? 'paid' : i.status === 'void' ? 'cancelled' : 'open', i.status.replace('_', ' '))}</td>
      <td class="r">${!['paid', 'void'].includes(i.status) && can('reconcile') ? `<button class="btn sm" data-act="matchInvoice" data-id="${i.id}">Record payment</button>` : ''}${i.paid === 0 && i.status !== 'void' && can('obligation.manage') ? `<button class="btn sm ghost" data-act="voidInvoice" data-id="${i.id}">Void</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No invoices yet</td></tr>'}</tbody></table></div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Customers</h2></div><div class="list">${S.v.customers.map((c) => `<div class="li"><div class="grow"><div class="t">${esc(c.name)}</div><div class="d">${esc(c.email || '')} ${esc(c.phone || '')}</div></div><b class="num">${fm(inv.filter((i) => i.customerId === c.id).reduce((s, i) => s + i.outstanding, 0), assetOf)}</b></div>`).join('') || '<div class="empty">No customers yet</div>'}</div></div>`;
  };
  MODALS.customer = () => ({ title: 'Add customer', body: `<form class="form" data-form="customer" id="mf"><label class="field"><span>Name</span><input name="name" required></label><div class="row"><label class="field"><span>Email</span><input type="email" name="email"></label><label class="field"><span>Phone</span><input name="phone"></label></div></form>`, submit: 'Add' });
  FORMS.customer = async (f) => { if (await cmd('addCustomer', { accountId: S.accountId, ...Object.fromEntries(f.entries()) }, 'Customer added')) closeModal(); };
  MODALS.invoice = () => { const a = live() ? 'USDC' : S.v.account.baseCurrency; return { title: 'New invoice', body: `<form class="form" data-form="invoice" id="mf">
    <div class="row"><label class="field"><span>Customer</span><select name="customerId" required>${S.v.customers.map((c) => opt(c.id, c.name)).join('')}</select></label><label class="field"><span>Due date</span><input type="date" name="dueDate" required value="${S.v.today}"></label></div>
    ${[0, 1, 2].map((i) => `<div class="row"><label class="field"><span>${i ? '' : 'Item'}</span><input name="d${i}" ${i ? '' : 'required'} placeholder="Description"></label><label class="field"><span>${i ? '' : 'Qty'}</span><input name="q${i}" inputmode="numeric" ${i ? '' : 'required'} placeholder="1"></label><label class="field"><span>${i ? '' : `Unit price (${a})`}</span><input name="p${i}" ${i ? '' : 'required'}></label></div>`).join('')}
    ${S.v.departments.length ? `<label class="field"><span>Department / branch</span><select name="departmentId">${opt('', 'None')}${S.v.departments.map((d) => opt(d.id, d.name)).join('')}</select></label>` : ''}</form>`, submit: 'Issue invoice' }; };
  FORMS.invoice = async (f) => {
    const a = live() ? 'USDC' : S.v.account.baseCurrency;
    const items = [0, 1, 2].filter((i) => f.get(`d${i}`)).map((i) => ({ description: f.get(`d${i}`), quantity: Number(f.get(`q${i}`) || 1), unitPrice: units(f.get(`p${i}`), a) }));
    if (await cmd('createInvoice', { accountId: S.accountId, customerId: f.get('customerId'), dueDate: f.get('dueDate'), asset: a, items, departmentId: f.get('departmentId') || undefined }, (r) => `${r.number} issued`)) closeModal();
  };
  ACTIONS.matchInvoice = (d) => openModal('matchInvoice', { id: d.id });
  MODALS.matchInvoice = (p) => { const i = byId('invoices', p.id); const deps = S.v.transactions.filter((t) => t.type === 'deposit' && t.status === 'settled' && t.asset === i.asset); return { title: `Record payment for ${i.number}`, body: `<form class="form" data-form="matchInvoice" id="mf" data-id="${i.id}"><label class="field"><span>Money received</span><select name="txnId" required>${deps.map((t) => opt(t.id, `${format(t.amount, t.asset)} · ${t.memo} · ${t.createdAt.slice(0, 10)}`)).join('')}</select></label><label class="field"><span>Amount to apply (blank = as much as possible)</span><input name="amount"></label></form>`, submit: 'Record' }; };
  FORMS.matchInvoice = async (f, el) => { const i = byId('invoices', el.dataset.id); if (await cmd('recordInvoicePayment', { invoiceId: i.id, txnId: f.get('txnId'), amount: f.get('amount') ? units(f.get('amount'), i.asset) : undefined }, 'Payment recorded')) closeModal(); };
  ACTIONS.voidInvoice = (d) => cmd('voidInvoice', { invoiceId: d.id, reason: 'Voided from UI' }, 'Invoice voided');

  // ---------------------------------------------------------------- payroll (PRD §12.4)
  PAGES.payroll = () => {
    const emps = S.v.recipients.filter((r) => r.kind === 'employee');
    return `${header('Payroll', 'Salaries become critical obligations. They are funded first when money arrives, and paid through the same approvals and limits as every other payment.', `${can('recipient.manage') ? '<button class="btn" data-act="addEmployee">+ Employee</button>' : ''}${can('obligation.manage') && emps.length ? '<button class="btn primary" data-act="modal" data-m="payrollRun">New payroll run</button>' : ''}`)}
    <div class="grid g2"><div class="card"><div class="card-h"><h2 class="grow">Employees</h2></div><div class="list">${emps.map((e) => `<div class="li"><div class="grow"><div class="t">${esc(e.accountName || e.name)}</div><div class="d">${esc(e.bank || e.institution || '')} · ${esc(e.accountNumber || short(e.address))}</div></div></div>`).join('') || '<div class="empty">Add employees with their bank details</div>'}</div></div>
    <div class="card"><div class="card-h"><h2 class="grow">Payroll runs</h2></div><div class="list">${S.v.payrollRuns.slice().reverse().map((r) => `<div class="li"><div class="grow"><div class="t">${esc(r.period)} · pay ${fmtDate(r.payDate)}</div><div class="d">${r.lines.length} employee(s) · ${r.lines.map((l) => { const o = byId('obligations', l.obligationId); return `${esc(l.name)}: ${o ? esc(o.status) : ''}`; }).join(', ')}</div></div><b class="num">${fm(r.total, live() ? 'NGN' : S.v.account.baseCurrency)}</b></div>`).join('') || '<div class="empty">No payroll runs yet</div>'}</div></div></div>`;
  };
  ACTIONS.addEmployee = () => openModal('recipient', { kind: 'employee' });
  MODALS.payrollRun = () => { const emps = S.v.recipients.filter((r) => r.kind === 'employee'); const cur = live() ? 'NGN' : S.v.account.baseCurrency; return { title: 'New payroll run', body: `<form class="form" data-form="payrollRun" id="mf">
    <div class="row"><label class="field"><span>Period</span><input name="period" required value="${S.v.today.slice(0, 7)}" pattern="\\d{4}-\\d{2}"></label><label class="field"><span>Pay date</span><input type="date" name="payDate" required value="${S.v.today}"></label></div>
    ${emps.map((e) => `<label class="field"><span>${esc(e.accountName || e.name)} (${cur})</span><input name="s_${e.id}" placeholder="0 to skip"></label>`).join('')}</form>`, submit: 'Create run' }; };
  FORMS.payrollRun = async (f) => {
    const cur = live() ? 'NGN' : S.v.account.baseCurrency;
    const lines = S.v.recipients.filter((r) => r.kind === 'employee').map((e) => ({ recipientId: e.id, v: f.get(`s_${e.id}`) })).filter((l) => l.v && Number(l.v) > 0).map((l) => (live() ? { recipientId: l.recipientId, fiatAmount: units(l.v, cur) } : { recipientId: l.recipientId, amount: units(l.v, cur) }));
    if (await cmd('createPayrollRun', { accountId: S.accountId, period: f.get('period'), payDate: f.get('payDate'), lines }, 'Payroll run created; salaries reserved by priority')) closeModal();
  };

  // ---------------------------------------------------------------- lending (on-chain, PRD §10)
  PAGES.lending = () => {
    if (!live()) return `${header('Lending', 'Vault-backed lending runs on the on-chain treasury in live mode.')}<div class="card empty">Available on accounts that settle on-chain.</div>`;
    const loans = S.v.loans;
    return `${header('Lending', 'Borrow against a protected vault without breaking it: up to 80% of its value (principal, interest and fees), repaid before its target date. Repayment can never seize more than agreed, and a default never liquidates the vault.', `${S.v.chain?.chainAccountId ? '<button class="btn primary" data-act="modal" data-m="loanRequest">Request a loan</button>' : ''}`)}
    <div class="card"><div class="card-h"><h2 class="grow">Your lending account ID</h2></div><p class="small">Share this with borrowers who want to request funding from you:</p><div class="mono small" style="word-break:break-all">${esc(S.v.chain?.chainAccountId || 'Connect your treasury first')}</div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Loans</h2></div><div class="tbl-wrap"><table class="tbl"><thead><tr><th>#</th><th>Role</th><th class="r">Principal</th><th class="r">Repay</th><th>Due</th><th>Status</th><th></th></tr></thead><tbody>
    ${loans.map((l) => { const lender = l.lenderAccountId === S.accountId; return `<tr><td>${esc(l.id)}</td><td>${lender ? 'Lender' : 'Borrower'}</td><td class="r">${usdc(l.principal)}</td><td class="r">${usdc(l.repayAmount)}</td><td>${fmtDate(l.repayAt)}</td><td>${pill({ requested: 'pending', approved: 'proposed', active: 'active', repaid: 'settled', forgiven: 'cancelled' }[l.status], l.status)}</td>
      <td class="r">${lender && l.status === 'approved' ? `<button class="btn sm primary" data-act="loanAct" data-op="fund" data-id="${l.id}">Fund</button>` : ''}${!lender && l.status === 'active' ? `<button class="btn sm" data-act="loanAct" data-op="repay" data-id="${l.id}">Repay now</button>` : ''}${lender && l.status === 'active' ? `<button class="btn sm ghost" data-act="loanAct" data-op="forgive" data-id="${l.id}">Forgive</button>` : ''}${l.status === 'active' && l.repayAt <= S.v.today ? `<button class="btn sm" data-act="loanAct" data-op="execute" data-id="${l.id}">Collect repayment</button>` : ''}</td></tr>`; }).join('') || '<tr><td colspan="7" class="empty">No loans</td></tr>'}</tbody></table></div>
    <p class="small muted">Requests are reviewed by Agapay's lending desk (eligibility, distinct verified parties) before a lender can fund them.</p></div>
    <div class="grid g2" style="margin-top:16px"><div class="card"><div class="card-h"><h2 class="grow">Offers from lenders</h2>${can('pay') ? '<button class="btn sm" data-act="modal" data-m="offer">Publish an offer</button>' : ''}</div>
      <div class="list">${S.v.lendingOffers.map((o) => `<div class="li"><div class="grow"><div class="t">${esc(o.lenderName)} · up to ${usdc(o.amount)}</div><div class="d">${(o.annualRateBps / 100).toFixed(1)}% a year + ${(o.feeBps / 100).toFixed(1)}% fee · up to ${o.maxDurationDays} days · min vault ${usdc(o.minVaultValue)}${o.preferredPurpose ? ` · prefers “${esc(o.preferredPurpose)}”` : ''}</div></div>${o.accountId === S.accountId ? `<button class="btn sm ghost" data-act="withdrawOffer" data-id="${o.id}">Withdraw</button>` : ''}</div>`).join('') || '<div class="empty">No open offers</div>'}</div></div>
    <div class="card"><div class="card-h"><h2 class="grow">✦ Best matches for your vaults</h2><span class="muted small">Lending Agent</span></div>
      <div class="list" id="matches">${(S.matches || []).map((m, i) => `<div class="li"><div class="grow"><div class="t">${usdc(m.principal)} from ${esc(m.lenderName)} against “${esc(m.vaultName)}”</div><div class="d">Repay ${usdc(m.repayAmount)} by ${fmtDate(m.repayAt)} (${(m.costBps / 100).toFixed(2)}% total cost)</div></div><button class="btn sm primary" data-act="requestMatch" data-i="${i}">Request</button></div>`).join('') || '<div class="empty">No matching offers for your vaults yet</div>'}</div></div></div>
    ${S.cfg.poolAddress ? `<div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Agapay liquidity pool</h2><span class="pill info">yield</span></div>
      <p class="small">Put idle USDC to work. The pool lends only to vault-backed borrowers approved by the lending desk, and interest is shared pro rata. Withdraw any time up to the pool's idle liquidity.</p>
      <div id="poolPos" class="small muted">${S.pool ? `Your position: <b>${usdc(Number(S.pool.value))}</b> · Pool size ${usdc(Number(S.pool.total))} · Available to withdraw ${usdc(Number(S.pool.liquidity))}` : '<button class="btn sm ghost" data-act="poolLoad">Show my position</button>'}</div>
      <form class="form" data-form="poolDeposit" style="margin-top:10px"><div class="row"><label class="field"><span>Deposit from wallet (USDC)</span><input name="amount" required></label></div><div style="display:flex;gap:8px"><button class="btn primary">Deposit</button><button type="button" class="btn" data-act="poolRedeem">Withdraw all</button></div></form></div>` : ''}`;
  };
  const origNav = ACTIONS.nav;
  ACTIONS.nav = async (d) => { origNav(d); if (d.id === 'lending' && live()) { const r = await S.client.query('lendingMatches', { accountId: S.accountId }); S.matches = r.ok ? r.result : []; render(); } };
  MODALS.offer = () => ({ title: 'Publish a lending offer', body: `<form class="form" data-form="offer" id="mf"><div class="callout">Borrowers request against your offer; each loan still needs lending-desk approval and your on-chain funding.</div>
    <div class="row"><label class="field"><span>Available to lend (USDC)</span><input name="amount" required></label><label class="field"><span>Minimum vault value (USDC)</span><input name="minVaultValue" value="0"></label></div>
    <div class="row"><label class="field"><span>Interest (% a year)</span><input name="rate" required value="18"></label><label class="field"><span>Platform fee (%)</span><input name="fee" value="1"></label><label class="field"><span>Max duration (days)</span><input name="days" required value="90"></label></div>
    <div class="row"><label class="field"><span>Preferred vault purpose</span><input name="purpose" placeholder="e.g. inventory"></label><label class="field"><span>Visibility</span><select name="visibility">${opt('public', 'Public')}${opt('private', 'Private')}</select></label></div></form>`, submit: 'Publish' });
  FORMS.offer = async (f) => { const p = Object.fromEntries(f.entries()); if (await cmd('createLendingOffer', { accountId: S.accountId, amount: units(p.amount, 'USDC'), minVaultValue: unitsOr0(p.minVaultValue, 'USDC'), annualRateBps: Math.round(Number(p.rate) * 100), feeBps: Math.round(Number(p.fee || 0) * 100), maxDurationDays: Number(p.days), preferredPurpose: p.purpose, visibility: p.visibility }, 'Offer published')) closeModal(); };
  ACTIONS.faucet = () => withBusy('Minting test USDC', async () => { const w = await getWallet(); await w.faucet(1000000000); toast('1,000 test USDC added to your wallet', 'good'); });
  ACTIONS.withdrawOffer = (d) => cmd('withdrawLendingOffer', { offerId: d.id }, 'Offer withdrawn');
  ACTIONS.requestMatch = (d) => { const m = S.matches[Number(d.i)]; return withBusy('Requesting loan', async () => { const w = await getWallet(); await w.requestLoan(m.chainVaultId, m.lenderChainId, m.principal, m.repayAmount, m.repayAt); toast('Requested: the lending desk will review it', 'good'); }); };
  ACTIONS.poolLoad = async () => { try { const w = await getWallet(); S.pool = await w.poolPosition(); render(); } catch (e) { toast(e.message, 'bad'); } };
  FORMS.poolDeposit = async (f) => { const ok = await withBusy('Depositing into the pool', async () => { const w = await getWallet(); await w.poolDeposit(units(f.get('amount'), 'USDC')); S.pool = await w.poolPosition(); return true; }); if (ok) toast('Deposited into the liquidity pool', 'good'); };
  ACTIONS.poolRedeem = () => withBusy('Withdrawing from the pool', async () => { const w = await getWallet(); await w.poolRedeemAll(); S.pool = await w.poolPosition(); toast('Withdrawn', 'good'); });
  MODALS.loanRequest = () => ({ title: 'Request a vault-backed loan', body: `<form class="form" data-form="loanRequest" id="mf">
    <label class="field"><span>Collateral vault</span><select name="vaultId">${S.v.vaults.filter((v) => v.chainVaultId && v.balance > 0).map((v) => opt(v.id, `${v.name}: ${format(v.balance, 'USDC')} (up to ${format(Math.floor(v.balance * 0.8), 'USDC')} total repayment, before ${v.targetDate})`)).join('')}</select></label>
    <label class="field"><span>Lender account ID</span><input name="lender" required placeholder="0x… (from the lender)"></label>
    <div class="row"><label class="field"><span>Principal (USDC)</span><input name="principal" required></label><label class="field"><span>Total repayment incl. interest & fees (USDC)</span><input name="repay" required></label></div>
    <label class="field"><span>Repayment date</span><input type="date" name="repayAt" required min="${S.v.today}"></label></form>`, submit: 'Sign request in wallet' });
  FORMS.loanRequest = async (f) => {
    const v = byId('vaults', f.get('vaultId'));
    const ok = await withBusy('Requesting loan', async () => { const w = await getWallet(); await w.requestLoan(v.chainVaultId, f.get('lender'), units(f.get('principal'), 'USDC'), units(f.get('repay'), 'USDC'), f.get('repayAt')); return true; });
    if (ok) closeModal();
  };
  ACTIONS.loanAct = (d) => withBusy({ fund: 'Funding loan', repay: 'Repaying', forgive: 'Forgiving', execute: 'Collecting repayment' }[d.op], async () => { const w = await getWallet(); await w[{ fund: 'fundLoan', repay: 'repayLoan', forgive: 'forgiveLoan', execute: 'executeRepayment' }[d.op]](d.id); await new Promise((r) => setTimeout(r, 2500)); });

  // ---------------------------------------------------------------- zero-knowledge proofs (PRD §18.3)
  PAGES.proofs = () => {
    const snap = S.cfg.snapshot || S.v.platform?.snapshot; const sol = S.v.platform?.solvency;
    return `${header('Zero-knowledge proofs', 'Prove facts about your money without revealing it, for example "we hold at least ₦X" for a lender. Agapay also proves it is solvent without exposing any customer\'s balance.')}
    <div class="grid g2"><div class="card"><div class="card-h"><h2 class="grow">Agapay proof of solvency</h2>${sol ? pill('settled', 'verified') : pill('pending', 'not yet')}</div>
      ${sol ? `<div class="list"><div class="li"><span class="grow muted">Reserves (read from the chain)</span><b>${usdc(Number(sol.reserves))}</b></div><div class="li"><span class="grow muted">Accounts covered</span><b>${sol.accounts}</b></div><div class="li"><span class="grow muted">Coverage</span><b>${sol.coverageBps ? (sol.coverageBps / 100).toFixed(1) + '%' : '—'}</b></div><div class="li"><span class="grow muted">Proved</span><b>${fmtTime(sol.at)} ${sol.tx ? '· ' + explorer(sol.tx) : ''}</b></div></div>` : '<div class="empty">No solvency proof published yet</div>'}</div>
    <div class="card"><div class="card-h"><h2 class="grow">Prove your balance privately</h2></div>
      ${snap ? `<p class="small">Latest snapshot ${esc(String(snap.root).slice(0, 14))}… (${fmtTime(snap.at)})</p>
      <form class="form" data-form="zkProve"><div class="row"><label class="field"><span>Prove at least (USDC)</span><input name="threshold" required></label><label class="field"><span>For (lender, purpose)</span><input name="context" required placeholder="Lagos Capital · loan request 42"></label></div><button class="btn primary">Generate proof</button></form>
      ${S.zkProof ? `<label class="field" style="margin-top:12px"><span>Your proof: share this JSON. It does not reveal your balance.</span><textarea rows="5" readonly id="zkOut">${esc(JSON.stringify(S.zkProof))}</textarea></label><button class="btn sm" data-act="copyProof">Copy</button>` : ''}` : '<div class="empty">Waiting for Agapay to publish the next balance snapshot</div>'}</div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Verify a proof you received</h2></div>
      <form class="form" data-form="zkVerify"><textarea name="proof" rows="4" required placeholder='{"kind":"balance_threshold","proof":{…},"publicSignals":[…]}'></textarea><button class="btn">Verify</button></form>
      ${S.zkVerify ? `<div class="callout ${S.zkVerify.valid ? '' : 'bad'}" style="margin-top:10px">${S.zkVerify.valid ? `✓ Valid. The holder has at least ${usdc(Number(S.zkVerify.threshold))} in an Agapay account${S.zkVerify.onchain ? ', also verified by the on-chain verifier contract' : ''}${S.zkVerify.snapshotKnown ? '' : ' (against an older snapshot)'}.` : '✕ This proof is not valid.'}</div>` : ''}</div>`;
  };
  FORMS.zkProve = async (f) => { toast('Generating zero-knowledge proof…'); const r = await api('POST', '/api/zk/prove-threshold', { accountId: S.accountId, threshold: String(units(f.get('threshold'), 'USDC')), context: f.get('context') }); if (!r.ok) return toast(r.error.message, 'bad'); S.zkProof = r.result; render(); toast('Proof ready', 'good'); };
  FORMS.zkVerify = async (f) => { let body; try { body = JSON.parse(f.get('proof')); } catch { return toast('That is not valid proof JSON', 'bad'); } const r = await api('POST', '/api/zk/verify', body); if (!r.ok) return toast(r.error.message, 'bad'); S.zkVerify = r.result; render(); };
  ACTIONS.copyProof = () => { navigator.clipboard?.writeText(document.getElementById('zkOut').value).then(() => toast('Copied', 'good'), () => toast('Select the text and copy it')); };

  // ---------------------------------------------------------------- compliance console (platform)
  let admin = null;
  PAGES.admin = () => {
    if (!admin) { api('GET', '/api/admin').then((r) => { admin = r.ok ? r.result : { error: r.error.message }; render(); }); return '<div class="empty">Loading…</div>'; }
    if (admin.error) return `<div class="callout bad">${esc(admin.error)}</div>`;
    const loans = (S.v.loans || []).filter((l) => l.status === 'requested');
    return `${header('Compliance & platform', 'Identity reviews, lending-desk approvals, proofs and system health.', '<button class="btn" data-act="adminRefresh">Refresh</button>')}
    <div class="grid g4">${Object.entries(admin.stats).map(([k, v]) => `<div class="card stat"><div class="label">${esc(k.replace(/([A-Z])/g, ' $1'))}</div><div class="value">${v}</div></div>`).join('')}</div>
    <div class="grid g2" style="margin-top:16px"><div class="card"><div class="card-h"><h2 class="grow">KYC reviews</h2>${pill(admin.pendingKyc.length ? 'pending' : 'settled', String(admin.pendingKyc.length))}</div><div class="list">${admin.pendingKyc.map((u) => `<div class="li"><div class="grow"><div class="t">${esc(u.submission.fullName)} · ${esc(u.email)}</div><div class="d">DOB ${esc(u.submission.dateOfBirth)} · BVN ••••${esc(u.submission.bvnLast4)} · NIN ••••${esc(u.submission.ninLast4)} · ${esc(u.submission.phone)}<br>${esc(u.submission.address)}</div></div><button class="btn sm primary" data-act="review" data-s="user" data-id="${u.id}" data-d="approve">Approve</button><button class="btn sm danger" data-act="review" data-s="user" data-id="${u.id}" data-d="reject">Reject</button></div>`).join('') || '<div class="empty">Nothing to review</div>'}</div></div>
    <div class="card"><div class="card-h"><h2 class="grow">KYB reviews</h2>${pill(admin.pendingKyb.length ? 'pending' : 'settled', String(admin.pendingKyb.length))}</div><div class="list">${admin.pendingKyb.map((o) => `<div class="li"><div class="grow"><div class="t">${esc(o.submission.legalName)}</div><div class="d">${esc(o.submission.rcNumber)} · TIN ${esc(o.submission.tin)} · Directors: ${esc(o.submission.directors.join(', '))}<br>${esc(o.submission.address)}</div></div><button class="btn sm primary" data-act="review" data-s="org" data-id="${o.id}" data-d="approve">Approve</button><button class="btn sm danger" data-act="review" data-s="org" data-id="${o.id}" data-d="reject">Reject</button></div>`).join('') || '<div class="empty">Nothing to review</div>'}</div></div></div>
    <div class="grid g2" style="margin-top:16px"><div class="card"><div class="card-h"><h2 class="grow">Zero-knowledge attestations</h2></div><p class="small">Publish a fresh balance snapshot (lets customers prove balances privately) and prove platform solvency against the treasury's live on-chain reserves.</p>
      <div style="display:flex;gap:8px"><button class="btn" data-act="zkAdmin" data-id="snapshot">Publish balance snapshot</button><button class="btn primary" data-act="zkAdmin" data-id="solvency">Prove solvency</button></div></div>
    <div class="card"><div class="card-h"><h2 class="grow">Lending desk</h2></div><div class="list">${loans.map((l) => `<div class="li"><div class="grow"><div class="t">Loan #${esc(l.id)}: ${usdc(l.principal)} → repay ${usdc(l.repayAmount)} by ${fmtDate(l.repayAt)}</div></div><button class="btn sm primary" data-act="approveLoan" data-id="${l.id}">Approve</button></div>`).join('') || '<div class="empty">No loan requests on this account view</div>'}</div></div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Worker queue</h2></div><div class="list">${admin.outbox.map((o) => `<div class="li">${pill(o.status === 'failed' ? 'failed' : 'pending', o.status)}<div class="grow"><div class="t">${esc(o.kind)} · ${esc(o.txnId || o.accountId)}</div><div class="d">${esc(o.lastError || '')}</div></div></div>`).join('') || '<div class="empty">Queue is empty</div>'}</div></div>`;
  };
  ACTIONS.adminRefresh = () => { admin = null; render(); };
  ACTIONS.review = async (d) => { const note = d.d === 'reject' ? (window.prompt ? '' : '') : ''; if (await cmd('reviewIdentity', { subject: d.s, id: d.id, decision: d.d, note: note || (d.d === 'reject' ? 'Details could not be verified' : '') }, d.d === 'approve' ? 'Approved' : 'Rejected')) { admin = null; render(); } };
  ACTIONS.zkAdmin = async (d) => { toast(d.id === 'snapshot' ? 'Building snapshot…' : 'Generating solvency proof… (this takes a few seconds)'); const r = await api('POST', `/api/zk/${d.id}`, {}); if (!r.ok) return toast(r.error.message, 'bad'); toast(d.id === 'snapshot' ? 'Snapshot published' : 'Solvency proven on-chain', 'good'); S.cfg = (await api('GET', '/api/config')).result; await refresh(); render(); };
  ACTIONS.approveLoan = async (d) => { const r = await api('POST', '/api/admin/approve-loan', { loanId: d.id }); if (!r.ok) return toast(r.error.message, 'bad'); toast('Loan approved', 'good'); await refresh(); render(); };

  // ---------------------------------------------------------------- settings additions
  const origSettings = PAGES.settings;
  PAGES.settings = () => {
    const v = S.v; const owner = v.role === 'owner';
    const kycCard = `<div class="card"><div class="card-h"><h2 class="grow">Your identity</h2>${pill({ verified: 'settled', pending_review: 'pending', rejected: 'failed', unsubmitted: '' }[v.me.kyc] ?? '', (v.me.kyc || '').replace('_', ' '))}</div>${['unsubmitted', 'rejected'].includes(v.me.kyc) ? '<button class="btn primary" data-act="modal" data-m="kyc">Verify identity</button>' : '<p class="small muted">Verification status is shown above.</p>'}</div>`;
    const orgCard = v.org ? `<div class="card"><div class="card-h"><h2 class="grow">${esc(v.org.name)}</h2>${pill({ verified: 'settled', pending_review: 'pending', rejected: 'failed' }[v.org.kyb] ?? '', (v.org.kyb || 'unsubmitted').replace('_', ' '))}</div>
      ${owner && ['unsubmitted', 'rejected'].includes(v.org.kyb) ? '<button class="btn primary" data-act="modal" data-m="kyb">Verify business (KYB)</button>' : ''}
      <div class="section-t" style="margin-top:12px">Departments & branches</div><div class="list">${v.departments.map((d) => `<div class="li"><div class="grow">${esc(d.name)}</div><span class="pill">${esc(d.kind)}</span></div>`).join('') || '<div class="empty">None yet</div>'}</div>
      ${['owner', 'director'].includes(v.role) ? '<button class="btn sm" data-act="modal" data-m="department">+ Department / branch</button>' : ''}
      <div class="section-t" style="margin-top:12px">Team</div><div class="list">${v.members.map((m) => `<div class="li"><div class="grow"><div class="t">${esc(m.user?.name)}</div><div class="d">${esc(m.user?.email)}</div></div><span class="pill brand">${esc(m.role)}</span>${owner && m.role !== 'owner' ? `<button class="btn sm ghost" data-act="removeMember" data-id="${m.userId}">Remove</button>` : ''}</div>`).join('')}${v.invitations.map((i) => `<div class="li"><div class="grow"><div class="t">${esc(i.email)}</div><div class="d">Invited · ${esc(i.role)}</div></div>${pill('pending', 'invited')}</div>`).join('')}</div>
      ${owner ? '<button class="btn sm primary" data-act="modal" data-m="invite">Invite member</button>' : ''}</div>` : `<div class="card"><div class="card-h"><h2 class="grow">Business</h2></div><p class="small">Run a business? Create an organization for teams, approvals and payroll.</p><button class="btn primary" data-act="modal" data-m="createOrg">Create business account</button></div>`;
    const walletCard = live() ? `<div class="card"><div class="card-h"><h2 class="grow">Wallet & on-chain treasury</h2>${v.chain?.chainAccountId ? pill('settled', 'connected') : pill('pending', 'not connected')}</div>
      <div class="list"><div class="li"><span class="grow muted">Network</span><b>${esc(S.cfg.network || '')} (chain ${esc(S.cfg.chainId)})</b></div><div class="li"><span class="grow muted">Treasury contract</span><b class="mono small">${esc(short(S.cfg.treasuryAddress))}</b></div>
      ${v.chain ? `<div class="li"><span class="grow muted">Owner wallet</span><b class="mono small">${esc(short(v.chain.ownerAddress))}</b></div><div class="li"><span class="grow muted">Account ID</span><b class="mono small">${esc(short(v.chain.chainAccountId || 'pending'))}</b></div>` : ''}
      <div class="li"><span class="grow muted">Agapay payment limits</span><b>${v.chain?.operator ? `${usdc(v.chain.operator.maxPerTx)}/payment · ${usdc(v.chain.operator.dailyCap)}/day · until ${fmtDate(new Date(v.chain.operator.expiresAt * 1000).toISOString())}` : 'Not authorised'}</b></div></div>
      ${owner ? `<div style="display:flex;gap:8px;margin-top:10px">${!v.chain?.chainAccountId ? `<button class="btn primary" data-act="walletLink" ${hasWallet() ? '' : 'disabled title="Install a browser wallet"'}>Connect wallet</button>` : `<button class="btn" data-act="modal" data-m="operator">${v.chain.operator ? 'Change limits' : 'Authorise payments'}</button>${v.chain.operator ? '<button class="btn danger" data-act="revokeOperator">Revoke</button>' : ''}`}${S.cfg.testFaucet ? '<button class="btn ghost" data-act="faucet" title="Test networks only">Get 1,000 test USDC</button>' : ''}</div>` : ''}
      ${!hasWallet() ? '<p class="small muted">No browser wallet detected. Install MetaMask or another EVM wallet to connect.</p>' : ''}</div>` : '';
    const reports = `<div class="card"><div class="card-h"><h2 class="grow">Reports & exports</h2></div><div style="display:flex;gap:8px;flex-wrap:wrap">${['transactions', 'journal', 'obligations', 'invoices', 'trial-balance'].map((k) => `<a class="btn sm" href="/api/reports/${k}.csv?account=${esc(S.accountId)}">${k.replace('-', ' ')} (CSV)</a>`).join('')}</div></div>`;
    return `${header('Settings', 'Identity, organization, wallet, limits and exports.')}<div class="grid g2" style="margin-bottom:16px">${kycCard}${walletCard || reports}</div><div class="grid g2" style="margin-bottom:16px">${orgCard}${walletCard ? reports : ''}</div>${origSettings().replace(/^[\s\S]*?<div class="grid g2">/, '<div class="grid g2">')}`;
  };

  return { showAuth, ensureSession, afterLogin };
}
