# Requirement coverage: Master Product & Engineering Specification v1.0

Legend: ✅ implemented and tested · 🟡 partial (see note) · ⛔ not done. "T:" names the test that proves it.

## Hackathon delivery (§137–140, §150)

| Requirement | Status | Where / proof |
|---|---|---|
| Agent decision-making | ✅ | Planner and control layer (`src/engine/treasury-agent.js`), optional Claude review (`server/llm.js`). T: `test/unit/treasury-agent.test.js`, `test/agent/acceptance.test.js` |
| Live protocol information | ✅ | SaucerSwap V2 QuoterV2, Bonzo `getReserveData` / aTokens / oracle (`server/hedera/defi.js`) |
| Successful DeFi action on Hedera | 🟡 | Runs end to end on the local stand-ins (same ABIs). Testnet runner ready (`npm run agent:testnet`). **Needs a run with network access to produce HashScan evidence.** |
| Spending and risk limits, mandate enforcement | ✅ | Off-chain §63 checks plus on-chain `AgapayMandateVault`. T: `mandate.test.cjs` (17), `mandate-exploits.test.cjs` |
| Unauthorised action rejected | ✅ | Control-layer rejection plus an on-chain revert, with the tx hash recorded. T: agent acceptance #11, agent UI e2e |
| HCS decision audit | ✅ | Every decision and execution anchored (SHA-256 of the full record). `server/hedera/hcs.js` |
| Agent identity (HCS-14 / ERC-8004) | ✅ | ERC-8004 Identity Registry entry owned by the agent (`AgentIdentityRegistry.sol`; on Sepolia the reference registry `0x8004A818…` takes the same calls). Registration file at `/.well-known/agent-registration.json`. HCS-14 UAID from the Hashgraph Online SDK, published to HCS. T: `identity.test.cjs`, agent acceptance (identity) |
| Multiple agents coordinating (extra points) | ✅ | Treasury agent pays an independent Risk Sentinel agent over x402 before risk-increasing moves; vetoes block execution; verdicts anchored to HCS. T: agent acceptance (committee) |
| Selective disclosure / proof of capacity (§18.3 ZK) | ✅ | Groth16 payment-capacity proofs sold over x402, consent-gated, anti-probing limits, bound to invoice. T: agent acceptance (capacity proofs) |
| x402 payment | ✅ | Official `@x402/*` SDK: Hedera exact scheme on testnet, EVM exact scheme locally. T: agent acceptance #12–13 |
| Agent-owned account, external customer payment, paid input, delivered service | ✅ / 🟡 | Implemented and verified locally. **Real external customers must be found by the team (OD-008).** Builder wallets are excluded automatically. |
| Verifiable revenue and expense ledger, HashScan evidence | ✅ / 🟡 | Economic ledger with tx ids, published to HCS. HashScan links appear when running on testnet. |
| Bloxchain governed agent (§139) | ⛔ | Not built (a separate chain-specific integration) |
| Public repo, architecture docs, 5-minute demo | ✅ | README.md, DEMO.md, this file, SECURITY_AUDIT.md |

## Product and financial rules

