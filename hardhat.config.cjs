// Hardhat config. Compiles with the npm-packaged solc-js (exact 0.8.24), so builds work offline
// and are reproducible; no compiler download is needed.
require('@nomicfoundation/hardhat-ethers');
require('@nomicfoundation/hardhat-chai-matchers');
const { subtask } = require('hardhat/config');
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require('hardhat/builtin-tasks/task-names');

subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args, hre, runSuper) => {
  if (args.solcVersion === '0.8.24') {
    return { compilerPath: require.resolve('solc/soljson.js'), isSolcJs: true, version: '0.8.24', longVersion: '0.8.24+commit.e11b9ed9' };
  }
  return runSuper();
});

const accounts = process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [];

module.exports = {
  solidity: { version: '0.8.24', settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun' } },
  paths: { sources: './contracts', tests: './test/contracts', artifacts: './contracts/artifacts', cache: './contracts/cache' },
  networks: {
    // Like Hedera, the local node records reverted transactions (status 0) instead of refusing them.
    hardhat: process.env.HH_RECORD_REVERTS === '1' ? { throwOnTransactionFailures: false } : {},
    hederaTestnet: { url: process.env.HEDERA_RPC_URL || 'https://testnet.hashio.io/api', accounts, chainId: 296 },
    localhost: { url: 'http://127.0.0.1:8545' },
    sepolia: { url: process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com', accounts, chainId: 11155111 },
    arbitrumSepolia: { url: process.env.ARBITRUM_SEPOLIA_RPC_URL || 'https://sepolia-rollup.arbitrum.io/rpc', accounts, chainId: 421614 },
    arbitrum: { url: process.env.ARBITRUM_RPC_URL || 'https://arb1.arbitrum.io/rpc', accounts, chainId: 42161 },
    base: { url: process.env.BASE_RPC_URL || 'https://mainnet.base.org', accounts, chainId: 8453 },
  },
};
