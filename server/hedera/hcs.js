// Decision and economic audit trail on the Hedera Consensus Service (master spec §59, §137, OD-013).
// Each message anchors the SHA-256 of a full decision record (kept in Agapay's database), so anyone can
// check a stored decision against its consensus-timestamped, ordered HCS entry on HashScan.
import { createHash } from 'node:crypto';

const MAX = 1000; // stay inside one HCS chunk (1024 bytes)
const encode = (msg) => { const s = JSON.stringify(msg); if (Buffer.byteLength(s) > MAX) throw new Error(`HCS message too large (${Buffer.byteLength(s)} bytes)`); return s; };

/** Real HCS via the Hedera SDK. */
export class HederaHcs {
  constructor({ client, topicId, explorer, log = () => {} }) { this.client = client; this.topicId = topicId; this.explorer = explorer; this.log = log; this.kind = 'hcs'; }
  static async create({ network, operatorId, operatorKey, topicId, memo = 'Agapay agent decisions', explorer, log }) {
    const sdk = await import('@hashgraph/sdk');
    const client = (network === 'mainnet' ? sdk.Client.forMainnet() : sdk.Client.forTestnet()).setOperator(sdk.AccountId.fromString(operatorId), sdk.PrivateKey.fromStringECDSA(operatorKey.replace(/^0x/, '')));
    let id = topicId;
    if (!id) {
      const tx = await new sdk.TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(client.operatorPublicKey).execute(client);
      id = (await tx.getReceipt(client)).topicId.toString();
      log(`created HCS topic ${id}`);
    }
    const h = new HederaHcs({ client, topicId: id, explorer, log }); h.sdk = sdk; return h;
  }
  async publish(msg) {
    const { TopicMessageSubmitTransaction } = this.sdk;
    const resp = await new TopicMessageSubmitTransaction().setTopicId(this.topicId).setMessage(encode(msg)).execute(this.client);
    const r = await resp.getReceipt(this.client);
    const txId = resp.transactionId.toString();
    return { kind: 'hcs', topicId: this.topicId, sequenceNumber: Number(r.topicSequenceNumber), runningHash: Buffer.from(r.topicRunningHash).toString('hex'), txId, url: this.explorer ? `${this.explorer}/topic/${this.topicId}` : null, txUrl: this.explorer ? `${this.explorer}/transaction/${txId}` : null, simulated: false };
  }
}

/** Local stand-in: an ordered, hash-chained log with the same shape (clearly marked as simulated). */
export class LocalHcs {
  constructor({ topicId = 'local-topic', state, persist = () => {} } = {}) { this.topicId = topicId; this.state = state || { seq: 0, runningHash: '00'.repeat(48), messages: [] }; this.persist = persist; this.kind = 'local'; }
  async publish(msg) {
    const body = encode(msg);
    const seq = this.state.seq + 1;
    const runningHash = createHash('sha384').update(Buffer.from(this.state.runningHash, 'hex')).update(String(seq)).update(body).digest('hex');
    this.state = { seq, runningHash, messages: [...this.state.messages.slice(-999), { seq, at: new Date().toISOString(), body, runningHash }] };
    await this.persist(this.state);
    return { kind: 'local', topicId: this.topicId, sequenceNumber: seq, runningHash, txId: `local-${seq}`, url: null, txUrl: null, simulated: true };
  }
  messages() { return this.state.messages; }
}

export const digest = (obj) => createHash('sha256').update(typeof obj === 'string' ? obj : JSON.stringify(obj)).digest('hex');