| Area | IDs | Status | Notes |
|---|---|---|---|
| Onboarding | ONB-001…008 | ✅ / 🟡 | Personal and business treasuries, the setup checklist and progress saving come from the earlier build. Activation requires an on-chain mandate (ONB-007). Wallet authorisation is required before execution (ONB-006). The agent treasury is attached by the runner script rather than created by an in-app wizard. |
| Balance classification | §21 | ✅ | Available, reserved, protected, deployed, debt and pending, all labelled in the UI |
| Eligible surplus with stored inputs | §22 | ✅ | `eligibleSurplus()` stores inputs, formula and timestamp |
| Double-entry ledger, verified posting, adjustments | §23 | ✅ | Ledger mirrors only verified executions. Yield is income, borrowing is a liability, interest is an expense. Reconciliation runs every sync. |
| Vault rules | VLT-001…010 | ✅ | Enforced in the contract. VLT-005 (no Bonzo collateral) and VLT-007 (no silent excess) are tested. |
| Vault-to-vault lending | §28 | ✅ | Earlier EVM build: `AgapayTreasury` consented loans, 80% limit |
| Obligations | OBL-001…010 | ✅ | Priorities, shortfalls, protected funds excluded, payment through the vault to approved beneficiaries, recurring instances (OBL-002), overdue alerts (monitoring agent) |
| Obligation lifecycle states | §31 | 🟡 | open / paid / overdue are tracked. Draft, funding-required and disputed are not modelled as separate states. |
| Treasury agent workflow, forecasting 7/30/60/90 | §33–36 | ✅ | `agentForecast()`, Treasury page |
| DeFi strategy: swap | §40 | ✅ | Quote, route over fee tiers, oracle deviation, slippage, simulation, execution, verification of the vault event |
| DeFi strategy: Bonzo | §41 | ✅ | Markets, supply, withdraw, borrow, repay, health factor and LTV monitoring, liquidation guardian |
| Dedicated DeFi allocation | §38 | 🟡 | Allocation is a percentage of eligible surplus (`defiAllocationBps`) plus per-token exposure caps. There is no separate fixed-amount mode. |
| Execution policy and stop conditions | §42–43 | ✅ | Full mandate-based execution. Stops on expiry, revocation, pause, stale data, inactive protocol, failed simulation, slippage, health factor and critical security alerts. |
| DeFi performance reporting | §44 | 🟡 | Realised yield and interest on the ledger; positions, health factor and LTV. No unrealised P&L time series. |
| Agent economy | §45–54 | ✅ | Services, verified payments, delivery after settlement, purchases with approval and budget checks, network fees, separation from customer funds, allocation order, adaptive pricing |
| MPP adapter | §52 | ✅ | `server/hedera/mpp.js` uses the official `mppx` SDK, EVM charge with EIP-3009 settlement, at `/api/mpp/services/:id`. Hedera HTS USDC lacks EIP-3009, so on Hedera the agent sells over x402. T: agent acceptance #12b |
| Orchestrator, triggers, lifecycle, decision record | §55–59 | ✅ | Schedule, user and event triggers (sync on tick). The §59 fields are all stored. |
| AI vs deterministic split | §60 | ✅ | The model only interprets and chooses; all maths and authorisation is deterministic |
| Agent memory | §61 | ✅ | Working, episodic, semantic and procedural memory with provenance, expiry, correction and deletion; never authoritative |
| Financial Control Layer | §62–63 | ✅ | 14 named checks recorded per candidate (ownership through parameters) |
| Mandate structure and versioning | §64–65 | ✅ / 🟡 | Versioned on-chain; old versions kept; stale versions refused; agents can't change mandates. Approved counterparties are on-chain. Network and protocol are fixed per vault. No monthly limit. |
| Emergency suspension | §66 | ✅ | On-chain pause. Monitoring and reconciliation continue; repayment is still allowed. |
| Transaction engine | TXN-001…012, §70 | ✅ | Unique ids, idempotent recording, simulation before submit, unknown results reconciled before retry, failures visible as exceptions |
| UI areas and states | §71–79 | ✅ / 🟡 | Six areas, explicit financial status language, simulated banner. Loading, empty and error states exist; there are no dedicated WebSocket live updates (polling). |
| API | §80–90 | 🟡 | A REST surface exists (`/api/agent/*`, `/api/x402/*`, `/api/economy`, `/api/hcs`) but is not versioned under `/api/v1`, and the error format lacks `retryable` and `requestId`. |
| Database | §91–95 | ✅ / 🟡 | Versioned up/down SQL migrations (`server/db/migrations`). The relational §92 tables are projected in the same transaction as every save. Money is NUMERIC(38,0) base units. Unique transaction ids and per-account idempotency, indexed hashes and foreign keys. **Ledger immutability and per-journal balance are enforced by triggers.** No Redis/BullMQ (single-process writer). T: `postgres.test.js` (6) |
| Stack | §97 | 🟡 | Modular monolith in plain Node and vanilla JS instead of NestJS/Next.js (the engine has no I/O and ports directly) |
| Security | §115–119 | ✅ / 🟡 | See SECURITY_AUDIT.md. Owner-key custody in the testnet runner is a demo convenience. |
| Testing | §128–130 | ✅ | §129 rule tests and §130 acceptance workflow, automated |
| Notifications | §121 | ✅ | In-app plus a signed webhook to an external gateway |

## Final product rules

| # | Rule | Enforced by |
|---|---|---|
| 1–3 | Owner controls; agent within mandate; agent can't change it | Contract `onlyOwner` / `onlyAgent`, engine `AGENT_CANNOT_CHANGE_AUTHORITY` |
| 4 | Independent validation of every action | §63 layer plus the vault contract |
| 5–6 | Protected funds untouchable and never Bonzo collateral | `freeBalance()` excludes protected funds in every agent path |
| 7 | Internal vault lending is separate from protocol lending | `AgapayTreasury` vs Bonzo adapter |
| 8 | Available liquidity excludes protected and committed funds | `eligibleSurplus()` |
| 9 | Borrowed funds are liabilities | Ledger code `defi_debt` (liability); T: unit test |
| 10 | Idempotent, auditable transactions | Decision ids, HCS anchors, idempotent `recordExecution` |
| 11 | Settlement verified before the ledger | The vault event must be present in the receipt |
| 12 | Memory is never authoritative | `memory.js` |
| 13 | Failed transactions don't disappear | Exceptions plus the decision record |
| 14 | Suspension doesn't bypass restrictions | Pause blocks new actions only |
| 15 | Agent books separate from customer funds | `economy.js`: customer vault payers are refused as revenue |

## Open decisions register (§AA), proposed defaults

| ID | Decision | Proposed default in this build |
|---|---|---|
| OD-001 | Signing architecture | A customer-owned **AgapayMandateVault** contract. The agent EOA can only call its bounded functions. |
| OD-002 | Hedera account | ECDSA accounts (EVM alias) for the agent and owner; HCS via `@hashgraph/sdk` |
| OD-003 | Testnet assets | USDC 0.0.429274, WHBAR 0.0.15058, SAUCE 0.0.1183558 |
| OD-004 | SaucerSwap adapter | V2 QuoterV2 0.0.1390002 and SwapRouter 0.0.1414040 (testnet) through the JSON-RPC relay |
| OD-005 | Bonzo adapter | Aave v2 `LendingPool` interface; **testnet address to be verified** |
| OD-006/007 | Data provider, payment rail | x402 (Hedera exact scheme); x402.org facilitator on testnet |
| OD-008 | External customer | **Open: the team must secure genuine paying counterparties** |
| OD-009–012 | Thresholds | Slippage 1%, LTV 50%, health factor ≥ 1.6 (warning +0.3), reserve $100, data max age 300 s |
| OD-013 | HCS anchoring | Every decision and execution; economic ledger in batches of 25 |
| OD-018 | Pricing | $0.25 report, $0.10 scan, adaptive ×0.8 to ×1.5 by runway |
