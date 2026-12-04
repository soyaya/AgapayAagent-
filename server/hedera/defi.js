// Hedera DeFi adapter (master spec §40–41, §70, §107–110). Reads the customer's AgapayMandateVault,
// Bonzo Finance (Aave v2 interface) and SaucerSwap V2 (QuoterV2), and executes ONLY through the vault,
// so every action is bounded on-chain by the owner's mandate. Uses Hedera's JSON-RPC relay (hashio).
import { ethers } from 'ethers';
import { loadArtifact } from '../chain.js';

const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)'];
const QUOTER = ['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)'];
const POOL = [
  'function getUserAccountData(address user) view returns (uint256 totalCollateral, uint256 totalDebt, uint256 availableBorrows, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
  'function getReserveData(address asset) view returns (tuple(uint256 configuration, uint128 liquidityIndex, uint128 variableBorrowIndex, uint128 currentLiquidityRate, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint8 id))',
];
const ORACLE = ['function getAssetPrice(address asset) view returns (uint256)'];
const RAY = 10n ** 27n;
const rayToBps = (r) => Number((BigInt(r) * 10000n) / RAY);
export const encodePath = (a, fee, b) => ethers.solidityPacked(['address', 'uint24', 'address'], [a, fee, b]);

export class HederaDeFi {
  constructor({ provider, agentSigner, ownerSigner = null, vault, tokens, protocols, feeTiers = [1500, 3000, 500, 10000], simulated = false, explorer = null, network = 'testnet', log = () => {} }) {
    Object.assign(this, { provider, agentSigner, ownerSigner, tokens, protocols, feeTiers, simulated, explorer, network, log });
    this.vaultAddress = vault;
    const vabi = loadArtifact('AgapayMandateVault').abi;
    this.vaultIface = new ethers.Interface(vabi);
    this.vault = new ethers.Contract(vault, vabi, agentSigner);
    this.vaultOwner = ownerSigner ? this.vault.connect(ownerSigner) : null;
    this.pool = new ethers.Contract(protocols.pool, POOL, provider);
    this.oracle = new ethers.Contract(protocols.oracle, ORACLE, provider);
    this.quoter = new ethers.Contract(protocols.quoter, QUOTER, provider);
  }
  tokenBySymbol(sym) { const t = this.tokens[sym]; if (!t) throw new Error(`Unknown token ${sym}`); return t; }
  txUrl(hash) { return this.explorer && hash ? `${this.explorer}/transaction/${hash}` : null; }

