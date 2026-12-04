#!/usr/bin/env node
// Run the Agapay Autonomous Treasury Agent on HEDERA TESTNET (real transactions, HashScan evidence).
//
//   HEDERA_NETWORK=testnet
//   HEDERA_AGENT_ACCOUNT_ID=0.0.xxxxx        HEDERA_AGENT_PRIVATE_KEY=0x… (ECDSA, test-only)   ← the agent's own account
//   HEDERA_OWNER_PRIVATE_KEY=0x…            (ECDSA, test-only)   ← the treasury owner (demo custody, testnet only)
//   [AGAPAY_VAULT_ADDRESS=0x…]               reuse a deployed vault; otherwise one is deployed
//   [HEDERA_HCS_TOPIC_ID=0.0.x]              reuse a topic; otherwise one is created
//   [AGENT_DATA_PROVIDER_URL=https://…]      an external x402 data vendor (Hedera) the agent pays
//   [AGENT_BUILDER_ACCOUNTS=0.0.a,0.0.b]     your own accounts: their payments are NOT counted as external revenue
//   [ANTHROPIC_API_KEY=…]                    optional: natural-language understanding in chat
//   node scripts/agent-testnet.mjs [--port 3000]
//
// Never use keys that hold real funds. Mainnet is refused by this script.
import { ethers } from 'ethers';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hederaConfig, toEvm } from '../server/hedera/config.js';
import { loadArtifact } from '../server/chain.js';
import { HederaDeFi } from '../server/hedera/defi.js';
import { HederaHcs } from '../server/hedera/hcs.js';
import { AgentPayments } from '../server/hedera/payments.js';
import { AgentRuntime } from '../server/hedera/runtime.js';
import { reviewDecision } from '../server/llm.js';
import { startServer } from '../server/server.js';
import { computeUaid, registerAgentIdentity } from '../server/hedera/identity.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : acc), []));
const log = (...a) => console.log('[agent-testnet]', ...a);

