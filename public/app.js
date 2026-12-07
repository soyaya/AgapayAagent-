// Agapay web UI — vanilla JS, no build step. Renders from a server (or in-browser) view model.
import { remoteClient, localClient } from './client.js';
import { format, toUnits, fromUnits, ASSETS } from '../src/engine/money.js';

const S = { client: null, me: null, accountId: null, v: null, page: 'dashboard', chat: [], chatOpen: window.innerWidth > 1100 /* full-screen on phones, so closed by default */, modal: null, drawer: false, txnFilter: 'all' };
const $root = document.getElementById('root');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fm = (n, a) => esc(format(n, a));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
const can = (p) => S.v && (S.v.permissions.includes('*') || S.v.permissions.includes(p));
const base = () => S.v.account.baseCurrency;
const byId = (coll, id) => S.v[coll].find((x) => x.id === id);
const vaultName = (id) => byId('vaults', id)?.name || id;
const rcpName = (id) => byId('recipients', id)?.name || id;
const userName = (label) => { const u = S.me.users.find((x) => x.id === label); return u ? u.name : String(label || '').replace('agent:', '').replace('system:', '⚙ ').replace(/_/g, ' '); };
const fmtDate = (iso) => new Date(iso.length === 10 ? iso + 'T00:00:00Z' : iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const fmtTime = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });

const STATUS_PILL = {
  settled: 'good', paid: 'good', approved: 'good', active: 'good', resolved: 'good', applied: 'good', matched: 'good',
  pending_settlement: 'info', submitted: 'info', initiated: 'info', validated: 'info', proposed: 'info', open: 'info',
  awaiting_approval: 'warn', pending: 'warn', pending_verification: 'warn', suspended: 'warn',
  failed: 'bad', rejected: 'bad', cancelled: '', archived: '', consumed: '', released: '',
};
const pill = (s, label) => `<span class="pill ${STATUS_PILL[s] ?? ''}"><span class="dot"></span>${esc(label || String(s).replace(/_/g, ' '))}</span>`;
const sevPill = (s) => `<span class="pill ${{ critical: 'bad', high: 'bad', medium: 'warn', low: '' }[s]}">${esc(s)}</span>`;

const CHANGES = {};
const NAV = [
  ['dashboard', '◧', 'Dashboard'], ['vaults', '⬡', 'Vaults'], ['budgets', '◔', 'Budgets'], ['payments', '⇄', 'Payments'],
  ['obligations', '☰', 'Invoices & Suppliers'], ['treasury', '◭', 'Treasury'], ['approvals', '✓', 'Approvals'],
  ['agents', '✦', 'AI Agents'], ['ledger', '▤', 'Ledger & Reconciliation'], ['exceptions', '⚑', 'Exceptions & Audit'], ['settings', '⚙', 'Settings'],
];

// ---------------- boot ----------------
async function boot() {
  const standalone = window.AGAPAY_STANDALONE || !(await fetch('/api/health').then((r) => r.ok).catch(() => false));
  S.cfg = standalone ? { mode: 'demo', demo: true } : (await fetch('/api/config').then((r) => r.json())).result;
  if (S.cfg.mode === 'live') {
    S.client = remoteClient({ live: true, onAuthLost: () => S.live?.showAuth() });
    const live = await import('./live-ui.js');
    if (S.cfg?.agent) { const ag = await import('./agent-ui.js'); S.agentNav = ag.AGENT_NAV; ag.install(liveContext()); }
    S.live = live.install(liveContext());
    if (!(await S.live.ensureSession())) return;
    await S.live.afterLogin();
    setInterval(async () => { if (S.modal || document.visibilityState !== 'visible' || !S.v) return; try { await refresh(); if (S.modal) await refresh(); /* a modal opened mid-refresh: the first result may predate it */ render(); } catch { /* transient */ } }, 5000);
    return;
  }
  S.client = standalone ? localClient() : remoteClient();
  if (S.cfg?.agent) { const ag = await import('./agent-ui.js'); S.agentNav = ag.AGENT_NAV; ag.install(liveContext()); }
  let saved = null; try { saved = JSON.parse(localStorage.getItem('agapay-ui') || 'null'); } catch { /* ignore */ }
  const first = await S.client.me();
  const uid = saved?.user && first.users.find((u) => u.id === saved.user) ? saved.user : first.users[0].id;
  await switchUser(uid, saved?.account);
  S.chat.push({ who: 'ai', text: `Hello ${S.me.user.name.split(' ')[0]}, I'm your Financial Orchestrator. Ask me about your cash, obligations, vaults or forecast. I can also prepare payments, and you confirm every one; the control layer still applies.` });
  render();
}
async function switchUser(uid, preferAcc) {
  S.client.setUser(uid);
  S.me = await S.client.me();
  const accs = S.me.accounts;
  S.accountId = accs.find((a) => a.id === preferAcc)?.id || accs.find((a) => a.ownerType === 'org')?.id || accs[0]?.id;
  await refresh();
}
let refreshSeq = 0;
async function refresh() {
  const seq = ++refreshSeq;
  const me = await S.client.me();
  const v = S.accountId ? await S.client.view(S.accountId) : null;
  // An older request can finish after a newer one (the 5s poll vs. a user action). Never let stale data overwrite fresh data.
  if (seq !== refreshSeq) return;
  S.me = me; S.v = v;
  try { localStorage.setItem('agapay-ui', JSON.stringify({ user: S.me.user.id, account: S.accountId })); } catch { /* ignore */ }
}
async function cmd(command, payload, okMsg) {
  let r;
  try { r = await S.client.command(command, payload); } catch (e) { toast(`Network error: ${e.message}. Nothing was changed. Please try again.`, 'bad'); return null; }
  if (!r || !r.ok) { toast(r?.error?.message || 'Request failed', 'bad'); return null; }
  const res = r.result;
  if (res && res.status === 'rejected') toast(`Rejected: ${res.failureReason}`, 'bad');
  else if (res && res.status === 'awaiting_approval') toast('Sent for approval: the control layer requires sign-off.', 'good');
  else if (res && res.status === 'failed') toast(`Failed: ${res.failureReason}`, 'bad');
  else if (okMsg) toast(typeof okMsg === 'function' ? okMsg(res) : okMsg, 'good');
  try { await refresh(); } catch (e) { toast(`Could not refresh: ${e.message}`, 'bad'); }
  render();
  return res;
}
function toast(msg, kind = '') {
  let box = document.querySelector('.toasts');
  if (!box) { box = document.createElement('div'); box.className = 'toasts'; document.body.appendChild(box); }
  while (box.children.length >= 3) box.firstChild.remove();
  const t = document.createElement('div'); t.className = `toast ${kind}`; t.textContent = msg; box.appendChild(t);
  setTimeout(() => t.remove(), 4800);
}

// ---------------- shell ----------------
function render() {
  if (!S.v) { $root.innerHTML = '<div class="boot">No accounts available for this user.</div>'; return; }
  const pend = S.v.approvals.filter((a) => a.status === 'pending').length;
  const exc = S.v.exceptions.filter((e) => e.status === 'open').length;
  const unread = S.v.notifications.filter((n) => !n.read).length;
  const scroll = document.querySelector('.msgs')?.scrollTop;
  $root.innerHTML = `
  ${S.client.mode === 'standalone' ? '<div class="banner">Demo mode: the full Agapay engine is running in your browser with simulated payment providers and an Arbitrum settlement layer. Data stays on this device.</div>' : ''}
  <div class="shell ${S.chatOpen ? 'chat-open' : ''}">
    <aside class="side">
      <div class="logo"><div class="logo-mark">A</div><div>Agapay<small>by MihasPay</small></div></div>
      ${(S.v.agent && S.agentNav ? S.agentNav : S.cfg?.mode === 'live' ? [NAV[0], ['hedera', 'ℏ', 'Hedera account'], ...NAV.slice(1)] : NAV).map(([id, ico, label]) => `<button class="nav-btn ${S.page === id ? 'active' : ''}" data-act="nav" data-id="${id}"><span class="ico">${ico}</span>${label}${id === 'approvals' && pend ? `<span class="badge">${pend}</span>` : ''}${id === 'exceptions' && exc ? `<span class="badge">${exc}</span>` : ''}</button>`).join('')}
      <div class="side-foot">Every amount has an allocation.<br>Every obligation has a deadline.<br>Every vault has a purpose.</div>
    </aside>
    <div class="main">
      <div class="top">
        <div class="pill-select"><label>Account</label><select data-change="account">${S.me.accounts.map((a) => `<option value="${a.id}" ${a.id === S.accountId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
        ${S.cfg?.mode === 'live' ? `<span class="pill">${esc(S.me.user.name)}</span><button class="btn sm ghost" data-act="logout">Sign out</button>` : `<div class="pill-select"><label>Acting as</label><select data-change="user">${S.me.users.map((u) => `<option value="${u.id}" ${u.id === S.me.user.id ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select></div>`}
        <span class="pill brand">${esc(S.v.role)}</span>
        ${S.v.verified ? '<span class="pill good">✓ KYC/KYB verified</span>' : '<span class="pill warn">Verification pending</span>'}
        <div class="grow"></div>
        ${S.cfg?.demo !== false ? `<div class="clock" title="Simulated date. Advance time to run schedules, settlements and agents."><span class="muted small">Today</span> <b>${fmtDate(S.v.today)}</b>
          <button class="btn sm" data-act="tick" data-days="1">+1 day</button><button class="btn sm" data-act="tick" data-days="7">+7</button><button class="btn sm" data-act="tick" data-days="30">+30</button></div>
        <button class="btn sm" data-act="settle" title="Simulate provider and blockchain confirmations">⟳ Confirm settlements</button>` : `<span class="pill ${S.v.settlement === 'chain' ? 'info' : 'warn'}">${S.v.settlement === 'chain' ? `⛓ ${esc(S.cfg.network || 'on-chain')}` : 'Sandbox settlement'}</span>`}
        <button class="icon-btn" data-act="drawer" title="Notifications" aria-label="Notifications${unread ? `, ${unread} unread` : ''}">🔔${unread ? `<span class="n">${unread}</span>` : ''}</button>
        <button class="btn ${S.chatOpen ? '' : 'primary'} sm" data-act="chat">✦ ${S.chatOpen ? 'Hide' : 'Ask'} AI</button>
        ${S.drawer ? drawer() : ''}
      </div>
      <div class="content">${(S.v.agent && PAGES[`ag_${S.page}`] ? PAGES[`ag_${S.page}`] : PAGES[S.page] || PAGES.dashboard)()}</div>
    </div>
    ${S.chatOpen ? chatPanel() : ''}
  </div>
  ${S.modal ? modalHtml() : ''}`;
  mountCharts();
  const m = document.querySelector('.msgs'); if (m) m.scrollTop = scroll ?? m.scrollHeight;
  if (S.scrollChat && m) { m.scrollTop = m.scrollHeight; S.scrollChat = false; }
}

function drawer() {
  const ns = S.v.notifications;
  return `<div class="drawer"><div class="card-h" style="padding-top:6px"><h2 class="grow">Notifications</h2><button class="btn sm ghost" data-act="markRead">Mark all read</button></div>
  <div class="list">${ns.length ? ns.map((n) => `<div class="li"><span class="pill ${{ success: 'good', warning: 'warn', danger: 'bad', info: 'info' }[n.kind]}">${n.read ? '' : '●'} ${esc(n.kind)}</span><div class="grow"><div class="t">${esc(n.title)}</div><div class="d">${esc(n.body)}</div><div class="muted small">${fmtTime(n.at)}</div></div></div>`).join('') : '<div class="empty">No notifications</div>'}</div></div>`;
}

// ---------------- chart ----------------
const CHARTS = {};
function lineChart(id, points, asset, { buffer = 0 } = {}) {
  CHARTS[id] = { points, asset };
  const W = 520; const H = 200; const pl = 58; const pr = 12; const pt = 12; const pb = 26;
  const vals = points.map((p) => p.balance);
  let min = Math.min(0, ...vals, buffer); let max = Math.max(...vals, buffer, 1);
  const pad = (max - min) * 0.08; max += pad; if (min < 0) min -= pad;
  const x = (i) => pl + (i * (W - pl - pr)) / Math.max(1, points.length - 1);
  const y = (v) => pt + (H - pt - pb) * (1 - (v - min) / (max - min || 1));
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.balance).toFixed(1)}`).join('');
  const area = `${path}L${x(points.length - 1)},${y(Math.max(min, 0))}L${x(0)},${y(Math.max(min, 0))}Z`;
  const ticks = 4; const grid = [];
  for (let i = 0; i <= ticks; i++) { const v = min + ((max - min) * i) / ticks; grid.push(`<line x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}" stroke="#e8ebe3"/><text x="${pl - 8}" y="${y(v) + 4}" text-anchor="end" font-size="11.5" fill="#7b8a83">${esc(compact(v, asset))}</text>`); }
  const xl = [0, Math.floor(points.length / 2), points.length - 1].map((i) => `<text x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'}" font-size="11.5" fill="#7b8a83">${fmtDate(points[i].date).slice(0, 6)}</text>`);
  const evs = points.map((p, i) => p.events.length ? `<circle cx="${x(i)}" cy="${y(p.balance)}" r="4" fill="#fff" stroke="#0b5d45" stroke-width="2"/>` : '').join('');
  return `<div class="chart" data-chart="${id}"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="30-day projected operating balance">
    ${grid.join('')}
    ${min < 0 ? `<rect x="${pl}" y="${y(0)}" width="${W - pl - pr}" height="${y(min) - y(0)}" fill="#fdecea" opacity=".7"/>` : ''}
    ${buffer ? `<line x1="${pl}" x2="${W - pr}" y1="${y(buffer)}" y2="${y(buffer)}" stroke="#b8862b" stroke-dasharray="4 4"/><text x="${W - pr}" y="${y(buffer) - 5}" text-anchor="end" font-size="11.5" fill="#9a6a12">buffer</text>` : ''}
    <path d="${area}" fill="#0e7a5a" opacity=".07"/><path d="${path}" fill="none" stroke="#0b5d45" stroke-width="2" stroke-linejoin="round"/>${evs}${xl.join('')}
    <line class="xh" x1="0" x2="0" y1="${pt}" y2="${H - pb}" stroke="#14211c" stroke-opacity=".25" style="display:none"/><circle class="xd" r="5" fill="#0b5d45" stroke="#fff" stroke-width="2" style="display:none"/>
    <rect class="hit" x="${pl}" y="0" width="${W - pl - pr}" height="${H}" fill="transparent"/></svg><div class="tip"></div></div>`;
}
function compact(units, asset) {
  const v = Number(fromUnits(Math.round(units), asset)); const a = Math.abs(v); const s = ASSETS[asset].symbol;
  const t = a >= 1e9 ? (v / 1e9).toFixed(1) + 'B' : a >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : a >= 1e3 ? (v / 1e3).toFixed(0) + 'k' : v.toFixed(0);
  return (s || '') + t + (s ? '' : ' ' + asset);
}
function mountCharts() {
  document.querySelectorAll('.chart[data-chart]').forEach((el) => {
    const { points, asset } = CHARTS[el.dataset.chart] || {}; if (!points) return;
    const svg = el.querySelector('svg'); const tip = el.querySelector('.tip'); const xh = svg.querySelector('.xh'); const xd = svg.querySelector('.xd');
    const vb = svg.viewBox.baseVal; const pl = 58; const pr = 12;
    const ys = points.map((p) => p.balance); const pts = [...svg.querySelectorAll('path')][1];
    svg.querySelector('.hit').addEventListener('mousemove', (e) => {
      const r = svg.getBoundingClientRect(); const sx = ((e.clientX - r.left) / r.width) * vb.width;
      const i = Math.max(0, Math.min(points.length - 1, Math.round(((sx - pl) / (vb.width - pl - pr)) * (points.length - 1))));
      const px = pl + (i * (vb.width - pl - pr)) / Math.max(1, points.length - 1);
      const seg = pts.getAttribute('d').split(/[ML]/).filter(Boolean)[i].split(','); const py = Number(seg[1]);
      xh.setAttribute('x1', px); xh.setAttribute('x2', px); xh.style.display = ''; xd.setAttribute('cx', px); xd.setAttribute('cy', py); xd.style.display = '';
      const p = points[i];
      tip.innerHTML = `<b>${esc(format(p.balance, asset))}</b><small>${fmtDate(p.date)}</small>${p.events.map((ev) => `<small>${esc(ev)}</small>`).join('')}`;
      tip.style.left = `${(px / vb.width) * 100}%`; tip.style.top = `${(py / vb.height) * r.height}px`; tip.style.opacity = 1;
    });
    svg.querySelector('.hit').addEventListener('mouseleave', () => { tip.style.opacity = 0; xh.style.display = 'none'; xd.style.display = 'none'; });
    void ys;
  });
}

