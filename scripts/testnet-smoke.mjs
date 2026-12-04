#!/usr/bin/env node
// On-chain smoke test against a deployed Agapay (e.g. Sepolia). Proves the golden rules with real transactions:
// account → deposit → locked vault (release refused) → operator payout within mandate (over-cap refused) →
// consented loan inside the 80% limit (over-limit refused) → ZK verifier wired → liquidity pool round trip.
//
//   RPC_URL=… DEPLOYER_PRIVATE_KEY=0x<test-only, must hold the operator + lending-desk roles> \
//   node scripts/testnet-smoke.mjs --name sepolia
import { ethers } from 'ethers';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadArtifact } from '../server/chain.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : acc), []));
const d = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments', `${args.name || 'sepolia'}.json`), 'utf8'));
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
const ops = new ethers.NonceManager(new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider));
const U = (x) => ethers.parseUnits(String(x), 6);
const explorer = { 11155111n: 'https://sepolia.etherscan.io/tx/' }[(await provider.getNetwork()).chainId] || '';
const results = [];
const step = async (label, fn) => { const r = await fn(); const hash = r?.hash; results.push({ step: label, tx: hash ? explorer + hash : (r ?? 'ok') }); console.log(`✔ ${label}${hash ? `  ${explorer}${hash}` : ''}`); return r; };
const send = async (p) => { const tx = await p; await tx.wait(); return tx; };
const mustRevert = async (label, p, re) => { try { await p; } catch (e) { const m = e.revert?.name || e.shortMessage || e.message; if (re.test(m)) { console.log(`✔ ${label} (refused: ${e.revert?.name || 'revert'})`); results.push({ step: label, refused: e.revert?.name || 'revert' }); return; } throw e; } throw new Error(`${label}: expected a revert`); };

// Two fresh throwaway wallets (business + lender), gas from the operator.
const mk = async () => { const w = ethers.Wallet.createRandom().connect(provider); await send(ops.sendTransaction({ to: w.address, value: ethers.parseEther(process.env.SMOKE_GAS_ETH || '0.02') })); return new ethers.NonceManager(w); };
const biz = await mk(); const lend = await mk();
const T = (s) => new ethers.Contract(d.contracts.AgapayTreasury, loadArtifact('AgapayTreasury').abi, s);
const usdc = (s) => new ethers.Contract(d.usdc, ['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)'], s);
const acctId = async (w, salt) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [await w.getAddress(), salt]));

const salt = ethers.id('smoke-' + Date.now()); const lsalt = ethers.id('smoke-lender-' + Date.now());
const A = await acctId(biz, salt); const L = await acctId(lend, lsalt);
await step('business opens an on-chain treasury account', () => send(T(biz).openAccount(salt)));
await step('lender opens an account', () => send(T(lend).openAccount(lsalt)));
for (const [w, id] of [[biz, A], [lend, L]]) {
  await send(usdc(w).mint(await w.getAddress(), U(5000))); await send(usdc(w).approve(d.contracts.AgapayTreasury, ethers.MaxUint256));
  await step(`deposit 5,000 USDC (${id === A ? 'business' : 'lender'})`, () => send(T(w).deposit(id, U(5000))));
}
const now = (await provider.getBlock('latest')).timestamp;
const target = BigInt(now + 90 * 86400);
await step('create a locked vault (unlock by date AND amount)', () => send(T(biz).createVault(A, U(2000), target, 2)));
const vId = (await T(biz).nextVaultId()) - 1n;
await step('fund the vault with 2,000 USDC', () => send(T(biz).fundVault(vId, U(2000))));
await mustRevert('owner tries to release locked vault funds', T(biz).releaseFromVault.staticCall(vId, 1), /ExceedsReleasable|Locked/);
await step('owner authorises the Agapay operator: 100/tx, 150/day, 30 days', () => send(T(biz).setOperator(A, d.operator, U(100), U(150), now + 30 * 86400)));
await step('operator pays a supplier 100 USDC within the mandate', () => send(T(ops).operatorPayout(A, ethers.Wallet.createRandom().address, U(100), ethers.id('smoke-pay-1'))));
await mustRevert('operator tries 101 USDC (over per-tx cap)', T(ops).operatorPayout.staticCall(A, ethers.Wallet.createRandom().address, U(101), ethers.id('smoke-pay-2')), /Cap|Limit|Exceeds/i);
await step('owner raises the mandate to 10,000/tx and 10,000/day', () => send(T(biz).setOperator(A, d.operator, U(10000), U(10000), now + 30 * 86400)));
await mustRevert('operator tries to pay 2,901 USDC when only 2,900 is unlocked (the 2,000 in the vault is untouchable)', T(ops).operatorPayout.staticCall(A, ethers.Wallet.createRandom().address, U(2901), ethers.id('smoke-pay-3')), /InsufficientAvailable/);
const repayAt = BigInt(now + 30 * 86400);
await mustRevert('borrower requests repayment above 80% of the vault', T(biz).requestLoan.staticCall(vId, L, U(1500), U(1700), repayAt), /Commitment/);
await step('borrower requests 1,500 USDC, repay 1,560 (78%)', () => send(T(biz).requestLoan(vId, L, U(1500), U(1560), repayAt)));
const loanId = (await T(biz).nextLoanId()) - 1n;
await mustRevert('lender funds before lending-desk approval', T(lend).fundLoan.staticCall(loanId), /BadLoanState/);
await step('lending desk approves', () => send(T(ops).approveLoan(loanId)));
await step('lender funds the loan', () => send(T(lend).fundLoan(loanId)));
await step('borrower repays early', () => send(T(biz).repayLoan(loanId)));
if (d.contracts.AgapayLendingPool) {
  const P = new ethers.Contract(d.contracts.AgapayLendingPool, loadArtifact('AgapayLendingPool').abi, lend);
  await send(usdc(lend).mint(await lend.getAddress(), U(500))); await send(usdc(lend).approve(P.target, ethers.MaxUint256));
  await step('lender deposits 500 USDC into the liquidity pool', () => send(P.deposit(U(500))));
  await step('lender redeems all pool shares', async () => send(P.redeem(await P.shares(await lend.getAddress()))));
}
if (d.contracts.AgapayAttestations) {
  const At = new ethers.Contract(d.contracts.AgapayAttestations, loadArtifact('AgapayAttestations').abi, provider);
  await step('ZK attestations contract is wired to the treasury', async () => { const t = await At.treasury(); if (t.toLowerCase() !== d.contracts.AgapayTreasury.toLowerCase()) throw new Error('mismatch'); return 'treasury ' + t; });
}
fs.writeFileSync(path.join(ROOT, 'deployments', `${args.name || 'sepolia'}.smoke.json`), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
console.log(`\nAll ${results.length} on-chain checks passed.`);
