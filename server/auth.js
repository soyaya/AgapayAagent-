// Authentication & secrets: scrypt password hashing, opaque session tokens (stored hashed),
// login throttling, wallet-signature challenges and AES-256-GCM field encryption for KYC data.
import crypto from 'node:crypto';
import { ethers } from 'ethers';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export function hashPassword(password) {
  validatePassword(password);
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
export function verifyPassword(password, stored) {
  try {
    const [alg, N, r, p, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const expect = Buffer.from(hash, 'base64');
    const got = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), expect.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(expect, got);
  } catch { return false; }
}
export function validatePassword(pw) {
  const s = String(pw || '');
  if (s.length < 10) throw Object.assign(new Error('Password must be at least 10 characters'), { code: 'VALIDATION' });
  if (!/[a-z]/i.test(s) || !/\d/.test(s)) throw Object.assign(new Error('Password must contain letters and numbers'), { code: 'VALIDATION' });
}
// A dummy hash so unknown emails take the same time as wrong passwords (no user enumeration by timing).
const DUMMY = hashPassword('dummy-password-1');
export const burnPasswordCheck = (pw) => verifyPassword(pw, DUMMY);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export class Sessions {
  constructor(state, { ttlMs = 7 * 24 * 3600e3, idleMs = 24 * 3600e3 } = {}) { this.state = state; this.ttlMs = ttlMs; this.idleMs = idleMs; }
  get list() { return (this.state().sessions ||= []); }
  create(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    this.list.push({ id: sha256(token), userId, createdAt: now, lastSeen: now, expiresAt: now + this.ttlMs });
    this.prune();
    return token;
  }
  resolve(token) {
    if (!token) return null;
    const s = this.list.find((x) => x.id === sha256(token));
    const now = Date.now();
    if (!s || s.expiresAt < now || now - s.lastSeen > this.idleMs) return null;
    s.lastSeen = now;
    return s.userId;
  }
  destroy(token) { const id = sha256(token || ''); const st = this.state(); st.sessions = this.list.filter((x) => x.id !== id); }
  destroyAllFor(userId) { const st = this.state(); st.sessions = this.list.filter((x) => x.userId !== userId); }
  prune() { const now = Date.now(); const st = this.state(); st.sessions = this.list.filter((x) => x.expiresAt > now && now - x.lastSeen <= this.idleMs); }
}

/** Sliding-window throttle (per key) for logins and other abuse-prone endpoints. */
export class Throttle {
  constructor({ max = 5, windowMs = 15 * 60e3 } = {}) { this.max = max; this.windowMs = windowMs; this.hits = new Map(); }
  check(key) { const now = Date.now(); const h = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs); this.hits.set(key, h); return h.length < this.max; }
  fail(key) { const h = this.hits.get(key) || []; h.push(Date.now()); this.hits.set(key, h); }
  reset(key) { this.hits.delete(key); }
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
export function sessionCookie(token, { secure, maxAgeSec = 7 * 24 * 3600 } = {}) {
  return `agapay_sid=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}
export const clearCookie = (secure) => `agapay_sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;

// ---- field encryption (KYC identifiers)
export function encryptionKey(hexOrB64) {
  if (!hexOrB64) return null;
  const k = /^[0-9a-f]{64}$/i.test(hexOrB64) ? Buffer.from(hexOrB64, 'hex') : Buffer.from(hexOrB64, 'base64');
  if (k.length !== 32) throw new Error('AGAPAY_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64)');
  return k;
}
export function encryptField(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
  return `v1.${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}
export function decryptField(key, blob) {
  const [v, iv, tag, data] = String(blob).split('.');
  if (v !== 'v1') throw new Error('Unknown ciphertext version');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

// ---- wallet ownership proof (EIP-191 personal_sign challenge)
export class WalletChallenges {
  constructor() { this.pending = new Map(); }
  issue(userId, accountId, address, { domain = 'Agapay', chainId } = {}) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const message = `${domain} wants you to link this wallet to your Agapay treasury.\n\nAccount: ${accountId}\nWallet: ${address.toLowerCase()}\nChain ID: ${chainId}\nNonce: ${nonce}\nIssued At: ${new Date().toISOString()}`;
    this.pending.set(nonce, { userId, accountId, address: address.toLowerCase(), message, exp: Date.now() + 10 * 60e3 });
    return { nonce, message };
  }
  verify(nonce, signature, userId) {
    const c = this.pending.get(nonce);
    this.pending.delete(nonce); // single use
    if (!c || c.exp < Date.now() || c.userId !== userId) return null;
    let recovered;
    try { recovered = ethers.verifyMessage(c.message, signature).toLowerCase(); } catch { return null; }
    return recovered === c.address ? c : null;
  }
}
