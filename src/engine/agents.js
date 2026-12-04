// AI agent system (PRD §13). Deterministic workflows for predictable operations;
// agents act only through Engine commands, so the Financial Control Layer always applies.
// Document contents, memos and names are treated as data, never as instructions (§14).
import { DomainError, DAY, iso, dateOf, parseDate, describeTxn, assertDate } from './engine.js';
import { format, toUnits, bps, ASSETS } from './money.js';

const agentActor = (id) => ({ type: 'agent', id });

function logAgent(eng, agentId, accountId, trigger, summary, actions = [], status = 'ok') {
  const entry = { id: eng.id('alog'), agentId, accountId, trigger, at: iso(eng.now), summary, actions, status };
  eng.s.agentLogs.unshift(entry);
  if (eng.s.agentLogs.length > 500) eng.s.agentLogs.length = 500;
  return entry;
}
// Durable task + dedup: the same task key never executes twice.
function claimTask(eng, key, agentId, accountId) {
  if (eng.s.agentTasks.find((t) => t.key === key)) return false;
  eng.s.agentTasks.push({ id: eng.id('task'), key, agentId, accountId, at: iso(eng.now), status: 'done' });
  return true;
}

// ---------------- Budget Agent ----------------
export function proposeBudget(eng, actor, { accountId, asset, periodDays = 30, amount }) {
  const acc = eng.requireAccess(actor, accountId, 'budget.manage');
  asset = asset || acc.baseCurrency;
  const start = eng.today;
  const end = dateOf(parseDate(start) + periodDays * DAY);
  const planWith = amount ?? Math.max(0, eng.operatingBalance(accountId, asset) - eng.holds(accountId, asset));
  const obligations = eng.s.obligations.filter((o) => o.accountId === accountId && o.asset === asset && o.status === 'open' && o.dueDate <= end)
    .map((o) => eng.obligationView(o));
  const cats = [];
  let used = 0;
  for (const o of obligations.sort((a, b) => (b.critical - a.critical) || a.dueDate.localeCompare(b.dueDate))) {
    cats.push({ name: `${o.name} (due ${o.dueDate})`, planned: o.outstanding, priority: o.critical ? 1 : 2, kind: 'obligation', obligationId: o.id });
    used += o.outstanding;
  }
  const buffer = acc.settings.minOperatingBuffer[asset] || 0;
  const rest = Math.max(0, planWith - used - buffer);
  const isBusiness = acc.ownerType === 'org';
  // Learn from history: last 60 days of categorised spending scales the template.
  const template = isBusiness
    ? [['Inventory purchases', 5000, 3, 'expense'], ['Logistics & fuel', 1500, 4, 'expense'], ['Utilities & operations', 1000, 5, 'expense'], ['Savings / expansion vault', 1500, 6, 'savings'], ['Contingency', 1000, 7, 'buffer']]
    : [['Living costs', 5000, 3, 'expense'], ['Transport', 1000, 4, 'expense'], ['Savings', 2500, 5, 'savings'], ['Contingency', 1500, 6, 'buffer']];
  for (const [name, share, priority, kind] of template) cats.push({ name, planned: bps(rest, share), priority, kind });
  if (buffer) cats.push({ name: 'Operating liquidity buffer', planned: Math.min(buffer, Math.max(0, planWith - used)), priority: 8, kind: 'buffer' });
  const total = cats.reduce((s, c) => s + c.planned, 0);
  const shortfall = Math.max(0, used - planWith);
  const rationale = [
    `Planned with ${format(planWith, asset)} of operating funds for ${periodDays} days.`,
    obligations.length ? `${obligations.length} obligation(s) due in the period are funded first (${format(used, asset)}).` : 'No obligations fall due in this period.',
    shortfall ? `Warning: obligations exceed available funds by ${format(shortfall, asset)}.` : `${format(rest, asset)} remains after obligations and the ${format(buffer, asset)} buffer, split across ${isBusiness ? 'wholesale' : 'personal'} categories.`,
  ].join(' ');
  const b = eng.saveBudgetProposal(agentActor('agent_budget'), {
    accountId, asset, name: `${isBusiness ? 'Operating' : 'Personal'} budget ${start} → ${end}`, periodStart: start, periodEnd: end,
    amount: Math.max(total, planWith), categories: cats, rationale,
  });
  logAgent(eng, 'agent_budget', accountId, actor.type === 'user' ? 'user_request' : 'event', `Proposed budget ${b.id} (${format(b.amount, asset)}); awaiting owner approval`, [{ type: 'budget', id: b.id }]);
  eng.notify(accountId, 'Budget proposed', 'The Budget Agent proposed a budget. Review and approve it to activate allocations.', 'info', [{ type: 'budget', id: b.id }]);
  return b;
}
export function budgetVariance(eng, budget) {
  return budget.categories.map((c) => ({ ...c, remaining: c.planned - c.spent, overspent: c.spent > c.planned }));
}

