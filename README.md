# Agapay — Autonomous Treasury Agent on Hedera

> **Tell Agapay what your money needs to achieve. Your agent manages it within your rules.**
> The agent has autonomy over execution; the owner keeps authority over objectives, permissions and boundaries.

Agapay is an autonomous treasury agent for businesses and individuals. You record what your money must do: pay suppliers on Friday, keep December payroll locked, hold a reserve. The agent then works within those rules:
- It monitors your Hedera treasury and forecasts liquidity for 7, 30, 60 and 90 days.
- It works out how much surplus is truly free.
- It evaluates **SaucerSwap** and **Bonzo Finance**, and acts: swaps, supplies, withdraws, borrows and repays, and pays obligations. Every action goes through a smart contract that enforces the owner's mandate on-chain.

Every decision, executed or rejected, is anchored to the **Hedera Consensus Service**. The agent also runs its own business. From its own Hedera account it sells treasury intelligence over **x402**, buys the market data it needs, pays its own network fees, and publishes its revenue and cost ledger to HCS.

**Hackathon tracks:** Hedera *Smartest DeFi Agent* (primary) and *Most Profitable Agent* (secondary). See [DEMO.md](DEMO.md) for the 5-minute walkthrough and [SPEC_COVERAGE.md](SPEC_COVERAGE.md) for requirement traceability.

---

## What makes the agent smart (and safe)

| | |
|---|---|
| **Treasury-aware DeFi.** | Decisions start from obligations, not yields. The agent reserves every obligation due within the horizon and keeps an operating reserve. It never touches protected vault funds. Only the remainder, the *eligible operating surplus* (§22), is ever deployed. |
| **Cheapest way to cover a shortfall.** | If an obligation is short within 7 days, it costs each option and picks the cheapest. It can withdraw from Bonzo (forgone yield), swap surplus on SaucerSwap (fee plus price impact against the oracle), or borrow on Bonzo (APR × days, only if the mandate allows it and the health factor stays above the floor). |
| **Liquidation guardian.** | When the health factor nears the mandate's floor, the agent only de-risks: it repays or unwinds before anything else. |
| **Yield with exits.** | It supplies only above a minimum APY, inside per-transaction, daily and exposure caps. The market must hold at least 3× the ticket in idle liquidity so the money can come back. |
| **Pays for its own information.** | Before deciding, it buys a market-risk signal over x402 within a budget set by the owner. In stressed markets it halves its DeFi allocation. |
| **AI reviews, deterministic code decides limits.** | Claude (optional) picks among options that **already passed every control**, or decides to wait, and explains why. It cannot invent actions, change amounts or bypass a check (§60). Balances, interest, LTV, health factor, slippage and authorisation are all deterministic code. |
| **Two independent walls.** | The off-chain Financial Control Layer runs the 15-step §63 sequence. Then the on-chain **AgapayMandateVault** enforces the critical rules again: mandate version and expiry, approved tokens and protocols, per-transaction and daily caps, oracle-bounded slippage, health-factor floor, LTV ceiling, emergency pause, and protected funds that can never become collateral. A refused action can be pushed on-chain to *prove* the contract refuses it (a reverted transaction on HashScan). |

## Two things nobody else has

**1. Private payment-capacity proofs (zero-knowledge, sold over x402).** A supplier asks: "can this business pay my 6,000 USDC invoice?"
- The owner grants that supplier consent, capped at a maximum amount, an expiry and 3 attempts.
- The supplier pays the agent $0.50 over x402.
- The agent builds a snapshot of every treasury's verified coverable amount (free + deployed − debt − *other* obligations), anchors its root to HCS, and issues a Groth16 proof that `coverable ≥ 6,000`.
- The proof is bound to the grant, amount and invoice reference, so it can't be replayed for another counterparty.

The supplier learns one bit, never the balance. Impossible requests are refused *before* payment. Every attempt counts toward the limit, so nobody can binary-search the balance. Anyone can verify at `POST /api/capacity/verify`.

