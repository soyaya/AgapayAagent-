import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/engine/api.js';
import { DomainError } from '../../src/engine/engine.js';
import { demo, minimal, N } from '../helpers.js';

describe('ledger: posting', () => {
  test('happy: balanced entry updates both accounts', () => {
    const { eng, acc } = minimal({ fund: '1000' });
    const op = eng.operatingGl(acc.id, 'NGN'); const out = eng.ledgerAccount(acc.id, 'external_out', 'NGN', 'expense', '');
    eng.post({ accountId: acc.id, txnId: 't', memo: 'm', lines: [{ gl: out.id, debit: 100, credit: 0 }, { gl: op.id, debit: 0, credit: 100 }] });
    assert.equal(eng.operatingBalance(acc.id, 'NGN'), N('1000') - 100);
    assert.equal(eng.glBalance(out.id), 100);
  });
  test('sad: unbalanced, zero, negative lines, mixed assets', () => {
    const { eng, acc } = minimal({ fund: '1000' });
    const op = eng.operatingGl(acc.id, 'NGN'); const opU = eng.operatingGl(acc.id, 'USDC'); const out = eng.ledgerAccount(acc.id, 'external_out', 'NGN', 'expense', '');
    const p = (lines) => () => eng.post({ accountId: acc.id, txnId: 't', memo: 'm', lines });
    assert.throws(p([{ gl: out.id, debit: 5, credit: 0 }, { gl: op.id, debit: 0, credit: 4 }]), /does not balance/);
    assert.throws(p([{ gl: out.id, debit: 0, credit: 0 }, { gl: op.id, debit: 0, credit: 0 }]), /does not balance/);
    assert.throws(p([{ gl: out.id, debit: -5, credit: 0 }, { gl: op.id, debit: 0, credit: -5 }]), /Negative/);
    assert.throws(p([{ gl: out.id, debit: 5, credit: 0 }, { gl: opU.id, debit: 0, credit: 5 }]), /single asset/);
    assert.throws(p([{ gl: out.id, debit: 1.5, credit: 0 }, { gl: op.id, debit: 0, credit: 1.5 }]), DomainError);
  });
  test('sad: asset accounts can never go negative', () => {
    const { eng, acc } = minimal({ fund: '10' });
    const op = eng.operatingGl(acc.id, 'NGN'); const out = eng.ledgerAccount(acc.id, 'external_out', 'NGN', 'expense', '');
    assert.throws(() => eng.post({ accountId: acc.id, txnId: 't', memo: 'm', lines: [{ gl: out.id, debit: N('11'), credit: 0 }, { gl: op.id, debit: 0, credit: N('11') }] }), /negative/);
    assert.equal(eng.operatingBalance(acc.id, 'NGN'), N('10'));
  });
  test('sad: a journal entry cannot span two financial accounts', () => {
    const { eng, org, personal } = demo();
    const a = eng.operatingGl(org, 'NGN'); const b = eng.operatingGl(personal, 'NGN');
    assert.throws(() => eng.post({ accountId: org, txnId: 't', memo: 'm', lines: [{ gl: b.id, debit: 100, credit: 0 }, { gl: a.id, debit: 0, credit: 100 }] }), /one financial account/);
  });
});

describe('ledger: trial balance and running-balance cache', () => {
  test('seeded world is balanced and cache-consistent for every account', () => {
    const { eng } = demo();
    for (const a of eng.s.accounts) { const tb = eng.trialBalance(a.id); assert.ok(tb.balanced); assert.ok(tb.cacheConsistent); }
  });
  test('cache is rebuilt correctly when state is reloaded from JSON', () => {
    const { app, org } = demo();
    const json = JSON.parse(JSON.stringify(app.state));
    for (const l of json.ledgerAccounts) { l.dr = 999; l.cr = 1; } // stale/tampered cache in the file
    const reloaded = createApp(json);
    assert.equal(reloaded.eng.operatingBalance(org, 'NGN'), app.eng.operatingBalance(org, 'NGN'));
    assert.ok(reloaded.eng.trialBalance(org).cacheConsistent);
  });
  test('bookkeeping detects a tampered cache, raises a critical exception and repairs it', () => {
    const { app, eng, org, d } = demo();
    eng.operatingGl(org, 'NGN').dr += 5000; // simulate corruption
    assert.equal(eng.trialBalance(org).cacheConsistent, false);
    d('runAgents', { accountId: org });
    assert.ok(app.state.exceptions.some((e) => e.category === 'ledger_integrity' && e.severity === 'critical'));
    assert.ok(eng.trialBalance(org).cacheConsistent);
  });
  test('performance: 2,000 postings stay fast', () => {
    const { eng, acc, A, vault } = minimal({ fund: '1000000' });
    const v = vault({ target: N('10000000') });
    const t0 = Date.now();
    for (let i = 0; i < 2000; i++) eng.transfer(A, { accountId: acc.id, asset: 'NGN', amount: 100, from: { kind: 'operating' }, to: { kind: 'vault', id: v.id } });
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
    assert.equal(eng.vaultBalance(eng.find('vaults', v.id)), 200000);
  });
});
