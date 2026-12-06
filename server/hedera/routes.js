// HTTP surface for the treasury agent and the agent economy (master spec §80–88, adapted to this server).
import { treasuryHealthReport } from './services.js';
import { digest } from './hcs.js';
import { ACTIONS } from '../../src/engine/treasury-agent.js';
import { toUnits } from '../../src/engine/money.js';

export async function handleAgentRoutes(ctx) {
  const { req, res, url, send, readBody, currentUser, requireCsrf, HttpError, exclusive, save, agent } = ctx;
  const p = url.pathname;
  if (p === '/.well-known/agent-registration.json' && agent?.identity) {
    const app0 = ctx.getApp(); const id = agent.identity;
    const doc = (await import('./identity.js')).registrationDocument({ ...id, baseUrl: id.baseUrl || `http://${req.headers.host}`, services: app0.eng.economyView().services });
    return send(res, 200, doc);
  }
  if (p === '/api/agent/identity' && agent?.identity) return send(res, 200, { ok: true, result: agent.identity });
  if (!p.startsWith('/api/agent') && !p.startsWith('/api/x402') && !p.startsWith('/api/mpp') && p !== '/api/capacity/verify' && p !== '/api/economy' && p !== '/api/hcs') return false;
  const app = ctx.getApp(); const eng = app.eng;
  if (!agent?.runtime) throw new HttpError(503, 'AGENT', 'The treasury agent is not configured on this server');
  const { runtime, payments, hcs, economyHcs } = agent;
  const actorFor = (uid) => ({ type: 'user', id: uid });
  const firstDefi = () => [...runtime.defi.values()][0];
  const mapErr = (e) => new HttpError(e.code === 'FORBIDDEN' ? 403 : e.code === 'NOT_FOUND' ? 404 : 422, e.code || 'AGENT', e.message);

  // ------------------------------------------------------------ public: economy & audit trail
  if (p === '/api/economy' && req.method === 'GET') return send(res, 200, { ok: true, result: { ...eng.economyView(), decisionTopic: hcs?.topicId || null, economyTopic: economyHcs?.topicId || null, hcsKind: hcs?.kind || null } });
  // Sanitised, read-only snapshot for the public landing page: no members, no emails, no keys, nothing that is not already on-chain or in the public books.
  if (p === '/api/agent/public' && req.method === 'GET') {
    const accId = [...runtime.defi.keys()][0]; const v = accId ? eng.agentView(accId) : null;
    if (!v) throw new HttpError(503, 'AGENT', 'Agent not ready');
    const e = eng.economyView();
    return send(res, 200, { ok: true, result: {
      network: v.network, explorer: v.explorer, vault: v.vault, owner: v.owner, agent: v.agent, status: v.status,
      mandate: v.mandate ? { version: v.mandate.version, expiresAt: v.mandate.expiresAt || null, maxSlippageBps: v.mandate.maxSlippageBps ?? null } : null,
      metrics: v.metrics, reconciliationMatched: (v.reconciliation || []).filter((r) => r.status === 'matched').length,
      decisions: (v.decisions || []).slice(0, 12).map((d) => ({ id: d.id, at: d.at, trigger: d.trigger, outcome: d.outcome, summary: String(d.reasonSummary || '').slice(0, 220), action: d.chosen?.action || null, execution: d.execution ? { status: d.execution.status, txHash: d.execution.txHash || null, explorer: d.execution.explorer || null, error: d.execution.error ? String(d.execution.error).slice(0, 120) : null } : null, anchor: d.anchor || null })),
      economy: { revenue: e.summary.revenue, builderRevenue: e.summary.builderRevenue, expenses: e.summary.expenses, net: e.summary.net, customers: e.summary.customers },
      topics: { decisions: hcs?.topicId || null, economy: economyHcs?.topicId || null },
    } });
  }
  if (p === '/api/hcs' && req.method === 'GET') return send(res, 200, { ok: true, result: { topicId: hcs?.topicId, kind: hcs?.kind, messages: hcs?.messages ? hcs.messages().slice(-100).reverse() : null } });
  if (p === '/api/x402/services' && req.method === 'GET') return send(res, 200, { ok: true, result: { network: payments?.network, payTo: payments?.payTo, asset: payments?.asset, services: eng.economyView().services } });

  // ------------------------------------------------------------ private payment-capacity proofs (ZK), sold over x402
  if (p === '/api/x402/services/capacity-proof' && req.method === 'GET') {
    if (!payments) throw new HttpError(503, 'PAYMENTS', 'Agent payments are not configured');
    const grantId = url.searchParams.get('grant'); const ref = String(url.searchParams.get('ref') || '').slice(0, 64);
    const amount = Math.round(Number(url.searchParams.get('amount')) * 1e6);
    if (!ref) throw new HttpError(422, 'VALIDATION', 'Pass ?ref=<your invoice reference>');
    const chk = eng.checkCapacityRequest(grantId, amount);
    if (!chk.ok) throw new HttpError(chk.code === 'NOT_FOUND' ? 404 : 422, chk.code, chk.reason);
    // Decide BEFORE charging: a counterparty never pays for a proof that cannot exist.
    if (eng.coverableAmount(chk.grant.accountId) < amount) {
      await exclusive(async () => { app.dispatchSystem('capacityAttempt', { grantId, amount, ok: false }); await save(); });
      throw new HttpError(409, 'CANNOT_ATTEST', 'The business cannot attest this amount right now. You were not charged; no balance information is disclosed.');
    }
    let svc; try { svc = eng.priceFor('capacity-proof'); } catch (e) { throw mapErr(e); }
    const pr = await payments.paymentRequired(`${p}?grant=${grantId}&amount=${amount / 1e6}&ref=${encodeURIComponent(ref)}`, `Payment-capacity proof for ${chk.grant.counterparty}`, svc.price);
    const sig = req.headers['payment-signature'];
    if (!sig) { res.setHeader('PAYMENT-REQUIRED', pr.header); return send(res, 402, pr.body); }
    const st = await payments.settle(sig, pr.reqs);
    if (!st.ok) { res.setHeader('PAYMENT-REQUIRED', pr.header); return send(res, 402, { ...pr.body, error: st.error }); }
    let payment;
    await exclusive(async () => { const r = app.dispatchSystem('economyPaymentVerified', { serviceId: svc.id, payer: String(st.payer || 'unknown'), asset: 'USDC', amount: st.amount, usd: st.amount / 1e6, txId: st.transaction, network: st.network, request: { grant: grantId, amount, ref } }); if (!r.ok) throw new HttpError(422, r.error.code, r.error.message); payment = r.result; await save(); });
    const { issueCapacityProof } = await import('./capacity.js');
    const out = await issueCapacityProof({ app, hcs, grant: chk.grant, amount, ref });
    await exclusive(async () => {
      app.dispatchSystem('capacityAttempt', { grantId, amount, ok: out.ok, proofRef: payment.id });
      if (out.ok) { (app.state.capacityRoots ||= []).push({ root: out.root, anchor: out.anchor }); app.dispatchSystem('economyServiceDelivered', { paymentId: payment.id, outputHash: digest(out.publicSignals) }); }
      await save();
    });
    res.setHeader('PAYMENT-RESPONSE', st.header);
    return send(res, 200, { ok: true, result: { ...out, receipt: { paymentId: payment.id, transaction: st.transaction, url: payments.txUrl(st.transaction), amount: st.amount } } });
  }
  if (p === '/api/capacity/verify' && req.method === 'POST') {
    const b = await readBody(req);
    const { verifyCapacityProof } = await import('./capacity.js');
    const r = await verifyCapacityProof({ hcs, ...b, anchoredRoots: new Set((app.state.capacityRoots || []).map((x) => x.root)) });
    return send(res, 200, { ok: true, result: r });
  }

  // ------------------------------------------------------------ x402 paywall: the agent sells its services
  const m = /^\/api\/x402\/services\/([a-z0-9-]+)$/.exec(p);
  if (m && req.method === 'GET') {
    if (!payments) throw new HttpError(503, 'PAYMENTS', 'Agent payments are not configured');
    let svc; try { svc = eng.priceFor(m[1]); } catch (e) { throw mapErr(e); }
    const target = url.searchParams.get('target');
    if (!/^0x[0-9a-fA-F]{40}$/.test(target || '')) throw new HttpError(422, 'VALIDATION', 'Pass ?target=<EVM address> to analyse');
    const pr = await payments.paymentRequired(`${url.origin || ''}${p}?target=${target}`, `${svc.name} for ${target}`, svc.price);
    const sig = req.headers['payment-signature'];
    if (!sig) { res.setHeader('PAYMENT-REQUIRED', pr.header); return send(res, 402, pr.body); }
    // Build the report BEFORE settling, so a payer is never charged for a service that cannot be delivered.
    let report;
    try { report = await treasuryHealthReport(firstDefi(), target); } catch (e) { throw new HttpError(502, 'UPSTREAM', `Could not read chain data; you were not charged (${e.message})`); }
    const st = await payments.settle(sig, pr.reqs);
    if (!st.ok) { res.setHeader('PAYMENT-REQUIRED', pr.header); return send(res, 402, { ...pr.body, error: st.error }); }
    let payment;
    await exclusive(async () => { const r = app.dispatchSystem('economyPaymentVerified', { serviceId: svc.id, payer: String(st.payer || 'unknown'), asset: 'USDC', amount: st.amount, usd: st.amount / 1e6, txId: st.transaction, network: st.network, request: { target } }); if (!r.ok) throw new HttpError(422, r.error.code, r.error.message); payment = r.result; await save(); });
    if (svc.id === 'defi-opportunity-scan') report.report = 'Agapay DeFi Opportunity Scan';
    const outputHash = digest(report);
    await exclusive(async () => { app.dispatchSystem('economyServiceDelivered', { paymentId: payment.id, outputHash }); await save(); });
    res.setHeader('PAYMENT-RESPONSE', st.header);
    return send(res, 200, { ok: true, result: { ...report, receipt: { paymentId: payment.id, transaction: st.transaction, url: payments.txUrl(st.transaction), amount: st.amount, asset: payments.asset, network: st.network, outputHash } } });
  }

  // ------------------------------------------------------------ MPP: same services over the Machine Payments Protocol
  const mm = /^\/api\/mpp\/services\/([a-z0-9-]+)$/.exec(p);
  if (mm && req.method === 'GET') {
    if (!agent.mpp) throw new HttpError(503, 'PAYMENTS', 'MPP is not configured on this network');
    let svc; try { svc = eng.priceFor(mm[1]); } catch (e) { throw mapErr(e); }
    const target = url.searchParams.get('target');
    if (!/^0x[0-9a-fA-F]{40}$/.test(target || '')) throw new HttpError(422, 'VALIDATION', 'Pass ?target=<EVM address> to analyse');
    const { sendFetchResponse } = await import('./mpp.js');
    const g = await agent.mpp.gate(req, { amount: svc.price, description: `${svc.name} for ${target}` });
    if (!g.paid) { await sendFetchResponse(res, g.response); return true; }
    let payment;
    await exclusive(async () => { const r = app.dispatchSystem('economyPaymentVerified', { serviceId: svc.id, payer: String(g.payer || 'unknown'), asset: 'USDC', amount: g.amount, usd: g.amount / 1e6, txId: g.reference, network: `mpp:eip155:${agent.mpp.chainId}`, request: { target, protocol: 'mpp' } }); if (!r.ok) throw new HttpError(422, r.error.code, r.error.message); payment = r.result; await save(); });
    const report = await treasuryHealthReport(firstDefi(), target);
    await exclusive(async () => { app.dispatchSystem('economyServiceDelivered', { paymentId: payment.id, outputHash: digest(report) }); await save(); });
    await sendFetchResponse(res, g.wrap({ ok: true, result: { ...report, receipt: { paymentId: payment.id, protocol: 'mpp', transaction: g.reference, amount: g.amount } } }));
    return true;
  }

  // ------------------------------------------------------------ demo customer (local simulation only)
  if (p === '/api/x402/demo-buy' && req.method === 'POST') {
    if (!agent.demoBuyer) throw new HttpError(404, 'NOT_FOUND', 'Demo customer exists only in the local simulation; real customers pay with their own x402 client');
    const b = await readBody(req);
    const q = b.serviceId === 'capacity-proof' ? `grant=${encodeURIComponent(b.grant)}&amount=${encodeURIComponent(b.amount)}&ref=${encodeURIComponent(b.ref)}` : `target=${encodeURIComponent(b.target)}`;
    const target = `http://${req.headers.host}/api/x402/services/${encodeURIComponent(b.serviceId)}?${q}`;
    const r0 = await fetch(target); const body0 = await r0.json();
    if (r0.status !== 402) throw new HttpError(r0.status === 409 ? 409 : 502, body0?.error?.code || 'X402', body0?.error?.message || 'Expected a 402 payment request');
    const pr = agent.demoBuyer.getPaymentRequiredResponse((n) => r0.headers.get(n), body0);
    const payload = await agent.demoBuyer.createPaymentPayload(pr);
    const r1 = await fetch(target, { headers: agent.demoBuyer.encodePaymentSignatureHeader(payload) });
    const j = await r1.json();
    if (!r1.ok) throw new HttpError(402, 'X402', j.error || 'Payment failed');
    return send(res, 200, { ok: true, result: j.result });
  }

  // ------------------------------------------------------------ authenticated agent operations
  requireCsrf(req);
  const uid = currentUser(req, url);
  const body = req.method === 'POST' ? await readBody(req) : {};
  const accountId = body.accountId || url.searchParams.get('account');
  try { eng.requireAccess(actorFor(uid), accountId, 'view'); } catch (e) { throw mapErr(e); }

  if (p === '/api/agent/forecast' && req.method === 'GET') {
    const t = eng.agentTreasury(accountId);
    if (!t.chain) throw new HttpError(409, 'AGENT', 'Treasury not synced yet');
    return send(res, 200, { ok: true, result: { forecast: eng.agentForecast(accountId, t.chain, 90), surplus: eng.eligibleSurplus(accountId, t.chain) } });
  }
  if (p === '/api/agent/run' && req.method === 'POST') {
    try { eng.requireAccess(actorFor(uid), accountId, 'agent.run'); } catch (e) { throw mapErr(e); }
    const d = await runtime.cycle(accountId, { trigger: 'user' });
    return send(res, 200, { ok: true, result: d });
  }
  if (p === '/api/agent/request' && req.method === 'POST') {
    // Explicit requests bypass the app-level "paused" status and move money on-chain, so they need 'pay' (not just 'agent.run', which accountants hold).
    try { eng.requireAccess(actorFor(uid), accountId, 'pay'); } catch (e) { throw mapErr(e); }
    const { action, force } = body; const params = { ...(body.params || {}) };
    if (!ACTIONS.includes(action)) throw new HttpError(422, 'VALIDATION', `Unknown action ${action}`);
    const acc = eng.find('accounts', accountId);
    if (force && eng.roleFor(uid, acc) !== 'owner') throw new HttpError(403, 'FORBIDDEN', 'Only the owner can submit a refused action on-chain (to prove the contract refuses it)');
    for (const k of ['amount', 'amountIn']) if (typeof params[k] === 'string') { try { params[k] = toUnits(params[k], params.token || params.from); } catch (e) { throw new HttpError(422, 'VALIDATION', `Invalid ${k}: ${e.message}`); } }
    if (action === 'swap') {
      for (const k of ['from', 'to']) if (!firstDefi().tokens[params[k]]) throw new HttpError(422, 'VALIDATION', `Swap needs a known "${k}" token`);
      if (params.amountIn === undefined) throw new HttpError(422, 'VALIDATION', 'Swap needs amountIn');
      const q = await firstDefi().quote(params.from, params.to, params.amountIn);
      if (!q) throw new HttpError(422, 'PROTOCOL_UNAVAILABLE', 'No SaucerSwap route for that pair');
      params.path = q.path; params.quoteOut = q.amountOut;
      if (params.slippageBps !== undefined) params.minOut = Math.floor(q.amountOut * (10000 - Number(params.slippageBps)) / 10000);
    }
    const d = await runtime.cycle(accountId, { trigger: 'user', request: { action, params, by: uid, text: body.text || `${action} ${JSON.stringify(body.params || {})}` }, force: !!force });
    return send(res, 200, { ok: true, result: d });
  }
  if (p === '/api/agent/owner' && req.method === 'POST') {
    const acc = eng.find('accounts', accountId);
    if (eng.roleFor(uid, acc) !== 'owner') throw new HttpError(403, 'FORBIDDEN', 'Only the treasury owner can sign owner operations');
    const defi = runtime.defi.get(accountId); if (!defi) throw new HttpError(404, 'AGENT', 'No agent treasury');
    const a = body.args || {}; let out;
    try {
      switch (body.op) {
        case 'mandate': {
          const r = app.dispatch(uid, 'proposeMandate', { accountId, ...a });
          if (!r.ok) throw new HttpError(422, r.error.code, r.error.message);
          for (const [sym, l] of Object.entries(r.result.terms.tokens)) await defi.setTokenLimits(sym, l);
          out = await defi.setMandate(r.result.terms); break;
        }
        case 'pause': out = await defi.setPaused(true); break;
        case 'resume': out = await defi.setPaused(false); break;
        case 'revoke': out = await defi.revoke(); break;
        case 'counterparty': out = await defi.setCounterparty(a.address, a.approved !== false); break;
        case 'createVault': out = await defi.createVault(a.token, a.target, a.targetDate, a.unlock, a.purpose); break;
        case 'fundVault': out = await defi.fundVault(a.id, a.amount); break;
        default: throw new HttpError(422, 'VALIDATION', `Unknown owner operation ${body.op}`);
      }
    } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(422, 'CHAIN', defi.decodeError(e)); }
    await runtime.sync(accountId);
    return send(res, 200, { ok: true, result: out });
  }
  throw new HttpError(404, 'NOT_FOUND', 'Unknown agent route');
}
