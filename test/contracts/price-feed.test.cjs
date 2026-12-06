const { expect } = require('chai');
const { ethers } = require('hardhat');

describe('TestnetPriceFeed (testnet stand-in for the Bonzo oracle)', () => {
  async function deploy() {
    const [owner, other] = await ethers.getSigners();
    const feed = await (await ethers.getContractFactory('TestnetPriceFeed')).deploy(owner.address);
    return { feed, owner, other };
  }
  it('happy: the owner sets a price and getAssetPrice returns it', async () => {
    const { feed, owner } = await deploy(); const a = ethers.Wallet.createRandom().address;
    await expect(feed.connect(owner).setAssetPrice(a, 100000000n)).to.emit(feed, 'PriceSet').withArgs(a, 100000000n);
    expect(await feed.getAssetPrice(a)).to.equal(100000000n);
  });
  it('sad: a non-owner cannot set prices', async () => {
    const { feed, other } = await deploy();
    await expect(feed.connect(other).setAssetPrice(other.address, 1n)).to.be.revertedWithCustomError(feed, 'NotOwner');
  });
  it('sad: an asset with no price reverts instead of returning 0 (a zero price would let any swap through)', async () => {
    const { feed } = await deploy();
    await expect(feed.getAssetPrice(ethers.Wallet.createRandom().address)).to.be.revertedWithCustomError(feed, 'NoPrice');
  });
});