**2. A multi-agent risk committee.** Before any risk-increasing move (supply, swap or borrow), the treasury agent **pays an independent Risk Sentinel agent over x402** for a second opinion. The Sentinel applies its own stricter rules: concentration, exit liquidity, oracle deviation, health factor and market stress.
- **Veto:** the move doesn't happen.
- **Approve:** the paid review becomes a data source of the decision.
- **Records:** both verdicts are anchored to HCS, and the fee is booked as an agent expense.
- **No review available:** risk-increasing moves wait; de-risking moves (repay, withdraw) never do.

On testnet, point `AGENT_RISK_AGENT_URL` at another team's agent to make this cross-team.

## Run it

Requirements: Node 20+.

```bash
npm install

# 1) Local simulation: everything in one command, clearly labelled SIMULATED in the app
npm run agent:local            # → http://localhost:3200 · pick the account "Hedera Treasury"

# 2) Hedera testnet: real transactions, HashScan evidence
cp .env.example .env           # then set the values below (test-only keys!)
HEDERA_NETWORK=testnet \
HEDERA_AGENT_ACCOUNT_ID=0.0.xxxxx HEDERA_AGENT_PRIVATE_KEY=0x… \
HEDERA_OWNER_PRIVATE_KEY=0x… \
npm run agent:testnet          # deploys the vault (first run), creates HCS topics, starts the app
```

What the testnet runner does:
1. Deploys an `AgapayMandateVault` for the owner, naming the agent's EVM address. It associates USDC, WHBAR and SAUCE, and signs mandate v1 with small testnet caps.
2. Creates two HCS topics, one for decisions and one for the economic ledger, and associates the agent's account with USDC.
3. Connects x402 through the public Hedera facilitator (`https://x402.org/facilitator`).
4. Starts the app with the treasury attached. Fund the vault with testnet USDC or WHBAR, then go to **AI Agent → Activate**.

