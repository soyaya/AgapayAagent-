// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Agapay Treasury
/// @notice Holds a stablecoin (USDC) for Agapay financial accounts and enforces the PRD's
///         protected-vault ("golden") rules on-chain, independently of the Agapay backend or AI.
///
/// Authority model (PRD §4F, §7.4, §13.3, §15):
///  - Each account is owned by the business's own wallet (self-custody).
///  - The Agapay backend may act only as a capped, expiring, revocable *operator* of an account,
///    and only over its unprotected `available` balance (e.g. funding Paycrest off-ramp orders).
///  - Protected vault funds move only (a) back to `available` once the vault's release condition
///    holds (owner only), or (b) through an explicitly authorised loan-repayment mandate.
///  - Platform admins can pause operator activity and sweep tokens *in excess* of user liabilities.
///    No admin, operator, or AI path can move user balances. The contract is not upgradeable.
contract AgapayTreasury is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    /// @notice Platform lending desk: attests that a loan's parties are distinct, KYC'd and eligible (PRD §10.3).
    bytes32 public constant LENDING_ROLE = keccak256("LENDING_ROLE");
    /// @notice PRD §10.3: principal + interest + fees may not exceed 80% of eligible vault value.
    uint256 public constant COMMITMENT_BPS = 8000;
    /// @notice A loan request must be funded within this window, or it lapses.
    uint64 public constant REQUEST_TTL = 7 days;

    enum Unlock { Date, Amount, Both }

    struct Account {
        address owner;
        address pendingOwner;
        uint256 available; // unprotected balance
    }

    struct Vault {
        bytes32 accountId;
        uint256 target;
        uint64 targetDate;
        Unlock unlock;
        bool targetReached; // once true, target & unlock rules are immutable
        uint256 balance;
        uint256 reserved; // committed to active loans (repayment exception)
        bool operatorFunding; // owner opt-in: operator may move available funds in (up to target only)
    }

    struct Mandate {
        address operator;
        uint256 maxPerTx;
        uint256 dailyCap;
        uint64 expiresAt;
        uint64 day; // day index of `spent`
        uint256 spent;
    }

    enum LoanStatus { None, Requested, Approved, Active, Repaid, Forgiven }

    /// @notice A vault-backed loan. Repayment is only ever credited to the lender's *treasury account*,
    ///         never to an arbitrary address (fix for audit finding A-01/A-06).
    struct Loan {
        uint256 vaultId; // borrower's collateral vault
        bytes32 lenderAccountId;
        uint256 principal;
        uint256 repayAmount; // principal + interest + fees
        uint64 repayAt; // must precede the vault's target date
        uint64 requestedAt;
        LoanStatus status;
    }

    IERC20 public immutable token;

    mapping(bytes32 => Account) public accounts;
    mapping(uint256 => Vault) public vaults;
    mapping(bytes32 => Mandate) public mandates;
    mapping(uint256 => Loan) public loans;
    mapping(bytes32 => mapping(bytes32 => bool)) public usedPayoutRef; // per account (fix A-02)
    uint256 public nextVaultId = 1;
    uint256 public nextLoanId = 1;
    uint256 public totalLiabilities; // sum of all available + vault balances

    event AccountOpened(bytes32 indexed accountId, address indexed owner, bytes32 salt);
    event OwnershipTransferStarted(bytes32 indexed accountId, address indexed from, address indexed to);
    event OwnershipTransferred(bytes32 indexed accountId, address indexed from, address indexed to);
    event Deposited(bytes32 indexed accountId, address indexed from, uint256 amount);
    event VaultCreated(uint256 indexed vaultId, bytes32 indexed accountId, uint256 target, uint64 targetDate, Unlock unlock);
    event VaultFunded(uint256 indexed vaultId, uint256 amount, bool targetReached);
    event VaultReleased(uint256 indexed vaultId, uint256 amount);
    event VaultTightened(uint256 indexed vaultId, uint256 target, uint64 targetDate, Unlock unlock);
    event OperatorSet(bytes32 indexed accountId, address indexed operator, uint256 maxPerTx, uint256 dailyCap, uint64 expiresAt);
    event OperatorRevoked(bytes32 indexed accountId);
    event Payout(bytes32 indexed accountId, address indexed to, uint256 amount, bytes32 indexed ref);
    event Withdrawal(bytes32 indexed accountId, address indexed to, uint256 amount);
    event VaultOperatorFunding(uint256 indexed vaultId, bool enabled);
    event LoanRequested(uint256 indexed loanId, uint256 indexed vaultId, bytes32 indexed lenderAccountId, uint256 principal, uint256 repayAmount, uint64 repayAt);
    event LoanApproved(uint256 indexed loanId, address indexed by);
    event LoanFunded(uint256 indexed loanId, uint256 principal);
    event LoanRepaid(uint256 indexed loanId, uint256 amount, bool automatic);
    event LoanForgiven(uint256 indexed loanId);
    event ExcessSwept(address indexed to, uint256 amount);

    error NotOwner();
    error NotOperator();
    error UnknownAccount();
    error UnknownVault();
    error AccountExists();
    error InvalidAmount();
    error InvalidDate();
    error InsufficientAvailable();
    error ExceedsReleasable(uint256 releasable);
    error RulesImmutable();
    error OnlyTighten();
    error MandateExpired();
    error ExceedsPerTxCap();
    error ExceedsDailyCap();
    error RefUsed();
    error ZeroAddress();
    error NotLender();
    error NotBorrower();
    error RepaymentNotDue();
    error BadLoanState();
    error SameParty();
    error ExceedsCommitmentLimit();
    error RequestExpired();
    error OperatorFundingDisabled();
    error ExceedsTarget();
    error CannotSweepToken();
    error SelfTransfer();

    constructor(IERC20 token_, address admin, address pauser) {
        if (address(token_) == address(0) || admin == address(0)) revert ZeroAddress();
        token = token_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, pauser == address(0) ? admin : pauser);
    }

    // ------------------------------------------------------------------ accounts

    /// @notice Open an account. The id is derived from the caller, so ids cannot be squatted.
    function openAccount(bytes32 salt) external returns (bytes32 accountId) {
        accountId = keccak256(abi.encode(msg.sender, salt));
        if (accounts[accountId].owner != address(0)) revert AccountExists();
        accounts[accountId].owner = msg.sender;
        emit AccountOpened(accountId, msg.sender, salt);
    }

    function transferAccountOwnership(bytes32 accountId, address newOwner) external {
        _onlyOwner(accountId);
        if (newOwner == address(0)) revert ZeroAddress();
        accounts[accountId].pendingOwner = newOwner;
        emit OwnershipTransferStarted(accountId, msg.sender, newOwner);
    }

    function acceptAccountOwnership(bytes32 accountId) external {
        Account storage a = accounts[accountId];
        if (a.pendingOwner != msg.sender) revert NotOwner();
        emit OwnershipTransferred(accountId, a.owner, msg.sender);
        a.owner = msg.sender;
        a.pendingOwner = address(0);
        delete mandates[accountId]; // a new owner must re-grant operator authority
        emit OperatorRevoked(accountId);
    }

    /// @notice Anyone may fund an account (customers, Paycrest on-ramp, refunds).
    function deposit(bytes32 accountId, uint256 amount) external nonReentrant whenNotPaused {
        if (accounts[accountId].owner == address(0)) revert UnknownAccount();
        if (amount == 0) revert InvalidAmount();
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - before; // fix A-03: never over-credit
        if (received == 0) revert InvalidAmount();
        accounts[accountId].available += received;
        totalLiabilities += received;
        emit Deposited(accountId, msg.sender, received);
    }

    /// @notice Owner withdraws unprotected funds to any address. Works even while paused
    ///         (self-custody escape hatch: pausing must never trap user money).
    function withdraw(bytes32 accountId, address to, uint256 amount) external nonReentrant {
        _onlyOwner(accountId);
        _checkRecipient(to);
        _debitAvailable(accountId, amount);
        token.safeTransfer(to, amount);
        emit Withdrawal(accountId, to, amount);
    }

    // ------------------------------------------------------------------ vaults (PRD §7)

    function createVault(bytes32 accountId, uint256 target, uint64 targetDate, Unlock unlock) external returns (uint256 vaultId) {
        _onlyOwner(accountId);
        if (target == 0) revert InvalidAmount();
        if (targetDate <= block.timestamp) revert InvalidDate();
        vaultId = nextVaultId++;
        vaults[vaultId] = Vault(accountId, target, targetDate, unlock, false, 0, 0, false);
        emit VaultCreated(vaultId, accountId, target, targetDate, unlock);
    }

    /// @notice Move available funds into a vault. The operator may do this too (it only ever
    ///         increases protection), within its mandate.
    function fundVault(uint256 vaultId, uint256 amount) external nonReentrant {
        Vault storage v = _vault(vaultId);
        Account storage a = accounts[v.accountId];
        if (amount == 0) revert InvalidAmount();
        if (msg.sender != a.owner) {
            // fix A-04: the operator may only top up vaults the owner opted in, and never beyond target
            if (!v.operatorFunding) revert OperatorFundingDisabled();
            if (v.balance + amount > v.target) revert ExceedsTarget();
            _useMandate(v.accountId, amount);
        }
        if (a.available < amount) revert InsufficientAvailable();
        a.available -= amount;
        v.balance += amount;
        if (!v.targetReached && v.balance >= v.target) v.targetReached = true;
        emit VaultFunded(vaultId, amount, v.targetReached);
    }

    function setVaultOperatorFunding(uint256 vaultId, bool enabled) external {
        Vault storage v = _vault(vaultId);
        _onlyOwner(v.accountId);
        v.operatorFunding = enabled;
        emit VaultOperatorFunding(vaultId, enabled);
    }

    function isUnlocked(uint256 vaultId) public view returns (bool) {
        Vault storage v = _vault(vaultId);
        bool dateMet = block.timestamp >= v.targetDate;
        if (v.unlock == Unlock.Date) return dateMet;
        if (v.unlock == Unlock.Amount) return v.targetReached;
        return dateMet && v.targetReached;
    }

    /// @notice Amount the owner may move out of the vault now.
    ///         Locked: only the excess above target. Unlocked: everything. Never repayment reserves.
    function releasable(uint256 vaultId) public view returns (uint256) {
        Vault storage v = _vault(vaultId);
        uint256 free = v.balance - v.reserved;
        if (isUnlocked(vaultId)) return free;
        return v.balance > v.target ? _min(v.balance - v.target, free) : 0;
    }

    function releaseFromVault(uint256 vaultId, uint256 amount) external nonReentrant {
        Vault storage v = _vault(vaultId);
        _onlyOwner(v.accountId);
        if (amount == 0) revert InvalidAmount();
        uint256 r = releasable(vaultId);
        if (amount > r) revert ExceedsReleasable(r);
        v.balance -= amount;
        accounts[v.accountId].available += amount;
        emit VaultReleased(vaultId, amount);
    }

    /// @notice Rules can only get stricter, and never after the vault was fully funded.
    function tightenVault(uint256 vaultId, uint256 newTarget, uint64 newTargetDate, Unlock newUnlock) external {
        Vault storage v = _vault(vaultId);
        _onlyOwner(v.accountId);
        if (v.targetReached) revert RulesImmutable();
        if (newTarget < v.target || newTargetDate < v.targetDate) revert OnlyTighten();
        if (newUnlock != v.unlock && newUnlock != Unlock.Both) revert OnlyTighten();
        v.target = newTarget;
        v.targetDate = newTargetDate;
        v.unlock = newUnlock;
        if (v.balance >= newTarget) v.targetReached = true;
        emit VaultTightened(vaultId, newTarget, newTargetDate, newUnlock);
    }

    // ------------------------------------------------------------------ operator (PRD §13.3)

    function setOperator(bytes32 accountId, address operator, uint256 maxPerTx, uint256 dailyCap, uint64 expiresAt) external {
        _onlyOwner(accountId);
        if (operator == address(0)) revert ZeroAddress();
        if (expiresAt <= block.timestamp) revert InvalidDate();
        mandates[accountId] = Mandate(operator, maxPerTx, dailyCap, expiresAt, 0, 0);
        emit OperatorSet(accountId, operator, maxPerTx, dailyCap, expiresAt);
    }

    function revokeOperator(bytes32 accountId) external {
        _onlyOwner(accountId);
        delete mandates[accountId];
        emit OperatorRevoked(accountId);
    }

    /// @notice Operator pays out of the account's *available* balance (never vaults), e.g. to a
    ///         Paycrest order's receive address. Each `ref` (the Agapay transaction id) is single-use.
    function operatorPayout(bytes32 accountId, address to, uint256 amount, bytes32 ref) external nonReentrant whenNotPaused {
        _checkRecipient(to);
        if (usedPayoutRef[accountId][ref]) revert RefUsed(); // fix A-02: refs are scoped per account
        _useMandate(accountId, amount);
        usedPayoutRef[accountId][ref] = true;
        _debitAvailable(accountId, amount);
        token.safeTransfer(to, amount);
        emit Payout(accountId, to, amount, ref);
    }

    // ------------------------------------------------------------------ vault-backed loans & the repayment exception (PRD §7.4, §10)

    /// @notice Borrower requests a loan against one of their vaults from another account's lender.
    function requestLoan(uint256 vaultId, bytes32 lenderAccountId, uint256 principal, uint256 repayAmount, uint64 repayAt) external returns (uint256 loanId) {
        Vault storage v = _vault(vaultId);
        _onlyOwner(v.accountId);
        address lenderOwner = accounts[lenderAccountId].owner;
        if (lenderOwner == address(0)) revert UnknownAccount();
        if (lenderAccountId == v.accountId || lenderOwner == msg.sender) revert SameParty();
        if (principal == 0 || repayAmount < principal) revert InvalidAmount();
        if (repayAt <= block.timestamp || repayAt >= v.targetDate) revert InvalidDate();
        _checkCommitment(v, repayAmount);
        loanId = nextLoanId++;
        loans[loanId] = Loan(vaultId, lenderAccountId, principal, repayAmount, repayAt, uint64(block.timestamp), LoanStatus.Requested);
        emit LoanRequested(loanId, vaultId, lenderAccountId, principal, repayAmount, repayAt);
    }

    /// @notice Platform lending desk attests eligibility and that the parties are distinct, verified entities.
    function approveLoan(uint256 loanId) external onlyRole(LENDING_ROLE) {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Requested) revert BadLoanState();
        l.status = LoanStatus.Approved;
        emit LoanApproved(loanId, msg.sender);
    }

    /// @notice Lender funds an approved loan: principal moves from the lender's available balance to the
    ///         borrower's available balance, and the repayment amount is reserved in the borrower's vault.
    function fundLoan(uint256 loanId) external nonReentrant whenNotPaused {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Approved) revert BadLoanState();
        _onlyOwner(l.lenderAccountId);
        if (block.timestamp > l.requestedAt + REQUEST_TTL) revert RequestExpired();
        Vault storage v = vaults[l.vaultId];
        if (l.repayAt >= v.targetDate || l.repayAt <= block.timestamp) revert InvalidDate();
        _checkCommitment(v, l.repayAmount); // re-checked: vault may have changed since the request
        Account storage lender = accounts[l.lenderAccountId];
        if (lender.available < l.principal) revert InsufficientAvailable();
        lender.available -= l.principal;
        accounts[v.accountId].available += l.principal;
        v.reserved += l.repayAmount;
        l.status = LoanStatus.Active;
        emit LoanFunded(loanId, l.principal);
    }

    /// @notice Borrower repays manually (early or on time) from their available balance.
    function repayLoan(uint256 loanId) external nonReentrant {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) revert BadLoanState();
        Vault storage v = vaults[l.vaultId];
        if (accounts[v.accountId].owner != msg.sender) revert NotBorrower();
        Account storage b = accounts[v.accountId];
        if (b.available < l.repayAmount) revert InsufficientAvailable();
        b.available -= l.repayAmount;
        accounts[l.lenderAccountId].available += l.repayAmount;
        v.reserved -= l.repayAmount;
        l.status = LoanStatus.Repaid;
        emit LoanRepaid(loanId, l.repayAmount, false);
    }

    /// @notice The authorised repayment exception: once due, anyone (keeper) can move exactly the agreed
    ///         amount from the borrower's vault into the lender's treasury account.
    function executeRepayment(uint256 loanId) external nonReentrant whenNotPaused {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) revert BadLoanState();
        if (block.timestamp < l.repayAt) revert RepaymentNotDue();
        Vault storage v = vaults[l.vaultId];
        v.reserved -= l.repayAmount;
        v.balance -= l.repayAmount;
        accounts[l.lenderAccountId].available += l.repayAmount;
        l.status = LoanStatus.Repaid;
        emit LoanRepaid(loanId, l.repayAmount, true);
    }

    /// @notice Only the lender can waive repayment, which releases the borrower's reservation.
    function forgiveLoan(uint256 loanId) external {
        Loan storage l = loans[loanId];
        if (l.status != LoanStatus.Active) revert BadLoanState();
        if (accounts[l.lenderAccountId].owner != msg.sender) revert NotLender();
        vaults[l.vaultId].reserved -= l.repayAmount;
        l.status = LoanStatus.Forgiven;
        emit LoanForgiven(loanId);
    }

    // ------------------------------------------------------------------ platform administration

    function pause() external onlyRole(PAUSER_ROLE) { _pause(); }
    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) { _unpause(); }

    /// @notice Sweep tokens sent here by mistake. For the treasury token, only the excess over
    ///         user liabilities can ever be swept.
    function sweep(IERC20 t, address to, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (address(t) == address(token)) {
            uint256 excess = token.balanceOf(address(this)) - totalLiabilities;
            if (amount > excess) revert CannotSweepToken();
        }
        t.safeTransfer(to, amount);
        emit ExcessSwept(to, amount);
    }

    // ------------------------------------------------------------------ internals

    function _onlyOwner(bytes32 accountId) internal view {
        address o = accounts[accountId].owner;
        if (o == address(0)) revert UnknownAccount();
        if (o != msg.sender) revert NotOwner();
    }

    function _vault(uint256 vaultId) internal view returns (Vault storage v) {
        v = vaults[vaultId];
        if (v.accountId == bytes32(0)) revert UnknownVault();
    }

    function _checkRecipient(address to) internal view {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert SelfTransfer(); // fix A-05
    }

    function _checkCommitment(Vault storage v, uint256 extra) internal view {
        if (v.reserved + extra > (v.balance * COMMITMENT_BPS) / 10000) revert ExceedsCommitmentLimit();
    }

    function _debitAvailable(bytes32 accountId, uint256 amount) internal {
        if (amount == 0) revert InvalidAmount();
        Account storage a = accounts[accountId];
        if (a.available < amount) revert InsufficientAvailable();
        a.available -= amount;
        totalLiabilities -= amount;
    }

    function _useMandate(bytes32 accountId, uint256 amount) internal {
        Mandate storage m = mandates[accountId];
        if (m.operator == address(0) || m.operator != msg.sender) revert NotOperator();
        if (block.timestamp >= m.expiresAt) revert MandateExpired();
        if (amount > m.maxPerTx) revert ExceedsPerTxCap();
        uint64 today = uint64(block.timestamp / 1 days);
        if (m.day != today) { m.day = today; m.spent = 0; }
        if (m.spent + amount > m.dailyCap) revert ExceedsDailyCap();
        m.spent += amount;
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) { return a < b ? a : b; }
}
