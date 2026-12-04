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

describe('PostgreSQL relational schema (§91–95)', { timeout: 180000 }, () => {
  let pg; let c;
  before(async () => { pg = await startPostgres(); const { default: m } = await import('pg'); c = new m.Client({ connectionString: pg.url }); await c.connect(); });
  after(async () => { await c?.end(); pg?.stop(); });

  test('migrations apply in order, are recorded, and roll back cleanly', async () => {
    const { migrate, rollback } = await import('../../server/db/migrate.js');
    assert.deepEqual(await migrate(c), ['001_core', '002_ledger_immutable']);
    assert.deepEqual(await migrate(c), [], 'idempotent');
    assert.equal(await rollback(c), '002_ledger_immutable');
    assert.equal(await rollback(c), '001_core');
    assert.equal((await c.query("SELECT to_regclass('ledger_entries') AS t")).rows[0].t, null);
  });
  test('every save projects into constrained relational tables; ledger is immutable and balanced', async () => {
    const s = new PgStore({ databaseUrl: pg.url, log: () => {} }); await s.init();
    const app = seedDemo(Date.UTC(2026, 11, 4, 9));
    try {
      await s.save(app.state);
      const count = async (t) => Number((await c.query(`SELECT count(*) FROM ${t}`)).rows[0].count);
      assert.equal(await count('financial_accounts'), app.state.accounts.length);
      assert.equal(await count('journal_entries'), app.state.journal.length);
      assert.equal(await count('ledger_entries'), app.state.journal.reduce((n, j) => n + j.lines.length, 0));
      const bal = (await c.query('SELECT sum(debit) AS d, sum(credit) AS cr FROM ledger_entries')).rows[0];
      assert.equal(bal.d, bal.cr, 'debits equal credits in SQL');
      await assert.rejects(c.query('UPDATE ledger_entries SET debit = debit + 1'), /immutable/);
      await assert.rejects(c.query('DELETE FROM journal_entries'), /immutable/);
      await assert.rejects(c.query("BEGIN; INSERT INTO journal_entries VALUES ('je_x', $1, null, 'bad', 'NGN', now()); INSERT INTO ledger_entries VALUES ('je_x', 0, $2, 5, 0); COMMIT;".replace('$1', `'${app.state.accounts[0].id}'`).replace('$2', `'${app.state.ledgerAccounts[0].id}'`)), /does not balance/);
      await c.query('ROLLBACK').catch(() => {});
      // incremental: a new payment adds rows; amounts are exact integers
      const ada = app.state.users[0].id; const org = app.state.accounts.find((a) => a.ownerType === 'org').id;
      app.dispatch(ada, 'deposit', { accountId: org, asset: 'NGN', amount: 123456789 }); app.eng.processProvider();
      await s.save(app.state);
      assert.equal(await count('journal_entries'), app.state.journal.length);
      assert.equal((await c.query("SELECT amount::text FROM transactions WHERE amount = 123456789")).rows[0].amount, '123456789');
      await assert.rejects(c.query(`INSERT INTO transactions (id, account_id, type, asset, amount, status, idempotency_key) SELECT 'dup', account_id, type, asset, amount, status, idempotency_key FROM transactions WHERE idempotency_key IS NOT NULL LIMIT 1`), /duplicate key/);
    } finally { await s.close(); }
  });
});
