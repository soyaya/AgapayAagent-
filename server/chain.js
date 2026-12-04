// Ethereum/EVM client for the Agapay treasury: operator actions (capped by the on-chain mandate),
// and a confirmations-aware reader of treasury events for the ledger indexer.
import { ethers } from 'ethers';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ABI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'abi');
export const loadArtifact = (name) => JSON.parse(fs.readFileSync(path.join(ABI_DIR, `${name}.json`), 'utf8'));
const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function decimals() view returns (uint8)', 'function transfer(address,uint256) returns (bool)'];

/** Human-readable reasons for treasury custom errors (surfaced to users and the audit log). */
export const REVERT_REASONS = {
  NotOperator: 'Agapay is not (or no longer) an authorised operator of this treasury account. Re-grant the operator in Settings → Wallet.',
  MandateExpired: 'The operator mandate on your treasury account has expired. Renew it in Settings → Wallet.',
  ExceedsPerTxCap: 'This payment is above the per-payment limit you set on-chain for Agapay.',
  ExceedsDailyCap: 'This payment would exceed the daily limit you set on-chain for Agapay.',
  InsufficientAvailable: 'Your treasury account does not have enough unlocked USDC.',
  OperatorFundingDisabled: 'You have not allowed Agapay to top up this vault on-chain.',
  ExceedsTarget: 'This top-up would take the vault above its target.',
  EnforcedPause: 'The treasury is paused by the platform emergency control.',
  RefUsed: 'This payment was already submitted on-chain (duplicate prevented).',
};

export class ChainClient {
  constructor({ rpcUrl, treasuryAddress, attestationsAddress, operatorKey, confirmations = 1, startBlock = 0, network = 'evm', explorerUrl = '' }) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { polling: true, pollingInterval: 1000 });
    // NonceManager: the operator sends several transactions in quick succession (payouts, approvals,
    // redeposits); relying on the node's pending count can reuse a nonce. Reset after any failure.
    this.operatorWallet = operatorKey ? new ethers.Wallet(operatorKey, this.provider) : null;
    this.operator = this.operatorWallet ? new ethers.NonceManager(this.operatorWallet) : null;
    this.treasury = new ethers.Contract(treasuryAddress, loadArtifact('AgapayTreasury').abi, this.operator || this.provider);
    this.attestations = attestationsAddress ? new ethers.Contract(attestationsAddress, loadArtifact('AgapayAttestations').abi, this.operator || this.provider) : null;
    Object.assign(this, { rpcUrl, treasuryAddress, attestationsAddress, confirmations: Math.max(1, confirmations), startBlock, network, explorerUrl });
  }
  async init() {
    this.tokenAddress = await this.treasury.token();
    this.token = new ethers.Contract(this.tokenAddress, ERC20, this.operator || this.provider);
    this.chainId = Number((await this.provider.getNetwork()).chainId);
    return this;
  }
  get operatorAddress() { return this.operatorWallet?.address?.toLowerCase() || null; }
  static saltFor(accountId) { return ethers.id(`agapay:${accountId}`); }
  static chainAccountId(owner, salt) { return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [owner, salt])); }

  decodeRevert(e) {
    const data = e?.data || e?.info?.error?.data || e?.error?.data;
    try { const d = this.treasury.interface.parseError(data); if (d) return { name: d.name, message: REVERT_REASONS[d.name] || d.name }; } catch { /* not a custom error */ }
    return { name: 'ChainError', message: e?.shortMessage || e?.message || 'Transaction failed' };
  }
  async send(fn) {
    try { const tx = await fn(); const rcpt = await tx.wait(this.confirmations); return { hash: tx.hash, blockNumber: rcpt.blockNumber }; } catch (e) {
      this.operator?.reset();
      const r = this.decodeRevert(e); const err = new Error(r.message); err.revert = r.name; err.retryable = r.name === 'ChainError'; throw err;
    }
  }
  /** Operator payout from the account's unlocked balance; `ref` is single-use per account on-chain. */
  payout(chainAccountId, to, amount, ref) { return this.send(() => this.treasury.operatorPayout(chainAccountId, to, amount, ref)); }
  fundVault(chainVaultId, amount) { return this.send(() => this.treasury.fundVault(chainVaultId, amount)); }
  async redeposit(chainAccountId, amount) {
    const allowance = await this.token.allowance(this.operatorWallet.address, this.treasuryAddress);
    if (allowance < BigInt(amount)) await this.send(() => this.token.approve(this.treasuryAddress, ethers.MaxUint256));
    return this.send(() => this.treasury.deposit(chainAccountId, amount));
  }
  async head() { return (await this.provider.getBlockNumber()) - (this.confirmations - 1); }
  /** Treasury events in [from, to], decoded to plain JSON. */
  async events(from, to) {
    const logs = await this.treasury.queryFilter('*', from, to);
    return logs.filter((l) => l.fragment).map((l) => {
      const args = {};
      l.fragment.inputs.forEach((inp, i) => { const v = l.args[i]; args[inp.name] = typeof v === 'bigint' ? v.toString() : typeof v === 'string' ? v.toLowerCase() : v; });
      return { name: l.fragment.name, args, txHash: l.transactionHash, logIndex: l.index, blockNumber: l.blockNumber };
    }).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  }
  async treasuryBalance() { return (await this.token.balanceOf(this.treasuryAddress)).toString(); }
}
