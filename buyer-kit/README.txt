AGAPAY BUYER KIT: buy a $0.25 report over x402 on Hedera TESTNET (free, about 10 minutes)

You need: Node.js 20 or newer (https://nodejs.org). Nothing else.

1. Make a testnet account:  https://portal.hedera.com  -> create a TESTNET account, choose ECDSA.
   Note the Account ID (0.0.xxxxx) and the HEX private key (0x...). Use a throwaway key only.
2. Get free testnet USDC:  https://faucet.circle.com  -> Hedera Testnet -> paste your 0.0.xxxxx ID (not the 0x form) -> request USDC.
3. Open a terminal in this folder and run:   npm install
4. (Optional) Check your setup without paying:
      Windows PowerShell:  $env:BUYER_ACCOUNT_ID="0.0.xxxxx"; $env:BUYER_PRIVATE_KEY="0x..."; node buy.mjs --check
      macOS / Linux:       BUYER_ACCOUNT_ID=0.0.xxxxx BUYER_PRIVATE_KEY=0x... node buy.mjs --check
5. Buy (same command without --check):   node buy.mjs
6. It prints a HashScan link. Please send it back to the Agapay team. Thank you!

If the agent's address changed, the team will send you a new service-url.txt: replace the file and run again.
