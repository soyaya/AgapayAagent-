import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { minimal, demo, N } from '../helpers.js';

const withdraw = (t, v, amt) => t.eng.transfer(t.A, { accountId: t.acc.id, asset: 'NGN', amount: N(amt), from: { kind: 'vault', id: v.id }, to: { kind: 'operating' } });
const fund = (t, v, amt) => t.eng.transfer(t.A, { accountId: t.acc.id, asset: 'NGN', amount: N(amt), from: { kind: 'operating' }, to: { kind: 'vault', id: v.id } });

describe('vaults: creation validation (sad paths)', () => {
  const bad = [
    [{ name: '' }, /name is required/], [{ target: 0 }, /positive/], [{ target: -5 }, /positive/], [{ target: 10.5 }, /integer/],
    [{ targetDate: '2026-12-01' }, /future/], [{ targetDate: 'soon' }, /valid date/], [{ targetDate: '2027-02-30' }, /valid date/],
    [{ unlock: 'whenever' }, /date, amount or both/], [{ asset: 'BTC' }, /Unsupported/], [{ asset: 'EUR' }, /does not hold/],
    [{ funding: { method: 'auto', frequency: 'hourly', amount: 100 } }, /daily, weekly or monthly/],
    [{ funding: { method: 'auto', frequency: 'weekly', amount: 0 } }, /positive/], [{ funding: { method: 'magic' } }, /manual or auto/],
    [{ fundFromDepositsBps: 10001 }, /0% and 100%/], [{ fundFromDepositsBps: -1 }, /0% and 100%/], [{ fundFromDepositsBps: 1.5 }, /0% and 100%/],
    [{ payout: { mode: 'teleport' } }, /payout mode/], [{ payout: { mode: 'recipient', recipientId: 'rcp_9999' } }, /not found/],
  ];
  for (const [o, re] of bad) test(`rejects ${JSON.stringify(o)}`, () => { const t = minimal(); assert.throws(() => t.vault(o), re); assert.equal(t.eng.s.vaults.length, 0); });
  test('rejects payout recipient from another account', () => {
    const t = demo();
    assert.throws(() => t.eng.createVault({ type: 'user', id: t.ada }, { accountId: t.personal, name: 'X', asset: 'NGN', target: 100, targetDate: '2027-05-01', unlock: 'date', payout: { mode: 'recipient', recipientId: t.rcp('Eko') } }), /different account/);
  });
  test('happy: vault for an unverified owner waits for verification, then activates', () => {
    const t = minimal(); t.eng.find('users', t.u.id).kyc = 'pending';
    const v = t.vault();
    assert.equal(v.status, 'pending_verification');
    t.d('verifyIdentity', { subject: 'user', id: t.u.id });
    assert.equal(t.eng.find('vaults', v.id).status, 'active');
  });
});

describe('vaults: golden rules', () => {
  test('date-only: excess releasable early, protected target locked until date, then fully releasable', () => {
    const t = minimal(); const v = t.vault({ target: N('500'), unlock: 'date', targetDate: '2026-12-10' });
    fund(t, v, '700');
    let view = t.eng.vaultView(t.eng.find('vaults', v.id));
    assert.deepEqual([view.locked, view.available, view.excess], [N('500'), N('200'), N('200')]);
    assert.equal(withdraw(t, v, '200').status, 'settled');
    assert.equal(withdraw(t, v, '1').status, 'rejected');
    t.eng.advanceTime(6);
    view = t.eng.vaultView(t.eng.find('vaults', v.id));
    assert.equal(view.unlocked, true);
    assert.equal(withdraw(t, v, '500').status, 'settled');
  });
  test('amount-only: locked until target, then releasable even after balance dips', () => {
    const t = minimal(); const v = t.vault({ target: N('300'), unlock: 'amount' });
    fund(t, v, '299');
    assert.equal(withdraw(t, v, '1').status, 'rejected');
    fund(t, v, '1');
    assert.equal(withdraw(t, v, '100').status, 'settled');
    assert.equal(withdraw(t, v, '199').status, 'settled', 'eligibility persists once the target was reached');
  });
  test('both: target reached early does not override date; date reached does not override unmet amount', () => {
    const t = minimal({ fund: '5000' });
    const a = t.vault({ name: 'early', target: N('100'), unlock: 'both', targetDate: '2026-12-08' });
    const b = t.vault({ name: 'short', target: N('1000'), unlock: 'both', targetDate: '2026-12-08' });
    fund(t, a, '100'); fund(t, b, '400');
    assert.equal(withdraw(t, a, '1').status, 'rejected');
    t.eng.advanceTime(5);
    assert.equal(withdraw(t, b, '1').status, 'rejected');
    assert.equal(withdraw(t, a, '100').status, 'settled');
  });
  test('locked rejection message is explicit about no override', () => {
    const t = minimal(); const v = t.vault(); fund(t, v, '10');
    const r = withdraw(t, v, '10');
    assert.match(r.failureReason, /No user, agent or administrator can override/);
  });
  test('vault payout to external before release is rejected; after release it settles via provider', () => {
    const t = minimal(); const r = t.recipient(); const v = t.vault({ target: N('100'), unlock: 'date', targetDate: '2026-12-06' });
    fund(t, v, '100');
    const pay = () => t.eng.pay(t.A, { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('100'), source: { kind: 'vault', id: v.id } });
    assert.equal(pay().status, 'rejected');
    t.eng.advanceTime(2);
    const ok = pay(); assert.equal(ok.status, 'pending_settlement');
    assert.equal(t.eng.vaultView(t.eng.find('vaults', v.id)).reserved, N('100'), 'in-flight payout is reserved');
    t.eng.processProvider();
    assert.equal(t.eng.vaultBalance(t.eng.find('vaults', v.id)), 0);
  });
});

