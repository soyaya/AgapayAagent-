// Functional tests: happy and sad paths for AgapayTreasury.
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time, loadFixture } = require('@nomicfoundation/hardhat-network-helpers');

const USDC = (n) => ethers.parseUnits(String(n), 6);
const DAY = 86400;
const Unlock = { Date: 0, Amount: 1, Both: 2 };

async function deploy() {
  const [admin, pauser, owner, operator, lender, stranger, paycrest] = await ethers.getSigners();
  const token = await (await ethers.getContractFactory('MockUSDC')).deploy();
  const t = await (await ethers.getContractFactory('AgapayTreasury')).deploy(await token.getAddress(), admin.address, pauser.address);
  for (const s of [owner, lender, stranger]) {
    await token.mint(s.address, USDC(100000));
    await token.connect(s).approve(await t.getAddress(), ethers.MaxUint256);
  }
  const salt = ethers.id('acc_0002');
  const accountId = await t.connect(owner).openAccount.staticCall(salt);
  await t.connect(owner).openAccount(salt);
  await t.connect(owner).deposit(accountId, USDC(10000));
  const now = await time.latest();
  return { t, token, admin, pauser, owner, operator, lender, stranger, paycrest, accountId, now };
}
async function withVault(unlock = Unlock.Date, target = 1000, days = 30) {
  const f = await loadFixture(deploy);
  const id = await f.t.connect(f.owner).createVault.staticCall(f.accountId, USDC(target), f.now + days * DAY, unlock);
  await f.t.connect(f.owner).createVault(f.accountId, USDC(target), f.now + days * DAY, unlock);
  return { ...f, vaultId: id };
}

describe('AgapayTreasury: accounts & deposits', () => {
  it('derives account ids from the owner, so ids cannot be squatted', async () => {
    const { t, stranger, owner } = await loadFixture(deploy);
    const salt = ethers.id('acc_0002');
    const strangerId = await t.connect(stranger).openAccount.staticCall(salt);
    const ownerId = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [owner.address, salt]));
    expect(strangerId).to.not.equal(ownerId);
    await expect(t.connect(owner).openAccount(salt)).to.be.revertedWithCustomError(t, 'AccountExists');
  });
  it('deposits credit available and liabilities; anyone may deposit for an account', async () => {
    const { t, stranger, accountId } = await loadFixture(deploy);
    await expect(t.connect(stranger).deposit(accountId, USDC(5))).to.emit(t, 'Deposited').withArgs(accountId, stranger.address, USDC(5));
    expect((await t.accounts(accountId)).available).to.equal(USDC(10005));
    expect(await t.totalLiabilities()).to.equal(USDC(10005));
  });
  it('rejects zero deposits and unknown accounts', async () => {
    const { t, owner, accountId } = await loadFixture(deploy);
    await expect(t.connect(owner).deposit(accountId, 0)).to.be.revertedWithCustomError(t, 'InvalidAmount');
    await expect(t.connect(owner).deposit(ethers.id('nope'), 1)).to.be.revertedWithCustomError(t, 'UnknownAccount');
  });
  it('owner withdraws available; others cannot; over-withdrawal reverts', async () => {
    const { t, token, owner, stranger, accountId } = await loadFixture(deploy);
    await expect(t.connect(owner).withdraw(accountId, stranger.address, USDC(100))).to.changeTokenBalance(token, stranger, USDC(100));
    await expect(t.connect(stranger).withdraw(accountId, stranger.address, 1)).to.be.revertedWithCustomError(t, 'NotOwner');
    await expect(t.connect(owner).withdraw(accountId, owner.address, USDC(999999))).to.be.revertedWithCustomError(t, 'InsufficientAvailable');
    await expect(t.connect(owner).withdraw(accountId, ethers.ZeroAddress, 1)).to.be.revertedWithCustomError(t, 'ZeroAddress');
  });
  it('two-step ownership transfer revokes the operator mandate', async () => {
    const { t, owner, operator, stranger, accountId, now } = await loadFixture(deploy);
    await t.connect(owner).setOperator(accountId, operator.address, USDC(100), USDC(1000), now + 10 * DAY);
    await t.connect(owner).transferAccountOwnership(accountId, stranger.address);
    await expect(t.connect(operator).acceptAccountOwnership(accountId)).to.be.revertedWithCustomError(t, 'NotOwner');
    await t.connect(stranger).acceptAccountOwnership(accountId);
    expect((await t.accounts(accountId)).owner).to.equal(stranger.address);
    expect((await t.mandates(accountId)).operator).to.equal(ethers.ZeroAddress);
  });
});

