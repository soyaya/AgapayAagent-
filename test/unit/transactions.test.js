import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { minimal, demo, N, U } from '../helpers.js';

describe('transactions: endpoint matrix (money can only move along legal paths)', () => {
  const t = minimal({ fund: '1000' });
  const v = t.vault(); const r = t.recipient();
  const tryTx = (type, source, destination) => t.eng.initiateTransaction(t.A, { accountId: t.acc.id, type, asset: 'NGN', amount: 100, source, destination });
  const OP = { kind: 'operating' }; const EXT = { kind: 'external', id: r.id }; const V = { kind: 'vault', id: v.id }; const RAW = { kind: 'external' };
  const illegal = [
    ['transfer', RAW, OP, 'mint money via transfer'], ['transfer', OP, OP, 'operating to itself'], ['transfer', V, V, 'vault to itself'],
    ['payout', RAW, EXT, 'pay from nowhere'], ['payout', V, EXT, 'payout typed wrong'], ['vault_withdrawal', V, EXT, 'withdrawal sent out'],
    ['deposit', OP, V, 'deposit from operating'], ['transfer', OP, EXT, 'transfer sent out'], ['payout', OP, { kind: 'external' }, 'payout with no recipient'],
  ];
  for (const [type, s, dd, why] of illegal) test(`rejects ${why}`, () => assert.equal(tryTx(type, s, dd).status, 'rejected'));
  test('rejects unknown type outright (no record)', () => { const n = t.eng.s.transactions.length; assert.throws(() => tryTx('teleport', OP, V), /Unknown transaction type/); assert.equal(t.eng.s.transactions.length, n); });
  test('users cannot create refunds directly; agents cannot create deposits', () => {
    assert.equal(tryTx('refund', { kind: 'external', id: r.id }, OP).status, 'rejected');
    assert.equal(t.eng.initiateTransaction({ type: 'agent', id: 'agent_payment' }, { accountId: t.acc.id, type: 'deposit', asset: 'NGN', amount: 1, source: RAW, destination: OP }).status, 'rejected');
  });
  test('legal paths work', () => { assert.equal(tryTx('transfer', OP, V).status, 'settled'); assert.equal(tryTx('payout', OP, EXT).status, 'pending_settlement'); });
});

describe('transactions: deposits & settlement', () => {
  test('deposit is pending and invisible to balances until confirmed', () => {
    const t = minimal({ fund: '0' });
    const d = t.d('deposit', { accountId: t.acc.id, asset: 'NGN', amount: N('500') }).result;
    assert.equal(d.status, 'pending_settlement');
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), 0);
    assert.equal(t.eng.s.journal.length, 0);
    t.eng.processProvider();
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), N('500'));
    assert.equal(t.eng.s.reconciliation.filter((x) => x.txnId === d.id).length, 1);
  });
  test('deposit straight into a vault updates progress and can fully fund it', () => {
    const t = minimal({ fund: '0' }); const v = t.vault({ target: N('100') });
    t.d('deposit', { accountId: t.acc.id, asset: 'NGN', amount: N('100'), destination: { kind: 'vault', id: v.id } });
    assert.equal(t.eng.vaultView(t.eng.find('vaults', v.id)).pending, N('100'));
    t.eng.processProvider();
    assert.ok(t.eng.find('vaults', v.id).fundedAt);
  });
  test('sad: malformed deposits are refused and leave no record', () => {
    const t = minimal({ fund: '0' });
    for (const p of [{ amount: '100' }, { amount: -1 }, { amount: 0 }, { amount: 1.5 }, { asset: 'BTC' }, { asset: 'EUR' }]) {
      const r = t.d('deposit', { accountId: t.acc.id, asset: 'NGN', amount: 100, ...p });
      assert.ok(!r.ok || r.result.status === 'rejected', JSON.stringify(p));
    }
    assert.equal(t.eng.s.transactions.filter((x) => x.status !== 'rejected').length, 0);
  });
  test('USDC deposits settle on Arbitrum with 12 confirmations and stay separate from fiat', () => {
    const t = minimal({ fund: '0' });
    t.d('deposit', { accountId: t.acc.id, asset: 'USDC', amount: U('25') }); t.eng.processProvider();
    assert.equal(t.eng.operatingBalance(t.acc.id, 'USDC'), U('25'));
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), 0);
    assert.equal(t.eng.s.providerRecords.at(-1).confirmations, 12);
  });
});

