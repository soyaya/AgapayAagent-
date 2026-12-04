#!/usr/bin/env node
// Run Agapay end to end on a public Ethereum testnet (Sepolia by default).
//
//   RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
//   DEPLOYER_PRIVATE_KEY=0x<TEST-ONLY key funded with Sepolia ETH> \
//   node scripts/testnet.mjs [--name sepolia] [--port 3000]
//
// 1. Deploys the contracts (MockUSDC with a faucet, Treasury, Lending Pool, ZK verifiers, Attestations)
//    unless deployments/<name>.json already exists for this chain.
// 2. Starts the Paycrest sandbox against the testnet (Paycrest itself only runs on mainnets; the sandbox
//    speaks the same v2 Sender API and signed webhooks, and really moves test USDC on-chain).
//    Set PAYCREST_API_KEY / PAYCREST_API_SECRET to use real Paycrest instead (mainnet deployments only).
// 3. Starts the Agapay server in live mode against the deployed contracts.
//
// NEVER use a key that holds real funds. The deployer key is also used as the platform operator here.
import { ethers } from 'ethers';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployAgapay } from './deploy-lib.mjs';
import { startPaycrestMock } from '../server/providers/paycrest-mock.js';
import { startServer } from '../server/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : acc), []));
const name = args.name || 'sepolia';
const rpc = process.env.RPC_URL;
const key = process.env.DEPLOYER_PRIVATE_KEY;
if (!rpc || !key) { console.error('Set RPC_URL and DEPLOYER_PRIVATE_KEY (a test-only key funded with testnet ETH).'); process.exit(1); }

const EXPLORERS = { 11155111n: 'https://sepolia.etherscan.io', 421614n: 'https://sepolia.arbiscan.io', 84532n: 'https://sepolia.basescan.org' };
const provider = new ethers.JsonRpcProvider(rpc);
const net = await provider.getNetwork();
if ([1n, 42161n, 8453n, 10n, 137n].includes(net.chainId)) { console.error('This script is for test networks. Use scripts/deploy.mjs with --usdc for mainnet.'); process.exit(1); }
const signer = new ethers.NonceManager(new ethers.Wallet(key, provider));
const address = await signer.getAddress();
console.log(`Chain ${net.chainId} · operator/deployer ${address} · ${ethers.formatEther(await provider.getBalance(address))} ETH`);

const file = path.join(ROOT, 'deployments', `${name}.json`);
let d = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
if (!d || String(d.chainId) !== String(net.chainId)) {
  console.log('Deploying contracts…');
  d = { name, chainId: String(net.chainId), ...(await deployAgapay(signer, { operator: address, lendingDesk: address, log: console.log })) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(d, null, 2));
  console.log(`Saved ${path.relative(ROOT, file)}`);
}
const explorer = EXPLORERS[net.chainId] || '';
for (const [k, v] of Object.entries(d.contracts)) console.log(`  ${k.padEnd(22)} ${v}${explorer ? `  ${explorer}/address/${v}` : ''}`);

const realPaycrest = !!process.env.PAYCREST_API_KEY;
let paycrest = null;
let apiKey = process.env.PAYCREST_API_KEY; let apiSecret = process.env.PAYCREST_API_SECRET; let baseUrl = process.env.PAYCREST_BASE_URL;
if (!realPaycrest) {
  apiKey = 'sandbox-key'; apiSecret = ethers.hexlify(ethers.randomBytes(32));
  // The sandbox pays on-ramps and refunds from the operator wallet; top it up from the MockUSDC faucet.
  const usdc = new ethers.Contract(d.usdc, ['function mint(address,uint256)'], signer);
  await (await usdc.mint(address, ethers.parseUnits('100000', 6))).wait();
  paycrest = await startPaycrestMock({ apiKey, apiSecret, rpcUrl: rpc, tokenAddress: d.usdc, funderKey: key, rate: process.env.SANDBOX_NGN_RATE || '1500.00', settleDelayMs: 3000, log: console.log });
  baseUrl = paycrest.url;
}

const port = Number(args.port || process.env.PORT || 3000);
const srv = await startServer({
  port, log: console.log, mode: 'live',
  env: {
    ...process.env,
    AGAPAY_MODE: 'live',
    AGAPAY_ADMIN_EMAILS: process.env.AGAPAY_ADMIN_EMAILS || 'admin@agapay.test',
    CHAIN_RPC_URL: rpc, CHAIN_PUBLIC_RPC_URL: process.env.CHAIN_PUBLIC_RPC_URL || rpc, CHAIN_NETWORK_NAME: name, CHAIN_EXPLORER_URL: explorer,
    TREASURY_ADDRESS: d.contracts.AgapayTreasury, ATTESTATIONS_ADDRESS: d.contracts.AgapayAttestations || '', POOL_ADDRESS: d.contracts.AgapayLendingPool || '',
    CHAIN_START_BLOCK: String(d.startBlock), CHAIN_CONFIRMATIONS: process.env.CHAIN_CONFIRMATIONS || '2', LIVE_POLL_MS: process.env.LIVE_POLL_MS || '4000',
    OPERATOR_PRIVATE_KEY: process.env.OPERATOR_PRIVATE_KEY || key, CHAIN_TEST_FAUCET: '1',
    PAYCREST_API_KEY: apiKey, PAYCREST_API_SECRET: apiSecret, PAYCREST_BASE_URL: baseUrl || 'https://api.paycrest.io', PAYCREST_NETWORK: process.env.PAYCREST_NETWORK || 'base',
  },
});
if (paycrest) paycrest.setWebhookUrl(`http://127.0.0.1:${srv.port}/api/webhooks/paycrest`);
console.log(`\nAgapay LIVE on ${name} → http://localhost:${srv.port}\n  Paycrest: ${realPaycrest ? 'real API' : 'sandbox (testnet)'}\n  Sign up with ${process.env.AGAPAY_ADMIN_EMAILS || 'admin@agapay.test'} for the compliance console.\n  Add the network to MetaMask, then use "Get 1,000 test USDC" in Settings.`);
process.on('SIGINT', async () => { await srv.close(); await paycrest?.close(); process.exit(0); });
