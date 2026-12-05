const { isDeepStrictEqual: same } = require('node:util');
const { normalizePlanInput } = require('./contract');
const { validateBinding } = require('./protocol');

// Deliberately empty. Neither version pins, probes, nor synthetic tests enable
// a deployment. Adding a real adapter requires separately reviewed evidence.
const PRODUCTION_CAPABILITIES = Object.freeze([]);
const histories = new WeakMap();
const ITEM_MS = 30_000;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const check = (ok, code = 'UNSUPPORTED_PURGE_IDENTITY') => { if (!ok) fail(code); };
const active = signal => { if (signal?.aborted) fail('ABORTED'); };
const number = value => Number.isSafeInteger(value) && value > 0;
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
const printable = value => [...value].every(char => {
  const point = char.codePointAt(0);
  return point >= 32 && !(point >= 127 && point <= 159) && !(point >= 0xd800 && point <= 0xdfff);
});
const token = value => typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 256 && printable(value);
// Capture descriptors, never getters. Only the captured record is subsequently
// checked/used; unknown, hidden, symbol or inherited metadata is not copied.
const shape = (value, required, optional = []) => {
  check(value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  const keys = Reflect.ownKeys(value);
  check(keys.length <= required.length + optional.length && keys.every(key => typeof key === 'string' && [...required, ...optional].includes(key))
    && required.every(key => keys.includes(key)));
  return Object.freeze(Object.fromEntries(keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    check(descriptor && descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
    return [key, descriptor.value];
  })));
};
const snapshotList = value => {
  check(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype);
  const length = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  check(Number.isSafeInteger(length) && length >= 0 && length <= 100 && Reflect.ownKeys(value).length === length + 1);
  return Object.freeze(Array.from({ length }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    check(descriptor && descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
    return descriptor.value;
  }));
};
const snapshot = raw => {
  const value = shape(raw, ['itemKey', 'number']); check(token(value.itemKey) && number(value.number));
  return value;
};
/** Injection-only capability contract (not deployment certification):
 * family/deploymentKey, locator, renumbers, currentGuard:true;
 * matchDeployment(connection, signal) -> exact boolean;
 * readSnapshotPage(connection, {pageId,start,limit,signal,deadline}) ->
 *   {page,keeper,snapshots,start,limit,size,total,historyRevision,complete,next?}.
 * next is {pageId,start}, never a URL. Repeated revision/total must establish
 * a coherent complete history with stable visibility under the reviewed contract.
 * selectorFor(history, nextApprovedSnapshot) -> closed typed Selector;
 * deleteSnapshot({pageId,selector,keeper,signal,deadline,enter}) -> response;
 * acknowledges(response) -> exact boolean. deleteSnapshot must call enter once
 * at its actual, atomic, current-guarded mutation entry after any queue wait;
 * no retry, redirect or fallback. Only inert test implementations exist today.
 */
function capabilityProof(capability) {
  check(capability && ['v1', 'v2'].includes(capability.family) && token(capability.deploymentKey)
    && ['stable_number', 'immutable', 'conditional'].includes(capability.locator) && capability.currentGuard === true
    && typeof capability.renumbers === 'boolean' && !(capability.locator === 'stable_number' && capability.renumbers)
    && ['matchDeployment', 'readSnapshotPage', 'selectorFor', 'deleteSnapshot', 'acknowledges'].every(key => typeof capability[key] === 'function'));
}
function pageProof(raw, pageId, keeper) {
  const page = shape(raw, ['id', 'type', 'status', 'title', 'spaceKey', 'parentId', 'version']);
  check(id(page.id) && page.id === pageId && page.type === 'page' && page.status === 'current'
    && typeof page.title === 'string' && page.title.trim().length > 0 && Buffer.byteLength(page.title) <= 1024
    && Buffer.from(page.title).toString('utf8') === page.title && printable(page.title)
    && typeof page.spaceKey === 'string' && /^[A-Za-z0-9_~.@-]{1,64}$/.test(page.spaceKey)
    && (page.parentId === null || (id(page.parentId) && page.parentId !== pageId)) && number(page.version) && page.version === keeper.number);
  return page;
}

