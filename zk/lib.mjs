// Agapay ZK toolkit: balance snapshots (Poseidon Merkle trees), proof generation and verification.
// Used by the server (platform side) and by businesses/lenders (prover/verifier side).
import * as snarkjs from 'snarkjs';
import { buildPoseidon } from 'circomlibjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'build');
export const THRESHOLD_DEPTH = 8; // 256 accounts per snapshot tree
export const SOLVENCY_N = 16;     // commitments per solvency batch (pad with zero balances)
export const FIELD = 21888242871839275617830492394598311451244672542440643478768227034449495552617n;

let P;
async function poseidon() { if (!P) P = await buildPoseidon(); return P; }
export async function hash(inputs) { const p = await poseidon(); return p.F.toObject(p(inputs.map(BigInt))); }
export const randomField = () => BigInt('0x' + crypto.randomBytes(31).toString('hex'));
export const available = () => fs.existsSync(path.join(BUILD, 'balance_threshold.zkey')) && fs.existsSync(path.join(BUILD, 'solvency.zkey'));

/** Merkle tree over `leaves`, padded with zeros to 2^depth. Returns root and a path generator. */
export async function merkle(leaves, depth) {
  const size = 2 ** depth;
  if (leaves.length > size) throw new Error(`Too many leaves for depth ${depth}`);
  const levels = [[...leaves.map(BigInt), ...Array(size - leaves.length).fill(0n)]];
  for (let d = 0; d < depth; d++) {
    const prev = levels[d]; const next = [];
    for (let i = 0; i < prev.length; i += 2) next.push(await hash([prev[i], prev[i + 1]]));
    levels.push(next);
  }
  return {
    root: levels[depth][0],
    path(index) {
      const pathElements = []; const pathIndices = [];
      let idx = index;
      for (let d = 0; d < depth; d++) { pathElements.push(levels[d][idx ^ 1]); pathIndices.push(idx & 1); idx >>= 1; }
      return { pathElements, pathIndices };
    },
  };
}

/**
 * Platform side: build a private balance snapshot. Each entry: { accountId, balance (bigint, base units) }.
 * Returns the public root plus, per account, the private "credential" the business needs to prove facts.
 */
export async function buildBalanceSnapshot(entries, secrets = {}) {
  const creds = [];
  const leaves = [];
  for (const [i, e] of entries.entries()) {
    const accountSecret = secrets[e.accountId] ?? randomField();
    const salt = randomField();
    const key = await hash([accountSecret]);
    leaves.push(await hash([key, e.balance, salt]));
    creds.push({ accountId: e.accountId, index: i, balance: BigInt(e.balance), salt, accountSecret });
  }
  const tree = await merkle(leaves, THRESHOLD_DEPTH);
  for (const c of creds) Object.assign(c, tree.path(c.index));
  return { root: tree.root, credentials: creds };
}

/** Business side: prove balance >= threshold for a given context (e.g. hash of lender + request id). */
export async function proveThreshold(cred, root, threshold, context) {
  if (BigInt(threshold) > cred.balance) throw new Error('Balance is below the threshold; no valid proof exists');
  const input = {
    root: root.toString(), threshold: BigInt(threshold).toString(), context: BigInt(context).toString(),
    accountSecret: cred.accountSecret.toString(), balance: cred.balance.toString(), salt: cred.salt.toString(),
    pathElements: cred.pathElements.map(String), pathIndices: cred.pathIndices.map(String),
  };
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, path.join(BUILD, 'balance_threshold_js/balance_threshold.wasm'), path.join(BUILD, 'balance_threshold.zkey'));
  return { proof, publicSignals };
}

/** Platform side: prove Σ balances <= reserves over a committed batch. */
export async function proveSolvency(balances, reserves) {
  if (balances.length > SOLVENCY_N) throw new Error(`At most ${SOLVENCY_N} balances per batch`);
  const bal = [...balances.map(BigInt), ...Array(SOLVENCY_N - balances.length).fill(0n)];
  const salts = bal.map(() => randomField());
  const commitments = [];
  for (let i = 0; i < SOLVENCY_N; i++) commitments.push(await hash([bal[i], salts[i]]));
  const tree = await merkle(commitments, 4);
  const input = { commitmentsRoot: tree.root.toString(), reserves: BigInt(reserves).toString(), balances: bal.map(String), salts: salts.map(String) };
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, path.join(BUILD, 'solvency_js/solvency.wasm'), path.join(BUILD, 'solvency.zkey'));
  // Each customer receives their own (balance, salt, index, path) to check inclusion against commitmentsRoot.
  const inclusion = bal.slice(0, balances.length).map((b, i) => ({ index: i, balance: b, salt: salts[i], ...tree.path(i) }));
  return { proof, publicSignals, commitmentsRoot: tree.root, inclusion };
}

/** Customer side: verify that my balance was included in a solvency batch. */
export async function verifyInclusion(item, commitmentsRoot) {
  let cur = await hash([item.balance, item.salt]);
  for (let d = 0; d < item.pathElements.length; d++) {
    cur = item.pathIndices[d] ? await hash([item.pathElements[d], cur]) : await hash([cur, item.pathElements[d]]);
  }
  return cur === BigInt(commitmentsRoot);
}

const vkeys = {};
export async function verify(kind, proof, publicSignals) {
  vkeys[kind] ||= JSON.parse(fs.readFileSync(path.join(BUILD, `${kind}.vkey.json`), 'utf8'));
  return snarkjs.groth16.verify(vkeys[kind], publicSignals, proof);
}

/** Convert a snarkjs proof to the calldata tuple expected by the Solidity verifiers. */
export function toCalldata(proof) {
  return {
    a: [proof.pi_a[0], proof.pi_a[1]],
    b: [[proof.pi_b[0][1], proof.pi_b[0][0]], [proof.pi_b[1][1], proof.pi_b[1][0]]],
    c: [proof.pi_c[0], proof.pi_c[1]],
  };
}

export const contextFor = async (...parts) => hash(parts.map((p) => BigInt('0x' + crypto.createHash('sha256').update(String(p)).digest('hex').slice(0, 60))));
