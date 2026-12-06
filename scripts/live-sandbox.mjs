#!/usr/bin/env node
// Runs Agapay for real people: sign-up, login, budgets, vaults, obligations, payments, one private workspace per person.
// Settlement is simulated (sandbox), so it needs no chain, database or API keys. Data persists in ./data-live.
//   npm run live:sandbox          (PORT=3000 by default; DATABASE_URL switches the store to PostgreSQL)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/server.js';

const dataDir = path.resolve(process.env.AGAPAY_DATA_DIR || 'data-live');
fs.mkdirSync(dataDir, { recursive: true });
const keyFile = path.join(dataDir, '.encryption-key');
if (!process.env.AGAPAY_ENCRYPTION_KEY) {
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  process.env.AGAPAY_ENCRYPTION_KEY = fs.readFileSync(keyFile, 'utf8').trim(); // keep it: it decrypts stored KYC fields
}
await startServer({ mode: 'live', dataDir, port: Number(process.env.PORT || 3000), host: process.env.AGAPAY_BIND_HOST || undefined });
