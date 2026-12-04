// Paid agent services (master spec §46): computed from live on-chain data, never from AI guesses.
import { ethers } from 'ethers';

const ERC20 = ['function balanceOf(address) view returns (uint256)'];

/** Treasury Health Report for any account address on the agent's network. */
export async function treasuryHealthReport(defi, target, { forecastObligations = [] } = {}) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(target || '')) throw Object.assign(new Error('target must be an EVM address (Hedera accounts: use the long-zero or alias address)'), { status: 422 });
  const { prices } = await defi.prices();
  const holdings = {}; let totalUsd = 0;
  for (const [s, t] of Object.entries(defi.tokens)) {
    const bal = Number(await new ethers.Contract(t.address, ERC20, defi.provider).balanceOf(target));
    const usd = (prices[s] || 0) * bal / 10 ** t.decimals; totalUsd += usd;
    holdings[s] = { balance: bal / 10 ** t.decimals, usd: +usd.toFixed(2), price: prices[s] };
  }
  const acct = await defi.pool.getUserAccountData(target);
  const hfRaw = BigInt(acct.healthFactor); const hf = hfRaw > 10n ** 30n ? null : Number(hfRaw) / 1e18;
  const markets = {}; for (const s of Object.keys(defi.tokens)) markets[s] = await defi.market(s);
  let collateralUsd = 0; let debtUsd = 0; // from aToken / debt-token balances × oracle price (unit-safe on any Aave fork)
  for (const [s, m] of Object.entries(markets)) {
    if (!m.active) continue; const t = defi.tokens[s];
    const [a, d] = await Promise.all([new ethers.Contract(m.aToken, ERC20, defi.provider).balanceOf(target), new ethers.Contract(m.debtToken, ERC20, defi.provider).balanceOf(target)]);
    collateralUsd += (prices[s] || 0) * Number(a) / 10 ** t.decimals; debtUsd += (prices[s] || 0) * Number(d) / 10 ** t.decimals;
  }
  const best = Object.entries(markets).filter(([, m]) => m.active).sort((a, b) => b[1].supplyApyBps - a[1].supplyApyBps)[0];
  const idleUsd = Object.values(holdings).reduce((x, h) => x + h.usd, 0);
  const findings = [];
  if (hf !== null && hf < 1.5) findings.push({ severity: 'high', text: `Health factor ${hf.toFixed(2)} on Bonzo is close to liquidation (1.0). Repay debt or add collateral.` });
  if (best && idleUsd > 50) findings.push({ severity: 'info', text: `$${idleUsd.toFixed(2)} is idle. Best Bonzo supply rate: ${best[0]} at ${(best[1].supplyApyBps / 100).toFixed(2)}% APY (≈ $${(idleUsd * best[1].supplyApyBps / 10000).toFixed(2)}/yr) — keep upcoming obligations liquid first.` });
  const stable = (holdings.USDC?.usd || 0) / (totalUsd || 1);
  if (totalUsd > 0 && stable < 0.3) findings.push({ severity: 'medium', text: `Only ${(stable * 100).toFixed(0)}% of holdings are in stablecoins; obligations priced in USD carry price risk.` });
  const due = forecastObligations.reduce((x, o) => x + o.usd, 0);
  if (due > (holdings.USDC?.usd || 0)) findings.push({ severity: 'high', text: `Upcoming obligations ($${due.toFixed(2)}) exceed stablecoin holdings.` });
  return {
    report: 'Agapay Treasury Health Report', version: 1, target, network: defi.network, asOf: new Date().toISOString(),
    holdings, totalUsd: +totalUsd.toFixed(2),
    bonzo: { collateralUsd: +collateralUsd.toFixed(2), debtUsd: +debtUsd.toFixed(2), healthFactor: hf },
    markets: Object.fromEntries(Object.entries(markets).map(([s, m]) => [s, m.active ? { supplyApy: m.supplyApyBps / 100, borrowApr: m.borrowAprBps / 100 } : { active: false }])),
    score: Math.max(0, 100 - findings.reduce((x, f) => x + ({ high: 35, medium: 15, info: 0 }[f.severity]), 0)),
    findings, sources: ['Bonzo LendingPool', 'Bonzo price oracle', 'token balances on-chain'], simulated: defi.simulated,
  };
}
