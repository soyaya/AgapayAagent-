// Agent economic activity (master spec §45–54, §125): the Agapay agent's own Hedera account sells
// treasury intelligence over x402 and pays for its own external inputs. Its books are kept here,
// strictly separate from customer treasuries (Final rule 15): customer deposits can never become agent
// revenue, and the agent can never raise its own budget.
import { DomainError, iso, DAY } from './engine.js';
import { format } from './money.js';

export const DEFAULT_SERVICES = [
  { id: 'treasury-health-report', name: 'Treasury Health Report', description: 'Liquidity, obligations coverage, DeFi exposure and a 30-day forecast for any Hedera account or Agapay treasury.', price: 250000, asset: 'USDC', unit: 'report' },
  { id: 'capacity-proof', name: 'Private Payment-Capacity Proof', description: 'Zero-knowledge proof that an Agapay business can pay your invoice after all its other commitments — without revealing its balance. Requires the business’s grant.', price: 500000, asset: 'USDC', unit: 'proof' },
  { id: 'defi-opportunity-scan', name: 'DeFi Opportunity Scan', description: 'Live SaucerSwap and Bonzo opportunities ranked for a given balance and risk limit.', price: 100000, asset: 'USDC', unit: 'scan' },
];

export function installEconomy(Engine) {
  Object.assign(Engine.prototype, {
    economy() {
      return (this.s.economy ||= { agentAccount: null, services: DEFAULT_SERVICES.map((x) => ({ ...x, active: true })), payments: [], purchases: [], entries: [], providers: [], budget: { dailyDataUsd: 2, perRequestUsd: 0.25, operatingReserveUsd: 1 }, anchors: [], builderAccounts: [] });
    },
    /** SYSTEM: the agent's own Hedera account (separate from every customer treasury). */
    registerAgentAccount(actor, { network, accountId, evmAddress, explorer, simulated = false, builderAccounts = [], providers = [] }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const e = this.economy();
      e.agentAccount = { network, accountId, evmAddress: evmAddress?.toLowerCase() || null, explorer: explorer || null, simulated, registeredAt: e.agentAccount?.registeredAt || iso(this.now) };
      e.builderAccounts = builderAccounts.map((x) => String(x).toLowerCase());
      for (const p of providers) if (!e.providers.some((x) => x.id === p.id)) e.providers.push({ ...p, approved: true });
      return e.agentAccount;
    },
    /** Platform admin manages the catalogue and the agent's spending budget; the agent cannot. */
    createService(actor, { id, name, description, price, asset = 'USDC', active = true }) {
      const u = this.s.users.find((x) => x.id === actor.id);
      if (actor.type !== 'user' || !u?.platformAdmin) throw new DomainError('FORBIDDEN', 'Only Agapay platform administrators manage agent services');
      if (!/^[a-z0-9-]{3,40}$/.test(id || '')) throw new DomainError('VALIDATION', 'Service id: 3–40 lowercase letters, digits or dashes');
      if (!Number.isSafeInteger(price) || price <= 0) throw new DomainError('VALIDATION', 'Price must be a positive amount');
      const e = this.economy(); const ex = e.services.find((s) => s.id === id);
      const svc = { id, name, description: description || '', price, asset, active, unit: 'request' };
      if (ex) Object.assign(ex, svc); else e.services.push(svc);
      return svc;
    },
    setAgentBudget(actor, b) {
      const u = this.s.users.find((x) => x.id === actor.id);
      if (actor.type !== 'user' || !u?.platformAdmin) throw new DomainError('AGENT_CANNOT_CHANGE_AUTHORITY', 'The agent can never increase its own budget');
      Object.assign(this.economy().budget, b);
      return this.economy().budget;
    },

    // -------------------------------------------------------------- adaptive economics
    /** Runway-aware pricing and spending (an agent that keeps itself alive). */
    economyPolicy() {
      const e = this.economy(); const sum = this.economySummary();
      const days = 7; const since = this.now - days * DAY;
      const spend7 = e.entries.filter((x) => x.direction === 'out' && Date.parse(x.at) >= since).reduce((s, x) => s + x.usd, 0);
      const burnPerDay = Math.max(spend7 / days, 0.01);
      const runwayDays = Math.max(0, sum.balanceUsd) / burnPerDay;
      const mode = runwayDays < 7 ? 'conserve' : runwayDays > 60 ? 'growth' : 'normal';
      const priceMultiplier = mode === 'conserve' ? 1.5 : mode === 'growth' ? 0.8 : 1;
      const dataBudgetToday = mode === 'conserve' ? e.budget.dailyDataUsd / 2 : e.budget.dailyDataUsd;
      const spentToday = e.entries.filter((x) => x.direction === 'out' && x.kind === 'data' && x.at.slice(0, 10) === this.today).reduce((s, x) => s + x.usd, 0);
      return { mode, runwayDays: Math.round(runwayDays * 10) / 10, burnPerDay, priceMultiplier, dataBudgetToday, dataSpentToday: spentToday, dataBudgetLeft: Math.max(0, dataBudgetToday - spentToday) };
    },
    priceFor(serviceId) {
      const svc = this.economy().services.find((s) => s.id === serviceId && s.active);
      if (!svc) throw new DomainError('NOT_FOUND', 'Unknown service');
      return { ...svc, price: Math.round(svc.price * this.economyPolicy().priceMultiplier) };
    },
    /** Pure check before the agent pays for an input (§51 steps 2–5). */
    authorizePurchase({ providerId, usdAmount }) {
      const e = this.economy(); const pol = this.economyPolicy(); const reasons = [];
      const p = e.providers.find((x) => x.id === providerId);
      if (!p || !p.approved) reasons.push('provider is not approved');
      if (usdAmount > e.budget.perRequestUsd) reasons.push(`$${usdAmount} exceeds the $${e.budget.perRequestUsd} per-request limit`);
      if (usdAmount > pol.dataBudgetLeft) reasons.push(`only $${pol.dataBudgetLeft.toFixed(4)} of today's data budget left (${pol.mode} mode)`);
      const sum = this.economySummary();
      if (sum.balanceUsd - usdAmount < e.budget.operatingReserveUsd) reasons.push(`would breach the $${e.budget.operatingReserveUsd} operating reserve`);
      return { ok: reasons.length === 0, reasons, policy: pol };
    },

    // -------------------------------------------------------------- verified money in / out
    /** SYSTEM: an x402 payment settled on-chain and was verified (§50: unverified payment never activates service). */
    economyPaymentVerified(actor, { paymentId, serviceId, payer, asset, amount, usd, txId, network, request }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const e = this.economy();
      if (!txId) throw new DomainError('SETTLEMENT_UNVERIFIED', 'No settlement reference');
      const dup = e.payments.find((x) => x.txId === txId);
      if (dup) return dup;
      const self = e.agentAccount && [e.agentAccount.accountId, e.agentAccount.evmAddress].includes(String(payer).toLowerCase());
      if (self) throw new DomainError('VALIDATION', 'The agent cannot pay itself');
      if ((this.s.agentTreasuries || []).some((t) => t.vault === String(payer).toLowerCase())) throw new DomainError('VALIDATION', 'Customer treasury funds are never agent revenue');
      const builder = e.builderAccounts.includes(String(payer).toLowerCase());
      const pay = { id: paymentId || this.id('xpay'), serviceId, payer, asset, amount, usd, txId, network, status: 'settled', delivered: false, at: iso(this.now), external: !builder, request: request || null };
      e.payments.unshift(pay);
      this.economyEntry({ direction: 'in', kind: builder ? 'revenue_builder' : 'revenue', asset, amount, usd, counterparty: payer, serviceRef: serviceId, txId, network });
      return pay;
    },
    economyServiceDelivered(actor, { paymentId, outputHash }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const p = this.economy().payments.find((x) => x.id === paymentId);
      if (!p) throw new DomainError('NOT_FOUND', 'Payment not found');
      if (p.status !== 'settled') throw new DomainError('SETTLEMENT_UNVERIFIED', 'Service is delivered only after verified settlement');
      p.delivered = true; p.outputHash = outputHash; p.deliveredAt = iso(this.now);
      return p;
    },
    /** SYSTEM: the agent paid for an input (data, inference) or a network fee. */
    economyPurchaseRecorded(actor, { kind = 'data', providerId, asset, amount, usd, txId, network, purpose, responseHash, status = 'settled' }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const e = this.economy();
      if (txId && e.purchases.some((x) => x.txId === txId && x.kind === kind)) return e.purchases.find((x) => x.txId === txId);
      const pur = { id: this.id('xbuy'), kind, providerId: providerId || null, asset, amount, usd, txId: txId || null, network, purpose: purpose || '', responseHash: responseHash || null, status, at: iso(this.now) };
      e.purchases.unshift(pur);
      if (status === 'settled') this.economyEntry({ direction: 'out', kind, asset, amount, usd, counterparty: providerId || 'hedera-network', serviceRef: purpose, txId, network });
      return pur;
    },
    economyEntry({ direction, kind, asset, amount, usd, counterparty, serviceRef, txId, network }) {
      const e = this.economy();
      const entry = { id: this.id('xen'), transactionId: txId || null, direction, kind, asset, amount, usd: Math.round(usd * 1e6) / 1e6, accountingValue: `${(Math.round(usd * 1e6) / 1e6).toFixed(6)} USDC-eq`, counterparty, serviceRef: serviceRef || null, at: iso(this.now), settlementStatus: 'settled', network, txHash: txId || null, anchored: false };
      e.entries.unshift(entry);
      return entry;
    },
    economyAnchored(actor, { entryIds, anchor }) {
      if (actor.type !== 'system') throw new DomainError('FORBIDDEN', 'System only');
      const e = this.economy();
      for (const x of e.entries) if (entryIds.includes(x.id)) { x.anchored = true; x.anchor = anchor; }
      e.anchors.unshift({ ...anchor, entries: entryIds.length });
      return anchor;
    },
    economySummary() {
      const e = this.economy(); const sum = (f) => e.entries.filter(f).reduce((s, x) => s + x.usd, 0);
      const revenue = sum((x) => x.kind === 'revenue'); const builderRevenue = sum((x) => x.kind === 'revenue_builder');
      const data = sum((x) => x.kind === 'data'); const inference = sum((x) => x.kind === 'inference'); const fees = sum((x) => x.kind === 'network_fee');
      const expenses = data + inference + fees;
      const startingFunds = e.startingUsd || 0;
      return { revenue, builderRevenue, data, inference, fees, expenses, net: revenue - expenses, balanceUsd: startingFunds + revenue + builderRevenue - expenses, customers: new Set(e.payments.filter((p) => p.external).map((p) => p.payer)).size, payments: e.payments.length };
    },
    /** Revenue allocation order (§54): reserve → expenses → data → fees → surplus. */
    revenueAllocation() {
      const e = this.economy(); const s = this.economySummary(); let left = Math.max(0, s.balanceUsd);
      const take = (x) => { const v = Math.min(left, Math.max(0, x)); left -= v; return v; };
      return { operatingReserve: take(e.budget.operatingReserveUsd), approvedExpenses: take(s.inference), expectedData: take(e.budget.dailyDataUsd * 7), networkFees: take(0.05), surplus: left };
    },
    economyView() {
      const e = this.economy();
      return { agentAccount: e.agentAccount, services: e.services.filter((s) => s.active).map((s) => ({ ...s, currentPrice: this.priceFor(s.id).price })), payments: e.payments.slice(0, 50), purchases: e.purchases.slice(0, 50), entries: e.entries.slice(0, 100), summary: this.economySummary(), policy: this.economyPolicy(), allocation: this.revenueAllocation(), budget: e.budget, providers: e.providers, anchors: e.anchors.slice(0, 20) };
    },
  });
}

export const fmtUsd = (x) => `$${Number(x).toFixed(x < 1 ? 4 : 2)}`;
export { format };