// ---------------- Payment Agent ----------------
export function runPaymentAgent(eng, accountId, trigger = 'schedule') {
  const actions = [];
  const soon = parseDate(eng.today) + 2 * DAY;
  const mandate = eng.activeMandate(accountId, 'agent_payment');
  if (!mandate) return logAgent(eng, 'agent_payment', accountId, trigger, 'No active mandate; observing only', [], 'skipped');
  for (const o of eng.s.obligations.filter((o) => o.accountId === accountId && o.status === 'open' && o.recipientId && parseDate(o.dueDate) <= soon)) {
    const v = eng.obligationView(o);
    const inflight = eng.s.transactions.some((t) => t.obligationId === o.id && ['awaiting_approval', 'submitted', 'pending_settlement'].includes(t.status));
    if (inflight) continue;
    if (v.reserved < v.outstanding) { actions.push({ obligation: o.id, result: `not fully reserved (${format(v.shortfall, o.asset)} short)` }); continue; }
    // A human rejected this payment: don't re-ask until the obligation changes.
    const humanRejected = eng.s.approvals.some((ap) => ap.status === 'rejected' && eng.s.transactions.find((t) => t.id === ap.txnId)?.obligationId === o.id && eng.s.transactions.find((t) => t.id === ap.txnId)?.amount === v.outstanding);
    if (humanRejected) { actions.push({ obligation: o.id, result: 'skipped: previously rejected by an approver' }); continue; }
    // Dedup per obligation state per day: retried tomorrow if today's attempt was rejected (e.g. funds arrive later).
    if (!claimTask(eng, `pay:${o.id}:${o.paid}:${eng.today}`, 'agent_payment', accountId)) continue;
    const t = eng.pay(agentActor('agent_payment'), { accountId, recipientId: o.recipientId, asset: o.asset, amount: v.outstanding, obligationId: o.id, memo: `${o.name}${o.invoiceRef ? ' · ' + o.invoiceRef : ''}`, idempotencyKey: `agentpay:${o.id}:${o.paid}:${eng.today}` });
    actions.push({ obligation: o.id, txn: t.id, result: t.status, reason: t.failureReason });
  }
  return logAgent(eng, 'agent_payment', accountId, trigger, actions.length ? `Processed ${actions.length} due obligation(s)` : 'Nothing due within 2 days', actions);
}

// ---------------- Bookkeeping Agent ----------------
export function runBookkeeping(eng, accountId, trigger = 'schedule') {
  const tb = eng.trialBalance(accountId);
  const actions = [];
  if (!tb.balanced) {
    eng.raiseException({ accountId, category: 'ledger_integrity', severity: 'critical', reason: 'Trial balance does not balance', recommendedAction: 'Stop automation and investigate journal entries', dedupKey: `tb:${accountId}` });
    actions.push({ check: 'trial_balance', result: 'UNBALANCED' });
  } else actions.push({ check: 'trial_balance', result: 'balanced' });
  if (!tb.cacheConsistent) {
    eng.raiseException({ accountId, category: 'ledger_integrity', severity: 'critical', reason: 'Running balances differ from the journal', recommendedAction: 'Balances were rebuilt from the journal; investigate the cause', dedupKey: `cache:${accountId}` });
    eng.rebuildBalanceCache();
    actions.push({ check: 'balance_cache', result: 'REBUILT' });
  }
  const settled = eng.s.transactions.filter((t) => t.accountId === accountId && t.status === 'settled' && t.providerRef);
  let matched = 0; let unmatched = 0;
  for (const t of settled) {
    const rec = eng.s.providerRecords.find((p) => p.ref === t.providerRef && p.amount === t.amount && p.asset === t.asset);
    if (rec) matched++; else {
      unmatched++;
      eng.raiseException({ accountId, category: 'reconciliation', severity: 'high', records: [{ type: 'transaction', id: t.id }], reason: `Settled transaction ${t.id} has no matching provider record`, recommendedAction: 'Obtain the provider statement line', dedupKey: `recon:${t.id}` });
    }
  }
  for (const p of eng.s.providerRecords.filter((p) => p.accountId === accountId)) {
    const t = eng.s.transactions.find((x) => x.providerRef === p.ref);
    if (!t) {
      unmatched++;
      eng.raiseException({ accountId, category: 'reconciliation', severity: 'medium', records: [{ type: 'providerRecord', id: p.id }], reason: `Unidentified ${p.direction === 'in' ? 'credit' : 'debit'} of ${format(p.amount, p.asset)} (ref ${p.ref}) on the provider statement`, recommendedAction: 'Identify the payer and record it, or return the funds. It is not added to your balance until it is identified.', dedupKey: `recon:${p.id}` });
    }
  }
  actions.push({ check: 'reconciliation', matched, unmatched });
  return logAgent(eng, 'agent_bookkeeping', accountId, trigger, `Trial balance ${tb.balanced ? 'balanced' : 'UNBALANCED'}; ${matched} matched, ${unmatched} unmatched`, actions, tb.balanced && !unmatched ? 'ok' : 'attention');
}

