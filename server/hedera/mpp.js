// Machine Payments Protocol adapter (master spec §52: one Agent Payment Interface, separate adapters).
// Uses the official mppx SDK with the EVM `charge` method (EIP-3009 USDC): HTTP 402 + WWW-Authenticate:
// Payment challenge → Authorization: Payment credential → settlement on-chain → Payment-Receipt.
// Hedera's HTS USDC has no EIP-3009, so on Hedera the agent sells over x402; MPP serves EVM networks.
import { ethers } from 'ethers';
import { loadArtifact } from '../chain.js';

export class MppPayments {
  constructor({ server, client, chainId, currency, decimals, recipient, explorer = null }) { Object.assign(this, { server, client, chainId, currency, decimals, recipient, explorer, kind: 'mpp-evm' }); this.lastPayer = new Map(); }
  static async create({ chainId, currency, decimals = 6, domain = { name: 'USD Coin', version: '2' }, recipient, settlerSigner, buyerKey = null, secretKey, explorer = null }) {
    const S = await import('mppx/server');
    const token = new ethers.Contract(currency, loadArtifact('MockUSDC3009').abi, settlerSigner);
    const self = new MppPayments({ chainId, currency, decimals, recipient, explorer });
    self.server = S.Mppx.create({
      secretKey,
      methods: [S.evm.charge({ currency, chainId, decimals, authorization: domain, recipient,
        settle: async ({ payload, credential }) => {
          const tx = await token['transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)'](payload.from, payload.to, payload.value, payload.validAfter, payload.validBefore, payload.nonce, payload.signature);
          const rc = await tx.wait();
          if (rc.status !== 1) throw new Error('settlement reverted');
          self.lastPayer.set(tx.hash, { from: payload.from, value: Number(payload.value), challenge: credential?.challenge?.id });
          return { reference: tx.hash };
        } })],
    });
    if (buyerKey) {
      const C = await import('mppx/client'); const { privateKeyToAccount } = await import('viem/accounts');
      self.client = C.Mppx.create({ polyfill: false, methods: [C.evm({ account: privateKeyToAccount(buyerKey), authorization: domain, currencies: [currency], networks: [chainId], decimals, maxAmount: '1' })] });
    }
    return self;
  }
  /** Gate a Node request. Returns { paid:false, response } with the 402 challenge, or { paid:true, reference, payer, amount, wrap }. */
  async gate(req, { amount, description }) {
    const url = `http://${req.headers.host}${req.url}`;
    const r = await this.server.charge({ amount: String(amount / 10 ** this.decimals), description })(new Request(url, { method: req.method, headers: req.headers }));
    if (r.status === 402) return { paid: false, response: r.challenge };
    const probe = r.withReceipt(Response.json({}));
    const receipt = probe.headers.get('payment-receipt');
    let reference = null; try { reference = JSON.parse(Buffer.from(receipt, 'base64url').toString()).reference; } catch { /* opaque */ }
    const info = this.lastPayer.get(reference) || {};
    return { paid: true, reference, payer: info.from, amount: info.value ?? amount, wrap: (body) => r.withReceipt(Response.json(body)) };
  }
  async buy(url) { const res = await this.client.fetch(url); return { status: res.status, receipt: res.headers.get('payment-receipt'), body: await res.json().catch(() => null) }; }
}

export async function sendFetchResponse(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}