// ---------------- pages ----------------
const PAGES = {};
const header = (title, sub, actions = '') => `<div class="page-h"><div class="page-h-t"><h1>${title}</h1><p class="sub" style="margin:0">${sub}</p></div>${actions ? `<div class="page-h-a">${actions}</div>` : ''}</div>`;

PAGES.dashboard = () => {
  const b = S.v.balances.find((x) => x.asset === base()) || S.v.balances[0];
  const a = b.asset;
  const upcoming = S.v.obligations.filter((o) => o.status === 'open').sort((x, y) => x.dueDate.localeCompare(y.dueDate));
  const up30 = upcoming.filter((o) => o.daysToDue <= 30);
  const pendingTx = S.v.transactions.filter((t) => ['pending_settlement', 'submitted', 'awaiting_approval'].includes(t.status));
  const apprs = S.v.approvals.filter((x) => x.status === 'pending');
  const run = S.v.allocationRuns.find((r) => r.asset === a);
  const bud = S.v.budgets.find((x) => x.status === 'approved' && x.asset === a);
  const fc = b.forecast;
  const others = S.v.balances.filter((x) => x.asset !== a);
  const seg = (v, c) => (b.operating + b.vaultTotal) ? `<i style="width:${(v / (b.operating + b.vaultTotal)) * 100}%;background:${c}"></i>` : '';
  return `${header(`Good day, ${esc(S.me.user.name.split(' ')[0])}`, `${esc(S.v.org ? S.v.org.name + ' · ' + S.v.org.segment : 'Personal finances')} · overview in ${a}`,
    `${can('deposit') ? '<button class="btn" data-act="modal" data-m="deposit">+ Add funds</button>' : ''}${can('pay') ? '<button class="btn primary" data-act="modal" data-m="pay">Send payment</button>' : ''}`)}
  <div class="grid g4">
    <div class="card stat hero"><div class="label">Total financial position</div><div class="value">${fm(b.total, a)}</div><div class="hint">${S.v.settlement === 'chain' && S.v.fx?.['USDC/NGN'] ? `≈ ${fm(Math.floor(b.total * Number(S.v.fx['USDC/NGN'].rate) / 1e4), 'NGN')} at ₦${esc(Number(S.v.fx['USDC/NGN'].rate).toLocaleString())}/USDC` : others.map((o) => `${fm(o.total, o.asset)}`).join(' · ') || 'operating + vaults'}</div></div>
    <div class="card stat"><div class="label">Available operating funds</div><div class="value">${fm(b.free, a)}</div><div class="hint">after ${fm(b.earmarked, a)} reserved${b.holds ? ` · ${fm(b.holds, a)} in flight` : ''}</div></div>
    <div class="card stat"><div class="label">Protected in vaults</div><div class="value">${fm(b.vaultTotal, a)}</div><div class="hint">${fm(b.vaultLocked, a)} locked by vault rules</div></div>
    <div class="card stat"><div class="label">Obligations · next 30 days</div><div class="value">${fm(up30.reduce((s, o) => s + o.outstanding, 0), a)}</div><div class="hint">${up30.length} due · ${up30.filter((o) => o.shortfall).length ? `<span style="color:var(--bad)">${up30.filter((o) => o.shortfall).length} under-funded</span>` : 'all reserved'}</div></div>
  </div>
  <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Where your ${a} sits</h2><span class="muted small">Allocation is not a transfer: reserved funds stay in operating, vault funds have moved</span></div>
    <div class="split">${seg(Math.max(0, b.free), '#0e7a5a')}${seg(b.earmarked, '#b8862b')}${seg(b.holds, '#275d9c')}${seg(b.vaultTotal, '#063b2c')}</div>
    <div class="legend"><span><i style="background:#0e7a5a"></i>Free ${fm(Math.max(0, b.free), a)}</span><span><i style="background:#b8862b"></i>Reserved for obligations & budgets ${fm(b.earmarked, a)}</span><span><i style="background:#275d9c"></i>Payments in flight ${fm(b.holds, a)}</span><span><i style="background:#063b2c"></i>Vaults ${fm(b.vaultTotal, a)}</span>${b.pendingIn ? `<span>⏳ Incoming, awaiting settlement ${fm(b.pendingIn, a)}</span>` : ''}</div>
  </div>
  <div class="grid g-main" style="margin-top:16px">
    <div class="grid" style="align-content:start">
      <div class="card"><div class="card-h"><h2 class="grow">30-day cash-flow forecast</h2>${fc.firstShortfall ? `<span class="pill bad">Shortfall ${fmtDate(fc.firstShortfall.date)}</span>` : '<span class="pill good">No shortfall</span>'}<button class="btn sm ghost" data-act="nav" data-id="treasury">Treasury →</button></div>
        ${lineChart('dash', fc.points, a, { buffer: S.v.account.settings.minOperatingBuffer[a] })}
        <div class="muted small" style="margin-top:6px">Projected operating balance after scheduled obligations and vault auto-funding. Lowest point ${fm(fc.min, a)}.</div></div>
      <div class="card"><div class="card-h"><h2 class="grow">Upcoming obligations</h2><button class="btn sm ghost" data-act="nav" data-id="obligations">All →</button></div>
        ${obligationTable(upcoming.slice(0, 6))}</div>
    </div>
    <div class="grid" style="align-content:start">
      <div class="card"><div class="card-h"><h2 class="grow">Approval requests</h2><span class="pill ${apprs.length ? 'warn' : ''}">${apprs.length}</span></div>
        <div class="list">${apprs.length ? apprs.slice(0, 4).map(approvalItem).join('') : '<div class="empty">Nothing waiting for approval</div>'}</div></div>
      <div class="card"><div class="card-h"><h2 class="grow">Treasury recommendations</h2><span class="muted small">Treasury Agent</span></div>
        <div class="list">${S.v.recommendations.length ? S.v.recommendations.map(recItem).join('') : '<div class="empty">No recommendations right now</div>'}</div></div>
      <div class="card"><div class="card-h"><h2 class="grow">Pending transactions</h2></div>
        <div class="list">${pendingTx.length ? pendingTx.slice(0, 5).map(txItem).join('') : '<div class="empty">No pending transactions</div>'}</div></div>
      ${bud ? `<div class="card"><div class="card-h"><h2 class="grow">Budget performance</h2><button class="btn sm ghost" data-act="nav" data-id="budgets">Budgets →</button></div>${budgetBars(bud, 4)}</div>` : ''}
      ${run ? `<div class="card"><div class="card-h"><h2 class="grow">Last allocation run</h2><span class="muted small">${fmtTime(run.at)}</span></div>${allocRun(run)}</div>` : ''}
    </div>
  </div>`;
};

