// Local Paycrest mock: implements the Sender API surface Agapay uses, plus realistic order lifecycle.
// - Each off-ramp order gets its own receive address (a real key held by the mock).
// - When the exact amountToTransfer of the token arrives on-chain, the order is "deposited", then
//   "settled" (webhooks signed like Paycrest: HMAC-SHA256 hex of the raw body).
// - Bank accounts ending 0000 are rejected by verify-account; ending 1111 settle-fail → refund on-chain.
// Used in development, the live-mode demo stack and integration/E2E tests. Never in production.
import http from 'node:http';
import crypto from 'node:crypto';
import { ethers } from 'ethers';
import { signPaycrestBody } from './paycrest.js';

export const MOCK_INSTITUTIONS = [
  { code: 'GTBINGLA', name: 'Guaranty Trust Bank', type: 'bank' }, { code: 'ABNGNGLA', name: 'Access Bank', type: 'bank' },
  { code: 'ZEIBNGLA', name: 'Zenith Bank', type: 'bank' }, { code: 'FBNINGLA', name: 'First Bank of Nigeria', type: 'bank' },
  { code: 'UNAFNGLA', name: 'United Bank for Africa', type: 'bank' }, { code: 'FIDTNGLA', name: 'Fidelity Bank', type: 'bank' },
  { code: 'KUDANGPC', name: 'Kuda Microfinance Bank', type: 'bank' }, { code: 'OPAYNGPC', name: 'OPay', type: 'mobile_money' },
  { code: 'MONINGPC', name: 'Moniepoint MFB', type: 'bank' },
];
const NAMES = ['Adaeze Foods Ltd', 'Northern Grains Co', 'Lekki Logistics', 'Ibadan Packaging', 'Benin Agro Supplies'];