async function boundedProof(read, signal, clock, deadline = Infinity) {
  active(signal);
  const controller = new AbortController();
  const now = clock.monoMs(); const due = Math.min(deadline, now + 5000);
  check(Number.isFinite(now) && due > now, 'DEADLINE');
  const onAbort = () => controller.abort(Object.assign(new Error('ABORTED'), { code: 'ABORTED' }));
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('DEADLINE'), { code: 'DEADLINE' })), due - now);
  try {
    const cancelled = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
    const result = await Promise.race([cancelled, read(controller.signal, due)]);
    active(signal);
    const completed = clock.monoMs();
    check(completed >= now && completed < due, 'DEADLINE');
    return result;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}

/** Typed offsets only: never follow a server/model supplied URL. A full final
 * page still needs a terminal read. Every page repeats exact scope/current facts.
 * Capabilities must establish coherent complete visibility, not fabricate it.
 */
function pageScope(connection, capability, page) {
  try {
    return connection.scopeFor(capability.family, capability.deploymentKey,
      [{ key: page.spaceKey, ...(capability.family === 'v2' ? { id: capability.spaceId } : {}) }]);
  } catch { fail('SCOPE_CHANGED'); }
}
async function readHistory(connection, capability, pageId, signal,
  { clock = { monoMs: () => performance.now() }, deadline = Infinity, assertScope } = {}) {
  capabilityProof(capability); check(id(pageId));
  check(await boundedProof(readSignal => capability.matchDeployment(connection, readSignal), signal, clock, deadline) === true);
  let page; let keeper; let start = 0; let limit; let total; let revision; let boundScope;
  const snapshots = []; const keys = new Set(); const numbers = new Set();
  for (let n = 0; n < 20; n++) {
    const rawResponse = await boundedProof((readSignal, due) => capability.readSnapshotPage(connection,
      { pageId, start, limit: limit ?? 25, signal: readSignal, deadline: due }), signal, clock, deadline);
    const response = shape(rawResponse, ['page', 'keeper', 'snapshots', 'start', 'limit', 'size', 'complete', 'total', 'historyRevision'], ['next']);
    check(Number.isSafeInteger(response.total) && response.total >= 0 && response.total <= 100 && token(response.historyRevision)
      && (total === undefined || response.total === total) && (revision === undefined || response.historyRevision === revision));
    total = response.total; revision = response.historyRevision;
    const current = snapshot(response.keeper); const currentPage = pageProof(response.page, pageId, current);
    const liveScope = pageScope(connection, capability, currentPage);
    assertScope?.(liveScope);
    check(boundScope === undefined || same(liveScope, boundScope), 'SCOPE_CHANGED');
    boundScope = liveScope;
    if (!page) { page = currentPage; keeper = current; }
    else check(same(currentPage, page) && same(current, keeper));
    const batch = snapshotList(response.snapshots);
    check(response.start === start && number(response.limit) && response.limit <= 100 && (limit === undefined || response.limit === limit)
      && response.size === batch.length && response.size <= response.limit && typeof response.complete === 'boolean');
    limit = response.limit;
    for (const raw of batch) {
      const row = snapshot(raw);
      check(row.itemKey !== keeper.itemKey && row.number < keeper.number && !keys.has(row.itemKey) && !numbers.has(row.number) && snapshots.length < 100);
      keys.add(row.itemKey); numbers.add(row.number); snapshots.push(row);
    }
    if (Object.hasOwn(response, 'next')) {
      const next = shape(response.next, ['pageId', 'start']);
      check(!response.complete && next.pageId === pageId && response.size > 0 && next.start === start + response.size);
      start = next.start;
    } else {
      check(response.complete && snapshots.length === total);
      if (response.size === limit) { start += response.size; continue; }
      const history = Object.freeze({ page, keeper, snapshots: Object.freeze(snapshots.sort((a, b) => b.number - a.number)) });
      connection.guardPurgeHistory(history);
      histories.set(history, capability);
      return history;
    }
  }
  fail('UNSUPPORTED_PURGE_IDENTITY');
}

/** Live history is a predicate, never a queue. Only a prefix acknowledged by the
 * host can be removed. Labels may move only under that capability's contract.
 */
