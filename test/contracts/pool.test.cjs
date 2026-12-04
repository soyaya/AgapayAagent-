// Shared liquidity pool: functional tests + adversarial PoCs.
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time, loadFixture } = require('@nomicfoundation/hardhat-network-helpers');

const USDC = (n) => ethers.parseUnits(String(n), 6);
const DAY = 86400;

async function deploy() {
  const [admin, desk, alice, bob, attacker, borrower] = await ethers.getSigners();
  const token = await (await ethers.getContractFactory('MockUSDC')).deploy();
  const t = await (await ethers.getContractFactory('AgapayTreasury')).deploy(await token.getAddress(), admin.address, admin.address);
  await t.grantRole(await t.LENDING_ROLE(), desk.address);
  const pool = await (await ethers.getContractFactory('AgapayLendingPool')).deploy(await t.getAddress(), ethers.id('pool-1'), desk.address);
  for (const s of [alice, bob, attacker, borrower]) {
    await token.mint(s.address, USDC(1_000_000));
    await token.connect(s).approve(await pool.getAddress(), ethers.MaxUint256);
    await token.connect(s).approve(await t.getAddress(), ethers.MaxUint256);
  }
  // borrower with a funded vault
  const bid = await t.connect(borrower).openAccount.staticCall(ethers.ZeroHash); await t.connect(borrower).openAccount(ethers.ZeroHash);
  await t.connect(borrower).deposit(bid, USDC(10000));
  const now = await time.latest();
  await t.connect(borrower).createVault(bid, USDC(10000), now + 365 * DAY, 0);
  await t.connect(borrower).fundVault(1, USDC(10000));
  return { t, token, pool, admin, desk, alice, bob, attacker, borrower, bid };
}

describe('AgapayLendingPool: happy & sad paths', () => {
  it('lenders deposit, the pool funds an approved loan, interest accrues pro rata, lenders redeem', async () => {
    const { t, pool, desk, alice, bob, borrower, token } = await loadFixture(deploy);
    await pool.connect(alice).deposit(USDC(6000));
    await pool.connect(bob).deposit(USDC(2000));
    const now = await time.latest();
    await t.connect(borrower).requestLoan(1, await pool.poolAccountId(), USDC(4000), USDC(4400), now + 30 * DAY);
    await t.connect(desk).approveLoan(1);
    await pool.connect(desk).fundLoan(1);
    expect(await pool.totalAssets()).to.equal(USDC(8000));
    expect(await pool.liquidity()).to.equal(USDC(4000));
    await time.increase(30 * DAY);
    await t.executeRepayment(1);
    await pool.syncLoan(1);
    expect(await pool.totalAssets()).to.equal(USDC(8400), '400 USDC interest');
    const aBefore = await token.balanceOf(alice.address);
    await pool.connect(alice).redeem(await pool.shares(alice.address));
    expect((await token.balanceOf(alice.address)) - aBefore).to.be.closeTo(USDC(6300), 2n, 'alice: 75% of the interest (± rounding dust in the pool\'s favour)');
    await pool.connect(bob).redeem(await pool.shares(bob.address));
    expect(await pool.totalAssets()).to.be.lte(2n, 'only rounding dust left');
  });
  it('only the manager funds; only loans naming the pool; redemptions limited to idle liquidity', async () => {
    const { t, pool, desk, alice, borrower, attacker } = await loadFixture(deploy);
    await pool.connect(alice).deposit(USDC(5000));
    const now = await time.latest();
    await t.connect(borrower).requestLoan(1, await pool.poolAccountId(), USDC(4000), USDC(4100), now + 10 * DAY);
    await t.connect(desk).approveLoan(1);
    await expect(pool.connect(attacker).fundLoan(1)).to.be.revertedWithCustomError(pool, 'NotManager');
    await pool.connect(desk).fundLoan(1);
    await expect(pool.connect(alice).redeem(await pool.shares(alice.address))).to.be.revertedWithCustomError(pool, 'InsufficientLiquidity');
    await expect(pool.syncLoan(1)).to.be.revertedWithCustomError(pool, 'LoanStillActive');
    expect(await pool.outstandingPrincipal()).to.equal(USDC(4000));
    await expect(pool.syncLoan(99)).to.be.revertedWithCustomError(pool, 'NotPoolLoan');
  });
  it('the pool account cannot be operated by anyone but the pool contract', async () => {
    const { t, pool, attacker } = await loadFixture(deploy);
    await expect(t.connect(attacker).withdraw(await pool.poolAccountId(), attacker.address, 1)).to.be.revertedWithCustomError(t, 'NotOwner');
  });
});

describe('EXPLOIT P-01 (high): first-depositor share inflation via donation', () => {
  it('an attacker cannot steal a later depositor\'s funds by donating to the pool\'s treasury account', async () => {
    const { t, pool, alice, attacker, token } = await loadFixture(deploy);
    const start = await token.balanceOf(attacker.address);
    // 1. attacker mints 1 share for 1 unit, 2. donates 10,000 USDC straight into the pool's treasury account
    await pool.connect(attacker).deposit(1);
    await t.connect(attacker).deposit(await pool.poolAccountId(), USDC(10000));
    // 3. victim deposits 19,999 USDC → with naive math gets 1 share (rounding), attacker then owns half the pool
    try { await pool.connect(alice).deposit(USDC(19999)); } catch { /* fixed version may refuse unfair deposits */ }
    await pool.connect(attacker).redeem(await pool.shares(attacker.address));
    const profit = (await token.balanceOf(attacker.address)) - start;
    expect(profit <= 0n, `attacker profited ${ethers.formatUnits(profit, 6)} USDC from the victim`).to.equal(true);
  });
});

describe('EXPLOIT P-02 (high): stale loan accounting lets a lender redeem at an inflated price', () => {
  it('after a repayment lands, share price must not double-count the repaid principal', async () => {
    const { t, pool, desk, alice, bob, borrower, token } = await loadFixture(deploy);
    await pool.connect(alice).deposit(USDC(5000));
    await pool.connect(bob).deposit(USDC(5000));
    const now = await time.latest();
    await t.connect(borrower).requestLoan(1, await pool.poolAccountId(), USDC(5000), USDC(5000), now + 10 * DAY); // zero-interest loan
    await t.connect(desk).approveLoan(1);
    await pool.connect(desk).fundLoan(1);
    await time.increase(10 * DAY);
    await t.executeRepayment(1); // repaid, but nobody has called syncLoan yet
    expect(await pool.totalAssets()).to.equal(USDC(10000), 'no profit was made, so assets are still 10,000');
    const before = await token.balanceOf(alice.address);
    await pool.connect(alice).redeem(await pool.shares(alice.address));
    expect((await token.balanceOf(alice.address)) - before <= USDC(5000), 'alice extracted more than her share').to.equal(true);
  });
});
