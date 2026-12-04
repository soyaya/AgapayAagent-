// Copies contract ABIs (and bytecode for deploy scripts) from Hardhat artifacts into server/abi.
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const want = { AgapayTreasury: 'contracts/AgapayTreasury.sol', AgapayAttestations: 'contracts/AgapayAttestations.sol', MockUSDC: 'contracts/test/MockUSDC.sol', BalanceThresholdVerifier: 'contracts/zk/BalanceThresholdVerifier.sol', SolvencyVerifier: 'contracts/zk/SolvencyVerifier.sol', AgapayLendingPool: 'contracts/AgapayLendingPool.sol' };
for (const [name, src] of Object.entries(want)) {
  const f = path.join(root, 'contracts/artifacts', src, `${name}.json`);
  if (!fs.existsSync(f)) { console.warn(`skip ${name} (not compiled)`); continue; }
  const a = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(path.join(root, 'server/abi', `${name}.json`), JSON.stringify({ contractName: name, abi: a.abi, bytecode: a.bytecode }));
  console.log(`exported ${name}`);
}
