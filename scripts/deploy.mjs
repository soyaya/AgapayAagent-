#!/usr/bin/env node
// Deploy Agapay contracts to an EVM network.
//
//   DEPLOYER_PRIVATE_KEY=0x… RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
//   OPERATOR_ADDRESS=0x… node scripts/deploy.mjs --name sepolia [--usdc 0x…]
//
// Writes deployments/<name>.json and prints the server environment to use.
// On test networks omit --usdc to deploy MockUSDC (with an open faucet) so the full flow can be exercised.
import { ethers } from 'ethers';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployAgapay } from './deploy-lib.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : acc), []));
const rpc = args.rpc || process.env.RPC_URL;
const key = process.env.DEPLOYER_PRIVATE_KEY;
const name = args.name || 'network';
if (!rpc || !key) { console.error('Set RPC_URL (or --rpc) and DEPLOYER_PRIVATE_KEY'); process.exit(1); }

const provider = new ethers.JsonRpcProvider(rpc);
const signer = new ethers.Wallet(key, provider);
const net = await provider.getNetwork();
const bal = await provider.getBalance(signer.address);
console.log(`Deploying to chain ${net.chainId} from ${signer.address} (balance ${ethers.formatEther(bal)} ETH)`);
if (bal === 0n) { console.error('Deployer has no ETH for gas. Fund it from a faucet first.'); process.exit(1); }

const out = await deployAgapay(signer, { usdc: args.usdc, operator: process.env.OPERATOR_ADDRESS || signer.address, lendingDesk: process.env.LENDING_DESK_ADDRESS || process.env.OPERATOR_ADDRESS || signer.address });
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../deployments');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ name, rpc: rpc.replace(/\/\/[^/]*@/, '//***@'), ...out }, null, 2));
console.log(`\nSaved deployments/${name}.json\n\nServer environment:\n  AGAPAY_MODE=live\n  CHAIN_RPC_URL=${rpc}\n  TREASURY_ADDRESS=${out.contracts.AgapayTreasury}\n  ATTESTATIONS_ADDRESS=${out.contracts.AgapayAttestations || ''}\n  CHAIN_START_BLOCK=${out.startBlock}\n  OPERATOR_PRIVATE_KEY=<operator key>`);
