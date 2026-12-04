// PostgreSQL persistence: round trips, incremental transactional saves, single-writer lock, live server restart.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startPostgres } from '../support/pg.mjs';
import { PgStore } from '../../server/store.js';
import { seedDemo } from '../../src/engine/api.js';
import { startServer } from '../../server/server.js';

describe('PostgreSQL store', { timeout: 120000 }, () => {
  let pg;
  before(async () => { pg = await startPostgres(); });
  after(() => pg?.stop());

  test('round trip: the full engine state survives save/load exactly', async () => {
    const s1 = new PgStore({ databaseUrl: pg.url, log: () => {} }); await s1.init();
    const app = seedDemo(Date.UTC(2026, 11, 4, 9));
    try { await s1.save(app.state); } finally { await s1.close(); }
    const s2 = new PgStore({ databaseUrl: pg.url, log: () => {} }); await s2.init();
    const loaded = await s2.load(); await s2.close();
    assert.deepEqual(JSON.parse(JSON.stringify(loaded)), JSON.parse(JSON.stringify(app.state)));
  });
  test('incremental saves write only changed rows; deletions propagate', async () => {
    const s = new PgStore({ databaseUrl: pg.url, log: () => {} }); await s.init();
    try {
    const state = await s.load();
    const { default: pgmod } = await import('pg');
    const c = new pgmod.Client({ connectionString: pg.url }); await c.connect();
    // compare inside SQL: JS Dates would truncate PostgreSQL's microsecond timestamps
    await c.query("CREATE TEMP TABLE mark AS SELECT max(updated_at) AS t FROM agapay_entities");
    state.vaults[0].name = 'Renamed in place';
    state.recommendations = [];
    await new Promise((r) => setTimeout(r, 20));
    await s.save(state);
    const changedRows = (await c.query("SELECT collection, count(*)::int AS n FROM agapay_entities WHERE updated_at > (SELECT t FROM mark) GROUP BY collection")).rows;
    const changed = changedRows.reduce((s2, r) => s2 + r.n, 0);
    if (changed !== 1) console.log('changed rows by collection', changedRows);
    assert.equal(changed, 1, 'only the renamed vault row was rewritten');
    assert.equal((await c.query("SELECT count(*)::int AS n FROM agapay_entities WHERE collection='recommendations'")).rows[0].n, 0);
    assert.equal((await c.query("SELECT data->>'name' AS n FROM agapay_entities WHERE collection='vaults' ORDER BY (data->>'__pos')::int LIMIT 1")).rows[0].n, 'Renamed in place');
    await c.end();
    } finally { await s.close(); }
  });
  test('single writer: a second process cannot open the store while one holds it', async () => {
    const a = new PgStore({ databaseUrl: pg.url, log: () => {} }); await a.init();
    const b = new PgStore({ databaseUrl: pg.url, log: () => {} });
    await assert.rejects(b.init(), /writer lock/);
    await b.pool.end(); await a.close();
  });
  test('live server on PostgreSQL: users and data persist across a restart; sessions too', async () => {
    const { default: pgmod } = await import('pg');
    const c = new pgmod.Client({ connectionString: pg.url }); await c.connect();
    await c.query('DROP TABLE IF EXISTS agapay_entities, agapay_meta, agapay_schema'); await c.end();
    const env = { AGAPAY_MODE: 'live', AGAPAY_ENCRYPTION_KEY: 'b'.repeat(64) };
    let srv = await startServer({ port: 0, mode: 'live', databaseUrl: pg.url, env, log: () => {} });
    const base = () => `http://127.0.0.1:${srv.port}`;
    const h = { 'content-type': 'application/json', 'x-agapay': '1' };
    const r = await fetch(`${base()}/api/auth/signup`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'Persist Me', email: 'persist@x.ng', password: 'long-password-1' }) });
    assert.equal(r.status, 201);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const org = await fetch(`${base()}/api/command`, { method: 'POST', headers: { ...h, cookie }, body: JSON.stringify({ command: 'createOrg', payload: { name: 'Durable Ltd' } }) });
    assert.equal(org.status, 200);
    await srv.close();
    srv = await startServer({ port: 0, mode: 'live', databaseUrl: pg.url, env, log: () => {} });
    const me = await (await fetch(`${base()}/api/me`, { headers: { cookie } })).json();
    assert.equal(me.result.user.email, 'persist@x.ng', 'session and user survived restart');
    assert.ok(me.result.accounts.some((a) => a.name.startsWith('Durable Ltd')));
    assert.equal((await (await fetch(`${base()}/api/health`)).json()).store, 'postgres');
    await srv.close();
  });
});