describe('AgapayTreasury: golden vault rules', () => {
  it('date-only: excess releasable early, target locked until the date', async () => {
    const { t, owner, vaultId } = await withVault(Unlock.Date, 1000, 30);
    await t.connect(owner).fundVault(vaultId, USDC(1200));
    expect(await t.releasable(vaultId)).to.equal(USDC(200));
    await t.connect(owner).releaseFromVault(vaultId, USDC(200));
    await expect(t.connect(owner).releaseFromVault(vaultId, 1)).to.be.revertedWithCustomError(t, 'ExceedsReleasable');
    await time.increase(30 * DAY);
    expect(await t.isUnlocked(vaultId)).to.equal(true);
    await t.connect(owner).releaseFromVault(vaultId, USDC(1000));
  });
  it('amount-only: locked until the target is reached, then releasable', async () => {
    const { t, owner, vaultId } = await withVault(Unlock.Amount, 1000, 365);
    await t.connect(owner).fundVault(vaultId, USDC(999));
    expect(await t.releasable(vaultId)).to.equal(0);
    await t.connect(owner).fundVault(vaultId, USDC(1));
    expect(await t.releasable(vaultId)).to.equal(USDC(1000));
  });
  it('both: reaching the amount early does not unlock; reaching the date with the amount unmet does not unlock', async () => {
    const f = await withVault(Unlock.Both, 1000, 10);
    await f.t.connect(f.owner).fundVault(f.vaultId, USDC(1000));
    expect(await f.t.isUnlocked(f.vaultId)).to.equal(false);
    const g = await withVault(Unlock.Both, 1000, 10);
    await g.t.connect(g.owner).fundVault(g.vaultId, USDC(500));
    await time.increase(11 * DAY);
    expect(await g.t.isUnlocked(g.vaultId)).to.equal(false);
    await g.t.connect(g.owner).fundVault(g.vaultId, USDC(500));
    expect(await g.t.isUnlocked(g.vaultId)).to.equal(true);
  });
  it('rules only tighten, and freeze once fully funded', async () => {
    const { t, owner, vaultId, now } = await withVault(Unlock.Date, 1000, 30);
    await expect(t.connect(owner).tightenVault(vaultId, USDC(900), now + 30 * DAY, Unlock.Date)).to.be.revertedWithCustomError(t, 'OnlyTighten');
    await expect(t.connect(owner).tightenVault(vaultId, USDC(1000), now + 29 * DAY, Unlock.Date)).to.be.revertedWithCustomError(t, 'OnlyTighten');
    await expect(t.connect(owner).tightenVault(vaultId, USDC(1000), now + 30 * DAY, Unlock.Amount)).to.be.revertedWithCustomError(t, 'OnlyTighten');
    await t.connect(owner).tightenVault(vaultId, USDC(1500), now + 40 * DAY, Unlock.Both);
    await t.connect(owner).fundVault(vaultId, USDC(1500));
    await expect(t.connect(owner).tightenVault(vaultId, USDC(2000), now + 50 * DAY, Unlock.Both)).to.be.revertedWithCustomError(t, 'RulesImmutable');
  });
  it('vault creation validation and ownership', async () => {
    const { t, owner, stranger, accountId, now } = await loadFixture(deploy);
    await expect(t.connect(owner).createVault(accountId, 0, now + DAY, 0)).to.be.revertedWithCustomError(t, 'InvalidAmount');
    await expect(t.connect(owner).createVault(accountId, 1, now - 1, 0)).to.be.revertedWithCustomError(t, 'InvalidDate');
    await expect(t.connect(stranger).createVault(accountId, 1, now + DAY, 0)).to.be.revertedWithCustomError(t, 'NotOwner');
    await expect(t.releasable(999)).to.be.revertedWithCustomError(t, 'UnknownVault');
  });
  it('only the owner can release, even when the vault is unlocked', async () => {
    const { t, owner, stranger, operator, vaultId, accountId, now } = await withVault(Unlock.Date, 100, 1);
    await t.connect(owner).fundVault(vaultId, USDC(100));
    await t.connect(owner).setOperator(accountId, operator.address, USDC(1000), USDC(1000), now + 10 * DAY);
    await time.increase(2 * DAY);
    await expect(t.connect(stranger).releaseFromVault(vaultId, 1)).to.be.revertedWithCustomError(t, 'NotOwner');
    await expect(t.connect(operator).releaseFromVault(vaultId, 1)).to.be.revertedWithCustomError(t, 'NotOwner');
  });
});

