// A separate x402 data vendor the agent buys from (pay-per-request market risk signal). In local runs it
// stands in for an external provider; on testnet point AGENT_DATA_PROVIDER_URL at a real x402 service.
import http from 'node:http';

export async function startDataProvider({ port = 0, payments, priceUsdUnits = 10000, signal = () => ({ riskScore: 0.35, volatility30d: 0.42, trend: 'flat' }) }) {
  let served = 0;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url !== '/signal') { res.writeHead(404).end(); return; }
      const pr = await payments.paymentRequired(`http://${req.headers.host}/signal`, 'Hedera market risk signal', priceUsdUnits);
      const sig = req.headers['payment-signature'];
      if (!sig) { res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-REQUIRED': pr.header }).end(JSON.stringify(pr.body)); return; }
      const st = await payments.settle(sig, pr.reqs);
      if (!st.ok) { res.writeHead(402, { 'content-type': 'application/json', 'PAYMENT-REQUIRED': pr.header }).end(JSON.stringify({ ...pr.body, error: st.error })); return; }
      served++;
      res.writeHead(200, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': st.header }).end(JSON.stringify({ provider: 'agapay-test-signal', asOf: new Date().toISOString(), ...signal() }));
    } catch (e) { res.writeHead(500).end(JSON.stringify({ error: e.message })); }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, served: () => served, close: () => new Promise((r) => server.close(r)) };
}
