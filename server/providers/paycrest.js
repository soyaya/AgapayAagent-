// Paycrest Sender API client (https://docs.paycrest.io). Off-ramp: stablecoin → local bank payout.
// On-ramp: local bank transfer → stablecoin delivered on-chain.
//   Auth: `API-Key` header. Webhooks: HMAC-SHA256 of the raw body with the API secret, hex,
//   in `X-Paycrest-Signature`. Paycrest runs on mainnet only; use the mock for development.
import crypto from 'node:crypto';

export class PaycrestError extends Error {
  constructor(message, { status, retryable = false, body } = {}) { super(message); this.status = status; this.retryable = retryable; this.body = body; }
}

export class PaycrestClient {
  constructor({ apiKey, apiSecret, baseUrl = 'https://api.paycrest.io', network = 'base', token = 'USDC', fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
    if (!apiKey) throw new Error('PAYCREST_API_KEY is required');
    Object.assign(this, { apiKey, apiSecret, baseUrl: baseUrl.replace(/\/$/, ''), network, token, fetchImpl, timeoutMs });
  }

  async request(method, path, body) {
    let res;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method, headers: { 'API-Key': this.apiKey, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new PaycrestError(`Paycrest unreachable: ${e.message}`, { retryable: true });
    }
    let json = null; try { json = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok || (json && json.status && json.status !== 'success')) {
      throw new PaycrestError(json?.message || `Paycrest HTTP ${res.status}`, { status: res.status, retryable: res.status >= 500 || res.status === 429, body: json });
    }
    return json?.data;
  }

  /** Sell (off-ramp) rate: fiat per token, as a decimal string. */
  async rate(amount, fiat = 'NGN', side = 'sell') {
    const data = await this.request('GET', `/v2/rates/${this.network}/${this.token}/${amount}/${fiat}?side=${side}`);
    const r = data?.[side]?.rate ?? data?.rate ?? data;
    if (!r || Number.isNaN(Number(r))) throw new PaycrestError('Unexpected rate response', { body: data });
    return String(r);
  }

  async institutions(currency = 'NGN') { return this.request('GET', `/v1/institutions/${currency}`); }

  /** Returns the resolved account name, or null when name lookup is unavailable for the corridor. */
  async verifyAccount(institution, accountIdentifier) {
    const data = await this.request('POST', '/v2/verify-account', { institution, accountIdentifier });
    return typeof data === 'string' && data !== 'OK' ? data : (data?.accountName || null);
  }

  /** Off-ramp order for an exact fiat amount. Response includes providerAccount.receiveAddress/amountToTransfer. */
  async createOfframpOrder({ fiatAmount, currency = 'NGN', institution, accountIdentifier, accountName, memo, reference, refundAddress }) {
    return this.request('POST', '/v2/sender/orders', {
      amount: String(fiatAmount), amountIn: 'fiat', reference,
      source: { type: 'crypto', currency: this.token, network: this.network, refundAddress },
      destination: { type: 'fiat', currency, recipient: { institution, accountIdentifier, accountName, memo: memo || 'Agapay payment' } },
    });
  }

  /** On-ramp: the business pays fiat into providerAccount; tokens are delivered to `address`. */
  async createOnrampOrder({ fiatAmount, currency = 'NGN', address, refundAccount, kyc, reference }) {
    return this.request('POST', '/v2/sender/orders', {
      amount: String(fiatAmount), amountIn: 'fiat', reference,
      source: { type: 'fiat', currency, refundAccount, kyc },
      destination: { type: 'crypto', currency: this.token, recipient: { address, network: this.network } },
    });
  }

  async getOrder(id) { return this.request('GET', `/v2/sender/orders/${encodeURIComponent(id)}`); }

  /** Verify a webhook exactly as Paycrest documents (raw bytes, HMAC-SHA256 hex, timing-safe). */
  verifyWebhook(rawBody, signature) { return verifyPaycrestSignature(rawBody, signature, this.apiSecret); }
}

export function verifyPaycrestSignature(rawBody, signature, secret) {
  const sig = (signature && String(signature).trim().toLowerCase()) || '';
  const key = String(secret || '').trim();
  if (!sig || !key) return false;
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const computed = crypto.createHmac('sha256', key).update(buf).digest('hex');
  if (computed.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(sig));
}

export function signPaycrestBody(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}
