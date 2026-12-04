// Money helpers. All amounts are integer base units (kobo, cents, USDC micro-units).
// Floating-point arithmetic is never used for balances (PRD §6.3).

export const ASSETS = {
  NGN: { code: 'NGN', decimals: 2, symbol: '₦', kind: 'fiat' },
  KES: { code: 'KES', decimals: 2, symbol: 'KSh ', kind: 'fiat' },
  GHS: { code: 'GHS', decimals: 2, symbol: 'GH₵', kind: 'fiat' },
  USD: { code: 'USD', decimals: 2, symbol: '$', kind: 'fiat' },
  EUR: { code: 'EUR', decimals: 2, symbol: '€', kind: 'fiat' },
  USDC: { code: 'USDC', decimals: 6, symbol: '', kind: 'onchain', network: 'arbitrum' },
  // Hedera (master spec §20, §49). HTS tokens; WHBAR is the token form of HBAR used by SaucerSwap / Bonzo.
  HBAR: { code: 'HBAR', decimals: 8, symbol: 'ℏ', kind: 'onchain', network: 'hedera' },
  WHBAR: { code: 'WHBAR', decimals: 8, symbol: '', kind: 'onchain', network: 'hedera' },
  SAUCE: { code: 'SAUCE', decimals: 6, symbol: '', kind: 'onchain', network: 'hedera' },
};

import { DomainError } from './errors.js';
export class MoneyError extends DomainError {
  constructor(message) { super('VALIDATION', message); }
}

export function assertAsset(code) {
  if (!ASSETS[code]) throw new MoneyError(`Unsupported asset: ${code}`);
  return ASSETS[code];
}

export function assertAmount(n, label = 'amount') {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) {
    throw new MoneyError(`${label} must be an integer in base units`);
  }
  return n;
}

// "1,250.50" -> 125050 (for 2 decimals). String parsing only, no float math.
export function toUnits(input, asset) {
  const { decimals } = assertAsset(asset);
  if (input === null || input === undefined || String(input).trim() === '') throw new MoneyError('Amount is required');
  const s = String(input).replace(/[,\s₦$€]/g, '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new MoneyError(`Invalid amount: ${input}`);
  const neg = s.startsWith('-');
  const [whole, frac = ''] = s.replace('-', '').split('.');
  if (frac.length > decimals) throw new MoneyError(`Too many decimal places for ${asset}`);
  const units = Number(whole) * 10 ** decimals + Number((frac + '0'.repeat(decimals)).slice(0, decimals) || 0);
  assertAmount(units);
  return neg ? -units : units;
}

export function fromUnits(units, asset) {
  const { decimals } = assertAsset(asset);
  const neg = units < 0;
  const abs = Math.abs(units);
  const base = 10 ** decimals;
  const whole = Math.floor(abs / base);
  const frac = String(abs % base).padStart(decimals, '0');
  return `${neg ? '-' : ''}${whole}${decimals ? '.' + frac : ''}`;
}

export function format(units, asset) {
  const a = assertAsset(asset);
  const neg = units < 0;
  const [whole, frac] = fromUnits(Math.abs(units), asset).split('.');
  const shownFrac = a.decimals > 2 ? (frac || '').slice(0, 2) : frac;
  const w = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = shownFrac ? `${w}.${shownFrac}` : w;
  return `${neg ? '-' : ''}${a.symbol}${body}${a.symbol ? '' : ' ' + a.code}`;
}

// Integer percentage of an amount, rounded down (basis points to stay integral).
export function bps(units, basisPoints) {
  return Math.floor((units * basisPoints) / 10000);
}
