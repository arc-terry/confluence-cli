const { randomUUID } = require('node:crypto');
const { sealPlan, parseApplyInput } = require('./contract');

const TTL = 300000;
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function ownerKey(owner) {
  if (!owner || typeof owner !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(owner))
    || Reflect.ownKeys(owner).length !== 2) fail('INVALID_ARGUMENT', 'Canonical owner required.');
  for (const key of ['sessionId', 'projectRoot']) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail('INVALID_ARGUMENT', 'Canonical owner required.');
  }
  if (typeof owner.sessionId !== 'string' || !owner.sessionId.trim()
    || typeof owner.projectRoot !== 'string' || !owner.projectRoot.startsWith('/')
    || owner.projectRoot.includes('\0')) fail('INVALID_ARGUMENT', 'Canonical owner required.');
  // The host supplies an already canonical project root; no filesystem/config reads.
  return JSON.stringify([owner.sessionId, owner.projectRoot]);
}
/**
 * @typedef {{sessionId:string,projectRoot:string}} Owner
 * @typedef {{wallMs:()=>number,monoMs:()=>number,sleep:(ms:number,signal?:AbortSignal)=>Promise<void>}} Clock
 * Private per-runtime, in-memory, one-use capabilities. No persistence or IO.
 * The lifecycle controller calls clear() on owner invalidation/shutdown/reload.
 * take() returns private frozen {plan,startDeadlineMonoMs,observedAt}; only
 * plan may be sent to workers. observedAt is the actual consumption sample,
 * not another clock read. The controller retains both clock floors through UI.
 */
function createBulkStore({ clock = { wallMs: Date.now, monoMs: () => performance.now() }, randomId = randomUUID } = {}) {
  const entries = new Map();
  let lastWall; let lastMono;
  function sample() {
    const wall = clock.wallMs(); const mono = clock.monoMs();
    if (!Number.isSafeInteger(wall) || wall < 0 || !Number.isFinite(mono) || mono < 0) {
      entries.clear(); fail('INVALID_CLOCK', 'Invalid bulk clock.');
    }
    const rollback = (lastWall !== undefined && wall < lastWall) || (lastMono !== undefined && mono < lastMono);
    lastWall = wall; lastMono = mono;
    if (rollback) { entries.clear(); fail('CLOCK_ROLLBACK', 'Bulk clock moved backward.'); }
    return { wall, mono };
  }
  function expired(entry, now) { return now.wall >= entry.plan.expiresAt || now.mono >= entry.startDeadlineMonoMs; }
  function prune(now) { for (const [key, entry] of entries) if (expired(entry, now)) entries.delete(key); }
  return Object.freeze({
    issue(owner, normalized, draft, policy, permission, checkPresentation = () => {}) {
      const key = ownerKey(owner); const now = sample(); prune(now);
      if ([...entries.values()].filter(e => e.sessionId === owner.sessionId).length >= 16) fail('BULK_STORE_FULL', 'Too many live bulk plans.');
      const planId = randomId(); parseApplyInput({ planId });
      if (entries.has(planId)) fail('BULK_ID_COLLISION', 'Bulk plan ID collision.');
      const plan = sealPlan({ planId, issuedAt: now.wall, normalized, draft, policy });
      checkPresentation(plan);
      entries.set(planId, { key, sessionId: owner.sessionId, startDeadlineMonoMs: now.mono + TTL, plan, permission });
      return plan;
    },
    take(owner, planId) {
      const key = ownerKey(owner); parseApplyInput({ planId });
      const entry = entries.get(planId);
      if (!entry || entry.key !== key) fail('BULK_PLAN_NOT_FOUND', 'Bulk plan unavailable.');
      // Removal precedes clock, gate or UI checks, and any possible await.
      entries.delete(planId);
      const now = sample();
      if (expired(entry, now)) fail('BULK_PLAN_EXPIRED', 'Bulk plan expired.');
      return Object.freeze({ plan: entry.plan, ...(entry.permission === undefined ? {} : { permission: entry.permission }),
        startDeadlineMonoMs: entry.startDeadlineMonoMs,
        observedAt: Object.freeze({ wallMs: now.wall, monoMs: now.mono }) });
    },
    clear() { entries.clear(); lastWall = undefined; lastMono = undefined; },
  });
}
module.exports = { createBulkStore };
