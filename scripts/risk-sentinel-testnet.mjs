#!/usr/bin/env node
// Independent Risk Sentinel for Hedera testnet: the treasury agent pays it over x402 (USDC on Hedera) for a second
// opinion before supply / swap / borrow. It needs its OWN Hedera ECDSA account to receive the payment; for a stronger
// "agents paying agents" story use an account that is not the agent's or the owner's.
//
//   SENTINEL_ACCOUNT_ID=0.0.x   SENTINEL_PRIVATE_KEY=0x…   (ECDSA, test-only)
//   [SENTINEL_PORT=3300]  [SENTINEL_PRICE_USDC=0.02]
//   node scripts/risk-sentinel-testnet.mjs      then run the agent with AGENT_RISK_AGENT_URL=http://127.0.0.1:3300
import { hederaConfig } from '../server/hedera/config.js';
import { AgentPayments } from '../server/hedera/payments.js';
import { startRiskAgent } from '../server/providers/risk-agent.js';

const env = process.env; const log = (...a) => console.log('[risk-sentinel]', ...a);
const cfg = hederaConfig({ ...env, HEDERA_NETWORK: 'testnet', HEDERA_AGENT_ACCOUNT_ID: env.SENTINEL_ACCOUNT_ID, HEDERA_AGENT_PRIVATE_KEY: env.SENTINEL_PRIVATE_KEY });
if (cfg.name !== 'testnet') throw new Error('testnet only');
if (!cfg.agentAccountId || !cfg.agentKey) { console.error('✗ Set SENTINEL_ACCOUNT_ID and SENTINEL_PRIVATE_KEY'); process.exit(1); }
try {
  const sdk = await import('@hashgraph/sdk');
  const client = sdk.Client.forTestnet().setOperator(sdk.AccountId.fromString(cfg.agentAccountId), sdk.PrivateKey.fromStringECDSA(cfg.agentKey.replace(/^0x/, '')));
  const r = await (await new sdk.TokenAssociateTransaction().setAccountId(cfg.agentAccountId).setTokenIds([cfg.tokens.USDC.id]).execute(client)).getReceipt(client);
  log(`account associated with USDC (${r.status})`);
} catch (e) { log(/ALREADY_ASSOCIATED/.test(String(e.message)) ? 'account already associated with USDC' : `USDC association: ${e.message}`); }
const payments = await AgentPayments.hedera({ caip2: cfg.caip2, facilitatorUrl: cfg.x402Facilitator, agentAccountId: cfg.agentAccountId, agentKey: cfg.agentKey, usdcTokenId: cfg.tokens.USDC.id, explorer: cfg.explorer, log });
const price = Math.round(Number(env.SENTINEL_PRICE_USDC || 0.02) * 1e6);
const s = await startRiskAgent({ port: Number(env.SENTINEL_PORT || 3300), payments, priceUsdUnits: price });
log(`Risk Sentinel on ${s.url} · payee ${cfg.agentAccountId} · ${price / 1e6} USDC per review\n  Run the agent with AGENT_RISK_AGENT_URL=${s.url}`);