export async function startAgentTestnet({ port = 3000, env = process.env } = {}) {
  const cfg = hederaConfig(env);
  if (cfg.name !== 'testnet') throw new Error('This runner is for Hedera testnet only.');
  for (const k of ['agentAccountId', 'agentKey', 'ownerKey']) if (!cfg[k]) throw new Error(`Missing ${{ agentAccountId: 'HEDERA_AGENT_ACCOUNT_ID', agentKey: 'HEDERA_AGENT_PRIVATE_KEY', ownerKey: 'HEDERA_OWNER_PRIVATE_KEY' }[k]}`);
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl, { chainId: cfg.chainId, name: 'hedera-testnet' }, { staticNetwork: true, pollingInterval: 2000 });
  const mk = (k) => { const w = new ethers.Wallet(k, provider); const n = new ethers.NonceManager(w); n.address = w.address; return n; };
  const agent = mk(cfg.agentKey); const owner = mk(cfg.ownerKey);
  log(`agent ${cfg.agentAccountId} (${agent.address}) · owner ${owner.address}`);
  for (const [n, w] of [['agent', agent], ['owner', owner]]) { const b = await provider.getBalance(w.address); log(`${n} balance ${ethers.formatEther(b)} HBAR`); if (b === 0n) throw new Error(`${n} has no HBAR for gas: fund it from the Hedera portal faucet`); }

  const tokens = Object.fromEntries(Object.entries(cfg.tokens).map(([s, t]) => [s, { id: t.id, address: toEvm(t.id), decimals: t.decimals }]));
  const protocols = { router: toEvm(cfg.saucerswap.router), quoter: toEvm(cfg.saucerswap.quoter), pool: cfg.bonzo.lendingPool, oracle: cfg.bonzo.oracle };
  const stateFile = path.join(ROOT, 'deployments', 'hedera-testnet.json');
  const saved = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};

  // 1. The customer's vault (owner = owner key, agent = the agent's EVM address)
  let vaultAddress = cfg.vault || saved.vault;
  if (!vaultAddress) {
    const art = loadArtifact('AgapayMandateVault');
    const c = await new ethers.ContractFactory(art.abi, art.bytecode, owner).deploy(owner.address, agent.address, protocols.router, protocols.pool, protocols.oracle, { gasLimit: 4_000_000 });
    await c.waitForDeployment(); vaultAddress = c.target;
    log(`vault deployed ${vaultAddress}  ${cfg.explorer}/contract/${vaultAddress}`);
    const V = new ethers.Contract(vaultAddress, art.abi, owner);
    try { await (await V.associate(Object.values(tokens).map((t) => t.address), { gasLimit: 2_000_000 })).wait(); log('vault associated with USDC / WHBAR / SAUCE'); } catch (e) { log(`association: ${e.shortMessage || e.message} (associate manually if transfers to the vault fail)`); }
    const now = Math.floor(Date.now() / 1000);
    await (await V.setMandate(now + 30 * 86400, false, 100, 5000, ethers.parseUnits('1.6', 18), { gasLimit: 300_000 })).wait();
    const U = (x, d) => ethers.parseUnits(String(x), d);
    await (await V.setTokenLimits(tokens.USDC.address, true, U(50, 6), U(100, 6), U(150, 6), { gasLimit: 300_000 })).wait();
    await (await V.setTokenLimits(tokens.WHBAR.address, true, U(500, 8), U(1000, 8), U(1000, 8), { gasLimit: 300_000 })).wait();
    await (await V.setTokenLimits(tokens.SAUCE.address, true, U(1000, 6), U(2000, 6), U(2000, 6), { gasLimit: 300_000 })).wait();
    log('mandate v1 set: 30 days, borrowing off, slippage ≤ 1%, LTV ≤ 50%, HF ≥ 1.6; small testnet caps');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ ...saved, vault: vaultAddress, owner: owner.address, agent: agent.address, deployedAt: new Date().toISOString() }, null, 2));
  }

  // 2. HCS audit topics (decisions + economy), owned by the agent's account
  const hcs = await HederaHcs.create({ network: 'testnet', operatorId: cfg.agentAccountId, operatorKey: cfg.agentKey, topicId: cfg.topicId || saved.topicId, memo: 'Agapay agent decisions', explorer: cfg.explorer, log });
  const economyHcs = await HederaHcs.create({ network: 'testnet', operatorId: cfg.agentAccountId, operatorKey: cfg.agentKey, topicId: cfg.economyTopicId || saved.economyTopicId, memo: 'Agapay agent revenue and costs', explorer: cfg.explorer, log });
  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), topicId: hcs.topicId, economyTopicId: economyHcs.topicId }, null, 2));

  // The agent's account must be associated with USDC to receive x402 payments (preflight checks this).
  try {
    const sdk = await import('@hashgraph/sdk');
    const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(cfg.agentAccountId), sdk.PrivateKey.fromStringECDSA(cfg.agentKey.replace(/^0x/, '')));
    const r = await (await new sdk.TokenAssociateTransaction().setAccountId(cfg.agentAccountId).setTokenIds([cfg.tokens.USDC.id]).execute(client)).getReceipt(client);
    log(`agent account associated with USDC (${r.status})`);
  } catch (e) { log(/ALREADY_ASSOCIATED/.test(String(e.message)) ? 'agent account already associated with USDC' : `USDC association: ${e.message}`); }

  // 3. x402 on Hedera (agent sells and buys with its own account)
  let payments = null;
  try { payments = await AgentPayments.hedera({ caip2: cfg.caip2, facilitatorUrl: cfg.x402Facilitator, agentAccountId: cfg.agentAccountId, agentKey: cfg.agentKey, usdcTokenId: cfg.tokens.USDC.id, explorer: cfg.explorer, log }); }
  catch (e) { log(`x402 unavailable (${e.message}); the agent economy is disabled until the facilitator is reachable`); }

  const defi = new HederaDeFi({ provider, agentSigner: agent, ownerSigner: owner, vault: vaultAddress, tokens, protocols, feeTiers: cfg.saucerswap.feeTiers, simulated: false, explorer: cfg.explorer, network: 'hedera-testnet', log });
  let runtime; const identity = {};
  const srv = await startServer({
    port, mode: 'demo', log, env: { ...env, AGAPAY_DEMO: '1' },
    agent: async ({ getApp, exclusive, save }) => {
      runtime = new AgentRuntime({ getApp, exclusive, save, reviewer: process.env.ANTHROPIC_API_KEY ? reviewDecision : null, hcs, economyHcs, payments, dataProviderUrl: cfg.dataProviderUrl, riskAgentUrl: env.AGENT_RISK_AGENT_URL || null, log, cycleMs: Number(env.AGENT_CYCLE_MS || 5 * 60_000) });
      return { runtime, payments, hcs, economyHcs, identity, info: { network: 'hedera-testnet', simulated: false, vault: vaultAddress, agent: cfg.agentAccountId, payTo: cfg.agentAccountId, x402: payments?.network || null, hcsTopic: hcs.topicId, economyTopic: economyHcs.topicId, explorer: cfg.explorer } };
    },
  });
  const app = srv.app;
  let acc = app.state.accounts.find((a) => a.name === 'Hedera Treasury');
  if (!acc) acc = app.eng.createAccount({ ownerType: 'org', ownerId: app.state.organizations[0].id, name: 'Hedera Treasury', baseCurrency: 'USDC', assets: ['USDC', 'WHBAR', 'SAUCE'] });
  app.dispatchSystem('registerAgentAccount', { network: 'hedera-testnet', accountId: cfg.agentAccountId, evmAddress: agent.address, explorer: cfg.explorer, simulated: false, builderAccounts: String(env.AGENT_BUILDER_ACCOUNTS || '').split(',').map((x) => x.trim()).filter(Boolean).concat([owner.address]), providers: [...(cfg.dataProviderUrl ? [{ id: 'market-signal', name: 'External x402 data provider', url: cfg.dataProviderUrl, priceUsd: 0.01 }] : []), ...(env.AGENT_RISK_AGENT_URL ? [{ id: 'risk-sentinel', name: 'External risk agent (x402)', url: env.AGENT_RISK_AGENT_URL, priceUsd: 0.02 }] : [])] });
  // ERC-8004 identity on Hedera (registry deployed once and reused) + HCS-14 UAID published to HCS.
  try {
    let registry = env.AGENT_IDENTITY_REGISTRY || JSON.parse(fs.readFileSync(stateFile, 'utf8')).identityRegistry;
    if (!registry) {
      const art = loadArtifact('AgentIdentityRegistry');
      const c = await new ethers.ContractFactory(art.abi, art.bytecode, agent).deploy({ gasLimit: 3_000_000 }); await c.waitForDeployment(); registry = c.target;
      fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), identityRegistry: registry }, null, 2));
      log(`ERC-8004 identity registry deployed ${cfg.explorer}/contract/${registry}`);
    }
    const baseUrl = env.PUBLIC_BASE_URL || `http://localhost:${srv.port}`;
    const agentId = await registerAgentIdentity({ signer: agent, registry, agentURI: `${baseUrl}/.well-known/agent-registration.json`, log });
    Object.assign(identity, { baseUrl, network: 'hedera-testnet', caip2: cfg.caip2, payTo: cfg.agentAccountId, agentId: Number(agentId), registry, chainId: cfg.chainId, hcsTopic: hcs.topicId, economyTopic: economyHcs.topicId, simulated: false });
    identity.uaid = await computeUaid({ network: 'hedera-testnet', nativeId: `hedera:testnet:${cfg.agentAccountId}` });
    identity.anchor = await hcs.publish({ t: 'agapay.identity', v: 1, uaid: identity.uaid, erc8004: `eip155:${cfg.chainId}:${registry}:${agentId}`, payTo: cfg.agentAccountId });
    log(`agent identity: ${identity.uaid}`);
  } catch (e) { log(`identity registration skipped: ${e.message}`); }
  await runtime.attach(acc.id, defi, { owner: owner.address, agent: agent.address, protocols: { saucerswap: protocols.router, bonzo: protocols.pool, oracle: protocols.oracle } });
  log(`\nAgapay on Hedera testnet → http://localhost:${srv.port}\n  Vault      ${cfg.explorer}/contract/${vaultAddress}\n  Decisions  ${cfg.explorer}/topic/${hcs.topicId}\n  Economy    ${cfg.explorer}/topic/${economyHcs.topicId}\n  Agent      ${cfg.explorer}/account/${cfg.agentAccountId}\n  Sell:      GET http://localhost:${srv.port}/api/x402/services/treasury-health-report?target=0x…  (x402, USDC on Hedera)\n  Fund the vault with testnet USDC / WHBAR (send to ${vaultAddress}), then open the app → account “Hedera Treasury” → AI Agent → Activate.`);
  return { srv, runtime, defi, hcs, economyHcs, payments, accountId: acc.id };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startAgentTestnet({ port: Number(args.port || process.env.PORT || 3000) }).catch((e) => { console.error(`\n✗ ${e.message}`); process.exit(1); });
}