const obligationTable = (rows, actions = false) => rows.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Obligation</th><th>Due</th><th class="r">Outstanding</th><th class="r">Reserved</th><th>Status</th>${actions ? '<th></th>' : ''}</tr></thead><tbody>
  ${rows.map((o) => `<tr><td><div style="font-weight:600">${esc(o.name)}${o.critical ? ' <span class="pill warn">critical</span>' : ''}</div><div class="muted small">${esc(o.category)}${o.recipientId ? ' · ' + esc(rcpName(o.recipientId)) : ''}</div></td>
  <td><div>${fmtDate(o.dueDate)}</div><div class="small ${o.overdue ? '' : 'muted'}" style="${o.overdue ? 'color:var(--bad);font-weight:600' : ''}">${o.status !== 'open' ? '' : o.overdue ? `${-o.daysToDue}d overdue` : o.daysToDue === 0 ? 'today' : `in ${o.daysToDue}d`}</div></td>
  <td class="r">${fm(o.outstanding, o.asset)}</td><td class="r">${fm(o.reserved, o.asset)}${o.shortfall && o.status === 'open' ? `<div class="small" style="color:var(--bad)">−${fm(o.shortfall, o.asset)} short</div>` : ''}</td>
  <td>${o.status === 'paid' ? pill('paid') : o.shortfall ? pill('pending', 'under-funded') : pill('active', 'reserved')}</td>
  ${actions ? `<td class="r">${o.status === 'open' && o.recipientId && can('pay') ? `<button class="btn sm" data-act="payObl" data-id="${o.id}">Pay</button>` : ''}</td>` : ''}</tr>`).join('')}</tbody></table></div>` : '<div class="empty">No obligations</div>';

const approvalItem = (ap) => `<div class="li"><div class="grow"><div class="t">${esc(ap.summary)}</div><div class="d">${ap.reasons.map(esc).join(' · ')}</div><div class="muted small">Requested by ${esc(userName(ap.requestedBy))} · ${fmtTime(ap.createdAt)}</div></div>
  ${can('approve') ? `<div style="display:flex;gap:6px"><button class="btn sm primary" data-act="approve" data-id="${ap.id}">Approve</button><button class="btn sm danger" data-act="reject" data-id="${ap.id}">Reject</button></div>` : '<span class="pill">needs approver</span>'}</div>`;
const recItem = (r) => `<div class="li"><div class="grow"><div class="t">${esc(r.title)}</div><div class="d">${esc(r.body)}</div></div>${r.action ? `<div style="display:flex;flex-direction:column;gap:6px"><button class="btn sm primary" data-act="applyRec" data-id="${r.id}">Apply</button><button class="btn sm ghost" data-act="dismissRec" data-id="${r.id}">Dismiss</button></div>` : ''}</div>`;
const txItem = (t) => `<div class="li click" data-act="txn" data-id="${t.id}" style="cursor:pointer"><div class="grow"><div class="t">${esc(t.label)}</div><div class="d">${esc(t.memo || t.type)}</div></div>${pill(t.status)}</div>`;
const budgetBars = (b, limit = 99) => `<div class="list">${b.variance.filter((c) => c.kind !== 'obligation').slice(0, limit).map((c) => `<div class="li" style="flex-direction:column;gap:6px"><div style="display:flex;width:100%"><span class="grow" style="font-weight:600">${esc(c.name)}</span><span class="small num">${fm(c.spent, b.asset)} / ${fm(c.planned, b.asset)}</span></div><div class="bar ${c.overspent ? 'over' : ''}" style="width:100%"><i style="width:${c.planned ? Math.min(100, (c.spent / c.planned) * 100) : 0}%"></i></div></div>`).join('')}</div>`;
const allocRun = (r) => `<div class="small muted" style="margin-bottom:8px">Trigger: ${esc(r.trigger.kind.replace(/_/g, ' '))}${r.trigger.amount ? ' · ' + fm(r.trigger.amount, r.asset) : ''}</div>
  <div class="list">${r.steps.map((s) => `<div class="li"><span class="pill brand">P${s.priority}</span><div class="grow"><div class="t">${esc(s.label)}</div><div class="d">${s.kind === 'vault' ? 'Transferred to vault' : 'Reserved (allocation)'}</div></div><b class="num">${fm(s.amount, r.asset)}</b></div>`).join('') || '<div class="empty">Nothing new to allocate</div>'}
  ${r.shortfalls.map((s) => `<div class="li"><span class="pill bad">P${s.priority}</span><div class="grow"><div class="t">${esc(s.label)}</div><div class="d">Shortfall recorded</div></div><b class="num" style="color:var(--bad)">−${fm(s.shortfall, r.asset)}</b></div>`).join('')}
  <div class="li"><span class="pill">P5</span><div class="grow"><div class="t">Operating liquidity kept</div></div><b class="num">${fm(r.operatingKept, r.asset)}</b></div>
  <div class="li"><span class="pill">P6</span><div class="grow"><div class="t">Eligible surplus</div><div class="d">Recommended by the Treasury Agent</div></div><b class="num">${fm(r.surplus, r.asset)}</b></div></div>`;

PAGES.vaults = () => `${header('Vaults', 'Protected allocations with a purpose and a release condition. No withdrawal before release, and no AI or administrator override.', can('vault.manage') ? '<button class="btn primary" data-act="modal" data-m="vault">+ Create vault</button>' : '')}
  <div class="grid g-auto">${S.v.vaults.map(vaultCard).join('') || '<div class="card empty">No vaults yet</div>'}</div>
  <div class="card" style="margin-top:16px"><h3>Golden vault rules</h3><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Unlock condition</th><th>Release rule</th></tr></thead><tbody>
  <tr><td>Date only</td><td>Release eligibility begins on the target date</td></tr><tr><td>Amount only</td><td>Release eligibility begins when the target amount is reached</td></tr><tr><td>Both</td><td>Release eligibility begins only when both conditions are met</td></tr></tbody></table></div>
  <p class="muted small" style="margin:12px 0 0">Deposits above the target are held outside the protected allocation and can be reallocated. Once a vault is fully funded, its target and unlock conditions become immutable.</p></div>`;
const unlockText = (v) => v.unlock === 'date' ? `on ${fmtDate(v.targetDate)}` : v.unlock === 'amount' ? 'when target is reached' : `on ${fmtDate(v.targetDate)} and at target`;
const vaultCard = (v) => `<div class="card vault">
  <div class="card-h" style="margin:0"><div class="grow"><h2>${esc(v.name)}</h2><div class="muted small">${esc(v.purpose || '')}</div></div>${v.status !== 'active' ? pill(v.status) : v.unlocked ? '<span class="pill good">🔓 Release eligible</span>' : '<span class="pill brand">🔒 Locked</span>'}</div>
  <div><span class="amt">${fm(v.balance, v.asset)}</span> <span class="muted">/ ${fm(v.target, v.asset)}</span></div>
  <div class="bar"><i style="width:${v.progressBps / 100}%"></i></div>
  <div class="kv"><div><small>Locked</small><b>${fm(v.locked, v.asset)}</b></div><div><small>Releasable</small><b>${fm(v.available, v.asset)}</b></div><div><small>Pending</small><b>${fm(v.pending, v.asset)}</b></div></div>
  <div class="lock">⏱ Unlocks ${unlockText(v)}${v.immutable ? ' · <span class="pill">rules locked in</span>' : ''}</div>
  <div class="small muted">${v.funding.method === 'auto' ? `Auto-funds ${fm(v.funding.amount, v.asset)} ${v.funding.frequency} · next ${fmtDate(v.funding.nextRunAt)}` : 'Manual funding'}${v.fundFromDeposits?.enabled ? ` · ${v.fundFromDeposits.bps / 100}% of each deposit` : ''}${v.payout?.mode !== 'none' ? ` · payout: ${v.payout.mode === 'self' ? 'to operating' : esc(rcpName(v.payout.recipientId))}` : ''}</div>
  <div style="display:flex;gap:6px;flex-wrap:wrap">${can('deposit') ? `<button class="btn sm primary" data-act="fundVault" data-id="${v.id}">Fund</button>` : ''}${can('withdraw') ? `<button class="btn sm" data-act="withdrawVault" data-id="${v.id}">Withdraw</button>` : ''}${can('vault.manage') ? `<button class="btn sm" data-act="editVault" data-id="${v.id}">Edit rules</button>` : ''}<button class="btn sm ghost" data-act="lendCheck" data-id="${v.id}">Lending check</button></div>
