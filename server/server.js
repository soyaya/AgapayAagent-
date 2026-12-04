// Agapay HTTP server: JSON API over the financial core + static web UI.
// Zero runtime dependencies. State persists to data/agapay.json (swap for PostgreSQL in production — see README).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, seedDemo } from '../src/engine/api.js';
import { classifyWithClaude } from './llm.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.AGAPAY_DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'agapay.json');
const PORT = Number(process.env.PORT || 3000);

function load() {
  try {
    if (fs.existsSync(DATA_FILE)) return createApp(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch (e) { console.error('Could not read state, reseeding:', e.message); }
  const today = new Date(); today.setUTCHours(9, 0, 0, 0);
  return seedDemo(today.getTime());
}
let app = load();
function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(app.state));
  fs.renameSync(tmp, DATA_FILE); // atomic replace
}
save();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(new Error('Body too large')); req.destroy(); } });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON')); } });
});

// Serialise all writes: commands run one at a time (simple, durable ordering).
let queue = Promise.resolve();
const exclusive = (fn) => (queue = queue.then(fn, fn));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const user = req.headers['x-user-id'] || url.searchParams.get('user');
  try {
    if (url.pathname === '/api/health') return send(res, 200, { ok: true, today: app.eng.today, llm: !!process.env.ANTHROPIC_API_KEY });
    if (url.pathname === '/api/me') return send(res, 200, { ok: true, result: app.me(user || app.state.users[0].id) });
    if (url.pathname === '/api/view') {
      try { return send(res, 200, { ok: true, result: app.view(user, url.searchParams.get('account')) }); } catch (e) { return send(res, 403, { ok: false, error: { code: e.code, message: e.message } }); }
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      const body = await readBody(req);
      const out = await exclusive(async () => {
        let payload = body.payload || {};
        if (body.command === 'ask' && process.env.ANTHROPIC_API_KEY && !payload.intent) {
          const c = await classifyWithClaude(payload.message).catch(() => null);
          if (c) payload = { ...payload, intent: c.intent, args: c.args };
        }
        const r = app.dispatch(user, body.command, payload);
        if (r.ok) save();
        return r;
      });
      return send(res, out.ok ? 200 : 422, out);
    }
    if (url.pathname === '/api/query' && req.method === 'POST') {
      const body = await readBody(req);
      return send(res, 200, app.query(user, body.name, body.params || {}));
    }
    if (url.pathname === '/api/reset' && req.method === 'POST') {
      await exclusive(async () => { const t = new Date(); t.setUTCHours(9, 0, 0, 0); app = seedDemo(t.getTime()); save(); });
      return send(res, 200, { ok: true });
    }
    // static: /src/* (shared engine) and public/*
    let rel = url.pathname === '/' ? '/public/index.html' : url.pathname.startsWith('/src/') ? url.pathname : '/public' + url.pathname;
    const file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(path.join(ROOT, 'public')) && !file.startsWith(path.join(ROOT, 'src'))) return send(res, 403, 'Forbidden', 'text/plain');
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain');
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    return send(res, 500, { ok: false, error: { code: 'INTERNAL', message: e.message } });
  }
});

server.listen(PORT, () => {
  console.log(`Agapay running on http://localhost:${PORT}  (simulated date ${app.eng.today}; data: ${DATA_FILE})`);
  if (process.env.ANTHROPIC_API_KEY) console.log('Claude-powered intent understanding: ON');
});
