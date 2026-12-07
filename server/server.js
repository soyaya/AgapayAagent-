// Agapay HTTP server.
//
// Modes
//   AGAPAY_MODE=demo  (default) seeded demo data, role switcher, simulated providers, time travel.
//   AGAPAY_MODE=live  real users (sessions), real clock, PostgreSQL, on-chain treasury + Paycrest.
//
// Environment (live)
//   DATABASE_URL                 PostgreSQL connection string (JSON file store if unset; dev only)
//   AGAPAY_ENCRYPTION_KEY        32-byte key (hex/base64) for KYC identifiers  [required in live]
//   AGAPAY_ADMIN_EMAILS          comma-separated emails that get platform compliance access
//   CHAIN_RPC_URL, TREASURY_ADDRESS, ATTESTATIONS_ADDRESS, OPERATOR_PRIVATE_KEY, CHAIN_CONFIRMATIONS, CHAIN_START_BLOCK,
//   CHAIN_NETWORK_NAME, CHAIN_EXPLORER_URL, CHAIN_PUBLIC_RPC_URL
//   PAYCREST_API_KEY, PAYCREST_API_SECRET, PAYCREST_BASE_URL, PAYCREST_NETWORK (e.g. base)
//   COOKIE_SECURE=1 behind HTTPS;  PORT
import http from 'node:http';
import fs from 'node:fs';
import { handleAgentRoutes } from './hedera/routes.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, seedDemo } from '../src/engine/api.js';
import { emptyState } from '../src/engine/engine.js';
import { format } from '../src/engine/money.js';
import { classifyWithClaude } from './llm.js';
import { createStore } from './store.js';
import { hashPassword, verifyPassword, burnPasswordCheck, Sessions, Throttle, parseCookies, sessionCookie, clearCookie, encryptionKey, encryptField, decryptField, WalletChallenges } from './auth.js';
import { provisionerFromEnv } from './hedera-accounts.js';
import { ChainClient } from './chain.js';
import { PaycrestClient, verifyPaycrestSignature } from './providers/paycrest.js';
import { LiveRuntime } from './live.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_COMMANDS = new Set(['advanceTime', 'processProvider', 'simulateUnmatchedCredit', 'verifyIdentity']);
const STATUS = { AUTH: 401, FORBIDDEN: 403, AGENT_FORBIDDEN: 403, AGENT_CANNOT_CHANGE_AUTHORITY: 403, ISOLATION: 403, COMPLIANCE: 403, NOT_FOUND: 404, UNKNOWN_COMMAND: 404, UNKNOWN_QUERY: 404, IDEMPOTENCY_CONFLICT: 409, EMAIL_TAKEN: 409, INTERNAL: 500 };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http: https: ws: wss:; frame-ancestors 'none'",
};
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const today9 = () => { const t = new Date(); t.setUTCHours(9, 0, 0, 0); return t.getTime(); };

