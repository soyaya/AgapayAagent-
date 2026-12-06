// Public gateway: the ONLY thing to expose to the internet in front of the demo-mode agent server.
//
// The testnet runner trusts X-User-Id (demo mode) and holds the owner key, so the app itself must never be
// reachable from outside. This gateway forwards just the read-only / pay-per-call surface that outside agents
// and customers need, and answers 404 to everything else. It also strips the headers and query parameters
// that demo mode would treat as a login.
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const LANDING = fs.readFileSync(fileURLToPath(new URL('./public-landing.html', import.meta.url)), 'utf8');

const SLUG = '[a-z0-9-]{1,64}';
// [method, path pattern]. Anything not listed here is not forwarded.
export const ALLOWED = [
  ['GET', /^\/\.well-known\/agent-registration\.json$/],
  ['GET', /^\/api\/agent\/identity$/],
  ['GET', /^\/api\/agent\/public$/],
  ['GET', /^\/api\/economy$/],
  ['GET', /^\/api\/hcs$/],
  ['GET', /^\/api\/x402\/services$/],
  ['GET', new RegExp(`^/api/x402/services/${SLUG}$`)],
  ['GET', new RegExp(`^/api/mpp/services/${SLUG}$`)],
  ['POST', /^\/api\/capacity\/verify$/],
];
// Anything that could act as a login or a CSRF bypass in the upstream app.
const STRIP_HEADERS = ['x-user-id', 'x-agapay', 'cookie', 'x-forwarded-user'];
const STRIP_QUERY = ['user', 'token', 'session'];
const MAX_BODY = 64 * 1024;

export function isAllowed(method, pathname) {
  return ALLOWED.some(([m, re]) => m === method && re.test(pathname));
}

export function startPublicGateway({ upstream, port = 0, host = '0.0.0.0', log = () => {} }) {
  const up = new URL(upstream);
  const server = http.createServer((req, res) => {
    const fail = (status, code, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: { code, message } })); };
    let url;
    try { url = new URL(req.url, 'http://gateway.invalid'); } catch { return fail(400, 'BAD_REQUEST', 'Bad URL'); }
    // Reject encoded separators / dot segments outright: the allowlist matches the literal path only.
    if (/%2f|%5c|%2e|\.\./i.test(req.url.split('?')[0])) return fail(404, 'NOT_FOUND', 'Not found');
    // The landing page is static and served here; it never reaches the upstream app.
    if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(LANDING); }
    if (!isAllowed(req.method, url.pathname)) return fail(404, 'NOT_FOUND', 'Not found');

    for (const k of STRIP_QUERY) url.searchParams.delete(k);
    const headers = { ...req.headers };
    for (const h of STRIP_HEADERS) delete headers[h];
    headers['x-forwarded-for'] = req.socket.remoteAddress || '';
    // Host is kept as the buyer sent it: x402/MPP bind the payment to that resource URL.

    let size = 0; const chunks = []; let tooBig = false;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { tooBig = true; return; } chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return fail(413, 'TOO_LARGE', 'Request body too large');
      const body = Buffer.concat(chunks);
      if (body.length) headers['content-length'] = String(body.length); else delete headers['content-length'];
      const preq = http.request({ host: up.hostname, port: up.port, method: req.method, path: url.pathname + url.search, headers, timeout: 60_000 }, (pres) => {
        res.writeHead(pres.statusCode, pres.headers);
        pres.pipe(res);
      });
      preq.on('timeout', () => preq.destroy(new Error('upstream timeout')));
      preq.on('error', (e) => { log(`gateway upstream error: ${e.message}`); if (!res.headersSent) fail(502, 'UPSTREAM', 'Upstream unavailable'); else res.destroy(); });
      preq.end(body);
    });
    req.on('error', () => res.destroy());
  });
  return new Promise((resolve) => server.listen(port, host, () => {
    const actual = server.address().port;
    log(`public gateway on :${actual} → ${upstream} (allowlisted routes only)`);
    resolve({ server, port: actual, close: () => new Promise((r) => server.close(r)) });
  }));
}
