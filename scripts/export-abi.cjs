// Copies contract ABIs (and bytecode for deploy scripts) from Hardhat artifacts into server/abi.
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const want = { AgapayTreasury: 'contracts/AgapayTreasury.sol', AgapayAttestations: 'contracts/AgapayAttestations.sol', MockUSDC: 'contracts/test/MockUSDC.sol', BalanceThresholdVerifier: 'contracts/zk/BalanceThresholdVerifier.sol', SolvencyVerifier: 'contracts/zk/SolvencyVerifier.sol', AgapayLendingPool: 'contracts/AgapayLendingPool.sol', AgapayMandateVault: 'contracts/hedera/AgapayMandateVault.sol', MockSaucerSwapV2: 'contracts/hedera/mocks/MockSaucerSwapV2.sol', MockBonzoPool: 'contracts/hedera/mocks/MockBonzo.sol', MockBonzoOracle: 'contracts/hedera/mocks/MockBonzo.sol', MockBonzoPositionToken: 'contracts/hedera/mocks/MockBonzo.sol', MockERC20: 'contracts/hedera/mocks/MockERC20.sol', MockUSDC3009: 'contracts/hedera/mocks/MockUSDC3009.sol', AgentIdentityRegistry: 'contracts/hedera/AgentIdentityRegistry.sol', TestnetPriceFeed: 'contracts/hedera/TestnetPriceFeed.sol' };
for (const [name, src] of Object.entries(want)) {
  const f = path.join(root, 'contracts/artifacts', src, `${name}.json`);
  if (!fs.existsSync(f)) { console.warn(`skip ${name} (not compiled)`); continue; }
  const a = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(path.join(root, 'server/abi', `${name}.json`), JSON.stringify({ contractName: name, abi: a.abi, bytecode: a.bytecode }));
  console.log(`exported ${name}`);
}
