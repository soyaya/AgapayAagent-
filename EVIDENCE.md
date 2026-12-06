# Evidence snapshot (taken after the first outside purchase)

Captured from the public `/api/economy` endpoint, because the live endpoint only runs while the team's machine is on. The full JSON is in `evidence-economy.json`.

## Outside purchase
- Buyer account: `0.0.11761721` (a person outside the build team, own Hedera account and key; not on the builder list)
- Payment: 0.25 USDC (token `0.0.429274`) to the agent account `0.0.11732371`
- Transaction: `0.0.9185802@1796561481.296994181`
  https://hashscan.io/testnet/transaction/0.0.9185802@1796561481.296994181
- Disclosure: the team funded this buyer's starting balance with 5.30 USDC because the faucet request did not arrive (transactions `0.0.11732557@1796561154.642870992` and `0.0.11732557@1796561202.833688358`, memo "seed buyer USDC (team-funded)").

## Books at capture time
| | |
|---|---|
| External revenue | $0.25 USD |
| Builder revenue (our own accounts, not counted as external) | $1.50 USD |
| Expenses | $1.39 USD |
| Net | $-1.14 USD |
| Paying customers | 1 |

Net is negative. We do not claim profitability.
