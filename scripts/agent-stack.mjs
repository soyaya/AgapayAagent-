#!/usr/bin/env node
// Local simulation of the Hedera agent stack (clearly labelled SIMULATED in the app):
// a local EVM chain with SaucerSwap V2 / Bonzo stand-ins exposing the real ABIs, the customer's
// AgapayMandateVault, x402 payments through the official SDK (local facilitator), an external data
// vendor the agent pays, and the Agapay server with the treasury agent attached.
//   node scripts/agent-stack.mjs        → http://localhost:3200
import { ethers } from 'ethers';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHardhatNode } from './live-stack.mjs';
import { loadArtifact } from '../server/chain.js';
import { startServer } from '../server/server.js';
import { HederaDeFi } from '../server/hedera/defi.js';
import { LocalHcs } from '../server/hedera/hcs.js';
import { AgentPayments } from '../server/hedera/payments.js';
import { AgentRuntime } from '../server/hedera/runtime.js';
import { reviewDecision } from '../server/llm.js';
import { startDataProvider } from '../server/providers/x402-data-provider.js';
import { computeUaid, registerAgentIdentity } from '../server/hedera/identity.js';
import { MppPayments } from '../server/hedera/mpp.js';
import { startRiskAgent } from '../server/providers/risk-agent.js';

const U = (x, d = 6) => ethers.parseUnits(String(x), d);
const RAY = 10n ** 27n;
const deploy = async (signer, name, args = []) => { const a = loadArtifact(name); const c = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args); await c.waitForDeployment(); return c; };

export async function deployHederaSim({ provider, deployer, log = () => {} }) {
  const fund = async (addr, eth = '20') => (await deployer.sendTransaction({ to: addr, value: ethers.parseEther(eth) })).wait();
  const mk = () => { const w = ethers.Wallet.createRandom().connect(provider); const n = new ethers.NonceManager(w); n.address = w.address; n.privateKey = w.privateKey; return n; };
  const owner = mk(); const agent = mk(); const facilitator = mk(); const vendor = mk(); const customer = mk(); const supplier = mk();
  for (const w of [owner, agent, facilitator, vendor, customer]) await fund(w.address);
  const oracle = await deploy(deployer, 'MockBonzoOracle');
  const usdc = await deploy(deployer, 'MockUSDC3009');
  const whbar = await deploy(deployer, 'MockERC20', ['Wrapped HBAR', 'WHBAR', 8]);
  const sauce = await deploy(deployer, 'MockERC20', ['SAUCE', 'SAUCE', 6]);
  await (await oracle.setAssetPrice(usdc.target, 1_0000_0000n)).wait();
  await (await oracle.setAssetPrice(whbar.target, 2500_0000n)).wait();
  await (await oracle.setAssetPrice(sauce.target, 500_0000n)).wait();
  const swap = await deploy(deployer, 'MockSaucerSwapV2', [oracle.target]);
  const pool = await deploy(deployer, 'MockBonzoPool', [oracle.target]);
  await (await pool.listReserve(usdc.target, 8000, 8500, RAY * 45n / 1000n, RAY * 7n / 100n)).wait();
  await (await pool.listReserve(whbar.target, 6000, 7000, RAY * 25n / 1000n, RAY * 5n / 100n)).wait();
  await (await pool.listReserve(sauce.target, 5000, 6500, RAY * 6n / 100n, RAY * 11n / 100n)).wait();
  for (const [t, d, n] of [[usdc, 6, 2_000_000], [whbar, 8, 20_000_000], [sauce, 6, 20_000_000]]) { await (await t.mint(swap.target, U(n, d))).wait(); await (await t.mint(pool.target, U(n / 2, d))).wait(); }
  const vault = await deploy(deployer, 'AgapayMandateVault', [owner.address, agent.address, swap.target, pool.target, oracle.target]);
  const V = new ethers.Contract(vault.target, loadArtifact('AgapayMandateVault').abi, owner);
  await (await usdc.mint(vault.target, U(25_000))).wait();
  await (await whbar.mint(vault.target, U(100_000, 8))).wait();
  await (await usdc.mint(agent.address, U(5))).wait(); // agent seed capital (not revenue)
  await (await usdc.mint(customer.address, U(100))).wait();
  const block = await provider.getBlock('latest');
  await (await V.setMandate(block.timestamp + 30 * 86400, true, 100, 5000, ethers.parseUnits('1.6', 18))).wait();
  await (await V.setTokenLimits(usdc.target, true, U(5_000), U(10_000), U(12_000))).wait();
  await (await V.setTokenLimits(whbar.target, true, U(40_000, 8), U(80_000, 8), U(80_000, 8))).wait();
  await (await V.setTokenLimits(sauce.target, true, U(50_000), U(100_000), U(100_000))).wait();
  await (await V.setCounterparty(supplier.address, true)).wait();
  await (await V.createVault(usdc.target, U(8_000), block.timestamp + 26 * 86400, 2, ethers.encodeBytes32String('December payroll'))).wait();
  await (await V.fundVault(0, U(8_000))).wait();
  log(`sim: vault ${vault.target}, agent ${agent.address}, owner ${owner.address}`);
  return { owner, agent, facilitator, vendor, customer, supplier, oracle, usdc, whbar, sauce, swap, pool, vault,
    tokens: { USDC: { address: usdc.target, decimals: 6 }, WHBAR: { address: whbar.target, decimals: 8 }, SAUCE: { address: sauce.target, decimals: 6 } },
    protocols: { router: swap.target, quoter: swap.target, pool: pool.target, oracle: oracle.target } };
}