describe('AgapayTreasury: operator mandate', () => {
  async function withOperator() {
    const f = await loadFixture(deploy);
    await f.t.connect(f.owner).setOperator(f.accountId, f.operator.address, USDC(500), USDC(800), f.now + 30 * DAY);
    return f;
  }
  const ref = (s) => ethers.id(s);
  it('pays out within caps (e.g. to a Paycrest receive address)', async () => {
    const { t, token, operator, paycrest, accountId } = await withOperator();
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(400), ref('txn_1'))).to.changeTokenBalance(token, paycrest, USDC(400));
  });
  it('enforces per-tx cap, daily cap with daily reset, expiry, revocation', async () => {
    const { t, owner, operator, paycrest, accountId } = await withOperator();
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(501), ref('a'))).to.be.revertedWithCustomError(t, 'ExceedsPerTxCap');
    await t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(500), ref('b'));
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(301), ref('c'))).to.be.revertedWithCustomError(t, 'ExceedsDailyCap');
    await time.increase(DAY);
    await t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(500), ref('d'));
    await time.increase(31 * DAY);
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, 1, ref('e'))).to.be.revertedWithCustomError(t, 'MandateExpired');
    await t.connect(owner).revokeOperator(accountId);
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, 1, ref('f'))).to.be.revertedWithCustomError(t, 'NotOperator');
  });
  it('a payout reference can be used only once (no double payment)', async () => {
    const { t, operator, paycrest, accountId } = await withOperator();
    await t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(1), ref('txn_9'));
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(1), ref('txn_9'))).to.be.revertedWithCustomError(t, 'RefUsed');
  });
  it('operator can never touch vault funds and cannot pay strangers more than available', async () => {
    const { t, owner, operator, paycrest, accountId, now } = await withOperator();
    const v = await t.connect(owner).createVault.staticCall(accountId, USDC(9990), now + 9 * DAY, 0);
    await t.connect(owner).createVault(accountId, USDC(9990), now + 9 * DAY, 0);
    await t.connect(owner).fundVault(v, USDC(9990));
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, USDC(11), ref('x'))).to.be.revertedWithCustomError(t, 'InsufficientAvailable');
    await expect(t.connect(operator).releaseFromVault(v, 1)).to.be.revertedWithCustomError(t, 'NotOwner');
  });
  it('non-operators are rejected', async () => {
    const { t, stranger, paycrest, accountId } = await withOperator();
    await expect(t.connect(stranger).operatorPayout(accountId, paycrest.address, 1, ref('z'))).to.be.revertedWithCustomError(t, 'NotOperator');
  });
});

describe('AgapayTreasury: pause & admin', () => {
  it('pause stops operator payouts and deposits but never traps owner funds', async () => {
    const { t, pauser, admin, owner, operator, paycrest, accountId, now } = await loadFixture(deploy);
    await t.connect(owner).setOperator(accountId, operator.address, USDC(500), USDC(800), now + 30 * DAY);
    await t.connect(pauser).pause();
    await expect(t.connect(operator).operatorPayout(accountId, paycrest.address, 1, ethers.id('p'))).to.be.revertedWithCustomError(t, 'EnforcedPause');
    await expect(t.connect(owner).deposit(accountId, 1)).to.be.revertedWithCustomError(t, 'EnforcedPause');
    await t.connect(owner).withdraw(accountId, owner.address, USDC(1));
    await expect(t.connect(pauser).unpause()).to.be.reverted; // only admin unpauses
    await t.connect(admin).unpause();
  });
  it('admin can only sweep tokens in excess of user liabilities', async () => {
    const { t, token, admin, stranger } = await loadFixture(deploy);
    await expect(t.connect(admin).sweep(await token.getAddress(), admin.address, 1)).to.be.revertedWithCustomError(t, 'CannotSweepToken');
    await token.connect(stranger).transfer(await t.getAddress(), USDC(7)); // mistaken direct transfer
    await t.connect(admin).sweep(await token.getAddress(), stranger.address, USDC(7));
    await expect(t.connect(stranger).sweep(await token.getAddress(), stranger.address, 1)).to.be.reverted;
  });
});

