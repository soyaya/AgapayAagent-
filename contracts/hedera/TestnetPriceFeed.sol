// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice TESTNET STAND-IN for Bonzo's price oracle (same getAssetPrice ABI, 8-decimal USD per whole token).
/// Bonzo's testnet oracle reverts for USDC / WHBAR / SAUCE, so a vault pointed at it cannot swap. This feed is set by
/// its owner (the runner derives WHBAR / SAUCE from the SaucerSwap testnet pool itself), so on testnet the vault's
/// oracle-bounded slippage check is NOT an independent price check. Mainnet vaults must use Bonzo's oracle.
contract TestnetPriceFeed {
    address public immutable owner;
    mapping(address => uint256) private _prices;
    event PriceSet(address indexed asset, uint256 price);
    error NotOwner(); error NoPrice(address asset);
    constructor(address owner_) { owner = owner_; }
    function setAssetPrice(address asset, uint256 price) external { if (msg.sender != owner) revert NotOwner(); _prices[asset] = price; emit PriceSet(asset, price); }
    function getAssetPrice(address asset) external view returns (uint256 p) { p = _prices[asset]; if (p == 0) revert NoPrice(asset); }
}
