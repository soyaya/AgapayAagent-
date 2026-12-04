// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ISaucerSwapV2Router {
    struct ExactInputParams { bytes path; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; }
    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}
interface IBonzoPool {
    function deposit(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
    function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf) external;
    function repay(address asset, uint256 amount, uint256 rateMode, address onBehalfOf) external returns (uint256);
    function getUserAccountData(address user) external view returns (uint256 totalCollateral, uint256 totalDebt, uint256 availableBorrows, uint256 liquidationThreshold, uint256 ltv, uint256 healthFactor);
}
interface IPriceOracle { function getAssetPrice(address asset) external view returns (uint256); }
interface IHederaTokenService { function associateTokens(address account, address[] memory tokens) external returns (int64 responseCode); }

/// @title AgapayMandateVault
/// @notice A customer-owned treasury on Hedera that the Agapay agent can operate ONLY within the owner's
///         mandate. The agent never holds the owner's keys; every rule below is enforced here, on-chain,
///         independently of the AI and of Agapay's servers (master spec §27, §42–43, §63–66, §103–106).
///
///  - Owner: funds, withdraws free balance, sets versioned mandates, approves tokens / counterparties,
///           creates purpose-locked vaults, pauses (emergency suspension) and revokes.
///  - Agent: swap on SaucerSwap V2, supply / withdraw / borrow / repay on Bonzo, pay approved
///           counterparties — each call names the mandate version it was validated against.
///  - Protected vault funds are excluded from every agent action, so they can never be swapped, paid out
///    or become Bonzo collateral (VLT-005). Vault release conditions cannot be bypassed by anyone (VLT-001..004).
///  - Slippage is checked against Bonzo's price oracle, not against a number the agent chooses.
///  - Borrowing must be enabled and leave health factor ≥ the mandate's floor and LTV ≤ its ceiling.
contract AgapayMandateVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Unlock { Date, Amount, Both }
    struct Mandate {
        uint32 version; uint64 expiresAt; bool revoked; bool borrowEnabled;
        uint16 maxSlippageBps; uint16 maxLtvBps; uint256 minHealthFactor; // 1e18 = 1.0
    }
    struct TokenLimits { bool approved; uint256 maxPerTx; uint256 dailyCap; uint256 maxExposure; }
    struct Vault { address token; uint256 target; uint64 targetDate; Unlock unlock; uint256 balance; bytes32 purpose; }

    address public immutable owner;
    address public immutable agent;
    ISaucerSwapV2Router public immutable router;
    IBonzoPool public immutable pool;
    IPriceOracle public immutable oracle;

    Mandate public mandate;
    bool public paused;
    mapping(address => TokenLimits) public limits;
    mapping(address => bool) public approvedCounterparty;
    mapping(address => uint256) public protectedBalance;   // sum of vault balances per token
    mapping(address => uint256) public suppliedPrincipal;  // exposure tracking per token
    mapping(address => uint256) public spentDay;
    mapping(address => uint256) public spentToday;
    Vault[] public vaults;

    address constant HTS = address(0x167);

    event MandateSet(uint32 indexed version, uint64 expiresAt, bool borrowEnabled, uint16 maxSlippageBps, uint16 maxLtvBps, uint256 minHealthFactor);
    event MandateRevoked(uint32 indexed version);
    event Paused(bool paused);
    event TokenLimitsSet(address indexed token, bool approved, uint256 maxPerTx, uint256 dailyCap, uint256 maxExposure);
    event CounterpartySet(address indexed counterparty, bool approved);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event VaultCreated(uint256 indexed vaultId, address token, uint256 target, uint64 targetDate, Unlock unlock, bytes32 purpose);
    event VaultFunded(uint256 indexed vaultId, uint256 amount);
    event VaultReleased(uint256 indexed vaultId, address to, uint256 amount);
    event AgentSwap(bytes32 indexed decisionId, uint32 mandateVersion, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut);
    event AgentSupply(bytes32 indexed decisionId, uint32 mandateVersion, address token, uint256 amount);
    event AgentWithdraw(bytes32 indexed decisionId, uint32 mandateVersion, address token, uint256 amount);
    event AgentBorrow(bytes32 indexed decisionId, uint32 mandateVersion, address token, uint256 amount, uint256 healthFactor);
    event AgentRepay(bytes32 indexed decisionId, uint32 mandateVersion, address token, uint256 amount);
    event AgentPayment(bytes32 indexed decisionId, uint32 mandateVersion, address token, address to, uint256 amount);

    error NotOwner(); error NotAgent(); error IsPaused(); error MandateInactive(); error StaleMandate(uint32 current);
    error TokenNotApproved(address token); error CounterpartyNotApproved(); error ExceedsPerTx(); error ExceedsDailyCap();
    error ExceedsExposure(); error InsufficientFreeBalance(); error SlippageTooLoose(); error ReceivedTooLittle();
    error BorrowingDisabled(); error HealthFactorTooLow(uint256 healthFactor); error LtvTooHigh(); error VaultLocked();
    error InvalidVault(); error InvalidAmount(); error OnlyTighten(); error NoPrice(); error AssociationFailed(int64 code);

    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }
    modifier onlyAgent(uint32 v) {
        if (msg.sender != agent) revert NotAgent();
        if (paused) revert IsPaused();
        Mandate memory m = mandate;
        if (m.revoked || m.version == 0 || block.timestamp >= m.expiresAt) revert MandateInactive();
        if (v != m.version) revert StaleMandate(m.version);
        _;
    }

    constructor(address owner_, address agent_, ISaucerSwapV2Router router_, IBonzoPool pool_, IPriceOracle oracle_) {
        owner = owner_; agent = agent_; router = router_; pool = pool_; oracle = oracle_;
    }

    // ------------------------------------------------------------------ owner: mandate & controls
    /// @notice Every change creates a new version; in-flight agent calls validated against an older version fail.
    function setMandate(uint64 expiresAt, bool borrowEnabled, uint16 maxSlippageBps, uint16 maxLtvBps, uint256 minHealthFactor) external onlyOwner {
        if (maxSlippageBps > 1000 || maxLtvBps > 9000 || minHealthFactor < 1e18 || expiresAt <= block.timestamp) revert InvalidAmount();
        uint32 v = mandate.version + 1;
        mandate = Mandate(v, expiresAt, false, borrowEnabled, maxSlippageBps, maxLtvBps, minHealthFactor);
        emit MandateSet(v, expiresAt, borrowEnabled, maxSlippageBps, maxLtvBps, minHealthFactor);
    }
    function revokeMandate() external onlyOwner { mandate.revoked = true; emit MandateRevoked(mandate.version); }
    /// @notice Emergency suspension (§66): blocks new agent execution. Debt repayment stays possible (it only reduces risk).
    function setPaused(bool p) external onlyOwner { paused = p; emit Paused(p); }
    function setTokenLimits(address token, bool approved, uint256 maxPerTx, uint256 dailyCap, uint256 maxExposure) external onlyOwner {
        limits[token] = TokenLimits(approved, maxPerTx, dailyCap, maxExposure);
        emit TokenLimitsSet(token, approved, maxPerTx, dailyCap, maxExposure);
    }
    function setCounterparty(address c, bool ok) external onlyOwner {
        if (c == address(0) || c == address(this)) revert InvalidAmount();
        approvedCounterparty[c] = ok; emit CounterpartySet(c, ok);
    }
    /// @notice Hedera: associate HTS tokens with this contract so it can hold them.
    function associate(address[] calldata tokens) external onlyOwner {
        (bool ok, bytes memory r) = HTS.call(abi.encodeWithSelector(IHederaTokenService.associateTokens.selector, address(this), tokens));
        int64 code = ok && r.length >= 32 ? abi.decode(r, (int64)) : int64(-1);
        if (code != 22) revert AssociationFailed(code);
    }
    /// @notice Owner withdraws free (unprotected) balance only.
    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0 || to == address(0)) revert InvalidAmount();
        if (amount > freeBalance(token)) revert InsufficientFreeBalance();
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    // ------------------------------------------------------------------ owner: purpose-locked vaults (§24–27)
    function createVault(address token, uint256 target, uint64 targetDate, Unlock unlock, bytes32 purpose) external onlyOwner returns (uint256 id) {
        if (target == 0 || targetDate <= block.timestamp) revert InvalidAmount();
        id = vaults.length;
        vaults.push(Vault(token, target, targetDate, unlock, 0, purpose));
        emit VaultCreated(id, token, target, targetDate, unlock, purpose);
    }
    /// @notice Moves free balance into protection; capped at the target (VLT-007: excess is never silently locked).
    function fundVault(uint256 id, uint256 amount) external onlyOwner {
        Vault storage v = _v(id);
        if (amount == 0 || v.balance + amount > v.target) revert InvalidAmount();
        if (amount > freeBalance(v.token)) revert InsufficientFreeBalance();
        v.balance += amount; protectedBalance[v.token] += amount;
        emit VaultFunded(id, amount);
    }
    function isUnlocked(uint256 id) public view returns (bool) {
        Vault storage v = _v(id);
        bool dateOk = block.timestamp >= v.targetDate; bool amtOk = v.balance >= v.target;
        return v.unlock == Unlock.Date ? dateOk : v.unlock == Unlock.Amount ? amtOk : (dateOk && amtOk);
    }
    function releaseVault(uint256 id, address to, uint256 amount) external onlyOwner nonReentrant {
        Vault storage v = _v(id);
        if (!isUnlocked(id)) revert VaultLocked();
        if (amount == 0 || amount > v.balance || to == address(0)) revert InvalidAmount();
        v.balance -= amount; protectedBalance[v.token] -= amount;
        IERC20(v.token).safeTransfer(to, amount);
        emit VaultReleased(id, to, amount);
    }
    function vaultCount() external view returns (uint256) { return vaults.length; }
    function _v(uint256 id) internal view returns (Vault storage) { if (id >= vaults.length) revert InvalidVault(); return vaults[id]; }

    // ------------------------------------------------------------------ views
    /// @notice What the agent may use: on-hand balance minus protected vault funds.
    function freeBalance(address token) public view returns (uint256) {
        uint256 bal = IERC20(token).balanceOf(address(this)); uint256 p = protectedBalance[token];
        return bal > p ? bal - p : 0;
    }
    function remainingToday(address token) public view returns (uint256) {
        uint256 cap = limits[token].dailyCap;
        uint256 used = spentDay[token] == block.timestamp / 1 days ? spentToday[token] : 0;
        return cap > used ? cap - used : 0;
    }
    /// @notice Fair output from the oracle, used to bound slippage.
    function oracleQuote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        uint256 pIn = oracle.getAssetPrice(tokenIn); uint256 pOut = oracle.getAssetPrice(tokenOut);
        if (pIn == 0 || pOut == 0) revert NoPrice();
        return amountIn * pIn * (10 ** IERC20Metadata(tokenOut).decimals()) / (pOut * (10 ** IERC20Metadata(tokenIn).decimals()));
    }

    // ------------------------------------------------------------------ agent actions
    function _spend(address token, uint256 amount) internal {
        _count(token, amount);
        if (amount > freeBalance(token)) revert InsufficientFreeBalance();
    }
    /// @dev Per-transaction and daily limits. Borrowing counts too (fix H-01: it used to bypass the daily cap).
    function _count(address token, uint256 amount) internal {
        TokenLimits memory l = limits[token];
        if (!l.approved) revert TokenNotApproved(token);
        if (amount == 0) revert InvalidAmount();
        if (amount > l.maxPerTx) revert ExceedsPerTx();
        uint256 day = block.timestamp / 1 days;
        if (spentDay[token] != day) { spentDay[token] = day; spentToday[token] = 0; }
        if (spentToday[token] + amount > l.dailyCap) revert ExceedsDailyCap();
        spentToday[token] += amount;
    }
    function _checkRisk() internal view {
        (uint256 col, uint256 debt, , , , uint256 hf) = pool.getUserAccountData(address(this));
        if (debt == 0) return;
        if (hf < mandate.minHealthFactor) revert HealthFactorTooLow(hf);
        if (debt * 10_000 > col * mandate.maxLtvBps) revert LtvTooHigh();
    }

    /// @notice Swap on SaucerSwap V2. `path` = tokenIn | fee | tokenOut (multi-hop allowed; ends are checked).
    function swapExactInput(bytes32 decisionId, uint32 v, bytes calldata path, uint256 amountIn, uint256 minOut) external onlyAgent(v) nonReentrant returns (uint256 out) {
        if (path.length < 43 || (path.length - 20) % 23 != 0) revert InvalidAmount();
        address tokenIn = address(bytes20(path[0:20]));
        address tokenOut = address(bytes20(path[path.length - 20:]));
        if (!limits[tokenOut].approved) revert TokenNotApproved(tokenOut);
        _spend(tokenIn, amountIn);
        uint256 fair = oracleQuote(tokenIn, tokenOut, amountIn);
        if (minOut * 10_000 < fair * (10_000 - mandate.maxSlippageBps)) revert SlippageTooLoose();
        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        IERC20(tokenIn).forceApprove(address(router), amountIn);
        router.exactInput(ISaucerSwapV2Router.ExactInputParams(path, address(this), block.timestamp + 300, amountIn, minOut));
        IERC20(tokenIn).forceApprove(address(router), 0);
        out = IERC20(tokenOut).balanceOf(address(this)) - before;
        if (out < minOut) revert ReceivedTooLittle();
        emit AgentSwap(decisionId, v, tokenIn, tokenOut, amountIn, out);
    }

    function supply(bytes32 decisionId, uint32 v, address token, uint256 amount) external onlyAgent(v) nonReentrant {
        _spend(token, amount);
        if (suppliedPrincipal[token] + amount > limits[token].maxExposure) revert ExceedsExposure();
        suppliedPrincipal[token] += amount;
        IERC20(token).forceApprove(address(pool), amount);
        pool.deposit(token, amount, address(this), 0);
        IERC20(token).forceApprove(address(pool), 0);
        emit AgentSupply(decisionId, v, token, amount);
    }

    function withdrawSupply(bytes32 decisionId, uint32 v, address token, uint256 amount) external onlyAgent(v) nonReentrant {
        if (!limits[token].approved) revert TokenNotApproved(token);
        _unwind(decisionId, v, token, amount);
    }
    /// @notice Fix H-02: the owner can always exit Bonzo positions without the agent (lost or revoked key).
    function ownerWithdrawSupply(address token, uint256 amount) external onlyOwner nonReentrant {
        _unwind(bytes32(0), mandate.version, token, amount);
    }
    function _unwind(bytes32 decisionId, uint32 v, address token, uint256 amount) internal {
        uint256 got = pool.withdraw(token, amount, address(this));
        suppliedPrincipal[token] = got >= suppliedPrincipal[token] ? 0 : suppliedPrincipal[token] - got;
        _checkRisk();
        emit AgentWithdraw(decisionId, v, token, got);
    }

    function borrow(bytes32 decisionId, uint32 v, address token, uint256 amount) external onlyAgent(v) nonReentrant {
        if (!mandate.borrowEnabled) revert BorrowingDisabled();
        _count(token, amount);
        pool.borrow(token, amount, 2, 0, address(this));
        _checkRisk();
        (, , , , , uint256 hf) = pool.getUserAccountData(address(this));
        emit AgentBorrow(decisionId, v, token, amount, hf);
    }

    /// @notice Repayment reduces risk, so it is allowed while paused (but not after revocation).
    function repay(bytes32 decisionId, uint32 v, address token, uint256 amount) external nonReentrant {
        if (msg.sender != agent && msg.sender != owner) revert NotAgent();
        if (msg.sender == agent) {
            Mandate memory m = mandate;
            if (m.revoked || m.version == 0 || block.timestamp >= m.expiresAt) revert MandateInactive();
            if (v != m.version) revert StaleMandate(m.version);
        }
        if (!limits[token].approved) revert TokenNotApproved(token);
        if (amount == 0 || amount > freeBalance(token)) revert InsufficientFreeBalance();
        IERC20(token).forceApprove(address(pool), amount);
        uint256 paid = pool.repay(token, amount, 2, address(this));
        IERC20(token).forceApprove(address(pool), 0);
        emit AgentRepay(decisionId, v, token, paid);
    }

    /// @notice Pay an obligation to an owner-approved counterparty, within caps, from free balance only.
    function pay(bytes32 decisionId, uint32 v, address token, address to, uint256 amount) external onlyAgent(v) nonReentrant {
        if (!approvedCounterparty[to]) revert CounterpartyNotApproved();
        _spend(token, amount);
        IERC20(token).safeTransfer(to, amount);
        emit AgentPayment(decisionId, v, token, to, amount);
    }
}
