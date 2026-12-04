// AgapayMandateVault: the agent's on-chain guardrails on Hedera (master spec §27, §41–43, §63–66, §129).
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const U = (x, d = 6) => ethers.parseUnits(String(x), d);
const RAY = 10n ** 27n;
const path = (a, fee, b) => ethers.solidityPacked(['address', 'uint24', 'address'], [a, fee, b]);
const DAY = 86400;

async function fixture({ borrow = true } = {}) {
  const [owner, agent, stranger, supplier, lp] = await ethers.getSigners();
  const oracle = await (await ethers.getContractFactory('MockBonzoOracle')).deploy();
  const T = await ethers.getContractFactory('MockERC20');
  const usdc = await T.deploy('USD Coin', 'USDC', 6);
  const whbar = await T.deploy('Wrapped HBAR', 'WHBAR', 8);
  const sauce = await T.deploy('SAUCE', 'SAUCE', 6);
  const junk = await T.deploy('Junk', 'JUNK', 6);
  await oracle.setAssetPrice(usdc.target, 1_0000_0000n);       // $1.00
  await oracle.setAssetPrice(whbar.target, 2500_0000n);        // $0.25
  await oracle.setAssetPrice(sauce.target, 500_0000n);         // $0.05
  await oracle.setAssetPrice(junk.target, 1_0000_0000n);
  const swap = await (await ethers.getContractFactory('MockSaucerSwapV2')).deploy(oracle.target);
  for (const [t, d] of [[usdc, 6], [whbar, 8], [sauce, 6], [junk, 6]]) await t.mint(swap.target, U(10_000_000, d));
  const pool = await (await ethers.getContractFactory('MockBonzoPool')).deploy(oracle.target);
  await pool.listReserve(usdc.target, 8000, 8500, RAY * 6n / 100n, RAY * 9n / 100n);   // 6% supply, 9% borrow
  await pool.listReserve(whbar.target, 6000, 7000, RAY * 3n / 100n, RAY * 5n / 100n);
  await usdc.mint(pool.target, U(1_000_000)); await whbar.mint(pool.target, U(10_000_000, 8));
  const V = await ethers.getContractFactory('AgapayMandateVault');
  const vault = await V.deploy(owner.address, agent.address, swap.target, pool.target, oracle.target);
  await usdc.mint(vault.target, U(10_000));
  await whbar.mint(vault.target, U(20_000, 8));
  const now = await time.latest();
  await vault.setMandate(now + 30 * DAY, borrow, 100, 5000, ethers.parseUnits('1.5', 18));
  await vault.setTokenLimits(usdc.target, true, U(2_000), U(5_000), U(6_000));
  await vault.setTokenLimits(whbar.target, true, U(10_000, 8), U(15_000, 8), U(15_000, 8));
  await vault.setTokenLimits(sauce.target, true, U(10_000), U(10_000), 0);
  return { owner, agent, stranger, supplier, lp, oracle, usdc, whbar, sauce, junk, swap, pool, vault, now };
}
const D = ethers.id('decision-1');

describe('AgapayMandateVault — authorised agent actions succeed', () => {
  it('swap on SaucerSwap within the mandate (oracle-bounded slippage) emits evidence', async () => {
    const f = await fixture();
    const amountIn = U(1_000); // 1,000 USDC → WHBAR
    const [quoted] = await f.swap.quoteExactInput(path(f.usdc.target, 3000, f.whbar.target), amountIn);
    const minOut = quoted * 9990n / 10000n; // fee + impact + 0.1% tolerance stays inside the 1% oracle band
    await expect(f.vault.connect(f.agent).swapExactInput(D, 1, path(f.usdc.target, 3000, f.whbar.target), amountIn, minOut))
      .to.emit(f.vault, 'AgentSwap');
    expect(await f.whbar.balanceOf(f.vault.target)).to.be.gte(U(20_000, 8) + minOut);
    expect(await f.usdc.allowance(f.vault.target, f.swap.target)).to.equal(0n, 'no lingering router allowance');
  });
  it('supply to Bonzo, accrue interest, withdraw with gain', async () => {
    const f = await fixture();
    await f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(2_000));
    await time.increase(20 * DAY);
    const [sup] = await f.pool.positionOf(f.vault.target, f.usdc.target);
    expect(sup).to.be.gt(U(2_000));
    await f.vault.connect(f.agent).withdrawSupply(D, 1, f.usdc.target, ethers.MaxUint256);
    expect(await f.usdc.balanceOf(f.vault.target)).to.be.gt(U(10_000));
    expect(await f.vault.suppliedPrincipal(f.usdc.target)).to.equal(0n);
  });
  it('borrow within LTV / health-factor floor, then repay (repay also works while paused)', async () => {
    const f = await fixture();
    await f.vault.connect(f.agent).supply(D, 1, f.whbar.target, U(10_000, 8)); // $2,500 collateral
    await expect(f.vault.connect(f.agent).borrow(D, 1, f.usdc.target, U(500))).to.emit(f.vault, 'AgentBorrow');
    await f.vault.setPaused(true);
    await expect(f.vault.connect(f.agent).repay(D, 1, f.usdc.target, U(500))).to.emit(f.vault, 'AgentRepay');
    const [, debt] = await f.pool.positionOf(f.vault.target, f.usdc.target);
    expect(debt).to.be.lte(U(1));
  });
  it('pays an owner-approved counterparty within caps', async () => {
    const f = await fixture();
    await f.vault.setCounterparty(f.supplier.address, true);
    await expect(f.vault.connect(f.agent).pay(D, 1, f.usdc.target, f.supplier.address, U(100))).to.emit(f.vault, 'AgentPayment');
  });
});

