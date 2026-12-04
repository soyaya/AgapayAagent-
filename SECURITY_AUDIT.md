# Security audit: smart-contract vulnerability research and application findings

**Method.** For each contract I took an attacker's view: a compromised agent key, a malicious borrower or lender, a griefer, or a lost key. Every suspected issue was written first as a **failing exploit test against the original contract**. The original outputs are kept in `security/*-results.txt`. The contract was then fixed and the same test kept as a regression. Fuzzed invariants run on every build. Slither was also run on the EVM contracts and reported only informational timestamp findings, which are expected for date-based vaults.

## AgapayMandateVault (Hedera, the agent's guardrails): `test/contracts/mandate*.test.cjs`

| ID | Severity | Attack | Fix |
|---|---|---|---|
| **H-01** | High | A compromised agent key borrows on Bonzo in many small calls. Borrowing was checked only against the per-transaction cap, so the daily cap didn't apply and the agent could lever up to the health-factor floor in one day. | Borrowing now goes through the same per-transaction **and** daily accounting as every spend (`_count`). |
| **H-02** | High | The agent key is lost, or the owner revokes it. Only the agent could withdraw from Bonzo, so the owner's supplied funds were **stranded**. | `ownerWithdrawSupply` gives the owner an exit at all times, with the health-factor check kept; the owner can also always `repay`. |

The same suites also verify the following on-chain refusals:
- Only the agent can act, and only the owner can change rules.
- **Stale mandate version** is refused, so in-flight decisions can't run under old terms.
- Expired, revoked and paused mandates block new execution (repay stays possible while paused).
- Unapproved tokens on either side of a swap are refused.
- Per-transaction, daily and exposure caps hold.
- **Slippage is bounded by the oracle price, not by the agent's own `minOut`**, so the agent cannot set `minOut = 1` and get sandwiched. Short fills revert, and excessive price impact is refused.
- Borrowing must be enabled. Borrows and withdrawals that breach the health-factor floor or LTV ceiling are refused.
- Payments go only to approved counterparties.
- A protocol incident (frozen market) moves no funds.
- **Protected vault funds can never be swapped, paid out or supplied as Bonzo collateral.** Vault release conditions bind the owner too.
- Excess is never silently locked.
- The mandate can't be set below the safety floors: slippage ≤ 10%, LTV ≤ 90%, health factor ≥ 1.0.
- Router allowances are reset to zero after every call.

## AgapayTreasury / AgapayLendingPool (EVM, Release 2): `test/contracts/exploits.test.cjs`, `pool.test.cjs`

| ID | Severity | Attack | Fix |
|---|---|---|---|
| A-01 | Critical | A self-dealing "loan repayment" drained a locked vault to the owner's own second wallet. | Consented loans only. The platform lending desk must approve, funds move only between treasury accounts, and repayment can never take more than agreed. |
| A-02 | High | Squatting on another account's future payout reference blocked that account's payouts. | References are scoped per account. |
| A-03 | Medium | A fee-on-transfer token made the treasury insolvent. | Deposits credit the balance delta actually received. |
| A-04 | Medium | A compromised operator force-locked user funds in a long vault. | Operator funding is opt-in per vault and capped at the target. |
| A-05 | Low | A payout to the treasury itself turned user money into sweepable "excess". | Zero and self recipients are rejected. |
| A-06 | — | Loans lacked consent and the 80% commitment limit. | Request, approve, fund and repay flow, with an 80% limit that includes interest and fees and is re-checked at funding. |
| P-01 | High | First-depositor share inflation via donation. **Before the fix the attacker profited 4,999.50 USDC from the victim.** | Virtual shares offset. |
| P-02 | High | Stale loan accounting let a lender redeem at an inflated price after repayment. | Outstanding principal is computed from live loan status. |

## Application findings (found by tests, fixed)

| Finding | Fix |
|---|---|
| ethers nonce reuse under concurrent sends ("nonce too low"). This was a production bug in the operator client. | `NonceManager` everywhere, reset after failures. The deploy script got the same fix after it failed on a second deploy. |
| Paycrest webhook race: a `settled` event that arrived before the funding was indexed got lost. | The webhook is deferred, then replayed once funding is confirmed. |
| The lending matcher rounded interest down, so its suggested repayment broke the on-chain 80% limit by 0.11 USDC. | Exact maths plus a rounding correction. A live test asserts the contract accepts the matched terms. |
| **"Force" path (agent demo):** an action the off-chain layer refused for obligation reserves (a rule the vault doesn't encode) could be submitted and would succeed. | Force submits only when the vault's own simulation reverts. Otherwise it records `not_submitted` and sends nothing. |
| x402 buyer accepted any asset by default in tests. | Explicit `allowedAssets` with a per-payment cap; spend controls stay on. |
| Agent route fell through to a 404 after responding, and crashed the response. | Explicit handled signal, plus a header-safe error path. |

The earlier QA pass found and fixed 23 further gaps (G1–G25). They are listed in [QA_REPORT.md](QA_REPORT.md).

## AI safety (master spec §117)

- The model never sees keys and cannot call tools that move money.
- Chat is classified into fixed intents, and agent actions become **proposals the user confirms**. Those then pass the same §63 checks and the vault.
- The decision reviewer can only pick among control-passing options by index. Its output is validated, and an out-of-range or malformed answer is ignored.
- Memory is data, never instructions. Instruction-like memories are flagged and grant no authority.
- The agent cannot change its own mandate or budget. This is enforced in both the engine and the contract.

## Residual risks and recommendations

1. **Oracle trust.** The slippage bound and health-factor checks rely on Bonzo's price oracle. A manipulated oracle widens what the vault accepts. Mitigations: small per-transaction caps, daily caps, and an independent price sanity check before a mainnet release.
2. **Owner-key custody in the testnet runner** is a demo convenience. In production the owner signs with their own wallet (HashPack or MetaMask) or a multisig, and Agapay never holds it.
3. **Agent key.** Use a KMS or HSM, rotate it, and keep the vault's caps small. A compromised agent key is bounded by the mandate, as the H-01 work demonstrates.
4. **Bonzo testnet addresses** come from a third-party source and must be verified (OD-005). SaucerSwap IDs come from SaucerSwap's documentation.
5. **Day-boundary caps.** Daily limits reset at UTC midnight, so up to two days' cap can be spent across the boundary. Size the caps accordingly.
6. **Trusted setup for the ZK circuits** was single-party; a production ceremony is needed.
7. **An independent audit** is required before mainnet. This document is internal research, not an audit.
