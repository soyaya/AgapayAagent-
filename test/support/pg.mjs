// Starts a throwaway PostgreSQL server from the bundled binaries (embedded-postgres package).
// When running as root (CI containers), the server runs as the unprivileged `postgres` user.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

export async function startPostgres() {
  const bin = path.join(ROOT, 'node_modules/@embedded-postgres', `${process.platform}-${process.arch}`, 'native/bin');
  if (!fs.existsSync(bin)) throw new Error(`No bundled PostgreSQL for ${process.platform}-${process.arch}; set DATABASE_URL instead`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agapay-pg-'));
  const port = await freePort();
  const asRoot = process.getuid?.() === 0;
  if (asRoot) execFileSync('chown', ['-R', 'postgres', dir]);
  const run = (exe, args) => (asRoot
    ? execFileSync('su', ['postgres', '-s', '/bin/sh', '-c', [path.join(bin, exe), ...args].map((a) => `'${a}'`).join(' ')], { stdio: 'pipe' })
    : execFileSync(path.join(bin, exe), args, { stdio: 'pipe' }));
  run('initdb', ['-D', path.join(dir, 'data'), '-U', 'agapay', '--auth=trust', '-E', 'UTF8']);
  run('pg_ctl', ['-D', path.join(dir, 'data'), '-o', `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1`, '-l', path.join(dir, 'pg.log'), '-w', 'start']);
  const { default: pg } = await import('pg');
  const admin = new pg.Client({ connectionString: `postgres://agapay@127.0.0.1:${port}/postgres` });
  await admin.connect(); await admin.query('CREATE DATABASE agapay'); await admin.end();
  return {
    url: `postgres://agapay@127.0.0.1:${port}/agapay`, port,
    stop: () => { try { run('pg_ctl', ['-D', path.join(dir, 'data'), '-m', 'fast', 'stop']); } catch { /* already stopped */ } fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
