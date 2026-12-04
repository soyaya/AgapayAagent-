import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { minimal, N } from '../helpers.js';
import { scenario, runMonitoring } from '../../src/engine/agents.js';

describe('what-if scenario (PRD §4D)', () => {
  test('a hypothetical outflow lowers the projected minimum and flags a shortfall', () => {
    const t = minimal({ fund: '1000' });
    const r = scenario(t.eng, t.acc.id, 'NGN', [{ date: '2026-12-10', amount: -N('1500'), label: 'Van' }]);
    assert.equal(r.base.firstShortfall, null);
    assert.equal(r.sim.min, N('-500'));
    assert.equal(r.sim.firstShortfall.date, '2026-12-10');
    assert.equal(r.delta, -N('1500'));
  });
  test('inflows raise the projection; bad input is rejected', () => {
    const t = minimal({ fund: '1000' });
    assert.equal(scenario(t.eng, t.acc.id, 'NGN', [{ date: '2026-12-05', amount: N('500') }]).sim.points.at(-1).balance, N('1500'));
    assert.throws(() => scenario(t.eng, t.acc.id, 'NGN', [{ date: '12/05/2026', amount: 1 }]), /date/i);
    assert.throws(() => scenario(t.eng, t.acc.id, 'NGN', [{ date: '2026-12-05', amount: 1.5 }]), /integer/);
  });
  test('available through the query API', () => {
    const t = minimal({ fund: '1000' });
    const r = t.app.query(t.u.id, 'scenario', { accountId: t.acc.id, asset: 'NGN', events: [{ date: '2026-12-06', amount: -N('100') }] });
    assert.ok(r.ok, JSON.stringify(r)); assert.equal(r.result.delta, -N('100'));
  });
});

describe('anomaly detection (PRD §13.2, §18.1)', () => {
  test('a payment over 3x the typical amount raises an anomaly exception', () => {
    const t = minimal({ fund: '100000' });
    const r = t.recipient();
    for (let i = 0; i < 5; i++) { t.eng.s.clockMs += 3600e3; assert.ok(t.d('pay', { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('100') }).ok); }
    t.eng.s.clockMs += 3600e3;
    assert.ok(t.d('pay', { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('900') }).ok);
    runMonitoring(t.eng, t.acc.id);
    const ex = t.eng.s.exceptions.filter((e) => e.category === 'anomaly');
    assert.equal(ex.length, 1); assert.match(ex[0].reason, /3×/);
    runMonitoring(t.eng, t.acc.id);
    assert.equal(t.eng.s.exceptions.filter((e) => e.category === 'anomaly').length, 1, 'deduplicated');
  });
  test('normal payments raise nothing', () => {
    const t = minimal({ fund: '100000' });
    const r = t.recipient(); t.eng.s.clockMs += 2 * 86400e3;
    for (let i = 0; i < 6; i++) { t.eng.s.clockMs += 3600e3; t.d('pay', { accountId: t.acc.id, recipientId: r.id, asset: 'NGN', amount: N('100') }); }
    runMonitoring(t.eng, t.acc.id);
    assert.equal(t.eng.s.exceptions.filter((e) => e.category === 'anomaly').length, 0);
  });
});