describe('transactions: idempotency', () => {
  test('same key + same request returns the same transaction (no double charge)', () => {
    const t = minimal({ fund: '1000' }); const r = t.recipient();
    const p = { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('100'), idempotencyKey: 'k' };
    const a = t.d('pay', p).result; const b = t.d('pay', p).result;
    assert.equal(a.id, b.id); t.eng.processProvider();
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), N('900'));
  });
  test('same key + different request is a conflict', () => {
    const t = minimal({ fund: '1000' }); const r = t.recipient();
    t.d('pay', { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('100'), idempotencyKey: 'k' });
    assert.equal(t.d('pay', { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('101'), idempotencyKey: 'k' }).error.code, 'IDEMPOTENCY_CONFLICT');
  });
  test('keys are scoped per account', () => {
    const t = demo();
    const a = t.d('deposit', { accountId: t.org, asset: 'NGN', amount: 100, idempotencyKey: 'same' }).result;
    const b = t.d('deposit', { accountId: t.personal, asset: 'NGN', amount: 100, idempotencyKey: 'same' }).result;
    assert.notEqual(a.id, b.id); assert.equal(b.accountId, t.personal);
  });
});

describe('transactions: funds, holds, reservations', () => {
  test('in-flight payouts are held: you cannot spend the same money twice', () => {
    const t = minimal({ fund: '100' }); const r = t.recipient();
    assert.equal(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('80') }).status, 'pending_settlement');
    assert.equal(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('30') }).status, 'rejected');
    assert.equal(t.eng.freeOperating(t.acc.id, 'NGN'), N('20'));
  });
  test('money reserved for obligations cannot be spent elsewhere, but pays its own obligation', () => {
    const t = minimal({ fund: '100' }); const r = t.recipient();
    const o = t.eng.createObligation(t.A, { accountId: t.acc.id, name: 'Rent', asset: 'NGN', amount: N('90'), dueDate: '2026-12-10', recipientId: r.id });
    t.eng.runAllocation(t.acc.id, 'NGN');
    assert.equal(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('20') }).status, 'rejected');
    const p = t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('90'), obligationId: o.id });
    assert.equal(p.status, 'pending_settlement'); assert.equal(p.earmarkUsed, N('90'));
    t.eng.processProvider();
    assert.equal(t.eng.find('obligations', o.id).status, 'paid');
  });
  test('a failed obligation payment restores its reservation', () => {
    const t = minimal({ fund: '100' }); const bad = t.recipient('Bad', '1234560000');
    const o = t.eng.createObligation(t.A, { accountId: t.acc.id, name: 'Bill', asset: 'NGN', amount: N('50'), dueDate: '2026-12-10', recipientId: bad.id });
    t.eng.runAllocation(t.acc.id, 'NGN');
    t.eng.pay(t.A, { accountId: t.acc.id, recipientId: bad.id, asset: 'NGN', amount: N('50'), obligationId: o.id }); t.eng.processProvider();
    assert.equal(t.eng.obligationView(t.eng.find('obligations', o.id)).reserved, N('50'));
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), N('100'));
  });
  test('obligation overpayment and wrong-account obligation are rejected', () => {
    const t = demo();
    const o = t.app.state.obligations.find((x) => x.accountId === t.org && x.status === 'open');
    assert.equal(t.eng.pay({ type: 'user', id: t.ada }, { accountId: t.org, recipientId: t.rcp('Eko'), asset: 'NGN', amount: o.amount + 1, obligationId: o.id }).status, 'rejected');
    assert.equal(t.eng.pay({ type: 'user', id: t.ada }, { accountId: t.personal, recipientId: t.rcp('Eko'), asset: 'NGN', amount: 1, obligationId: o.id }).status, 'rejected');
  });
});

