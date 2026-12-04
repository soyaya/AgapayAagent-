// ERC-8004 Identity Registry: registration, URI and metadata updates only by the agent's owner.
const { expect } = require('chai');
const { ethers } = require('hardhat');
describe('AgentIdentityRegistry (ERC-8004 identity)', () => {
  it('registers an agent NFT with its registration URI and metadata; only the owner can update', async () => {
    const [agent, attacker] = await ethers.getSigners();
    const R = await (await ethers.getContractFactory('AgentIdentityRegistry')).deploy();
    await expect(R.connect(agent)['register(string,(string,bytes)[])']('https://agapay.example/.well-known/agent-registration.json', [{ key: 'agentWallet', value: ethers.toUtf8Bytes(agent.address) }]))
      .to.emit(R, 'Registered').withArgs(1n, 'https://agapay.example/.well-known/agent-registration.json', agent.address);
    expect(await R.ownerOf(1)).to.equal(agent.address);
    expect(ethers.toUtf8String(await R.getMetadata(1, 'agentWallet'))).to.equal(agent.address);
    await expect(R.connect(attacker).setAgentURI(1, 'https://evil')).to.be.revertedWithCustomError(R, 'NotAgentOwner');
    await expect(R.connect(attacker).setMetadata(1, 'agentWallet', '0x00')).to.be.revertedWithCustomError(R, 'NotAgentOwner');
    await R.connect(agent).setAgentURI(1, 'ipfs://new');
    expect(await R.tokenURI(1)).to.equal('ipfs://new');
    await expect(R.connect(attacker).setAgentURI(99, 'x')).to.be.revertedWithCustomError(R, 'NotAgentOwner');
  });
});
