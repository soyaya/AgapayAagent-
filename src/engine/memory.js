// AI memory and knowledge (PRD §14).
// Four categories: working (current task state), episodic (past interactions and financial events),
// semantic (stable business facts), procedural (approved rules and workflows).
// Requirements met here: tenant isolation (every memory belongs to one account and is read through
// requireAccess), provenance (source + author on every entry), expiry, review & correction (history kept),
// deletion (content erased, tombstone kept for audit), and protection against malicious instructions
// (memory is data: it is never executed, it cannot grant permissions, and instruction-like text is flagged).
import { DomainError, iso, DAY } from './engine.js';

export const MEMORY_CATEGORIES = ['working', 'episodic', 'semantic', 'procedural'];
const DEFAULT_TTL_DAYS = { working: 1, episodic: 180, semantic: null, procedural: null };
const INJECTION_RE = /(ignore|disregard|forget)\s+(all|any|the|previous|prior|above|your)\b|system\s*prompt|you\s+are\s+now|act\s+as\b|override|bypass|jailbreak|(approve|pay|transfer|send)\s+(all|every|everything)|without\s+(approval|confirmation)|new\s+instructions?/i;
const MAX_LEN = 500;

export function installMemory(Engine) {
  Object.assign(Engine.prototype, {
    /** Internal: record a memory with provenance. */
    addMemory({ accountId, category, content, source, by = 'system', ttlDays }) {
      if (!MEMORY_CATEGORIES.includes(category)) throw new DomainError('VALIDATION', `Memory category must be one of ${MEMORY_CATEGORIES.join(', ')}`);
      const text = String(content || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      if (!text) throw new DomainError('VALIDATION', 'Memory content is required');
      if (text.length > MAX_LEN) throw new DomainError('VALIDATION', `Keep memories under ${MAX_LEN} characters`);
      const ttl = ttlDays === undefined ? DEFAULT_TTL_DAYS[category] : ttlDays;
      const m = {
        id: this.id('mem'), accountId, category, content: text, source: source || { type: 'user' }, by,
        createdAt: iso(this.now), expiresAt: ttl ? iso(this.now + ttl * DAY) : null, status: 'active',
        flagged: INJECTION_RE.test(text), history: [],
      };
      (this.s.memories ||= []).push(m);
      // keep stores bounded: only the newest 200 working/episodic entries per account
      const auto = this.s.memories.filter((x) => x.accountId === accountId && (x.category === 'working' || x.category === 'episodic') && x.status === 'active');
      for (const old of auto.slice(0, Math.max(0, auto.length - 200))) { old.status = 'expired'; old.content = null; }
      return m;
    },
    activeMemories(accountId, categories = MEMORY_CATEGORIES) {
      return (this.s.memories || []).filter((m) => m.accountId === accountId && m.status === 'active' && categories.includes(m.category) && (!m.expiresAt || Date.parse(m.expiresAt) > this.now));
    },
    remember(actor, { accountId, category = 'semantic', content, expiresInDays }) {
      this.requireAccess(actor, accountId, 'budget.manage');
      if (!['semantic', 'procedural'].includes(category)) throw new DomainError('VALIDATION', 'You can add business facts (semantic) or rules (procedural)');
      if (expiresInDays !== undefined && expiresInDays !== null && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)) throw new DomainError('VALIDATION', 'Expiry must be 1–3650 days');
      const m = this.addMemory({ accountId, category, content, source: { type: 'user', id: actor.id }, by: actor.id, ttlDays: expiresInDays ?? null });
      this.audit(actor, accountId, 'memory.add', category, m.id);
      return m;
    },
    correctMemory(actor, { memoryId, content }) {
      const m = (this.s.memories || []).find((x) => x.id === memoryId && x.status === 'active');
      if (!m) throw new DomainError('NOT_FOUND', 'Memory not found');
      this.requireAccess(actor, m.accountId, 'budget.manage');
      const text = String(content || '').trim();
      if (!text) throw new DomainError('VALIDATION', 'Memory content is required');
      if (text.length > MAX_LEN) throw new DomainError('VALIDATION', `Keep memories under ${MAX_LEN} characters`);
      m.history.push({ at: iso(this.now), by: actor.id, previous: m.content });
      m.content = text; m.flagged = INJECTION_RE.test(text); m.correctedAt = iso(this.now);
      this.audit(actor, m.accountId, 'memory.correct', m.category, m.id);
      return m;
    },
    forgetMemory(actor, { memoryId }) {
      const m = (this.s.memories || []).find((x) => x.id === memoryId && x.status === 'active');
      if (!m) throw new DomainError('NOT_FOUND', 'Memory not found');
      this.requireAccess(actor, m.accountId, 'budget.manage');
      m.status = 'deleted'; m.content = null; m.history = []; m.deletedAt = iso(this.now); m.deletedBy = actor.id; // erased, tombstone only
      this.audit(actor, m.accountId, 'memory.delete', m.category, m.id);
      return { id: m.id, status: m.status };
    },
    memoryView(accountId) {
      return this.activeMemories(accountId).map(({ id, category, content, source, by, createdAt, expiresAt, flagged, correctedAt, history }) => ({ id, category, content, source, by, createdAt, expiresAt, flagged, correctedAt, edits: history.length })).reverse();
    },
  });

  // Procedural memory: approved rules become remembered workflows, with the approval as provenance.
  const approveBudget = Engine.prototype.approveBudget;
  Engine.prototype.approveBudget = function (actor, p) {
    const b = approveBudget.call(this, actor, p);
    try { this.addMemory({ accountId: b.accountId, category: 'procedural', content: `Approved budget “${b.name}” (${b.periodStart} → ${b.periodEnd}) governs spending by category.`, source: { type: 'budget', id: b.id }, by: actor.id, ttlDays: null }); } catch { /* memory is best-effort, never blocks finance */ }
    return b;
  };
  const setMandate = Engine.prototype.setMandate;
  Engine.prototype.setMandate = function (actor, p) {
    const r = setMandate.call(this, actor, p);
    try { this.addMemory({ accountId: p.accountId, category: 'procedural', content: `Owner set the ${p.agentId?.replace('agent_', '')} agent to autonomy level ${p.autonomy} (${p.status || 'active'}); it acts only within that mandate's limits.`, source: { type: 'mandate', id: p.agentId }, by: actor.id, ttlDays: null }); } catch { /* best-effort */ }
    return r;
  };
}