Get free testnet accounts at [portal.hedera.com](https://portal.hedera.com). **Never use keys that hold real funds.** Owner-key custody by the server is a testnet demo convenience only; mainnet is refused.

| Optional | |
|---|---|
| `ANTHROPIC_API_KEY` | Claude reviews each decision and understands free-form chat. |
| `AGENT_DATA_PROVIDER_URL` | An external x402 data vendor on Hedera that the agent pays for its risk signal. |
| `AGENT_BUILDER_ACCOUNTS=0.0.a,0.0.b` | Your own accounts. Their payments are reported as *builder* revenue, never as external revenue. |
| `BONZO_LENDING_POOL`, `BONZO_ORACLE`, `SAUCERSWAP_ROUTER`, `SAUCERSWAP_QUOTER` | Override protocol addresses. The SaucerSwap testnet IDs come from SaucerSwap's docs. The Bonzo testnet addresses must be verified before a live run (OD-005). The agent checks markets at runtime and refuses cleanly if a market is inactive. |

## Run it for real people (sign-up, login, personal budgets)

```bash
npm install
npm run live:sandbox        # http://localhost:3000, one private workspace per person
```
Anyone can create an account, sign in, add funds, create a budget (or ask the Budget Agent for one) and approve it, make vaults, record obligations and suppliers, and pay. Each person only ever sees their own accounts: another person's account id returns 403. Settlement is simulated (sandbox), so no chain, database or keys are needed; set `DATABASE_URL` to use PostgreSQL, and `AGAPAY_BIND_HOST=0.0.0.0` to accept other devices. Tests: `npm run test:e2e:users`.

**Every person gets a Hedera account.** At sign-up the server creates a Hedera testnet account for them (ECDSA, custodial: the key is stored encrypted and never returned by the API; the person can export it from the *Hedera account* page after re-entering their password). A 1 USDC starter balance is sent, and any USDC that arrives in that account is credited to their workspace within about 20 seconds, so it can be budgeted, saved and paid out like any other balance. Enable it by giving the server a funded testnet operator: `HEDERA_OPERATOR_ID=0.0.x HEDERA_OPERATOR_KEY=0x… npm run live:sandbox` (optional: `HEDERA_SIGNUPS_PER_DAY`, `HEDERA_SIGNUP_DRIP_USDC`). Without it the app works the same, minus the Hedera account.

**Paying people on Hedera.** Add a recipient with a Hedera account id (`0.0.x`) and pay in USDC: the money is sent for real from the payer’s own custody account, signed with their stored key, and the payment settles on that Hedera transaction (shown in its history). Verified live: 0.25 USDC from a user’s account to another account, confirmed on the mirror node, with the app balance matching the on-chain balance. Payments to bank accounts still settle in the sandbox. `AGAPAY_SANDBOX_AUTO_KYC=1` waives identity checks so anyone can try payments on testnet; never enable it with real money.

**Share it from a Windows machine right now:** `powershell -ExecutionPolicy Bypass -File scripts\start-live.ps1` starts the app and a public Cloudflare link (printed at the end, saved to `..\live-logs\public-url.txt`). Anyone with the link can sign up. It stays up only while that machine is on.

**Host it** (so it does not depend on a laptop): `render.yaml` defines a Docker web service plus PostgreSQL. In Render choose *New > Blueprint*, pick this repository, then fill in `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY`.

## Using it

- **Dashboard:** total value, available, protected, deployed and debt, each labelled with its classification (§21). Also agent status, recent decisions and alerts.
- **Treasury:** balances by classification, eligible surplus with its formula and inputs, the 7/30/60/90-day forecast, and obligations with on-chain beneficiaries.
- **Vaults:** purpose-locked commitments held in the contract, released by date, amount or both. Nobody can release them early.
- **Opportunities:** live Bonzo markets and SaucerSwap QuoterV2 quotes against the oracle, positions with health factor and LTV, and the last evaluation with every candidate and why it passed or was blocked.
- **AI Agent:** activate, pause, emergency suspend (on-chain) and revoke. Edit the mandate (each change is a new on-chain version). Ask the agent to act. Browse every decision with its control checks, data sources, AI rationale, transaction and HCS anchors.
- **Activity & Reports:** the agent's x402 services, revenue, expenses and net, runway and pricing mode, revenue allocation (§54), the HCS-anchored economic ledger, reconciliation runs, and CSV/JSON exports.
- **Chat:** "Review my treasury", "Supply 1,000 USDC to Bonzo", "Swap 500 USDC to WHBAR at 5% slippage", "Can you put the payroll vault into Bonzo?" (answer: no, and why).

**Identity and discovery.**
- The agent holds an **ERC-8004** identity, an ERC-721 entry in an Identity Registry. Its registration file is served at `/.well-known/agent-registration.json` and lists the x402 services, the payTo account and the HCS topics.
- It also has an **HCS-14 Universal Agent ID**, computed with the Hashgraph Online standards SDK and published to HCS.
- On Ethereum Sepolia the reference registry `0x8004A818BFB912233c491871b3d84c89A494BD9e` accepts the same `register(agentURI, metadata)` call.

**Two payment protocols behind one interface.** x402 at `/api/x402/services/:id` works on Hedera and EVM. MPP (Machine Payments Protocol, `mppx` SDK) at `/api/mpp/services/:id` works on EVM networks with EIP-3009 USDC.

Buy the agent's service as any x402 client would:
```js
// HTTP 402 → pay (Hedera exact scheme, USDC) → report. With @x402/fetch:
const res = await fetchWithPayment('http://localhost:3000/api/x402/services/treasury-health-report?target=0xYourAccountEvmAddress');
```

## Architecture

```
Browser (vanilla JS)  ─►  HTTP API (server/server.js, server/hedera/routes.js)
                           │
                           ├─ Financial Orchestrator runtime (server/hedera/runtime.js)
                           │    Monitor → Detect → Analyze → Decide → Validate → Execute|Reject → Verify → Record → Report
                           │    ├─ buys inputs over x402 (server/hedera/payments.js) within the agent's budget
                           │    ├─ optional Claude decision review (server/llm.js) — choose-only
                           │    └─ anchors every decision + execution to HCS (server/hedera/hcs.js)
                           │
                           ├─ Engine (src/engine) — deterministic, no I/O, also runs in the browser
                           │    treasury-agent.js  surplus, forecast, planner, §63 control layer, ledger mirroring, reconciliation
                           │    economy.js         services, verified payments, purchases, adaptive pricing, revenue allocation
                           │    engine.js / live.js / memory.js  ledger, RBAC, obligations, vaults, audit, AI memory (§61)
                           │
                           └─ Hedera adapter (server/hedera/defi.js) — JSON-RPC relay (hashio)
                                reads: vault, Bonzo getReserveData / aTokens / oracle, SaucerSwap QuoterV2
                                writes: ONLY AgapayMandateVault agent functions (simulate → submit → confirm → verify event)

On-chain (contracts/hedera/AgapayMandateVault.sol, one per treasury, owned by the customer)
   owner: versioned mandate, token limits, counterparties, purpose-locked vaults, pause, revoke, exit Bonzo
   agent: swapExactInput (SaucerSwap V2) · supply / withdrawSupply / borrow / repay (Bonzo) · pay (approved counterparty)
```

**How the agent decides.** Each cycle, triggered by a schedule, an event or a user, runs these steps:
1. Read the chain and markets.
2. Reconcile the ledger with on-chain balances.
3. Compute eligible surplus with its stored inputs.
4. Generate candidates by priority: (1) guardian, (2) pay due obligations, (3) cover 7-day shortfalls at least cost, (4) repay idle debt, (5) deploy surplus for yield.
5. Run the §63 checks on every candidate.
6. Let the optional AI review choose among the ones that passed.
7. Record a §59 decision and anchor its SHA-256 to HCS.
8. Execute through the vault: re-quote, simulate, submit, confirm, verify the vault event.
9. Post to the double-entry ledger and anchor the execution result.

An unknown transaction result is reconciled before any retry (§70).

**Economic model.** The agent is a business with its own Hedera account:
- **Revenue:** paid reports over x402 (USDC). A *Treasury Health Report* is $0.25 and a *DeFi Opportunity Scan* is $0.10. Each is computed from live on-chain data and delivered only after verified settlement.
- **Costs:** market data bought over x402, and network fees for its own transactions.
- **Adaptive pricing:** the agent watches its runway. Below 7 days it enters *conserve* mode: prices ×1.5 and half the data budget. Above 60 days it enters *growth* mode: prices ×0.8.
- **Revenue allocation (§54):** reserve, then approved expenses, then expected data, then fees, then surplus.
- **Separation:** customer treasury deposits are never revenue. Payments from the builder's own wallets are reported separately. The agent cannot raise its own budget.
- **Publication:** the ledger is published to HCS in batches.

## Tests

```bash
npm run test:all     # ~410 automated tests: syntax, unit, acceptance, HTTP, Postgres, contracts (incl. exploits & fuzzing),
                     # ZK circuits, live EVM/Paycrest stack, agent acceptance (§130), and three browser suites
```

| Suite | Tests | What |
|---|---|---|
| `test/unit` | 238 | Engine, ledger, vaults, control layer, memory, screening, **treasury agent planner + controls + ledger mirroring + economy** |
| `test/acceptance`, `test/integration` | 31 + 6 | PRD acceptance, HTTP API, PostgreSQL store, **relational schema, migrations and ledger-immutability triggers** |
| `test/contracts` | 63 | Treasury, lending pool, **AgapayMandateVault** (17), exploit PoCs (incl. H-01/H-02), invariant fuzzing |
| `test/zk` | 12 | Groth16 circuits and on-chain verifiers |
| `test/live` | 16 | Real local EVM + Paycrest sandbox end to end |
| `test/agent` | 19 | **§130 acceptance workflow**, MPP, ERC-8004 + HCS-14 identity, ZK payment-capacity proofs, multi-agent risk committee, through the API: execute, reject off- and on-chain, earn, buy, reconcile, suspend, revoke, re-mandate |
| `test/e2e` | 17 + 9 + 8 | Chromium: fiat demo, live EVM UI, **agent UI** |

See [SECURITY_AUDIT.md](SECURITY_AUDIT.md) for the smart-contract vulnerability research: every finding was exploited first, then fixed.

## Repository map

```
contracts/hedera/AgapayMandateVault.sol   on-chain guardrails for the agent (Hedera EVM)
contracts/hedera/mocks/                   SaucerSwap V2 / Bonzo (Aave v2) / EIP-3009 USDC stand-ins with the real ABIs
server/hedera/                            config, HCS, DeFi adapter, x402 payments, runtime, paid services, routes
src/engine/treasury-agent.js, economy.js  agent decision engine and agent economy
scripts/agent-stack.mjs                   local simulated stack   ·   scripts/agent-testnet.mjs  Hedera testnet runner
public/agent-ui.js                        the six agent workspaces
```

Release 2 features from the earlier PRD also remain available in other accounts: fiat flows with Paycrest on/off-ramp, budgets, payroll, receivables, lending, ZK proofs and the compliance console.

## Start here (judges and buyers)

- **[JUDGING.md](JUDGING.md)**: what we claim, where to verify each claim, and what we do not claim.
- **[BUY.md](BUY.md)**: buy a $0.25 report from the live agent over x402 in about 10 minutes (use your own account; it then shows as external revenue on `/api/economy`).
- **[VIDEO_SCRIPT.md](VIDEO_SCRIPT.md)**: the 3.5 minute walkthrough, recorded by `scripts/record-final.mjs`.
- Bring the whole demo up on Windows with one command: `powershell -ExecutionPolicy Bypass -File scripts\start-demo.ps1` (Risk Sentinel, agent, public gateway, Cloudflare tunnel).

## Testnet evidence (Hedera testnet, real transactions)

Vault `0x41aAc5949B90D94d68f76bbF9506933dA451B4a6` · agent `0.0.11732371` · decisions HCS topic `0.0.11747565` · economy HCS topic `0.0.11747567`. Open any hash at `https://hashscan.io/testnet/transaction/<hash>`.

Links: [vault](https://hashscan.io/testnet/contract/0x41aAc5949B90D94d68f76bbF9506933dA451B4a6) · [decisions topic](https://hashscan.io/testnet/topic/0.0.11747565) · [economy topic](https://hashscan.io/testnet/topic/0.0.11747567) · USDC token `0.0.429274` · ERC-8004 identity registry `0x48190acef63e2d032FB3Ac6496d626a3166Ba198`. Books snapshot: [EVIDENCE.md](EVIDENCE.md).

| What | Transaction |
|---|---|
| Owner approves the payee through the vault | `0x5e190284f086eccd18eed9bc6017db57a548f51c4a7be642f8fc54b3508543ac` |
| Swap 1 USDC → WHBAR on SaucerSwap, risk committee approved | `0x1761f2affed4f048287222a0f8e73294e7e7175538be9d55d0086ca860c479f8` |
| **Autonomous** swap of 1.13 USDC to cover a 28.58 WHBAR obligation shortfall | `0x82a2be192dfda72722f8f7837a7ca9ee646d64dbc8e3a74683ed99386668421d` |
| **Autonomous** payment of the 50 WHBAR obligation to the approved payee | `0x166f91920edbef85ee777453c8f52825477084198331314c4cf329847c905bbf` |
| x402 sale of a treasury report ($0.25) | receipt `0.0.9185802@1796487812.823909939` |
| Vault contract rejects a forced oversized swap (`ExceedsPerTx`) | `0x332533d34c823a0b39cd7aeba6dd35c6f057c9ea86aac5a7beb0ec81d3e7efa3` |
| **Outside buyer** pays $0.25 for a treasury report (buyer `0.0.11761721`, not a builder account) | [`0.0.9185802@1796561481.296994181`](https://hashscan.io/testnet/transaction/0.0.9185802@1796561481.296994181) |
| Team funds the outside buyer's starting balance, 5.30 USDC (disclosed) | `0.0.11732557@1796561154.642870992`, `0.0.11732557@1796561202.833688358` |
| Earlier builder purchases (booked as builder revenue) | `0.0.9185802@1796557874.740633144`, `0.0.9185802@1796494726.942893861` |
| Agent pays the Risk Sentinel over x402 for each review | 6 × $0.02 |

Live end-to-end check as four users (owner, finance, procurement, accountant), happy and sad paths: `node scripts/testnet-e2e.mjs` against the running app (36 checks).

### Running the full demo
```bash
# terminal 1: the paid Risk Sentinel (a separate agent that sells risk reviews)
SENTINEL_ACCOUNT_ID=0.0.… SENTINEL_PRIVATE_KEY=0x… node scripts/risk-sentinel-testnet.mjs
# terminal 2: the treasury agent
AGENT_RISK_AGENT_URL=http://127.0.0.1:3300 AGENT_STARTING_USD=6 AGENT_RESERVE_USD=2 AGENT_MIN_TICKET_USD=5 AGENT_TESTNET_PRICE_FEED=1 AGENT_CYCLE_MS=3600000 AGENT_BUILDER_ACCOUNTS=0.0.a,0.0.b npm run agent:testnet
# optional: expose ONLY the read-only / pay-per-call surface to the internet
AGENT_PUBLIC_PORT=8080 npm run agent:testnet     # never expose port 3000 itself: it trusts X-User-Id (demo mode)
# an outside buyer (a different account) pays for a report over x402
BUYER_ACCOUNT_ID=0.0.… BUYER_PRIVATE_KEY=0x… node scripts/x402-buy.mjs <service-url>
```
The app binds to 127.0.0.1 unless `AGENT_BIND_HOST` is set.

## Honest status

- **Price feed (read this):** Hedera testnet has no working price oracle for these tokens (Bonzo's oracle reverts). With `AGENT_TESTNET_PRICE_FEED=1` the runner deploys `TestnetPriceFeed`, whose prices come from the SaucerSwap pool's own quotes. That means the vault's slippage guardrail is checked against a **derived** price, not an independent one. It still stops a swap that is worse than the pool's own quote, but it is not manipulation-resistant. On mainnet the vault must use a real oracle.
- **Thin pool:** the testnet USDC/WHBAR pool moves about 1% per $2, so swaps are small and the 1% slippage limit is kept.
- **Bonzo on testnet is not usable:** there is no USDC market, the oracle reverts, the WHBAR market has zero liquidity, and the pool rejects deposits from unapproved callers (`CALLER_NOT_AUTHORIZED`; we tried seeding it with `scripts/seed-bonzo-testnet.mjs` and the deposit reverted). Supply to Bonzo is therefore not demonstrated on testnet; the adapter and vault path are covered by simulation tests and are written for Bonzo's mainnet pool. What is demonstrated live: swaps, obligation payments, and the risk committee refusing an illiquid market.
- **No external revenue yet.** The one x402 sale was to a builder account and is reported as builder revenue. Net P&L is about -$1 (gas is an estimate). Revenue must come from real counterparties.
- **Gas** booked in the ledger is an estimate, not read from receipts.
- **Demo mode:** the app trusts the `X-User-Id` header and holds the testnet owner key. It is for a demo machine only. Mainnet is refused.
- **Tests:** `npm run contracts:test` runs the contract tests by explicit file list because a bare `hardhat test` fails with a chai-matchers error we did not root-cause.
- **Legacy product:** the Paycrest fiat off-ramp (EVM) existed before this hackathon. New for Hedera: the mandate vault, the agent runtime and planner, SaucerSwap and Bonzo adapters, HCS anchoring, x402/MPP, ERC-8004 identity, the risk committee, the economy ledger, and the public gateway.
- **MPP** is EVM-only, so those payments do not appear on HashScan. The MPP route also charges before building its report.