describe('vaults: rule changes', () => {
  test('only tightening is allowed before funding', () => {
    const t = minimal(); const v = t.vault({ target: N('100'), targetDate: '2027-01-31', unlock: 'date' });
    const up = (changes) => t.d('updateVault', { vaultId: v.id, changes });
    assert.equal(up({ target: N('50') }).error.code, 'VAULT_PROTECTED');
    assert.equal(up({ targetDate: '2027-01-01' }).error.code, 'VAULT_PROTECTED');
    assert.equal(up({ unlock: 'amount' }).error.code, 'VAULT_PROTECTED');
    assert.equal(up({ targetDate: 'nope' }).error.code, 'VALIDATION');
    assert.equal(up({ name: '' }).error.code, 'VALIDATION');
    assert.equal(up({ funding: { method: 'auto', frequency: 'daily', amount: -1 } }).error.code, 'VALIDATION');
    assert.ok(up({ target: N('200'), targetDate: '2027-03-01', unlock: 'both', name: 'Renamed' }).ok);
    const after = t.eng.find('vaults', v.id);
    assert.deepEqual([after.target, after.targetDate, after.unlock, after.name], [N('200'), '2027-03-01', 'both', 'Renamed']);
  });
  test('fully funded vaults are immutable, but can be renamed', () => {
    const t = minimal(); const v = t.vault({ target: N('100') }); fund(t, v, '100');
    assert.equal(t.d('updateVault', { vaultId: v.id, changes: { target: N('500') } }).error.code, 'VAULT_IMMUTABLE');
    assert.ok(t.d('updateVault', { vaultId: v.id, changes: { name: 'Still mine' } }).ok);
  });
  test('agents can never change vault rules', () => {
    const t = minimal(); const v = t.vault();
    assert.throws(() => t.eng.updateVault({ type: 'agent', id: 'agent_treasury' }, { vaultId: v.id, changes: { name: 'x' } }), /agents cannot/i);
  });
});

describe('vaults: schedules and payouts', () => {
  test('auto-funding runs on schedule, stops at target, and skips (with notice) when funds are short', () => {
    const t = minimal({ fund: '250' });
    const v = t.vault({ target: N('300'), funding: { method: 'auto', frequency: 'daily', amount: N('100') } });
    t.eng.advanceTime(2);
    assert.equal(t.eng.vaultBalance(t.eng.find('vaults', v.id)), N('200'));
    t.eng.advanceTime(1);
    assert.equal(t.eng.vaultBalance(t.eng.find('vaults', v.id)), N('200'), 'only 50 left: transfer rejected, not partial');
    assert.ok(t.eng.s.notifications.some((n) => n.title === 'Vault funding skipped'));
    t.d('deposit', { accountId: t.acc.id, asset: 'NGN', amount: N('1000') }); t.eng.processProvider();
    t.eng.advanceTime(3);
    assert.equal(t.eng.vaultBalance(t.eng.find('vaults', v.id)), N('300'), 'capped at target');
  });
  test('payout on release: self → operating, recipient → external payment', () => {
    const t = minimal({ fund: '1000' }); const r = t.recipient();
    const self = t.vault({ name: 'self', target: N('100'), targetDate: '2026-12-06', payout: { mode: 'self' } });
    const ext = t.vault({ name: 'ext', target: N('100'), targetDate: '2026-12-06', payout: { mode: 'recipient', recipientId: r.id } });
    fund(t, self, '100'); fund(t, ext, '100');
    t.eng.advanceTime(2); t.eng.processProvider();
    assert.equal(t.eng.vaultBalance(t.eng.find('vaults', self.id)), 0);
    assert.equal(t.eng.vaultBalance(t.eng.find('vaults', ext.id)), 0);
    assert.equal(t.eng.operatingBalance(t.acc.id, 'NGN'), N('900'));
    assert.ok(t.eng.s.transactions.some((x) => x.type === 'vault_payout' && x.status === 'settled'));
  });
  test('unlocking without payout keeps funds in the vault', () => {
    const t = minimal(); const v = t.vault({ target: N('100'), targetDate: '2026-12-06' }); fund(t, v, '100');
    t.eng.advanceTime(3);
    assert.equal(t.eng.vaultBalance(t.eng.find('vaults', v.id)), N('100'));
    assert.ok(t.eng.s.notifications.some((n) => n.title === 'Vault release conditions met'));
  });
});
