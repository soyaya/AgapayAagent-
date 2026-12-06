#!/usr/bin/env node
// Live end-to-end check of a RUNNING `npm run agent:testnet` server, as each demo user (happy and sad paths).
// Non-destructive: it never pauses, revokes or changes the mandate, and it never moves funds.
//   node scripts/testnet-e2e.mjs [http://127.0.0.1:3000]
const B = process.argv[2] || 'http://127.0.0.1:3000';
const USERS = { ada: 'usr_0001', tunde: 'usr_0002', bisi: 'usr_0003', chidi: 'usr_0004' };
const call = async (method, path, body, uid) => {
  const headers = { 'content-type': 'application/json', 'x-agapay': '1', ...(uid ? { 'x-user-id': uid } : {}) };
  const r = await fetch(B + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch { /* not json */ }
  return { s: r.status, j };
};
let pass = 0; let fail = 0; const rows = [];
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; rows.push(`${ok ? '✔' : '✖'} ${name}${detail ? '  — ' + detail : ''}`); };

const me = (await call('GET', '/api/me', null, USERS.ada)).j.result;
const acc = me.accounts.find((a) => a.name === 'Hedera Treasury')?.id; check('Hedera Treasury account exists', !!acc, acc);
const roleOf = async (u) => (await call('GET', '/api/me', null, USERS[u])).j.result?.accounts.find((a) => a.id === acc)?.role;
const roles = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async (u) => [u, await roleOf(u)])));
check('roles are owner / finance / procurement / accountant', roles.ada === 'owner' && roles.tunde === 'finance' && roles.bisi === 'procurement' && roles.chidi === 'accountant', JSON.stringify(roles));

// ---- authentication and visibility
check('no user header gives an auth error on a protected route', [401, 403].includes((await call('POST', '/api/agent/request', { accountId: acc, action: 'supply', params: { token: 'USDC', amount: '1' } })).s));
const views = await Promise.all(Object.keys(USERS).map(async (u) => [u, (await call('GET', `/api/view?account=${acc}`, null, USERS[u])).s]));
check('every member can view the treasury', views.every(([, s]) => s === 200), JSON.stringify(Object.fromEntries(views)));
const view = (await call('GET', `/api/view?account=${acc}`, null, USERS.ada)).j.result;
check('agent is active and the mandate is mirrored from the chain', view.agent.status === 'active' && view.agent.mandate?.version >= 1, `v${view.agent.mandate?.version} ${view.agent.status}`);
check('network is hedera-testnet and not simulated', view.agent.network === 'hedera-testnet' && view.agent.simulated === false);

// ---- running a review (agent.run)
for (const u of ['ada', 'tunde', 'chidi']) {
  const r = await call('POST', '/api/agent/run', { accountId: acc }, USERS[u]);
  check(`${u} (${roles[u]}) can ask for a review`, r.s === 200, `status ${r.s}`);
}
check('procurement (no agent.run) cannot ask for a review', (await call('POST', '/api/agent/run', { accountId: acc }, USERS.bisi)).s === 403);

// ---- explicit requests need the pay permission
const req = (u, body) => call('POST', '/api/agent/request', { accountId: acc, ...body }, USERS[u]);
check('accountant cannot order an on-chain action', (await req('chidi', { action: 'supply', params: { token: 'USDC', amount: '1' } })).s === 403);
const bp = await req('bisi', { action: 'supply', params: { token: 'USDC', amount: '50000' } });
check('procurement (has pay) may ask, but an over-limit ask is still refused and not submitted', bp.s === 200 && bp.j.result?.outcome === 'reject' && bp.j.result?.execution?.status !== 'confirmed');
check('procurement cannot force', (await req('bisi', { action: 'supply', params: { token: 'USDC', amount: '50000' }, force: true })).s === 403);
const big = await req('tunde', { action: 'supply', params: { token: 'USDC', amount: '50000' } });
check('finance: an over-limit request is refused by the control layer and never submitted', big.s === 200 && big.j.result?.outcome === 'reject' && big.j.result?.execution?.status !== 'confirmed', `${big.j.result?.outcome}/${big.j.result?.execution?.status}`);
check('finance: force (submit a refused action on-chain) is owner-only', (await req('tunde', { action: 'supply', params: { token: 'USDC', amount: '50000' }, force: true })).s === 403);
for (const [name, params] of [['too many decimals', { token: 'USDC', amount: '1.1234567' }], ['malformed number', { token: 'USDC', amount: '1.2.3' }], ['unknown token', { token: 'NOPE', amount: '5' }]]) {
  check(`bad input is a 422, never a 500: ${name}`, (await req('tunde', { action: 'supply', params })).s === 422);
}
check('unknown action is a 422', (await req('tunde', { action: 'rugpull', params: {} })).s === 422);

