#!/usr/bin/env node
// Testnet only. Puts WHBAR into Bonzo's (otherwise empty) testnet WHBAR market so the agent's liquidity check has something to measure.
// RESULT ON 2026-12-05: wrap and approve succeed, but Bonzo's testnet pool reverts deposit() with CALLER_NOT_AUTHORIZED (permissioned), so seeding is not possible.
// This liquidity would be OURS and must be disclosed as such: it is not organic market depth.
//   SEED_PRIVATE_KEY=0x… SEED_HBAR=300 node scripts/seed-bonzo-testnet.mjs
import { ethers } from 'ethers';

const RPC = process.env.HEDERA_RPC_URL || 'https://testnet.hashio.io/api';
const POOL = process.env.BONZO_LENDING_POOL || '0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2';
const WHBAR_TOKEN = '0x0000000000000000000000000000000000003aD2'; // 0.0.15058
const WHBAR_HELPER = '0x0000000000000000000000000000000000003aD1'; // 0.0.15057 (deposit/withdraw wrapper)
const hbar = Number(process.env.SEED_HBAR || 300);
if (!process.env.SEED_PRIVATE_KEY) { console.error('Set SEED_PRIVATE_KEY (a testnet key).'); process.exit(1); }
if (!/testnet/.test(RPC)) { console.error('Refusing: this script is for testnet only.'); process.exit(1); }

const provider = new ethers.JsonRpcProvider(RPC, undefined, { batchMaxCount: 1 });
const w = new ethers.Wallet(process.env.SEED_PRIVATE_KEY, provider);
const helper = new ethers.Contract(WHBAR_HELPER, ['function deposit() payable'], w);
const token = new ethers.Contract(WHBAR_TOKEN, ['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'], w);
const pool = new ethers.Contract(POOL, ['function deposit(address asset,uint256 amount,address onBehalfOf,uint16 referralCode)', 'function getReserveData(address) view returns (tuple(uint256 configuration,uint128 liquidityIndex,uint128 currentLiquidityRate,uint128 variableBorrowIndex,uint128 currentVariableBorrowRate,uint128 currentStableBorrowRate,uint40 lastUpdateTimestamp,address aTokenAddress,address stableDebtTokenAddress,address variableDebtTokenAddress,address interestRateStrategyAddress,uint8 id))'], w);
const gas = { gasLimit: 1_500_000 };

console.log('seeding from', w.address);
const before = await token.balanceOf(w.address);
let tx;
if (before < BigInt(hbar) * 10n ** 8n) { tx = await helper.deposit({ value: ethers.parseEther(String(hbar)), ...gas }); await tx.wait(); console.log('wrapped', hbar, 'HBAR →', tx.hash); } else console.log('already holding', before.toString(), 'WHBAR; skipping wrap');
const bal = await token.balanceOf(w.address); const amt = BigInt(hbar) * 10n ** 8n < bal ? BigInt(hbar) * 10n ** 8n : bal; console.log('WHBAR (8 dec) to supply:', amt.toString());
tx = await token.approve(POOL, amt, gas); await tx.wait(); console.log('approved', tx.hash);
tx = await pool.deposit(WHBAR_TOKEN, amt, w.address, 0, { gasLimit: 2_000_000 }); await tx.wait(); console.log('supplied to Bonzo', tx.hash);
const r = await pool.getReserveData(WHBAR_TOKEN);
const aBal = await new ethers.Contract(WHBAR_TOKEN, ['function balanceOf(address) view returns (uint256)'], provider).balanceOf(r.aTokenAddress);
console.log('market liquidity now (WHBAR, 8 dec):', aBal.toString());