describe('AgapayMandateVault — unauthorised actions are rejected on-chain', () => {
  let f; beforeEach(async () => { f = await fixture({ borrow: false }); });
  const p = () => path(f.usdc.target, 3000, f.whbar.target);
  it('only the agent can act; the owner cannot be impersonated', async () => {
    await expect(f.vault.connect(f.stranger).supply(D, 1, f.usdc.target, U(1))).to.be.revertedWithCustomError(f.vault, 'NotAgent');
    await expect(f.vault.connect(f.agent).setMandate(f.now + DAY, true, 1000, 9000, ethers.parseUnits('1', 18))).to.be.revertedWithCustomError(f.vault, 'NotOwner');
    await expect(f.vault.connect(f.agent).setTokenLimits(f.junk.target, true, U(1e6), U(1e6), U(1e6))).to.be.revertedWithCustomError(f.vault, 'NotOwner');
  });
  it('the agent cannot change its own mandate, and a stale mandate version is refused', async () => {
    await f.vault.setMandate(f.now + 10 * DAY, false, 50, 5000, ethers.parseUnits('1.5', 18)); // v2
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(10))).to.be.revertedWithCustomError(f.vault, 'StaleMandate').withArgs(2);
    await expect(f.vault.connect(f.agent).supply(D, 2, f.usdc.target, U(10))).to.emit(f.vault, 'AgentSupply');
  });
  it('expired, revoked and paused mandates block new execution', async () => {
    await f.vault.setPaused(true);
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(10))).to.be.revertedWithCustomError(f.vault, 'IsPaused');
    await f.vault.setPaused(false);
    await time.increase(31 * DAY);
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(10))).to.be.revertedWithCustomError(f.vault, 'MandateInactive');
    await f.vault.setMandate((await time.latest()) + DAY, false, 100, 5000, ethers.parseUnits('1.5', 18));
    await f.vault.revokeMandate();
    await expect(f.vault.connect(f.agent).supply(D, 2, f.usdc.target, U(10))).to.be.revertedWithCustomError(f.vault, 'MandateInactive');
    await expect(f.vault.connect(f.agent).repay(D, 2, f.usdc.target, U(10))).to.be.revertedWithCustomError(f.vault, 'MandateInactive');
  });
  it('unapproved assets (in or out), per-transaction and daily caps', async () => {
    await expect(f.vault.connect(f.agent).swapExactInput(D, 1, path(f.usdc.target, 3000, f.junk.target), U(10), 1)).to.be.revertedWithCustomError(f.vault, 'TokenNotApproved');
    await expect(f.vault.connect(f.agent).supply(D, 1, f.junk.target, U(1))).to.be.revertedWithCustomError(f.vault, 'TokenNotApproved');
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(2_001))).to.be.revertedWithCustomError(f.vault, 'ExceedsPerTx');
    await f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(2_000));
    await f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(2_000));
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(1_001))).to.be.revertedWithCustomError(f.vault, 'ExceedsDailyCap');
    await time.increase(DAY);
    await f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(2_000)); // exposure now 6,000 = cap
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(1))).to.be.revertedWithCustomError(f.vault, 'ExceedsExposure');
  });
  it('slippage: a minimum-out the oracle says is too loose is refused (no sandwiching), and short fills revert', async () => {
    await expect(f.vault.connect(f.agent).swapExactInput(D, 1, p(), U(1_000), 1)).to.be.revertedWithCustomError(f.vault, 'SlippageTooLoose');
    const [q] = await f.swap.quoteExactInput(p(), U(1_000));
    await f.swap.setExecutionDriftBps(200); // price moves 2% against us before execution
    await expect(f.vault.connect(f.agent).swapExactInput(D, 1, p(), U(1_000), q * 9990n / 10000n)).to.be.reverted;
    expect(await f.usdc.balanceOf(f.vault.target)).to.equal(U(10_000), 'nothing moved');
  });
  it('excessive price impact makes a swap impossible within the mandate', async () => {
    await f.swap.setImpactBps(300); // 3% impact > 1% slippage mandate
    const [q] = await f.swap.quoteExactInput(p(), U(1_000));
    await expect(f.vault.connect(f.agent).swapExactInput(D, 1, p(), U(1_000), q)).to.be.revertedWithCustomError(f.vault, 'SlippageTooLoose');
  });
  it('borrowing must be enabled in the mandate', async () => {
    await expect(f.vault.connect(f.agent).borrow(D, 1, f.usdc.target, U(1))).to.be.revertedWithCustomError(f.vault, 'BorrowingDisabled');
  });
  it('paying anyone who is not an approved counterparty is refused', async () => {
    await expect(f.vault.connect(f.agent).pay(D, 1, f.usdc.target, f.stranger.address, U(1))).to.be.revertedWithCustomError(f.vault, 'CounterpartyNotApproved');
  });
});