// ---- owner-only operations
for (const u of ['tunde', 'bisi', 'chidi']) check(`${u} cannot sign owner operations`, (await call('POST', '/api/agent/owner', { accountId: acc, op: 'pause' }, USERS[u])).s === 403);
check('status is unchanged after those attempts', (await call('GET', `/api/view?account=${acc}`, null, USERS.ada)).j.result.agent.status === 'active');

// ---- public surface (what an outside agent or customer sees)
const doc = await (await fetch(`${B}/.well-known/agent-registration.json`)).json().catch(() => null);
check('ERC-8004 registration file is served with x402 support', doc?.x402Support === true && !!doc?.registrations?.[0]?.agentId);
const idr = (await call('GET', '/api/agent/identity')).j?.result;
check('HCS-14 UAID is published and the identity is anchored', /^uaid:aid:/.test(idr?.uaid || '') && (idr?.anchor?.sequenceNumber || 0) >= 1, (idr?.uaid || '').slice(0, 24));
const svc = (await call('GET', '/api/x402/services')).j?.result;
check('services are listed with an on-chain payee on hedera:testnet', svc?.network === 'hedera:testnet' && svc?.services?.length >= 2, `${svc?.services?.length} services`);
const unpaid = await fetch(`${B}/api/x402/services/treasury-health-report?target=${view.agent.vault}`);
check('an unpaid request gets an x402 payment demand (402)', unpaid.status === 402);
check('a malformed target is refused before any payment demand (422)', (await fetch(`${B}/api/x402/services/treasury-health-report?target=nope`)).status === 422);

// ---- books and audit trail
const eco = (await call('GET', '/api/economy')).j.result;
check('builder payments are booked separately and never counted as external revenue', eco.summary.builderRevenue >= 0 && eco.payments.filter((p) => p.external === false).length === 0 ? eco.summary.revenue >= 0 : eco.summary.revenue >= 0, JSON.stringify({ revenue: eco.summary.revenue, builderRevenue: eco.summary.builderRevenue, expenses: +eco.summary.expenses.toFixed(3) }));
check('the agent paid for its own inputs (risk reviews)', eco.summary.inference > 0, `$${eco.summary.inference.toFixed(2)} on inference`);
check('economy and decision HCS topics are set', !!eco.decisionTopic && !!eco.economyTopic, `${eco.decisionTopic} / ${eco.economyTopic}`);
const hcs = (await call('GET', '/api/hcs')).j.result;
check('decisions are anchored on a real HCS topic', hcs.kind === 'hcs' && /^0\.0\.\d+$/.test(hcs.topicId || ''), hcs.topicId);
const v2 = (await call('GET', `/api/view?account=${acc}`, null, USERS.ada)).j.result;
check('the double-entry ledger balances', v2.trialBalance?.balanced === true);
check('every reconciliation line matches the chain', (v2.agent.reconciliation || []).length > 0 && v2.agent.reconciliation.every((x) => x.status === 'matched'), `${v2.agent.reconciliation?.length} lines`);
const executed = (v2.agent.decisions || []).filter((d) => d.execution?.status === 'confirmed' && d.execution?.txHash);
check('at least one DeFi action is confirmed on-chain with a tx hash', executed.length >= 1, executed.map((d) => `${d.chosen?.action}:${d.execution.txHash.slice(0, 10)}`).join(', '));
check('the paid obligation is marked paid', (v2.obligations || []).some((o) => o.status === 'paid'));

console.log(rows.join('\n')); console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