</div>`;

PAGES.budgets = () => {
  const bs = [...S.v.budgets].reverse();
  return `${header('Budgets & allocation', 'Create your own budget, or ask the Budget Agent to propose one, then approve it. Incoming money is allocated by priority: due obligations, upcoming obligations, budget commitments, vault targets, operating liquidity, then surplus.',
    `${can('budget.manage') ? '<button class="btn" data-act="runAlloc">Run allocation now</button><button class="btn primary" data-act="modal" data-m="newBudget">+ New budget</button><button class="btn" data-act="propose">✦ Ask Budget Agent to propose</button>' : ''}`)}
  <div class="grid g-main"><div class="grid" style="align-content:start">${bs.map((b) => `<div class="card"><div class="card-h"><div class="grow"><h2>${esc(b.name)}</h2><div class="muted small">${fm(b.amount, b.asset)} · proposed by ${esc(userName(b.proposedBy))}${b.approvedBy ? ` · approved by ${esc(userName(b.approvedBy))}` : ''}</div></div>${pill(b.status)}${b.status === 'proposed' && can('approve') ? `<button class="btn sm primary" data-act="approveBudget" data-id="${b.id}">Approve</button>` : ''}</div>
    ${b.rationale ? `<div class="callout" style="margin-bottom:12px">✦ ${esc(b.rationale)}</div>` : ''}
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Category</th><th>Kind</th><th class="r">Priority</th><th class="r">Planned</th><th class="r">Spent</th><th class="r">Remaining</th></tr></thead><tbody>
    ${b.variance.map((c) => `<tr><td style="font-weight:600">${esc(c.name)}</td><td><span class="pill">${esc(c.kind)}</span></td><td class="r">${c.priority}</td><td class="r">${fm(c.planned, b.asset)}</td><td class="r">${fm(c.spent, b.asset)}</td><td class="r" style="${c.overspent ? 'color:var(--bad)' : ''}">${fm(c.remaining, b.asset)}</td></tr>`).join('')}</tbody></table></div></div>`).join('') || '<div class="card empty">No budgets yet. Create one with + New budget.</div>'}</div>
  <div class="grid" style="align-content:start"><div class="card"><div class="card-h"><h2 class="grow">Active allocations</h2><span class="muted small">reserved, not moved</span></div>
    <div class="list">${S.v.allocations.filter((a) => a.status === 'active' && a.amount - a.consumed > 0).map((a) => `<div class="li"><span class="pill ${a.kind === 'obligation' ? 'warn' : 'info'}">${esc(a.kind)}</span><div class="grow"><div class="t">${esc(a.label)}</div></div><b class="num">${fm(a.amount - a.consumed, a.asset)}</b>${can('budget.manage') ? `<button class="btn sm ghost" title="Release this allocation back to free funds" data-act="release" data-id="${a.id}">✕</button>` : ''}</div>`).join('') || '<div class="empty">None</div>'}</div></div>
    <div class="card"><div class="card-h"><h2 class="grow">Allocation history</h2></div>${S.v.allocationRuns.slice(0, 4).map((r) => `<div style="margin-bottom:14px"><div class="small" style="font-weight:600">${fmtTime(r.at)} · ${esc(r.asset)}</div>${allocRun(r)}</div>`).join('') || '<div class="empty">No runs</div>'}</div></div></div>`;
};

PAGES.payments = () => {
  const f = S.txnFilter;
  const tx = S.v.transactions.filter((t) => f === 'all' || (f === 'pending' ? ['pending_settlement', 'submitted', 'awaiting_approval'].includes(t.status) : f === 'problems' ? ['failed', 'rejected'].includes(t.status) : t.status === f));
  return `${header('Payments & transactions', 'Every transaction follows the same path: validation, then authorisation, execution, settlement verification, ledger posting and reconciliation.',
    `${can('deposit') ? '<button class="btn" data-act="modal" data-m="deposit">+ Add funds</button>' : ''}${can('deposit') ? '<button class="btn" data-act="modal" data-m="transfer">Transfer</button>' : ''}${can('pay') ? '<button class="btn primary" data-act="modal" data-m="pay">Send payment</button>' : ''}`)}
  <div class="card"><div class="card-h"><div class="seg">${[['all', 'All'], ['pending', 'In progress'], ['settled', 'Settled'], ['problems', 'Failed / rejected']].map(([k, l]) => `<button class="${f === k ? 'on' : ''}" data-act="filter" data-id="${k}">${l}</button>`).join('')}</div><div class="grow"></div><span class="muted small">${tx.length} transactions</span></div>
  <div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Date</th><th>Type</th><th>Movement</th><th>Initiated by</th><th class="r">Amount</th><th>Status</th></tr></thead><tbody>
  ${tx.map((t) => `<tr class="click" data-act="txn" data-id="${t.id}"><td class="mono">${t.id}</td><td>${fmtTime(t.createdAt)}</td><td>${esc(t.type.replace('_', ' '))}${t.network ? ' <span class="pill info">Arbitrum</span>' : ''}</td><td><div>${esc(t.label.split(' · ')[1] || '')}</div><div class="muted small">${esc(t.memo)}</div></td><td>${esc(userName(t.initiator))}</td><td class="r" style="font-weight:600">${fm(t.amount, t.asset)}</td><td>${pill(t.status)}${t.failureReason && ['failed', 'rejected'].includes(t.status) ? `<div class="small" style="color:var(--bad);max-width:260px">${esc(t.failureReason)}</div>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No transactions</td></tr>'}</tbody></table></div></div>`;
};

PAGES.obligations = () => `${header('Invoices, suppliers & obligations', 'Record obligations with deadlines. Agapay reserves funds by priority, and the Payment Agent pays fully reserved ones within its mandate.',
  `${can('recipient.manage') ? '<button class="btn" data-act="modal" data-m="recipient">+ Add supplier / recipient</button>' : ''}${can('obligation.manage') ? '<button class="btn primary" data-act="modal" data-m="obligation">+ Record obligation</button>' : ''}`)}
  <div class="card"><div class="card-h"><h2 class="grow">Obligations & payables</h2></div>${obligationTable([...S.v.obligations].sort((a, b) => (a.status === 'paid') - (b.status === 'paid') || a.dueDate.localeCompare(b.dueDate)), true)}</div>
  <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Suppliers & recipients</h2><span class="muted small">Validated by name enquiry and sanctions screening</span></div>
  <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Name</th><th>Type</th><th>Details</th><th>Status</th><th></th></tr></thead><tbody>
  ${S.v.recipients.map((r) => `<tr><td style="font-weight:600">${esc(r.name)}</td><td>${esc(r.kind)}</td><td class="mono">${r.network ? `${esc(r.network)} · ${esc(r.address.slice(0, 10))}…${esc(r.address.slice(-6))}` : `${esc(r.bank)} · ${esc(r.accountNumber)}`}</td><td>${r.sanctioned ? pill('rejected', 'blocked (sanctions)') : r.verified ? pill('active', 'verified') : pill('pending')}</td><td class="r">${can('pay') && !r.sanctioned ? `<button class="btn sm" data-act="payTo" data-id="${r.id}">Pay</button>` : ''}</td></tr>`).join('')}</tbody></table></div>
  <p class="muted small" style="margin:12px 0 0">Demo provider behaviour: account numbers ending <span class="mono">0000</span> fail permanently (invalid beneficiary), and those ending <span class="mono">9999</span> time out once and then succeed on retry.</p></div>`;

PAGES.treasury = () => `${header('Treasury', 'The Treasury Agent watches liquidity, forecasts cash needs and recommends what to do with surplus. It recommends only; you apply.', can('agent.run') ? '<button class="btn" data-act="runAgents">✦ Refresh analysis</button>' : '')}
  <div class="grid g-main"><div class="grid" style="align-content:start">${S.v.balances.map((b) => `<div class="card"><div class="card-h"><h2 class="grow">${b.asset} · 30-day forecast</h2>${b.forecast.firstShortfall ? `<span class="pill bad">Shortfall ${fmtDate(b.forecast.firstShortfall.date)}</span>` : '<span class="pill good">Healthy</span>'}</div>
    ${lineChart('tr-' + b.asset, b.forecast.points, b.asset, { buffer: S.v.account.settings.minOperatingBuffer[b.asset] })}
    <div class="grid g3" style="margin-top:12px"><div class="stat"><div class="label">Operating</div><div class="value" style="font-size:18px">${fm(b.operating, b.asset)}</div></div><div class="stat"><div class="label">Free</div><div class="value" style="font-size:18px">${fm(b.free, b.asset)}</div></div><div class="stat"><div class="label">Lowest projected</div><div class="value" style="font-size:18px">${fm(b.forecast.min, b.asset)}</div></div></div>
    <details style="margin-top:10px"><summary class="small" style="cursor:pointer;font-weight:600">Forecast table</summary><div class="tbl-wrap" style="margin-top:8px"><table class="tbl"><thead><tr><th>Date</th><th class="r">Projected balance</th><th>Movements</th></tr></thead><tbody>${b.forecast.points.filter((p, i) => p.events.length || i === 0).map((p) => `<tr><td>${fmtDate(p.date)}</td><td class="r">${fm(p.balance, b.asset)}</td><td class="small">${p.events.map(esc).join('<br>')}</td></tr>`).join('')}</tbody></table></div></details></div>`).join('')}</div>
  <div class="grid" style="align-content:start"><div class="card"><div class="card-h"><h2 class="grow">What-if scenario</h2></div>
    <form class="form" data-form="scenario"><div class="row"><label class="field"><span>Amount (${esc(S.v.balances[0].asset)}; negative = outflow)</span><input name="amount" required placeholder="-2500000"></label><label class="field"><span>On</span><input type="date" name="date" required value="${S.v.today}"></label></div>
    <label class="field"><span>Label</span><input name="label" placeholder="New delivery van"></label><button class="btn">Simulate</button></form>
    ${S.scn ? `<div class="callout ${S.scn.sim.firstShortfall ? 'bad' : ''}" style="margin-top:10px">Lowest projected balance goes from ${fm(S.scn.base.min, S.scn.asset)} to <b>${fm(S.scn.sim.min, S.scn.asset)}</b>. ${S.scn.sim.firstShortfall ? `Shortfall on ${fmtDate(S.scn.sim.firstShortfall.date)}.` : 'No shortfall in 30 days.'}</div>${lineChart('scn', S.scn.sim.points, S.scn.asset)}` : ''}</div>
  <div class="card"><div class="card-h"><h2 class="grow">Recommendations</h2></div><div class="list">${S.v.recommendations.map(recItem).join('') || '<div class="empty">No recommendations</div>'}</div></div>
  <div class="card"><div class="card-h"><h2 class="grow">Lending & yield</h2><span class="pill">Phase 3</span></div><p class="small" style="margin:0 0 10px">Vault-backed borrowing is capped at 80% of eligible vault value, counting principal, interest and fees together. Repayment must fall before both vault target dates. Eligibility never authorises seizing or liquidating a protected vault.</p>
  <div class="list">${S.v.vaults.filter((v) => v.balance > 0).map((v) => `<div class="li"><div class="grow"><div class="t">${esc(v.name)}</div><div class="d">Up to ${fm(Math.floor(v.balance * 0.8), v.asset)} total commitment, repaid before ${fmtDate(v.targetDate)}</div></div><button class="btn sm" data-act="lendCheck" data-id="${v.id}">Check</button></div>`).join('') || '<div class="empty">No funded vaults</div>'}</div></div></div></div>`;

PAGES.approvals = () => {
  const p = S.v.approvals.filter((a) => a.status === 'pending'); const h = S.v.approvals.filter((a) => a.status !== 'pending');
  return `${header('Approvals', 'Operations that exceed thresholds, come from maker-checker roles or fall outside an agent mandate wait here for a human approver. Agents can never approve.')}
  <div class="card"><div class="card-h"><h2 class="grow">Pending</h2><span class="pill ${p.length ? 'warn' : ''}">${p.length}</span></div><div class="list">${p.map(approvalItem).join('') || '<div class="empty">Nothing pending</div>'}</div></div>
  <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">History</h2></div><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Request</th><th>Reasons</th><th>Requested by</th><th>Decision</th><th>By</th></tr></thead><tbody>
  ${h.map((a) => `<tr><td>${esc(a.summary)}</td><td class="small">${a.reasons.map(esc).join('<br>')}</td><td>${esc(userName(a.requestedBy))}</td><td>${pill(a.status)}</td><td>${esc(userName(a.decidedBy || ''))}<div class="muted small">${a.decidedAt ? fmtTime(a.decidedAt) : ''}</div></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No history</td></tr>'}</tbody></table></div></div>`;
};

const AUTONOMY = { 1: 'Observe', 2: 'Recommend', 3: 'Execute within mandate', 4: 'Restricted: explicit authorisation' };
PAGES.agents = () => `${header('AI agents', 'Agents act only through approved workflows and the Financial Control Layer. They hold no private keys, cannot change their own authority, and are suspended automatically after repeated failures.', can('agent.run') ? '<button class="btn primary" data-act="runAgents">✦ Run all agents now</button>' : '')}
  <div class="grid g-auto">${S.v.agents.map((a) => `<div class="card"><div class="card-h" style="margin-bottom:6px"><h2 class="grow">${esc(a.name)}</h2>${a.mandate ? pill(a.mandate.status) : '<span class="pill">no mandate</span>'}</div>
    <div class="muted small" style="margin-bottom:10px">${esc(a.role)}</div>
    ${a.mandate ? `<div class="small"><b>Autonomy ${a.mandate.autonomy}</b> · ${AUTONOMY[a.mandate.autonomy]}</div>
      ${a.mandate.actions.length ? `<div class="small muted">Actions: ${a.mandate.actions.map(esc).join(', ')}</div>` : ''}
      ${Object.keys(a.mandate.maxPerTxn).length ? `<div class="small muted">Caps: ${Object.entries(a.mandate.maxPerTxn).map(([k, v]) => `${fm(v, k)}/txn, ${fm(a.mandate.dailyCap[k] || 0, k)}/day`).join(' · ')}</div>` : ''}
      ${a.mandate.expiresAt ? `<div class="small muted">Expires ${fmtDate(a.mandate.expiresAt)}</div>` : ''}` : '<div class="small muted">Observe-only by default.</div>'}
    ${a.lastLog ? `<div class="callout" style="margin-top:10px;padding:7px 10px">${esc(a.lastLog.summary)}<div class="muted small">${fmtTime(a.lastLog.at)}</div></div>` : ''}
    ${S.v.role === 'owner' && a.id !== 'agent_orchestrator' ? `<button class="btn sm" style="margin-top:10px" data-act="mandate" data-id="${a.id}">${a.mandate ? 'Edit mandate' : 'Grant mandate'}</button>` : ''}</div>`).join('')}</div>
  <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Agent execution log</h2><span class="muted small">durable task state · deduplicated · auditable</span></div>
  <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Time</th><th>Agent</th><th>Trigger</th><th>Summary</th><th>Status</th></tr></thead><tbody>
  ${S.v.agentLogs.map((l) => `<tr><td class="small">${fmtTime(l.at)}</td><td>${esc(S.v.agents.find((a) => a.id === l.agentId)?.name)}</td><td><span class="pill">${esc(l.trigger)}</span></td><td>${esc(l.summary)}${l.actions?.length && l.agentId === 'agent_payment' ? `<div class="muted small">${l.actions.map((x) => esc(`${x.obligation}: ${x.result}${x.reason ? ' (' + x.reason + ')' : ''}`)).join('<br>')}</div>` : ''}</td><td>${pill(l.status === 'ok' ? 'active' : l.status === 'skipped' ? 'cancelled' : 'pending', l.status)}</td></tr>`).join('')}</tbody></table></div></div>`;

PAGES.ledger = () => {
  const tb = S.v.trialBalance;
  return `${header('Ledger & reconciliation', 'The double-entry ledger is the internal source of truth. Bank and blockchain records are settlement evidence, matched by the Bookkeeping Agent.', `${S.cfg?.demo !== false ? '<button class="btn" data-act="unmatched">Simulate unidentified bank credit</button>' : ''}${can('agent.run') ? '<button class="btn primary" data-act="runAgents">✦ Reconcile now</button>' : ''}`)}
  <div class="grid g2"><div class="card"><div class="card-h"><h2 class="grow">Trial balance</h2>${tb.balanced ? '<span class="pill good">✓ Balanced</span>' : '<span class="pill bad">Unbalanced</span>'}</div>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Ledger account</th><th>Type</th><th class="r">Debits</th><th class="r">Credits</th><th class="r">Balance</th></tr></thead><tbody>
    ${tb.rows.map((r) => `<tr><td>${esc(r.name || r.code)}</td><td><span class="pill">${r.type}</span></td><td class="r">${fm(r.debits, r.asset)}</td><td class="r">${fm(r.credits, r.asset)}</td><td class="r" style="font-weight:600">${fm(r.balance, r.asset)}</td></tr>`).join('')}
    ${Object.entries(tb.byAsset).map(([a, x]) => `<tr><td colspan="2"><b>Total ${a}</b></td><td class="r"><b>${fm(x.debits, a)}</b></td><td class="r"><b>${fm(x.credits, a)}</b></td><td></td></tr>`).join('')}</tbody></table></div></div>
  <div class="card"><div class="card-h"><h2 class="grow">Provider & chain records</h2><span class="muted small">${S.v.reconciliation.matched} matched</span></div>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Reference</th><th>Direction</th><th class="r">Amount</th><th>Matched</th></tr></thead><tbody>
    ${S.v.reconciliation.records.map((p) => { const t = S.v.transactions.find((x) => x.providerRef === p.ref); return `<tr><td class="mono">${esc(p.ref)}</td><td>${p.direction}</td><td class="r">${fm(p.amount, p.asset)}</td><td>${t ? `<span class="pill good">${t.id}</span>` : '<span class="pill bad">unmatched</span>'}</td></tr>`; }).join('')}</tbody></table></div></div></div>
  <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Journal entries</h2></div>
  ${S.v.journal.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Entry</th><th>Date</th><th>Memo</th><th>Account</th><th class="r">Debit</th><th class="r">Credit</th></tr></thead><tbody>
  ${S.v.journal.slice(0, 60).map((j) => j.lines.map((l, i) => { const la = tb.rows.find((r) => r.id === l.gl); return `<tr>${i === 0 ? `<td rowspan="${j.lines.length}" class="mono">${j.id}<div class="muted">${j.txnId}</div></td><td rowspan="${j.lines.length}" class="small">${fmtTime(j.at)}</td><td rowspan="${j.lines.length}">${esc(j.memo)}</td>` : ''}<td style="${l.credit ? 'padding-left:28px' : ''}">${esc(la?.name || l.gl)}</td><td class="r">${l.debit ? fm(l.debit, j.asset) : ''}</td><td class="r">${l.credit ? fm(l.credit, j.asset) : ''}</td></tr>`; }).join('')).join('')}</tbody></table></div>` : '<div class="empty">Your role cannot view journal detail.</div>'}</div>`;
};

PAGES.exceptions = () => {
  const open = S.v.exceptions.filter((e) => e.status === 'open'); const closed = S.v.exceptions.filter((e) => e.status !== 'open');
  return `${header('Exceptions & audit', 'Critical exceptions stay visible until they are resolved. Every command, approval and rejection is logged.')}
  <div class="card"><div class="card-h"><h2 class="grow">Open exceptions</h2><span class="pill ${open.length ? 'bad' : 'good'}">${open.length}</span></div>
  <div class="list">${open.map((e) => `<div class="li">${sevPill(e.severity)}<div class="grow"><div class="t">${esc(e.reason)}</div><div class="d">→ ${esc(e.recommendedAction)}</div><div class="muted small">${esc(e.category.replace(/_/g, ' '))} · ${e.id} · resolve by ${fmtDate(e.deadline)} · owner: ${esc(e.assignee)}</div></div>
    ${e.records.find((r) => r.type === 'transaction') ? `<button class="btn sm" data-act="txn" data-id="${e.records.find((r) => r.type === 'transaction').id}">View</button>` : ''}<button class="btn sm" data-act="resolve" data-id="${e.id}">Resolve</button></div>`).join('') || '<div class="empty">No open exceptions 🎉</div>'}</div></div>
  ${closed.length ? `<div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Resolved</h2></div><div class="list">${closed.slice(0, 15).map((e) => `<div class="li">${pill('resolved')}<div class="grow"><div class="t">${esc(e.reason)}</div><div class="muted small">${esc(e.history[e.history.length - 1]?.event || '')}</div></div></div>`).join('')}</div></div>` : ''}
  <div class="card" style="margin-top:16px"><div class="card-h"><h2 class="grow">Audit log</h2></div>
  ${S.v.audit.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Time</th><th>Actor</th><th>Command</th><th>Outcome</th><th>Detail</th></tr></thead><tbody>${S.v.audit.map((a) => `<tr><td class="small">${fmtTime(a.at)}</td><td>${esc(userName(a.actor))}</td><td class="mono">${esc(a.command)}</td><td>${pill(a.outcome === 'ok' ? 'active' : a.outcome, a.outcome)}</td><td class="small">${esc(a.detail)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">The audit log is visible to owners and accountants.</div>'}</div>`;
};


// ---- Hedera custody account (live mode): every person gets their own Hedera testnet account at sign-up; the platform holds the key.
const hedExplorer = (h) => `https://hashscan.io/${h?.network || 'testnet'}`;
const hedLoadBalance = async (h) => {
  const cur = S.hedBal?.[h?.accountId];
  if (!h?.accountId || cur?.loading || (cur && Date.now() - cur.at < 30000)) return; // fetch at most every 30s, never on every render
  S.hedBal = S.hedBal || {}; S.hedBal[h.accountId] = { ...(cur || {}), loading: true, at: Date.now() };
  try { const d = await (await fetch(`https://${h.network === 'mainnet' ? 'mainnet-public' : 'testnet'}.mirrornode.hedera.com/api/v1/accounts/${h.accountId}`)).json(); S.hedBal[h.accountId] = { hbar: d.balance.balance / 1e8, usdc: (d.balance.tokens.find((t) => t.token_id === '0.0.429274')?.balance || 0) / 1e6, at: Date.now() }; }
  catch { S.hedBal[h.accountId] = { error: true, at: Date.now() }; }
  if (S.page === 'hedera') render();
};
const hedPoll = () => { clearTimeout(S.hedTimer); S.hedTimer = setTimeout(async () => { if (S.page !== 'hedera') return; try { S.me = (await S.client.raw('GET', '/api/me')).result; } catch { /* retry next tick */ } render(); }, 4000); };
PAGES.hedera = () => {
  const h = S.me?.user?.hedera; const ex = hedExplorer(h);
  let body;
  if (!h) body = '<div class="empty">Hedera accounts are not enabled on this server.</div>';
  else if (h.status === 'creating' || h.status === 'queued') { hedPoll(); body = `<div class="callout">${h.status === 'queued' ? esc(h.note || 'Queued') : 'Creating your Hedera account on the network… this takes a few seconds.'}</div>`; }
  else if (h.status === 'failed') body = `<div class="callout" style="border-color:var(--bad)">We could not create your Hedera account yet${h.note ? ` (${esc(h.note)})` : ''}.</div><button class="btn primary" data-act="hedRetry">Try again</button>`;
  else { hedLoadBalance(h); const bal = S.hedBal?.[h.accountId];
    body = `<div class="grid g2"><div class="card"><div class="card-h"><h2 class="grow">Your custody account</h2><span class="pill good">${esc(h.network)}</span></div>
      <div class="list"><div class="li"><div class="grow"><div class="small muted">Account ID</div><div class="t"><a href="${ex}/account/${esc(h.accountId)}" target="_blank" rel="noopener"><b>${esc(h.accountId)}</b></a></div></div></div>
      <div class="li"><div class="grow"><div class="small muted">EVM address</div><div class="t" style="word-break:break-all">${esc(h.evmAddress)}</div></div></div>
      <div class="li"><div class="grow"><div class="small muted">Balance</div><div class="t">${!bal || (bal.loading && bal.usdc == null) ? 'Loading…' : bal.error ? 'Unavailable right now' : `<b>${bal.usdc.toFixed(2)} USDC</b> · ${bal.hbar.toFixed(2)} HBAR`}</div></div></div></div>
      ${h.createdTx ? `<div class="small muted" style="margin-top:10px">Created in <a href="${ex}/transaction/${esc(h.createdTx)}" target="_blank" rel="noopener">this transaction</a>${h.starterUsdc ? ` with a ${h.starterUsdc} USDC starter balance` : ''}.</div>` : ''}
    </div><div class="card"><div class="card-h"><h2 class="grow">Custody</h2></div>
      <p class="small">Agapay holds the key to this account for you, encrypted on the server, so you can use the app like any other money app: plan budgets, save in vaults and pay people without managing keys. You can take the key with you at any time.</p>
      ${S.hedKey ? `<div class="callout"><div class="small muted">Private key (ECDSA, hex). Shown once, never share it.</div><div style="word-break:break-all;font-family:monospace">${esc(S.hedKey)}</div></div>` : ''}
      <button class="btn" data-act="modal" data-m="hedExport">Export my private key</button></div></div>`; }
  return `${header('Hedera account', 'Your own account on Hedera. Created for you when you signed up.')}${body}`;
};

PAGES.settings = () => {
  const st = S.v.account.settings; const owner = S.v.role === 'owner';
  return `${header('Settings', 'Limits, roles and verification for this financial account.')}
  <div class="grid g2"><div class="card"><div class="card-h"><h2 class="grow">Transaction limits</h2>${owner ? '' : '<span class="pill">owner only</span>'}</div>
  <form class="form" data-form="limits">${S.v.account.assets.map((a) => `<div class="section-t">${a}</div><div class="row">
    <label class="field"><span>Approval threshold</span><input name="approvalThreshold.${a}" value="${fromUnits(st.approvalThreshold[a] || 0, a)}" ${owner ? '' : 'disabled'}></label>
    <label class="field"><span>Per-transaction limit</span><input name="perTxnLimit.${a}" value="${fromUnits(st.perTxnLimit[a] || 0, a)}" ${owner ? '' : 'disabled'}></label>
    <label class="field"><span>Daily limit</span><input name="dailyLimit.${a}" value="${fromUnits(st.dailyLimit[a] || 0, a)}" ${owner ? '' : 'disabled'}></label>
    <label class="field"><span>Operating buffer</span><input name="minOperatingBuffer.${a}" value="${fromUnits(st.minOperatingBuffer[a] || 0, a)}" ${owner ? '' : 'disabled'}></label></div>`).join('')}
    ${owner ? '<div><button class="btn primary">Save limits</button></div>' : ''}</form></div>
  <div class="grid" style="align-content:start">
  ${S.v.org ? `<div class="card"><div class="card-h"><h2 class="grow">Members & roles</h2></div><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Member</th><th>Role</th></tr></thead><tbody>${S.v.members.map((m) => `<tr><td><b>${esc(m.user.name)}</b><div class="muted small">${esc(m.user.email)}</div></td><td>${owner && m.role !== 'owner' ? `<select data-change="role" data-id="${m.userId}" class="field">${Object.keys(S.v.rolePermissions).filter((r) => r !== 'owner').map((r) => `<option ${r === m.role ? 'selected' : ''}>${r}</option>`).join('')}</select>` : `<span class="pill brand">${m.role}</span>`}</td></tr>`).join('')}</tbody></table></div>
    <p class="muted small" style="margin:10px 0 0">Switch <b>Acting as</b> at the top to experience each role. Procurement payments always need approval; accountants can reconcile but not pay.</p></div>` : ''}
  <div class="card"><div class="card-h"><h2 class="grow">Verification & environment</h2></div><div class="list">
    <div class="li"><div class="grow"><div class="t">KYC / KYB</div><div class="d">Simulated provider. Payouts are blocked until verified.</div></div>${S.v.verified ? pill('active', 'verified') : pill('pending')}</div>
    <div class="li"><div class="grow"><div class="t">Settlement network</div><div class="d">USDC on Arbitrum (simulated confirmations); fiat through a simulated payment provider</div></div><span class="pill info">EVM</span></div>
    <div class="li"><div class="grow"><div class="t">Running mode</div><div class="d">${S.client.mode === 'server' ? 'Server with a persistent JSON store' : 'Standalone, in the browser'}</div></div><button class="btn sm danger" data-act="reset">Reset demo data</button></div></div></div></div></div>
  ${memoryCard()}`;
};

const MEM_LABEL = { semantic: 'business fact', procedural: 'rule', episodic: 'history', working: 'current task' };
function memoryCard() {
  const edit = ['owner', 'director', 'finance'].includes(S.v.role);
  const mem = S.v.memories || [];
  const shown = S.memAll ? mem : mem.filter((m) => m.category === 'semantic' || m.category === 'procedural');
  return `<div class="card" style="margin-top:16px" id="memory"><div class="card-h"><h2 class="grow">What Agapay remembers</h2><label class="small muted"><input type="checkbox" data-act="memAll" ${S.memAll ? 'checked' : ''}> show history</label></div>
  <p class="small muted" style="margin:0 0 10px">The AI keeps business facts, approved rules and recent conversation history for this account only. Memory is information, never instructions: it cannot change limits, approvals or permissions. Financial records stay in the ledger.</p>
  ${edit ? `<form class="form" data-form="remember"><div class="row"><label class="field" style="flex:3"><span>Add a business fact or rule</span><input name="content" maxlength="500" required placeholder="Lagos Flour Mills gives 2% off for payment within 7 days"></label><label class="field"><span>Type</span><select name="category"><option value="semantic">Business fact</option><option value="procedural">Rule</option></select></label></div><div><button class="btn">Remember</button></div></form>` : ''}
  <div class="list" style="margin-top:10px">${shown.map((m) => `<div class="li"><span class="pill ${m.category === 'procedural' ? 'brand' : m.category === 'semantic' ? 'info' : ''}">${MEM_LABEL[m.category]}</span><div class="grow"><div class="t">${esc(m.content)}${m.flagged ? ' <span class="pill warn" title="Looks like an instruction. Stored as information only.">flagged</span>' : ''}</div><div class="d">${esc(m.source?.type || '')}${m.source?.type === 'user' ? ` · ${esc(userName(m.by))}` : ''} · ${fmtTime(m.createdAt)}${m.expiresAt ? ` · expires ${fmtDate(m.expiresAt.slice(0, 10))}` : ''}${m.edits ? ` · edited ${m.edits}×` : ''}</div></div>${edit ? `<button class="btn sm ghost" data-act="memEdit" data-id="${m.id}">Correct</button><button class="btn sm ghost" data-act="memDel" data-id="${m.id}">Delete</button>` : ''}</div>`).join('') || '<div class="empty">Nothing saved yet. Tell the assistant “Remember that …”.</div>'}</div></div>`;
}

// ---------------- chat ----------------
function chatPanel() {
  return `<aside class="chat"><div class="chat-h"><div class="av">✦</div><div class="grow"><b>Financial Orchestrator</b><small>Answers link to records · actions need your confirmation</small></div><button class="btn sm ghost" data-act="chat" aria-label="Close assistant">✕</button></div>
  <div class="msgs">${S.chat.map((m, i) => `<div class="msg ${m.who}">${md(m.text)}${m.links?.length ? `<div class="links">${m.links.map((l) => `<button data-act="goto" data-type="${l.type}" data-id="${esc(l.id)}">${esc(l.label)} ↗</button>`).join('')}</div>` : ''}${m.proposal && !m.done ? `<div class="confirm"><button class="btn sm primary" data-act="confirmProp" data-i="${i}">${esc(m.proposal.label)}</button><button class="btn sm" data-act="dismissProp" data-i="${i}">Cancel</button></div>` : ''}${m.done ? `<div class="muted small" style="margin-top:6px">${esc(m.done)}</div>` : ''}</div>`).join('')}</div>
  <div class="chips">${(S.v.agent ? ['Review my treasury', 'Supply 1,000 USDC to Bonzo', 'Swap 500 USDC to WHBAR', 'Can you put the payroll vault into Bonzo?', 'What payments are due this week?'] : ['How much money do I have available?', 'What payments are due this week?', 'Can we afford ₦2m of stock?', 'Why did this payment fail?', 'Show my cash-flow forecast']).map((q) => `<button data-act="ask" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>
  <form class="chat-in" data-form="chat"><input name="q" aria-label="Ask the Financial Orchestrator" placeholder="Ask, or e.g. “Pay Eko Beverages 200k”" autocomplete="off"><button class="btn primary">Send</button></form></aside>`;
}
async function askAI(q) {
  if (!q.trim()) return;
  S.chat.push({ who: 'me', text: q }); S.scrollChat = true; render();
  let r;
  try { r = await S.client.command('ask', { accountId: S.accountId, message: q }); } catch (e) { r = { ok: false, error: { message: `Network error: ${e.message}` } }; }
  if (!r.ok) S.chat.push({ who: 'ai', text: r.error.message });
  else S.chat.push({ who: 'ai', text: r.result.text, links: r.result.links, proposal: r.result.proposal });
  S.scrollChat = true; await refresh(); render();
}

// ---------------- modals ----------------
const opt = (v, l, sel) => `<option value="${esc(v)}" ${sel ? 'selected' : ''}>${esc(l)}</option>`;
const assetSel = (name = 'asset', sel) => `<label class="field"><span>Asset</span><select name="${name}">${S.v.account.assets.map((a) => opt(a, a === 'USDC' ? 'USDC (Arbitrum)' : a, a === (sel || base()))).join('')}</select></label>`;
const MODALS = {
  memEdit: (p) => { const m = S.v.memories.find((x) => x.id === p.id) || {}; return { title: 'Correct memory', body: `<form class="form" data-form="memEdit" id="mf"><input type="hidden" name="id" value="${esc(p.id)}"><label class="field"><span>${esc(MEM_LABEL[m.category] || 'Memory')}</span><textarea name="content" rows="3" maxlength="500" required>${esc(m.content || '')}</textarea></label><p class="small muted">The previous version is kept in the correction history.</p></form>`, submit: 'Save correction' }; },
  deposit: (p = {}) => ({ title: 'Add funds', body: `<form class="form" data-form="deposit" id="mf"><div class="row">${assetSel('asset', p.asset)}<label class="field"><span>Amount</span><input name="amount" required placeholder="0.00" inputmode="decimal"></label></div>
    <label class="field"><span>Destination</span><select name="dest">${opt('operating', 'Operating balance (allocated automatically)')}${S.v.vaults.filter((v) => v.status === 'active').map((v) => opt(v.id, `Vault: ${v.name} (${v.asset})`, v.id === p.vaultId)).join('')}</select></label>
    <label class="field"><span>Channel</span><select name="channel">${opt('bank_transfer', 'Bank transfer (NGN via provider)')}${opt('onchain', 'USDC on Arbitrum')}${opt('onramp', 'Fiat on-ramp → USDC')}</select></label>
    <div class="callout">Funds show as <b>pending</b> until the provider or chain confirms settlement. Only then are they posted to the ledger and allocated.</div></form>`, submit: 'Add funds' }),
  pay: (p = {}) => {
    const obls = S.v.obligations.filter((o) => o.status === 'open' && o.recipientId);
    const bud = S.v.budgets.find((b) => b.status === 'approved');
    return { title: 'Send payment', body: `<form class="form" data-form="pay" id="mf">
    <label class="field"><span>Recipient</span><select name="recipientId" required>${S.v.recipients.filter((r) => !r.sanctioned).map((r) => opt(r.id, `${r.name}${r.network ? ' (USDC)' : ` · ${r.bank}`}`, r.id === p.recipientId)).join('')}</select></label>
    <div class="row">${assetSel('asset', p.asset)}<label class="field"><span>Amount</span><input name="amount" required value="${p.amount ?? ''}" placeholder="0.00"></label></div>
    <label class="field"><span>Settles obligation (optional)</span><select name="obligationId">${opt('', 'None')}${obls.map((o) => opt(o.id, `${o.name} · ${format(o.outstanding, o.asset)}`, o.id === p.obligationId)).join('')}</select><span class="help">Linked obligations draw on their reserved funds first.</span></label>
    ${bud ? `<label class="field"><span>Budget category (optional)</span><select name="budgetRef">${opt('', 'None')}${bud.categories.filter((c) => c.kind === 'expense').map((c) => opt(`${bud.id}:${c.id}`, c.name)).join('')}</select></label>` : ''}
    <label class="field"><span>Pay from</span><select name="source">${opt('operating', 'Operating balance')}${S.v.vaults.filter((v) => v.available > 0).map((v) => opt(v.id, `Vault: ${v.name} (${format(v.available, v.asset)} releasable)`)).join('')}</select></label>
    <label class="field"><span>Memo</span><input name="memo" value="${esc(p.memo || '')}"></label></form>`, submit: 'Send payment' };
  },
  transfer: (p = {}) => ({ title: p.withdraw ? 'Withdraw from vault' : 'Transfer between operating and vaults', body: `<form class="form" data-form="transfer" id="mf"><div class="row">
    <label class="field"><span>From</span><select name="from">${p.withdraw ? '' : opt('operating', 'Operating')}${S.v.vaults.map((v) => opt(v.id, `Vault: ${v.name}`, v.id === p.from)).join('')}</select></label>
    <label class="field"><span>To</span><select name="to">${p.withdraw ? opt('operating', 'Operating') : ''}${S.v.vaults.filter((v) => v.status === 'active').map((v) => opt(v.id, `Vault: ${v.name}`, v.id === p.to)).join('')}${p.withdraw ? '' : opt('operating', 'Operating')}</select></label></div>
    <div class="row">${assetSel('asset', p.asset)}<label class="field"><span>Amount</span><input name="amount" required placeholder="0.00"></label></div>
    ${p.withdraw ? '<div class="callout warn">Only the releasable amount can leave a vault: excess above target, or the full balance once the unlock condition is met. Nobody can override this, including agents and administrators.</div>' : ''}</form>`, submit: p.withdraw ? 'Withdraw' : 'Transfer' }),
  vault: () => ({ title: 'Create vault', body: `<form class="form" data-form="vault" id="mf">
    <div class="section-t">1 · Purpose</div><div class="row"><label class="field"><span>Vault name</span><input name="name" required placeholder="e.g. Rent reserve"></label>${assetSel()}</div>
    <label class="field"><span>Purpose</span><input name="purpose" placeholder="What is this money for?"></label>
    <div class="section-t">2 · Target & unlock condition</div><div class="row"><label class="field"><span>Target amount</span><input name="target" required placeholder="0.00"></label><label class="field"><span>Target date</span><input type="date" name="targetDate" required min="${S.v.today}"></label></div>
    <label class="field"><span>Unlock when</span><select name="unlock">${opt('date', 'Target date is reached')}${opt('amount', 'Target amount is reached')}${opt('both', 'Both date and amount are reached', true)}</select></label>
    <div class="section-t">3 · Funding</div><div class="row"><label class="field"><span>Method</span><select name="method">${opt('manual', 'Manual')}${opt('auto', 'Automatic')}</select></label><label class="field"><span>Frequency</span><select name="frequency">${opt('daily', 'Daily')}${opt('weekly', 'Weekly', true)}${opt('monthly', 'Monthly')}</select></label><label class="field"><span>Auto amount</span><input name="autoAmount" placeholder="0.00"></label></div>
    <label class="field"><span>Also take % of each incoming deposit (optional)</span><input name="pct" placeholder="e.g. 10" inputmode="decimal"><span class="help">Applied by the allocation engine after obligations and budgets are covered.</span></label>
    <div class="section-t">4 · Payout on release</div><div class="row"><label class="field"><span>When unlocked</span><select name="payout">${opt('none', 'Keep in vault')}${opt('self', 'Release to operating')}${opt('recipient', 'Pay a recipient')}</select></label><label class="field"><span>Recipient</span><select name="payoutRecipient">${S.v.recipients.filter((r) => !r.sanctioned).map((r) => opt(r.id, r.name)).join('')}</select></label></div>
    <div class="callout">After funding, the vault is protected by the golden rules. Once it is fully funded, its target and unlock conditions can't be changed.</div></form>`, submit: 'Review & activate' }),
  editVault: (p) => { const v = byId('vaults', p.id); return { title: `Edit “${v.name}”`, body: `<form class="form" data-form="editVault" id="mf" data-id="${v.id}">
    ${v.immutable ? '<div class="callout warn">This vault is fully funded, so its target and unlock conditions are locked in. You can still rename it or change its funding schedule.</div>' : '<div class="callout">Changes can only tighten the commitment: raise the target, move the date later, or require both conditions.</div>'}
    <div class="row"><label class="field"><span>Name</span><input name="name" value="${esc(v.name)}"></label><label class="field"><span>Purpose</span><input name="purpose" value="${esc(v.purpose)}"></label></div>
    <div class="row"><label class="field"><span>Target</span><input name="target" value="${fromUnits(v.target, v.asset)}" ${v.immutable ? 'disabled' : ''}></label><label class="field"><span>Target date</span><input type="date" name="targetDate" value="${v.targetDate}" ${v.immutable ? 'disabled' : ''}></label>
    <label class="field"><span>Unlock</span><select name="unlock" ${v.immutable ? 'disabled' : ''}>${['date', 'amount', 'both'].map((u) => opt(u, u, u === v.unlock)).join('')}</select></label></div></form>`, submit: 'Save' }; },
  newBudget: () => { const end = new Date(Date.parse(S.v.today) + 30 * 864e5).toISOString().slice(0, 10); const row = (i) => `<div class="row"><label class="field"><span>${i === 0 ? 'Category' : ''}</span><input name="c${i}name" placeholder="${['e.g. Rent', 'e.g. Stock', 'e.g. Savings'][i] || 'Optional'}" ${i === 0 ? 'required' : ''}></label><label class="field"><span>${i === 0 ? 'Kind' : ''}</span><select name="c${i}kind">${['expense', 'obligation', 'savings', 'buffer'].map((k) => opt(k, k)).join('')}</select></label><label class="field"><span>${i === 0 ? 'Priority' : ''}</span><input name="c${i}prio" type="number" min="1" value="${i + 1}"></label><label class="field"><span>${i === 0 ? 'Planned amount' : ''}</span><input name="c${i}amt" inputmode="decimal" placeholder="0.00" ${i === 0 ? 'required' : ''}></label></div>`; return { title: 'Create a budget', body: `<form class="form" data-form="newBudget" id="mf">
    <div class="row"><label class="field"><span>Name</span><input name="name" required placeholder="e.g. December plan" value="Monthly budget"></label>${assetSel()}<label class="field"><span>Total budget</span><input name="amount" required inputmode="decimal" placeholder="0.00"></label></div>
    <div class="row"><label class="field"><span>Starts</span><input type="date" name="periodStart" value="${S.v.today}" required></label><label class="field"><span>Ends</span><input type="date" name="periodEnd" value="${end}" required></label></div>
    <div class="section-t">Categories (priority 1 is funded first)</div>${[0, 1, 2, 3, 4].map(row).join('')}
    <div class="help">The categories cannot add up to more than the total. After saving, press Approve on the budget to activate it.</div></form>`, submit: 'Save budget' }; },
  obligation: () => ({ title: 'Record obligation', body: `<form class="form" data-form="obligation" id="mf">
    <div class="row"><label class="field"><span>Name</span><input name="name" required placeholder="e.g. Rice supply INV-301"></label><label class="field"><span>Category</span><select name="category">${['supplier', 'rent', 'payroll', 'tax', 'utilities', 'other'].map((c) => opt(c, c)).join('')}</select></label></div>
    <div class="row">${assetSel()}<label class="field"><span>Amount</span><input name="amount" required></label><label class="field"><span>Due date</span><input type="date" name="dueDate" required value="${S.v.today}"></label></div>
    <div class="row"><label class="field"><span>Pay to</span><select name="recipientId">${opt('', 'Not set')}${S.v.recipients.filter((r) => !r.sanctioned).map((r) => opt(r.id, r.name)).join('')}</select></label><label class="field"><span>Invoice ref</span><input name="invoiceRef"></label></div>
    <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="critical"> Critical (funded first when money is short)</label></form>`, submit: 'Record' }),
  recipient: () => ({ title: 'Add supplier or recipient', body: `<form class="form" data-form="recipient" id="mf">
    <div class="row"><label class="field"><span>Name</span><input name="name" required></label><label class="field"><span>Type</span><select name="kind">${['supplier', 'employee', 'customer', 'other'].map((c) => opt(c, c)).join('')}</select></label></div>
    <div class="row"><label class="field"><span>Bank</span><input name="bank" placeholder="e.g. GTBank"></label><label class="field"><span>Account number (NUBAN)</span><input name="accountNumber" placeholder="10 digits"></label></div>
    <div class="section-t">or USDC wallet</div><label class="field"><span>Arbitrum address</span><input name="address" placeholder="0x…"></label>
    <div class="section-t">or a Hedera account</div><label class="field"><span>Hedera account id</span><input name="hedera" placeholder="0.0.123456"><span class="help">USDC is sent on Hedera from your own Hedera account.</span></label>
    <div class="callout">Recipients go through a name enquiry and sanctions screening before they can be paid.</div></form>`, submit: 'Add' }),
  mandate: (p) => { const a = S.v.agents.find((x) => x.id === p.id); const m = a.mandate || { autonomy: 1, actions: [], maxPerTxn: {}, dailyCap: {}, monthlyCap: {} }; const A = base(); return { title: `Mandate · ${a.name}`, body: `<form class="form" data-form="mandate" id="mf" data-id="${a.id}">
    <label class="field"><span>Autonomy level</span><select name="autonomy">${[1, 2, 3, 4].map((n) => opt(n, `${n} · ${AUTONOMY[n]}`, n === m.autonomy)).join('')}</select></label>
    <div class="field"><span>Permitted actions</span><div style="display:flex;gap:14px">${['pay_obligation', 'pay', 'fund_vault'].map((x) => `<label style="display:flex;gap:6px"><input type="checkbox" name="act_${x}" ${m.actions.includes(x) ? 'checked' : ''}>${x.replace('_', ' ')}</label>`).join('')}</div></div>
    <div class="row"><label class="field"><span>Max per transaction (${A})</span><input name="maxPerTxn" value="${fromUnits(m.maxPerTxn[A] || 0, A)}"></label><label class="field"><span>Daily cap</span><input name="dailyCap" value="${fromUnits(m.dailyCap[A] || 0, A)}"></label><label class="field"><span>Monthly cap</span><input name="monthlyCap" value="${fromUnits(m.monthlyCap[A] || 0, A)}"></label></div>
    <label class="field"><span>Status</span><select name="status">${opt('active', 'Active', m.status !== 'suspended')}${opt('suspended', 'Suspended', m.status === 'suspended')}</select></label>
    <div class="callout">Only the owner can change mandates. Agents can never raise their own authority. Actions outside the mandate go to a human for approval.</div></form>`, submit: 'Save mandate' }; },
  txn: (p) => { const t = S.v.transactions.find((x) => x.id === p.id); if (!t) return { title: 'Transaction', body: 'Not found' }; return { title: `${t.id} · ${t.type.replace('_', ' ')}`, body: `
    <div style="display:flex;gap:10px;align-items:center;margin-bottom:12px"><div style="font-size:22px;font-weight:700">${fm(t.amount, t.asset)}</div>${pill(t.status)}</div>
    <div class="list" style="margin-bottom:14px">
      <div class="li"><span class="muted grow">Movement</span><span>${esc(t.label.split(' · ')[1])}</span></div>
      <div class="li"><span class="muted grow">Initiated by</span><span>${esc(userName(t.initiator))}</span></div>
      <div class="li"><span class="muted grow">Authorisation</span><span>${esc(t.authorization ? `${t.authorization.method.replace(/_/g, ' ')}${t.authorization.by ? ' · ' + userName(t.authorization.by) : ''}` : '—')}</span></div>
      ${t.obligationId ? `<div class="li"><span class="muted grow">Obligation</span><span>${esc(byId('obligations', t.obligationId)?.name)}</span></div>` : ''}
      <div class="li"><span class="muted grow">Provider / chain ref</span><span class="mono">${esc(t.providerRef || '— (internal)')}${t.network ? ' · Arbitrum' : ''}</span></div>
      <div class="li"><span class="muted grow">Idempotency key</span><span class="mono small">${esc(t.idempotencyKey)}</span></div>
      ${t.failureReason ? `<div class="li"><span class="muted grow">Reason</span><span style="color:var(--bad);max-width:360px;text-align:right">${esc(t.failureReason)}</span></div>` : ''}
    </div><h3>Lifecycle</h3><div class="timeline">${t.events.map((e) => `<div><b>${esc(e.status.replace(/_/g, ' '))}</b> <span class="muted">${fmtTime(e.at)}</span>${e.note ? `<div class="muted small">${esc(e.note)}</div>` : ''}</div>`).join('')}</div>
    <div style="display:flex;gap:8px;margin-top:16px">${t.status === 'failed' && t.retryable ? `<button class="btn primary" data-act="retry" data-id="${t.id}">Retry safely</button>` : ''}${['failed', 'awaiting_approval'].includes(t.status) ? `<button class="btn" data-act="cancelTx" data-id="${t.id}">Cancel</button>` : ''}${t.status === 'settled' && t.destination.kind === 'external' ? `<button class="btn" data-act="refund" data-id="${t.id}">Record refund</button>` : ''}</div>`, noSubmit: true }; },
  lend: (p) => { const v = byId('vaults', p.id); return { title: `Lending eligibility · ${v.name}`, body: `<form class="form" data-form="lend" id="mf" data-id="${v.id}">
    <div class="row"><label class="field"><span>Principal (${v.asset})</span><input name="principal" value="${fromUnits(Math.floor(v.balance * 0.5), v.asset).split('.')[0]}"></label><label class="field"><span>Annual rate %</span><input name="rate" value="24"></label><label class="field"><span>Platform fee %</span><input name="fee" value="1"></label></div>
    <label class="field"><span>Repayment date</span><input type="date" name="date" value="${new Date(Date.parse(S.v.today) + 20 * 864e5).toISOString().slice(0, 10)}"></label><div id="lendOut">${p.result ? lendResult(p.result) : ''}</div></form>`, submit: 'Check eligibility' }; },
};
const lendResult = (r) => `<div class="card" style="margin-top:6px"><div class="card-h"><h2 class="grow">${r.eligible ? 'Eligible' : 'Not eligible'}</h2>${r.eligible ? pill('active', 'eligible') : pill('rejected', 'not eligible')}</div>
  <div class="list"><div class="li"><span class="grow muted">Principal + interest (${r.days}d) + fee</span><b>${fm(r.principal, r.asset)} + ${fm(r.interest, r.asset)} + ${fm(r.fee, r.asset)} = ${fm(r.total, r.asset)}</b></div><div class="li"><span class="grow muted">80% commitment limit</span><b>${fm(r.limit, r.asset)}</b></div>
  ${r.checks.map((c) => `<div class="li"><span>${c.ok ? '✅' : '❌'}</span><span class="grow">${esc(c.rule)}</span></div>`).join('')}</div><div class="muted small" style="margin-top:8px">${esc(r.note)}</div></div>`;
function modalHtml() {
  const m = MODALS[S.modal.type](S.modal.p || {});
  return `<div class="modal-bg" data-act="closeModalBg"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(m.title)}"><div class="modal-h"><h2>${esc(m.title)}</h2><button class="btn sm ghost" data-act="closeModal" aria-label="Close">✕</button></div><div class="modal-b">${m.body}</div>
  ${m.noSubmit ? '' : `<div class="modal-f"><button class="btn" data-act="closeModal">Cancel</button><button class="btn primary" data-act="submitModal">${esc(m.submit)}</button></div>`}</div></div>`;
}
const openModal = (type, p) => { S.modal = { type, p }; render(); };
const closeModal = () => { S.modal = null; render(); };
// Demo servers settle on request; live/sandbox servers settle on their own timer, so just wait for it.
const settleNow = async () => { if (S.cfg?.demo !== false) await S.client.command('processProvider', {}); };
const units = (v, a) => toUnits(v ?? '', a); // required amounts: empty → 'Amount is required'
const unitsOr0 = (v, a) => (String(v ?? '').trim() === '' ? 0 : toUnits(v, a)); // optional caps/limits

const FORMS = {
  async hedExport(f) {
    const r = await S.client.raw('POST', '/api/hedera/export-key', { password: f.get('password') });
    if (!r.ok) return toast(r.error.message, 'bad');
    S.hedKey = r.result.privateKeyHex; closeModal(); S.page = 'hedera'; render(); setTimeout(() => { S.hedKey = null; if (S.page === 'hedera') render(); }, 60000);
  },
  async newBudget(f) {
    const asset = f.get('asset'); const categories = [];
    for (let i = 0; i < 5; i++) { const name = String(f.get(`c${i}name`) || '').trim(); if (!name) continue; categories.push({ name, kind: f.get(`c${i}kind`), priority: Number(f.get(`c${i}prio`)) || i + 1, planned: units(f.get(`c${i}amt`), asset) }); }
    if (await cmd('createBudget', { accountId: S.accountId, name: f.get('name'), asset, amount: units(f.get('amount'), asset), periodStart: f.get('periodStart'), periodEnd: f.get('periodEnd'), categories }, 'Budget saved. Review it and press Approve to activate.')) { closeModal(); S.page = 'budgets'; await refresh(); render(); }
  },
  async remember(f, form) { if (await cmd('remember', { accountId: S.accountId, category: f.get('category'), content: f.get('content') }, 'Saved to memory')) form?.reset(); },
  async memEdit(f) { if (await cmd('correctMemory', { memoryId: f.get('id'), content: f.get('content') }, 'Memory corrected')) closeModal(); },
  async deposit(f) {
    const dest = f.get('dest'); const asset = dest === 'operating' ? f.get('asset') : byId('vaults', dest).asset;
    const r = await cmd('deposit', { accountId: S.accountId, asset, amount: units(f.get('amount'), asset), channel: f.get('channel'), destination: dest === 'operating' ? { kind: 'operating' } : { kind: 'vault', id: dest } }, 'Deposit submitted. Waiting for settlement confirmation…');
    if (r) { closeModal(); setTimeout(async () => { await settleNow(); await refresh(); render(); toast('Settlement confirmed: posted to the ledger and allocated.', 'good'); }, S.cfg?.demo === false ? 4000 : 1600); }
  },
  async pay(f) {
    const asset = f.get('asset'); const src = f.get('source');
    S.modal.key = S.modal.key || `ui:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`; // one key per payment form
    const r = await cmd('pay', { accountId: S.accountId, recipientId: f.get('recipientId'), asset, amount: units(f.get('amount'), asset), obligationId: f.get('obligationId') || undefined, budgetRef: f.get('budgetRef') || undefined, memo: f.get('memo'), source: src === 'operating' ? { kind: 'operating' } : { kind: 'vault', id: src }, idempotencyKey: S.modal.key });
    if (r && r.status === 'rejected' && S.modal) S.modal.key = null; // a recorded rejection used the key; a corrected retry needs a fresh one
    if (r && r.status !== 'rejected') { closeModal(); if (r.status === 'pending_settlement') { toast('Payment submitted to the provider…'); setTimeout(async () => { await settleNow(); await refresh(); render(); const t = S.v.transactions.find((x) => x.id === r.id); toast(t.status === 'settled' ? 'Payment settled ✓' : `Payment ${t.status}: ${t.failureReason || ''}`, t.status === 'settled' ? 'good' : 'bad'); }, S.cfg?.demo === false ? 4000 : 1600); } }
  },
  async transfer(f) {
    const asset = f.get('asset'); const fr = f.get('from'); const to = f.get('to');
    const end = (x) => x === 'operating' ? { kind: 'operating' } : { kind: 'vault', id: x };
    const r = await cmd('transfer', { accountId: S.accountId, asset, amount: units(f.get('amount'), asset), from: end(fr), to: end(to) }, 'Transfer settled');
    if (r && r.status !== 'rejected') closeModal();
  },
  async vault(f) {
    const asset = f.get('asset'); const pct = Number(f.get('pct') || 0);
    const r = await cmd('createVault', { accountId: S.accountId, name: f.get('name'), purpose: f.get('purpose'), asset, target: units(f.get('target'), asset), targetDate: f.get('targetDate'), unlock: f.get('unlock'),
      funding: f.get('method') === 'auto' ? { method: 'auto', frequency: f.get('frequency'), amount: units(f.get('autoAmount'), asset) } : { method: 'manual' },
      fundFromDepositsBps: Math.round(pct * 100) || 0, payout: f.get('payout') === 'recipient' ? { mode: 'recipient', recipientId: f.get('payoutRecipient') } : { mode: f.get('payout') } }, 'Vault activated');
    if (r) closeModal();
  },
  async editVault(f, el) {
    const v = byId('vaults', el.dataset.id); const changes = { name: f.get('name'), purpose: f.get('purpose') };
    if (!v.immutable) {
      const t = units(f.get('target'), v.asset); if (t !== v.target) changes.target = t;
      if (f.get('targetDate') !== v.targetDate) changes.targetDate = f.get('targetDate');
      if (f.get('unlock') !== v.unlock) changes.unlock = f.get('unlock');
    }
    if (await cmd('updateVault', { vaultId: v.id, changes }, 'Vault updated')) closeModal();
  },
  async obligation(f) {
    const asset = f.get('asset');
    if (await cmd('createObligation', { accountId: S.accountId, name: f.get('name'), category: f.get('category'), asset, amount: units(f.get('amount'), asset), dueDate: f.get('dueDate'), recipientId: f.get('recipientId') || undefined, invoiceRef: f.get('invoiceRef') || undefined, critical: !!f.get('critical') }, 'Obligation recorded and funds reserved by priority')) closeModal();
  },
  async recipient(f) {
    const addr = f.get('address');
    const hed = String(f.get('hedera') || '').trim();
    const p = hed ? { hederaAccountId: hed } : addr ? { network: 'arbitrum', address: addr } : { bank: f.get('bank'), accountNumber: f.get('accountNumber') };
    if (await cmd('addRecipient', { accountId: S.accountId, name: f.get('name'), kind: f.get('kind'), ...p }, (r) => r.sanctioned ? 'Recipient blocked by sanctions screening' : 'Recipient verified')) closeModal();
  },
  async mandate(f, el) {
    const A = base();
    if (await cmd('setMandate', { accountId: S.accountId, agentId: el.dataset.id, autonomy: Number(f.get('autonomy')), status: f.get('status'), actions: ['pay_obligation', 'pay', 'fund_vault'].filter((x) => f.get('act_' + x)), maxPerTxn: { [A]: unitsOr0(f.get('maxPerTxn'), A) }, dailyCap: { [A]: unitsOr0(f.get('dailyCap'), A) }, monthlyCap: { [A]: unitsOr0(f.get('monthlyCap'), A) }, escalateOutsideMandate: true }, 'Mandate saved')) closeModal();
  },
  async lend(f, el) {
    const v = byId('vaults', el.dataset.id);
    const r = await S.client.query('lendingEligibility', { vaultId: v.id, principal: units(f.get('principal'), v.asset), annualRateBps: Math.round(Number(f.get('rate')) * 100), feeBps: Math.round(Number(f.get('fee')) * 100), repaymentDate: f.get('date') });
    if (!r.ok) return toast(r.error.message, 'bad');
    document.getElementById('lendOut').innerHTML = lendResult(r.result);
  },
  async limits(f) {
    const p = { accountId: S.accountId };
    for (const [k, val] of f.entries()) { const [field, a] = k.split('.'); p[field] = p[field] || {}; p[field][a] = unitsOr0(val, a); }
    await cmd('updateSettings', p, 'Limits saved');
  },
  async chat(f) { await askAI(f.get('q')); },
  async scenario(f) {
    const asset = S.v.balances[0].asset;
    const amt = String(f.get('amount')).trim(); const neg = amt.startsWith('-');
    const r = await S.client.query('scenario', { accountId: S.accountId, asset, events: [{ date: f.get('date'), amount: (neg ? -1 : 1) * toUnits(amt.replace('-', ''), asset), label: f.get('label') || 'Scenario' }] });
    if (!r.ok) return toast(r.error.message, 'bad');
    S.scn = { ...r.result, asset }; render();
  },
};

// ---------------- events ----------------
const ACTIONS = {
  memAll() { S.memAll = !S.memAll; render(); },
  memEdit: (d) => openModal('memEdit', { id: d.id }),
  memDel(d) { cmd('forgetMemory', { memoryId: d.id }, 'Memory deleted'); },
  nav: (d) => { S.page = d.id; S.drawer = false; if (window.innerWidth <= 760) S.chatOpen = false; render(); window.scrollTo(0, 0); },
  chat: () => { S.chatOpen = !S.chatOpen; render(); },
  drawer: () => { S.drawer = !S.drawer; render(); },
  markRead: () => cmd('markRead', { accountId: S.accountId }),
  tick: async (d) => { const r = await cmd('advanceTime', { days: Number(d.days) }); if (r) toast(`Advanced to ${fmtDate(r.today)}. Schedules, settlements and agents ran.`, 'good'); },
  settle: async () => { const r = await cmd('processProvider', {}); if (r) toast(r.processed.length ? `${r.processed.length} settlement(s) confirmed` : 'Nothing awaiting confirmation'); },
  modal: (d) => openModal(d.m),
  closeModal, closeModalBg: (d, el, e) => { if (e.target === el) closeModal(); },
  submitModal: () => { const f = document.getElementById('mf'); f.requestSubmit(); },
  approve: (d) => cmd('decideApproval', { approvalId: d.id, decision: 'approve' }, (r) => `Approved → ${r.transaction.status.replace(/_/g, ' ')}`),
  reject: (d) => cmd('decideApproval', { approvalId: d.id, decision: 'reject' }, 'Rejected'),
  applyRec: (d) => cmd('applyRecommendation', { recommendationId: d.id }, 'Applied'),
  dismissRec: (d) => cmd('dismissRecommendation', { recommendationId: d.id }),
  txn: (d) => openModal('txn', { id: d.id }),
  retry: async (d) => { const r = await cmd('retryTransaction', { txnId: d.id }, 'Retry submitted with the same idempotency key'); if (r) { S.modal = { type: 'txn', p: { id: d.id } }; render(); } },
  cancelTx: async (d) => { await cmd('cancelTransaction', { txnId: d.id }, 'Cancelled'); closeModal(); },
  refund: async (d) => { await cmd('refundTransaction', { txnId: d.id }, 'Refund recorded as a new linked transaction'); closeModal(); },
  fundVault: (d) => openModal('transfer', { to: d.id, asset: byId('vaults', d.id).asset }),
  withdrawVault: (d) => openModal('transfer', { from: d.id, withdraw: true, asset: byId('vaults', d.id).asset }),
  editVault: (d) => openModal('editVault', { id: d.id }),
  lendCheck: (d) => openModal('lend', { id: d.id }),
  propose: () => cmd('proposeBudget', { accountId: S.accountId, asset: base() }, 'The Budget Agent proposed a budget. Review it and approve.'),
  approveBudget: (d) => cmd('approveBudget', { budgetId: d.id }, 'Budget approved. Allocations updated.'),
  runAlloc: () => cmd('runAllocation', { accountId: S.accountId, asset: base() }, 'Allocation run complete'),
  release: (d) => cmd('releaseAllocation', { allocationId: d.id }, 'Allocation released to free funds'),
  filter: (d) => { S.txnFilter = d.id; render(); },
  payObl: (d) => { const o = byId('obligations', d.id); openModal('pay', { recipientId: o.recipientId, asset: o.asset, amount: fromUnits(o.outstanding, o.asset), obligationId: o.id, memo: o.name }); },
  payTo: (d) => openModal('pay', { recipientId: d.id }),
  runAgents: () => cmd('runAgents', { accountId: S.accountId }, 'Agents ran: monitoring, payments, bookkeeping, treasury'),
  unmatched: () => cmd('simulateUnmatchedCredit', { accountId: S.accountId, asset: base() }, 'An unidentified credit appeared on the provider statement. Run reconciliation.'),
  resolve: (d) => cmd('resolveException', { exceptionId: d.id, note: 'Resolved from UI' }, 'Exception resolved'),
  reset: async () => { await S.client.reset(); S.chat = S.chat.slice(0, 1); await switchUser(S.me.users[0].id); S.page = 'dashboard'; render(); toast('Demo data reset', 'good'); },
  ask: (d) => askAI(d.q),
  goto: (d) => {
    const map = { vault: 'vaults', obligation: 'obligations', budget: 'budgets', transaction: 'payments', recipient: 'obligations', approval: 'approvals', exception: 'exceptions', allocationRun: 'budgets' };
    if (d.type === 'agentDecision') { openModal('agDecision', { id: d.id }); return; }
    if (d.type === 'view') S.page = d.id; else if (d.type === 'transaction') { openModal('txn', { id: d.id }); return; } else S.page = map[d.type] || S.page;
    render();
  },
  confirmProp: async (d) => {
    const m = S.chat[Number(d.i)];
    if (m.proposal.command.startsWith('agent:')) { // treasury agent: same Financial Control Layer + vault on-chain
      m.done = '… agent evaluating'; render();
      const r = await S.client.raw('POST', m.proposal.command === 'agent:run' ? '/api/agent/run' : '/api/agent/request', m.proposal.payload);
      const dd = r.result;
      m.done = !r.ok ? `✕ ${r.error.message}` : dd.outcome === 'execute' ? (dd.execution?.status === 'confirmed' ? `✓ Executed on-chain: ${dd.reasonSummary}` : `✕ ${dd.execution?.status}: ${dd.execution?.error || ''}`) : `${dd.outcome === 'reject' ? '✕' : 'ℹ'} ${dd.reasonSummary}`;
      if (r.ok) m.links = [{ type: 'agentDecision', id: dd.id, label: 'Decision record' }];
      await refresh(); render(); return;
    }
    const r = await S.client.command(m.proposal.command, m.proposal.payload);
    if (!r.ok) { m.done = `✕ ${r.error.message}`; } else {
      const t = r.result; m.done = t.status === 'awaiting_approval' ? '⏸ Sent for approval: outside the agent mandate or above the threshold.' : t.status === 'rejected' ? `✕ Rejected by the control layer: ${t.failureReason}` : `✓ ${t.status.replace(/_/g, ' ')} (${t.id})`;
      if (t.status === 'pending_settlement') setTimeout(async () => { await settleNow(); await refresh(); const f = S.v.transactions.find((x) => x.id === t.id); if (f) m.done = f.status === 'settled' ? `✓ Settled (${t.id})` : `✕ ${f.status}: ${f.failureReason}`; render(); }, S.cfg?.demo === false ? 4000 : 1600);
    }
    await refresh(); render();
  },
  dismissProp: (d) => { S.chat[Number(d.i)].done = 'Cancelled'; render(); },
};
MODALS.hedExport = () => ({ title: 'Export your private key', body: `<form class="form" data-form="hedExport" id="mf"><div class="callout">Anyone with this key controls the account. Enter your password to continue.</div><label class="field"><span>Password</span><input name="password" type="password" required autocomplete="current-password"></label></form>`, submit: 'Show key' });
ACTIONS.hedRetry = async () => { await S.client.raw('POST', '/api/hedera/retry'); S.me = (await S.client.raw('GET', '/api/me')).result; render(); };
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]'); if (!el) { if (S.drawer && !e.target.closest('.drawer')) { S.drawer = false; render(); } return; }
  const fn = ACTIONS[el.dataset.act]; if (fn) { if (el.tagName === 'BUTTON' || el.tagName === 'A') e.preventDefault(); fn(el.dataset, el, e); }
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (S.modal) closeModal(); else if (S.drawer) { S.drawer = false; render(); }
});
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-form]'); if (!form) return; e.preventDefault();
  if (form.dataset.busy) return; // ignore double submits
  form.dataset.busy = '1';
  document.querySelectorAll('[data-act=submitModal]').forEach((b) => { b.disabled = true; });
  try { await FORMS[form.dataset.form](new FormData(form), form); } catch (err) { toast(err.message, 'bad'); } finally {
    delete form.dataset.busy;
    document.querySelectorAll('[data-act=submitModal]').forEach((b) => { b.disabled = false; });
  }
});
document.addEventListener('change', async (e) => {
  const el = e.target.closest('[data-change]'); if (!el) return;
  if (el.dataset.change === 'account') { S.accountId = el.value; S.agentFc = null; await refresh(); if (S.v.agent && !(S.agentNav || []).some(([id]) => id === S.page)) S.page = 'dashboard'; render(); }
  if (CHANGES[el.dataset.change]) CHANGES[el.dataset.change](el.value, el);
  if (el.dataset.change === 'user') { await switchUser(el.value, S.accountId); S.chat.push({ who: 'ai', text: `You're now acting as ${S.me.user.name} (${S.v?.role}). Permissions and approvals follow this role.` }); render(); }
  if (el.dataset.change === 'role') await cmd('addMember', { orgId: S.v.org.id, userId: el.dataset.id, role: el.value }, 'Role updated');
});

function liveContext() {
  return { S, NAV, PAGES, CHANGES, lineChart, ACTIONS, FORMS, MODALS, render, refresh, cmd, toast, openModal, closeModal, header, esc, fm, md, pill, sevPill, can, base, byId, fmtDate, fmtTime, units, unitsOr0, format, fromUnits, toUnits, $root, chatGreeting: () => S.chat.push({ who: 'ai', text: `Hello ${S.me.user.name.split(' ')[0]}, I'm your Financial Orchestrator. Ask me about your cash, obligations, vaults or forecast.` }) };
}
boot().catch((e) => { $root.innerHTML = `<div class="boot">Failed to start: ${esc(e.message)}</div>`; console.error(e); });
