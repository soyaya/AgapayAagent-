# Agapay QA Report — Phase 1

**Scope:** financial engine, agents, HTTP API/server, web UI (server mode and standalone build), desktop and mobile.
**Result:** 29 defects found and fixed (26 by probes, 3 by browser E2E). 255 automated tests, all passing. `npm run verify` is green.

## How to run

| Command | What it runs |
|---|---|
| `npm run check` | Syntax check of all 21 JS files |
| `npm run test:unit` | 208 unit tests (happy and sad paths) |
| `npm run test:acceptance` | 19 PRD acceptance tests (FR-01 … FR-20) |
| `npm run test:integration` | 12 HTTP tests against a real server process |
| `npm run test:e2e` | 16 browser tests (real Chromium): server mode, standalone build, 390px mobile |
| `npm run verify` | All of the above, plus the standalone build |

E2E needs `npm install` (devDependencies `playwright-core`, `esbuild`) and Chromium (`npx playwright-core install chromium`).

## Coverage

| Area | What is tested |
|---|---|
| Money | Parsing and formatting for all 6 assets; 11 malformed inputs; integer-only maths; real calendar dates |
| Ledger | Balanced entries; rejects unbalanced, mixed-asset, negative and cross-account entries; balance cache rebuilt on load; tamper detection; 2,000 postings in under 3s |
| Vaults | 18 invalid-creation cases; all 3 golden rules incl. edge cases; excess above target; tightening-only edits; immutability once funded; auto-funding; payouts on release; KYC-gated activation |
| Transactions | Endpoint matrix (9 illegal money paths); deposits pending until confirmed; idempotency (same key, conflicting key, per-account scope); holds prevent double spend; reservations; restore on failure; sanctions; KYC; asset/recipient compatibility; retry cap; cancel; partial and over-refund |
| Control layer | Full RBAC matrix (7 roles × 9 actions + outsider = 64 checks); maker-checker; funds re-checked on approval; per-transaction, daily and threshold limits; settings validation |
| Agents | Autonomy levels 1–4; caps; allow-lists; expiry; consecutive-failure suspension and reset; agents can't approve or change authority; mandate validation |
| Allocation and budgets | Full priority order; earmark vs transfer; shortfalls without touching vaults; idempotent re-runs; budget approval, archive, spend tracking, validation |
| Specialist agents | Payment Agent dedup, next-day retry, respects human rejection; forecast maths; Treasury never over-recommends; lending 80% and date rules plus validation; monitoring auto-resolve; exception permissions |
| Orchestrator | Amount parsing; all PRD sample questions; prepares but never executes; prompt-injection text; unheld assets; every intent × every role |
| HTTP | 401/403/404/405/400/409/413/422 mapping; security headers and CSP; path traversal (6 variants), null bytes, bad encoding; 25 concurrent identical requests produce 1 transaction; 30 concurrent payments never overdraw; restart persistence; corrupt-file recovery; production mode locks demo controls |
| UI (E2E) | All 11 workspaces with zero console errors; deposit, approval, vault, obligation and retry flows; form validation; Escape key; double-click safety; chat; role-based UI; XSS rendering; time travel; mobile overflow; server-down resilience; standalone build reload and reset |

## Defects found and fixed

### Critical (money safety and security)
| ID | Defect | Fix |
|---|---|---|
| G1 | A `transfer` from "external" created money from nothing | Endpoint matrix: each transaction type allows only legal source and destination kinds |
| G2 | A payment could use "external" as its source | Same matrix |
| G5 | An idempotency key reused in another account returned that other account's transaction (data leak) | Keys are scoped per account |
| G4 | Reusing a key with a different amount silently returned the old transaction | Returns `409 IDEMPOTENCY_CONFLICT` |
| G6 | Any member could mark the organization KYB-verified | Only the subject (KYC) or the org owner (KYB); agents never |
| G10/G11 | Outsiders could dismiss another org's recommendations and mark its notifications read | Access checks on every command |
| G13 | The owner could demote themselves, leaving the org with no owner | The owner role can't be changed or assigned |
| G12 | A view-only branch manager could resolve exceptions | Requires reconcile or approve rights; resolving twice is refused |

### High (correctness)
| ID | Defect | Fix |
|---|---|---|
| G3 | Operating → operating transfers were accepted | Matrix |
| G7/G8 | Invalid dates accepted (vault target, obligation due, mandate expiry); obligations could use another account's recipient | `assertDate` and recipient ownership checks |
| G9 | Deposit share over 100% and negative auto-funding accepted | Range validation |
| G16 | Agents were suspended after 3 non-consecutive failures | A success resets the count; owner re-enable resets it |
| G22 | A recommendation rejected by the controls was still marked "applied" | Stays open; can't be applied twice |
| G17 | Errors were detected by class name, which breaks in the minified build | `MoneyError` extends `DomainError`; `instanceof` checks |
| — | Malformed amounts were saved as rejected transaction records | Refused before any record is written |
| — | The Payment Agent never retried after a funds rejection (dedup key never changed) | Dedup is per obligation state per day; it won't re-ask after a human rejection |
| — | Treasury could recommend moving more than the free balance | Capped at free funds minus buffer |

### Medium (validation and robustness)
| ID | Defect | Fix |
|---|---|---|
| G15 | A typo such as "approv" was treated as reject | Decision must be `approve` or `reject` |
| G18 | Lending check accepted a negative principal | Principal, rate, fee and date validated |
| G19 | `advanceTime("abc")` silently did nothing | Whole number from 1 to 90 required |
| G20 | A read-only chat question created ledger accounts for an asset the account doesn't hold | Falls back to the base currency |
| G23–G25 | Unsupported assets, negative budget lines and unknown agent actions were accepted | Validated |
| — | Invalid JSON returned 500; all errors returned 422 | 400/401/403/404/405/409/413 mapping |
| — | A corrupt state file was overwritten on startup (data loss) | Preserved as `.corrupt-<time>` first |
| — | No security headers | CSP, X-Frame-Options, nosniff, Referrer-Policy |
| — | Demo controls (time travel, reset) were open on any server | `AGAPAY_DEMO=0` disables them |
| P1 | Balances rescanned the whole journal (O(n²)) | Running-balance cache, verified against the journal by the Bookkeeping Agent |

### UI (found by browser E2E)
| Defect | Fix |
|---|---|
| An empty amount was treated as ₦0 and recorded as a rejected payment | Required amounts are validated; optional caps default to 0 |
| On phones, the AI chat opened full-screen and covered the app | Closed by default on narrow screens; navigating closes it |
| The Payments page overflowed by 78px on a 390px phone | Page headers and card headers wrap |
| No phone layout at all | Responsive layout under 760px |
| Network failures threw uncaught errors | Friendly "Network error, nothing was changed" toast |
| Double-clicking Send could pay twice | Form locked while submitting, plus a stable idempotency key per payment form |
| Checkboxes inside modals didn't toggle | Default click prevention limited to buttons and links |
| No Escape key, missing ARIA labels | Escape closes the modal or drawer; labels added |

## Known limitations (by design for this phase)
- Payment providers, KYC/KYB, sanctions and Arbitrum settlement are simulated. Storage is a JSON file, and each command rolls back by state snapshot (PostgreSQL transactions replace this in production).
- Authentication is a demo user switcher. Production needs sessions and MFA.
- The time-travel clock and the provider simulator are global across accounts (demo only; locked in production mode).
- Lending is an eligibility check only. FX conversion between currencies is not implemented (Phase 3–4).
