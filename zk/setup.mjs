// Groth16 trusted setup for Agapay's circuits, then export verification keys and Solidity verifiers.
//   node zk/setup.mjs            (circuits must be compiled into zk/build first: npm run zk:compile)
//
// SECURITY NOTE: this script runs a single-party Powers-of-Tau, which is fine for development and
// testnets. For mainnet, replace build/pot14_final.ptau with the output of the public multi-party
// Perpetual Powers of Tau ceremony, and run a multi-party phase-2 contribution round per circuit.
import * as snarkjs from 'snarkjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ZK = path.dirname(fileURLToPath(import.meta.url));
const B = (f) => path.join(ZK, 'build', f);
const rand = () => crypto.randomBytes(32).toString('hex');
const logger = { info() {}, debug() {}, warn: console.warn, error: console.error };

async function ptau(power) {
  const final = B(`pot${power}_final.ptau`);
  if (fs.existsSync(final)) return final;
  console.log(`powers of tau 2^${power}…`);
  await snarkjs.powersOfTau.newAccumulator(await curve(), power, B('pot_0.ptau'), logger);
  await snarkjs.powersOfTau.contribute(B('pot_0.ptau'), B('pot_1.ptau'), 'agapay-1', rand(), logger);
  await snarkjs.powersOfTau.beacon(B('pot_1.ptau'), B('pot_beacon.ptau'), 'agapay-beacon', rand(), 10, logger);
  await snarkjs.powersOfTau.preparePhase2(B('pot_beacon.ptau'), final, logger);
  for (const f of ['pot_0.ptau', 'pot_1.ptau', 'pot_beacon.ptau']) fs.rmSync(B(f));
  return final;
}
let _curve;
async function curve() { if (!_curve) { const { getCurveFromName } = await import('ffjavascript'); _curve = await getCurveFromName('bn128'); } return _curve; }

async function circuit(name, contractName, ptauFile) {
  console.log(`groth16 setup: ${name}`);
  await snarkjs.zKey.newZKey(B(`${name}.r1cs`), ptauFile, B(`${name}_0.zkey`), logger);
  await snarkjs.zKey.contribute(B(`${name}_0.zkey`), B(`${name}_1.zkey`), 'agapay-phase2', rand(), logger);
  await snarkjs.zKey.beacon(B(`${name}_1.zkey`), B(`${name}.zkey`), 'agapay-phase2-beacon', rand(), 10, logger);
  fs.rmSync(B(`${name}_0.zkey`)); fs.rmSync(B(`${name}_1.zkey`));
  const ok = await snarkjs.zKey.verifyFromR1cs(B(`${name}.r1cs`), ptauFile, B(`${name}.zkey`), logger);
  if (!ok) throw new Error(`zkey verification failed for ${name}`);
  const vkey = await snarkjs.zKey.exportVerificationKey(B(`${name}.zkey`), logger);
  fs.writeFileSync(B(`${name}.vkey.json`), JSON.stringify(vkey, null, 1));
  const templates = { groth16: fs.readFileSync(path.join(ZK, '../node_modules/snarkjs/templates/verifier_groth16.sol.ejs'), 'utf8') };
  let sol = await snarkjs.zKey.exportSolidityVerifier(B(`${name}.zkey`), templates, logger);
  sol = sol.replace(/contract Groth16Verifier/, `contract ${contractName}`).replace(/pragma solidity [^;]+;/, 'pragma solidity 0.8.24;');
  fs.writeFileSync(path.join(ZK, '../contracts/zk', `${contractName}.sol`), sol);
}

fs.mkdirSync(path.join(ZK, '../contracts/zk'), { recursive: true });
// balance_threshold ≈ 5.4k constraints → 2^14; solvency ≈ 17.2k → 2^15
const done = (name) => fs.existsSync(B(`${name}.zkey`)) && fs.existsSync(B(`${name}.vkey.json`));
if (!done('balance_threshold')) await circuit('balance_threshold', 'BalanceThresholdVerifier', await ptau(14));
if (!done('solvency')) await circuit('solvency', 'SolvencyVerifier', await ptau(15));
await (await curve()).terminate();
console.log('ZK setup complete');
process.exit(0);