  // ------------------------------------------------------------------ reads
  async prices() {
    const syms = Object.keys(this.tokens); const raw = {};
    await Promise.all(syms.map(async (s) => { try { raw[s] = await this.oracle.getAssetPrice(this.tokens[s].address); } catch { raw[s] = 0n; } }));
    const base = raw.USDC && raw.USDC > 0n ? raw.USDC : null; // express in USD via USDC ≈ $1, whatever the oracle's base unit
    const out = {};
    for (const s of syms) out[s] = base && raw[s] > 0n ? Number((raw[s] * 10n ** 8n) / base) / 1e8 : null;
    return { prices: out, source: 'Bonzo price oracle', raw };
  }
  async market(sym) {
    const t = this.tokens[sym];
    try {
      const r = await this.pool.getReserveData(t.address);
      const active = ((BigInt(r.configuration) >> 56n) & 1n) === 1n && r.aTokenAddress !== ethers.ZeroAddress;
      const holder = this.simulated ? this.protocols.pool : r.aTokenAddress;
      const liquidity = active ? Number(await new ethers.Contract(t.address, ERC20, this.provider).balanceOf(holder)) : 0;
      return { active, supplyApyBps: rayToBps(r.currentLiquidityRate), borrowAprBps: rayToBps(r.currentVariableBorrowRate), liquidity, ltvBps: Number(BigInt(r.configuration) & 0xffffn), liqThresholdBps: Number((BigInt(r.configuration) >> 16n) & 0xffffn), aToken: r.aTokenAddress, debtToken: r.variableDebtTokenAddress, source: 'Bonzo LendingPool.getReserveData' };
    } catch (e) { return { active: false, error: e.shortMessage || e.message, source: 'Bonzo LendingPool.getReserveData' }; }
  }
  async quote(fromSym, toSym, amountIn) {
    const a = this.tokens[fromSym].address; const b = this.tokens[toSym].address; let best = null;
    for (const fee of this.feeTiers) {
      try {
        const path = encodePath(a, fee, b);
        const r = await this.quoter.quoteExactInput.staticCall(path, amountIn);
        const out = BigInt(r.amountOut ?? r[0]);
        if (!best || out > best.amountOut) best = { from: fromSym, to: toSym, fee, path, amountIn: Number(amountIn), amountOut: out };
      } catch { /* pool for this fee tier does not exist */ }
    }
    return best ? { ...best, amountOut: Number(best.amountOut), source: 'SaucerSwap V2 QuoterV2', ts: Date.now() } : null;
  }
  async snapshot() {
    const block = await this.provider.getBlock('latest');
    const syms = Object.keys(this.tokens);
    const m = await this.vault.mandate();
    const paused = await this.vault.paused();
    const { prices, source: priceSource } = await this.prices();
    const markets = {}; await Promise.all(syms.map(async (s) => { markets[s] = await this.market(s); }));
    const tokens = {};
    for (const s of syms) {
      const t = this.tokens[s];
      const [free, prot, lim, rem, sp] = await Promise.all([this.vault.freeBalance(t.address), this.vault.protectedBalance(t.address), this.vault.limits(t.address), this.vault.remainingToday(t.address), this.vault.suppliedPrincipal(t.address)]);
      let supplied = 0; let debt = 0;
      if (markets[s].active) {
        const [a, d] = await Promise.all([new ethers.Contract(markets[s].aToken, ERC20, this.provider).balanceOf(this.vaultAddress), new ethers.Contract(markets[s].debtToken, ERC20, this.provider).balanceOf(this.vaultAddress)]);
        supplied = Number(a); debt = Number(d);
      }
      tokens[s] = { address: t.address, decimals: t.decimals, free: Number(free), protected: Number(prot), supplied, suppliedPrincipal: Number(sp), debt, price: prices[s] ?? (s === 'USDC' ? 1 : null), priceTs: block.timestamp * 1000, limits: { approved: lim.approved, maxPerTx: Number(lim.maxPerTx), dailyCap: Number(lim.dailyCap), maxExposure: Number(lim.maxExposure), remainingToday: Number(rem) } };
    }
    const acct = await this.pool.getUserAccountData(this.vaultAddress);
    const usdOf = (s, u) => (tokens[s].price || 0) * u / 10 ** tokens[s].decimals;
    const collateralUsd = syms.reduce((x, s) => x + usdOf(s, tokens[s].supplied), 0);
    const debtUsd = syms.reduce((x, s) => x + usdOf(s, tokens[s].debt), 0);
    const hfRaw = BigInt(acct.healthFactor);
    const healthFactor = hfRaw > 10n ** 30n ? Infinity : Number(hfRaw) / 1e18;
    // probe quotes between every pair (10% of the source's free balance, at least one unit)
    const quotes = [];
    for (const a of syms) for (const b of syms) {
      if (a === b) continue;
      const probe = Math.max(10 ** tokens[a].decimals, Math.floor(tokens[a].free / 10));
      const q = await this.quote(a, b, probe); if (q) quotes.push(q);
    }
    const vcount = Number(await this.vault.vaultCount());
    const vaults = [];
    for (let i = 0; i < vcount; i++) {
      const v = await this.vault.vaults(i);
      const sym = syms.find((s) => this.tokens[s].address.toLowerCase() === v.token.toLowerCase()) || v.token;
      vaults.push({ id: i, token: sym, target: Number(v.target), targetDate: new Date(Number(v.targetDate) * 1000).toISOString().slice(0, 10), unlock: ['date', 'amount', 'both'][Number(v.unlock)], balance: Number(v.balance), purpose: ethers.decodeBytes32String(v.purpose).replace(/\0/g, '') || `Vault ${i}`, unlocked: await this.vault.isUnlocked(i) });
    }
    return {
      block: block.number, dataTs: block.timestamp * 1000,
      chain: {
        tokens, vaults,
        account: { healthFactor, collateralUsd, debtUsd, liqThreshold: Number(acct.currentLiquidationThreshold) / 10000, ltvBps: collateralUsd ? Math.round(debtUsd / collateralUsd * 10000) : 0 },
        mandate: { version: Number(m.version), expiresAt: new Date(Number(m.expiresAt) * 1000).toISOString(), revoked: m.revoked, paused, borrowEnabled: m.borrowEnabled, maxSlippageBps: Number(m.maxSlippageBps), maxLtvBps: Number(m.maxLtvBps), minHealthFactor: Number(m.minHealthFactor) / 1e18 },
      },
      markets: Object.fromEntries(Object.entries(markets).map(([s, x]) => [s, x])), quotes, priceSource,
    };
  }