describe('AgapayTreasury: loans (happy & sad paths)', () => {
  async function loanSetup() {
    const f = await withVault(Unlock.Date, 1000, 120);
    await f.t.connect(f.owner).fundVault(f.vaultId, USDC(5000));
    await f.t.connect(f.admin).grantRole(await f.t.LENDING_ROLE(), f.admin.address);
    const lacc = await f.t.connect(f.lender).openAccount.staticCall(ethers.ZeroHash);
    await f.t.connect(f.lender).openAccount(ethers.ZeroHash);
    await f.t.connect(f.lender).deposit(lacc, USDC(5000));
    const now = await time.latest();
    await f.t.connect(f.owner).requestLoan(f.vaultId, lacc, USDC(2000), USDC(2200), now + 60 * DAY);
    await f.t.connect(f.admin).approveLoan(1);
    await f.t.connect(f.lender).fundLoan(1);
    return { ...f, lacc };
  }
  it('funding moves principal lender → borrower and reserves the repayment', async () => {
    const { t, accountId, lacc, vaultId } = await loanSetup();
    expect((await t.accounts(accountId)).available).to.equal(USDC(5000 + 2000));
    expect((await t.accounts(lacc)).available).to.equal(USDC(3000));
    expect((await t.vaults(vaultId)).reserved).to.equal(USDC(2200));
  });
  it('early manual repayment releases the reservation; repaying twice fails', async () => {
    const { t, owner, lacc, vaultId } = await loanSetup();
    await t.connect(owner).repayLoan(1);
    expect((await t.vaults(vaultId)).reserved).to.equal(0);
    expect((await t.accounts(lacc)).available).to.equal(USDC(5200));
    await expect(t.connect(owner).repayLoan(1)).to.be.revertedWithCustomError(t, 'BadLoanState');
  });
  it('automatic repayment is not possible before the due date', async () => {
    const { t } = await loanSetup();
    await expect(t.executeRepayment(1)).to.be.revertedWithCustomError(t, 'RepaymentNotDue');
  });
  it('only the lender can forgive; only the borrower can repay manually', async () => {
    const { t, owner, lender, stranger } = await loanSetup();
    await expect(t.connect(owner).forgiveLoan(1)).to.be.revertedWithCustomError(t, 'NotLender');
    await expect(t.connect(stranger).repayLoan(1)).to.be.revertedWithCustomError(t, 'NotBorrower');
    await t.connect(lender).forgiveLoan(1);
    expect((await t.loans(1)).status).to.equal(5n);
  });
  it('operator top-up works only for opted-in vaults and up to target', async () => {
    const { t, owner, operator, accountId, now } = await loadFixture(deploy);
    const v = await t.connect(owner).createVault.staticCall(accountId, USDC(300), now + 30 * DAY, 0);
    await t.connect(owner).createVault(accountId, USDC(300), now + 30 * DAY, 0);
    await t.connect(owner).setOperator(accountId, operator.address, USDC(500), USDC(500), now + 30 * DAY);
    await expect(t.connect(operator).fundVault(v, USDC(100))).to.be.revertedWithCustomError(t, 'OperatorFundingDisabled');
    await t.connect(owner).setVaultOperatorFunding(v, true);
    await t.connect(operator).fundVault(v, USDC(300));
    await expect(t.connect(operator).fundVault(v, 1)).to.be.revertedWithCustomError(t, 'ExceedsTarget');
  });
});
