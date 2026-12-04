// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AgapayTreasury} from "./AgapayTreasury.sol";

/// @title Agapay shared liquidity pool (PRD §10.2 model 3, §11 yield)
/// @notice Many lenders pool USDC; the pool is itself an Agapay treasury account and lends to approved,
///         vault-backed borrowers through the treasury's consented loan flow. Each lender's contribution
///         and earned interest are tracked by shares.
contract AgapayLendingPool is ReentrancyGuard {
    using SafeERC20 for IERC20;

    AgapayTreasury public immutable treasury;
    IERC20 public immutable token;
    bytes32 public immutable poolAccountId;
    address public immutable manager; // platform lending desk: chooses which approved loans the pool funds

    /// @dev Virtual shares/assets offset (fix P-01): makes first-depositor donation/inflation attacks
    ///      unprofitable (the attacker's donation is mostly captured by virtual shares).
    uint256 internal constant VIRTUAL_SHARES = 1e6;
    uint256 public constant MAX_OPEN_LOANS = 50; // bounds the cost of valuing the book

    mapping(address => uint256) public shares;
    uint256 public totalShares;
    mapping(uint256 => uint256) public loanPrincipal; // loans funded by the pool
    uint256[] public openLoans;

    event Deposit(address indexed lender, uint256 assets, uint256 shares);
    event Withdraw(address indexed lender, uint256 assets, uint256 shares);
    event LoanFunded(uint256 indexed loanId, uint256 principal);
    event LoanClosed(uint256 indexed loanId, uint256 principal, bool forgiven);

    error NotManager();
    error ZeroShares();
    error InsufficientLiquidity();
    error NotPoolLoan();
    error LoanStillActive();
    error TooManyOpenLoans();

    constructor(AgapayTreasury treasury_, bytes32 salt, address manager_) {
        treasury = treasury_;
        token = treasury_.token();
        manager = manager_;
        poolAccountId = treasury_.openAccount(salt); // the pool contract owns its treasury account
        token.forceApprove(address(treasury_), type(uint256).max);
    }

    function liquidity() public view returns (uint256 available) { (, , available) = treasury.accounts(poolAccountId); }

    /// @notice Principal still out on loan, valued from each loan's LIVE status in the treasury
    ///         (fix P-02: a repayment can never be counted twice, whether or not anyone synced).
    function outstandingPrincipal() public view returns (uint256 sum) {
        for (uint256 i = 0; i < openLoans.length; i++) {
            (, , , , , , AgapayTreasury.LoanStatus status) = treasury.loans(openLoans[i]);
            if (status == AgapayTreasury.LoanStatus.Active) sum += loanPrincipal[openLoans[i]];
        }
    }

    /// @notice Assets backing the shares: idle liquidity + principal out on loan.
    function totalAssets() public view returns (uint256) { return liquidity() + outstandingPrincipal(); }

    // Rounding always favours the pool (existing lenders).
    function previewDeposit(uint256 assets) public view returns (uint256) {
        return (assets * (totalShares + VIRTUAL_SHARES)) / (totalAssets() + 1);
    }

    function previewRedeem(uint256 shareAmount) public view returns (uint256) {
        return (shareAmount * (totalAssets() + 1)) / (totalShares + VIRTUAL_SHARES);
    }

    function deposit(uint256 assets) external nonReentrant returns (uint256 minted) {
        minted = previewDeposit(assets);
        if (minted == 0) revert ZeroShares();
        token.safeTransferFrom(msg.sender, address(this), assets);
        treasury.deposit(poolAccountId, assets);
        shares[msg.sender] += minted;
        totalShares += minted;
        emit Deposit(msg.sender, assets, minted);
    }

    function redeem(uint256 shareAmount) external nonReentrant returns (uint256 assets) {
        assets = previewRedeem(shareAmount);
        if (assets == 0) revert ZeroShares();
        if (assets > liquidity()) revert InsufficientLiquidity();
        shares[msg.sender] -= shareAmount;
        totalShares -= shareAmount;
        treasury.withdraw(poolAccountId, msg.sender, assets);
        emit Withdraw(msg.sender, assets, shareAmount);
    }

    /// @notice Fund a loan that names this pool as lender and was approved by the lending desk.
    function fundLoan(uint256 loanId) external nonReentrant {
        if (msg.sender != manager) revert NotManager();
        (, bytes32 lenderAccountId, uint256 principal, , , , ) = treasury.loans(loanId);
        if (lenderAccountId != poolAccountId) revert NotPoolLoan();
        if (openLoans.length >= MAX_OPEN_LOANS) revert TooManyOpenLoans();
        treasury.fundLoan(loanId);
        loanPrincipal[loanId] = principal;
        openLoans.push(loanId);
        emit LoanFunded(loanId, principal);
    }

    /// @notice Housekeeping: drop a closed loan from the open list (valuation never depends on this).
    function syncLoan(uint256 loanId) external {
        uint256 principal = loanPrincipal[loanId];
        if (principal == 0) revert NotPoolLoan();
        (, , , , , , AgapayTreasury.LoanStatus status) = treasury.loans(loanId);
        if (status == AgapayTreasury.LoanStatus.Active) revert LoanStillActive();
        loanPrincipal[loanId] = 0;
        for (uint256 i = 0; i < openLoans.length; i++) {
            if (openLoans[i] == loanId) { openLoans[i] = openLoans[openLoans.length - 1]; openLoans.pop(); break; }
        }
        emit LoanClosed(loanId, principal, status == AgapayTreasury.LoanStatus.Forgiven);
    }
}