export async function startAgentStack({ port = 0, dataDir, manualRuntime = false, log = () => {} } = {}) {
  const node = await startHardhatNode(0, { recordReverts: true });
  const deployer = await node.provider.getSigner(0);
  const sim = await deployHederaSim({ provider: node.provider, deployer, log });
  dataDir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'agapay-agent-'));
  const hcsFile = path.join(dataDir, 'hcs-local.json');
  const hcs = new LocalHcs({ topicId: 'local.decisions', state: fs.existsSync(hcsFile) ? JSON.parse(fs.readFileSync(hcsFile, 'utf8')) : undefined, persist: (s) => fs.writeFileSync(hcsFile, JSON.stringify(s)) });
  // agent sells (payTo = agent) and buys (payer = agent) through the same x402 SDK
  const payments = await AgentPayments.local({ rpcUrl: node.rpcUrl, usdcAddress: sim.usdc.target, payTo: sim.agent.address, buyerKey: sim.agent.privateKey, facilitatorKey: sim.facilitator.privateKey, log });
  const vendorPayments = await AgentPayments.local({ rpcUrl: node.rpcUrl, usdcAddress: sim.usdc.target, payTo: sim.vendor.address, buyerKey: sim.vendor.privateKey, facilitatorKey: sim.facilitator.privateKey, log });
  const vendor = await startDataProvider({ payments: vendorPayments, priceUsdUnits: 10_000 });
  const sentinelW = ethers.Wallet.createRandom();
  const sentinelPayments = await AgentPayments.local({ rpcUrl: node.rpcUrl, usdcAddress: sim.usdc.target, payTo: sentinelW.address, buyerKey: sentinelW.privateKey, facilitatorKey: sim.facilitator.privateKey, log });
  const sentinel = await startRiskAgent({ payments: sentinelPayments, priceUsdUnits: 20_000 });
  const defi = new HederaDeFi({ provider: node.provider, agentSigner: sim.agent, ownerSigner: sim.owner, vault: sim.vault.target, tokens: sim.tokens, protocols: sim.protocols, simulated: true, network: 'local-sim', log });
  let runtime; const identity = {};
  const mpp = await MppPayments.create({ chainId: 31337, currency: sim.usdc.target, recipient: sim.agent.address, settlerSigner: sim.facilitator, secretKey: ethers.hexlify(ethers.randomBytes(32)) });
  const mppCustomer = await MppPayments.create({ chainId: 31337, currency: sim.usdc.target, recipient: sim.agent.address, settlerSigner: sim.facilitator, buyerKey: sim.customer.privateKey, secretKey: 'unused-client-side-secret-0000000000' });
  const customer = await AgentPayments.localBuyer({ usdcAddress: sim.usdc.target, buyerKey: sim.customer.privateKey });
  const srv = await startServer({
    port, dataDir, log, mode: 'demo', manualRuntime,
    agent: async ({ getApp, exclusive, save }) => {
      runtime = new AgentRuntime({ getApp, exclusive, save, reviewer: process.env.ANTHROPIC_API_KEY ? reviewDecision : null, hcs, payments, dataProviderUrl: vendor.url, riskAgentUrl: sentinel.url, log, cycleMs: 60_000 });
      return { runtime, payments, mpp, hcs, economyHcs: hcs, demoBuyer: customer, identity, info: { network: 'local-sim', simulated: true, vault: sim.vault.target, agent: sim.agent.address, payTo: sim.agent.address, x402: payments.network, hcsTopic: hcs.topicId } };
    },
  });
  const app = srv.app;
  // a dedicated business treasury inside the demo organisation (keeps the fiat demo intact)
  let acc = app.state.accounts.find((a) => a.name === 'Hedera Treasury');
  if (!acc) {
    const org = app.state.organizations[0];
    acc = app.eng.createAccount({ ownerType: 'org', ownerId: org.id, name: 'Hedera Treasury', baseCurrency: 'USDC', assets: ['USDC', 'WHBAR', 'SAUCE'] });
    const d = (n) => new Date(Date.parse(`${app.eng.today}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
    const ada = app.state.users[0].id;
    app.eng.createObligation({ type: 'user', id: ada }, { accountId: acc.id, name: 'Lagos Flour Mills — December stock', asset: 'USDC', amount: Number(U(6_000)), dueDate: d(5), beneficiaryAddress: sim.supplier.address, beneficiaryName: 'Lagos Flour Mills', category: 'supplier', priority: 1 });
    app.eng.createObligation({ type: 'user', id: ada }, { accountId: acc.id, name: 'VAT remittance', asset: 'USDC', amount: Number(U(3_000)), dueDate: d(20), category: 'tax', priority: 2 });
  }
  app.dispatchSystem('registerAgentAccount', { network: 'local-sim', accountId: sim.agent.address, evmAddress: sim.agent.address, simulated: true, providers: [{ id: 'market-signal', name: 'Market risk signal (x402 vendor)', url: vendor.url, priceUsd: 0.01 }, { id: 'risk-sentinel', name: 'Risk Sentinel agent (x402)', url: sentinel.url, priceUsd: 0.02 }] });
  app.state.economy.startingUsd = 5;
  // On-chain identity: ERC-8004 registry entry owned by the agent + HCS-14 UAID, published to the audit topic.
  const registry = await deploy(deployer, 'AgentIdentityRegistry');
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const agentId = await registerAgentIdentity({ signer: sim.agent, registry: registry.target, agentURI: `${baseUrl}/.well-known/agent-registration.json`, log });
  const chainId = Number((await node.provider.getNetwork()).chainId);
  Object.assign(identity, { baseUrl, network: 'local-sim', caip2: payments.network, payTo: sim.agent.address, agentId: Number(agentId), registry: registry.target, chainId, hcsTopic: hcs.topicId, economyTopic: hcs.topicId, simulated: true });
  identity.uaid = await computeUaid({ network: 'local-sim', nativeId: `eip155:${chainId}:${sim.agent.address}` });
  identity.anchor = await hcs.publish({ t: 'agapay.identity', v: 1, uaid: identity.uaid, erc8004: `eip155:${chainId}:${registry.target}:${agentId}`, payTo: sim.agent.address });
  await runtime.attach(acc.id, defi, { owner: sim.owner.address, agent: sim.agent.address, protocols: { saucerswap: sim.protocols.router, bonzo: sim.protocols.pool, oracle: sim.protocols.oracle } });
  return { node, sim, srv, mppCustomer, sentinel, app: () => srv.app, url: `http://127.0.0.1:${srv.port}`, accountId: acc.id, runtime, hcs, payments, vendor, customer, defi,
    stop: async () => { await srv.close(); await vendor.close(); await sentinel.close(); node.stop(); } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await startAgentStack({ port: Number(process.env.PORT || 3200), log: console.log });
  console.log(`\nAgapay Autonomous Treasury Agent — LOCAL SIMULATION → ${s.url}\n  Treasury vault ${s.sim.vault.target} (account “Hedera Treasury”)\n  Agent ${s.sim.agent.address}\n  x402 data vendor ${s.vendor.url}\n  Everything here is simulated on a local chain. For Hedera testnet run: npm run agent:testnet`);
  process.on('SIGINT', async () => { await s.stop(); process.exit(0); });
}
