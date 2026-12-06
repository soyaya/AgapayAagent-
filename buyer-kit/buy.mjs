// Buy one $0.25 treasury report from the Agapay agent over x402 on HEDERA TESTNET.
//   Windows PowerShell:  $env:BUYER_ACCOUNT_ID="0.0.123"; $env:BUYER_PRIVATE_KEY="0x..."; node buy.mjs
//   macOS / Linux:       BUYER_ACCOUNT_ID=0.0.123 BUYER_PRIVATE_KEY=0x... node buy.mjs
//   Optional:            node buy.mjs <service-url>      (default: the URL in service-url.txt)
//   Check setup only (pays nothing):  node buy.mjs --check
// Use a throwaway TESTNET key only. Never a key that holds real funds.
import fs from 'node:fs';
import { AgentPayments } from './lib/payments.js';

const args = process.argv.slice(2); const check = args.includes('--check'); const argUrl = args.find((a) => /^https?:\/\//.test(a));
const url = argUrl || fs.readFileSync(new URL('./service-url.txt', import.meta.url), 'utf8').trim();
const id = process.env.BUYER_ACCOUNT_ID; const key = process.env.BUYER_PRIVATE_KEY;
if (!id || !key) { console.error('Set BUYER_ACCOUNT_ID (0.0.xxxxx) and BUYER_PRIVATE_KEY (0x..., ECDSA testnet key). See README.txt.'); process.exit(1); }
if (!/^0\.0\.\d+$/.test(id)) { console.error('BUYER_ACCOUNT_ID must look like 0.0.1234567 (the Hedera format, not 0x...).'); process.exit(1); }

const pay = await AgentPayments.hedera({ caip2: 'hedera:testnet', facilitatorUrl: 'https://x402.org/facilitator', agentAccountId: id, agentKey: key, usdcTokenId: '0.0.429274', explorer: 'https://hashscan.io/testnet' });
if (check) {
  const r = await fetch(url);
  console.log(`Setup OK. The agent answered HTTP ${r.status} (402 = it is asking for payment, as expected). Nothing was paid.`);
  process.exit(r.status === 402 ? 0 : 2);
}
console.log(`Buying from ${url.split('?')[0]} as ${id} ...`);
const r = await pay.buy(url);
const out = r.body?.result?.receipt || r.receipt;
console.log(JSON.stringify({ status: r.status, receipt: out || null, score: r.body?.result?.score ?? null }, null, 2));
if (r.status === 200 && out?.transaction) console.log(`\nPAID. Please send this link back: https://hashscan.io/testnet/transaction/${out.transaction}`);
else console.log('\nNot paid. Common causes: no testnet USDC on this account yet (use faucet.circle.com), or the account ID/key do not match.');