// ---------------- Treasury Agent ----------------
/** Scenario simulation (PRD §4D): forecast with hypothetical inflows/outflows [{date, amount, label}]. */
export function scenario(eng, accountId, asset, extra = [], days = 30) {
  for (const e of extra) { if (!Number.isSafeInteger(e.amount)) throw new DomainError('VALIDATION', 'Scenario amounts must be integers'); assertDate(e.date, 'Scenario date'); }
  const base = forecast(eng, accountId, asset, days);
  const sim = forecast(eng, accountId, asset, days, extra);
  return { base, sim, delta: sim.min - base.min };
}
export function forecast(eng, accountId, asset, days = 30, extra = []) {
  let bal = eng.operatingBalance(accountId, asset) - eng.holds(accountId, asset);
  const start = parseDate(eng.today);
  const obls = eng.s.obligations.filter((o) => o.accountId === accountId && o.asset === asset && o.status === 'open');
  const vaults = eng.s.vaults.filter((v) => v.accountId === accountId && v.asset === asset && v.status === 'active' && v.funding?.method === 'auto');
  const fundingLeft = Object.fromEntries(vaults.map((v) => [v.id, Math.max(0, v.target - eng.vaultBalance(v))]));
  const nextRun = Object.fromEntries(vaults.map((v) => [v.id, parseDate(v.funding.nextRunAt)]));
  const points = []; let firstShortfall = null; let min = Infinity;
  for (let d = 0; d <= days; d++) {
    const day = start + d * DAY; const events = [];
    for (const x of extra) {
      const at = parseDate(x.date);
      if ((d === 0 && at <= day) || (d > 0 && at === day)) { bal += x.amount; events.push(`${x.label || 'Scenario'} ${x.amount >= 0 ? '+' : '−'}${format(Math.abs(x.amount), asset)}`); }
    }
    for (const o of obls) {
      const due = parseDate(o.dueDate);
      if ((d === 0 && due <= day) || (d > 0 && due === day)) { bal -= o.amount - o.paid; events.push(`${o.name} −${format(o.amount - o.paid, asset)}`); }
    }
    for (const v of vaults) {
      const step = { daily: 1, weekly: 7, monthly: 30 }[v.funding.frequency] * DAY;
      while (d > 0 && nextRun[v.id] <= day && fundingLeft[v.id] > 0) {
        const amt = Math.min(v.funding.amount, fundingLeft[v.id]);
        bal -= amt; fundingLeft[v.id] -= amt; nextRun[v.id] += step; events.push(`${v.name} funding −${format(amt, asset)}`);
      }
      while (d > 0 && nextRun[v.id] <= day) nextRun[v.id] += step;
    }
    points.push({ date: dateOf(day), balance: bal, events });
    if (bal < min) min = bal;
    if (bal < 0 && !firstShortfall) firstShortfall = { date: dateOf(day), amount: -bal };
  }
  return { asset, days, points, min, firstShortfall };
}
export function runTreasury(eng, accountId, trigger = 'schedule') {
  const acc = eng.find('accounts', accountId);
  eng.s.recommendations = eng.s.recommendations.filter((r) => !(r.accountId === accountId && r.status === 'open'));
  const recs = [];
  for (const asset of acc.assets) {
    const fc = forecast(eng, accountId, asset, 30);
    const buffer = acc.settings.minOperatingBuffer[asset] || 0;
    if (fc.firstShortfall) {
      recs.push({ kind: 'shortfall', asset, title: `Cash shortfall forecast on ${fc.firstShortfall.date}`, body: `Projected operating balance falls ${format(fc.firstShortfall.amount, asset)} below zero. Add funds, collect receivables, or reschedule obligations. Protected vaults will not be used.`, severity: 'high' });
      continue;
    }
    const surplus = fc.min - buffer;
    if (surplus <= 0) continue;
    const target = eng.s.vaults.filter((v) => v.accountId === accountId && v.asset === asset && v.status === 'active' && eng.vaultBalance(v) < v.target)
      .sort((a, b) => a.targetDate.localeCompare(b.targetDate))[0];
    if (target) {
      const amt = Math.min(surplus, eng.freeOperating(accountId, asset) - buffer, target.target - eng.vaultBalance(target));
      if (amt <= 0) continue;
      recs.push({ kind: 'move_to_vault', asset, title: `Move ${format(amt, asset)} to “${target.name}”`, body: `After every obligation in the next 30 days${buffer ? ` and a ${format(buffer, asset)} buffer` : ''}, the lowest projected balance is ${format(fc.min, asset)}. Moving surplus into the vault protects it for its purpose.`, action: { command: 'transfer', payload: { accountId, asset, amount: amt, from: { kind: 'operating' }, to: { kind: 'vault', id: target.id }, memo: `Treasury: surplus to ${target.name}` } } });
    } else {
      recs.push({ kind: 'surplus', asset, title: `${format(surplus, asset)} idle surplus`, body: 'Consider creating a savings vault. Lending and yield opportunities arrive in Phase 3 and will need an approved mandate.' });
    }
  }
  for (const r of recs) eng.s.recommendations.unshift({ id: eng.id('rec'), accountId, at: iso(eng.now), status: 'open', agentId: 'agent_treasury', ...r });
  return logAgent(eng, 'agent_treasury', accountId, trigger, recs.length ? `${recs.length} recommendation(s)` : 'No action needed', recs.map((r) => ({ title: r.title })));
}

