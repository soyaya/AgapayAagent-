// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721URIStorage, ERC721} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";

/// @title AgentIdentityRegistry — ERC-8004 "Trustless Agents" Identity Registry interface
/// @notice One ERC-721 per agent; tokenURI = agentURI → registration JSON (name, services, x402 support,
///         registrations). Used on networks without the reference deployment (e.g. Hedera); on Ethereum the
///         reference registry (0x8004…) exposes the same functions, so the same client code registers there.
contract AgentIdentityRegistry is ERC721URIStorage {
    struct MetadataEntry { string key; bytes value; }
    uint256 public nextAgentId = 1;
    mapping(uint256 => mapping(string => bytes)) private _metadata;

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);
    event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy);
    event MetadataSet(uint256 indexed agentId, string indexed indexedKey, string key, bytes value);
    error NotAgentOwner();

    constructor() ERC721("AgentIdentity", "AGENT") {}

    function register() external returns (uint256 agentId) { return _register(msg.sender, "", new MetadataEntry[](0)); }
    function register(string calldata agentURI) external returns (uint256 agentId) { return _register(msg.sender, agentURI, new MetadataEntry[](0)); }
    function register(string calldata agentURI, MetadataEntry[] calldata metadata) external returns (uint256 agentId) { return _register(msg.sender, agentURI, metadata); }

    function _register(address owner, string memory uri, MetadataEntry[] memory metadata) internal returns (uint256 agentId) {
        agentId = nextAgentId++;
        _safeMint(owner, agentId);
        if (bytes(uri).length > 0) _setTokenURI(agentId, uri);
        for (uint256 i = 0; i < metadata.length; i++) { _metadata[agentId][metadata[i].key] = metadata[i].value; emit MetadataSet(agentId, metadata[i].key, metadata[i].key, metadata[i].value); }
        emit Registered(agentId, uri, owner);
    }
    modifier onlyAgentOwner(uint256 agentId) {
        address o = _ownerOf(agentId);
        if (o == address(0) || (msg.sender != o && !isApprovedForAll(o, msg.sender) && getApproved(agentId) != msg.sender)) revert NotAgentOwner();
        _;
    }
    function setAgentURI(uint256 agentId, string calldata newURI) external onlyAgentOwner(agentId) { _setTokenURI(agentId, newURI); emit URIUpdated(agentId, newURI, msg.sender); }
    function setMetadata(uint256 agentId, string calldata key, bytes calldata value) external onlyAgentOwner(agentId) { _metadata[agentId][key] = value; emit MetadataSet(agentId, key, key, value); }
    function getMetadata(uint256 agentId, string calldata key) external view returns (bytes memory) { return _metadata[agentId][key]; }
}
