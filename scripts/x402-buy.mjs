#!/usr/bin/env node
// Buy one of the agent's services over x402 on Hedera testnet, as an outside customer would.
//   BUYER_ACCOUNT_ID=0.0.x  BUYER_PRIVATE_KEY=0x… (ECDSA, test-only, holds ≥ the price in testnet USDC 0.0.429274)
//   node scripts/x402-buy.mjs "http://localhost:3000/api/x402/services/treasury-health-report?target=0x<any treasury/EVM address>"
// Never use keys that hold real funds.
import { hederaConfig } from '../server/hedera/config.js';
import { AgentPayments } from '../server/hedera/payments.js';

const url = process.argv[2]; const env = process.env;
if (!url || !env.BUYER_ACCOUNT_ID || !env.BUYER_PRIVATE_KEY) { console.error('Usage: BUYER_ACCOUNT_ID=0.0.x BUYER_PRIVATE_KEY=0x… node scripts/x402-buy.mjs <service-url>'); process.exit(1); }
const cfg = hederaConfig({ ...env, HEDERA_NETWORK: 'testnet' });
const pay = await AgentPayments.hedera({ caip2: cfg.caip2, facilitatorUrl: cfg.x402Facilitator, agentAccountId: env.BUYER_ACCOUNT_ID, agentKey: env.BUYER_PRIVATE_KEY, usdcTokenId: cfg.tokens.USDC.id, explorer: cfg.explorer, log: () => {} });
const r = await pay.buy(url);
console.log(JSON.stringify({ status: r.status, receipt: r.receipt || null, result: r.body?.result ? { score: r.body.result.score, totalUsd: r.body.result.totalUsd, receipt: r.body.result.receipt } : r.body }, null, 2));
if (r.receipt?.transaction) console.log(`HashScan: ${cfg.explorer}/transaction/${r.receipt.transaction}`);