describe('transactions: compliance & recipients', () => {
  test('unverified accounts cannot send money out (but can receive)', () => {
    const t = minimal({ fund: '100' }); const r = t.recipient(); t.eng.find('users', t.u.id).kyc = 'pending';
    assert.match(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: 100 }).failureReason, /KYC/);
    assert.equal(t.d('deposit', { accountId: t.acc.id, asset: 'NGN', amount: 100 }).result.status, 'pending_settlement');
  });
  test('sanctioned recipients are blocked and raise a critical exception', () => {
    const t = minimal({ fund: '100' }); const r = t.recipient('Blocked Entity Ltd');
    assert.equal(r.sanctioned, true);
    assert.ok(t.eng.s.exceptions.some((e) => e.category === 'compliance' && e.severity === 'critical'));
    assert.match(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: 100 }).failureReason, /sanctions/);
  });
  test('recipient validation: NUBAN length, EVM address, network, name', () => {
    const t = minimal();
    for (const p of [{ accountNumber: '123' }, { accountNumber: 'abcdefghij' }, { name: '' }, { network: 'arbitrum', address: '0x123' }, { network: 'solana', address: '0x' + 'a'.repeat(40) }]) {
      assert.equal(t.d('addRecipient', { accountId: t.acc.id, name: 'X', bank: 'B', accountNumber: '0123456789', ...p }).ok, false, JSON.stringify(p));
    }
  });
  test('asset/recipient compatibility: no NGN to a wallet, no USDC to a bank', () => {
    const t = minimal({ fund: '100' }); const bank = t.recipient();
    t.d('deposit', { accountId: t.acc.id, asset: 'USDC', amount: U('10') }); t.eng.processProvider();
    const wallet = t.eng.addRecipient(t.A, { accountId: t.acc.id, name: 'W', network: 'arbitrum', address: '0x' + 'b'.repeat(40) });
    assert.equal(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: wallet.id, asset: 'NGN', amount: 100 }).status, 'rejected');
    assert.equal(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: bank.id, asset: 'USDC', amount: 100 }).status, 'rejected');
    assert.equal(t.eng.pay(t.A, { accountId: t.acc.id, recipientId: wallet.id, asset: 'USDC', amount: U('5') }).status, 'pending_settlement');
  });
});

describe('transactions: failure, retry, cancel, refund', () => {
  test('transient failure: retry succeeds; retry cap is 3 attempts', () => {
    const t = minimal({ fund: '100' }); const flaky = t.recipient('Flaky', '1234569999');
    const p = t.eng.pay(t.A, { accountId: t.acc.id, recipientId: flaky.id, asset: 'NGN', amount: N('10') }); t.eng.processProvider();
    assert.equal(t.eng.find('transactions', p.id).retryable, true);
    t.d('retryTransaction', { txnId: p.id }); t.eng.processProvider();
    assert.equal(t.eng.find('transactions', p.id).status, 'settled');
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), N('90'));
    assert.equal(t.d('retryTransaction', { txnId: p.id }).error.code, 'RETRY');
  });
  test('cancel: only awaiting-approval or failed; cancelling resolves its exception', () => {
    const t = minimal({ fund: '100' }); const bad = t.recipient('Bad', '1234560000');
    const p = t.eng.pay(t.A, { accountId: t.acc.id, recipientId: bad.id, asset: 'NGN', amount: N('10') }); t.eng.processProvider();
    assert.ok(t.d('cancelTransaction', { txnId: p.id }).ok);
    assert.equal(t.eng.s.exceptions.find((e) => e.dedupKey === `fail:${p.id}`).status, 'resolved');
    const ok = t.eng.pay(t.A, { accountId: t.acc.id, recipientId: t.recipient().id, asset: 'NGN', amount: N('10') });
    assert.equal(t.d('cancelTransaction', { txnId: ok.id }).ok, false);
  });
  test('refund: partial, then remainder, then over-refund rejected; original stays settled', () => {
    const t = minimal({ fund: '100' }); const r = t.recipient();
    const p = t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('40') }); t.eng.processProvider();
    assert.ok(t.d('refundTransaction', { txnId: p.id, amount: N('10') }).ok); t.eng.processProvider();
    assert.ok(t.d('refundTransaction', { txnId: p.id }).ok); t.eng.processProvider();
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), N('100'));
    assert.equal(t.d('refundTransaction', { txnId: p.id, amount: 1 }).ok, false);
    assert.equal(t.eng.find('transactions', p.id).status, 'settled');
    assert.equal(t.d('refundTransaction', { txnId: 'txn_9999' }).error.code, 'NOT_FOUND');
  });
});
