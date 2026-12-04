// Integration tests: a real HTTP server on a random port with an isolated data directory.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { startServer } from '../../server/server.js';

const quiet = () => {};
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agapay-it-'));

function client(port) {
  const call = async (method, p, { user, body, raw, headers = {} } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, headers: { 'content-type': 'application/json', ...(user ? { 'x-user-id': user } : {}), ...headers },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  return {
    call,
    cmd: (user, command, payload) => call('POST', '/api/command', { user, body: { command, payload } }),
    view: (user, account) => call('GET', `/api/view?account=${account}`, { user }),
  };
}
// Raw socket request (fetch normalises paths like /../, which we want to test un-normalised).
function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${rawPath} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = ''; s.on('data', (c) => { data += c; }); s.on('end', () => resolve(Number(data.split(' ')[1]))); s.on('error', reject);
  });
}

describe('HTTP API (demo mode)', () => {
  let srv; let c; let dir; let ada; let tunde; let bisi; let chidi; let org; let personal;
  before(async () => {
    dir = tmpDir();
    srv = await startServer({ port: 0, dataDir: dir, log: quiet });
    c = client(srv.port);
    const me = (await c.call('GET', '/api/me')).json.result;
    [ada, tunde, bisi, chidi] = me.users.map((u) => u.id);
    org = me.accounts.find((a) => a.ownerType === 'org').id; personal = me.accounts.find((a) => a.ownerType === 'user').id;
  });
  after(async () => { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('health and identity', async () => {
    const h = await c.call('GET', '/api/health');
    assert.equal(h.status, 200); assert.equal(h.json.demo, true);
    assert.equal((await c.call('GET', '/api/me', { user: tunde })).json.result.user.name, 'Tunde Bakare');
    assert.equal((await c.call('GET', '/api/me', { user: 'usr_nope' })).status, 401);
  });
  test('view: 200 for members, 401 without user, 403 for non-members, 404 unknown account', async () => {
    assert.equal((await c.view(ada, org)).status, 200);
    assert.equal((await c.call('GET', `/api/view?account=${org}`)).status, 401);
    assert.equal((await c.view(tunde, personal)).status, 403);
    assert.equal((await c.view(ada, 'acc_9999')).status, 404);
  });
  test('command protocol errors map to proper status codes', async () => {
    assert.equal((await c.call('GET', '/api/command', { user: ada })).status, 405);
    assert.equal((await c.call('POST', '/api/command', { body: { command: 'deposit' } })).status, 401);
    assert.equal((await c.call('POST', '/api/command', { user: ada, raw: '{not json' })).status, 400);
    assert.equal((await c.call('POST', '/api/command', { user: ada, raw: '[1,2]' })).status, 400);
    assert.equal((await c.call('POST', '/api/command', { user: ada, body: { payload: {} } })).status, 400);
    assert.equal((await c.call('POST', '/api/command', { user: ada, body: { command: 'deposit', payload: 'x' } })).status, 400);
    assert.equal((await c.cmd(ada, 'selfDestruct', {})).status, 404);
    const big = await c.call('POST', '/api/command', { user: ada, raw: JSON.stringify({ command: 'ask', payload: { message: 'x'.repeat(1_100_000) } }) }).catch((e) => ({ status: 413, e }));
    assert.equal(big.status, 413);
    assert.equal((await c.call('GET', '/api/nope')).status, 404);
  });
  test('domain errors: 422 validation, 403 forbidden, 409 idempotency conflict', async () => {
    const v = await c.cmd(ada, 'createVault', { accountId: org, name: 'X', asset: 'NGN', target: 100, targetDate: 'bad', unlock: 'date' });
    assert.equal(v.status, 422); assert.equal(v.json.error.code, 'VALIDATION');
    assert.equal((await c.cmd(chidi, 'deposit', { accountId: org, asset: 'NGN', amount: 100 })).status, 403);
    await c.cmd(ada, 'deposit', { accountId: org, asset: 'NGN', amount: 100, idempotencyKey: 'it-k' });
    const conflict = await c.cmd(ada, 'deposit', { accountId: org, asset: 'NGN', amount: 101, idempotencyKey: 'it-k' });
    assert.equal(conflict.status, 409);
  });
  test('happy path: deposit → confirm → allocated; pay → approve by another user → settle', async () => {
    await c.cmd(ada, 'processProvider', {}); // settle anything left pending by earlier tests
    const before0 = (await c.view(ada, org)).json.result.balances.find((b) => b.asset === 'NGN').operating;
    const dep = await c.cmd(ada, 'deposit', { accountId: org, asset: 'NGN', amount: 50000000 });
    assert.equal(dep.json.result.status, 'pending_settlement');
    await c.cmd(ada, 'processProvider', {});
    const v1 = (await c.view(ada, org)).json.result;
    assert.equal(v1.balances.find((b) => b.asset === 'NGN').operating, before0 + 50000000 - 5000000, '10% auto-allocated to supplier vault');
    const eko = v1.recipients.find((r) => r.name.startsWith('Eko')).id;
    const pay = await c.cmd(bisi, 'pay', { accountId: org, recipientId: eko, asset: 'NGN', amount: 1000000 });
    assert.equal(pay.json.result.status, 'awaiting_approval');
    const ap = (await c.view(ada, org)).json.result.approvals.find((a) => a.txnId === pay.json.result.id);
    assert.equal((await c.cmd(bisi, 'decideApproval', { approvalId: ap.id, decision: 'approve' })).status, 403);
    assert.equal((await c.cmd(ada, 'decideApproval', { approvalId: ap.id, decision: 'approve' })).json.result.transaction.status, 'pending_settlement');
    await c.cmd(ada, 'processProvider', {});
    const tx = (await c.view(ada, org)).json.result.transactions.find((t) => t.id === pay.json.result.id);
    assert.equal(tx.status, 'settled');
    assert.ok((await c.view(chidi, org)).json.result.trialBalance.balanced);
  });
  test('concurrency: 25 parallel identical requests → exactly one transaction', async () => {
    const reqs = Array.from({ length: 25 }, () => c.cmd(ada, 'deposit', { accountId: org, asset: 'NGN', amount: 777, idempotencyKey: 'burst-1' }));
    const ids = new Set((await Promise.all(reqs)).map((r) => r.json.result.id));
    assert.equal(ids.size, 1);
  });
  test('concurrency: 30 parallel payments can never overdraw', async () => {
    const v = (await c.view(ada, personal)).json.result;
    const free = v.balances.find((b) => b.asset === 'NGN').free;
    let rcp = v.recipients[0]?.id;
    if (!rcp) rcp = (await c.cmd(ada, 'addRecipient', { accountId: personal, name: 'Shop', bank: 'B', accountNumber: '0123456789' })).json.result.id;
    const each = Math.floor(free / 10);
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => c.cmd(ada, 'pay', { accountId: personal, recipientId: rcp, asset: 'NGN', amount: each, idempotencyKey: `p-${i}` })));
    const accepted = res.filter((r) => r.json.result?.status === 'pending_settlement').length;
    assert.ok(accepted <= 10, `accepted ${accepted}`);
    await c.cmd(ada, 'processProvider', {});
    const after = (await c.view(ada, personal)).json.result.balances.find((b) => b.asset === 'NGN');
    assert.ok(after.operating >= 0); assert.ok(after.free >= 0 || after.earmarked > 0);
  });
  test('queries over HTTP', async () => {
    const v = (await c.view(ada, org)).json.result.vaults[0];
    const ok = await c.call('POST', '/api/query', { user: ada, body: { name: 'lendingEligibility', params: { vaultId: v.id, principal: 100, repaymentDate: '2027-01-15' } } });
    assert.equal(ok.status, 200);
    assert.equal((await c.call('POST', '/api/query', { user: ada, body: { name: 'lendingEligibility', params: { vaultId: v.id, principal: -1, repaymentDate: '2027-01-15' } } })).status, 422);
    assert.equal((await c.call('POST', '/api/query', { user: ada, body: { name: 'nope' } })).status, 404);
  });
  test('static files: served with security headers; traversal and odd methods blocked', async () => {
    const idx = await c.call('GET', '/');
    assert.equal(idx.status, 200); assert.match(idx.text, /Agapay/);
    assert.match(idx.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(idx.headers.get('x-frame-options'), 'DENY');
    assert.equal((await c.call('GET', '/app.js')).status, 200);
    assert.equal((await c.call('GET', '/src/engine/engine.js')).status, 200);
    assert.equal((await c.call('GET', '/missing.js')).status, 404);
    assert.equal((await c.call('POST', '/app.js')).status, 405);
    for (const p of ['/../package.json', '/src/../server/server.js', '/%2e%2e/package.json', '/src/%2e%2e/server/llm.js', '/..%2fdata/agapay.json']) {
      const s = await rawGet(srv.port, p); assert.ok([400, 403, 404].includes(s), `${p} → ${s}`);
    }
    assert.equal(await rawGet(srv.port, '/%00'), 400);
    assert.equal(await rawGet(srv.port, '/%E0%A4%A'), 400);
  });
  test('persistence: state survives a restart; reset reseeds', async () => {
    await c.cmd(ada, 'createObligation', { accountId: org, name: 'Persist me', asset: 'NGN', amount: 100, dueDate: '2027-02-01' });
    await srv.close();
    srv = await startServer({ port: 0, dataDir: dir, log: quiet }); c = client(srv.port);
    assert.ok((await c.view(ada, org)).json.result.obligations.some((o) => o.name === 'Persist me'));
    assert.equal((await c.call('POST', '/api/reset')).status, 200);
    assert.ok(!(await c.view(ada, org)).json.result.obligations.some((o) => o.name === 'Persist me'));
    assert.equal((await c.call('GET', '/api/reset')).status, 405);
  });
});

describe('HTTP API (production mode, AGAPAY_DEMO=0)', () => {
  let srv; let c; let dir;
  before(async () => { dir = tmpDir(); srv = await startServer({ port: 0, dataDir: dir, demo: false, log: quiet }); c = client(srv.port); });
  after(async () => { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  test('demo controls are disabled', async () => {
    const ada = (await c.call('GET', '/api/me')).json.result.user.id;
    for (const cmd of ['advanceTime', 'processProvider', 'simulateUnmatchedCredit', 'verifyIdentity']) assert.equal((await c.cmd(ada, cmd, {})).status, 403, cmd);
    assert.equal((await c.call('POST', '/api/reset')).status, 403);
    assert.equal((await c.call('GET', '/api/health')).json.demo, false);
  });
});

describe('Resilience: corrupt state file', () => {
  test('unreadable data is preserved as a backup, never overwritten', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'agapay.json'), '{"half-written":');
    const logs = [];
    const srv = await startServer({ port: 0, dataDir: dir, log: (m) => logs.push(String(m)) });
    const backups = fs.readdirSync(dir).filter((f) => f.includes('.corrupt-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), '{"half-written":');
    assert.ok(logs.some((l) => /preserved/.test(l)));
    assert.equal((await fetch(`http://127.0.0.1:${srv.port}/api/health`)).status, 200);
    await srv.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
});
