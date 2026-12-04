pragma circom 2.1.6;
include "./circomlib/poseidon.circom";
include "./circomlib/comparators.circom";
include "./circomlib/bitify.circom";

// PRD §18.3: proof of solvency. Proves Σ liabilities <= reserves for a committed set of customer
// balances without revealing any balance. Each customer can check their own commitment
// c_i = Poseidon(balance_i, salt_i) is a leaf under `commitmentsRoot` (inclusion check off-circuit).
// `reserves` is read from the chain by the on-chain verifier, not supplied by Agapay.
template Solvency(n, depth) {
    signal input commitmentsRoot; // public
    signal input reserves;        // public
    signal input balances[n];     // private
    signal input salts[n];        // private

    component bits[n];
    component c[n];
    signal running[n + 1];
    running[0] <== 0;
    for (var i = 0; i < n; i++) {
        // CRITICAL: without this range check a prover could add p - x ("negative" balance) and hide x of liabilities.
        bits[i] = Num2Bits(64); bits[i].in <== balances[i];
        c[i] = Poseidon(2); c[i].inputs[0] <== balances[i]; c[i].inputs[1] <== salts[i];
        running[i + 1] <== running[i] + balances[i];
    }
    component rBits = Num2Bits(80); rBits.in <== reserves;

    // Merkle root over the n commitments (n = 2^depth)
    component nodes[n - 1];
    signal level[2 * n - 1];
    for (var i = 0; i < n; i++) level[i] <== c[i].out;
    var k = 0;
    for (var i = 0; i < n - 1; i++) {
        nodes[i] = Poseidon(2);
        nodes[i].inputs[0] <== level[2 * i];
        nodes[i].inputs[1] <== level[2 * i + 1];
        level[n + i] <== nodes[i].out;
    }
    level[2 * n - 2] === commitmentsRoot;

    component le = LessEqThan(80);
    le.in[0] <== running[n]; le.in[1] <== reserves;
    le.out === 1;
}

component main { public [commitmentsRoot, reserves] } = Solvency(16, 4);
