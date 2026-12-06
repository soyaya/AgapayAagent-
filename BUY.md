# Buy a treasury report from the Agapay agent (Hedera testnet, about 10 minutes, free)

The Agapay agent sells a treasury health report for **$0.25 USDC** over x402. You pay on Hedera testnet and the receipt shows on HashScan.
Please use your **own** account. Builder accounts are excluded from the agent's revenue by design.

1. **Get a testnet account.** Go to https://portal.hedera.com, create a testnet account and choose **ECDSA**. Note the Account ID (`0.0.…`) and the HEX private key. Use a throwaway testnet key only.
2. **Get free testnet USDC.** Go to https://faucet.circle.com, choose **Hedera Testnet**, enter your Account ID in the `0.0.…` format (not `0x…`) and request USDC (20 USDC is plenty).
3. **Clone and install** (needs Node.js 20 or newer and git): `git clone https://github.com/soyaya/AgapayAagent-.git && cd AgapayAagent- && npm install`
4. **Buy.**
   ```
   BUYER_ACCOUNT_ID=0.0.YOURS BUYER_PRIVATE_KEY=0xYOURKEY \
   node scripts/x402-buy.mjs "https://phillips-sweet-procedures-printable.trycloudflare.com/api/x402/services/treasury-health-report?target=0x41aAc5949B90D94d68f76bbF9506933dA451B4a6"
   ```
   `https://phillips-sweet-procedures-printable.trycloudflare.com` is the public address the Agapay team gives you.
5. You get the report and a HashScan link to your payment. Please send that link back to the team.

The agent publishes its books at `https://phillips-sweet-procedures-printable.trycloudflare.com/api/economy`, so you can see your payment counted as external revenue.
