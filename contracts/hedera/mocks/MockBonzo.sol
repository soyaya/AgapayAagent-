// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @notice Local stand-in for Bonzo Finance (an Aave v2 fork) exposing the same LendingPool and
/// price-oracle ABI the agent uses on Hedera: deposit / withdraw / borrow / repay / getUserAccountData /
/// getReserveData, and AaveOracle.getAssetPrice. Interest accrues linearly from the configured rates.
contract MockBonzoOracle {
    mapping(address => uint256) public prices; // 8-decimal USD per whole token
    function setAssetPrice(address a, uint256 p) external { prices[a] = p; }
    function getAssetPrice(address a) external view returns (uint256) { return prices[a]; }
}

/// @notice aToken / variable-debt-token balance view, as Aave v2 exposes positions.
contract MockBonzoPositionToken {
    MockBonzoPool public immutable pool; address public immutable asset; bool public immutable isDebt;
    constructor(MockBonzoPool p, address a, bool d) { pool = p; asset = a; isDebt = d; }
    function balanceOf(address u) external view returns (uint256) { (uint256 s, uint256 d) = pool.positionOf(u, asset); return isDebt ? d : s; }
    function UNDERLYING_ASSET_ADDRESS() external view returns (address) { return asset; }
}

contract MockBonzoPool {
    struct ReserveConfig { bool active; uint16 ltvBps; uint16 liqThresholdBps; uint128 liquidityRateRay; uint128 borrowRateRay; }
    struct ReserveData { uint256 configuration; uint128 liquidityIndex; uint128 variableBorrowIndex; uint128 currentLiquidityRate; uint128 currentVariableBorrowRate; uint128 currentStableBorrowRate; uint40 lastUpdateTimestamp; address aTokenAddress; address stableDebtTokenAddress; address variableDebtTokenAddress; address interestRateStrategyAddress; uint8 id; }
    struct Pos { uint256 supplied; uint256 debt; uint64 sAt; uint64 dAt; }
    MockBonzoOracle public oracle;
    mapping(address => ReserveConfig) public cfg;
    mapping(address => address) public aTokenOf;
    mapping(address => address) public debtTokenOf;
    mapping(address => mapping(address => Pos)) public pos; // user => asset => position
    address[] public assets;
    bool public frozen; // test hook: protocol incident
    error Inactive(); error NotEnough(); error HealthFactorLow(); error Frozen(); error NoLiquidity();
    uint256 constant RAY = 1e27; uint256 constant YEAR = 365 days;

    constructor(MockBonzoOracle o) { oracle = o; }
    function setFrozen(bool f) external { frozen = f; }
    function listReserve(address a, uint16 ltv, uint16 lt, uint128 supplyRay, uint128 borrowRay) external {
        if (!cfg[a].active) { assets.push(a); aTokenOf[a] = address(new MockBonzoPositionToken(this, a, false)); debtTokenOf[a] = address(new MockBonzoPositionToken(this, a, true)); }
        cfg[a] = ReserveConfig(true, ltv, lt, supplyRay, borrowRay);
    }
    function _accrue(address u, address a) internal {
        Pos storage p = pos[u][a];
        if (p.supplied > 0) p.supplied += p.supplied * cfg[a].liquidityRateRay * (block.timestamp - p.sAt) / YEAR / RAY;
        if (p.debt > 0) p.debt += p.debt * cfg[a].borrowRateRay * (block.timestamp - p.dAt) / YEAR / RAY;
        p.sAt = uint64(block.timestamp); p.dAt = uint64(block.timestamp);
    }
    function _usd(address a, uint256 amt) internal view returns (uint256) { return amt * oracle.getAssetPrice(a) / (10 ** IERC20Metadata(a).decimals()); }
    function _view(address u) internal view returns (uint256 col, uint256 debt, uint256 ltvW, uint256 ltW) {
        for (uint256 i = 0; i < assets.length; i++) {
            address a = assets[i]; Pos memory p = pos[u][a]; ReserveConfig memory c = cfg[a];
            uint256 s = p.supplied + p.supplied * c.liquidityRateRay * (block.timestamp - p.sAt) / YEAR / RAY;
            uint256 d = p.debt + p.debt * c.borrowRateRay * (block.timestamp - p.dAt) / YEAR / RAY;
            uint256 sv = _usd(a, s); col += sv; debt += _usd(a, d); ltvW += sv * c.ltvBps; ltW += sv * c.liqThresholdBps;
        }
    }
    function getUserAccountData(address u) public view returns (uint256 totalCollateralETH, uint256 totalDebtETH, uint256 availableBorrowsETH, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor) {
        (uint256 col, uint256 debt, uint256 ltvW, uint256 ltW) = _view(u);
        ltv = col == 0 ? 0 : ltvW / col; currentLiquidationThreshold = col == 0 ? 0 : ltW / col;
        uint256 maxB = col * ltv / 10_000;
        availableBorrowsETH = maxB > debt ? maxB - debt : 0;
        healthFactor = debt == 0 ? type(uint256).max : col * currentLiquidationThreshold * 1e18 / 10_000 / debt;
        return (col, debt, availableBorrowsETH, currentLiquidationThreshold, ltv, healthFactor);
    }
    function getReserveData(address a) external view returns (ReserveData memory r) {
        r.currentLiquidityRate = cfg[a].liquidityRateRay; r.currentVariableBorrowRate = cfg[a].borrowRateRay;
        r.liquidityIndex = uint128(RAY); r.variableBorrowIndex = uint128(RAY); r.lastUpdateTimestamp = uint40(block.timestamp);
        r.configuration = uint256(cfg[a].ltvBps) | (uint256(cfg[a].liqThresholdBps) << 16) | (cfg[a].active ? (uint256(1) << 56) : 0);
        r.aTokenAddress = aTokenOf[a]; r.variableDebtTokenAddress = debtTokenOf[a];
    }
    function deposit(address a, uint256 amt, address onBehalfOf, uint16) external {
        if (frozen) revert Frozen(); if (!cfg[a].active) revert Inactive();
        _accrue(onBehalfOf, a); IERC20(a).transferFrom(msg.sender, address(this), amt); pos[onBehalfOf][a].supplied += amt;
    }
    function withdraw(address a, uint256 amt, address to) external returns (uint256) {
        _accrue(msg.sender, a); Pos storage p = pos[msg.sender][a];
        if (amt == type(uint256).max) amt = p.supplied;
        if (amt > p.supplied) revert NotEnough();
        if (IERC20(a).balanceOf(address(this)) < amt) revert NoLiquidity();
        p.supplied -= amt;
        (, , , , , uint256 hf) = getUserAccountData(msg.sender); if (hf < 1e18) revert HealthFactorLow();
        IERC20(a).transfer(to, amt); return amt;
    }
    function borrow(address a, uint256 amt, uint256, uint16, address onBehalfOf) external {
        if (frozen) revert Frozen(); if (!cfg[a].active) revert Inactive();
        _accrue(onBehalfOf, a); pos[onBehalfOf][a].debt += amt;
        (, , , , , uint256 hf) = getUserAccountData(onBehalfOf); if (hf < 1e18) revert HealthFactorLow();
        (uint256 col, uint256 debt, , , uint256 l, ) = getUserAccountData(onBehalfOf); if (debt > col * l / 10_000) revert HealthFactorLow();
        IERC20(a).transfer(msg.sender, amt);
    }
    function repay(address a, uint256 amt, uint256, address onBehalfOf) external returns (uint256) {
        _accrue(onBehalfOf, a); Pos storage p = pos[onBehalfOf][a];
        if (amt > p.debt) amt = p.debt;
        IERC20(a).transferFrom(msg.sender, address(this), amt); p.debt -= amt; return amt;
    }
    function positionOf(address u, address a) external view returns (uint256 supplied, uint256 debt) {
        Pos memory p = pos[u][a]; ReserveConfig memory c = cfg[a];
        supplied = p.supplied + p.supplied * c.liquidityRateRay * (block.timestamp - p.sAt) / YEAR / RAY;
        debt = p.debt + p.debt * c.borrowRateRay * (block.timestamp - p.dAt) / YEAR / RAY;
    }
}