function proveRemaining(approved, history, acknowledgedKeys) {
  const capability = histories.get(history); capabilityProof(capability);
  const { rows, keeper } = approved; const acknowledged = new Set(acknowledgedKeys);
  check(Array.isArray(rows) && keeper && acknowledged.size <= rows.length, 'ITEM_CHANGED');
  const prefix = rows.slice(0, acknowledged.size);
  check(prefix.every(row => acknowledged.has(row.itemKey)), 'ITEM_CHANGED');
  const remaining = rows.slice(acknowledged.size);
  check(history.keeper.itemKey === keeper.itemKey && history.page.id === keeper.page.id, 'ITEM_CHANGED');
  const renumber = acknowledged.size > 0 && capability.renumbers;
  const { version: oldVersion, ...oldPage } = keeper.page;
  const { version: liveVersion, ...livePage } = history.page;
  check(same(oldPage, livePage) && (renumber || (oldVersion === liveVersion && keeper.number === history.keeper.number)), 'ITEM_CHANGED');
  check(history.snapshots.length === remaining.length && history.snapshots.every((live, index) => live.itemKey === remaining[index].itemKey
    && (renumber || live.number === remaining[index].number)), 'ITEM_CHANGED');
  return history.snapshots[0];
}
function matchRemaining(approved, history, acknowledgedKeys) {
  const next = proveRemaining(approved, history, acknowledgedKeys);
  if (!next) return undefined;
  const capability = histories.get(history);
  const selector = shape(capability.selectorFor(history, next), ['itemKey', 'locator', 'expectedNumber'], ['precondition']);
  check(selector.itemKey === next.itemKey && selector.locator === capability.locator && selector.expectedNumber === next.number);
  try { validateBinding({ pageId: history.page.id, ...selector }); } catch { fail('UNSUPPORTED_PURGE_IDENTITY'); }
  return selector;
}

