// Agent Payment Interface (master spec §48–53, §113): one interface, protocol adapters behind it.
// x402 v2 via the official SDK. On Hedera the `exact` scheme moves USDC (HTS 0.0.429274 on testnet)
// with a facilitator paying fees; locally the same SDK runs with the EVM `exact` scheme (EIP-3009 USDC)
// and an in-process facilitator, so the selling and buying code paths are identical and testable.
import { x402ResourceServer, HTTPFacilitatorClient } from '@x402/core/server';
import { x402Client } from '@x402/core/client';
import { x402HTTPClient, encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from '@x402/core/http';

export class AgentPayments {
  constructor({ kind, network, asset, decimals, payTo, resourceServer, httpClient, explorer, payerId, log = () => {} }) {
    Object.assign(this, { kind, network, asset, decimals, payTo, resourceServer, httpClient, explorer, payerId, log });
  }

  /** Hedera testnet/mainnet: ExactHederaScheme + public facilitator (x402.org / Blocky402 / Ax402). */
  static async hedera({ caip2, facilitatorUrl, agentAccountId, agentKey, usdcTokenId, explorer, log }) {
    const { ExactHederaScheme: ServerScheme } = await import('@x402/hedera/exact/server');
    const { ExactHederaScheme: ClientScheme } = await import('@x402/hedera/exact/client');
    const { createClientHederaSigner, PrivateKey } = await import('@x402/hedera');
    const rs = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl })).register(caip2, new ServerScheme());
    await rs.initialize();
    const signer = createClientHederaSigner(agentAccountId, PrivateKey.fromStringECDSA(agentKey.replace(/^0x/, '')), { network: caip2 });
    const http = new x402HTTPClient(x402Client.fromConfig({ schemes: [{ network: 'hedera:*', client: new ClientScheme(signer) }], spendControls: { maxAmountPerPayment: '$0.25' } }));
    return new AgentPayments({ kind: 'x402-hedera', network: caip2, asset: usdcTokenId, decimals: 6, payTo: agentAccountId, resourceServer: rs, httpClient: http, explorer, payerId: agentAccountId, log });
  }

  /** Local chain: ExactEvmScheme + in-process facilitator (same SDK; clearly labelled simulated). */
  static async local({ rpcUrl, usdcAddress, payTo, buyerKey, facilitatorKey, log }) {
    const { x402Facilitator } = await import('@x402/core/facilitator');
    const evm = await import('@x402/evm');
    const { ExactEvmScheme: ServerScheme } = await import('@x402/evm/exact/server');
    const { ExactEvmScheme: FacScheme } = await import('@x402/evm/exact/facilitator');
    const { createWalletClient, http, publicActions } = await import('viem');
    const { privateKeyToAccount } = await import('viem/accounts');
    const { hardhat } = await import('viem/chains');
    const chain = { ...hardhat, rpcUrls: { default: { http: [rpcUrl] } } };
    const w = createWalletClient({ account: privateKeyToAccount(facilitatorKey), chain, transport: http(rpcUrl) }).extend(publicActions);
    const facSigner = evm.toFacilitatorEvmSigner({ ...w, address: w.account.address, readContract: (a) => w.readContract(a), verifyTypedData: (a) => w.verifyTypedData(a), writeContract: (a) => w.writeContract(a), sendTransaction: (a) => w.sendTransaction(a), waitForTransactionReceipt: (a) => w.waitForTransactionReceipt(a), getCode: (a) => w.getCode(a) });
    const fac = new x402Facilitator().register('eip155:31337', new FacScheme(facSigner));
    const rs = new x402ResourceServer({ verify: (p, r) => fac.verify(p, r), settle: (p, r) => fac.settle(p, r), getSupported: async () => fac.getSupported() }).register('eip155:31337', new ServerScheme());
    await rs.initialize();
    const buyer = privateKeyToAccount(buyerKey);
    const httpc = new x402HTTPClient(x402Client.fromConfig({ schemes: [{ network: 'eip155:*', client: new evm.ExactEvmScheme(evm.toClientEvmSigner(buyer)) }], spendControls: { allowedAssets: [{ network: 'eip155:31337', asset: usdcAddress, maxAmountPerPayment: '250000' }] } }));
    return new AgentPayments({ kind: 'x402-local', network: 'eip155:31337', asset: usdcAddress, decimals: 6, payTo, resourceServer: rs, httpClient: httpc, explorer: null, payerId: buyer.address, log });
  }

  /** A client for a CUSTOMER of the agent (tests / demo buyer). */
  static async localBuyer({ usdcAddress, buyerKey, maxAmount = '1000000' }) {
    const evm = await import('@x402/evm');
    const { privateKeyToAccount } = await import('viem/accounts');
    return new x402HTTPClient(x402Client.fromConfig({ schemes: [{ network: 'eip155:*', client: new evm.ExactEvmScheme(evm.toClientEvmSigner(privateKeyToAccount(buyerKey))) }], spendControls: { allowedAssets: [{ network: 'eip155:31337', asset: usdcAddress, maxAmountPerPayment: maxAmount }] } }));
  }

  txUrl(id) { return this.explorer && id ? `${this.explorer}/transaction/${id}` : null; }
  extra() { return this.kind === 'x402-local' ? { name: 'USD Coin', version: '2' } : undefined; }

  // ------------------------------------------------------------------ selling (resource server)
  async paymentRequired(resourceUrl, description, amount) {
    const reqs = await this.resourceServer.buildPaymentRequirements({ scheme: 'exact', network: this.network, payTo: this.payTo, price: { amount: String(amount), asset: this.asset, ...(this.extra() ? { extra: this.extra() } : {}) }, maxTimeoutSeconds: 120 });
    const pr = await this.resourceServer.createPaymentRequiredResponse(reqs, { url: resourceUrl, description, mimeType: 'application/json' });
    return { reqs, body: pr, header: encodePaymentRequiredHeader(pr) };
  }
  /** Verify, then settle. Returns { ok, payer, transaction, response header } — service runs only if ok. */
  async settle(signatureHeader, reqs) {
    let payload; try { payload = decodePaymentSignatureHeader(signatureHeader); } catch { return { ok: false, error: 'Malformed PAYMENT-SIGNATURE header' }; }
    const match = this.resourceServer.findMatchingRequirements(reqs, payload);
    if (!match) return { ok: false, error: 'Payment does not match the requirements (amount, asset, network or payee)' };
    const v = await this.resourceServer.verifyPayment(payload, match);
    if (!v.isValid) return { ok: false, error: `Payment invalid: ${v.invalidReason || 'unknown'}` };
    const st = await this.resourceServer.settlePayment(payload, match);
    if (!st.success || !st.transaction) return { ok: false, error: `Settlement failed: ${st.errorReason || 'unknown'}` };
    return { ok: true, payer: st.payer || v.payer, transaction: st.transaction, network: st.network || this.network, amount: Number(match.amount), header: encodePaymentResponseHeader(st) };
  }

  // ------------------------------------------------------------------ buying (agent pays for its inputs)
  async buy(url, init = {}) {
    const first = await fetch(url, init);
    if (first.status !== 402) return { paid: false, status: first.status, body: await first.json().catch(() => null) };
    const body = await first.json().catch(() => ({}));
    const pr = this.httpClient.getPaymentRequiredResponse((n) => first.headers.get(n), body);
    const payload = await this.httpClient.createPaymentPayload(pr); // spend controls enforced here by the SDK
    const res = await fetch(url, { ...init, headers: { ...(init.headers || {}), ...this.httpClient.encodePaymentSignatureHeader(payload) } });
    const settle = (() => { try { return this.httpClient.getPaymentSettleResponse((n) => res.headers.get(n)); } catch { return null; } })();
    const data = await res.json().catch(() => null);
    const accepted = pr.accepts?.[0] || {};
    return { paid: res.ok && !!settle?.transaction, status: res.status, body: data, payment: { transaction: settle?.transaction || null, amount: Number(accepted.amount || 0), asset: accepted.asset, payTo: accepted.payTo, network: accepted.network } };
  }
}
