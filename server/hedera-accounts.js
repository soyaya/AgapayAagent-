// Gives every new user their own Hedera testnet account at sign-up. The platform holds the key (custodial, testnet only):
// it is stored encrypted, shown to nobody, and the user can export it after re-entering their password.
// The operator account pays the account-creation fee and sends a small USDC starter balance.
import { Client, AccountId, PrivateKey, AccountCreateTransaction, TransferTransaction, Hbar, TokenId } from '@hashgraph/sdk';

export class HederaProvisioner {
  constructor({ operatorId, operatorKey, network = 'testnet', usdcTokenId = '0.0.429274', dripUsdc = 1, startHbar = 0.2 }) {
    this.network = network; this.usdcTokenId = usdcTokenId; this.dripUnits = Math.round(dripUsdc * 1e6); this.startHbar = startHbar;
    this.operatorId = AccountId.fromString(operatorId);
    this.client = (network === 'mainnet' ? Client.forMainnet() : Client.forTestnet());
    this.client.setOperator(this.operatorId, PrivateKey.fromStringECDSA(String(operatorKey).replace(/^0x/, '')));
    this.explorer = `https://hashscan.io/${network}`;
  }
  /** Create an ECDSA account with USDC auto-association and send the starter balance. Returns the secrets: the caller must encrypt the key. */
  async create() {
    const key = PrivateKey.generateECDSA();
    const tx = await new AccountCreateTransaction().setKeyWithoutAlias(key.publicKey).setInitialBalance(new Hbar(this.startHbar)).setMaxAutomaticTokenAssociations(10).execute(this.client);
    const receipt = await tx.getReceipt(this.client);
    const accountId = receipt.accountId.toString();
    let drip = null;
    if (this.dripUnits > 0) {
      try {
        const t = await new TransferTransaction().addTokenTransfer(TokenId.fromString(this.usdcTokenId), this.operatorId, -this.dripUnits).addTokenTransfer(TokenId.fromString(this.usdcTokenId), receipt.accountId, this.dripUnits).execute(this.client);
        await t.getReceipt(this.client); drip = this.dripUnits / 1e6;
      } catch (e) { drip = null; } // the account exists; the starter balance can be retried
    }
    return { accountId, evmAddress: '0x' + key.publicKey.toEvmAddress(), privateKeyHex: key.toStringRaw(), drip, createdTx: tx.transactionId.toString() };
  }
  /** Send USDC from a person's custody account (their own key signs and pays the fee). Returns the transaction id. */
  async transfer({ fromId, keyHex, toId, units }) {
    const client = this.network === 'mainnet' ? Client.forMainnet() : Client.forTestnet();
    try {
      client.setOperator(AccountId.fromString(fromId), PrivateKey.fromStringECDSA(String(keyHex).replace(/^0x/, '')));
      const usdc = TokenId.fromString(this.usdcTokenId);
      const tx = await new TransferTransaction().addTokenTransfer(usdc, AccountId.fromString(fromId), -units).addTokenTransfer(usdc, AccountId.fromString(toId), units).execute(client);
      await tx.getReceipt(client); // throws if the network rejects it (not associated, insufficient balance, ...)
      return tx.transactionId.toString();
    } finally { client.close(); }
  }
  close() { try { this.client.close(); } catch { /* ignore */ } }
}

export function provisionerFromEnv(env) {
  if (!env.HEDERA_OPERATOR_ID || !env.HEDERA_OPERATOR_KEY) return null;
  return new HederaProvisioner({ operatorId: env.HEDERA_OPERATOR_ID, operatorKey: env.HEDERA_OPERATOR_KEY, network: env.HEDERA_NETWORK || 'testnet', usdcTokenId: env.HEDERA_USDC_TOKEN || '0.0.429274', dripUsdc: Number(env.HEDERA_SIGNUP_DRIP_USDC ?? 1), startHbar: Number(env.HEDERA_SIGNUP_HBAR ?? 0.2) });
}
