# Agapay — Financial Operating System (Phase 1: Financial Foundation)

A working implementation of the Agapay PRD's Phase 1. It covers accounts and organisations with roles, a double-entry ledger, protected vaults with the golden rules, budgets and priority allocation, the transaction engine with the Financial Control Layer and approvals, and the AI agent layer (Orchestrator, Budget, Payment, Bookkeeping, Treasury, Lending eligibility, Monitoring).

## Run it

```bash
node server/server.js          # Node 18+, no npm install needed to run
# open http://localhost:3000

npm install                    # dev tools for tests and builds (playwright-core, esbuild)
npm test                       # unit + PRD acceptance + HTTP integration (239 tests)
npm run test:e2e               # browser end-to-end (16 tests; needs Chromium: npx playwright-core install chromium)
npm run verify                 # everything: syntax check, all tests, standalone build, E2E
```

See **QA_REPORT.md** for test coverage and the defects found and fixed.
Set `AGAPAY_DEMO=0` to disable demo controls (time travel, simulated providers, reset) on a shared server.

The server has no runtime dependencies. State is saved to `data/agapay.json`. Delete that file, or use **Settings → Reset demo data**, to reseed.

Optional extras:
- `ANTHROPIC_API_KEY=… node server/server.js` lets Claude interpret free-form chat requests. Claude only classifies the request into a fixed intent. The deterministic Orchestrator then executes it under the same controls, and Claude never gets signing or execution authority.
- `npm i -D esbuild && npm run build:standalone` builds `dist/agapay-standalone.html`, the whole app running in the browser with no server.

## Try these flows

| Flow (PRD §22) | How |
|---|---|
| C/F: deposit and automatic allocation | **Add funds**, then watch it go from pending to settled, post to the ledger and allocate by priority (Budgets → Allocation history) |
| D: supplier payment with approval | Approve the Payment Agent's ₦1.2m flour payment in **Approvals** (it's above the ₦500k threshold) |
| E: vaults and the golden rules | **Vaults → Withdraw** from Emergency fund is refused before the unlock date and amount. **Edit rules** only allows tightening |
| I: failed payment | Pay *Kano Grains* (fails permanently) or *Aba Packaging* (times out, then **Retry safely** succeeds with no double debit) |
| J: treasury | Dashboard / Treasury recommendations → **Apply** |
| RBAC | Switch **Acting as** to Bisi (procurement: every payment needs approval) or Chidi (accountant: can reconcile, can't pay) |
| Time | **+1 / +7 / +30 days** runs settlements, vault auto-funding, unlock checks, monitoring and agents |
| Reconciliation | Ledger → **Simulate unidentified bank credit**, then **Reconcile now** to raise an exception |
| AI chat | "Pay Eko Beverages 200k", "Can we afford ₦2m of stock?", "Why did this payment fail?" |

## Architecture

```
src/engine/money.js    integer base-unit money (no floats), NGN/KES/GHS/USD/EUR/USDC
src/engine/engine.js   financial core: identity & RBAC, ledger, vaults, allocation,
                       transaction engine, control layer, approvals, mandates, schedules
src/engine/agents.js   Budget, Payment, Bookkeeping, Treasury, Lending, Monitoring, Orchestrator
src/engine/api.js      command/query façade (atomic commands with rollback), view model, demo seed
server/server.js       HTTP JSON API + static UI, serialised writes, atomic file persistence
server/llm.js          optional Claude intent routing (classification only)
public/                vanilla-JS UI (dashboard, vaults, budgets, payments, invoices & suppliers,
                       treasury, approvals, agents, ledger & reconciliation, exceptions & audit, settings, AI chat)
test/unit, acceptance, integration, e2e   255 automated tests (see QA_REPORT.md)
```

Principles carried over from the PRD (§27):
- Every posted movement is a balanced journal entry. Asset accounts can never go negative.
- External money is credited only after provider or chain confirmation; pending funds are tracked separately.
- Allocation (an earmark) and transfer (a ledger movement) are different operations.
- Vault release checks run inside the engine. No API takes an "override" flag, and agents and admins can't bypass them.
- Agents act only through the same commands as humans, under owner-set mandates. They cannot approve, edit mandates or loosen vaults, and they are suspended after 3 failures.
- Idempotency keys on every transaction; safe retries; refunds are new linked entries.

## What is simulated in this build

| Real-world piece | Here |
|---|---|
| PostgreSQL | JSON snapshot store behind a single state object (schema mirrors PRD §6.2 entities) |
| Payment provider / bank, KYC/KYB, sanctions | Deterministic simulators (account numbers ending `0000` fail, ending `9999` time out once) |
| Arbitrum / USDC / smart contracts | USDC is a separate 6-decimal asset with simulated 12-confirmation settlement; vault rules are enforced off-chain by the engine |
| Auth | "Acting as" user switcher (demo only; no passwords) |

## Next steps toward production (PRD §25–28)

1. Move persistence to PostgreSQL. Each `s.<collection>` maps to a table; wrap each command in a DB transaction instead of snapshot rollback.
2. Port the engine into NestJS modules (the engine has no I/O, so it moves across almost unchanged). Add BullMQ workers for settlement, schedules and agents.
3. Integrate real providers (bank or PSP, on/off-ramp, KYC/KYB, AML) behind the existing `providerOutcome` / `settleExternal` seam.
4. Write the Solidity vault contracts (Vault Factory/Manager, Access and Emergency controllers) so the golden rules are enforced on-chain as well.
5. Add real authentication (sessions, MFA) and per-tenant row-level security.
6. Phase 2–3: invoices and receivables, payroll, the lending marketplace and yield, building on the existing lending-eligibility and treasury agents.