export async function startPaycrestMock({ port = 0, apiKey = 'test-key', apiSecret = 'test-secret', webhookUrl, rpcUrl, tokenAddress, funderKey, rate = '1500.00', settleDelayMs = 400, log = () => {} } = {}) {
  const orders = new Map();
  const provider = rpcUrl ? new ethers.JsonRpcProvider(rpcUrl) : null;
  const token = provider && tokenAddress ? new ethers.Contract(tokenAddress, ['function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)'], provider) : null;
  const funder = provider && funderKey ? new ethers.NonceManager(new ethers.Wallet(funderKey, provider)) : null;
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const ok = (res, data, message = 'OK') => send(res, 200, { status: 'success', message, data });

  async function webhook(event, o) {
    if (!webhookUrl) return;
    const raw = JSON.stringify({ event, webhookVersion: '2', data: { id: o.id, direction: o.direction, status: o.status, amount: o.amount, amountToTransfer: o.amountToTransfer, reference: o.reference, txHash: o.txHash || null, paymentReference: o.paymentReference || null, recipient: o.recipient } });
    try { await fetch(webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Paycrest-Signature': signPaycrestBody(raw, apiSecret) }, body: raw }); } catch (e) { log(`webhook failed: ${e.message}`); }
  }

  // Watch receive addresses for the exact deposit.
  const timer = token ? setInterval(async () => {
    for (const o of orders.values()) {
      if (o.direction !== 'offramp' || o.status !== 'initiated') continue;
      try {
        const bal = await token.balanceOf(o.receiveAddress);
        if (bal >= o.amountToTransferUnits) {
          o.status = 'pending'; await webhook('payment_order.deposited', o);
          setTimeout(async () => {
            if (o.recipient.accountIdentifier.endsWith('1111')) {
              o.status = 'refunded';
              const w = new ethers.Wallet(o.receivePk, provider);
              if (funder) { const tx = await funder.sendTransaction({ to: w.address, value: ethers.parseEther('0.01') }); await tx.wait(); }
              const tx2 = await token.connect(w).transfer(o.refundAddress, bal); await tx2.wait();
              o.txHash = tx2.hash; await webhook('payment_order.refunded', o);
            } else {
              o.status = 'settled'; o.paymentReference = `NIP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
              await webhook('payment_order.settled', o);
            }
          }, settleDelayMs);
        }
      } catch (e) { log(`watch error: ${e.message}`); }
    }
  }, 300) : null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.headers['api-key'] !== apiKey && !url.pathname.startsWith('/v2/rates')) return send(res, 401, { status: 'error', message: 'Invalid API key' });
    let body = ''; for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : {};
    const m = url.pathname.match(/^\/v2\/rates\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/);
    if (m) return ok(res, { sell: { rate, providerIds: ['MOCKPROV'] }, buy: { rate: (Number(rate) * 1.01).toFixed(2), providerIds: ['MOCKPROV'] } });
    if (url.pathname === '/v1/institutions/NGN') return ok(res, MOCK_INSTITUTIONS);
    if (url.pathname === '/v2/verify-account' && req.method === 'POST') {
      if (!MOCK_INSTITUTIONS.some((i) => i.code === json.institution)) return send(res, 400, { status: 'error', message: 'Unsupported institution' });
      if (!/^\d{10}$/.test(json.accountIdentifier || '') || json.accountIdentifier.endsWith('0000')) return send(res, 400, { status: 'error', message: 'Account not found' });
      return ok(res, NAMES[Number(json.accountIdentifier.slice(-1)) % NAMES.length]);
    }
    if (url.pathname === '/v2/sender/orders' && req.method === 'POST') {
      const id = crypto.randomUUID();
      if (json.source?.type === 'crypto') {
        const w = ethers.Wallet.createRandom();
        const fiat = Number(json.amount);
        if (!(fiat > 0)) return send(res, 400, { status: 'error', message: 'Invalid amount' });
        const tokenAmount = (fiat / Number(rate)).toFixed(6);
        const fee = (Number(tokenAmount) * 0.005).toFixed(6); // 0.5% transaction fee
        const amountToTransfer = (Number(tokenAmount) + Number(fee)).toFixed(6);
        const o = { id, direction: 'offramp', status: 'initiated', amount: json.amount, reference: json.reference, recipient: json.destination.recipient, refundAddress: json.source.refundAddress, receiveAddress: w.address, receivePk: w.privateKey, amountToTransfer, amountToTransferUnits: ethers.parseUnits(amountToTransfer, 6), transactionFee: fee, rate, validUntil: new Date(Date.now() + 30 * 60000).toISOString() };
        orders.set(id, o);
        return ok(res, { id, status: 'initiated', providerAccount: { network: json.source.network, receiveAddress: w.address, validUntil: o.validUntil, amountToTransfer, currency: json.source.currency }, source: json.source, destination: json.destination, transactionFee: fee, rate });
      }
      const o = { id, direction: 'onramp', status: 'initiated', amount: json.amount, reference: json.reference, recipient: json.destination.recipient, rate };
      orders.set(id, o);
      return ok(res, { id, status: 'initiated', providerAccount: { institution: 'GTBINGLA', accountIdentifier: '0' + String(Math.floor(Math.random() * 1e9)).padStart(9, '0'), accountName: 'Paycrest Mock Collections', amountToTransfer: json.amount, currency: json.source.currency, validUntil: new Date(Date.now() + 30 * 60000).toISOString() } });
    }
    const g = url.pathname.match(/^\/v2\/sender\/orders\/([\w-]+)$/);
    if (g) { const o = orders.get(g[1]); if (!o) return send(res, 404, { status: 'error', message: 'Order not found' }); const { receivePk, amountToTransferUnits, ...pub } = o; return ok(res, pub); }
    return send(res, 404, { status: 'error', message: 'Not found' });
  });
  await new Promise((r) => server.listen(port, r));
  const url = `http://127.0.0.1:${server.address().port}`;
  /** Test helper: complete an on-ramp by delivering tokens (from the funder) to the order's address. */
  async function completeOnramp(id, tokenWithSigner) {
    const o = orders.get(id); const units = ethers.parseUnits((Number(o.amount) / Number(rate)).toFixed(6), 6);
    const tx = await tokenWithSigner.transfer(o.recipient.address, units); await tx.wait();
    o.status = 'settled'; o.txHash = tx.hash; o.amountToTransfer = ethers.formatUnits(units, 6);
    await webhook('payment_order.settled', o);
    return units;
  }
  return { url, orders, completeOnramp, setWebhookUrl: (u) => { webhookUrl = u; }, close: () => { if (timer) clearInterval(timer); return new Promise((r) => server.close(r)); } };
}
