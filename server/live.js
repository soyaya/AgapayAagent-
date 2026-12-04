// Live runtime: chain indexer, outbox worker (Paycrest + on-chain operator), FX sync, ZK snapshots.
// Every external effect is fed back into the engine only through system commands, serialised with
// all other writes, so the ledger is always consistent with confirmed on-chain and provider evidence.
import { ethers } from 'ethers';
import { PaycrestError } from './providers/paycrest.js';

const MAX_ATTEMPTS = 5;

export class LiveRuntime {
  constructor({ getApp, exclusive, save, chain, paycrest, log = console.log, pollMs = 1500, fxEveryMs = 60000, network = 'base' }) {
    Object.assign(this, { getApp, exclusive, save, chain, paycrest, log, pollMs, fxEveryMs, network });
    this.lastFx = 0; this.running = false; this.timer = null; this.ticks = 0;
  }
  get app() { return this.getApp(); }
  start() { this.timer = setInterval(() => this.tick().catch((e) => this.log(`live tick: ${e.message}`)), this.pollMs); return this; }
  stop() { clearInterval(this.timer); }
  async sys(command, payload) {
    return this.exclusive(async () => { const r = this.app.dispatchSystem(command, payload); if (r.ok) this.save(); return r; });
  }
  /** One full cycle; also used directly by tests to step deterministically. */
  async tick() {
    if (this.running) return;
    this.running = true;
    try { await this.syncFx(); await this.index(); await this.processOutbox(); await this.index(); this.ticks++; } finally { this.running = false; }
  }
  async syncFx(force = false) {
    if (!this.paycrest || (!force && Date.now() - this.lastFx < this.fxEveryMs)) return;
    try { const rate = await this.paycrest.rate(100, 'NGN'); await this.sys('setFxRate', { base: 'USDC', quote: 'NGN', rate }); this.lastFx = Date.now(); } catch (e) { this.log(`fx: ${e.message}`); }
  }
  async index() {
    const head = await this.chain.head();
    const st = this.app.state;
    let from = (st.chainCursor?.block ?? (this.chain.startBlock - 1)) + 1;
    while (from <= head) {
      const to = Math.min(head, from + 1999);
      const evs = await this.chain.events(from, to);
      await this.exclusive(async () => {
        for (const ev of evs) {
          const r = this.app.dispatchSystem('chainEvent', ev);
          if (!r.ok) this.log(`chainEvent ${ev.name} ${ev.txHash}: ${r.error.message}`);
        }
        this.app.state.chainCursor = { block: to, at: new Date().toISOString() };
        this.save();
      });
      from = to + 1;
    }
  }
  async processOutbox() {
    for (const item of this.app.eng.pendingOutbox()) {
      try { await this.handle(item); } catch (e) {
        const retryable = e instanceof PaycrestError ? e.retryable : e.retryable !== false && !e.revert;
        const attempts = (item.attempts || 0) + 1;
        this.log(`outbox ${item.kind} ${item.id}: ${e.message}`);
        if (!retryable || attempts >= MAX_ATTEMPTS) await this.sys('outboxFailed', { id: item.id, reason: e.message, retryable: retryable && attempts < MAX_ATTEMPTS });
        else await this.sys('outboxUpdate', { id: item.id, status: 'pending', error: e.message });
      }
    }
  }
  async handle(item) {
    const st = this.app.state;
    const acc = st.accounts.find((a) => a.id === item.accountId);
    const txn = item.txnId ? st.transactions.find((t) => t.id === item.txnId) : null;
    if (txn && ['failed', 'cancelled', 'settled'].includes(txn.status) && !['redeposit'].includes(item.kind)) { await this.sys('outboxUpdate', { id: item.id, status: 'done' }); return; }
    switch (item.kind) {
      case 'offramp': {
        if (!this.paycrest) throw Object.assign(new Error('Paycrest is not configured on this server'), { retryable: false });
        const r = st.recipients.find((x) => x.id === txn.destination.id);
        if (!txn.paycrest) {
          const rate = Number(st.fx?.['USDC/NGN']?.rate || await this.paycrest.rate(100, 'NGN'));
          const fiat = txn.fiat ? txn.fiat.amount : Math.floor(Number(txn.amount) * rate / 1e4); // NGN kobo
          const order = await this.paycrest.createOfframpOrder({ fiatAmount: (fiat / 100).toFixed(2), currency: 'NGN', institution: r.institution, accountIdentifier: r.accountNumber, accountName: r.accountName || r.name, memo: txn.memo?.slice(0, 60), reference: txn.id, refundAddress: this.chain.operatorAddress });
          const pa = order.providerAccount || {};
          const res = await this.sys('offrampOrderCreated', { txnId: txn.id, order: { id: order.id, receiveAddress: pa.receiveAddress, amountToTransferUnits: ethers.parseUnits(String(pa.amountToTransfer), 6).toString(), rate: order.rate || String(rate), transactionFee: order.transactionFee || null, validUntil: pa.validUntil } });
          if (!res.ok || res.result?.ok === false) { await this.sys('outboxUpdate', { id: item.id, status: 'done', error: 'order rejected by funds check' }); return; }
        }
        const fresh = this.app.state.transactions.find((t) => t.id === txn.id);
        await this.submitPayout(item, fresh, acc, fresh.paycrest.receiveAddress, fresh.paycrest.amountToTransfer);
        return;
      }
      case 'usdc_transfer': return this.submitPayout(item, txn, acc, txn.payoutTo, txn.amount);
      case 'fund_vault': {
        const v = st.vaults.find((x) => x.id === txn.destination.id);
        await this.sys('payoutSubmitted', { txnId: txn.id, ref: ethers.id(`${txn.id}:${txn.attempts}`) });
        await this.chain.fundVault(v.chainVaultId, txn.amount);
        await this.sys('outboxUpdate', { id: item.id, status: 'done' });
        return;
      }
      case 'redeposit': case 'onramp_deposit': {
        await this.chain.redeposit(acc.chain.chainAccountId, item.data.amount);
        await this.sys('outboxUpdate', { id: item.id, status: 'done' });
        return;
      }
      case 'onramp': {
        const r = st.onramps.find((x) => x.id === item.data.onrampId);
        const order = await this.paycrest.createOnrampOrder({ fiatAmount: (r.fiatAmount / 100).toFixed(2), currency: 'NGN', address: this.chain.operatorAddress, refundAccount: { institution: r.refundAccount.institution, accountIdentifier: r.refundAccount.accountIdentifier, accountName: r.refundAccount.accountName || acc.name }, kyc: { accountId: acc.id }, reference: r.id });
        await this.sys('onrampOrderCreated', { onrampId: r.id, order: { id: order.id, providerAccount: order.providerAccount } });
        await this.sys('outboxUpdate', { id: item.id, status: 'done' });
        return;
      }
      default: throw Object.assign(new Error(`Unknown outbox kind ${item.kind}`), { retryable: false });
    }
  }
  async submitPayout(item, txn, acc, to, amount) {
    const ref = ethers.id(`${txn.id}:${txn.attempts}`);
    await this.sys('payoutSubmitted', { txnId: txn.id, ref });
    const r = await this.chain.payout(acc.chain.chainAccountId, to, amount, ref);
    await this.sys('payoutSubmitted', { txnId: txn.id, ref, txHash: r.hash });
    await this.sys('outboxUpdate', { id: item.id, status: 'done', data: { txHash: r.hash } });
  }
  /** Verified Paycrest webhook → engine. Amount fields are converted to USDC base units here. */
  async paycrestWebhook({ event, data }) {
    const units = (v) => { try { return v == null ? null : ethers.parseUnits(String(v), 6).toString(); } catch { return null; } };
    return this.sys('paycrestEvent', { event, data: { id: data.id, status: data.status, paymentReference: data.paymentReference || null, txHash: data.txHash || null, amountUnits: units(data.amountToTransfer ?? data.amountReceived) } });
  }
}
