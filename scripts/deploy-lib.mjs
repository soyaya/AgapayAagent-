// Deploys the Agapay contract suite with plain ethers (works against any EVM RPC: local node, Sepolia, Arbitrum, Base).
import { ethers } from 'ethers';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ABI = path.join(path.dirname(fileURLToPath(import.meta.url)), '../server/abi');
const art = (n) => JSON.parse(fs.readFileSync(path.join(ABI, `${n}.json`), 'utf8'));
const has = (n) => fs.existsSync(path.join(ABI, `${n}.json`));

/**
 * @param signer   deployer (becomes admin unless `admin` given)
 * @param opts.usdc        existing USDC address (omit on test networks to deploy MockUSDC with a public faucet)
 * @param opts.operator    Agapay backend operator address (gets ATTESTOR role; users grant it capped mandates)
 * @param opts.lendingDesk address with LENDING_ROLE (attests loan eligibility)
 */
export async function deployAgapay(signer, { usdc, admin, pauser, operator, lendingDesk, log = console.log } = {}) {
  const deployer = await signer.getAddress();
  admin ||= deployer; pauser ||= admin;
  const deploy = async (name, args) => {
    const a = art(name);
    const f = new ethers.ContractFactory(a.abi, a.bytecode, signer);
    const c = await f.deploy(...args);
    await c.waitForDeployment();
    const addr = await c.getAddress();
    log(`  ${name.padEnd(26)} ${addr}`);
    return { contract: c, address: addr, tx: c.deploymentTransaction()?.hash };
  };
  const out = { chainId: Number((await signer.provider.getNetwork()).chainId), deployer, admin, pauser, operator: operator || null, deployedAt: new Date().toISOString(), contracts: {} };
  if (!usdc) { const m = await deploy('MockUSDC', []); usdc = m.address; out.contracts.MockUSDC = m.address; out.mockUsdc = true; }
  out.usdc = usdc;
  const t = await deploy('AgapayTreasury', [usdc, admin, pauser]);
  out.contracts.AgapayTreasury = t.address; out.startBlock = (await signer.provider.getTransactionReceipt(t.tx)).blockNumber;
  if (has('BalanceThresholdVerifier') && has('SolvencyVerifier')) {
    const tv = await deploy('BalanceThresholdVerifier', []);
    const sv = await deploy('SolvencyVerifier', []);
    const at = await deploy('AgapayAttestations', [admin, tv.address, sv.address, t.address]);
    Object.assign(out.contracts, { BalanceThresholdVerifier: tv.address, SolvencyVerifier: sv.address, AgapayAttestations: at.address });
    if (operator && admin === deployer) await (await at.contract.grantRole(await at.contract.ATTESTOR_ROLE(), operator)).wait();
  }
  if (lendingDesk && admin === deployer) await (await t.contract.grantRole(await t.contract.LENDING_ROLE(), lendingDesk)).wait();
  if (has('AgapayLendingPool')) {
    const pool = await deploy('AgapayLendingPool', [t.address, ethers.id('agapay:liquidity-pool:1'), lendingDesk || admin]);
    out.contracts.AgapayLendingPool = pool.address;
  }
  return out;
}
