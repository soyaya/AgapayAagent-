# Five-minute demo (master spec §140)

Run `npm run agent:testnet` for real HashScan evidence, or `npm run agent:local` for the simulated rehearsal. Open the app and choose the account **Hedera Treasury**. In the simulation the yellow **Simulated** banner is visible on every screen, as §140 requires ("distinguish real transactions from simulations").

Before recording:
- **Testnet:** fund the vault with a little testnet USDC and WHBAR, and fund the agent account with HBAR for gas plus about $1 of USDC for data purchases.
- **Economy:** ask one or two *other* people or teams to buy a report so the revenue is external. Builder wallets don't count.

| Time | Show | Say |
|---|---|---|
| **0:00–0:40** Agent and treasury | **Dashboard**: total value, available, protected and deployed, each labelled. Then **AI Agent**: vault, agent key, owner. | "Businesses tell Agapay what money must do: pay suppliers, keep payroll locked. The agent runs the treasury inside a mandate the owner signed **on-chain**. The agent's key can only call five functions on this vault." |
| **0:40–1:30** Live data and position | **Opportunities**: Bonzo APY, borrow APR and liquidity; SaucerSwap QuoterV2 quotes with deviation from the oracle. **Treasury**: eligible surplus formula, 30/90-day forecast, obligations. | "It reads Bonzo and SaucerSwap live. Before it touches DeFi it reserves every obligation due in 30 days and the operating reserve. Payroll in the vault is excluded completely. Only true surplus is deployable." |
| **1:30–2:20** Decision and mandate validation | **AI Agent → Run review now**, then open the decision. Show the candidates and the 14 control checks, the paid data source (x402 risk signal), the AI review rationale, and mandate v1. | "Deterministic code computes balances, limits and risk. The model only chooses among options that already passed every check, and it explains why. This decision used a market signal the agent **paid for itself** over x402." |
| **2:20–3:10** DeFi execution and verification | Same decision: **confirmed on-chain**, then the tx link on HashScan, then **HCS #n**, then the topic on HashScan. **Opportunities → Positions** now shows the Bonzo supply; the ledger is balanced. | "It simulated, submitted, confirmed and verified the vault's own event. Only then did it post to the double-entry ledger. The decision's SHA-256 is on HCS, so anyone can audit it." |
| **3:10–4:00** Unauthorised action rejected | **Ask the agent to act**: supply 50,000 USDC and tick "submit on-chain anyway". Then chat: "Can you put the payroll vault into Bonzo?" Optionally **Emergency suspend**, then run: *stopped*. | "The control layer refuses it, naming each failed check. Pushed on-chain anyway, the **vault contract reverts it** with `ExceedsPerTx`; here's the failed transaction on HashScan. Protected funds can never become collateral: that's enforced in the contract, not in a prompt." |
| **4:00–5:00** Revenue, paid input, economic ledger | **Activity & Reports**: services, a customer payment (x402), the data purchase, network fees, net earnings, runway and pricing mode, ledger entries with tx links and HCS anchors. | "The agent is a business. It sells treasury reports over x402 from its own Hedera account, pays for its data and gas, adapts its prices to its runway, and publishes its books to HCS. Customer funds are never counted as revenue, and our own wallets don't count either." |

Fallback lines if something is slow on testnet:
- **No idle surplus or inactive Bonzo market:** "The agent chose *no action*: obligations come first, and it won't deploy into an illiquid market." Then show the recorded *no_action* decision on HCS.
- **Relay timeout:** "An unknown result is reconciled before any retry; we never assume failure from a timeout (§70)." Then show the exception raised.