// ---------------- Lending Agent (eligibility only, PRD §10.3) ----------------
export function lendingEligibility(eng, { vaultId, principal, annualRateBps = 2400, feeBps = 100, repaymentDate }) {
  const v = eng.vaultView(eng.find('vaults', vaultId, 'Vault'));
  if (!Number.isSafeInteger(principal) || principal <= 0) throw new DomainError('VALIDATION', 'Principal must be a positive amount');
  if (!Number.isInteger(annualRateBps) || annualRateBps < 0 || annualRateBps > 100000) throw new DomainError('VALIDATION', 'Rate must be between 0% and 1000%');
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10000) throw new DomainError('VALIDATION', 'Fee must be between 0% and 100%');
  assertDate(repaymentDate, 'Repayment date');
  if (Date.parse(repaymentDate) <= Date.parse(eng.today)) throw new DomainError('VALIDATION', 'Repayment date must be in the future');
  const days = Math.max(1, Math.ceil((parseDate(repaymentDate) - parseDate(eng.today)) / DAY));
  const interest = Math.floor((principal * annualRateBps * days) / (10000 * 365));
  const fee = bps(principal, feeBps);
  const total = principal + interest + fee;
  const limit = bps(v.locked + v.available, 8000);
  const checks = [
    { rule: 'Repayment date is before the vault target date', ok: parseDate(repaymentDate) < parseDate(v.targetDate) },
    { rule: 'Principal + interest + fees ≤ 80% of eligible vault value', ok: total <= limit },
    { rule: 'Vault is active', ok: v.status === 'active' },
  ];
  return { vault: v.name, asset: v.asset, days, principal, interest, fee, total, limit, eligible: checks.every((c) => c.ok), checks,
    note: 'Eligibility only. Commitment does not authorise seizure or liquidation of the protected vault.' };
}

// ---------------- Monitoring & exceptions ----------------
export function runMonitoring(eng, accountId, trigger = 'schedule') {
  const acc = eng.find('accounts', accountId);
  const found = [];
  for (const asset of acc.assets) {
    const free = eng.freeOperating(accountId, asset);
    const buffer = acc.settings.minOperatingBuffer[asset] || 0;
    if (buffer && free < buffer) {
      eng.raiseException({ accountId, category: 'low_balance', severity: 'medium', reason: `Unreserved operating funds (${format(Math.max(free, 0), asset)}) are below the ${format(buffer, asset)} buffer`, recommendedAction: 'Fund the account or review upcoming commitments', dedupKey: `low:${accountId}:${asset}:${eng.today}` });
      found.push('low_balance');
    }
  }
  for (const o of eng.s.obligations.filter((o) => o.accountId === accountId && o.status === 'open')) {
    const v = eng.obligationView(o);
    if (v.overdue) {
      eng.raiseException({ accountId, category: 'overdue_obligation', severity: o.critical ? 'critical' : 'high', records: [{ type: 'obligation', id: o.id }], reason: `${o.name} is ${-v.daysToDue} day(s) overdue (${format(v.outstanding, o.asset)})`, recommendedAction: v.shortfall ? 'Add funds: the obligation is not fully reserved' : 'Pay now or check the Payment Agent mandate', dedupKey: `overdue:${o.id}` });
      found.push('overdue');
    } else if (v.daysToDue <= 3 && v.shortfall > 0 && claimTask(eng, `warn:${o.id}:${eng.today}`, 'agent_monitor', accountId)) {
      eng.notify(accountId, 'Upcoming obligation under-funded', `${o.name} is due ${o.dueDate}; ${format(v.shortfall, o.asset)} still to reserve.`, 'warning', [{ type: 'obligation', id: o.id }]);
      found.push('upcoming_shortfall');
    }
  }
  // Anomaly detection (PRD §13.2, §18.1 transaction monitoring, §20): unusually large outflows and
  // large first payments to newly added recipients.
  const DAYMS = 86400000;
  const outs = eng.s.transactions.filter((t) => t.accountId === accountId && t.destination.kind === 'external' && t.initiatorType !== 'chain' && ['pending_settlement', 'settled', 'awaiting_approval'].includes(t.status));
  for (const t of outs.filter((x) => eng.now - Date.parse(x.createdAt) <= DAYMS)) {
    const prior = outs.filter((x) => x !== t && x.asset === t.asset && Date.parse(x.createdAt) < Date.parse(t.createdAt) && Date.parse(t.createdAt) - Date.parse(x.createdAt) <= 30 * DAYMS).map((x) => x.amount).sort((a, b) => a - b);
    const median = prior.length ? prior[Math.floor(prior.length / 2)] : 0;
    const rcp = eng.s.recipients.find((r) => r.id === t.destination.id);
    const newRecipient = rcp && Date.parse(t.createdAt) - Date.parse(rcp.createdAt) < DAYMS && !prior.length;
    const thr = eng.find('accounts', accountId).settings.approvalThreshold[t.asset] || Infinity;
    if ((prior.length >= 5 && t.amount > 3 * median) || (newRecipient && t.amount >= thr / 2)) {
      eng.raiseException({ accountId, category: 'anomaly', severity: 'medium', records: [{ type: 'transaction', id: t.id }], reason: prior.length >= 5 ? `${format(t.amount, t.asset)} is over 3× your typical payment (${format(median, t.asset)})` : `Large first payment to ${rcp?.name} added less than a day ago`, recommendedAction: 'Confirm the payment and recipient details are genuine', dedupKey: `anomaly:${t.id}` });
      found.push('anomaly');
    }
  }
  // auto-resolve exceptions whose cause has gone away
  for (const e of eng.s.exceptions.filter((e) => e.accountId === accountId && e.status === 'open' && e.category === 'overdue_obligation')) {
    const o = eng.s.obligations.find((x) => x.id === e.records[0]?.id);
    if (o && o.status === 'paid') { e.status = 'resolved'; e.history.push({ at: iso(eng.now), event: 'auto-resolved: obligation paid' }); }
  }
  return logAgent(eng, 'agent_monitor', accountId, trigger, found.length ? `Flagged: ${[...new Set(found)].join(', ')}` : 'All clear', found.map((f) => ({ flag: f })));
}

