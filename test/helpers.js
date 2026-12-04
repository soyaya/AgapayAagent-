// Shared fixtures for unit/acceptance tests.
import { seedDemo, createApp, toUnits } from '../src/engine/api.js';
import { emptyState } from '../src/engine/engine.js';

export const T0 = Date.UTC(2026, 11, 4, 9); // 2026-12-04 09:00 UTC
export const N = (x) => toUnits(x, 'NGN');
export const U = (x) => toUnits(x, 'USDC');

// Fully seeded demo world (org with 4 members + personal account).
export function demo() {
  const app = seedDemo(T0);
  const [ada, tunde, bisi, chidi] = app.state.users.map((u) => u.id);
  const org = app.state.accounts.find((a) => a.ownerType === 'org').id;
  const personal = app.state.accounts.find((a) => a.ownerType === 'user').id;
  const orgId = app.state.organizations[0].id;
  const rcp = (prefix) => app.state.recipients.find((r) => r.name.startsWith(prefix)).id;
  const vault = (prefix) => app.state.vaults.find((v) => v.name.startsWith(prefix));
  const d = (cmd, p, who = ada) => app.dispatch(who, cmd, p);
  const addUser = (name, role) => {
    const u = app.eng.createUser({ name, email: `${name}@x` });
    if (role) app.eng.addMember({ type: 'user', id: ada }, { orgId, userId: u.id, role });
    return u.id;
  };
  return { app, eng: app.eng, ada, tunde, bisi, chidi, org, personal, orgId, rcp, vault, d, addUser };
}

// Minimal world: one verified user, one personal account funded with `fund` NGN (settled).
export function minimal({ fund = '100000', assets = ['NGN', 'USDC'], buffer = 0 } = {}) {
  const app = createApp(emptyState(T0));
  const eng = app.eng;
  const u = eng.createUser({ name: 'Uche', email: 'u@x' });
  eng.verifyIdentity(null, { subject: 'user', id: u.id });
  const acc = eng.createAccount({ ownerType: 'user', ownerId: u.id, name: 'Uche', baseCurrency: 'NGN', assets });
  acc.settings.minOperatingBuffer.NGN = buffer;
  const A = { type: 'user', id: u.id };
  const d = (cmd, p) => app.dispatch(u.id, cmd, p);
  if (fund && fund !== '0') { d('deposit', { accountId: acc.id, asset: 'NGN', amount: N(fund) }); eng.processProvider(); }
  const recipient = (name = 'Seller', accountNumber = '0123456789') => eng.addRecipient(A, { accountId: acc.id, name, bank: 'GTBank', accountNumber });
  const vault = (o = {}) => eng.createVault(A, { accountId: acc.id, name: 'V', asset: 'NGN', target: N('50000'), targetDate: '2027-01-31', unlock: 'date', ...o });
  return { app, eng, u, acc, A, d, recipient, vault };
}

export const settle = (eng) => eng.processProvider();