describe('AgapayMandateVault — risk limits', () => {
  it('a borrow that would breach the health-factor floor or LTV ceiling is refused', async () => {
    const f = await fixture();
    await f.vault.connect(f.agent).supply(D, 1, f.whbar.target, U(10_000, 8)); // $2,500 collateral, liq threshold 70%
    // HF = 2500*0.7/debt ≥ 1.5 → debt ≤ 1,166; LTV ceiling 50% → debt ≤ 1,250
    await expect(f.vault.connect(f.agent).borrow(D, 1, f.usdc.target, U(1_200))).to.be.revertedWithCustomError(f.vault, 'HealthFactorTooLow');
    await f.vault.connect(f.agent).borrow(D, 1, f.usdc.target, U(1_100));
    await expect(f.vault.connect(f.agent).withdrawSupply(D, 1, f.whbar.target, U(1_000, 8))).to.be.revertedWithCustomError(f.vault, 'HealthFactorTooLow');
  });
  it('protocol incident (frozen market) fails safely without moving funds', async () => {
    const f = await fixture();
    await f.pool.setFrozen(true);
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(100))).to.be.reverted;
    expect(await f.usdc.balanceOf(f.vault.target)).to.equal(U(10_000));
  });
});

describe('AgapayMandateVault — protected vault funds (VLT-001..010)', () => {
  it('protected funds cannot be swapped, paid out or supplied as Bonzo collateral', async () => {
    const f = await fixture();
    const id = 0n;
    await f.vault.createVault(f.usdc.target, U(8_000), f.now + 60 * DAY, 2, ethers.encodeBytes32String('Payroll Dec'));
    await f.vault.fundVault(id, U(8_000));
    expect(await f.vault.freeBalance(f.usdc.target)).to.equal(U(2_000));
    await f.vault.setTokenLimits(f.usdc.target, true, U(5_000), U(10_000), U(10_000));
    await expect(f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(2_001))).to.be.revertedWithCustomError(f.vault, 'InsufficientFreeBalance');
    await f.vault.connect(f.agent).supply(D, 1, f.usdc.target, U(2_000));
    expect(await f.usdc.balanceOf(f.vault.target)).to.equal(U(8_000), 'the protected 8,000 never left the vault');
    await f.vault.setCounterparty(f.supplier.address, true);
    await expect(f.vault.connect(f.agent).pay(D, 1, f.usdc.target, f.supplier.address, U(1))).to.be.revertedWithCustomError(f.vault, 'InsufficientFreeBalance');
  });
  it('release conditions bind the owner too; excess is never silently locked', async () => {
    const f = await fixture();
    await f.vault.createVault(f.usdc.target, U(1_000), f.now + 10 * DAY, 2, ethers.ZeroHash);
    await f.vault.fundVault(0, U(1_000));
    await expect(f.vault.fundVault(0, U(1))).to.be.revertedWithCustomError(f.vault, 'InvalidAmount');
    await expect(f.vault.releaseVault(0, f.owner.address, U(1))).to.be.revertedWithCustomError(f.vault, 'VaultLocked');
    await expect(f.vault.withdraw(f.usdc.target, f.owner.address, U(9_001))).to.be.revertedWithCustomError(f.vault, 'InsufficientFreeBalance');
    await time.increase(10 * DAY);
    await f.vault.releaseVault(0, f.owner.address, U(1_000));
    expect(await f.vault.protectedBalance(f.usdc.target)).to.equal(0n);
  });
  it('mandate parameters are bounded: the owner cannot set a mandate that removes the safety floor', async () => {
    const f = await fixture();
    await expect(f.vault.setMandate(f.now + DAY, true, 2000, 5000, ethers.parseUnits('1.5', 18))).to.be.revertedWithCustomError(f.vault, 'InvalidAmount');
    await expect(f.vault.setMandate(f.now + DAY, true, 100, 5000, ethers.parseUnits('0.9', 18))).to.be.revertedWithCustomError(f.vault, 'InvalidAmount');
  });
});