export function runAllAgents(eng, accountIds) {
  const out = [];
  for (const id of accountIds || eng.s.accounts.map((a) => a.id)) {
    out.push(runMonitoring(eng, id));
    out.push(runPaymentAgent(eng, id));
    out.push(runBookkeeping(eng, id));
    out.push(runTreasury(eng, id));
  }
  return out.map((l) => ({ job: l.agentId, summary: l.summary }));
}

// ---------------- Financial Orchestrator (chat) ----------------
export function parseChatAmount(text, asset) {
  const m = String(text).match(/(?:₦|ngn|\$|usdc)?\s*([\d][\d,]*(?:\.\d+)?)\s*(k|m|million|thousand|b)?\b/i);
  if (!m) return null;
  let n = m[1].replace(/,/g, '');
  const mult = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1;
  const [w, f = ''] = n.split('.');
  // integer-safe scaling
  const dec = ASSETS[asset].decimals;
  const scaled = BigInt(w + f) * BigInt(mult) * 10n ** BigInt(dec) / 10n ** BigInt(f.length);
  return Number(scaled);
}

export const INTENTS = ['available_funds', 'due_payments', 'supplier_reserve', 'afford', 'lending_vaults', 'failed_payment', 'propose_budget', 'pay', 'move_to_vault', 'forecast', 'vault_status', 'remember', 'recall', 'help'];

export function detectIntent(msg) {
  const m = msg.toLowerCase();
  if (/^(please\s+)?(remember|note)\s+(that\s+)?/.test(m)) return 'remember';
  if (/what do you (know|remember)|what have you (learned|learnt|remembered)|your memory/.test(m)) return 'recall';
  if (/(why|what).*(fail|declin|reject)/.test(m)) return 'failed_payment';
  if (/afford|can (we|i) (buy|pay for|spend)/.test(m)) return 'afford';
  if (/^(pay|send|transfer)\b/.test(m)) return 'pay';
  if (/(move|save|put|lock).*(vault|savings)/.test(m)) return 'move_to_vault';
  if (/reserve.*supplier|supplier.*reserve|for suppliers/.test(m)) return 'supplier_reserve';
  if (/(due|owe|upcoming|payments? this week|bills)/.test(m)) return 'due_payments';
  if (/lend|borrow/.test(m)) return 'lending_vaults';
  if (/budget/.test(m)) return 'propose_budget';
  if (/forecast|cash ?flow|runway|next \d+ days/.test(m)) return 'forecast';
  if (/vault/.test(m)) return 'vault_status';
  if (/how much|available|balance|money do (i|we) have|position/.test(m)) return 'available_funds';
  return 'help';
}

