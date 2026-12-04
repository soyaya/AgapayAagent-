import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { toUnits, fromUnits, format, bps, assertAmount, assertAsset, MoneyError, ASSETS } from '../../src/engine/money.js';
import { DomainError, assertDate } from '../../src/engine/errors.js';

describe('money: toUnits (happy)', () => {
  const cases = [['1', 'NGN', 100], ['1.5', 'NGN', 150], ['1,250.75', 'NGN', 125075], ['₦2,000', 'NGN', 200000], [' 42 ', 'NGN', 4200],
    ['0.000001', 'USDC', 1], ['10.5', 'USDC', 10500000], ['0', 'NGN', 0], ['-3.25', 'NGN', -325], [7, 'NGN', 700], ['$9.99', 'USD', 999]];
  for (const [input, asset, want] of cases) test(`${JSON.stringify(input)} ${asset} → ${want}`, () => assert.equal(toUnits(input, asset), want));
  test('large but safe amount', () => assert.equal(toUnits('90000000000000', 'NGN'), 9e15));
});

describe('money: toUnits (sad)', () => {
  const bad = [['', 'NGN'], [null, 'NGN'], [undefined, 'NGN'], ['abc', 'NGN'], ['1.2.3', 'NGN'], ['1.234', 'NGN'], ['1e5', 'NGN'], ['0.0000001', 'USDC'], ['100', 'XYZ'], ['--5', 'NGN'], ['999999999999999999', 'NGN']];
  for (const [input, asset] of bad) test(`rejects ${JSON.stringify(input)} ${asset}`, () => assert.throws(() => toUnits(input, asset), MoneyError));
  test('MoneyError is a DomainError with VALIDATION code (survives minification)', () => {
    try { toUnits('x', 'NGN'); } catch (e) { assert.ok(e instanceof DomainError); assert.equal(e.code, 'VALIDATION'); }
  });
});

describe('money: fromUnits / format / bps', () => {
  test('fromUnits round-trips', () => { for (const [u, a] of [[125075, 'NGN'], [1, 'USDC'], [-325, 'NGN'], [0, 'USD']]) assert.equal(toUnits(fromUnits(u, a), a), u); });
  test('fromUnits pads decimals', () => { assert.equal(fromUnits(5, 'NGN'), '0.05'); assert.equal(fromUnits(1, 'USDC'), '0.000001'); });
  test('format adds symbol and grouping', () => {
    assert.equal(format(123456789, 'NGN'), '₦1,234,567.89');
    assert.equal(format(-500, 'NGN'), '-₦5.00');
    assert.equal(format(2500000000, 'USDC'), '2,500.00 USDC');
    assert.equal(format(100, 'KES'), 'KSh 1.00');
  });
  test('bps floors (never rounds money up)', () => { assert.equal(bps(999, 1000), 99); assert.equal(bps(100000, 8000), 80000); assert.equal(bps(0, 5000), 0); });
  test('every supported asset has integer decimals', () => { for (const a of Object.values(ASSETS)) assert.ok(Number.isInteger(a.decimals)); });
});

describe('money: guards', () => {
  test('assertAmount accepts safe integers only', () => {
    assert.equal(assertAmount(5), 5);
    for (const v of [1.5, '5', NaN, Infinity, 2 ** 53, null]) assert.throws(() => assertAmount(v), MoneyError);
  });
  test('assertAsset', () => { assert.equal(assertAsset('USDC').decimals, 6); assert.throws(() => assertAsset('BTC'), MoneyError); });
  test('assertDate accepts real calendar dates only', () => {
    assert.equal(assertDate('2027-02-28'), '2027-02-28');
    for (const d of ['2027-02-30', '2027-13-01', '27-01-01', '2027-1-1', '', null, 20270101, 'tomorrow']) assert.throws(() => assertDate(d), DomainError, String(d));
  });
});
