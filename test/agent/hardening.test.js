// Hardening of the Hedera agent server: public gateway in front of the real stack, role scoping of explicit
// requests, input validation, "not charged when the work fails", and no sync during a running cycle.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startAgentStack } from '../../scripts/agent-stack.mjs';
import { startPublicGateway } from '../../server/public-gateway.js';

describe('AGENT HARDENING (integration, happy and sad paths)', { timeout: 300000 }, () => {
  let s; let gw; let ada; let acc; let gwUrl;
  const call = async (method, path, body, uid = ada, base = s.url) => { const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-agapay': '1', 'x-user-id': uid }, body: body ? JSON.stringify(body) : undefined }); let json = null; try { json = await r.json(); } catch { /* non-json */ } return { status: r.status, json }; };
  before(async () => {
    s = await startAgentStack({ manualRuntime: true });
    ada = s.app().state.users[0].id; acc = s.accountId;
    gw = await startPublicGateway({ upstream: s.url, host: '127.0.0.1' }); gwUrl = `http://127.0.0.1:${gw.port}`;
    assert.ok(s.app().dispatch(ada, 'setAgentStatus', { accountId: acc, status: 'active' }).ok);
  });
  after(async () => { await gw?.close(); await s?.stop(); });

  describe('public gateway in front of the real agent server', () => {
    test('happy: an outside agent can discover the agent and see an x402 payment demand', async () => {
      const doc = await (await fetch(`${gwUrl}/.well-known/agent-registration.json`)).json();
      assert.equal(doc.x402Support, true);
      const unpaid = await fetch(`${gwUrl}/api/x402/services/treasury-health-report?target=${s.sim.vault.target}`);
      assert.equal(unpaid.status, 402);
      assert.equal((await fetch(`${gwUrl}/api/economy`)).status, 200);
    });
    test('happy: a customer buys the report over MPP through the gateway and it is booked as external revenue', async () => {
      const url = `${gwUrl}/api/mpp/services/treasury-health-report?target=${s.sim.vault.target}`;
      const r = await s.mppCustomer.buy(url);
      assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.receipt);
      const e = (await call('GET', '/api/economy')).json.result;
      assert.ok(e.payments.some((p) => /^mpp:/.test(p.network) && p.delivered));
      assert.ok(e.summary.revenue > 0);
    });
    test('sad: owner operations, commands and the demo login are unreachable through the gateway, even with a valid demo user header', async () => {
      const before = (await call('GET', `/api/view?account=${acc}`)).json.result.agent.status;
      for (const [m, p, b] of [['POST', '/api/agent/owner', { accountId: acc, op: 'pause' }], ['POST', '/api/agent/owner', { accountId: acc, op: 'revoke' }], ['POST', '/api/command', { command: 'setAgentStatus', payload: { accountId: acc, status: 'paused' } }], ['POST', '/api/agent/request', { accountId: acc, action: 'supply', params: { token: 'USDC', amount: '1' } }], ['POST', '/api/x402/demo-buy', { serviceId: 'treasury-health-report', target: s.sim.vault.target }], ['GET', '/api/me'], ['GET', `/api/view?account=${acc}`]]) {
        const r = await call(m, p, b, ada, gwUrl); assert.equal(r.status, 404, `${m} ${p}`);
      }
      assert.equal((await call('GET', `/api/view?account=${acc}`)).json.result.agent.status, before, 'nothing changed');
    });
    test('sad: the same calls straight to the app still work for the owner (the gateway is what protects, so never expose the app port)', async () => {
      assert.equal((await call('GET', '/api/me')).status, 200);
    });
  });

  describe('role scoping of explicit agent requests', () => {
    let chidi;
    before(() => {
      chidi = s.app().state.users.find((u) => /chidi/i.test(u.name)); assert.ok(chidi, 'seed has an accountant user');
      assert.equal(s.app().eng.roleFor(chidi.id, s.app().eng.find('accounts', acc)), 'accountant', 'Chidi is an accountant on the treasury account');
    });
    test('sad: an accountant cannot order an on-chain supply (no pay permission)', async () => {
      const r = await call('POST', '/api/agent/request', { accountId: acc, action: 'supply', params: { token: 'USDC', amount: '10' } }, chidi.id);
      assert.equal(r.status, 403, JSON.stringify(r.json));
    });
    test('happy: an accountant can still ask for a review (agent.run), and the owner can place a request', async () => {
      assert.equal((await call('POST', '/api/agent/run', { accountId: acc }, chidi.id)).status, 200);
      const r = await call('POST', '/api/agent/request', { accountId: acc, action: 'supply', params: { token: 'USDC', amount: '10' } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    });
  });

  describe('input validation returns 422, never 500', () => {
    for (const [name, params] of [['too many decimals', { token: 'USDC', amount: '1.1234567' }], ['malformed number', { token: 'USDC', amount: '1.2.3' }], ['not a number', { token: 'USDC', amount: 'abc' }], ['unknown token', { token: 'NOPE', amount: '5' }]]) {
      test(`sad: ${name}`, async () => {
        const r = await call('POST', '/api/agent/request', { accountId: acc, action: 'supply', params });
        assert.equal(r.status, 422, JSON.stringify(r.json));
      });
    }
    test('sad: an unknown action', async () => { assert.equal((await call('POST', '/api/agent/request', { accountId: acc, action: 'rugpull', params: {} })).status, 422); });
  });

  describe('a customer is not charged when the work fails', () => {
    test('sad: chain reads fail → the x402 purchase fails and no payment or revenue is booked', async () => {
      const before = (await call('GET', '/api/economy')).json.result;
      const orig = s.defi.prices; s.defi.prices = async () => { throw new Error('rpc down'); };
      let r; try { r = await call('POST', '/api/x402/demo-buy', { serviceId: 'treasury-health-report', target: s.sim.vault.target }); } finally { s.defi.prices = orig; }
      assert.notEqual(r.status, 200, 'the purchase must not succeed');
      const after = (await call('GET', '/api/economy')).json.result;
      assert.equal(after.payments.length, before.payments.length, 'no payment booked');
      assert.equal(after.summary.revenue, before.summary.revenue, 'no revenue booked');
    });
    test('happy: once chain reads recover the same purchase succeeds', async () => {
      const r = await call('POST', '/api/x402/demo-buy', { serviceId: 'treasury-health-report', target: s.sim.vault.target });
      assert.equal(r.status, 200, JSON.stringify(r.json)); assert.match(r.json.result.receipt.transaction, /^0x/);
    });
  });

  describe('the periodic tick never syncs while a cycle is running', () => {
    test('sad: with the account busy, tick skips sync; happy: when idle it syncs', async () => {
      let syncs = 0; const orig = s.runtime.sync.bind(s.runtime); s.runtime.sync = async (...a) => { syncs++; return orig(...a); };
      const t = s.app().eng.agentTreasury(acc); const keep = t.status; t.status = 'paused'; // not "active+due", so tick takes the sync branch
      try {
        s.runtime.busy.add(acc); await s.runtime.tick(); assert.equal(syncs, 0, 'skipped while busy');
        s.runtime.busy.delete(acc); await s.runtime.tick(); assert.equal(syncs, 1, 'synced when idle');
      } finally { s.runtime.sync = orig; s.runtime.busy.delete(acc); t.status = keep; }
    });
  });
});
