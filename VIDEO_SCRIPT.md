# Video script (3:30). Record with `node scripts/record-final.mjs`, then read the narration over it.

The recording has on-screen captions and no audio. Narration below follows the step numbers in the captions.

| Time | Screen | Say |
|---|---|---|
| 0:00 | Ada, Hedera Treasury dashboard | "Agapay is an autonomous treasury agent on Hedera. A business tells it what money must do. It acts only inside a mandate the owner signed on-chain. Free, protected and deployed funds are shown separately." |
| 0:10 | Treasury + 90-day forecast | "Before any DeFi move it reserves every obligation due soon and an operating reserve. Only true surplus is deployable." |
| 0:25 | AI Agent: mandate | "This is mandate version 1: per-transaction and daily caps, slippage at most 1%, an expiry. The agent's key can only call a few functions on this vault." |
| 0:40 | Run review → decision | "Deterministic code does the maths. A second agent, the Risk Sentinel, gives a paid opinion over x402, and the decision is hashed to Hedera Consensus Service." |
| 1:00 | Unsafe request refused | "Asked to supply 50,000 USDC, the control layer refuses and names each failed check." |
| 1:15 | Forced on-chain, `ExceedsPerTx` | "Forced on-chain anyway, the vault contract itself reverts it. That is a real transaction on HashScan. The guardrail is in the contract, not a prompt." |
| 1:35 | Chidi (accountant), then Bisi (procurement) | "Roles are enforced by the server. The accountant can audit and reconcile but cannot order on-chain actions. Procurement can request payments but cannot run reviews." |
| 2:05 | Public registration file | "The agent is public: ERC-8004 identity and x402 support, through an allowlisted gateway. The app itself is never exposed." |
| 2:15 | 402 → pay → receipt | "A buyer asks without paying and gets 402. They pay 25 cents of USDC over x402, receive the report, and the payment is a real Hedera transaction." |
| 2:45 | Public books | "The agent publishes its books. Builder purchases, like this rehearsal, are shown separately and never counted as external revenue." |
| 3:00 | Okafor Distribution (NGN) | "The same engine already ran our simulated Nigerian business. That part existed before this hackathon and is not on-chain." |
| 3:10 | Honest close | "What is real: swaps, an obligation payment, contract reverts, HCS anchors, x402 payments. What is not claimed: outside revenue so far, Bonzo yield (the testnet pool is permissioned), and an independent oracle: our testnet feed is derived from the pool, and on mainnet it must be replaced." |

If outside buyers have purchased by recording time, replace the "builder" line with the real external revenue number from the books.
