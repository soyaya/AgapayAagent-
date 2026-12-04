// Risk Sentinel: an independent agent with its own account that sells second opinions over x402.
// The treasury agent pays it before any risk-increasing DeFi move; a veto blocks the move (multi-agent
// coordination with real money between agents). Its rules are deliberately stricter and independent.
import http from 'node:http';

export function reviewProposal(p) {
  const reasons = []; const notes = [];
  const usd = Number(p.amountUsd || 0); const total = Number(p.treasuryUsd || 0);
  if (total > 0 && usd / total > 0.25) reasons.push(`moves ${(usd / total * 100).toFixed(0)}% of the treasury in one step (limit 25%)`);
  if (p.action === 'supply' && p.market && p.market.liquidityUsd < usd * 5) reasons.push('market liquidity is under 5× the ticket: exit risk');
  if (p.action === 'supply' && p.market && p.market.supplyApyBps > 3000) reasons.push('APY above 30% looks anomalous');
  if (p.action === 'swap' && p.oracleDeviationBps > 50) reasons.push(`quote is ${(p.oracleDeviationBps / 100).toFixed(2)}% below the oracle (limit 0.50%)`);
  if (p.action === 'borrow' && p.healthFactorAfter !== null && p.healthFactorAfter < 2) reasons.push(`health factor after borrowing would be ${Number(p.healthFactorAfter).toFixed(2)} (sentinel floor 2.0)`);
  if (['supply', 'swap', 'borrow'].includes(p.action) && p.riskScore > 0.8) reasons.push(`market risk signal ${p.riskScore} is elevated`);
  if (!reasons.length) notes.push('within sentinel limits');
  return { verdict: reasons.length ? 'veto' : 'approve', reasons: reasons.length ? reasons : notes, reviewer: 'agapay-risk-sentinel/1', at: new Date().toISOString() };
}

export async function startRiskAgent({ port = 0, payments, priceUsdUnits = 20000 }) {
  let reviews = 0;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url !== '/review' || req.method !== 'POST') { res.writeHead(404).end(); return; }
      const chunks = []; for await (const c of req) chunks.push(c);
      const proposal = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const pr = await payments.paymentRequired(`http://${req.headers.host}/review`, 'Independent risk review of a DeFi action', priceUsdUnits);
      const sig = req.headers['payment-signature'];
      if (!sig) { res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-REQUIRED': pr.header }).end(JSON.stringify(pr.body)); return; }
      const st = await payments.settle(sig, pr.reqs);
      if (!st.ok) { res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-REQUIRED': pr.header }).end(JSON.stringify({ ...pr.body, error: st.error })); return; }
      reviews++;
      res.writeHead(200, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': st.header }).end(JSON.stringify(reviewProposal(proposal)));
    } catch (e) { res.writeHead(500).end(JSON.stringify({ error: e.message })); }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, reviews: () => reviews, close: () => new Promise((r) => server.close(r)) };
}
