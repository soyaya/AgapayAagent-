// Agapay Autonomous Treasury Agent — Hedera (master specification sections E–M).
//
// The engine side is deterministic and synchronous: the runtime (server/hedera/runtime.js) gathers chain
// and market data, `planCycle` turns it into a structured decision (§59) after running the Financial
// Control Layer sequence (§63), the runtime executes the chosen action through the on-chain
// AgapayMandateVault, and `recordExecution` posts the verified result to the double-entry ledger.
// AI may explain and rank, but never computes balances, limits, prices or authorisation (§60).
import { DomainError, iso, dateOf, parseDate, DAY } from './engine.js';
import { format, ASSETS } from './money.js';

export const CAPABILITIES = ['treasury', 'obligations', 'defi', 'economy'];
export const ACTIONS = ['pay_obligation', 'repay', 'withdraw_supply', 'swap', 'borrow', 'supply'];
export const DEFAULT_POLICY = {
  horizonDays: 30,          // obligations reserved inside this window
  minSupplyApyBps: 150,     // don't deploy for less than 1.5% APY
  minTicketUsd: 25,         // ignore dust
  defiAllocationBps: 7000,  // at most 70% of eligible surplus goes to DeFi per decision
  reserveUsd: 100,          // operating reserve kept liquid (per treasury)
  hfWarningMargin: 0.3,     // act when health factor is within 0.3 of the floor
  maxDataAgeSec: 300,       // market data older than this stops execution (§43)
  liquidityCoverage: 3,     // a market must hold ≥ 3× our ticket in idle liquidity
  quoteToleranceBps: 10,    // minOut = quote × (1 − 0.10%)
};
const BPS = 10_000;
const usd = (units, decimals, price) => (Number(units) / 10 ** decimals) * price;
const units = (usdAmount, decimals, price) => Math.floor((usdAmount / price) * 10 ** decimals);
export const stableJson = (x) => JSON.stringify(x, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((kk) => [kk, v[kk]])) : typeof v === 'bigint' ? v.toString() : v));

