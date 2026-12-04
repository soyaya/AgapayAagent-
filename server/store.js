// Persistence. PostgreSQL in production (DATABASE_URL), JSON file for local development.
// PostgreSQL layout: one row per entity (collection, id) as JSONB, plus a meta table for scalar state.
// Each save is a single transaction containing only the rows that changed. A session-level advisory
// lock guarantees a single writer process (the engine is an in-memory state machine).
import fs from 'node:fs';
import path from 'node:path';
import { migrate } from './db/migrate.js';
import { project } from './db/projection.js';

const LOCK_KEY = 727272;
// Canonical JSON (sorted keys) so change detection is independent of JSONB's key reordering.
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v ?? null));
const keyOf = (collection, item) => collection === 'memberships' ? `${item.orgId}:${item.userId}` : String(item.id);

export class JsonStore {
  constructor({ dataDir, log = console.log }) { this.dataDir = dataDir; this.file = path.join(dataDir, 'agapay.json'); this.log = log; this.kind = 'json'; }
  async init() { fs.mkdirSync(this.dataDir, { recursive: true }); }
  async load() {
    if (!fs.existsSync(this.file)) return null;
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      fs.copyFileSync(this.file, backup);
      this.log(`State file unreadable (${e.message}); preserved as ${backup}; starting fresh.`);
      return null;
    }
  }
  async save(state) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, this.file);
  }
  async close() {}
}

export class PgStore {
  constructor({ databaseUrl, log = console.log, pool }) { this.databaseUrl = databaseUrl; this.log = log; this.kind = 'postgres'; this.pool = pool; this.last = new Map(); }
  async init() {
    if (!this.pool) { const { default: pg } = await import('pg'); this.pool = new pg.Pool({ connectionString: this.databaseUrl, max: 4 }); }
    this.pool.on('error', (e) => this.log(`postgres pool: ${e.message}`));
    this.lockClient = await this.pool.connect();
    this.lockClient.on('error', (e) => this.log(`postgres: ${e.message}`));
    const { rows } = await this.lockClient.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY]);
    if (!rows[0].ok) { this.lockClient.release(); throw new Error('Another Agapay process holds the database writer lock'); }
    await this.lockClient.query(`
      CREATE TABLE IF NOT EXISTS agapay_entities (collection text NOT NULL, id text NOT NULL, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (collection, id));
      CREATE TABLE IF NOT EXISTS agapay_meta (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
      CREATE INDEX IF NOT EXISTS agapay_entities_account ON agapay_entities ((data->>'accountId'));
      CREATE TABLE IF NOT EXISTS agapay_schema (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO agapay_schema (version) VALUES (1) ON CONFLICT DO NOTHING;`);
    // Relational schema (§92) via versioned migrations; kept in sync with every save (same transaction).
    this.migrations = await migrate(this.lockClient, { log: this.log });
    const j = await this.lockClient.query('SELECT id FROM journal_entries');
    this.cursor = { journal: new Set(j.rows.map((r) => r.id)) };
  }
  async load() {
    const meta = await this.lockClient.query('SELECT key, value FROM agapay_meta');
    if (!meta.rows.length) return null;
    const state = {};
    for (const r of meta.rows) if (r.key !== '__collections') state[r.key] = r.value;
    for (const col of meta.rows.find((r) => r.key === '__collections')?.value || []) state[col] = [];
    const ents = await this.lockClient.query('SELECT collection, id, data FROM agapay_entities ORDER BY collection, (data->>\'__pos\')::int');
    for (const r of ents.rows) {
      const { __pos, ...item } = r.data;
      (state[r.collection] ||= []).push(item);
      this.last.set(`${r.collection}\u0000${r.id}`, canon(r.data));
    }
    for (const r of meta.rows) this.last.set(`meta\u0000${r.key}`, canon(r.value));
    return state;
  }
  async save(state) {
    const upserts = []; const deletes = []; const metas = [];
    const seen = new Set();
    const collections = Object.keys(state).filter((k) => Array.isArray(state[k]));
    state = { ...state, __collections: collections };
    for (const [k, v] of Object.entries(state)) {
      if (Array.isArray(v) && k !== '__collections') {
        v.forEach((item, pos) => {
          const id = keyOf(k, item); const key = `${k}\u0000${id}`; seen.add(key);
          const doc = { ...item, __pos: pos }; const c = canon(doc);
          if (this.last.get(key) !== c) { upserts.push([k, id, JSON.stringify(doc)]); this.last.set(key, c); }
        });
      } else {
        const key = `meta\u0000${k}`; seen.add(key);
        const c = canon(v ?? null);
        if (this.last.get(key) !== c) { metas.push([k, JSON.stringify(v ?? null)]); this.last.set(key, c); }
      }
    }
    for (const key of [...this.last.keys()]) if (!seen.has(key)) { deletes.push(key.split('\u0000')); this.last.delete(key); }
    if (!upserts.length && !deletes.length && !metas.length) return;
    const c = this.lockClient;
    try {
      await c.query('BEGIN');
      for (let i = 0; i < upserts.length; i += 500) {
        const chunk = upserts.slice(i, i + 500);
        const params = []; const values = chunk.map((u, j) => { params.push(...u); return `($${j * 3 + 1}, $${j * 3 + 2}, $${j * 3 + 3}::jsonb, now())`; });
        await c.query(`INSERT INTO agapay_entities (collection, id, data, updated_at) VALUES ${values.join(',')} ON CONFLICT (collection, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, params);
      }
      for (const [k, json] of metas) await c.query('INSERT INTO agapay_meta (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()', [k, json]);
      for (const [col, id] of deletes) await (col === 'meta' ? c.query('DELETE FROM agapay_meta WHERE key = $1', [id]) : c.query('DELETE FROM agapay_entities WHERE collection = $1 AND id = $2', [col, id]));
      const pending = { journal: new Set(this.cursor.journal) };
      await project(c, state, pending);
      await c.query('COMMIT');
      this.cursor = pending;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      this.last.clear(); // force a full rewrite next time; the in-memory state stays authoritative
      throw e;
    }
  }
  async close() {
    try { await this.lockClient?.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]); } catch { /* ignore */ }
    this.lockClient?.release(); await this.pool?.end();
  }
}

export async function createStore({ databaseUrl, dataDir, log }) {
  const store = databaseUrl ? new PgStore({ databaseUrl, log }) : new JsonStore({ dataDir, log });
  await store.init();
  return store;
}
