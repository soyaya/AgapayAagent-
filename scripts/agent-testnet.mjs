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
//   [AGENT_BIND_HOST=0.0.0.0]                 default is 127.0.0.1: demo mode trusts X-User-Id and the server holds the owner key,
//                                            so do NOT expose it publicly; tunnel/proxy only /api/x402, /api/mpp and /.well-known
//   [AGENT_STARTING_USD=1]                    USDC you funded the agent account with (bookkeeping; default 0 = no purchases)
//   [AGENT_RESERVE_USD=2] [AGENT_MIN_TICKET_USD=5]  scale the policy to small testnet funds (defaults: reserve $100, min ticket $25)
//   [AGENT_TESTNET_PRICE_FEED=1]               Bonzo's testnet oracle reverts, so deploy an owner-set price feed (derived from the SaucerSwap pool) and a vault that uses it. NOT an independent oracle: disclose it.
//   [AGENT_FEED_REFRESH_MS=60000]              how often the testnet feed re-reads the pool (the pool drifts; a stale feed makes swaps fail the 1% oracle window)
//   [AGENT_PUBLIC_PORT=8080]                  start the public gateway: forwards ONLY x402/MPP/identity/economy routes. Expose THIS port, never the app port.
//   node scripts/agent-testnet.mjs [--port 3000]
//
// Never use keys that hold real funds. Mainnet is refused by this script.
// A flaky Hedera relay (e.g. 504 from the mirror node) must never take the live agent down: log it and keep serving.
process.on('unhandledRejection', (e) => console.error('[agent-testnet] unhandled rejection (ignored, still running):', e?.shortMessage || e?.message || e));
process.on('uncaughtException', (e) => console.error('[agent-testnet] uncaught exception (ignored, still running):', e?.shortMessage || e?.message || e));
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
import { startPublicGateway } from '../server/public-gateway.js';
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

  // Bonzo's testnet oracle reverts for USDC / WHBAR / SAUCE, so no vault pointed at it can swap. AGENT_TESTNET_PRICE_FEED=1
  // deploys a owner-set stand-in feed (TestnetPriceFeed). On testnet the swap-slippage oracle check is then NOT independent:
  // WHBAR / SAUCE prices are derived from the SaucerSwap testnet pool itself. Disclose this wherever you show the demo.
  const usePriceFeed = env.AGENT_TESTNET_PRICE_FEED === '1';
  let feed = null; let feedAddress = saved.priceFeed || null;
  if (usePriceFeed) {
    const fart = loadArtifact('TestnetPriceFeed');
    if (!feedAddress) {
      const fc = await new ethers.ContractFactory(fart.abi, fart.bytecode, owner).deploy(owner.address, { gasLimit: 1_500_000 }); await fc.waitForDeployment(); feedAddress = fc.target;
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ ...saved, priceFeed: feedAddress }, null, 2)); saved.priceFeed = feedAddress;
      log(`testnet price feed deployed ${cfg.explorer}/contract/${feedAddress}`);
    }
    feed = new ethers.Contract(feedAddress, fart.abi, owner); protocols.oracle = feedAddress;
  }
  // 1. The customer's vault (owner = owner key, agent = the agent's EVM address). A saved vault is reused only if it was built with the same oracle.
  const oracleMatches = !saved.vault || (saved.vaultOracle || cfg.bonzo.oracle).toLowerCase() === protocols.oracle.toLowerCase();
  let vaultAddress = cfg.vault || (oracleMatches ? saved.vault : null);
  if (saved.vault && !oracleMatches && !cfg.vault) log(`saved vault ${saved.vault} uses a different oracle; deploying a new vault`);
  if (!vaultAddress) {
    const art = loadArtifact('AgapayMandateVault');
    const c = await new ethers.ContractFactory(art.abi, art.bytecode, owner).deploy(owner.address, agent.address, protocols.router, protocols.pool, protocols.oracle, { gasLimit: 4_000_000 });
    await c.waitForDeployment(); vaultAddress = c.target;
    log(`vault deployed ${vaultAddress}  ${cfg.explorer}/contract/${vaultAddress}`);
    const V = new ethers.Contract(vaultAddress, art.abi, owner);
    // One token per transaction with a generous limit: three in one call ran out of gas at 2M (AssociationFailed(-1)).
    for (const [sym, t] of Object.entries(tokens)) { try { await (await V.associate([t.address], { gasLimit: 3_000_000 })).wait(); log(`vault associated with ${sym}`); } catch (e) { log(`association ${sym}: ${e.shortMessage || e.message} (associate manually if transfers to the vault fail)`); } }
    const now = Math.floor(Date.now() / 1000);
    await (await V.setMandate(now + 30 * 86400, false, 100, 5000, ethers.parseUnits('1.6', 18), { gasLimit: 300_000 })).wait();
    const U = (x, d) => ethers.parseUnits(String(x), d);
    await (await V.setTokenLimits(tokens.USDC.address, true, U(50, 6), U(100, 6), U(150, 6), { gasLimit: 300_000 })).wait();
    await (await V.setTokenLimits(tokens.WHBAR.address, true, U(500, 8), U(1000, 8), U(1000, 8), { gasLimit: 300_000 })).wait();
    await (await V.setTokenLimits(tokens.SAUCE.address, true, U(1000, 6), U(2000, 6), U(2000, 6), { gasLimit: 300_000 })).wait();
    log('mandate v1 set: 30 days, borrowing off, slippage ≤ 1%, LTV ≤ 50%, HF ≥ 1.6; small testnet caps');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ ...saved, vault: vaultAddress, vaultOracle: protocols.oracle, previousVault: saved.vault && saved.vault !== vaultAddress ? saved.vault : saved.previousVault, owner: owner.address, agent: agent.address, deployedAt: new Date().toISOString() }, null, 2));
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

  async function refreshFeed() {
    if (!feed) return;
    const fee = (f) => ethers.zeroPadValue(ethers.toBeHex(f), 3);
    const quoter = new ethers.Contract(protocols.quoter, ['function quoteExactInput(bytes,uint256) returns (uint256,uint160[],uint32[],uint256)'], provider);
    const U = tokens.USDC.address; const W = tokens.WHBAR.address; const S = tokens.SAUCE.address;
    const out = async (path, amt) => Number((await quoter.quoteExactInput.staticCall(ethers.concat(path), amt))[0]);
    const whbarPerUsdc = (await out([U, fee(1500), W], 1_000_000n)) / 1e8;     // WHBAR (8 dec) received for 1 USDC
    const priceWhbar = 1 / whbarPerUsdc;                                         // USD per WHBAR, from the pool itself
    const whbarPerSauce = (await out([S, fee(3000), W], 1_000_000n)) / 1e8;
    const set = async (asset, usd) => (await feed.setAssetPrice(asset, BigInt(Math.round(usd * 1e8)), { gasLimit: 200_000 })).wait();
    await set(U, 1); await set(W, priceWhbar); await set(S, whbarPerSauce * priceWhbar);
    log(`price feed set from the SaucerSwap testnet pool: USDC $1, WHBAR $${priceWhbar.toFixed(5)}, SAUCE $${(whbarPerSauce * priceWhbar).toFixed(5)}`);
  }
  try { await refreshFeed(); } catch (e) { log(`price feed refresh failed: ${e.message}`); }
  if (feed) setInterval(() => refreshFeed().catch((e) => log(`price feed refresh failed: ${e.message}`)), Number(env.AGENT_FEED_REFRESH_MS || 60_000)).unref();
  const defi = new HederaDeFi({ provider, agentSigner: agent, ownerSigner: owner, vault: vaultAddress, tokens, protocols, feeTiers: cfg.saucerswap.feeTiers, simulated: false, explorer: cfg.explorer, network: 'hedera-testnet', log });
  let runtime; const identity = {};
  const srv = await startServer({
    port, host: env.AGENT_BIND_HOST || '127.0.0.1', mode: 'demo', log, env: { ...env, AGAPAY_DEMO: '1' },
    agent: async ({ getApp, exclusive, save }) => {
      runtime = new AgentRuntime({ getApp, exclusive, save, reviewer: process.env.ANTHROPIC_API_KEY ? reviewDecision : null, hcs, economyHcs, payments, dataProviderUrl: cfg.dataProviderUrl, riskAgentUrl: env.AGENT_RISK_AGENT_URL || null, log, cycleMs: Number(env.AGENT_CYCLE_MS || 5 * 60_000) });
      return { runtime, payments, hcs, economyHcs, identity, info: { network: 'hedera-testnet', simulated: false, vault: vaultAddress, agent: cfg.agentAccountId, payTo: cfg.agentAccountId, x402: payments?.network || null, hcsTopic: hcs.topicId, economyTopic: economyHcs.topicId, explorer: cfg.explorer } };
    },
  });
  const app = srv.app;
  let gateway = null;
  if (env.AGENT_PUBLIC_PORT) gateway = await startPublicGateway({ upstream: `http://127.0.0.1:${srv.port}`, port: Number(env.AGENT_PUBLIC_PORT), log });
  if (!env.AGENT_RISK_AGENT_URL) log('WARNING: AGENT_RISK_AGENT_URL is not set, so the committee verdict is "unavailable" and supply/swap/borrow will not execute. Set it to a Risk Sentinel endpoint.');
  let acc = app.state.accounts.find((a) => a.name === 'Hedera Treasury');
  if (!acc) acc = app.eng.createAccount({ ownerType: 'org', ownerId: app.state.organizations[0].id, name: 'Hedera Treasury', baseCurrency: 'USDC', assets: ['USDC', 'WHBAR', 'SAUCE'] });
  app.dispatchSystem('registerAgentAccount', { network: 'hedera-testnet', accountId: cfg.agentAccountId, evmAddress: agent.address, explorer: cfg.explorer, simulated: false, builderAccounts: String(env.AGENT_BUILDER_ACCOUNTS || '').split(',').map((x) => x.trim()).filter(Boolean).concat([owner.address]), providers: [...(cfg.dataProviderUrl ? [{ id: 'market-signal', name: 'External x402 data provider', url: cfg.dataProviderUrl, priceUsd: 0.01 }] : []), ...(env.AGENT_RISK_AGENT_URL ? [{ id: 'risk-sentinel', name: 'External risk agent (x402)', url: env.AGENT_RISK_AGENT_URL, priceUsd: 0.02 }] : [])] });
  // Bookkeeping only: set it to what you actually funded the agent account with. Unset = $0, so the agent buys nothing.
  if (env.AGENT_STARTING_USD) app.state.economy.startingUsd = Number(env.AGENT_STARTING_USD); // env wins over a value saved in the store
  if (!app.state.economy.startingUsd) log('WARNING: AGENT_STARTING_USD is not set, so the agent has a $0 budget and will not buy data or risk reviews. Set it to the USDC you funded the agent account with.');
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
  // The default policy (reserve $100, min ticket $25) is sized for real treasuries; scale it to the testnet funds.
  { const pol = app.eng.agentTreasury(acc.id).policy; const over = {};
    if (env.AGENT_RESERVE_USD !== undefined) over.reserveUsd = Number(env.AGENT_RESERVE_USD);
    if (env.AGENT_MIN_TICKET_USD !== undefined) over.minTicketUsd = Number(env.AGENT_MIN_TICKET_USD);
    if (Object.keys(over).length) { Object.assign(pol, over); log(`policy overrides: ${JSON.stringify(over)}`); } }
  log(`\nAgapay on Hedera testnet → http://localhost:${srv.port}\n  Vault      ${cfg.explorer}/contract/${vaultAddress}\n  Decisions  ${cfg.explorer}/topic/${hcs.topicId}\n  Economy    ${cfg.explorer}/topic/${economyHcs.topicId}\n  Agent      ${cfg.explorer}/account/${cfg.agentAccountId}\n  Sell:      GET http://localhost:${srv.port}/api/x402/services/treasury-health-report?target=0x…  (x402, USDC on Hedera)\n  Fund the vault with testnet USDC / WHBAR (send to ${vaultAddress}), then open the app → account “Hedera Treasury” → AI Agent → Activate.`);
  return { srv, gateway, runtime, defi, hcs, economyHcs, payments, accountId: acc.id };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startAgentTestnet({ port: Number(args.port || process.env.PORT || 3000) }).catch((e) => { console.error(`\n✗ ${e.message}`); process.exit(1); });
}