export function installTreasuryAgent(Engine) {
  Object.assign(Engine.prototype, {
    // ======================================================== registry
    agentTreasury(accountId) {
      const t = (this.s.agentTreasuries || []).find((x) => x.accountId === accountId);
      if (!t) throw new DomainError('NOT_FOUND', 'This account has no agent treasury on Hedera yet');
      return t;
    },
    /** SYSTEM: the runtime verified on-chain that `vault` is an AgapayMandateVault whose agent is ours. */
    registerAgentTreasury(actor, { accountId, network, simulated = false, vault, owner, agent, explorer, tokens, protocols }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'Treasuries are registered after on-chain verification');
      const acc = this.find('accounts', accountId, 'Account');
      if (!/^0x[0-9a-fA-F]{40}$/.test(vault || '')) throw new DomainError('VALIDATION', 'Invalid vault address');
      (this.s.agentTreasuries ||= []);
      let t = this.s.agentTreasuries.find((x) => x.accountId === accountId);
      if (!t) {
        t = { accountId, status: 'inactive', mandates: [], policy: { ...DEFAULT_POLICY }, vaults: [], positions: {}, debtPrincipal: {}, suppliedPrincipal: {}, lastSync: null, createdAt: iso(this.now) };
        this.s.agentTreasuries.push(t);
      }
      Object.assign(t, { network, simulated, vault: vault.toLowerCase(), owner: owner?.toLowerCase(), agent: agent?.toLowerCase(), explorer: explorer || null, tokens, protocols });
      for (const sym of Object.keys(tokens)) {
        if (!ASSETS[sym]) throw new DomainError('ASSET', `Unknown asset ${sym}`);
        if (!acc.assets.includes(sym)) acc.assets.push(sym);
        this.ensureCoreLedger(acc.id, sym);
      }
      acc.settlement = 'hedera';
      this.audit(actor, accountId, 'agent.treasury.register', 'ok', `${network}:${vault}`);
      return t;
    },

    // ======================================================== mandates (§64–65)
    /** Owner proposes mandate terms; they take effect when the owner's on-chain setMandate is observed. */
    proposeMandate(actor, p) {
      const t = this.agentTreasury(p.accountId);
      const acc = this.find('accounts', p.accountId);
      if (actor.type !== 'user' || this.roleFor(actor.id, acc) !== 'owner') throw new DomainError('AGENT_CANNOT_CHANGE_AUTHORITY', 'Only the owner can set the agent mandate');
      const n = (x, name, lo, hi) => { if (!Number.isFinite(x) || x < lo || x > hi) throw new DomainError('VALIDATION', `${name} must be between ${lo} and ${hi}`); return x; };
      const terms = {
        expiresAt: p.expiresAt, borrowEnabled: !!p.borrowEnabled,
        maxSlippageBps: n(Number(p.maxSlippageBps), 'Max slippage (bps)', 1, 1000),
        maxLtvBps: n(Number(p.maxLtvBps), 'Max LTV (bps)', 0, 9000),
        minHealthFactor: n(Number(p.minHealthFactor), 'Min health factor', 1, 10),
        approvedActions: (p.approvedActions || ACTIONS).filter((a) => ACTIONS.includes(a)),
        protocols: ['saucerswap', 'bonzo'].filter((x) => (p.protocols || ['saucerswap', 'bonzo']).includes(x)),
        tokens: Object.fromEntries(Object.entries(p.tokens || {}).filter(([sym]) => t.tokens[sym]).map(([sym, l]) => [sym, { approved: !!l.approved, maxPerTx: Math.max(0, Math.floor(l.maxPerTx || 0)), dailyCap: Math.max(0, Math.floor(l.dailyCap || 0)), maxExposure: Math.max(0, Math.floor(l.maxExposure || 0)) }])),
        policy: { ...t.policy, ...(p.policy || {}) },
      };
      if (!Date.parse(terms.expiresAt) || Date.parse(terms.expiresAt) <= this.now) throw new DomainError('VALIDATION', 'Mandate expiry must be in the future');
      const draft = { version: null, status: 'pending_signature', terms, proposedBy: actor.id, proposedAt: iso(this.now) };
      t.pendingMandate = draft;
      this.audit(actor, p.accountId, 'agent.mandate.propose', 'ok', JSON.stringify({ slip: terms.maxSlippageBps, ltv: terms.maxLtvBps, hf: terms.minHealthFactor }));
      return draft;
    },
    /** SYSTEM: on-chain MandateSet observed → new active version. Older versions are kept (§65). */
    mandateApplied(actor, { accountId, version, txHash, onchain }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const t = this.agentTreasury(accountId);
      if (t.mandates.some((m) => m.version === version)) return { duplicate: true };
      const terms = t.pendingMandate?.terms || t.mandates.at(-1)?.terms;
      for (const m of t.mandates) if (m.status === 'active') m.status = 'superseded';
      const m = { version, status: 'active', terms: { ...terms, ...onchain }, txHash, appliedAt: iso(this.now), by: t.pendingMandate?.proposedBy || null };
      t.mandates.push(m); t.pendingMandate = null;
      if (t.status === 'revoked') t.status = 'inactive';
      this.notify(accountId, 'Agent mandate updated', `Version ${version} is now in force${terms?.borrowEnabled ? ' (borrowing enabled)' : ''}.`, 'info');
      this.audit({ type: 'system', id: 'chain' }, accountId, 'agent.mandate.applied', 'ok', `v${version} ${txHash || ''}`);
      return m;
    },
    activeAgentMandate(accountId) {
      const t = this.agentTreasury(accountId);
      const m = t.mandates.find((x) => x.status === 'active');
      return m && Date.parse(m.terms.expiresAt) > this.now ? m : null;
    },
    /** Activate / pause / resume (§77). On-chain pause & revoke are mirrored by `agentControlObserved`. */
    setAgentStatus(actor, { accountId, status }) {
      const t = this.agentTreasury(accountId);
      const acc = this.find('accounts', accountId);
      const role = actor.type === 'user' ? this.roleFor(actor.id, acc) : null;
      if (!['owner', 'director'].includes(role)) throw new DomainError('FORBIDDEN', 'Only owners and administrators control the agent');
      if (!['active', 'paused'].includes(status)) throw new DomainError('VALIDATION', 'Status must be active or paused');
      if (status === 'active') {
        if (t.status === 'suspended' || t.status === 'revoked') throw new DomainError('AGENT', `The agent is ${t.status}; the owner must lift that on-chain first`);
        if (!this.activeAgentMandate(accountId)) throw new DomainError('MANDATE_REJECTED', 'Set an on-chain mandate before activating the agent (ONB-007)');
      }
      t.status = status; t.statusAt = iso(this.now);
      this.notify(accountId, status === 'active' ? 'Agent activated' : 'Agent paused', status === 'active' ? 'Your treasury agent will act within its mandate.' : 'No new actions will be taken; monitoring continues.', status === 'active' ? 'success' : 'warning');
      this.audit(actor, accountId, `agent.${status === 'active' ? 'activate' : 'pause'}`, 'ok', '');
      return { status: t.status };
    },
    agentControlObserved(actor, { accountId, paused, revoked, txHash }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const t = this.agentTreasury(accountId);
      if (revoked) { t.status = 'revoked'; for (const m of t.mandates) if (m.status === 'active') m.status = 'revoked'; this.notify(accountId, 'Mandate revoked', 'The agent can no longer execute anything on this treasury.', 'warning'); }
      else if (paused === true) { t.status = 'suspended'; this.notify(accountId, 'Emergency suspension', 'New agent execution is blocked on-chain. Monitoring and reconciliation continue; debt repayment stays possible.', 'warning'); }
      else if (paused === false && t.status === 'suspended') t.status = 'paused';
      this.audit({ type: 'system', id: 'chain' }, accountId, 'agent.control', 'ok', `${revoked ? 'revoked' : paused ? 'suspended' : 'resumed'} ${txHash || ''}`);
      return { status: t.status };
    },

    // ======================================================== deterministic calculations (§22, §34)
    /** Eligible operating surplus per asset, with every input and the timestamp stored (§22). */
    eligibleSurplus(accountId, chain) {
      const t = this.agentTreasury(accountId); const policy = t.policy;
      const horizonEnd = this.now + policy.horizonDays * DAY;
      const out = {};
      // The operating reserve is held in the stable asset (USDC), not in whichever token happens to be listed first.
      const reserveSym = chain.tokens.USDC ? 'USDC' : Object.keys(chain.tokens)[0];
      for (const [sym, tok] of Object.entries(chain.tokens)) {
        const reservedObligations = this.s.obligations.filter((o) => o.accountId === accountId && o.asset === sym && o.status === 'open' && parseDate(o.dueDate) <= horizonEnd).reduce((s, o) => s + (o.amount - (o.paid || 0)), 0);
        const reserve = units(policy.reserveUsd * (sym === reserveSym ? 1 : 0), tok.decimals, tok.price || 1);
        const pending = (t.pendingOps || []).filter((x) => x.asset === sym).reduce((s, x) => s + x.amount, 0);
        const free = Number(tok.free);
        const eligible = Math.max(0, free - reservedObligations - reserve - pending);
        out[sym] = { free, protected: Number(tok.protected), supplied: Number(tok.supplied || 0), debt: Number(tok.debt || 0), reservedObligations, reserve, pending, eligible, price: tok.price, priceTs: tok.priceTs, decimals: tok.decimals, at: iso(this.now), formula: 'eligible = free − reserved obligations (horizon) − operating reserve − pending' };
      }
      return out;
    },
    /** Liquidity forecast over 7 / 30 / 60 / 90 days per asset (§34). Supplied funds count as withdrawable. */
    agentForecast(accountId, chain, days = 90) {
      const res = {};
      for (const [sym, tok] of Object.entries(chain.tokens)) {
        let bal = Number(tok.free) + Number(tok.supplied || 0) - Number(tok.debt || 0);
        const start = parseDate(this.today); const points = []; let firstShortfall = null; let min = bal;
        const outs = this.s.obligations.filter((o) => o.accountId === accountId && o.asset === sym && o.status === 'open');
        const ins = (this.s.invoices || []).filter((i) => i.accountId === accountId && i.asset === sym && ['open', 'sent', 'overdue', 'partially_paid'].includes(i.status));
        for (let d = 0; d <= days; d++) {
          const day = start + d * DAY; const ev = [];
          for (const o of outs) { const due = parseDate(o.dueDate); if ((d === 0 && due <= day) || (d > 0 && due === day)) { bal -= o.amount - (o.paid || 0); ev.push(`− ${o.name}`); } }
          for (const i of ins) { const due = parseDate(i.dueDate); if ((d === 0 && due <= day) || (d > 0 && due === day)) { bal += i.amount - (i.paid || 0); ev.push(`+ ${i.number}`); } }
          if (bal < min) min = bal;
          if (bal < 0 && !firstShortfall) firstShortfall = { date: dateOf(day), amount: -bal };
          points.push({ date: dateOf(day), balance: bal, events: ev });
        }
        res[sym] = { points, min, firstShortfall, horizons: Object.fromEntries([7, 30, 60, 90].map((h) => [h, { min: Math.min(...points.slice(0, h + 1).map((p) => p.balance)), end: points[Math.min(h, points.length - 1)].balance }])) };
      }
      return res;
    },

    // ======================================================== planning (§35, §56–60)
    /**
     * Turn a context snapshot into a structured decision. Pure: does not mutate state.
     * ctx = { trigger, chain: { tokens: {SYM: {address, decimals, free, protected, supplied, debt, price, priceTs, limits}},
     *         account: {healthFactor, collateralUsd, debtUsd}, mandate: {version, expiresAt, revoked, paused, borrowEnabled, maxSlippageBps, maxLtvBps, minHealthFactor} },
     *         markets: {SYM: {active, supplyApyBps, borrowAprBps, liquidity, ltvBps, liqThresholdBps}}, quotes: [{from, to, amountIn, amountOut, path, fee, oracleOut, ts}], dataTs, request? }
     */
    planCycle(accountId, ctx) {
      const t = this.agentTreasury(accountId);
      const m = ctx.chain.mandate; const pol = t.policy; const tokens = ctx.chain.tokens;
      const surplus = this.eligibleSurplus(accountId, ctx.chain);
      const stop = [];
      const ageSec = ((ctx.wallNow ?? this.now) - (ctx.dataTs || 0)) / 1000;
      if (t.status !== 'active' && !ctx.request) stop.push(`agent is ${t.status}`);
      if (!m || !m.version) stop.push('no mandate on-chain');
      else {
        if (m.revoked) stop.push('mandate revoked');
        if (m.paused) stop.push('emergency suspension in force');
        if (Date.parse(m.expiresAt) <= this.now) stop.push('mandate expired');
      }
      if (ageSec > pol.maxDataAgeSec) stop.push(`market data is ${Math.round(ageSec)}s old (max ${pol.maxDataAgeSec}s)`);
      if (this.s.exceptions.some((e) => e.accountId === accountId && e.status === 'open' && e.severity === 'critical' && e.category === 'security')) stop.push('critical security alert open');
      const hf = ctx.chain.account?.healthFactor ?? Infinity;
      const hfFloor = m?.minHealthFactor || 1.5;
      const derisk = hf < hfFloor + pol.hfWarningMargin;

      const cands = [];
      const sym0 = Object.keys(tokens);
      const fmt = (u, s) => format(u, s);
      // 1. Liquidation guardian: health factor near the floor → repay debt (from free) or unwind supply.
      if (derisk) {
        for (const s of sym0) {
          const tk = tokens[s]; const debt = Number(tk.debt || 0); if (!debt) continue;
          const amt = Math.min(debt, Number(tk.free));
          if (amt > 0) cands.push({ capability: 'defi', action: 'repay', priority: 1, params: { token: s, amount: amt }, rationale: `Health factor ${hf.toFixed(2)} is within ${pol.hfWarningMargin} of the ${hfFloor} floor: repay ${fmt(amt, s)} of ${s} debt to move away from liquidation.`, expectedImpact: { healthFactor: 'up', debtUsd: -usd(amt, tk.decimals, tk.price) } });
        }
      }
      // 2. Obligations due now: pay from free balance to the approved beneficiary.
      const dueNow = this.s.obligations.filter((o) => o.accountId === accountId && o.status === 'open' && parseDate(o.dueDate) <= parseDate(this.today) + DAY && tokens[o.asset] && o.beneficiaryAddress);
      for (const o of dueNow) {
        const need = o.amount - (o.paid || 0);
        if (Number(tokens[o.asset].free) >= need) cands.push({ capability: 'obligations', action: 'pay_obligation', priority: 2, params: { token: o.asset, amount: need, to: o.beneficiaryAddress, obligationId: o.id }, rationale: `“${o.name}” is due ${o.dueDate}: pay ${fmt(need, o.asset)} to the approved beneficiary.`, expectedImpact: { obligationSettled: o.id } });
      }
      // 3. Obligation coverage: shortfall within 7 days → cheapest of withdraw / swap / borrow.
      for (const s of sym0) {
        const tk = tokens[s]; const sp = surplus[s];
        const soon = this.s.obligations.filter((o) => o.accountId === accountId && o.asset === s && o.status === 'open' && parseDate(o.dueDate) <= this.now + 7 * DAY).reduce((a, o) => a + o.amount - (o.paid || 0), 0);
        const short = soon - Number(tk.free);
        if (short <= 0) continue;
        const opts = [];
        if (Number(tk.supplied || 0) > 0) { const amt = Math.min(Number(tk.supplied), short); opts.push({ capability: 'treasury', action: 'withdraw_supply', priority: 3, params: { token: s, amount: amt }, costUsd: usd(amt, tk.decimals, tk.price) * ((ctx.markets[s]?.supplyApyBps || 0) / BPS) * 7 / 365, rationale: `${fmt(short, s)} short for obligations due within 7 days: withdraw ${fmt(amt, s)} from Bonzo (only forgoes a few days of yield).` }); }
        for (const q of ctx.quotes.filter((x) => x.to === s && x.amountOut > 0)) {
          const src = tokens[q.from]; const srcSurplus = surplus[q.from]?.eligible || 0;
          const needIn = Math.ceil(q.amountIn * short / q.amountOut * 1.003);
          if (needIn > srcSurplus) continue;
          const lossUsd = usd(needIn, src.decimals, src.price) - usd(short, tk.decimals, tk.price);
          opts.push({ capability: 'treasury', action: 'swap', priority: 3, params: { from: q.from, to: s, amountIn: needIn, path: q.path, quoteOut: Math.floor(q.amountOut * needIn / q.amountIn) }, costUsd: Math.max(0, lossUsd), rationale: `${fmt(short, s)} short within 7 days: swap ${fmt(needIn, q.from)} of surplus ${q.from} on SaucerSwap (cost ≈ $${Math.max(0, lossUsd).toFixed(2)} in fees and impact).` });
        }
        if (m?.borrowEnabled && ctx.markets[s]?.active) {
          const costUsd = usd(short, tk.decimals, tk.price) * (ctx.markets[s].borrowAprBps / BPS) * 30 / 365;
          opts.push({ capability: 'defi', action: 'borrow', priority: 3, params: { token: s, amount: short }, costUsd, rationale: `${fmt(short, s)} short within 7 days: borrow on Bonzo at ${(ctx.markets[s].borrowAprBps / 100).toFixed(2)}% APR instead of selling assets (≈ $${costUsd.toFixed(2)} for 30 days).` });
        }
        opts.sort((a, b) => a.costUsd - b.costUsd);
        if (opts[0]) cands.push({ ...opts[0], alternatives: opts.slice(1).map((o) => ({ action: o.action, costUsd: o.costUsd })) });
      }
      // 4. Debt clean-up: surplus in the debt asset → repay (borrow APR > any supply APY).
      if (!derisk) for (const s of sym0) {
        const tk = tokens[s]; const debt = Number(tk.debt || 0); const el = surplus[s].eligible;
        if (debt > 0 && el > 0) { const amt = Math.min(debt, el); cands.push({ capability: 'defi', action: 'repay', priority: 4, params: { token: s, amount: amt }, rationale: `Idle ${s} can repay ${fmt(amt, s)} of Bonzo debt, saving ${((ctx.markets[s]?.borrowAprBps || 0) / 100).toFixed(2)}% APR.` }); }
      }
      // 5. Yield: deploy eligible surplus into the best Bonzo market (dedicated DeFi allocation of surplus).
      if (!derisk) for (const s of sym0) {
        const tk = tokens[s]; const mk = ctx.markets[s]; const el = surplus[s].eligible;
        if (!mk?.active || el <= 0 || Number(tk.debt || 0) > 0) continue;
        if (mk.supplyApyBps < pol.minSupplyApyBps) continue;
        const lim = tk.limits || {};
        const room = Math.max(0, (lim.maxExposure || 0) - Number(tk.suppliedPrincipal ?? tk.supplied ?? 0));
        let amt = Math.min(Math.floor(el * pol.defiAllocationBps / BPS), lim.maxPerTx || 0, lim.remainingToday ?? lim.dailyCap ?? 0, room);
        if (usd(amt, tk.decimals, tk.price) < pol.minTicketUsd) continue;
        if (mk.liquidity !== undefined && mk.liquidity < amt * pol.liquidityCoverage) amt = Math.floor(mk.liquidity / pol.liquidityCoverage);
        if (amt <= 0) continue;
        const yearUsd = usd(amt, tk.decimals, tk.price) * mk.supplyApyBps / BPS;
        cands.push({ capability: 'defi', action: 'supply', priority: 5, params: { token: s, amount: amt }, score: mk.supplyApyBps, rationale: `${fmt(el, s)} is idle after reserving obligations for ${pol.horizonDays} days. Supply ${fmt(amt, s)} to Bonzo at ${(mk.supplyApyBps / 100).toFixed(2)}% APY (≈ $${yearUsd.toFixed(2)}/yr). It stays withdrawable: the market holds ${mk.liquidity !== undefined ? fmt(mk.liquidity, s) : 'enough'} idle.`, expectedImpact: { yieldUsdPerYear: yearUsd } });
      }
      // A user request (chat) becomes a candidate too, and goes through exactly the same controls.
      if (ctx.request) cands.unshift({ capability: ctx.request.capability || 'defi', action: ctx.request.action, priority: 0, params: ctx.request.params, rationale: `Requested by ${ctx.request.by || 'the owner'}: ${ctx.request.text || ctx.request.action}`, requested: true });

      // Financial Control Layer (§63) on every candidate.
      for (const c of cands) c.checks = this.validateAgentAction(accountId, c, ctx, surplus, { derisk });
      cands.sort((a, b) => a.priority - b.priority || (b.score || 0) - (a.score || 0));
      const passing = cands.filter((c) => c.checks.every((k) => k.ok));
      const deriskOnly = derisk ? passing.filter((c) => ['repay', 'withdraw_supply', 'pay_obligation'].includes(c.action)) : passing;
      const chosen = stop.length && !ctx.request ? null : (ctx.request ? (passing.find((c) => c.requested) || null) : deriskOnly[0] || null);
      const outcome = ctx.request ? (chosen && !stop.length ? 'execute' : 'reject') : stop.length ? 'stop' : chosen ? 'execute' : 'no_action';
      const rejectedReq = ctx.request && cands.find((c) => c.requested);
      const reasonSummary = outcome === 'execute' ? chosen.rationale
        : outcome === 'reject' ? `Rejected: ${[...stop, ...(rejectedReq?.checks || []).filter((k) => !k.ok).map((k) => `${k.name} (${k.detail})`)].join('; ')}`
        : outcome === 'stop' ? `Stopped: ${stop.join('; ')}` : 'Nothing to do: obligations are covered, no idle surplus clears the yield threshold, and risk is within limits.';
      return {
        trigger: ctx.trigger || 'schedule', accountId, network: t.network, simulated: t.simulated,
        capability: chosen?.capability || (ctx.request ? ctx.request.capability || 'defi' : 'treasury'),
        mandateVersion: m?.version || null, outcome, reasonSummary, stopReasons: stop,
        inputs: { surplus, healthFactor: Number.isFinite(hf) ? hf : null, mandate: m, policy: pol },
        dataSources: [...new Set([...Object.values(ctx.markets).map((x) => x.source), ...ctx.quotes.map((q) => q.source)].filter(Boolean))].map((name) => ({ name, ts: iso(ctx.dataTs || this.now) })),
        candidates: cands.map(({ checks, ...c }) => ({ ...c, passed: checks.every((k) => k.ok), checks })),
        chosen: chosen ? { ...chosen } : null,
        expectedImpact: chosen?.expectedImpact || null,
      };
    },

    /** The §63 validation sequence, mirrored off-chain (the vault enforces the critical ones again on-chain). */
    validateAgentAction(accountId, c, ctx, surplus, { derisk } = {}) {
      const t = this.agentTreasury(accountId); const m = ctx.chain.mandate || {}; const ap = this.activeAgentMandate(accountId);
      const tok = ctx.chain.tokens[c.params.token || c.params.from] || null; const out = [];
      const ck = (name, ok, detail) => out.push({ name, ok: !!ok, detail });
      ck('ownership', this.s.accounts.some((a) => a.id === accountId), 'treasury belongs to this account');
      ck('account authorisation', !!t.vault && !!t.agent, `vault ${t.vault?.slice(0, 10)}… names Agapay's agent`);
      ck('mandate status', m.version && !m.revoked && !m.paused && Date.parse(m.expiresAt) > this.now, m.revoked ? 'mandate revoked' : m.paused ? 'suspended' : !m.version ? 'no mandate' : Date.parse(m.expiresAt) <= this.now ? 'mandate expired' : `v${m.version} active until ${String(m.expiresAt).slice(0, 10)}`);
      ck('mandate version', !ap || ap.version === m.version, `engine v${ap?.version ?? '-'} = chain v${m.version ?? '-'}`);
      const allowed = ap?.terms?.approvedActions || ACTIONS;
      ck('action permission', allowed.includes(c.action) && (c.action !== 'borrow' || m.borrowEnabled), c.action === 'borrow' && !m.borrowEnabled ? 'borrowing is not enabled in the mandate' : allowed.includes(c.action) ? `${c.action} permitted` : `${c.action} is not an approved action`);
      const syms = (c.action === 'swap' ? [c.params.from, c.params.to] : [c.params.token]).filter(Boolean);
      const unapproved = syms.filter((s) => !ctx.chain.tokens[s]?.limits?.approved);
      ck('asset & network', unapproved.length === 0, unapproved.length ? `${unapproved.join(', ')} not approved on-chain` : `${syms.join('→')} on ${t.network}`);
      const proto = c.action === 'swap' ? 'saucerswap' : ['supply', 'withdraw_supply', 'borrow', 'repay'].includes(c.action) ? 'bonzo' : 'counterparty';
      ck('protocol / counterparty', proto === 'counterparty' ? !!c.params.to : (ap?.terms?.protocols || ['saucerswap', 'bonzo']).includes(proto) && (proto !== 'bonzo' || ctx.markets[c.params.token]?.active !== false), proto === 'counterparty' ? 'beneficiary must be approved on-chain' : `${proto}${ctx.markets[c.params.token]?.active === false ? ' market inactive' : ''}`);
      const amount = Number(c.params.amount ?? c.params.amountIn ?? 0);
      const spends = ['supply', 'swap', 'pay_obligation', 'repay'].includes(c.action);
      const spendSym = c.params.token || c.params.from;
      if (spends && tok) ck('available balance', amount > 0 && amount <= Number(tok.free), `${format(amount, spendSym)} of ${format(Number(tok.free), spendSym)} free (protected vault funds excluded)`);
      else ck('available balance', amount > 0, amount > 0 ? 'withdraw / borrow add liquidity' : 'amount must be positive');
      if (['supply', 'swap'].includes(c.action) && surplus?.[spendSym]) ck('reserve requirements', amount <= surplus[spendSym].eligible, `${format(amount, spendSym)} ${amount <= surplus[spendSym].eligible ? '≤' : 'exceeds'} eligible surplus ${format(surplus[spendSym].eligible, spendSym)}`);
      else ck('reserve requirements', true, c.action === 'pay_obligation' ? 'paying a reserved obligation' : 'reduces or does not use reserves');
      if (tok?.limits && ['supply', 'swap', 'pay_obligation', 'borrow'].includes(c.action)) {
        const lim = tok.limits;
        ck('transaction limits', amount <= lim.maxPerTx && amount <= (lim.remainingToday ?? lim.dailyCap), `${format(amount, spendSym)} vs per-tx ${format(lim.maxPerTx, spendSym)}, left today ${format(lim.remainingToday ?? lim.dailyCap, spendSym)}`);
      } else ck('transaction limits', true, 'not a spend');
      ck('vault restrictions', true, 'protected funds are outside the free balance and the vault contract refuses them');
      // DeFi risk limits
      if (c.action === 'swap') {
        const q = c.params.quoteOut; const src = ctx.chain.tokens[c.params.from]; const dst = ctx.chain.tokens[c.params.to];
        const fair = src && dst ? (amount / 10 ** src.decimals) * src.price / dst.price * 10 ** dst.decimals : 0;
        const minOut = c.params.minOut ?? Math.floor(q * (BPS - (c.params.slippageBps ?? t.policy.quoteToleranceBps)) / BPS);
        const devBps = fair ? Math.round((1 - minOut / fair) * BPS) : BPS;
        c.params.minOut = minOut;
        ck('DeFi risk limits', devBps <= (m.maxSlippageBps || 0), `min-out is ${(devBps / 100).toFixed(2)}% below the oracle price (max ${((m.maxSlippageBps || 0) / 100).toFixed(2)}%)`);
      } else if (c.action === 'borrow') {
        const acct = ctx.chain.account || {}; const tk = ctx.chain.tokens[c.params.token];
        const addUsd = usd(amount, tk.decimals, tk.price);
        const newDebt = (acct.debtUsd || 0) + addUsd; const lt = acct.liqThreshold || 0.7;
        const newHf = newDebt ? (acct.collateralUsd || 0) * lt / newDebt : Infinity;
        const ltvBps = acct.collateralUsd ? newDebt / acct.collateralUsd * BPS : Infinity;
        ck('DeFi risk limits', newHf >= (m.minHealthFactor || 1.5) && ltvBps <= (m.maxLtvBps || 0), `health factor after ≈ ${Number.isFinite(newHf) ? newHf.toFixed(2) : '∞'} (min ${m.minHealthFactor}); LTV ≈ ${(ltvBps / 100).toFixed(1)}% (max ${(m.maxLtvBps || 0) / 100}%)`);
      } else if (c.action === 'supply') {
        const room = (tok?.limits?.maxExposure || 0) - Number(tok?.suppliedPrincipal ?? tok?.supplied ?? 0);
        ck('DeFi risk limits', amount <= room, `exposure after ${format(Number(tok?.supplied || 0) + amount, spendSym)} (cap ${format(tok?.limits?.maxExposure || 0, spendSym)})`);
      } else ck('DeFi risk limits', true, derisk ? 'de-risking action' : 'within limits');
      ck('spending limits', !(c.action === 'pay_obligation' && !c.params.obligationId), c.params.obligationId ? 'linked to a recorded obligation' : 'n/a');
      ck('transaction parameters', amount > 0 && Number.isSafeInteger(amount), `${amount} base units`);
      return out;
    },

    /** SYSTEM: store a decision, with its hash; HCS anchoring is attached by `decisionAnchored`. */
    recordDecision(actor, decision) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const id = this.id('dec');
      const d = { id, at: iso(this.now), ...decision, execution: decision.outcome === 'execute' ? { status: 'pending' } : null, anchor: null };
      (this.s.agentDecisions ||= []).unshift(d);
      if (this.s.agentDecisions.length > 500) this.s.agentDecisions.length = 500;
      if (d.outcome === 'reject') this.notify(d.accountId, 'Agent action rejected', d.reasonSummary.slice(0, 200), 'warning');
      return d;
    },
    decisionAnchored(actor, { decisionId, anchor }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const d = (this.s.agentDecisions || []).find((x) => x.id === decisionId); if (!d) throw new DomainError('NOT_FOUND', 'Decision not found');
      (d.anchors ||= []).push(anchor); d.anchor = d.anchors[0];
      return d;
    },

    /** SYSTEM: verified on-chain execution → ledger. Failed / reverted ones stay visible (TXN-009). */
    recordExecution(actor, { decisionId, status, txHash, error, result }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const d = (this.s.agentDecisions || []).find((x) => x.id === decisionId); if (!d) throw new DomainError('NOT_FOUND', 'Decision not found');
      if (d.execution?.status === 'confirmed') return d; // idempotent
      const acc = this.find('accounts', d.accountId); const t = this.agentTreasury(d.accountId);
      d.execution = { status, txHash: txHash || null, error: error || null, at: iso(this.now), result: result || null, explorer: t.explorer && txHash ? `${t.explorer}/transaction/${txHash}` : null };
      const c = d.chosen; const ref = txHash || decisionId;
      if (status === 'not_submitted') return d;
      if (status !== 'confirmed') {
        this.raiseException({ accountId: d.accountId, category: 'execution', severity: status === 'unknown' ? 'high' : 'medium', records: [], reason: `Agent ${c?.action} ${status}${error ? `: ${error}` : ''}`, recommendedAction: status === 'unknown' ? 'Reconcile against the chain before any retry' : 'Review the decision; nothing was posted to the ledger', dedupKey: `exec:${decisionId}` });
        return d;
      }
      const gl = (code, sym, type, name) => this.ledgerAccount(acc.id, code, sym, type, name);
      const op = (sym) => this.operatingGl(acc.id, sym);
      const post = (memo, sym, lines) => this.post({ accountId: acc.id, txnId: `chain:${ref}`, memo, lines });
      const r = result || {};
      switch (c.action) {
        case 'supply': {
          post(`Supplied ${format(c.params.amount, c.params.token)} to Bonzo`, c.params.token, [{ gl: gl('defi_supplied', c.params.token, 'asset', `Deployed in Bonzo (${c.params.token})`).id, debit: c.params.amount, credit: 0 }, { gl: op(c.params.token).id, debit: 0, credit: c.params.amount }]);
          t.suppliedPrincipal[c.params.token] = (t.suppliedPrincipal[c.params.token] || 0) + c.params.amount; break;
        }
        case 'withdraw_supply': {
          const got = Number(r.amount ?? c.params.amount); const sym = c.params.token;
          const principal = Math.min(got, t.suppliedPrincipal[sym] || 0); const interest = got - principal;
          const lines = [{ gl: op(sym).id, debit: got, credit: 0 }];
          if (principal) lines.push({ gl: gl('defi_supplied', sym, 'asset', `Deployed in Bonzo (${sym})`).id, debit: 0, credit: principal });
          if (interest) lines.push({ gl: gl('defi_income', sym, 'equity', `Realised DeFi yield (${sym})`).id, debit: 0, credit: interest });
          post(`Withdrew ${format(got, sym)} from Bonzo${interest ? ` (incl. ${format(interest, sym)} interest)` : ''}`, sym, lines);
          t.suppliedPrincipal[sym] = (t.suppliedPrincipal[sym] || 0) - principal; break;
        }
        case 'borrow': {
          const sym = c.params.token;
          post(`Borrowed ${format(c.params.amount, sym)} from Bonzo (liability, not income)`, sym, [{ gl: op(sym).id, debit: c.params.amount, credit: 0 }, { gl: gl('defi_debt', sym, 'liability', `Bonzo debt (${sym})`).id, debit: 0, credit: c.params.amount }]);
          t.debtPrincipal[sym] = (t.debtPrincipal[sym] || 0) + c.params.amount; break;
        }
        case 'repay': {
          const sym = c.params.token; const paid = Number(r.amount ?? c.params.amount);
          const principal = Math.min(paid, t.debtPrincipal[sym] || 0); const interest = paid - principal;
          const lines = [{ gl: op(sym).id, debit: 0, credit: paid }];
          if (principal) lines.push({ gl: gl('defi_debt', sym, 'liability', `Bonzo debt (${sym})`).id, debit: principal, credit: 0 });
          if (interest) lines.push({ gl: gl('defi_interest', sym, 'expense', `Borrowing interest (${sym})`).id, debit: interest, credit: 0 });
          post(`Repaid ${format(paid, sym)} to Bonzo`, sym, lines);
          t.debtPrincipal[sym] = (t.debtPrincipal[sym] || 0) - principal; break;
        }
        case 'swap': {
          const out = Number(r.amountOut ?? c.params.quoteOut);
          post(`Swapped ${format(c.params.amountIn, c.params.from)} → ${c.params.to} on SaucerSwap`, c.params.from, [{ gl: gl('fx_clearing', c.params.from, 'equity', `Conversions (${c.params.from})`).id, debit: c.params.amountIn, credit: 0 }, { gl: op(c.params.from).id, debit: 0, credit: c.params.amountIn }]);
          post(`Received ${format(out, c.params.to)} from SaucerSwap (rate ${(out / 10 ** ASSETS[c.params.to].decimals / (c.params.amountIn / 10 ** ASSETS[c.params.from].decimals)).toPrecision(6)})`, c.params.to, [{ gl: op(c.params.to).id, debit: out, credit: 0 }, { gl: gl('fx_clearing', c.params.to, 'equity', `Conversions (${c.params.to})`).id, debit: 0, credit: out }]);
          c.params.amountOut = out; break;
        }
        case 'pay_obligation': {
          const sym = c.params.token;
          post(`Paid obligation ${c.params.obligationId}`, sym, [{ gl: gl('external_out', sym, 'expense', `Payments made (${sym})`).id, debit: c.params.amount, credit: 0 }, { gl: op(sym).id, debit: 0, credit: c.params.amount }]);
          const o = this.s.obligations.find((x) => x.id === c.params.obligationId);
          if (o) {
            o.paid = (o.paid || 0) + c.params.amount;
            if (o.paid >= o.amount) {
              o.status = 'paid'; o.paidAt = iso(this.now); o.settlementTx = txHash || null;
              if (o.recurrence) { // OBL-002: recurring obligations create identifiable instances
                const d = new Date(`${o.dueDate}T00:00:00Z`);
                if (o.recurrence === 'weekly') d.setUTCDate(d.getUTCDate() + 7); else d.setUTCMonth(d.getUTCMonth() + (o.recurrence === 'quarterly' ? 3 : 1));
                this.s.obligations.push({ ...o, id: this.id('obl'), paid: 0, status: 'open', paidAt: null, settlementTx: null, dueDate: d.toISOString().slice(0, 10), parentId: o.parentId || o.id, instance: (o.instance || 1) + 1, createdAt: iso(this.now) });
              }
            }
          }
          break;
        }
        default: break;
      }
      (this.s.outcomes ||= []).push({ id: this.id('out'), accountId: d.accountId, decisionId, kind: c.action, at: iso(this.now), txHash });
      this.notify(d.accountId, `Agent ${c.action.replace('_', ' ')} confirmed`, d.reasonSummary.slice(0, 160), 'success');
      return d;
    },

    /** SYSTEM: reconcile the ledger with on-chain balances (§23.7, VLT-010). Unknown increases are deposits. */
    reconcileAgentTreasury(actor, { accountId, chain, evidence }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const acc = this.find('accounts', accountId); const t = this.agentTreasury(accountId);
      const report = [];
      for (const [sym, tk] of Object.entries(chain.tokens)) {
        this.ensureCoreLedger(acc.id, sym);
        const protGl = this.ledgerAccount(acc.id, 'protected', sym, 'asset', `Protected in vaults (${sym})`);
        const opBal = this.operatingBalance(acc.id, sym); const prot = this.glBalance(protGl.id);
        const chainFree = Number(tk.free); const chainProt = Number(tk.protected);
        // protected moved (owner funded / released a vault)
        if (chainProt > prot) this.post({ accountId: acc.id, txnId: `recon:${evidence?.block || this.now}`, memo: `Protected in on-chain vault`, lines: [{ gl: protGl.id, debit: chainProt - prot, credit: 0 }, { gl: this.operatingGl(acc.id, sym).id, debit: 0, credit: Math.min(chainProt - prot, opBal) }, ...(chainProt - prot > opBal ? [{ gl: this.ledgerAccount(acc.id, 'external_in', sym, 'equity', `Funds received (${sym})`).id, debit: 0, credit: chainProt - prot - opBal }] : [])] });
        if (chainProt < prot) this.post({ accountId: acc.id, txnId: `recon:${evidence?.block || this.now}`, memo: `Vault released to owner`, lines: [{ gl: this.ledgerAccount(acc.id, 'external_out', sym, 'expense', `Payments made (${sym})`).id, debit: prot - chainProt, credit: 0 }, { gl: protGl.id, debit: 0, credit: prot - chainProt }] });
        const op2 = this.operatingBalance(acc.id, sym);
        if (chainFree > op2) {
          const amt = chainFree - op2;
          this.post({ accountId: acc.id, txnId: `recon:${evidence?.block || this.now}:${sym}`, memo: `Deposit verified on ${t.network} (${format(amt, sym)})`, lines: [{ gl: this.operatingGl(acc.id, sym).id, debit: amt, credit: 0 }, { gl: this.ledgerAccount(acc.id, 'external_in', sym, 'equity', `Funds received (${sym})`).id, debit: 0, credit: amt }] });
          report.push({ asset: sym, kind: 'deposit', amount: amt });
          this.notify(accountId, 'Deposit verified on-chain', `${format(amt, sym)} received into your treasury vault.`, 'success');
        } else if (chainFree < op2) {
          const amt = op2 - chainFree;
          this.post({ accountId: acc.id, txnId: `recon:${evidence?.block || this.now}:${sym}`, memo: `Owner withdrawal verified on ${t.network}`, lines: [{ gl: this.ledgerAccount(acc.id, 'external_out', sym, 'expense', `Payments made (${sym})`).id, debit: amt, credit: 0 }, { gl: this.operatingGl(acc.id, sym).id, debit: 0, credit: amt }] });
          report.push({ asset: sym, kind: 'withdrawal', amount: amt });
        }
      }
      t.chain = chain; t.lastSync = iso(this.now); t.vaults = chain.vaults || t.vaults;
      (this.s.reconciliationRuns ||= []).unshift({ id: this.id('rcn'), accountId, at: iso(this.now), block: evidence?.block || null, adjustments: report, status: 'matched' });
      if (this.s.reconciliationRuns.length > 200) this.s.reconciliationRuns.length = 200;
      return { adjustments: report };
    },

    // ======================================================== private payment-capacity proofs (ZK)
    /** Owner consents to let one counterparty obtain ZK proofs "can pay ≥ X" (up to maxAmount, a few times). */
    createCapacityGrant(actor, { accountId, counterparty, maxAmount, expiresAt, maxAttempts = 3 }) {
      const acc = this.find('accounts', accountId, 'Account');
      if (actor.type !== 'user' || this.roleFor(actor.id, acc) !== 'owner') throw new DomainError('FORBIDDEN', 'Only the owner can authorise capacity proofs');
      this.agentTreasury(accountId);
      if (!String(counterparty || '').trim()) throw new DomainError('VALIDATION', 'Name the counterparty');
      if (!Number.isSafeInteger(maxAmount) || maxAmount <= 0) throw new DomainError('VALIDATION', 'Maximum amount must be positive');
      if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new DomainError('VALIDATION', 'Allow 1–10 attempts');
      if (!Date.parse(expiresAt) || Date.parse(expiresAt) <= this.now) throw new DomainError('VALIDATION', 'Expiry must be in the future');
      const g = { id: this.id('cg'), accountId, counterparty: String(counterparty).trim(), maxAmount, asset: 'USDC', expiresAt, maxAttempts, attempts: 0, proofs: [], status: 'active', createdAt: iso(this.now), createdBy: actor.id };
      (this.s.capacityGrants ||= []).push(g);
      this.audit(actor, accountId, 'zk.capacity.grant', 'ok', `${g.counterparty} ≤ ${format(maxAmount, 'USDC')}`);
      return g;
    },
    revokeCapacityGrant(actor, { grantId }) {
      const g = (this.s.capacityGrants || []).find((x) => x.id === grantId); if (!g) throw new DomainError('NOT_FOUND', 'Grant not found');
      if (actor.type !== 'user' || this.roleFor(actor.id, this.find('accounts', g.accountId)) !== 'owner') throw new DomainError('FORBIDDEN', 'Only the owner can revoke');
      g.status = 'revoked'; return g;
    },
    /** Pure check, run BEFORE payment so a counterparty is never charged for an impossible request. */
    checkCapacityRequest(grantId, amount) {
      const g = (this.s.capacityGrants || []).find((x) => x.id === grantId);
      if (!g || g.status !== 'active') return { ok: false, code: 'NOT_FOUND', reason: 'No active capacity grant with that id' };
      if (Date.parse(g.expiresAt) <= this.now) return { ok: false, code: 'EXPIRED', reason: 'This grant has expired' };
      if (g.attempts >= g.maxAttempts) return { ok: false, code: 'LIMIT', reason: 'This grant has used all its attempts (anti-probing limit)' };
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > g.maxAmount) return { ok: false, code: 'AMOUNT', reason: `Amount must be positive and at most the authorised ${format(g.maxAmount, 'USDC')}` };
      return { ok: true, grant: g };
    },
    /** What the business can still pay after every other commitment (verified chain state). Never revealed. */
    coverableAmount(accountId) {
      const t = this.agentTreasury(accountId); if (!t.chain?.tokens?.USDC) return 0;
      const u = t.chain.tokens.USDC; const s = this.eligibleSurplus(accountId, t.chain).USDC;
      return Math.max(0, Number(u.free) + Number(u.supplied || 0) - Number(u.debt || 0) - s.reservedObligations);
    },
    /** SYSTEM: record an attempt (success or not: both count, so the balance can't be binary-searched). */
    capacityAttempt(actor, { grantId, amount, ok, proofRef }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const g = (this.s.capacityGrants || []).find((x) => x.id === grantId); if (!g) throw new DomainError('NOT_FOUND', 'Grant not found');
      g.attempts += 1; g.proofs.push({ at: iso(this.now), amount, ok, proofRef: proofRef || null });
      this.notify(g.accountId, ok ? 'Payment-capacity proof issued' : 'Payment-capacity proof refused', `${g.counterparty} asked about ${format(amount, 'USDC')}. ${ok ? 'A zero-knowledge proof was issued; your balance stayed private.' : 'You could not cover it after other commitments; no balance was revealed.'}`, ok ? 'info' : 'warning');
      return g;
    },
    setAgentMarket(actor, { accountId, market }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const t = this.agentTreasury(accountId); t.market = { ...market, at: iso(this.now) };
      return { ok: true };
    },
    agentView(accountId) {
      const t = (this.s.agentTreasuries || []).find((x) => x.accountId === accountId);
      if (!t) return null;
      const decisions = (this.s.agentDecisions || []).filter((d) => d.accountId === accountId).slice(0, 50);
      const executed = decisions.filter((d) => d.execution?.status === 'confirmed').length;
      return {
        network: t.network, simulated: t.simulated, vault: t.vault, owner: t.owner, agent: t.agent, explorer: t.explorer, status: t.status, statusAt: t.statusAt || null,
        mandate: this.activeAgentMandate(accountId), mandates: t.mandates, pendingMandate: t.pendingMandate, policy: t.policy, tokens: t.tokens, protocols: t.protocols,
        chain: t.chain || null, lastSync: t.lastSync, surplus: t.chain ? this.eligibleSurplus(accountId, t.chain) : null, decisions, market: t.market || null, vaults: t.vaults || [],
        metrics: { decisions: decisions.length, executed, rejected: decisions.filter((d) => d.outcome === 'reject').length, outcomes: (this.s.outcomes || []).filter((o) => o.accountId === accountId).length },
        reconciliation: (this.s.reconciliationRuns || []).filter((r) => r.accountId === accountId).slice(0, 10),
        capacityGrants: (this.s.capacityGrants || []).filter((g) => g.accountId === accountId),
      };
    },
  });
}

