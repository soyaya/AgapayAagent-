pragma circom 2.1.6;
include "./circomlib/poseidon.circom";
include "./circomlib/comparators.circom";
include "./circomlib/bitify.circom";
include "./merkle.circom";

// PRD §18.3: private collateral verification / credit eligibility / selective disclosure.
// Proves: "an account in the published Agapay balance snapshot (root) holds >= threshold",
// without revealing the account, its balance, or its position in the tree.
//   leaf = Poseidon(Poseidon(accountSecret), balance, salt)
// `context` binds the proof to one verifier (e.g. a lender + request id) so it cannot be replayed elsewhere.
template BalanceThreshold(depth) {
    // public
    signal input root;
    signal input threshold;
    signal input context;
    // private
    signal input accountSecret;
    signal input balance;
    signal input salt;
    signal input pathElements[depth];
    signal input pathIndices[depth];

    // Range checks: values must be genuine 64-bit amounts (blocks field-wraparound tricks).
    component bBits = Num2Bits(64); bBits.in <== balance;
    component tBits = Num2Bits(64); tBits.in <== threshold;

    component key = Poseidon(1); key.inputs[0] <== accountSecret;
    component leaf = Poseidon(3);
    leaf.inputs[0] <== key.out; leaf.inputs[1] <== balance; leaf.inputs[2] <== salt;

    component tree = MerkleRoot(depth);
    tree.leaf <== leaf.out;
    for (var i = 0; i < depth; i++) { tree.pathElements[i] <== pathElements[i]; tree.pathIndices[i] <== pathIndices[i]; }
    tree.root === root;

    component ge = GreaterEqThan(64);
    ge.in[0] <== balance; ge.in[1] <== threshold;
    ge.out === 1;

    signal contextSquared; contextSquared <== context * context; // binds `context` into the proof
}

component main { public [root, threshold, context] } = BalanceThreshold(8);
