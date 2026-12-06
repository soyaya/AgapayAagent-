# Judging map: Agapay on Hedera

Targets: **Hedera: Smartest DeFi Agent** and **Hedera: Most Profitable Agent** (ETHGlobal Agentic Markets).
Criteria below are inferred from those two prize descriptions, not from an official rubric. Each row says what we show, where to verify it, and what we do **not** claim.

| What judges look for | What we show | Verify it | Not claimed |
|---|---|---|---|
| **Smart DeFi decisions** | A planner that only swaps to cover an obligation shortfall due within 7 days, probes quotes at exact size, re-quotes right before submit, then simulates, submits, confirms and verifies the vault's own event | Autonomous swap `0x82a2be19…421d` (1.13 USDC → WHBAR to cover a 28.58 WHBAR shortfall), then obligation payment `0x166f9192…5bbf` | Yield. Bonzo's testnet pool is permissioned (`CALLER_NOT_AUTHORIZED`), so supply is not demonstrated live |
| **Safety / guardrails** | An on-chain mandate vault: per-tx and daily caps, oracle-bounded slippage, approved counterparties, protected funds, owner exit. The agent key can only call a few functions | A forced oversize swap that the **vault contract** reverted with `ExceedsPerTx`: `0x332533d3…efa3`. The risk committee vetoed a 20 WHBAR Bonzo supply as illiquid | The testnet price feed is **derived from the SaucerSwap pool itself**, so it is not an independent oracle. Mainnet needs a real oracle |
| **Agent-to-agent commerce (x402)** | The agent pays a second agent (Risk Sentinel) $0.02 per review, and sells a $0.25 treasury report to anyone | 6+ review payments; purchases on HashScan, e.g. `0.0.9185802@1796494726.942893861` | MPP is EVM-only and does not show on HashScan |
| **Profitability** | Public books at `/api/economy`: revenue, expenses, net, with builder accounts excluded from external revenue | `GET <public-url>/api/economy` | **Net is negative today.** External revenue is $0 until outside buyers purchase. Builder purchases are shown as builder revenue |
| **Verifiability / audit trail** | Every decision hashed and anchored on HCS (decisions topic `0.0.11747565`, economy topic `0.0.11747567`); double-entry ledger that balances; reconciliation lines matched to the chain | The Activity page; HashScan topics | Gas in the ledger is an estimate |
| **Identity** | ERC-8004 registration file, HCS-14 UAID, `x402Support` | `GET <public-url>/.well-known/agent-registration.json` | Each restart registers a fresh ERC-8004 id (duplicates exist) |
| **Roles and access control** | Owner, finance, procurement, accountant with different permissions; sad paths return 403/422, never 500 | `node scripts/testnet-e2e.mjs` (36 checks, all pass) | Demo mode trusts a user header: it must never be exposed. Only the allowlisted gateway is public |
| **Real usage by others** | A `BUY.md` any outsider can follow in 10 minutes | `BUY.md` | Outside buyers: **none yet** |
| **Continuity (what existed before)** | The NGN business product (Okafor Distribution, simulated, Paycrest off-ramp) existed before. New for this event: mandate vault, agent runtime and planner, SaucerSwap/Bonzo adapters, HCS, x402, ERC-8004, risk committee, economy ledger, public gateway | README "Honest status" | The NGN accounts are simulated and are not linked to the Hedera vault |
| **Tests** | 251 unit/integration, 19 acceptance, 33 agent, 12 ZK, 63 contract, 8 browser, 36 live end-to-end | `npm test`, `npm run test:agent`, `npm run contracts:test` | The bare `hardhat test` fails with a chai-matchers error we did not root-cause |

## How the pieces connect

`BUY.md` (outside buyer) → **public gateway** (allowlisted routes only, via Cloudflare tunnel) → **x402 402/pay/deliver** → **economy ledger** (builder vs external) → **public books** and **HCS economy topic**.
Owner flow: **Ada** signs the mandate → agent decides (planner → paid risk committee → HCS) → **vault contract** enforces → HashScan proof.
