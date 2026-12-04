// Hedera network configuration (master spec §102, §107–111). Testnet IDs verified against the
// SaucerSwap docs (docs.saucerswap.finance/developers/contracts) and the @x402/hedera package.
// Bonzo testnet addresses are overridable: verify them before a live run (OD-005).
export const NETWORKS = {
  testnet: {
    name: 'testnet', chainId: 296, caip2: 'hedera:testnet',
    rpcUrl: 'https://testnet.hashio.io/api', mirrorUrl: 'https://testnet.mirrornode.hedera.com', explorer: 'https://hashscan.io/testnet',
    tokens: { USDC: { id: '0.0.429274', decimals: 6 }, WHBAR: { id: '0.0.15058', decimals: 8 }, SAUCE: { id: '0.0.1183558', decimals: 6 } },
    saucerswap: { router: '0.0.1414040', quoter: '0.0.1390002', factory: '0.0.1197038', feeTiers: [1500, 3000, 500, 10000] },
    bonzo: { lendingPool: '0xf67DBe9bD1B331cA379c44b5562EAa1CE831EbC2', oracle: '0xF6e755380518589dE02f0F6BaA1D291C016992Cb' },
    x402Facilitator: 'https://x402.org/facilitator',
  },
  mainnet: {
    name: 'mainnet', chainId: 295, caip2: 'hedera:mainnet',
    rpcUrl: 'https://mainnet.hashio.io/api', mirrorUrl: 'https://mainnet.mirrornode.hedera.com', explorer: 'https://hashscan.io/mainnet',
    tokens: { USDC: { id: '0.0.456858', decimals: 6 }, WHBAR: { id: '0.0.1456986', decimals: 8 }, SAUCE: { id: '0.0.731861', decimals: 6 } },
    saucerswap: { router: '0.0.3949434', quoter: '0.0.3949424', feeTiers: [1500, 3000, 500, 10000] },
    bonzo: { lendingPool: '0x236897c518996163E7b313aD21D1C9fCC7BA1afc', oracle: '0x9F1981afD19e2881A4Acb39aa144c7fBc4a6D8b3' },
    x402Facilitator: 'https://blocky402.com',
  },
};

/** Hedera entity id (0.0.N) → long-zero EVM address. EVM addresses pass through. */
export function toEvm(id) {
  if (!id) return id;
  if (/^0x[0-9a-fA-F]{40}$/.test(id)) return id;
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(id);
  if (!m) throw new Error(`Not a Hedera entity id: ${id}`);
  const hex = (n, bytes) => BigInt(n).toString(16).padStart(bytes * 2, '0');
  return `0x${hex(m[1], 4)}${hex(m[2], 8)}${hex(m[3], 8)}`;
}
export const hashscan = (explorer, kind, id) => (explorer ? `${explorer}/${kind}/${id}` : null);

export function hederaConfig(env = process.env) {
  const net = NETWORKS[env.HEDERA_NETWORK || 'testnet'];
  if (!net) throw new Error(`Unknown HEDERA_NETWORK ${env.HEDERA_NETWORK}`);
  return {
    ...net,
    rpcUrl: env.HEDERA_RPC_URL || net.rpcUrl,
    mirrorUrl: env.HEDERA_MIRROR_URL || net.mirrorUrl,
    agentAccountId: env.HEDERA_AGENT_ACCOUNT_ID,
    agentKey: env.HEDERA_AGENT_PRIVATE_KEY,
    ownerKey: env.HEDERA_OWNER_PRIVATE_KEY || null, // demo custody of the owner key: TESTNET ONLY
    topicId: env.HEDERA_HCS_TOPIC_ID || null,
    economyTopicId: env.HEDERA_ECONOMY_TOPIC_ID || null,
    vault: env.AGAPAY_VAULT_ADDRESS || null,
    bonzo: { lendingPool: env.BONZO_LENDING_POOL || net.bonzo.lendingPool, oracle: env.BONZO_ORACLE || net.bonzo.oracle },
    saucerswap: { ...net.saucerswap, router: env.SAUCERSWAP_ROUTER || net.saucerswap.router, quoter: env.SAUCERSWAP_QUOTER || net.saucerswap.quoter },
    x402Facilitator: env.X402_FACILITATOR_URL || net.x402Facilitator,
    dataProviderUrl: env.AGENT_DATA_PROVIDER_URL || null,
  };
}
