// Private payment-capacity proofs: "this business can pay ≥ X after all its other commitments", proven
// in zero knowledge (Groth16, the balance_threshold circuit) against a snapshot the agent builds from
// verified on-chain state and anchors to HCS. The proof is bound to (grant, amount, invoice ref), so it
// cannot be replayed for another counterparty, amount or invoice. The exact balance is never revealed.
import crypto from 'node:crypto';

export async function issueCapacityProof({ app, hcs, grant, amount, ref }) {
  const zk = await import('../../zk/lib.mjs');
  if (!zk.available()) throw new Error('ZK circuits are not built (npm run zk:setup)');
  const eng = app.eng;
  // Snapshot over every agent treasury; the platform keeps each account's secret.
  const treasuries = eng.s.agentTreasuries || [];
  const secrets = (eng.s.zkCapacitySecrets ||= {});
  for (const t of treasuries) secrets[t.accountId] ||= BigInt('0x' + crypto.randomBytes(31).toString('hex')).toString();
  const entries = treasuries.map((t) => ({ accountId: t.accountId, balance: BigInt(eng.coverableAmount(t.accountId)) }));
  const snap = await zk.buildBalanceSnapshot(entries, Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, BigInt(v)])));
  const cred = snap.credentials.find((c) => c.accountId === grant.accountId);
  if (cred.balance < BigInt(amount)) return { ok: false };
  const context = await zk.contextFor(grant.id, amount, ref);
  const anchor = await hcs.publish({ t: 'agapay.capacity-root', v: 1, root: snap.root.toString(), n: entries.length, at: new Date().toISOString() });
  const { proof, publicSignals } = await zk.proveThreshold(cred, snap.root, BigInt(amount), context);
  return { ok: true, proof, publicSignals, root: snap.root.toString(), anchor, statement: { grant: grant.id, counterparty: grant.counterparty, amount, asset: 'USDC', ref } };
}

/** Anyone can verify: the Groth16 proof, the public statement, and that the root was anchored by the agent. */
export async function verifyCapacityProof({ hcs, proof, publicSignals, statement, anchoredRoots }) {
  const zk = await import('../../zk/lib.mjs');
  const [root, threshold, context] = publicSignals.map(String);
  const expected = (await zk.contextFor(statement.grant, statement.amount, statement.ref)).toString();
  const checks = {
    proof: await zk.verify('balance_threshold', proof, publicSignals),
    amount: threshold === String(statement.amount),
    boundToStatement: context === expected,
    rootAnchored: anchoredRoots.has(root),
  };
  return { valid: Object.values(checks).every(Boolean), checks, hcsTopic: hcs?.topicId || null };
}