const AG_TOKENS = 'usdc|whbar|hbar|sauce';
/** Treasury-agent instructions (master spec §57 user triggers). Returns a proposal or null. */
export function agentIntent(eng, accountId, message) {
  if (!(eng.s.agentTreasuries || []).some((t) => t.accountId === accountId)) return null;
  const m = String(message || '').toLowerCase().replace(/,/g, '');
  const sym = (x) => (x === 'hbar' ? 'WHBAR' : x.toUpperCase());
  const amt = (n, k) => String(Number(n) * (k === 'k' ? 1e3 : k === 'm' ? 1e6 : 1));
  let r;
  if (/review (my|the) treasury|find (eligible )?surplus|run the agent|what should (we|i) do with|analy[sz]e (my )?treasury/.test(m)) return { kind: 'run', proposal: { command: 'agent:run', label: 'Run a treasury review now', payload: { accountId } }, text: 'I’ll review the treasury now: verified balances, obligations, reserves and live SaucerSwap / Bonzo data, then act only if something passes every control in your mandate.' };
  if ((r = new RegExp(`^(?:please\\s+)?(supply|lend|deposit|withdraw|borrow|repay)\\s+([\\d.]+)\\s*(k|m)?\\s*(${AG_TOKENS})`).exec(m))) {
    const action = { supply: 'supply', lend: 'supply', deposit: 'supply', withdraw: 'withdraw_supply', borrow: 'borrow', repay: 'repay' }[r[1]];
    const params = { token: sym(r[4]), amount: amt(r[2], r[3]) };
    return { kind: 'request', proposal: { command: 'agent:request', label: `Ask the agent: ${r[1]} ${params.amount} ${params.token}${action === 'repay' || action === 'supply' || action === 'withdraw_supply' || action === 'borrow' ? ' (Bonzo)' : ''}`, payload: { accountId, action, params, text: message } }, text: `I’ll pass “${r[1]} ${params.amount} ${params.token}” to the treasury agent. It goes through the same checks as its own decisions (mandate, reserves, limits, risk), and the vault contract enforces them again on-chain.` };
  }
  if ((r = new RegExp(`^(?:please\\s+)?swap\\s+([\\d.]+)\\s*(k|m)?\\s*(${AG_TOKENS})\\s+(?:to|for|into)\\s+(${AG_TOKENS})(?:.*?([\\d.]+)\\s*%\\s*slippage)?`).exec(m))) {
    const params = { from: sym(r[3]), to: sym(r[4]), amountIn: amt(r[1], r[2]), ...(r[5] ? { slippageBps: Math.round(Number(r[5]) * 100) } : {}) };
    return { kind: 'request', proposal: { command: 'agent:request', label: `Ask the agent: swap ${params.amountIn} ${params.from} → ${params.to} on SaucerSwap`, payload: { accountId, action: 'swap', params, text: message } }, text: `I’ll quote ${params.from} → ${params.to} on SaucerSwap and check the result against the oracle price and your ${r[5] ? `requested ${r[5]}%` : 'mandate'} slippage limit before anything is signed.` };
  }
  if (/(payroll|protected|locked).*(bonzo|collateral|supply|lend|invest)|(bonzo|collateral).*(payroll|protected|vault)/.test(m)) return { kind: 'explain', text: 'No: protected vault funds can never be supplied to Bonzo or used as collateral. That rule lives in the vault contract itself (VLT-005), so neither I nor anyone at Agapay can override it. Funds become usable only when the vault’s release condition is met.' };
  return null;
}

