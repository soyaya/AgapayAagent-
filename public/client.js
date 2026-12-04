// Two interchangeable clients with the same async interface:
//  - remote: talks to the Agapay server (persistent, multi-user)
//  - local:  runs the same engine in the browser (standalone demo build)
import { createApp, seedDemo } from '../src/engine/api.js';

export function remoteClient({ live = false, onAuthLost } = {}) {
  let user = null;
  const j = async (url, opts = {}) => {
    const headers = { 'content-type': 'application/json', 'x-agapay': '1', ...(live ? {} : { 'x-user-id': user || '' }), ...(opts.headers || {}) };
    const r = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
    if (r.status === 401 && live && onAuthLost && !url.includes('/api/auth/')) onAuthLost();
    return r.json();
  };
  return {
    mode: 'server', live,
    raw: (method, url, body) => j(url, { method, body: body ? JSON.stringify(body) : undefined }),
    setUser(u) { user = u; },
    me: async () => (await j('/api/me')).result,
    view: async (acc) => { const r = await j(`/api/view?account=${encodeURIComponent(acc)}`); if (!r.ok) throw new Error(r.error.message); return r.result; },
    command: (command, payload) => j('/api/command', { method: 'POST', body: JSON.stringify({ command, payload }) }),
    query: (name, params) => j('/api/query', { method: 'POST', body: JSON.stringify({ name, params }) }),
    reset: () => j('/api/reset', { method: 'POST' }),
  };
}

const KEY = 'agapay-standalone-state-v1';
export function localClient() {
  let user = null;
  const fresh = () => { const t = new Date(); t.setUTCHours(9, 0, 0, 0); return seedDemo(t.getTime()); };
  let app;
  try { const s = localStorage.getItem(KEY); app = s ? createApp(JSON.parse(s)) : fresh(); } catch { app = fresh(); }
  const persist = () => { try { localStorage.setItem(KEY, JSON.stringify(app.state)); } catch { /* storage unavailable: in-memory only */ } };
  persist();
  return {
    mode: 'standalone',
    setUser(u) { user = u; },
    me: async () => app.me(user || app.state.users[0].id),
    view: async (acc) => app.view(user, acc),
    command: async (command, payload) => { const r = app.dispatch(user, command, payload); if (r.ok) persist(); return r; },
    query: async (name, params) => app.query(user, name, params),
    reset: async () => { app = fresh(); persist(); return { ok: true }; },
  };
}
