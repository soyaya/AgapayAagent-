// Stateful fuzzing: random actions by several actors; solvency & accounting invariants checked after every step.
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const USDC = (n) => ethers.parseUnits(String(n), 6);
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

describe('AgapayTreasury invariants (stateful fuzz)', function () {
  this.timeout(120000);
  for (const seed of [7, 42, 2026]) {
    it(`seed ${seed}: 250 random actions keep the treasury solvent and consistent`, async () => {
      const r = rng(seed);
      const pick = (a) => a[Math.floor(r() * a.length)];
      const amt = () => BigInt(Math.floor(r() * 3000) + 1) * 10n ** 6n;
      const signers = await ethers.getSigners();
      const [admin, operator] = signers;
      const users = signers.slice(2, 6);
      const token = await (await ethers.getContractFactory('MockUSDC')).deploy();
      const t = await (await ethers.getContractFactory('AgapayTreasury')).deploy(await token.getAddress(), admin.address, admin.address);
      await t.grantRole(await t.LENDING_ROLE(), admin.address);
      const accs = []; const vaults = []; let loans = 0;
      for (const u of users) {
        await token.mint(u.address, USDC(1e7)); await token.connect(u).approve(await t.getAddress(), ethers.MaxUint256);
        const id = await t.connect(u).openAccount.staticCall(ethers.ZeroHash); await t.connect(u).openAccount(ethers.ZeroHash);
        accs.push({ id, u });
        await t.connect(u).setOperator(id, operator.address, USDC(2000), USDC(5000), (await time.latest()) + 400 * 86400);
      }
      const actions = [
        async () => { const a = pick(accs); await t.connect(a.u).deposit(a.id, amt()); },
        async () => { const a = pick(accs); await t.connect(a.u).withdraw(a.id, a.u.address, amt()); },
        async () => { const a = pick(accs); const now = await time.latest(); const v = await t.connect(a.u).createVault.staticCall(a.id, amt(), now + Math.floor(r() * 60 + 1) * 86400, Math.floor(r() * 3)); await t.connect(a.u).createVault(a.id, amt(), now + Math.floor(r() * 60 + 1) * 86400, Math.floor(r() * 3)); vaults.push({ v, a }); },
        async () => { if (!vaults.length) return; const { v, a } = pick(vaults); await t.connect(a.u).fundVault(v, amt()); },
        async () => { if (!vaults.length) return; const { v, a } = pick(vaults); await t.connect(a.u).releaseFromVault(v, amt()); },
        async () => { if (!vaults.length) return; const { v, a } = pick(vaults); await t.connect(a.u).setVaultOperatorFunding(v, r() > 0.5); },
        async () => { if (!vaults.length) return; const { v } = pick(vaults); await t.connect(operator).fundVault(v, amt()); },
        async () => { const a = pick(accs); await t.connect(operator).operatorPayout(a.id, operator.address, amt(), ethers.id(String(r()))); },
        async () => { // attacker tries to release someone else's vault / pay out of someone else's account
          if (!vaults.length) return; const { v } = pick(vaults); const x = pick(users); await t.connect(x).releaseFromVault(v, amt()); },
        async () => { if (!vaults.length) return; const { v, a } = pick(vaults); const lender = pick(accs.filter((x) => x !== a)); const now = await time.latest(); const vd = await t.vaults(v); const at = BigInt(now + 3600); if (at >= vd.targetDate) return; await t.connect(a.u).requestLoan(v, lender.id, amt(), amt() * 2n, at); loans++; },
        async () => { if (!loans) return; const id = Math.floor(r() * loans) + 1; await t.approveLoan(id); },
        async () => { if (!loans) return; const id = Math.floor(r() * loans) + 1; const l = await t.loans(id); const lender = accs.find((x) => x.id === l.lenderAccountId); if (lender) await t.connect(lender.u).fundLoan(id); },
        async () => { if (!loans) return; await t.executeRepayment(Math.floor(r() * loans) + 1); },
        async () => { if (!loans) return; const id = Math.floor(r() * loans) + 1; const l = await t.loans(id); const v = vaults.find((x) => x.v === l.vaultId); if (v) await t.connect(v.a.u).repayLoan(id); },
        async () => { await time.increase(Math.floor(r() * 5 * 86400)); },
      ];
      let ok = 0; let reverted = 0;
      for (let i = 0; i < 250; i++) {
        try { await pick(actions)(); ok++; } catch { reverted++; }
        // ---- invariants
        let sum = 0n;
        for (const a of accs) sum += (await t.accounts(a.id)).available;
        for (const { v } of vaults) { const vd = await t.vaults(v); sum += vd.balance; expect(vd.reserved <= vd.balance, 'reserved ≤ balance').to.equal(true); }
        const liab = await t.totalLiabilities();
        expect(sum, 'Σ balances == totalLiabilities').to.equal(liab);
        expect(await token.balanceOf(await t.getAddress()) >= liab, 'solvent').to.equal(true);
      }
      expect(ok).to.be.greaterThan(40);
      expect(reverted).to.be.greaterThan(10); // attacks & invalid actions were exercised
    });
  }
});