function createPurgeAdapter({ capabilities = PRODUCTION_CAPABILITIES } = {}) {
  check(Array.isArray(capabilities));
  const registry = [...capabilities]; const runs = new WeakMap();
  async function select(connection, signal) {
    const matches = [];
    for (const capability of registry) {
      capabilityProof(capability); active(signal);
      const match = await boundedProof(readSignal => capability.matchDeployment(connection, readSignal), signal, { monoMs: () => performance.now() });
      active(signal); check(typeof match === 'boolean');
      if (match) matches.push(capability);
    }
    check(matches.length === 1);
    return matches[0];
  }
  const scopeFor = (connection, capability, history) => pageScope(connection, capability, history.page);
  const approvedScope = expected => live => check(same(live, expected), 'SCOPE_CHANGED');
  async function plan(raw, connection, signal) {
    const normalized = normalizePlanInput(raw); check(normalized.operation === 'purge_versions');
    const capability = await select(connection, signal);
    const history = await readHistory(connection, capability, normalized.pageId, signal);
    check(history.snapshots.length > 0);
    const draft = { scope: scopeFor(connection, capability, history),
      rows: history.snapshots.map(row => ({ ...row, pageId: normalized.pageId })), keeper: { ...history.keeper, page: history.page } };
    // Establish a safe selector at planning time as well, without issuing a permit.
    matchRemaining(draft, history, new Set());
    return draft;
  }
  async function recheck(plan, approved, connection, signal) {
    const normalized = normalizePlanInput(plan.normalized); check(normalized.operation === 'purge_versions');
    check(same(approved.rows, plan.draft.rows) && same(approved.keeper, plan.draft.keeper), 'ITEM_CHANGED');
    const capability = await select(connection, signal);
    const history = await readHistory(connection, capability, normalized.pageId, signal, { assertScope: approvedScope(plan.draft.scope) });
    check(same(scopeFor(connection, capability, history), plan.draft.scope), 'SCOPE_CHANGED');
    matchRemaining(approved, history, new Set());
    const state = Object.freeze({});
    const snapshot = JSON.parse(JSON.stringify({ normalized, draft: plan.draft, approved }), (_key, value) =>
      value && typeof value === 'object' ? Object.freeze(value) : value);
    runs.set(state, { ...snapshot, capability, connection, index: 0, acknowledged: new Set(), busy: false, halted: false });
    return state;
  }
  async function executeItem({ item, state, connection, clock, signal, requestPermit, recordEvidence, progress }) {
    const run = runs.get(state);
    if (!run || run.halted || run.busy || run.connection !== connection || !same(item, run.approved.rows[run.index])) {
      if (run) run.halted = true;
      fail('ITEM_CHANGED');
    }
    run.busy = true;
    try {
      active(signal);
      if (run.index > 0 && run.normalized.throttleSeconds > 0) {
        progress?.('pacing'); await clock.sleep(run.normalized.throttleSeconds * 1000, signal); active(signal);
      }
      const deadline = clock.monoMs() + ITEM_MS;
      let selector; let history; let binding;
      const readOptions = { clock, deadline, assertScope: approvedScope(run.draft.scope) };
      try {
        history = await readHistory(connection, run.capability, run.normalized.pageId, signal, readOptions);
        check(same(scopeFor(connection, run.capability, history), run.draft.scope), 'SCOPE_CHANGED');
        selector = matchRemaining(run.approved, history, run.acknowledged);
        check(selector?.itemKey === item.itemKey, 'ITEM_CHANGED');
        // A condition is private evidence too: refuse credentials before any IPC.
        binding = Object.freeze({ pageId: item.pageId, ...selector });
        connection.guardPurgeHistory(binding);
        active(signal); check(clock.monoMs() < deadline, 'DEADLINE');
      } catch (error) {
        active(signal);
        const reason = error?.code === 'DEADLINE' ? 'DEADLINE' : error?.code === 'ITEM_CHANGED' || error?.code === 'SCOPE_CHANGED' ? 'ITEM_CHANGED'
          : error?.code === 'ADAPTER_REFUSED' ? 'ADAPTER_REFUSED' : 'READ_FAILED';
        await recordEvidence({ event: 'not_sent', reason });
        if (error?.code === 'SCOPE_CHANGED') throw error;
        fail(reason);
      }
      const permit = await requestPermit(binding);
      let send;
      try { send = connection.bindPurge(permit, { capability: run.capability, item, scope: run.draft.scope, selector, keeper: history.keeper, deadline }); }
      catch { await recordEvidence({ event: 'not_sent', reason: 'ADAPTER_REFUSED' }); fail('ADAPTER_REFUSED'); }
      let dispatch;
      try { dispatch = await send(); }
      catch { await recordEvidence({ event: 'settled', outcome: 'unknown', reason: 'RESPONSE_LOST' }); fail('RESPONSE_LOST'); }
      if (!dispatch.sent) {
        await recordEvidence({ event: 'not_sent', reason: dispatch.reason }); fail(dispatch.reason);
      }
      const http = dispatch.httpStatus === undefined ? {} : { httpStatus: dispatch.httpStatus };
      if (!dispatch.acknowledged) {
        await recordEvidence({ event: 'settled', outcome: 'unknown', reason: 'UNVERIFIED', ...http }); fail('UNVERIFIED');
      }
      // recordEvidence resolves only on the host's reliable recorded ACK. Never
      // read absence (or allow another item) before that durable transition.
      await recordEvidence({ event: 'purge_ack', ...http });
      active(signal); run.acknowledged.add(item.itemKey);
      const absent = await readHistory(connection, run.capability, item.pageId, signal, readOptions);
      check(same(scopeFor(connection, run.capability, absent), run.draft.scope), 'SCOPE_CHANGED');
      // Absence proof does not depend on the following item's selector support.
      proveRemaining(run.approved, absent, run.acknowledged);
      active(signal); check(clock.monoMs() < deadline, 'DEADLINE');
      await recordEvidence({ event: 'purge_absent' });
      active(signal); check(!run.halted, 'ITEM_CHANGED'); run.index++;
    } catch (error) { run.halted = true; throw error; }
    finally { run.busy = false; }
  }
  return Object.freeze({ plan, recheck, executeItem });
}

module.exports = { createPurgeAdapter, readHistory, matchRemaining, ...createPurgeAdapter() };