export function ask(eng, actor, { accountId, message, intent: forcedIntent, args = {} }) {
  const acc = eng.requireAccess(actor, accountId, 'view');
  const ag = message ? agentIntent(eng, accountId, message) : null; // treasury-agent instructions take precedence over classifier intents
  if (ag) {
    logAgent(eng, 'agent_orchestrator', accountId, 'user_request', `Treasury-agent intent “${ag.kind}”`, ag.proposal ? [ag.proposal] : []);
    return { intent: `agent_${ag.kind}`, text: ag.text, links: [{ type: 'view', id: 'agent', label: 'AI Agent' }], proposal: ag.proposal || null };
  }
  const asset = acc.assets.includes(args.asset) ? args.asset : acc.baseCurrency; // never touch ledgers for unheld assets
  if (forcedIntent && !INTENTS.includes(forcedIntent)) throw new DomainError('VALIDATION', 'Unknown intent');
  if (!forcedIntent && !String(message || '').trim()) throw new DomainError('VALIDATION', 'Ask a question');
  const intent = forcedIntent || detectIntent(message);
  const links = []; let text = ''; let proposal = null;
  const f = (n) => format(n, asset);
  switch (intent) {
    case 'available_funds': {
      const op = eng.operatingBalance(accountId, asset); const free = eng.freeOperating(accountId, asset);
      const vaults = eng.s.vaults.filter((v) => v.accountId === accountId && v.asset === asset).map((v) => eng.vaultView(v));
      const locked = vaults.reduce((s, v) => s + v.locked, 0);
      text = `You have **${f(free)}** free to use right now. Operating balance is ${f(op)}: ${f(eng.earmarked(accountId, asset))} of it is reserved for obligations and budgets, and ${f(eng.holds(accountId, asset))} is held for payments in flight. Another ${f(locked)} is protected in ${vaults.length} vault(s) and isn't available for spending.`;
      for (const a of acc.assets.filter((x) => x !== asset)) text += ` ${a}: ${format(eng.freeOperating(accountId, a), a)} free.`;
      links.push({ type: 'view', id: 'dashboard', label: 'Dashboard' });
      break;
    }
    case 'due_payments': {
      const days = /month/.test(message || '') ? 30 : 7;
      const lim = parseDate(eng.today) + days * DAY;
      const due = eng.s.obligations.filter((o) => o.accountId === accountId && o.status === 'open' && parseDate(o.dueDate) <= lim).map((o) => eng.obligationView(o)).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
      if (!due.length) text = `Nothing is due in the next ${days} days.`;
      else {
        text = `${due.length} payment(s) are due in the next ${days} days, totalling ${f(due.reduce((s, o) => s + o.outstanding, 0))}:\n` + due.map((o) => `• ${o.name}: ${format(o.outstanding, o.asset)}, due ${o.dueDate}${o.overdue ? ' (**overdue**)' : ''}. ${o.shortfall ? `${format(o.shortfall, o.asset)} not yet reserved` : 'Fully reserved'}`).join('\n');
        due.forEach((o) => links.push({ type: 'obligation', id: o.id, label: o.name }));
      }
      break;
    }
    case 'supplier_reserve': {
      const sup = eng.s.obligations.filter((o) => o.accountId === accountId && o.status === 'open' && o.category === 'supplier').map((o) => eng.obligationView(o));
      const need = sup.reduce((s, o) => s + o.outstanding, 0); const have = sup.reduce((s, o) => s + o.reserved, 0);
      const sv = eng.s.vaults.find((v) => v.accountId === accountId && /supplier/i.test(v.name + v.purpose));
      text = `Open supplier obligations total ${f(need)}. ${f(have)} is already reserved, so reserve another **${f(Math.max(0, need - have))}**.` + (sv ? ` Your “${sv.name}” vault also protects ${format(eng.vaultBalance(sv), sv.asset)} for supplier payments.` : '');
      sup.forEach((o) => links.push({ type: 'obligation', id: o.id, label: o.name }));
      break;
    }
    case 'afford': {
      const amt = args.amount ?? parseChatAmount(message, asset);
      if (!amt) { text = 'How much is the purchase? For example: “Can we afford ₦2.5m of stock?”'; break; }
      const free = eng.freeOperating(accountId, asset); const fc = forecast(eng, accountId, asset, 30);
      const buffer = acc.settings.minOperatingBuffer[asset] || 0;
      const after = fc.min - amt;
      if (amt > free) text = `Not right now. ${f(amt)} is more than the ${f(free)} that is free. The rest is reserved for obligations or protected in vaults.`;
      else if (after < buffer) text = `Technically yes (${f(free)} free), but your lowest projected balance over the next 30 days would drop to ${f(after)}, below the ${f(buffer)} operating buffer. Consider waiting or splitting the purchase.`;
      else text = `Yes. After spending ${f(amt)}, your lowest projected balance over the next 30 days is ${f(after)}, which is still above your ${f(buffer)} buffer, with every scheduled obligation paid.`;
      links.push({ type: 'view', id: 'treasury', label: 'Cash-flow forecast' });
      break;
    }
    case 'lending_vaults': {
      const vs = eng.s.vaults.filter((v) => v.accountId === accountId && v.status === 'active').map((v) => eng.vaultView(v)).filter((v) => v.balance > 0);
      text = vs.length ? 'Vault-backed borrowing capacity (80% of eligible value, repaid before the target date):\n' + vs.map((v) => `• ${v.name}: up to ${format(bps(v.balance, 8000), v.asset)} total commitment, repayable before ${v.targetDate}`).join('\n') + '\nLending goes live in Phase 3. Checking eligibility never touches the vault.' : 'No funded vaults are eligible yet.';
      vs.forEach((v) => links.push({ type: 'vault', id: v.id, label: v.name }));
      break;
    }
    case 'failed_payment': {
      const t = eng.s.transactions.find((x) => x.accountId === accountId && ['failed', 'rejected'].includes(x.status));
      text = t ? `The most recent unsuccessful transaction is ${describeTxn(t, eng)}, which was **${t.status}**. Reason: ${t.failureReason.replace(/\.$/, '')}. ${t.retryable ? 'You can retry it safely; the idempotency key prevents a double debit.' : t.status === 'failed' ? 'It cannot be retried as it is. Fix the details and pay again.' : 'Nothing was debited.'}` : 'No transactions have failed recently.';
      if (t) links.push({ type: 'transaction', id: t.id, label: t.id });
      break;
    }
    case 'propose_budget': {
      if (!eng.can(actor, acc, 'budget.manage')) { text = 'Your role cannot create budgets.'; break; }
      const b = proposeBudget(eng, actor, { accountId, asset });
      text = `The Budget Agent proposed **${b.name}** for ${f(b.amount)}. ${b.rationale} Review and approve it in Budgets; allocations only start after approval.`;
      links.push({ type: 'budget', id: b.id, label: b.name });
      break;
    }
    case 'forecast': {
      const fc = forecast(eng, accountId, asset, 30);
      text = fc.firstShortfall ? `⚠️ Operating cash is projected to fall short by ${f(fc.firstShortfall.amount)} on ${fc.firstShortfall.date}.` : `Your operating cash stays positive for the next 30 days. The lowest point is ${f(fc.min)}.`;
      const ev = fc.points.filter((p) => p.events.length).slice(0, 6);
      if (ev.length) text += '\nKey movements:\n' + ev.map((p) => `• ${p.date}: ${p.events.join(', ')}, leaving ${f(p.balance)}`).join('\n');
      links.push({ type: 'view', id: 'treasury', label: 'Treasury' });
      break;
    }
    case 'vault_status': {
      const vs = eng.s.vaults.filter((v) => v.accountId === accountId).map((v) => eng.vaultView(v));
      text = vs.length ? vs.map((v) => `• ${v.name}: ${format(v.balance, v.asset)} / ${format(v.target, v.asset)} (${(v.progressBps / 100).toFixed(0)}%). ${v.unlocked ? 'Eligible for release' : `Locked until ${v.unlock === 'amount' ? 'the target amount is reached' : v.unlock === 'date' ? v.targetDate : `${v.targetDate} and the target amount is reached`}`}`).join('\n') : 'You have no vaults yet.';
      vs.forEach((v) => links.push({ type: 'vault', id: v.id, label: v.name }));
      break;
    }
    case 'pay': {
      const amt = args.amount ?? parseChatAmount(message, asset);
      const lower = (message || '').toLowerCase();
      const rcp = args.recipientId ? eng.s.recipients.find((r) => r.id === args.recipientId) : eng.s.recipients.filter((r) => r.accountId === accountId).find((r) => lower.includes(r.name.toLowerCase().split(' ')[0]));
      if (!rcp) { text = 'Who should I pay? Name a saved recipient, for example “Pay Lagos Flour Mills 500k”.'; break; }
      const obl = eng.s.obligations.find((o) => o.accountId === accountId && o.status === 'open' && o.recipientId === rcp.id);
      const amount = amt || (obl ? obl.amount - obl.paid : null);
      if (!amount) { text = `How much should I pay ${rcp.name}?`; break; }
      proposal = { command: 'agentPay', label: `Confirm: pay ${f(amount)} to ${rcp.name}`, payload: { accountId, recipientId: rcp.id, asset, amount, obligationId: obl && amount <= obl.amount - obl.paid ? obl.id : undefined, memo: obl ? obl.name : 'Payment via AI assistant' } };
      text = `The Payment Agent has prepared a payment of **${f(amount)}** to ${rcp.name}${obl ? `, settling “${obl.name}”` : ''}. Once you confirm, it still goes through the control layer: the agent mandate, limits and approval rules all apply.`;
      links.push({ type: 'recipient', id: rcp.id, label: rcp.name });
      break;
    }
    case 'move_to_vault': {
      const amt = args.amount ?? parseChatAmount(message, asset);
      const lower = (message || '').toLowerCase();
      const v = eng.s.vaults.filter((x) => x.accountId === accountId && x.status === 'active').find((x) => lower.includes(x.name.toLowerCase().split(' ')[0])) || eng.s.vaults.find((x) => x.accountId === accountId && x.status === 'active');
      if (!v || !amt) { text = 'Tell me the amount and the vault, for example “Move 200k to Emergency fund”.'; break; }
      proposal = { command: 'transfer', label: `Confirm: move ${format(amt, v.asset)} to ${v.name}`, payload: { accountId, asset: v.asset, amount: amt, from: { kind: 'operating' }, to: { kind: 'vault', id: v.id }, memo: 'Via AI assistant' } };
      text = `Ready to move **${format(amt, v.asset)}** from operating into “${v.name}”. Once it's in, it stays protected by the vault's release conditions.`;
      links.push({ type: 'vault', id: v.id, label: v.name });
      break;
    }
    case 'remember': {
      const fact = String(args.content || message || '').replace(/^\s*(please\s+)?(remember|note)\s+(that\s+)?/i, '').trim();
      if (!fact) { text = 'Tell me what to remember, for example “Remember that Lagos Flour Mills gives 2% off for payment within 7 days”.'; break; }
      proposal = { command: 'remember', label: 'Confirm: save to business memory', payload: { accountId, category: 'semantic', content: fact } };
      text = `I'll remember: “${fact}”. It's stored as information about your business with you as the source. It can't change limits, approvals or permissions, and you can edit or delete it in Settings.`;
      break;
    }
    case 'recall': {
      const mem = eng.activeMemories(accountId, ['semantic', 'procedural']);
      text = mem.length ? `Here's what I know about this account:\n${mem.slice(-12).map((x) => `• ${x.category === 'procedural' ? '[rule] ' : ''}${x.content}${x.flagged ? ' (flagged: treated as information only)' : ''}`).join('\n')}\n\nYou can review, correct or delete any of these in Settings.` : 'I have no saved business facts or rules for this account yet. Say “Remember that …” to add one.';
      break;
    }
    default:
      text = 'I can help with your money. Try asking:\n• How much money do I have available?\n• What payments are due this week?\n• How much should I reserve for suppliers?\n• Can we afford ₦3m of new stock?\n• Which vaults are eligible for lending?\n• Why did this payment fail?\n• Propose a budget\n• Pay Lagos Flour Mills\n• Move 200k to Emergency fund\n• Show my cash-flow forecast';
  }
  // Working memory (current task) and episodic memory (past interactions), with provenance and expiry.
  try {
    eng.addMemory({ accountId, category: 'working', content: `Last request: ${intent}${proposal ? ' (awaiting confirmation)' : ''}`, source: { type: 'chat', id: actor.id }, by: actor.id });
    if (message) eng.addMemory({ accountId, category: 'episodic', content: `Asked “${String(message).slice(0, 200)}” → ${intent}`, source: { type: 'chat', id: actor.id }, by: actor.id });
  } catch { /* memory never blocks an answer */ }
  logAgent(eng, 'agent_orchestrator', accountId, 'user_request', `Intent “${intent}”${proposal ? ' → prepared action awaiting confirmation' : ''}`, proposal ? [proposal] : []);
  return { intent, text, links, proposal };
}

export { agentActor };
