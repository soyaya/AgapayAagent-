// On-chain agent identity: ERC-8004 Identity Registry entry + HCS-14 Universal Agent ID (UAID),
// with the registration document served at /.well-known/agent-registration.json and the identity
// published to HCS so other agents can discover, verify and pay this agent.
import { ethers } from 'ethers';
import { loadArtifact } from '../chain.js';

export const AGENT_SKILLS = { treasury_report: 1, defi_scan: 2, autonomous_treasury: 3 };
export const REFERENCE_REGISTRIES = { sepolia: '0x8004A818BFB912233c491871b3d84c89A494BD9e' }; // ERC-8004 reference deployment

export function registrationDocument({ baseUrl, network, caip2, payTo, services, agentId, registry, chainId, uaid, hcsTopic, economyTopic }) {
  return {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'Agapay Treasury Agent',
    description: 'Autonomous treasury and liquidity agent on Hedera: mandate-bounded DeFi on SaucerSwap and Bonzo, HCS-anchored decisions, paid treasury intelligence over x402.',
    image: `${baseUrl}/icon.svg`,
    services: [
      ...services.map((s) => ({ name: s.name, endpoint: `${baseUrl}/api/x402/services/${s.id}`, protocol: 'x402', network: caip2, asset: s.asset, price: String(s.currentPrice ?? s.price), payTo })),
      { name: 'catalog', endpoint: `${baseUrl}/api/x402/services`, protocol: 'https' },
      { name: 'economic-ledger', endpoint: `${baseUrl}/api/economy`, protocol: 'https' },
    ],
    x402Support: true,
    registrations: agentId ? [{ agentId: Number(agentId), agentRegistry: `eip155:${chainId}:${registry}` }] : [],
    supportedTrust: ['reputation'],
    identifiers: { uaid, hedera: { network, account: payTo, decisionsTopic: hcsTopic, economyTopic } },
  };
}

/** HCS-14 UAID (deterministic AID target), computed with the Hashgraph Online standards SDK. */
export async function computeUaid({ network, nativeId }) {
  const { createUaid } = await import('@hashgraphonline/standards-sdk');
  return createUaid({ registry: 'agapay', name: 'Agapay Treasury Agent', version: '1.0.0', protocol: 'x402', nativeId, skills: Object.values(AGENT_SKILLS) }, { registry: 'agapay', proto: 'x402', nativeId });
}

/** Register (or find) the agent in an ERC-8004 identity registry; returns agentId. */
export async function registerAgentIdentity({ signer, registry, agentURI, log = () => {} }) {
  const R = new ethers.Contract(registry, loadArtifact('AgentIdentityRegistry').abi, signer);
  const me = await signer.getAddress();
  if (await R.balanceOf(me).catch(() => 0n) > 0n) {
    const filter = R.filters.Registered(null, null, me);
    const evs = await R.queryFilter(filter, 0).catch(() => []);
    if (evs.length) { const id = evs.at(-1).args.agentId; if ((await R.tokenURI(id).catch(() => '')) !== agentURI) await (await R.setAgentURI(id, agentURI)).wait(); return id; }
  }
  const tx = await R['register(string,(string,bytes)[])'](agentURI, [{ key: 'agentWallet', value: ethers.toUtf8Bytes(me) }], { gasLimit: 600_000 });
  const rc = await tx.wait();
  const ev = rc.logs.map((l) => { try { return R.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'Registered');
  log(`ERC-8004 agent registered: agentId ${ev.args.agentId} (tx ${tx.hash})`);
  return ev.args.agentId;
}