  // ------------------------------------------------------------------ agent execution (through the vault only)
  callFor(action, p, { decisionId, version }) {
    const d = ethers.id(decisionId); const v = version; const T = (s) => this.tokenBySymbol(s).address;
    switch (action) {
      case 'supply': return ['supply', [d, v, T(p.token), p.amount]];
      case 'withdraw_supply': return ['withdrawSupply', [d, v, T(p.token), p.all ? ethers.MaxUint256 : p.amount]];
      case 'borrow': return ['borrow', [d, v, T(p.token), p.amount]];
      case 'repay': return ['repay', [d, v, T(p.token), p.amount]];
      case 'swap': return ['swapExactInput', [d, v, p.path, p.amountIn, p.minOut]];
      case 'pay_obligation': return ['pay', [d, v, T(p.token), p.to, p.amount]];
      default: throw new Error(`Unsupported action ${action}`);
    }
  }
  decodeError(e) {
    const data = e?.data || e?.info?.error?.data || e?.error?.data;
    if (e?.revert?.name) return `${e.revert.name}${e.revert.args?.length ? `(${e.revert.args.join(', ')})` : ''}`;
    if (typeof data === 'string' && data.startsWith('0x')) { try { const p = this.vaultIface.parseError(data); if (p) return `${p.name}${p.args.length ? `(${p.args.join(', ')})` : ''}`; } catch { /* unknown */ } }
    return e?.shortMessage || e?.reason || e?.message || 'reverted';
  }
  parseResult(receipt) {
    const out = {};
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== this.vaultAddress.toLowerCase()) continue;
      let ev; try { ev = this.vaultIface.parseLog(log); } catch { continue; }
      if (!ev) continue;
      out.event = ev.name;
      if (ev.name === 'AgentSwap') { out.amountIn = Number(ev.args.amountIn); out.amountOut = Number(ev.args.amountOut); }
      if (['AgentSupply', 'AgentWithdraw', 'AgentBorrow', 'AgentRepay', 'AgentPayment'].includes(ev.name)) out.amount = Number(ev.args.amount);
      if (ev.name === 'AgentBorrow') out.healthFactor = Number(ev.args.healthFactor) / 1e18;
    }
    return out;
  }
  /** Simulate → submit → confirm → verify the vault's event. Never reports success without on-chain evidence. */
  async execute(action, params, ctx) {
    if (action === 'swap') { // re-quote at the exact size right before execution (stale quotes are refused)
      const q = await this.quote(params.from, params.to, params.amountIn);
      if (!q) return { status: 'rejected', error: 'PROTOCOL_UNAVAILABLE: no SaucerSwap route' };
      params.path = q.path; params.quoteOut = q.amountOut;
      params.minOut = Math.floor(q.amountOut * (10000 - (ctx.toleranceBps ?? 10)) / 10000);
    }
    const [fn, args] = this.callFor(action, params, ctx);
    try { await this.vault[fn].staticCall(...args); } catch (e) { return { status: 'rejected', stage: 'simulation', error: this.decodeError(e) }; }
    let tx;
    try {
      const gas = await this.vault[fn].estimateGas(...args);
      tx = await this.vault[fn](...args, { gasLimit: (gas * 13n) / 10n + 50_000n });
    } catch (e) { return { status: 'failed', stage: 'submit', error: this.decodeError(e) }; }
    return this.confirm(tx.hash);
  }
  async confirm(hash, tries = 40) {
    for (let i = 0; i < tries; i++) {
      let r = null; try { r = await this.provider.getTransactionReceipt(hash); } catch { /* relay hiccup: keep polling, never assume failure */ }
      if (r) {
        if (r.status !== 1) return { status: 'failed', txHash: hash, url: this.txUrl(hash), error: 'reverted on-chain' };
        const result = this.parseResult(r);
        if (!result.event) return { status: 'unknown', txHash: hash, url: this.txUrl(hash), error: 'no vault event in receipt' };
        return { status: 'confirmed', txHash: hash, url: this.txUrl(hash), block: r.blockNumber, gasUsed: Number(r.gasUsed), result };
      }
      await new Promise((res) => setTimeout(res, this.simulated ? 100 : 1500));
    }
    return { status: 'unknown', txHash: hash, url: this.txUrl(hash), error: 'not confirmed yet: reconcile before any retry' };
  }
  /** Demo / audit: send an action WITHOUT the off-chain checks so the vault itself rejects it on-chain. */
  async forceSubmit(action, params, ctx) {
    const [fn, args] = this.callFor(action, params, ctx);
    let reason = null; try { await this.vault[fn].staticCall(...args); } catch (e) { reason = this.decodeError(e); }
    // Only submit when the contract itself refuses: an action blocked solely by off-chain rules (e.g. reserves
    // for obligations) is never pushed through by "force".
    if (!reason) return { status: 'not_submitted', txHash: null, url: null, reason: null, note: 'blocked by an off-chain rule the vault does not enforce; not submitted' };
    const data = this.vaultIface.encodeFunctionData(fn, args);
    let tx;
    try { tx = await this.agentSigner.sendTransaction({ to: this.vaultAddress, data, gasLimit: 400_000n }); } catch (e) {
      this.agentSigner.reset?.();
      return { status: 'rejected_onchain', txHash: null, url: null, reason: reason || this.decodeError(e), note: 'the node refused to include the reverting transaction' };
    }
    let r = null; try { r = await tx.wait(); } catch (e) { r = e.receipt || null; }
    return { status: r && r.status === 1 ? 'confirmed' : 'rejected_onchain', txHash: tx.hash, url: this.txUrl(tx.hash), reason };
  }

  // ------------------------------------------------------------------ owner operations (testnet demo custody only)
  requireOwner() { if (!this.vaultOwner) throw new Error('Owner actions need the owner wallet (sign in your wallet, or set HEDERA_OWNER_PRIVATE_KEY on testnet)'); return this.vaultOwner; }
  async ownerTx(fn, args) { const c = this.requireOwner(); const gas = await c[fn].estimateGas(...args); const tx = await c[fn](...args, { gasLimit: (gas * 13n) / 10n + 50_000n }); const r = await tx.wait(); return { txHash: tx.hash, url: this.txUrl(tx.hash), block: r.blockNumber }; }
  setMandate(t) { return this.ownerTx('setMandate', [Math.floor(Date.parse(t.expiresAt) / 1000), !!t.borrowEnabled, t.maxSlippageBps, t.maxLtvBps, ethers.parseUnits(String(t.minHealthFactor), 18)]); }
  setTokenLimits(sym, l) { return this.ownerTx('setTokenLimits', [this.tokenBySymbol(sym).address, !!l.approved, l.maxPerTx, l.dailyCap, l.maxExposure]); }
  setPaused(p) { return this.ownerTx('setPaused', [p]); }
  revoke() { return this.ownerTx('revokeMandate', []); }
  setCounterparty(addr, ok) { return this.ownerTx('setCounterparty', [addr, ok]); }
  createVault(sym, target, targetDate, unlock, purpose) { return this.ownerTx('createVault', [this.tokenBySymbol(sym).address, target, Math.floor(Date.parse(`${targetDate}T00:00:00Z`) / 1000), { date: 0, amount: 1, both: 2 }[unlock], ethers.encodeBytes32String(String(purpose).slice(0, 31))]); }
  fundVault(id, amount) { return this.ownerTx('fundVault', [id, amount]); }
}
