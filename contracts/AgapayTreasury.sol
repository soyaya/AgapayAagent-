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
        uint256 reserved; // committed to active repayment mandates
    }

    struct Mandate {
        address operator;
        uint256 maxPerTx;
        uint256 dailyCap;
        uint64 expiresAt;
        uint64 day; // day index of `spent`
        uint256 spent;
    }

    struct Repayment {
        uint256 vaultId;
        address to; // lender (or lender vault); only the lender can release the mandate
        uint256 amount;
        uint64 executeAfter;
        bool active;
    }

    IERC20 public immutable token;

    mapping(bytes32 => Account) public accounts;
    mapping(uint256 => Vault) public vaults;
    mapping(bytes32 => Mandate) public mandates;
    mapping(uint256 => Repayment) public repayments;
    mapping(bytes32 => bool) public usedPayoutRef;
    uint256 public nextVaultId = 1;
    uint256 public nextRepaymentId = 1;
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
    event RepaymentAuthorized(uint256 indexed id, uint256 indexed vaultId, address indexed to, uint256 amount, uint64 executeAfter);
    event RepaymentExecuted(uint256 indexed id, uint256 amount);
    event RepaymentReleased(uint256 indexed id);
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
    error RepaymentNotDue();
    error RepaymentInactive();
    error CannotSweepToken();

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
        token.safeTransferFrom(msg.sender, address(this), amount);
        accounts[accountId].available += amount;
        totalLiabilities += amount;
        emit Deposited(accountId, msg.sender, amount);
    }

    /// @notice Owner withdraws unprotected funds to any address. Works even while paused
    ///         (self-custody escape hatch: pausing must never trap user money).
    function withdraw(bytes32 accountId, address to, uint256 amount) external nonReentrant {
        _onlyOwner(accountId);
        if (to == address(0)) revert ZeroAddress();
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
        vaults[vaultId] = Vault(accountId, target, targetDate, unlock, false, 0, 0);
        emit VaultCreated(vaultId, accountId, target, targetDate, unlock);
    }

    /// @notice Move available funds into a vault. The operator may do this too (it only ever
    ///         increases protection), within its mandate.
    function fundVault(uint256 vaultId, uint256 amount) external nonReentrant {
        Vault storage v = _vault(vaultId);
        Account storage a = accounts[v.accountId];
        if (msg.sender != a.owner) _useMandate(v.accountId, amount);
        if (amount == 0) revert InvalidAmount();
        if (a.available < amount) revert InsufficientAvailable();
        a.available -= amount;
        v.balance += amount;
        if (!v.targetReached && v.balance >= v.target) v.targetReached = true;
        emit VaultFunded(vaultId, amount, v.targetReached);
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
        if (to == address(0)) revert ZeroAddress();
        if (usedPayoutRef[ref]) revert RefUsed();
        _useMandate(accountId, amount);
        usedPayoutRef[ref] = true;
        _debitAvailable(accountId, amount);
        token.safeTransfer(to, amount);
        emit Payout(accountId, to, amount, ref);
    }

    // ------------------------------------------------------------------ loan repayment exception (PRD §7.4, §10.6)

    /// @notice Borrower (vault owner) irrevocably commits part of a vault to repay a lender.
    ///         The repayment date must precede the vault's target date.
    function authorizeRepayment(uint256 vaultId, address to, uint256 amount, uint64 executeAfter) external returns (uint256 id) {
        Vault storage v = _vault(vaultId);
        _onlyOwner(v.accountId);
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0 || amount > v.balance - v.reserved) revert InvalidAmount();
        if (executeAfter >= v.targetDate || executeAfter <= block.timestamp) revert InvalidDate();
        v.reserved += amount;
        id = nextRepaymentId++;
        repayments[id] = Repayment(vaultId, to, amount, executeAfter, true);
        emit RepaymentAuthorized(id, vaultId, to, amount, executeAfter);
    }

    /// @notice Anyone (keeper) can execute a due repayment: exactly the agreed amount, to the agreed lender.
    function executeRepayment(uint256 id) external nonReentrant whenNotPaused {
        Repayment storage r = repayments[id];
        if (!r.active) revert RepaymentInactive();
        if (block.timestamp < r.executeAfter) revert RepaymentNotDue();
        Vault storage v = vaults[r.vaultId];
        r.active = false;
        v.reserved -= r.amount;
        v.balance -= r.amount;
        totalLiabilities -= r.amount;
        token.safeTransfer(r.to, r.amount);
        emit RepaymentExecuted(id, r.amount);
    }

    /// @notice Only the lender can release a borrower's commitment (e.g. repaid manually).
    function releaseRepayment(uint256 id) external {
        Repayment storage r = repayments[id];
        if (!r.active) revert RepaymentInactive();
        if (msg.sender != r.to) revert NotLender();
        r.active = false;
        vaults[r.vaultId].reserved -= r.amount;
        emit RepaymentReleased(id);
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
