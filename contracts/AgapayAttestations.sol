// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IBalanceThresholdVerifier {
    function verifyProof(uint[2] calldata a, uint[2][2] calldata b, uint[2] calldata c, uint[3] calldata pubSignals) external view returns (bool);
}
interface ISolvencyVerifier {
    function verifyProof(uint[2] calldata a, uint[2][2] calldata b, uint[2] calldata c, uint[2] calldata pubSignals) external view returns (bool);
}
interface ITreasury {
    function token() external view returns (IERC20);
}

/// @title Agapay zero-knowledge attestations (PRD §18.3)
/// @notice - Proof of solvency: verified against the treasury's *live* on-chain token balance, so Agapay
///           cannot overstate reserves.
///         - Balance snapshots: Agapay publishes Merkle roots of private balance commitments; businesses
///           prove "balance >= X" to lenders without revealing the balance (selective disclosure).
contract AgapayAttestations is AccessControl {
    bytes32 public constant ATTESTOR_ROLE = keccak256("ATTESTOR_ROLE");
    /// @dev BN254 scalar field; public inputs must be canonical (< r) to rule out malleable encodings.
    uint256 internal constant SNARK_FIELD = 21888242871839275617830492394598311451244672542440643478768227034449495552617;

    IBalanceThresholdVerifier public immutable thresholdVerifier;
    ISolvencyVerifier public immutable solvencyVerifier;
    ITreasury public immutable treasury;

    struct Snapshot { uint64 publishedAt; bool exists; }
    struct SolvencyRecord { uint256 commitmentsRoot; uint256 reserves; uint256 liabilitiesCount; uint64 provedAt; }

    mapping(uint256 => Snapshot) public snapshots; // balance-snapshot root => info
    uint256 public latestSnapshotRoot;
    SolvencyRecord public latestSolvency;
    mapping(bytes32 => bool) public usedEligibilityProof; // replay guard for on-chain attestations

    event SnapshotPublished(uint256 indexed root, uint64 at);
    event SolvencyProven(uint256 indexed commitmentsRoot, uint256 reserves, uint64 at);
    event EligibilityAttested(uint256 indexed root, uint256 threshold, uint256 indexed context, address indexed by);

    error UnknownSnapshot();
    error InvalidProof();
    error NotCanonical();
    error ProofReused();
    error StaleSnapshot();

    uint64 public constant SNAPSHOT_MAX_AGE = 30 days;

    constructor(address admin, IBalanceThresholdVerifier tv, ISolvencyVerifier sv, ITreasury tr) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ATTESTOR_ROLE, admin);
        thresholdVerifier = tv; solvencyVerifier = sv; treasury = tr;
    }

    function publishSnapshot(uint256 root) external onlyRole(ATTESTOR_ROLE) {
        if (root == 0 || root >= SNARK_FIELD) revert NotCanonical();
        snapshots[root] = Snapshot(uint64(block.timestamp), true);
        latestSnapshotRoot = root;
        emit SnapshotPublished(root, uint64(block.timestamp));
    }

    /// @notice Attestor-only: the proof binds the root to live reserves, but commitmentsRoot and liabilitiesCount are caller-supplied,
    ///         so anyone could otherwise overwrite latestSolvency with a valid proof over arbitrary commitments.
    function proveSolvency(uint256 commitmentsRoot, uint256 liabilitiesCount, uint[2] calldata a, uint[2][2] calldata b, uint[2] calldata c) external onlyRole(ATTESTOR_ROLE) {
        uint256 reserves = treasury.token().balanceOf(address(treasury));
        if (commitmentsRoot >= SNARK_FIELD) revert NotCanonical();
        if (!solvencyVerifier.verifyProof(a, b, c, [commitmentsRoot, reserves])) revert InvalidProof();
        latestSolvency = SolvencyRecord(commitmentsRoot, reserves, liabilitiesCount, uint64(block.timestamp));
        emit SolvencyProven(commitmentsRoot, reserves, uint64(block.timestamp));
    }

    /// @notice Read-only check a lender can call (no gas when called off-chain).
    function checkEligibility(uint256 root, uint256 threshold, uint256 context, uint[2] calldata a, uint[2][2] calldata b, uint[2] calldata c) public view returns (bool) {
        Snapshot memory s = snapshots[root];
        if (!s.exists) revert UnknownSnapshot();
        if (block.timestamp > s.publishedAt + SNAPSHOT_MAX_AGE) revert StaleSnapshot();
        if (threshold >= SNARK_FIELD || context >= SNARK_FIELD) revert NotCanonical();
        return thresholdVerifier.verifyProof(a, b, c, [root, threshold, context]);
    }

    /// @notice Record an eligibility attestation on-chain (e.g. for a lending pool). Each proof is usable once.
    function attestEligibility(uint256 root, uint256 threshold, uint256 context, uint[2] calldata a, uint[2][2] calldata b, uint[2] calldata c) external {
        bytes32 key = keccak256(abi.encode(root, threshold, context));
        if (usedEligibilityProof[key]) revert ProofReused();
        if (!checkEligibility(root, threshold, context, a, b, c)) revert InvalidProof();
        usedEligibilityProof[key] = true;
        emit EligibilityAttested(root, threshold, context, msg.sender);
    }
}
