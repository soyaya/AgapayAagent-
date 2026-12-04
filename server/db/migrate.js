// Versioned migrations (master spec §95): numbered up/down SQL files, each applied in its own transaction
// and recorded in schema_migrations. `down` rolls back the latest applied version.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
export function listMigrations() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.up.sql')).sort().map((f) => ({ version: Number(f.split('_')[0]), name: f.replace('.up.sql', ''), up: path.join(DIR, f), down: path.join(DIR, f.replace('.up.sql', '.down.sql')) }));
}
export async function migrate(client, { log = () => {} } = {}) {
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
  const applied = [];
  for (const m of listMigrations()) {
    if (done.has(m.version)) continue;
    await client.query('BEGIN');
    try { await client.query(fs.readFileSync(m.up, 'utf8')); await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]); await client.query('COMMIT'); }
    catch (e) { await client.query('ROLLBACK'); throw new Error(`migration ${m.name} failed: ${e.message}`); }
    applied.push(m.name); log(`migration applied: ${m.name}`);
  }
  return applied;
}
export async function rollback(client, { log = () => {} } = {}) {
  const { rows } = await client.query('SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1');
  if (!rows.length) return null;
  const m = listMigrations().find((x) => x.version === rows[0].version);
  await client.query('BEGIN');
  try { await client.query(fs.readFileSync(m.down, 'utf8')); await client.query('DELETE FROM schema_migrations WHERE version = $1', [m.version]); await client.query('COMMIT'); }
  catch (e) { await client.query('ROLLBACK'); throw e; }
  log(`migration rolled back: ${m.name}`);
  return m.name;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { default: pg } = await import('pg');
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  try { console.log(process.argv[2] === 'down' ? await rollback(c, { log: console.log }) : await migrate(c, { log: console.log })); } finally { await c.end(); }
}