export async function startServer(opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  const mode = opts.mode || env.AGAPAY_MODE || 'demo';
  const live = mode === 'live';
  const demo = live ? env.AGAPAY_DEMO_CONTROLS === '1' : (opts.demo ?? env.AGAPAY_DEMO !== '0');
  const log = opts.log || console.log;
  const port = opts.port ?? Number(env.PORT || 3000);
  const dataDir = opts.dataDir || env.AGAPAY_DATA_DIR || path.join(ROOT, 'data');
  const secureCookie = env.COOKIE_SECURE === '1';
  const encKey = encryptionKey(env.AGAPAY_ENCRYPTION_KEY) || (live && !opts.allowEphemeralKey ? (() => { throw new Error('AGAPAY_ENCRYPTION_KEY is required in live mode'); })() : encryptionKey(Buffer.alloc(32, 7).toString('hex')));
  const adminEmails = new Set(String(env.AGAPAY_ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));

  // ---------------- integrations
  let chain = null; let paycrest = null;
  if (env.CHAIN_RPC_URL && env.TREASURY_ADDRESS) {
    chain = await new ChainClient({ rpcUrl: env.CHAIN_RPC_URL, treasuryAddress: env.TREASURY_ADDRESS, attestationsAddress: env.ATTESTATIONS_ADDRESS, operatorKey: env.OPERATOR_PRIVATE_KEY, confirmations: Number(env.CHAIN_CONFIRMATIONS || 1), startBlock: Number(env.CHAIN_START_BLOCK || 0), network: env.CHAIN_NETWORK_NAME || 'evm', explorerUrl: env.CHAIN_EXPLORER_URL || '' }).init();
  }
  if (env.PAYCREST_API_KEY) paycrest = new PaycrestClient({ apiKey: env.PAYCREST_API_KEY, apiSecret: env.PAYCREST_API_SECRET, baseUrl: env.PAYCREST_BASE_URL || 'https://api.paycrest.io', network: env.PAYCREST_NETWORK || 'base', token: 'USDC' });
  if (live && !chain) log('WARNING: live mode without CHAIN_RPC_URL/TREASURY_ADDRESS: accounts settle in sandbox (simulated) mode.');

  // ---------------- state
  const store = opts.store || await createStore({ databaseUrl: opts.databaseUrl ?? env.DATABASE_URL, dataDir, log });
  let loaded = await store.load();
  let app = loaded ? createApp(loaded) : live ? createApp(emptyState(Date.now())) : seedDemo(today9());
  let agent = null;
  const platformInfo = () => ({
    mode: live ? 'live' : 'demo', settlement: live && chain ? 'chain' : 'simulated',
    network: chain?.network || null, chainId: chain?.chainId || null, treasuryAddress: chain?.treasuryAddress || null, tokenAddress: chain?.tokenAddress || null,
    attestationsAddress: chain?.attestationsAddress || null, operatorAddress: chain?.operatorAddress || null, explorerUrl: chain?.explorerUrl || null,
    publicRpcUrl: env.CHAIN_PUBLIC_RPC_URL || null, paycrest: !!paycrest, poolAddress: env.POOL_ADDRESS || null, testFaucet: env.CHAIN_TEST_FAUCET === '1', snapshot: app.state.platform?.snapshot || null, solvency: app.state.platform?.solvency || null,
    agent: agent?.info || null,
  });
  app.state.platform = platformInfo();
  const save = () => store.save(app.state);
  await save();

  // Serialise all writes: commands run one at a time (durable ordering, no lost updates).
  let queue = Promise.resolve();
  const exclusive = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
  const tick = () => { if (live) app.state.clockMs = Date.now(); };

  const sessions = new Sessions(() => app.state);

  // ---------------- a Hedera testnet account for every new user (custodial: the key is stored encrypted)
  const provisioner = opts.provisioner ?? (live ? provisionerFromEnv(env) : null);
  const hederaMaxPerDay = Number(env.HEDERA_SIGNUPS_PER_DAY || 50);
  const provisionLog = [];
  const provisionHedera = (uid) => {
    if (!provisioner) return;
    const since = Date.now() - 864e5; while (provisionLog.length && provisionLog[0] < since) provisionLog.shift();
    const u = () => app.state.users.find((x) => x.id === uid);
    if (provisionLog.length >= hederaMaxPerDay) { exclusive(async () => { if (u()) u().hedera = { status: 'queued', note: 'Daily limit reached. Try again tomorrow.' }; await save(); }); return; }
    provisionLog.push(Date.now());
    exclusive(async () => { if (u()) u().hedera = { status: 'creating' }; await save(); });
    provisioner.create().then((r) => exclusive(async () => {
      const user = u(); if (!user) return;
      user.hedera = { status: 'ready', network: provisioner.network, accountId: r.accountId, evmAddress: r.evmAddress, keyEnc: encryptField(encKey, r.privateKeyHex), starterUsdc: r.drip, createdTx: r.createdTx, createdAt: new Date().toISOString() };
      await save();
    })).catch((e) => exclusive(async () => { const user = u(); if (user) user.hedera = { status: 'failed', note: String(e.message || e).slice(0, 160) }; await save(); log(`Hedera account creation failed for ${uid}: ${e.message}`); }));
  };

  // USDC that arrives in a person's Hedera custody account is credited to their personal workspace, so it can be budgeted, saved and paid out like any other balance.
  const hederaBalance = opts.hederaBalance || (async (h) => {
    const d = await (await fetch(`https://${h.network === 'mainnet' ? 'mainnet-public' : 'testnet'}.mirrornode.hedera.com/api/v1/accounts/${h.accountId}`, { signal: AbortSignal.timeout(10000) })).json();
    return { usdc: Number((d.balance?.tokens || []).find((t) => t.token_id === (env.HEDERA_USDC_TOKEN || '0.0.429274'))?.balance || 0) };
  });
  let syncing = false;
  const syncHederaDeposits = async () => {
    if (syncing) return; syncing = true;
    try {
      for (const u of [...app.state.users]) {
        const h = u.hedera; if (h?.status !== 'ready') continue;
        let bal; try { bal = await hederaBalance(h); } catch { continue; }
        const delta = bal.usdc - (h.syncedUsdc || 0);
        if (delta === 0) continue;
        await exclusive(async () => {
          if (delta > 0) {
            const acc = app.state.accounts.find((a) => a.ownerType === 'user' && a.ownerId === u.id);
            if (!acc) return;
            const r = app.dispatch(u.id, 'deposit', { accountId: acc.id, asset: 'USDC', amount: delta, channel: 'onchain', memo: `USDC received in your Hedera account ${h.accountId}`, idempotencyKey: `hedera:${h.accountId}:${bal.usdc}` });
            if (!r.ok) { log(`Hedera credit for ${u.id} failed: ${r.error.message}`); return; }
          }
          h.syncedUsdc = bal.usdc; await save(); // a balance that went down elsewhere is simply re-based
        });
      }
    } finally { syncing = false; }
  };
  const hederaSyncTimer = live && (provisioner || opts.hederaBalance) ? setInterval(() => { syncHederaDeposits().catch((e) => log(`Hedera sync: ${e.message}`)); }, opts.hederaSyncMs ?? Number(env.HEDERA_SYNC_MS || 20000)) : null;
  hederaSyncTimer?.unref?.();

  const loginThrottle = new Throttle({ max: 5, windowMs: 15 * 60e3 });
  const signupThrottle = new Throttle({ max: 10, windowMs: 60 * 60e3 });
  const verifyThrottle = new Throttle({ max: 30, windowMs: 60 * 60e3 });
  const challenges = new WalletChallenges();

  const runtime = chain ? new LiveRuntime({ getApp: () => app, exclusive, save, chain, paycrest, log, pollMs: Number(env.LIVE_POLL_MS || 1500) }) : null;
  if (runtime && !opts.manualRuntime) runtime.start();
  // Sandbox (live without chain): settle simulated payments automatically.
  // Payments to a recipient with a Hedera account id send real USDC from the payer's custody account; everything else settles in the sandbox.
  const settleHederaPayouts = async () => {
    for (const t of app.state.transactions.filter((x) => x.status === 'pending_settlement' && x.asset === 'USDC' && x.destination?.kind === 'external' && !x.hederaTx)) {
      const r = app.state.recipients.find((x) => x.id === t.destination.id); if (!r?.hederaAccountId) continue;
      const acc = app.state.accounts.find((a) => a.id === t.accountId); const u = acc?.ownerType === 'user' ? app.state.users.find((x) => x.id === acc.ownerId) : null;
      if (!provisioner?.transfer || u?.hedera?.status !== 'ready') { app.eng.failTxn(t, 'Paying a Hedera account is available from a personal account with a Hedera account of its own', false); continue; }
      t.hederaTx = 'sending';
      try { const id = await provisioner.transfer({ fromId: u.hedera.accountId, keyHex: decryptField(encKey, u.hedera.keyEnc), toId: r.hederaAccountId, units: t.amount }); t.hederaTx = id; t.providerRef = id; t.memo = `${t.memo || 'Payment'} · on Hedera: ${id}`; }
      catch (e) { app.eng.failTxn(t, `The Hedera transfer failed: ${String(e.message || e).slice(0, 140)}. Nothing was sent.`, false); }
    }
  };
  const sandboxTimer = live && !chain ? setInterval(() => exclusive(async () => { tick(); await settleHederaPayouts(); app.eng.processProvider(); await save(); }), 3000) : null;
  // Daily jobs in live mode (agents, unlock checks, schedules) once per calendar day.
  const dailyTimer = live ? setInterval(() => exclusive(async () => {
    tick();
    const day = app.eng.today;
    if (app.state.lastDaily === day) return;
    app.state.lastDaily = day;
    const { runAllAgents } = await import('../src/engine/agents.js');
    app.eng.runScheduled((e) => runAllAgents(e));
    await save();
  }), 10 * 60e3) : null;

  // Autonomous Treasury Agent on Hedera (master spec): wired by a factory so local-simulation and testnet
  // stacks share one server. The factory returns { runtime, payments, hcs, economyHcs, info, close }.
  agent = opts.agent ? await opts.agent({ getApp: () => app, exclusive, save, log }) : null;
  app.state.platform = platformInfo();
  if (agent?.runtime && !opts.manualRuntime) agent.runtime.start(Number(env.AGENT_TICK_MS || 15000));

  // Sanctions / watch-list (PRD §18.1): JSON {"names": [...], "addresses": [...]} or one entry per line.
  if (env.SANCTIONS_FILE) {
    const { setScreeningList } = await import('../src/engine/engine.js');
    const raw = fs.readFileSync(env.SANCTIONS_FILE, 'utf8');
    let list; try { list = JSON.parse(raw); } catch { const lines = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean); list = { names: lines.filter((x) => !/^0x[0-9a-f]{40}$/i.test(x)), addresses: lines.filter((x) => /^0x[0-9a-f]{40}$/i.test(x)) }; }
    setScreeningList(list); log(`screening list loaded: ${list.names?.length || 0} names, ${list.addresses?.length || 0} addresses`);
  }

  // External notification channel (PRD §19.1): signed webhook to an SMS / WhatsApp / email gateway.
  const notifyTimer = env.NOTIFY_WEBHOOK_URL ? setInterval(async () => {
    const pending = app.state.notifications.filter((n) => !n.delivered).slice(0, 50);
    if (!pending.length) return;
    const body = JSON.stringify({ type: 'agapay.notifications', notifications: pending.map(({ id, accountId, at, title, body: text, kind }) => ({ id, accountId, at, title, body: text, kind })) });
    const { createHmac } = await import('node:crypto');
    try {
      const r = await fetch(env.NOTIFY_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Agapay-Signature': createHmac('sha256', env.NOTIFY_WEBHOOK_SECRET || '').update(body).digest('hex') }, body, signal: AbortSignal.timeout(8000) });
      if (r.ok) await exclusive(async () => { for (const n of pending) n.delivered = true; await save(); });
    } catch (e) { log(`notify webhook: ${e.message}`); }
  }, Number(env.NOTIFY_INTERVAL_MS || 5000)) : null;

  // ---------------- helpers
  const send = (res, code, body, type = 'application/json', extra = {}) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const fail = (res, status, code, message) => { if (res.headersSent) { res.end(); return; } send(res, status, { ok: false, error: { code, message } }); };
  const readRaw = (req, limit = 1e6) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, 'TOO_LARGE', 'Request body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
  const readBody = async (req) => {
    const raw = await readRaw(req);
    if (!raw.length) return {};
    try { const v = JSON.parse(raw.toString('utf8')); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(); return v; } catch { throw new HttpError(400, 'BAD_JSON', 'Request body must be a JSON object'); }
  };
  const ipOf = (req) => (req.socket.remoteAddress || '') + '';
  function currentUser(req, url) {
    if (live) {
      const token = parseCookies(req.headers.cookie).agapay_sid;
      const uid = sessions.resolve(token);
      if (!uid || !app.state.users.some((u) => u.id === uid)) throw new HttpError(401, 'AUTH', 'Please sign in');
      return uid;
    }
    const uid = req.headers['x-user-id'] || url.searchParams.get('user') || '';
    if (!app.state.users.some((u) => u.id === uid)) throw new HttpError(401, 'AUTH', 'Unknown or missing user (send the X-User-Id header)');
    return uid;
  }
  const requireMethod = (req, m) => { if (req.method !== m) throw new HttpError(405, 'METHOD_NOT_ALLOWED', `Use ${m}`); };
  // CSRF defence for cookie sessions: state-changing requests must carry a custom header (cannot be sent cross-site without CORS).
  const requireCsrf = (req) => { if (live && req.method !== 'GET' && req.headers['x-agapay'] !== '1') throw new HttpError(403, 'CSRF', 'Missing X-Agapay header'); };
  const run = (fn) => exclusive(async () => { tick(); const r = await fn(); if (r?.ok !== false) await save(); return r; });

  let banksCache = null;
  async function banks() {
    if (!paycrest) return (await import('./providers/paycrest-mock.js')).MOCK_INSTITUTIONS;
    if (!banksCache || Date.now() - banksCache.at > 6 * 3600e3) banksCache = { at: Date.now(), list: await paycrest.institutions('NGN') };
    return banksCache.list;
  }

  // ---------------- request handler
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/api/health') return send(res, 200, { ok: true, mode, demo, today: app.eng.today, store: store.kind, chain: !!chain, paycrest: !!paycrest, llm: !!env.ANTHROPIC_API_KEY, indexedBlock: app.state.chainCursor?.block ?? null });
      if (url.pathname === '/api/config') return send(res, 200, { ok: true, result: { ...platformInfo(), demo } });

      // ---- auth (live)
      if (url.pathname === '/api/auth/signup') {
        requireMethod(req, 'POST'); requireCsrf(req);
        if (!live) throw new HttpError(404, 'NOT_FOUND', 'Sign-up is available in live mode');
        if (!signupThrottle.check(ipOf(req))) throw new HttpError(429, 'RATE_LIMITED', 'Too many sign-ups from this address. Try again later.');
        const b = await readBody(req);
        let passwordHash; try { passwordHash = hashPassword(b.password); } catch (e) { throw new HttpError(422, 'VALIDATION', e.message); }
        const r = await run(async () => app.register({ name: b.name, email: b.email, passwordHash, platformAdmin: adminEmails.has(String(b.email || '').trim().toLowerCase()), settlement: chain ? 'chain' : 'simulated' }));
        signupThrottle.fail(ipOf(req));
        if (!r.ok) return fail(res, STATUS[r.error.code] || 422, r.error.code, r.error.message);
        // Testnet sandbox only (opt-in): identity checks are waived so people can try the whole app. Never enable this with real money.
        if (env.AGAPAY_SANDBOX_AUTO_KYC === '1' && !chain) await exclusive(async () => { const nu = app.state.users.find((x) => x.id === r.result.user.id); if (nu) { nu.kyc = 'verified'; nu.kycWaived = 'testnet sandbox'; r.result.user.kyc = 'verified'; } });
        const token = sessions.create(r.result.user.id); await exclusive(save); provisionHedera(r.result.user.id);
        return send(res, 201, { ok: true, result: { user: r.result.user } }, 'application/json', { 'Set-Cookie': sessionCookie(token, { secure: secureCookie }) });
      }
      if (url.pathname === '/api/auth/login') {
        requireMethod(req, 'POST'); requireCsrf(req);
        if (!live) throw new HttpError(404, 'NOT_FOUND', 'Login is available in live mode');
        const b = await readBody(req);
        const email = String(b.email || '').trim().toLowerCase();
        const key = `${ipOf(req)}|${email}`;
        if (!loginThrottle.check(key)) throw new HttpError(429, 'RATE_LIMITED', 'Too many attempts. Wait 15 minutes and try again.');
        const u = app.state.users.find((x) => x.email.toLowerCase() === email);
        const ok = u ? verifyPassword(b.password, u.passwordHash) : burnPasswordCheck(b.password) && false;
        if (!ok) { loginThrottle.fail(key); throw new HttpError(401, 'AUTH', 'Email or password is incorrect'); }
        loginThrottle.reset(key);
        app.eng.acceptInvitations(u);
        const token = sessions.create(u.id); await exclusive(save);
        return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': sessionCookie(token, { secure: secureCookie }) });
      }
      if (url.pathname === '/api/hedera/retry') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url); const u = app.state.users.find((x) => x.id === uid);
        if (!provisioner) throw new HttpError(503, 'HEDERA', 'Hedera accounts are not enabled on this server');
        if (u.hedera?.status === 'ready' || u.hedera?.status === 'creating') return send(res, 200, { ok: true, result: { status: u.hedera.status } });
        provisionHedera(uid); return send(res, 202, { ok: true, result: { status: 'creating' } });
      }
      if (url.pathname === '/api/hedera/export-key') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url); const u = app.state.users.find((x) => x.id === uid); const b = await readBody(req);
        const key = `${ipOf(req)}|export|${uid}`;
        if (!loginThrottle.check(key)) throw new HttpError(429, 'RATE_LIMITED', 'Too many attempts. Wait 15 minutes and try again.');
        if (u.hedera?.status !== 'ready') throw new HttpError(404, 'HEDERA', 'You do not have a Hedera account yet');
        if (!verifyPassword(b.password, u.passwordHash)) { loginThrottle.fail(key); throw new HttpError(401, 'AUTH', 'Password is incorrect'); }
        loginThrottle.reset(key);
        return send(res, 200, { ok: true, result: { accountId: u.hedera.accountId, network: u.hedera.network, privateKeyHex: decryptField(encKey, u.hedera.keyEnc), keyType: 'ECDSA secp256k1 (hex)' } });
      }
      if (url.pathname === '/api/auth/logout') {
        requireMethod(req, 'POST'); requireCsrf(req);
        sessions.destroy(parseCookies(req.headers.cookie).agapay_sid); await exclusive(save);
        return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': clearCookie(secureCookie) });
      }

      // ---- reads
      if (url.pathname === '/api/me') {
        let uid;
        try { uid = currentUser(req, url); } catch (e) { if (!live && !req.headers['x-user-id'] && !url.searchParams.get('user')) uid = app.state.users[0]?.id; else throw e; }
        tick();
        return send(res, 200, { ok: true, result: app.me(uid) });
      }
      if (url.pathname === '/api/view') {
        const uid = currentUser(req, url); tick();
        try { return send(res, 200, { ok: true, result: app.view(uid, url.searchParams.get('account')) }); } catch (e) { return fail(res, STATUS[e.code] || 422, e.code || 'ERROR', e.message); }
      }
      if (url.pathname === '/api/admin') {
        const uid = currentUser(req, url);
        try { return send(res, 200, { ok: true, result: app.adminView(uid) }); } catch (e) { return fail(res, STATUS[e.code] || 403, e.code || 'FORBIDDEN', e.message); }
      }
      if (url.pathname === '/api/admin/approve-loan') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url);
        if (!app.state.users.find((u) => u.id === uid)?.platformAdmin) throw new HttpError(403, 'FORBIDDEN', 'Platform lending desk access required');
        if (!chain?.operator) throw new HttpError(503, 'CHAIN', 'No chain configured');
        const b = await readBody(req);
        const loan = (app.state.chainLoans || []).find((l) => l.id === String(b.loanId));
        if (!loan || loan.status !== 'requested') throw new HttpError(409, 'LOAN', 'Loan is not awaiting approval');
        const borrower = app.state.accounts.find((a) => a.id === loan.borrowerAccountId);
        const lenderAcc = app.state.accounts.find((a) => a.id === loan.lenderAccountId);
        if (!borrower || !lenderAcc || !app.eng.isVerified(borrower) || !app.eng.isVerified(lenderAcc)) throw new HttpError(422, 'LOAN', 'Both parties must be KYC/KYB-verified Agapay accounts');
        const ownersOf = (acc) => acc.ownerType === 'user' ? [acc.ownerId] : app.state.memberships.filter((m) => m.orgId === acc.ownerId && m.role === 'owner').map((m) => m.userId);
        if (ownersOf(borrower).some((x) => ownersOf(lenderAcc).includes(x))) throw new HttpError(422, 'LOAN', 'Borrower and lender share a beneficial owner (self-dealing)');
        try { await chain.send(() => chain.treasury.approveLoan(loan.id)); } catch (e) { throw new HttpError(422, 'LOAN', e.message); }
        if (runtime) await runtime.index();
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/api/banks') { currentUser(req, url); return send(res, 200, { ok: true, result: await banks() }); }
      if (url.pathname === '/api/banks/verify') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url);
        if (!verifyThrottle.check(uid)) throw new HttpError(429, 'RATE_LIMITED', 'Too many lookups. Try again later.');
        verifyThrottle.fail(uid);
        const b = await readBody(req);
        if (!/^\d{10}$/.test(String(b.accountIdentifier || ''))) throw new HttpError(422, 'VALIDATION', 'Account numbers have 10 digits');
        if (!paycrest) return send(res, 200, { ok: true, result: { accountName: null, simulated: true } });
        try { return send(res, 200, { ok: true, result: { accountName: await paycrest.verifyAccount(b.institution, b.accountIdentifier) } }); } catch (e) { throw new HttpError(422, 'BANK_LOOKUP', e.message); }
      }

      // ---- commands
      if (url.pathname === '/api/command') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url);
        const body = await readBody(req);
        if (typeof body.command !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'command is required');
        if (body.payload !== undefined && (typeof body.payload !== 'object' || body.payload === null || Array.isArray(body.payload))) throw new HttpError(400, 'BAD_REQUEST', 'payload must be an object');
        if (!demo && DEMO_COMMANDS.has(body.command)) throw new HttpError(403, 'DEMO_DISABLED', 'Demo controls are disabled on this server');
        let payload = body.payload || {};
        const trusted = {};
        // Server-side evidence for sensitive commands (never trusted from the client).
        if (body.command === 'submitKyc') {
          const bvn = String(payload.bvn || '').replace(/\s/g, ''); const nin = String(payload.nin || '').replace(/\s/g, '');
          if (!/^\d{11}$/.test(bvn)) throw new HttpError(422, 'VALIDATION', 'BVN must be 11 digits');
          if (!/^\d{11}$/.test(nin)) throw new HttpError(422, 'VALIDATION', 'NIN must be 11 digits');
          Object.assign(trusted, { bvnLast4: bvn.slice(-4), ninLast4: nin.slice(-4), encrypted: encryptField(encKey, JSON.stringify({ bvn, nin })) });
        }
        if (body.command === 'addRecipient' && payload.institution && !payload.network) {
          const acc = app.state.accounts.find((a) => a.id === payload.accountId);
          if (acc?.settlement === 'chain') {
            if (!paycrest) throw new HttpError(503, 'PAYCREST', 'Paycrest is not configured on this server');
            try { trusted.resolvedName = await paycrest.verifyAccount(payload.institution, payload.accountNumber); } catch (e) { throw new HttpError(422, 'BANK_LOOKUP', `Bank account check failed: ${e.message}`); }
            if (!trusted.resolvedName) trusted.resolvedName = String(payload.name || '').trim(); // corridor without name lookup
          }
        }
        if (body.command === 'ask' && env.ANTHROPIC_API_KEY && !payload.intent) {
          const c = await classifyWithClaude(payload.message).catch(() => null);
          if (c) payload = { ...payload, intent: c.intent, args: c.args };
        }
        const out = await run(async () => app.dispatch(uid, body.command, payload, trusted));
        return send(res, out.ok ? 200 : STATUS[out.error.code] || 422, out);
      }
      if (url.pathname === '/api/query') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url);
        const body = await readBody(req);
        const r = app.query(uid, body.name, body.params || {});
        return send(res, r.ok ? 200 : STATUS[r.error.code] || 422, r);
      }

      // ---- wallet linking (proof of ownership by signature)
      if (url.pathname === '/api/wallet/challenge') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url); const b = await readBody(req);
        if (!chain) throw new HttpError(503, 'CHAIN', 'No chain configured');
        const acc = app.state.accounts.find((a) => a.id === b.accountId);
        if (!acc || app.eng.roleFor(uid, acc) !== 'owner') throw new HttpError(403, 'FORBIDDEN', 'Only the account owner can link a wallet');
        if (!/^0x[0-9a-fA-F]{40}$/.test(String(b.address || ''))) throw new HttpError(422, 'VALIDATION', 'Invalid wallet address');
        return send(res, 200, { ok: true, result: challenges.issue(uid, acc.id, b.address, { chainId: chain.chainId }) });
      }
      if (url.pathname === '/api/wallet/verify') {
        requireMethod(req, 'POST'); requireCsrf(req);
        const uid = currentUser(req, url); const b = await readBody(req);
        const c = challenges.verify(String(b.nonce || ''), String(b.signature || ''), uid);
        if (!c) throw new HttpError(401, 'SIGNATURE', 'Signature did not match the wallet, or the challenge expired');
        const salt = ChainClient.saltFor(c.accountId);
        const r = await run(async () => app.dispatchSystem('walletVerified', { accountId: c.accountId, address: c.address, salt }));
        if (!r.ok) return fail(res, 422, r.error.code, r.error.message);
        return send(res, 200, { ok: true, result: { salt, treasury: chain.treasuryAddress, expectedAccountId: ChainClient.chainAccountId(c.address, salt) } });
      }

      // ---- Paycrest webhooks (raw-body HMAC-SHA256 verification)
      if (url.pathname === '/api/webhooks/paycrest') {
        requireMethod(req, 'POST');
        const raw = await readRaw(req);
        if (!paycrest || !verifyPaycrestSignature(raw, req.headers['x-paycrest-signature'], env.PAYCREST_API_SECRET)) return fail(res, 401, 'SIGNATURE', 'Invalid signature');
        let evt; try { evt = JSON.parse(raw.toString('utf8')); } catch { return fail(res, 400, 'BAD_JSON', 'Invalid JSON'); }
        send(res, 200, { ok: true }); // acknowledge first, as Paycrest recommends
        if (runtime) runtime.paycrestWebhook(evt).catch((e) => log(`webhook processing: ${e.message}`));
        return;
      }

      // ---- zero-knowledge proofs (PRD §18.3)
      if (url.pathname.startsWith('/api/zk/')) {
        requireCsrf(req);
        const zk = await import('../zk/lib.mjs');
        if (!zk.available()) throw new HttpError(503, 'ZK', 'ZK keys are not built on this server (npm run zk:setup)');
        const uid = currentUser(req, url);
        const user = app.state.users.find((u) => u.id === uid);
        const body = req.method === 'POST' ? await readBody(req) : {};
        if (url.pathname === '/api/zk/snapshot') {
          requireMethod(req, 'POST');
          if (!user.platformAdmin && !demo) throw new HttpError(403, 'FORBIDDEN', 'Platform access required');
          const entries = app.state.accounts.map((a) => ({ accountId: a.id, balance: BigInt(Math.max(0, app.eng.operatingBalance(a.id, a.assets.includes('USDC') ? 'USDC' : a.assets[0]) + app.state.vaults.filter((v) => v.accountId === a.id && v.asset === 'USDC').reduce((s, v) => s + app.eng.vaultBalance(v), 0))) }));
          const snap = await zk.buildBalanceSnapshot(entries);
          let tx = null;
          if (chain?.attestations && chain.operator) { try { const t = await chain.attestations.publishSnapshot(snap.root); tx = (await t.wait()).hash; } catch (e) { log(`publishSnapshot: ${e.shortMessage || e.message}`); } }
          await run(async () => {
            app.state.zkCredentials = {};
            for (const c of snap.credentials) app.state.zkCredentials[c.accountId] = encryptField(encKey, JSON.stringify(c, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
            app.state.platform.snapshot = { root: snap.root.toString(), at: new Date().toISOString(), accounts: entries.length, tx };
            return { ok: true };
          });
          return send(res, 200, { ok: true, result: app.state.platform.snapshot });
        }
        if (url.pathname === '/api/zk/prove-threshold') {
          requireMethod(req, 'POST');
          const acc = app.state.accounts.find((a) => a.id === body.accountId);
          if (!acc || !app.eng.can({ type: 'user', id: uid }, acc, 'pay')) throw new HttpError(403, 'FORBIDDEN', 'You cannot create proofs for this account');
          const blob = app.state.zkCredentials?.[acc.id];
          if (!blob) throw new HttpError(409, 'ZK', 'No balance snapshot includes this account yet');
          const { decryptField } = await import('./auth.js');
          const c = JSON.parse(decryptField(encKey, blob));
          const cred = { ...c, balance: BigInt(c.balance), salt: BigInt(c.salt), accountSecret: BigInt(c.accountSecret), pathElements: c.pathElements.map(BigInt) };
          const threshold = BigInt(body.threshold);
          if (threshold <= 0n) throw new HttpError(422, 'VALIDATION', 'Threshold must be positive');
          const context = await zk.contextFor(String(body.context || 'agapay'));
          try {
            const p = await zk.proveThreshold(cred, BigInt(app.state.platform.snapshot.root), threshold, context);
            return send(res, 200, { ok: true, result: { kind: 'balance_threshold', proof: p.proof, publicSignals: p.publicSignals, statement: `An Agapay account in snapshot ${app.state.platform.snapshot.root.slice(0, 12)}… holds at least ${format(Number(threshold), 'USDC')}`, context: String(body.context || 'agapay') } });
          } catch (e) { throw new HttpError(422, 'ZK', e.message); }
        }
        if (url.pathname === '/api/zk/verify') {
          requireMethod(req, 'POST');
          const kind = body.kind === 'solvency' ? 'solvency' : 'balance_threshold';
          let valid = false; try { valid = await zk.verify(kind, body.proof, body.publicSignals); } catch { valid = false; }
          let onchain = null;
          if (valid && kind === 'balance_threshold' && chain?.attestations) {
            const cd = zk.toCalldata(body.proof);
            try { onchain = await chain.attestations.checkEligibility(body.publicSignals[0], body.publicSignals[1], body.publicSignals[2], cd.a, cd.b, cd.c); } catch (e) { onchain = false; }
          }
          const snapshotKnown = kind === 'balance_threshold' ? body.publicSignals?.[0] === app.state.platform?.snapshot?.root : true;
          return send(res, 200, { ok: true, result: { valid, onchain, snapshotKnown, threshold: kind === 'balance_threshold' ? body.publicSignals?.[1] : null } });
        }
        if (url.pathname === '/api/zk/solvency') {
          requireMethod(req, 'POST');
          if (!user.platformAdmin && !demo) throw new HttpError(403, 'FORBIDDEN', 'Platform access required');
          const balances = app.state.accounts.filter((a) => a.assets.includes('USDC')).map((a) => BigInt(Math.max(0, app.eng.operatingBalance(a.id, 'USDC') + app.state.vaults.filter((v) => v.accountId === a.id && v.asset === 'USDC').reduce((s, v) => s + app.eng.vaultBalance(v), 0))));
          if (balances.length > zk.SOLVENCY_N) throw new HttpError(422, 'ZK', `This build proves up to ${zk.SOLVENCY_N} accounts per batch`);
          const reserves = chain ? BigInt(await chain.treasuryBalance()) : balances.reduce((s, b) => s + b, 0n);
          let p; try { p = await zk.proveSolvency(balances, reserves); } catch (e) { throw new HttpError(422, 'ZK', `Cannot prove solvency: ${e.message}`); }
          let tx = null;
          if (chain?.attestations && chain.operator) {
            const cd = zk.toCalldata(p.proof);
            try { const t = await chain.attestations.proveSolvency(p.publicSignals[0], balances.length, cd.a, cd.b, cd.c); tx = (await t.wait()).hash; } catch (e) { log(`proveSolvency: ${e.shortMessage || e.message}`); }
          }
          const liabilities = balances.reduce((s, b) => s + b, 0n);
          await run(async () => { app.state.platform.solvency = { commitmentsRoot: p.commitmentsRoot.toString(), reserves: reserves.toString(), accounts: balances.length, at: new Date().toISOString(), tx, proof: p.proof, publicSignals: p.publicSignals, coverageBps: liabilities > 0n ? Number((reserves * 10000n) / liabilities) : null }; return { ok: true }; });
          return send(res, 200, { ok: true, result: app.state.platform.solvency });
        }
        throw new HttpError(404, 'NOT_FOUND', 'Unknown ZK route');
      }

      // ---- reports (PRD §20): CSV exports
      const rep = url.pathname.match(/^\/api\/reports\/(transactions|journal|obligations|invoices|trial-balance)\.csv$/);
      if (rep) {
        const uid = currentUser(req, url);
        const v = app.view(uid, url.searchParams.get('account'));
        const esc = (x) => { const s = String(x ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
        const amt = (u, a) => format(u, a).replace(/[^0-9.-]/g, '');
        const rows = {
          transactions: [['id', 'date', 'type', 'status', 'asset', 'amount', 'movement', 'memo', 'initiated_by', 'reference'], ...v.transactions.map((t) => [t.id, t.createdAt, t.type, t.status, t.asset, amt(t.amount, t.asset), t.label, t.memo, t.initiator, t.providerRef])],
          journal: [['entry', 'date', 'txn', 'memo', 'ledger_account', 'debit', 'credit', 'asset'], ...v.journal.flatMap((j) => j.lines.map((l) => [j.id, j.at, j.txnId, j.memo, v.trialBalance.rows.find((r) => r.id === l.gl)?.name, amt(l.debit, j.asset), amt(l.credit, j.asset), j.asset]))],
          obligations: [['id', 'name', 'category', 'due', 'asset', 'amount', 'paid', 'outstanding', 'reserved', 'status'], ...v.obligations.map((o) => [o.id, o.name, o.category, o.dueDate, o.asset, amt(o.amount, o.asset), amt(o.paid, o.asset), amt(o.outstanding, o.asset), amt(o.reserved, o.asset), o.status])],
          invoices: [['number', 'customer', 'issued', 'due', 'asset', 'amount', 'paid', 'outstanding', 'status'], ...v.invoices.map((i) => [i.number, i.customer?.name, i.issuedAt, i.dueDate, i.asset, amt(i.amount, i.asset), amt(i.paid, i.asset), amt(i.outstanding, i.asset), i.overdue ? 'overdue' : i.status])],
          'trial-balance': [['ledger_account', 'type', 'asset', 'debits', 'credits', 'balance'], ...v.trialBalance.rows.map((r) => [r.name, r.type, r.asset, amt(r.debits, r.asset), amt(r.credits, r.asset), amt(r.balance, r.asset)])],
        }[rep[1]];
        return send(res, 200, rows.map((r) => r.map(esc).join(',')).join('\n'), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="agapay-${rep[1]}-${app.eng.today}.csv"` });
      }

      if (url.pathname === '/api/reset') {
        requireMethod(req, 'POST');
        if (!demo || live) throw new HttpError(403, 'DEMO_DISABLED', 'Reset is disabled on this server');
        await exclusive(async () => { app = seedDemo(today9()); app.state.platform = platformInfo(); await save(); });
        return send(res, 200, { ok: true });
      }
      if ((await handleAgentRoutes({ req, res, url, send, readBody, currentUser, requireCsrf, HttpError, exclusive, save, getApp: () => app, agent })) !== false) return;
      if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'NOT_FOUND', 'Unknown API route');
      if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Use GET');
      // static: /src/* (shared engine) and public/*
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'BAD_PATH', 'Malformed path'); }
      if (pathname.includes('\0')) throw new HttpError(400, 'BAD_PATH', 'Malformed path');
      const rel = pathname === '/' ? '/public/index.html' : pathname.startsWith('/src/') ? pathname : `/public${pathname}`;
      const file = path.normalize(path.join(ROOT, rel));
      const allowed = [path.join(ROOT, 'public') + path.sep, path.join(ROOT, 'src') + path.sep];
      if (!allowed.some((dir) => file.startsWith(dir))) return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
    } catch (e) {
      if (e instanceof HttpError) return fail(res, e.status, e.code, e.message);
      log(e);
      return fail(res, 500, 'INTERNAL', 'Internal error');
    }
  });

  return new Promise((resolve) => {
    const onListen = () => {
      const actual = server.address().port;
      log(`Agapay ${mode} on http://localhost:${actual}  (store: ${store.kind}; chain: ${chain ? `${chain.network} ${chain.treasuryAddress}` : 'off'}; paycrest: ${paycrest ? 'on' : 'off'}; demo controls ${demo ? 'on' : 'off'})`);
      resolve({
        server, port: actual, runtime, get app() { return app; }, store,
        agent, close: async () => { runtime?.stop(); agent?.runtime?.stop(); await agent?.close?.(); clearInterval(sandboxTimer); clearInterval(hederaSyncTimer); clearInterval(dailyTimer); clearInterval(notifyTimer); await new Promise((r) => server.close(r)); await queue; await store.close(); },
      });
    };
    const bindHost = opts.host || env.AGAPAY_BIND_HOST; if (bindHost) server.listen(port, bindHost, onListen); else server.listen(port, onListen);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((e) => { console.error(e.message); process.exit(1); });
}
