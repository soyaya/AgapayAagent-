// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

interface IPriceOracle { function getAssetPrice(address asset) external view returns (uint256); }

/// @notice Local stand-in for SaucerSwap V2 (Uniswap-v3 style) with the same QuoterV2 / SwapRouter ABI:
///   path = tokenIn(20) | fee(3) | tokenOut(20) [| fee | token ...]
/// Prices come from an oracle, minus the pool fee and a configurable price impact, so slippage and
/// price-impact checks behave like a real pool. Single contract implements both Quoter and Router.
contract MockSaucerSwapV2 {
    struct ExactInputParams { bytes path; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; }
    IPriceOracle public oracle;
    uint256 public impactBps = 30;        // extra price impact per hop
    uint256 public executionDriftBps;     // test hook: price moves between quote and execution
    mapping(uint24 => bool) public feeTiers;
    error InvalidPath(); error TooLittleReceived(); error Expired(); error PoolMissing();

    constructor(IPriceOracle o) { oracle = o; feeTiers[500] = true; feeTiers[1500] = true; feeTiers[3000] = true; feeTiers[10000] = true; }
    function setImpactBps(uint256 b) external { impactBps = b; }
    function setExecutionDriftBps(uint256 b) external { executionDriftBps = b; }

    function _hop(address tIn, uint24 fee, address tOut, uint256 amountIn) internal view returns (uint256) {
        if (!feeTiers[fee]) revert PoolMissing();
        uint256 pIn = oracle.getAssetPrice(tIn); uint256 pOut = oracle.getAssetPrice(tOut);
        if (pIn == 0 || pOut == 0) revert PoolMissing();
        uint256 dIn = IERC20Metadata(tIn).decimals(); uint256 dOut = IERC20Metadata(tOut).decimals();
        uint256 out = amountIn * pIn * (10 ** dOut) / (pOut * (10 ** dIn));
        return out * (1_000_000 - fee) / 1_000_000 * (10_000 - impactBps) / 10_000;
    }
    function _walk(bytes memory path, uint256 amountIn) internal view returns (uint256 out, address tIn, address tOut) {
        if (path.length < 43 || (path.length - 20) % 23 != 0) revert InvalidPath();
        out = amountIn; tIn = _addr(path, 0);
        for (uint256 i = 0; i + 43 <= path.length; i += 23) {
            address a = _addr(path, i); uint24 fee = _fee(path, i + 20); address b = _addr(path, i + 23);
            out = _hop(a, fee, b, out); tOut = b;
        }
    }
    function _addr(bytes memory p, uint256 s) internal pure returns (address a) { assembly { a := shr(96, mload(add(add(p, 32), s))) } }
    function _fee(bytes memory p, uint256 s) internal pure returns (uint24 f) { f = uint24(uint8(p[s])) << 16 | uint24(uint8(p[s + 1])) << 8 | uint24(uint8(p[s + 2])); }

    /// QuoterV2.quoteExactInput
    function quoteExactInput(bytes memory path, uint256 amountIn) external view returns (uint256 amountOut, uint160[] memory, uint32[] memory, uint256 gasEstimate) {
        (amountOut,,) = _walk(path, amountIn);
        return (amountOut, new uint160[](0), new uint32[](0), 120_000);
    }
    /// SwapRouter.exactInput
    function exactInput(ExactInputParams calldata p) external payable returns (uint256 amountOut) {
        if (block.timestamp > p.deadline) revert Expired();
        address tIn; address tOut;
        (amountOut, tIn, tOut) = _walk(p.path, p.amountIn);
        amountOut = amountOut * (10_000 - executionDriftBps) / 10_000;
        if (amountOut < p.amountOutMinimum) revert TooLittleReceived();
        IERC20(tIn).transferFrom(msg.sender, address(this), p.amountIn);
        IERC20(tOut).transfer(p.recipient, amountOut);
    }
}
