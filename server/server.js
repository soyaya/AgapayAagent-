// Agapay HTTP server: JSON API over the financial core + static web UI.
// Zero runtime dependencies. State persists to data/agapay.json (swap for PostgreSQL in production — see README).
//
// Environment:
//   PORT               default 3000
//   AGAPAY_DATA_DIR    where agapay.json lives (default ./data)
//   AGAPAY_DEMO=0      disable demo controls (time travel, simulated providers, reset)
//   ANTHROPIC_API_KEY  optional: Claude classifies chat requests (see server/llm.js)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, seedDemo } from '../src/engine/api.js';
import { classifyWithClaude } from './llm.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_COMMANDS = new Set(['advanceTime', 'processProvider', 'simulateUnmatchedCredit', 'verifyIdentity']);
const STATUS = { AUTH: 401, FORBIDDEN: 403, AGENT_FORBIDDEN: 403, AGENT_CANNOT_CHANGE_AUTHORITY: 403, ISOLATION: 403, NOT_FOUND: 404, UNKNOWN_COMMAND: 404, UNKNOWN_QUERY: 404, IDEMPOTENCY_CONFLICT: 409, INTERNAL: 500 };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
};

class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

export function startServer({ port = Number(process.env.PORT || 3000), dataDir = process.env.AGAPAY_DATA_DIR || path.join(ROOT, 'data'), demo = process.env.AGAPAY_DEMO !== '0', log = console.log } = {}) {
  const DATA_FILE = path.join(dataDir, 'agapay.json');
  const today9 = () => { const t = new Date(); t.setUTCHours(9, 0, 0, 0); return t.getTime(); };

  function load() {
    if (fs.existsSync(DATA_FILE)) {
      try { return createApp(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {
        // Never overwrite unreadable data: keep a copy for recovery, then start fresh.
        const backup = `${DATA_FILE}.corrupt-${Date.now()}`;
        fs.copyFileSync(DATA_FILE, backup);
        log(`State file unreadable (${e.message}); preserved as ${backup}; reseeding.`);
      }
    }
    return seedDemo(today9());
  }
  let app = load();
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(app.state));
    fs.renameSync(tmp, DATA_FILE); // atomic replace
  }
  save();

  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const fail = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } });
  const readBody = (req) => new Promise((resolve, reject) => {
    let data = ''; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new HttpError(413, 'TOO_LARGE', 'Request body too large')); req.destroy(); } else data += c; });
    req.on('end', () => {
      if (!data) return resolve({});
      try { const v = JSON.parse(data); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(); resolve(v); } catch { reject(new HttpError(400, 'BAD_JSON', 'Request body must be a JSON object')); }
    });
    req.on('error', reject);
  });
  const userOf = (req, url) => req.headers['x-user-id'] || url.searchParams.get('user') || '';
  const requireUser = (uid) => { if (!app.state.users.some((u) => u.id === uid)) throw new HttpError(401, 'AUTH', 'Unknown or missing user (send the X-User-Id header)'); return uid; };
  const requireMethod = (req, m) => { if (req.method !== m) throw new HttpError(405, 'METHOD_NOT_ALLOWED', `Use ${m}`); };

  // Serialise all writes: commands run one at a time (simple, durable ordering).
  let queue = Promise.resolve();
  const exclusive = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/api/health') return send(res, 200, { ok: true, today: app.eng.today, demo, llm: !!process.env.ANTHROPIC_API_KEY });
      if (url.pathname === '/api/me') {
        const uid = userOf(req, url) || app.state.users[0].id; // first visit: default demo user
        return send(res, 200, { ok: true, result: app.me(requireUser(uid)) });
      }
      if (url.pathname === '/api/view') {
        const uid = requireUser(userOf(req, url));
        try { return send(res, 200, { ok: true, result: app.view(uid, url.searchParams.get('account')) }); } catch (e) { return fail(res, STATUS[e.code] || 422, e.code || 'ERROR', e.message); }
      }
      if (url.pathname === '/api/command') {
        requireMethod(req, 'POST');
        const uid = requireUser(userOf(req, url));
        const body = await readBody(req);
        if (typeof body.command !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'command is required');
        if (body.payload !== undefined && (typeof body.payload !== 'object' || body.payload === null || Array.isArray(body.payload))) throw new HttpError(400, 'BAD_REQUEST', 'payload must be an object');
        if (!demo && DEMO_COMMANDS.has(body.command)) throw new HttpError(403, 'DEMO_DISABLED', 'Demo controls are disabled on this server');
        const out = await exclusive(async () => {
          let payload = body.payload || {};
          if (body.command === 'ask' && process.env.ANTHROPIC_API_KEY && !payload.intent) {
            const c = await classifyWithClaude(payload.message).catch(() => null);
            if (c) payload = { ...payload, intent: c.intent, args: c.args };
          }
          const r = app.dispatch(uid, body.command, payload);
          if (r.ok) save();
          return r;
        });
        return send(res, out.ok ? 200 : STATUS[out.error.code] || 422, out);
      }
      if (url.pathname === '/api/query') {
        requireMethod(req, 'POST');
        const uid = requireUser(userOf(req, url));
        const body = await readBody(req);
        const r = app.query(uid, body.name, body.params || {});
        return send(res, r.ok ? 200 : STATUS[r.error.code] || 422, r);
      }
      if (url.pathname === '/api/reset') {
        requireMethod(req, 'POST');
        if (!demo) throw new HttpError(403, 'DEMO_DISABLED', 'Reset is disabled on this server');
        await exclusive(async () => { app = seedDemo(today9()); save(); });
        return send(res, 200, { ok: true });
      }
      if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'NOT_FOUND', 'Unknown API route');
      if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Use GET');
      // static: /src/* (shared engine) and public/*
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'BAD_PATH', 'Malformed path'); }
      if (pathname.includes('\0')) throw new HttpError(400, 'BAD_PATH', 'Malformed path');
      const rel = pathname === '/' ? '/public/index.html' : pathname.startsWith('/src/') ? pathname : `/public${pathname}`;
      const file = path.normalize(path.join(ROOT, rel));
      const allowed = [path.join(ROOT, 'public') + path.sep, path.join(ROOT, 'src') + path.sep];
      if (!allowed.some((dir) => file.startsWith(dir))) return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
    } catch (e) {
      if (e instanceof HttpError) return fail(res, e.status, e.code, e.message);
      log(e);
      return fail(res, 500, 'INTERNAL', 'Internal error');
    }
  });

  return new Promise((resolve) => {
    server.listen(port, () => {
      const actual = server.address().port;
      log(`Agapay running on http://localhost:${actual}  (simulated date ${app.eng.today}; data: ${DATA_FILE}; demo controls ${demo ? 'on' : 'off'})`);
      if (process.env.ANTHROPIC_API_KEY) log('Claude-powered intent understanding: ON');
      resolve({ server, port: actual, close: () => new Promise((r) => server.close(r)), get app() { return app; } });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startServer();
