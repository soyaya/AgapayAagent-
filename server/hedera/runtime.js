// Financial Orchestrator runtime (master spec §55–59, §100): Monitor → Detect → Analyze → Decide →
// Validate → Execute or Reject → Verify → Record → Report. Every decision is anchored to HCS.
import { digest } from './hcs.js';
import { stableJson } from '../../src/engine/treasury-agent.js';

export class AgentRuntime {
  constructor({ getApp, exclusive, save, hcs, economyHcs = null, payments = null, dataProviderUrl = null, log = () => {}, cycleMs = 60_000, hbarPriceUsd = () => 0.25, reviewer = null, riskAgentUrl = null }) {
    Object.assign(this, { getApp, exclusive, save, hcs, economyHcs: economyHcs || hcs, payments, dataProviderUrl, log, cycleMs, hbarPriceUsd, reviewer, riskAgentUrl });
    this.defi = new Map(); this.lastCycle = new Map(); this.signal = null; this.busy = new Set();
  }
  get app() { return this.getApp(); }
  sys(cmd, payload) { const r = this.app.dispatchSystem(cmd, payload); if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code }); return r.result; }

  async attach(accountId, defi, meta) {
    this.defi.set(accountId, defi);
    await this.exclusive(async () => { this.sys('registerAgentTreasury', { accountId, network: defi.network, simulated: defi.simulated, vault: defi.vaultAddress, owner: meta.owner, agent: meta.agent, explorer: defi.explorer, tokens: Object.fromEntries(Object.entries(defi.tokens).map(([s, t]) => [s, { address: t.address, decimals: t.decimals, id: t.id || null }])), protocols: meta.protocols }); await this.save(); });
    await this.sync(accountId);
  }

  /** Read chain + markets, reconcile the ledger, mirror mandate/pause/revoke. */
  async sync(accountId) {
    const defi = this.defi.get(accountId);
    const snap = await defi.snapshot();
    await this.exclusive(async () => {
      const eng = this.app.eng; const t = eng.agentTreasury(accountId);
      this.sys('reconcileAgentTreasury', { accountId, chain: snap.chain, evidence: { block: snap.block } });
      const m = snap.chain.mandate;
      const known = Math.max(0, ...t.mandates.map((x) => x.version));
      if (m.version > known) this.sys('mandateApplied', { accountId, version: m.version, onchain: { expiresAt: m.expiresAt, borrowEnabled: m.borrowEnabled, maxSlippageBps: m.maxSlippageBps, maxLtvBps: m.maxLtvBps, minHealthFactor: m.minHealthFactor } });
      if (m.revoked && t.status !== 'revoked') this.sys('agentControlObserved', { accountId, revoked: true });
      else if (m.paused && t.status !== 'suspended' && t.status !== 'revoked') this.sys('agentControlObserved', { accountId, paused: true });
      else if (!m.paused && t.status === 'suspended') this.sys('agentControlObserved', { accountId, paused: false });
      this.sys('setAgentMarket', { accountId, market: { block: snap.block, markets: snap.markets, quotes: snap.quotes, priceSource: snap.priceSource, prices: Object.fromEntries(Object.entries(snap.chain.tokens).map(([s, x]) => [s, x.price])), account: snap.chain.account, signal: this.signal } });
      await this.save();
    });
    return snap;
  }

  /** Buy an external input over x402 when the agent's budget allows (§51). */
  async maybeBuyData() {
    if (!this.payments || !this.dataProviderUrl) return null;
    if (this.signal && Date.now() - this.signal.at < 10 * 60_000) return this.signal;
    const eng = this.app.eng; const price = 0.01;
    const auth = eng.authorizePurchase({ providerId: 'market-signal', usdAmount: price });
    if (!auth.ok) { this.log(`data purchase skipped: ${auth.reasons.join('; ')}`); return this.signal; }
    try {
      const r = await this.payments.buy(`${this.dataProviderUrl}/signal`);
      const body = r.body;
      const valid = r.paid && body && typeof body.riskScore === 'number' && body.riskScore >= 0 && body.riskScore <= 1 && Date.parse(body.asOf) > Date.now() - 15 * 60_000;
      await this.exclusive(async () => {
        if (r.paid) this.sys('economyPurchaseRecorded', { kind: 'data', providerId: 'market-signal', asset: 'USDC', amount: r.payment.amount, usd: r.payment.amount / 1e6, txId: r.payment.transaction, network: r.payment.network, purpose: 'market risk signal for DeFi decisions', responseHash: digest(body || {}), status: 'settled' });
        await this.save();
      });
      if (valid) this.signal = { ...body, at: Date.now(), tx: r.payment.transaction, url: this.payments.txUrl(r.payment.transaction) };
      else this.log('data provider response rejected (schema / freshness)');
    } catch (e) { this.log(`data purchase failed: ${e.message}`); }
    return this.signal;
  }

  /** One orchestrated cycle. `request` = a user/chat instruction that must pass the same controls. */
  async cycle(accountId, { trigger = 'schedule', request = null, force = false } = {}) {
    if (this.busy.has(accountId)) return { busy: true };
    this.busy.add(accountId);
    try {
      const defi = this.defi.get(accountId); if (!defi) throw new Error('No agent treasury attached');
      const signal = await this.maybeBuyData();
      const snap = await this.sync(accountId);
      let decision; let planned;
      await this.exclusive(async () => {
        const eng = this.app.eng; const t = eng.agentTreasury(accountId);
        // A paid risk signal tightens deployment when markets are stressed (never loosens owner limits).
        const base = { ...t.policy };
        if (signal?.riskScore > 0.7) t.policy = { ...t.policy, defiAllocationBps: Math.floor(t.policy.defiAllocationBps / 2) };
        const plan = eng.planCycle(accountId, { ...snap, trigger, request, wallNow: Date.now() });
        t.policy = base;
        planned = plan;
        if (signal) plan.dataSources.push({ name: `x402 market signal (risk ${signal.riskScore})`, ts: new Date(signal.at).toISOString(), paidTx: signal.tx });
      });
      // AI review: choose among control-passing candidates only (never for explicit user requests).
      if (this.reviewer && !request && planned.outcome !== 'stop') {
        try {
          const ai = await this.reviewer(planned);
          if (ai) {
            planned.ai = { model: ai.model, rationale: ai.rationale, choseIndex: ai.index };
            if (ai.index === -1) { planned.outcome = 'no_action'; planned.chosen = null; planned.reasonSummary = `AI review chose to wait: ${ai.rationale}`; }
            else if (ai.choice && !(ai.choice.action === planned.chosen?.action && JSON.stringify(ai.choice.params) === JSON.stringify(planned.chosen?.params))) { planned.chosen = { ...ai.choice }; planned.capability = ai.choice.capability; planned.expectedImpact = ai.choice.expectedImpact || null; planned.outcome = 'execute'; planned.reasonSummary = `${ai.choice.rationale} (AI review: ${ai.rationale})`; }
            else if (ai.choice) planned.reasonSummary = `${planned.reasonSummary} (AI review: ${ai.rationale})`;
          }
        } catch (e) { this.log(`AI review unavailable: ${e.message}`); }
      }
      // Risk committee: pay an independent agent for a second opinion before any risk-increasing move.
      if (planned.outcome === 'execute' && ['supply', 'swap', 'borrow'].includes(planned.chosen?.action)) {
        const review = await this.committeeReview(accountId, planned, snap, signal);
        planned.committee = review;
        if (review.verdict !== 'approve') {
          planned.outcome = request ? 'reject' : 'no_action';
          planned.reasonSummary = review.verdict === 'veto' ? `Risk committee veto: ${review.reasons.join('; ')}` : `No independent risk review available (${review.reasons.join('; ')}); risk-increasing moves wait for a second opinion.`;
        } else planned.dataSources.push({ name: 'x402 risk review (approve)', ts: review.at, paidTx: review.tx });
      }
      await this.exclusive(async () => { decision = this.sys('recordDecision', planned); await this.save(); });
      await this.anchor(decision, 'decision');
      if (decision.outcome === 'reject' && force && request) return this.forceOnChain(accountId, decision, request);
      if (decision.outcome !== 'execute') return this.view(decision.id);
      const c = decision.chosen;
      const exec = await defi.execute(c.action, { ...c.params }, { decisionId: decision.id, version: decision.mandateVersion, toleranceBps: this.app.eng.agentTreasury(accountId).policy.quoteToleranceBps });
      await this.exclusive(async () => {
        const status = exec.status === 'confirmed' ? 'confirmed' : exec.status === 'rejected' ? 'rejected' : exec.status;
        this.sys('recordExecution', { decisionId: decision.id, status, txHash: exec.txHash, error: exec.error ? `${exec.stage ? `${exec.stage}: ` : ''}${exec.error}` : null, result: exec.result });
        if (exec.gasUsed) { // the agent pays network fees from its own account: an operating expense (§53)
          const feeHbar = exec.gasUsed * 0.00000087; // Hedera ≈ 87 tinybar/gas at current fee schedule; estimate
          this.sys('economyPurchaseRecorded', { kind: 'network_fee', providerId: 'hedera-network', asset: 'HBAR', amount: Math.round(feeHbar * 1e8), usd: feeHbar * this.hbarPriceUsd(), txId: exec.txHash, network: defi.network, purpose: `gas for ${c.action}` });
        }
        await this.save();
      });
      await this.anchor(this.view(decision.id), 'execution');
      await this.sync(accountId);
      return this.view(decision.id);
    } finally { this.busy.delete(accountId); }
  }

  async committeeReview(accountId, plan, snap, signal) {
    if (!this.payments || !this.riskAgentUrl) return { verdict: 'unavailable', reasons: ['no risk agent configured'] };
    const eng = this.app.eng; const c = plan.chosen; const toks = snap.chain.tokens;
    const sym = c.params.token || c.params.from; const t = toks[sym];
    const amountUsd = (Number(c.params.amount ?? c.params.amountIn) / 10 ** t.decimals) * (t.price || 0);
    const treasuryUsd = Object.values(toks).reduce((x, k) => x + ((Number(k.free) + Number(k.protected) + Number(k.supplied || 0)) / 10 ** k.decimals) * (k.price || 0), 0);
    const mk = snap.markets[sym];
    let oracleDeviationBps = null;
    if (c.action === 'swap') { const dst = toks[c.params.to]; const fair = amountUsd / (dst.price || 1) * 10 ** dst.decimals; oracleDeviationBps = Math.round((1 - c.params.quoteOut / fair) * 10000); }
    const hfCheck = c.action === 'borrow' ? plan.candidates.find((x) => x.action === 'borrow')?.checks.find((k) => k.name === 'DeFi risk limits')?.detail : null;
    const proposal = { action: c.action, token: sym, amountUsd, treasuryUsd, riskScore: signal?.riskScore ?? null, oracleDeviationBps, healthFactorAfter: hfCheck ? Number((/after ≈ ([\d.]+)/.exec(hfCheck) || [])[1] || NaN) : null, market: mk ? { supplyApyBps: mk.supplyApyBps, liquidityUsd: (mk.liquidity / 10 ** t.decimals) * (t.price || 0) } : null };
    const auth = eng.authorizePurchase({ providerId: 'risk-sentinel', usdAmount: 0.02 });
    if (!auth.ok) return { verdict: 'unavailable', reasons: auth.reasons };
    try {
      const r = await this.payments.buy(`${this.riskAgentUrl}/review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(proposal) });
      if (!r.paid || !r.body?.verdict) return { verdict: 'unavailable', reasons: [`risk agent did not answer (${r.status})`] };
      await this.exclusive(async () => { this.sys('economyPurchaseRecorded', { kind: 'inference', providerId: 'risk-sentinel', asset: 'USDC', amount: r.payment.amount, usd: r.payment.amount / 1e6, txId: r.payment.transaction, network: r.payment.network, purpose: `risk review: ${c.action}`, responseHash: (await import('./hcs.js')).digest(r.body) }); await this.save(); });
      return { ...r.body, tx: r.payment.transaction, proposal };
    } catch (e) { return { verdict: 'unavailable', reasons: [e.message] }; }
  }

  /** Off-chain controls said no; prove the vault contract says no too (spec §140 "unauthorised action rejected"). */
  async forceOnChain(accountId, decision, request) {
    const defi = this.defi.get(accountId);
    const r = await defi.forceSubmit(request.action, { ...request.params, minOut: request.params.minOut ?? 1, path: request.params.path }, { decisionId: decision.id, version: request.params.version ?? decision.mandateVersion ?? 0 });
    await this.exclusive(async () => {
      this.sys('recordExecution', { decisionId: decision.id, status: r.status === 'not_submitted' ? 'not_submitted' : 'rejected_onchain', txHash: r.txHash, error: r.status === 'not_submitted' ? r.note : r.reason ? `vault contract: ${r.reason}` : 'reverted by the vault contract', result: null });
      await this.save();
    });
    await this.anchor(this.view(decision.id), 'execution');
    return this.view(decision.id);
  }

  view(id) { return (this.app.state.agentDecisions || []).find((d) => d.id === id); }

  async anchor(d, phase) {
    if (!d || !this.hcs) return null;
    const msg = { t: `agapay.${phase}`, v: 1, id: d.id, cap: d.capability, out: d.outcome, act: d.chosen?.action || null, tok: d.chosen?.params?.token || d.chosen?.params?.from || null, amt: d.chosen?.params?.amount ?? d.chosen?.params?.amountIn ?? null, mv: d.mandateVersion, ex: d.execution?.status || null, tx: d.execution?.txHash || null, rc: d.committee?.verdict || null, h: digest(stableJson({ ...d, anchors: undefined, anchor: undefined })) };
    try {
      const a = await this.hcs.publish(msg);
      await this.exclusive(async () => { this.sys('decisionAnchored', { decisionId: d.id, anchor: { ...a, phase, hash: msg.h } }); await this.save(); });
      return a;
    } catch (e) { this.log(`HCS anchor failed (${phase}): ${e.message}`); return null; }
  }

  /** Publish the agent's revenue / cost ledger to HCS in batches (prize extra: ledger on HCS). */
  async anchorEconomy() {
    const e = this.app.eng.economy(); const pending = e.entries.filter((x) => !x.anchored).slice(0, 25);
    if (!pending.length || !this.economyHcs) return null;
    const s = this.app.eng.economySummary();
    const msg = { t: 'agapay.economy', v: 1, n: pending.length, rev: +s.revenue.toFixed(6), exp: +s.expenses.toFixed(6), net: +s.net.toFixed(6), tx: pending.map((x) => x.txHash).filter(Boolean).slice(0, 6), h: digest(stableJson(pending)) };
    const a = await this.economyHcs.publish(msg);
    await this.exclusive(async () => { this.sys('economyAnchored', { entryIds: pending.map((x) => x.id), anchor: { ...a, hash: msg.h } }); await this.save(); });
    return a;
  }

  async tick() {
    for (const accountId of this.defi.keys()) {
      try {
        const t = this.app.eng.agentTreasury(accountId);
        const due = Date.now() - (this.lastCycle.get(accountId) || 0) >= this.cycleMs;
        if (t.status === 'active' && due) { this.lastCycle.set(accountId, Date.now()); await this.cycle(accountId, { trigger: 'schedule' }); }
        else if (!this.busy.has(accountId)) await this.sync(accountId); // never sync mid-cycle: it would book the vault's own moves as owner withdrawals
      } catch (e) { this.log(`agent tick ${accountId}: ${e.message}`); }
    }
    try { await this.anchorEconomy(); } catch (e) { this.log(`economy anchor: ${e.message}`); }
  }
  start(ms = 15_000) { this.timer = setInterval(() => this.tick().catch(() => {}), ms); }
  stop() { clearInterval(this.timer); }
}
