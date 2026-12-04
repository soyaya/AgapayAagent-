// Browser wallet integration (EIP-1193: MetaMask, Rabby, Coinbase Wallet…). The user's own wallet signs
// every action that touches protected funds; Agapay never holds the owner key.
import { BrowserProvider, Contract, parseUnits, MaxUint256 } from './vendor/ethers.min.js';

const TREASURY_ABI = [
  'function openAccount(bytes32 salt) returns (bytes32)',
  'function deposit(bytes32 accountId, uint256 amount)',
  'function withdraw(bytes32 accountId, address to, uint256 amount)',
  'function createVault(bytes32 accountId, uint256 target, uint64 targetDate, uint8 unlock) returns (uint256)',
  'function fundVault(uint256 vaultId, uint256 amount)',
  'function releaseFromVault(uint256 vaultId, uint256 amount)',
  'function setVaultOperatorFunding(uint256 vaultId, bool enabled)',
  'function setOperator(bytes32 accountId, address operator, uint256 maxPerTx, uint256 dailyCap, uint64 expiresAt)',
  'function revokeOperator(bytes32 accountId)',
  'function requestLoan(uint256 vaultId, bytes32 lenderAccountId, uint256 principal, uint256 repayAmount, uint64 repayAt) returns (uint256)',
  'function fundLoan(uint256 loanId)', 'function repayLoan(uint256 loanId)', 'function forgiveLoan(uint256 loanId)', 'function executeRepayment(uint256 loanId)',
  'function accounts(bytes32) view returns (address owner, address pendingOwner, uint256 available)',
  // custom errors: needed so reverts decode into readable messages instead of "unknown custom error"
  'error NotOwner()', 'error NotOperator()', 'error UnknownAccount()', 'error UnknownVault()', 'error AccountExists()', 'error InvalidAmount()', 'error InvalidDate()',
  'error InsufficientAvailable()', 'error ExceedsReleasable(uint256 releasable)', 'error RulesImmutable()', 'error OnlyTighten()', 'error MandateExpired()', 'error ExceedsPerTxCap()',
  'error ExceedsDailyCap()', 'error RefUsed()', 'error ZeroAddress()', 'error NotLender()', 'error NotBorrower()', 'error RepaymentNotDue()', 'error BadLoanState()', 'error SameParty()',
  'error ExceedsCommitmentLimit()', 'error RequestExpired()', 'error OperatorFundingDisabled()', 'error ExceedsTarget()', 'error SelfTransfer()', 'error EnforcedPause()',
];
const POOL_ABI = ['function deposit(uint256 assets) returns (uint256)', 'function redeem(uint256 shareAmount) returns (uint256)', 'function shares(address) view returns (uint256)', 'function totalShares() view returns (uint256)', 'function totalAssets() view returns (uint256)', 'function liquidity() view returns (uint256)', 'function previewRedeem(uint256) view returns (uint256)', 'function poolAccountId() view returns (bytes32)', 'error ZeroShares()', 'error InsufficientLiquidity()'];
const ERC20 = ['function mint(address to, uint256 amount)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)', 'function balanceOf(address) view returns (uint256)'];
const ERRORS = { InvalidAmount: 'Enter an amount greater than zero.', InvalidDate: 'That date is not allowed (it must be in the future, and loan repayment must come before the vault target date).', NotOperator: 'Agapay is not authorised on this account.', RequestExpired: 'This loan request has expired.', NotLender: 'Only the lender can do that.', NotBorrower: 'Only the borrower can do that.', EnforcedPause: 'The treasury is paused for an emergency; your own withdrawals still work.', ExceedsReleasable: 'The vault is still locked: only funds above its target can be released before its release condition is met.', InsufficientAvailable: 'Not enough unlocked USDC in your treasury account.', NotOwner: 'This wallet does not own the treasury account.', OnlyTighten: 'Vault rules can only become stricter.', RulesImmutable: 'This vault is fully funded; its rules are locked.', ExceedsCommitmentLimit: 'Loan would exceed 80% of the vault value.', SameParty: 'You cannot borrow from yourself.', BadLoanState: 'This loan is not in a state that allows that action.' };

export const hasWallet = () => typeof window !== 'undefined' && !!window.ethereum;

