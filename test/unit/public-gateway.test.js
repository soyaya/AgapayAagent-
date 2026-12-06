// The public gateway is the only thing exposed in front of the demo-mode agent server: it must forward the
// pay-per-call surface and nothing else, and must never let a caller smuggle in a demo login.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startPublicGateway, isAllowed } from '../../server/public-gateway.js';

describe('public gateway', () => {
  let up; let gw; let seen = []; let base;
  before(async () => {
    up = http.createServer((req, res) => {
      const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        if (req.url.startsWith('/api/x402/services/paid')) { res.writeHead(402, { 'payment-required': 'abc', 'content-type': 'application/json' }); return res.end('{"pay":true}'); }
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
      });
    });
    await new Promise((r) => up.listen(0, '127.0.0.1', r));
    gw = await startPublicGateway({ upstream: `http://127.0.0.1:${up.address().port}`, host: '127.0.0.1' });
    base = `http://127.0.0.1:${gw.port}`;
  });
  after(async () => { await gw.close(); await new Promise((r) => up.close(r)); });

  describe('allowlist (pure)', () => {
    test('happy: the public surface is allowed', () => {
      for (const [m, p] of [['GET', '/.well-known/agent-registration.json'], ['GET', '/api/agent/identity'], ['GET', '/api/economy'], ['GET', '/api/hcs'], ['GET', '/api/x402/services'], ['GET', '/api/x402/services/treasury-health-report'], ['GET', '/api/mpp/services/treasury-health-report'], ['POST', '/api/capacity/verify']]) assert.ok(isAllowed(m, p), `${m} ${p}`);
    });
    test('sad: owner, command, demo-buy, session and every other route are not', () => {
      for (const [m, p] of [['POST', '/api/agent/owner'], ['POST', '/api/command'], ['POST', '/api/agent/run'], ['POST', '/api/agent/request'], ['POST', '/api/x402/demo-buy'], ['GET', '/api/me'], ['GET', '/api/view'], ['GET', '/api/agent/view'], ['GET', '/'], ['GET', '/api/x402/services/a/b'], ['GET', '/api/x402/services/UPPER'], ['POST', '/api/x402/services/treasury-health-report'], ['GET', '/api/capacity/verify'], ['DELETE', '/api/economy']]) assert.ok(!isAllowed(m, p), `${m} ${p}`);
    });
  });

  describe('forwarding', () => {
    test('happy: an allowed GET is forwarded and the upstream response (status, headers, body) comes back untouched', async () => {
      seen = [];
      const r = await fetch(`${base}/api/x402/services/paid-report?target=0xabc`);
      assert.equal(r.status, 402); assert.equal(r.headers.get('payment-required'), 'abc'); assert.deepEqual(await r.json(), { pay: true });
      assert.equal(seen[0].url, '/api/x402/services/paid-report?target=0xabc');
    });
    test('happy: payment headers pass through and the original Host is kept (x402/MPP bind payments to the resource URL)', async () => {
      seen = [];
      await fetch(`${base}/api/mpp/services/treasury-health-report?target=0x1`, { headers: { authorization: 'Payment abc', 'x-payment': 'sig', 'payment-signature': 'sig2' } });
      assert.equal(seen[0].headers.authorization, 'Payment abc'); assert.equal(seen[0].headers['x-payment'], 'sig');
      assert.equal(seen[0].headers.host, `127.0.0.1:${gw.port}`);
    });
    test('happy: a POST body is forwarded', async () => {
      seen = [];
      const r = await fetch(`${base}/api/capacity/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"proof":1}' });
      assert.equal(r.status, 200); assert.equal(seen[0].body, '{"proof":1}');
    });
  });

  describe('sad paths', () => {
    test('a demo login cannot be smuggled in: X-User-Id, X-Agapay, Cookie and ?user= are stripped', async () => {
      seen = [];
      await fetch(`${base}/api/economy?user=usr_0001&token=t&keep=1`, { headers: { 'x-user-id': 'usr_0001', 'x-agapay': '1', cookie: 'sid=1' } });
      const h = seen[0].headers;
      assert.equal(h['x-user-id'], undefined); assert.equal(h['x-agapay'], undefined); assert.equal(h.cookie, undefined);
      assert.equal(seen[0].url, '/api/economy?keep=1');
    });
    test('owner / command / demo-buy / login routes get 404 and never reach the upstream', async () => {
      seen = [];
      for (const [m, p] of [['POST', '/api/agent/owner'], ['POST', '/api/command'], ['POST', '/api/x402/demo-buy'], ['GET', '/api/me'], ['POST', '/'], ['POST', '/api/agent/request']]) {
        const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', 'x-user-id': 'usr_0001' }, body: m === 'POST' ? '{}' : undefined });
        assert.equal(r.status, 404, `${m} ${p}`);
      }
      assert.equal(seen.length, 0);
    });
    test('GET / serves the static landing page and never reaches the upstream; it has no write forms', async () => {
      seen = [];
      const r = await fetch(`${base}/`, { headers: { 'x-user-id': 'usr_0001' } });
      assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/);
      const html = await r.text(); assert.match(html, /Agapay Treasury Agent/); assert.doesNotMatch(html, /<form|x-user-id/i);
      assert.equal(seen.length, 0);
    });
    test('path tricks (encoded slash, dot segments, double slash) are refused', async () => {
      seen = [];
      for (const p of ['/api/x402/services/..%2f..%2fagent/owner', '/api/x402/services/%2e%2e/owner', '/api/economy/../agent/owner', '//api/agent/owner', '/api%2fagent%2fowner']) {
        const r = await fetch(base + p); assert.equal(r.status, 404, p);
      }
      assert.equal(seen.length, 0);
    });
    test('an oversized body is refused with 413 and not forwarded', async () => {
      seen = [];
      const r = await fetch(`${base}/api/capacity/verify`, { method: 'POST', body: 'x'.repeat(70 * 1024) });
      assert.equal(r.status, 413); assert.equal(seen.length, 0);
    });
    test('an unreachable upstream gives a clean 502, not a hang or a crash', async () => {
      const dead = await startPublicGateway({ upstream: 'http://127.0.0.1:1', host: '127.0.0.1' });
      const r = await fetch(`http://127.0.0.1:${dead.port}/api/economy`); assert.equal(r.status, 502);
      assert.equal((await r.json()).error.code, 'UPSTREAM'); await dead.close();
    });
  });
});
