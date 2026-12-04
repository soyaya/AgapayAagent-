#!/usr/bin/env node
// One-command local *live* stack: a real EVM node (Hardhat) + deployed Agapay contracts + Paycrest mock
// + the Agapay server in live mode. Used by `npm run live:local` and by the live end-to-end tests.
//
//   node scripts/live-stack.mjs            → http://localhost:3100 (prints test wallets & addresses)
import { spawn } from 'node:child_process';
import { ethers } from 'ethers';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { deployAgapay } from './deploy-lib.mjs';
import { startPaycrestMock } from '../server/providers/paycrest-mock.js';
import { startServer } from '../server/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

export async function startHardhatNode(port, { recordReverts = false } = {}) {
  port ||= await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/hardhat/internal/cli/cli.js'), 'node', '--port', String(port), '--config', path.join(ROOT, 'hardhat.config.cjs')], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(recordReverts ? { HH_RECORD_REVERTS: '1' } : {}) } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { pollingInterval: 250 });
  for (let i = 0; i < 120; i++) { try { await provider.getBlockNumber(); return { child, rpcUrl, provider, stop: () => child.kill() }; } catch { await new Promise((r) => setTimeout(r, 250)); } }
  child.kill(); throw new Error(`hardhat node did not start:\n${out.slice(-2000)}`);
}

export async function startLiveStack({ port = 0, dataDir, databaseUrl, adminEmails = 'admin@agapay.test', log = () => {}, manualRuntime = false, extraEnv = {} } = {}) {
  const node = await startHardhatNode();
  const deployer = await node.provider.getSigner(0);
  const operator = ethers.Wallet.createRandom().connect(node.provider);
  const mockFunder = ethers.Wallet.createRandom().connect(node.provider);
  for (const w of [operator, mockFunder]) await (await deployer.sendTransaction({ to: w.address, value: ethers.parseEther('100') })).wait();
  const d = await deployAgapay(deployer, { operator: operator.address, lendingDesk: operator.address, log });
  const usdc = new ethers.Contract(d.usdc, ['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)'], deployer);
  const apiKey = 'pc_test_key'; const apiSecret = 'pc_test_secret';
  const paycrest = await startPaycrestMock({ apiKey, apiSecret, rpcUrl: node.rpcUrl, tokenAddress: d.usdc, funderKey: mockFunder.privateKey, rate: '1500.00', settleDelayMs: 300, log });
  dataDir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'agapay-live-'));
  const srv = await startServer({
    port, dataDir, databaseUrl, log, mode: 'live', allowEphemeralKey: true, manualRuntime,
    env: {
      AGAPAY_MODE: 'live', AGAPAY_ADMIN_EMAILS: adminEmails, AGAPAY_ENCRYPTION_KEY: 'a'.repeat(64),
      CHAIN_RPC_URL: node.rpcUrl, CHAIN_PUBLIC_RPC_URL: node.rpcUrl, TREASURY_ADDRESS: d.contracts.AgapayTreasury, ATTESTATIONS_ADDRESS: d.contracts.AgapayAttestations || '',
      OPERATOR_PRIVATE_KEY: operator.privateKey, CHAIN_CONFIRMATIONS: '1', CHAIN_START_BLOCK: String(d.startBlock), CHAIN_NETWORK_NAME: 'local', LIVE_POLL_MS: '500',
      POOL_ADDRESS: d.contracts.AgapayLendingPool || '', PAYCREST_API_KEY: apiKey, PAYCREST_API_SECRET: apiSecret, PAYCREST_BASE_URL: paycrest.url, PAYCREST_NETWORK: 'base',
    },
  });
  paycrest.setWebhookUrl(`http://127.0.0.1:${srv.port}/api/webhooks/paycrest`);
  /** A funded user wallet (ETH for gas + MockUSDC). */
  async function wallet(usdcAmount = '10000') {
    const raw = ethers.Wallet.createRandom().connect(node.provider);
    await (await deployer.sendTransaction({ to: raw.address, value: ethers.parseEther('10') })).wait();
    await (await usdc.mint(raw.address, ethers.parseUnits(usdcAmount, 6))).wait();
    const w = new ethers.NonceManager(raw);
    w.address = raw.address; w.privateKey = raw.privateKey;
    return w;
  }
  return {
    node, deployment: d, operator, usdc, paycrest, server: srv, url: `http://127.0.0.1:${srv.port}`, wallet, dataDir,
    stop: async () => { await srv.close(); await paycrest.close(); node.stop(); },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stack = await startLiveStack({ port: Number(process.env.PORT || 3100), log: console.log });
  const demoWallet = await stack.wallet('25000');
  console.log(`\nAgapay LIVE (local chain) → ${stack.url}\n  RPC ${stack.node.rpcUrl} (chain 31337)\n  Treasury ${stack.deployment.contracts.AgapayTreasury}\n  USDC (mock) ${stack.deployment.usdc}\n  Test wallet ${demoWallet.address}\n  Test wallet private key ${demoWallet.privateKey}  (import into MetaMask → network RPC above)\n  Sign up with admin@agapay.test to get the compliance console.`);
  process.on('SIGINT', async () => { await stack.stop(); process.exit(0); });
}