export class Wallet {
  constructor(cfg) { this.cfg = cfg; }
  async connect() {
    if (!hasWallet()) throw new Error('No browser wallet found. Install MetaMask (or another EVM wallet) and reload.');
    this.provider = new BrowserProvider(window.ethereum);
    await this.provider.send('eth_requestAccounts', []);
    const net = await this.provider.getNetwork();
    if (this.cfg.chainId && Number(net.chainId) !== Number(this.cfg.chainId)) {
      try { await this.provider.send('wallet_switchEthereumChain', [{ chainId: '0x' + Number(this.cfg.chainId).toString(16) }]); } catch { throw new Error(`Switch your wallet to chain ${this.cfg.chainId} (${this.cfg.network || 'Agapay network'})`); }
      this.provider = new BrowserProvider(window.ethereum);
    }
    this.signer = await this.provider.getSigner();
    this.address = (await this.signer.getAddress()).toLowerCase();
    this.treasury = new Contract(this.cfg.treasuryAddress, TREASURY_ABI, this.signer);
    this.token = new Contract(this.cfg.tokenAddress, ERC20, this.signer);
    return this.address;
  }
  signMessage(m) { return this.signer.signMessage(m); }
  async tx(fn) {
    try { const t = await fn(); await t.wait(); return t.hash; } catch (e) {
      let name = e?.revert?.name || null;
      if (!name) try { name = this.treasury.interface.parseError(e?.data || e?.info?.error?.data || e?.error?.data)?.name; } catch { /* unknown */ }
      if (e?.code === 'ACTION_REJECTED' || e?.code === 4001) throw new Error('You rejected the transaction in your wallet.');
      throw new Error(ERRORS[name] || e?.shortMessage || e?.message || 'Transaction failed');
    }
  }
  usdc = (amountMajor) => parseUnits(String(amountMajor), 6);
  openAccount(salt) { return this.tx(() => this.treasury.openAccount(salt)); }
  async deposit(accountId, units) {
    const allowance = await this.token.allowance(this.address, this.cfg.treasuryAddress);
    if (allowance < BigInt(units)) await this.tx(() => this.token.approve(this.cfg.treasuryAddress, MaxUint256));
    return this.tx(() => this.treasury.deposit(accountId, units));
  }
  withdraw(accountId, to, units) { return this.tx(() => this.treasury.withdraw(accountId, to, units)); }
  createVault(accountId, units, targetDateIso, unlock) { const ts = Math.floor(Date.parse(`${targetDateIso}T00:00:00Z`) / 1000); return this.tx(() => this.treasury.createVault(accountId, units, ts, { date: 0, amount: 1, both: 2 }[unlock])); }
  fundVault(vaultId, units) { return this.tx(() => this.treasury.fundVault(vaultId, units)); }
  releaseFromVault(vaultId, units) { return this.tx(() => this.treasury.releaseFromVault(vaultId, units)); }
  setVaultOperatorFunding(vaultId, on) { return this.tx(() => this.treasury.setVaultOperatorFunding(vaultId, on)); }
  setOperator(accountId, op, maxPerTx, dailyCap, expiresAtIso) { const ts = Math.floor(Date.parse(`${expiresAtIso}T00:00:00Z`) / 1000); return this.tx(() => this.treasury.setOperator(accountId, op, maxPerTx, dailyCap, ts)); }
  revokeOperator(accountId) { return this.tx(() => this.treasury.revokeOperator(accountId)); }
  requestLoan(vaultId, lenderAccountId, principal, repay, repayAtIso) { const ts = Math.floor(Date.parse(`${repayAtIso}T00:00:00Z`) / 1000); return this.tx(() => this.treasury.requestLoan(vaultId, lenderAccountId, principal, repay, ts)); }
  fundLoan(id) { return this.tx(() => this.treasury.fundLoan(id)); }
  repayLoan(id) { return this.tx(() => this.treasury.repayLoan(id)); }
  forgiveLoan(id) { return this.tx(() => this.treasury.forgiveLoan(id)); }
  executeRepayment(id) { return this.tx(() => this.treasury.executeRepayment(id)); }
  pool() { return new Contract(this.cfg.poolAddress, POOL_ABI, this.signer); }
  async poolDeposit(units) {
    const allowance = await this.token.allowance(this.address, this.cfg.poolAddress);
    if (allowance < BigInt(units)) await this.tx(() => this.token.approve(this.cfg.poolAddress, MaxUint256));
    return this.tx(() => this.pool().deposit(units));
  }
  async poolRedeemAll() { const sh = await this.pool().shares(this.address); if (sh === 0n) throw new Error('You have no pool shares'); return this.tx(() => this.pool().redeem(sh)); }
  async poolPosition() { const p = this.pool(); const [sh, total, liq] = await Promise.all([p.shares(this.address), p.totalAssets(), p.liquidity()]); return { value: (await p.previewRedeem(sh)).toString(), total: total.toString(), liquidity: liq.toString() }; }
  async faucet(units) { return this.tx(() => this.token.mint(this.address, units)); }
  async usdcBalance() { return (await this.token.balanceOf(this.address)).toString(); }
}
