const { isDeepStrictEqual: same } = require('node:util');

const fail = code => { throw Object.assign(new Error(code), { code }); };
const ITEM_MS = 30_000;
const CHECK_MS = 3_000;
const MAX_CHECKS = 10;
const phase = signal => { if (signal?.aborted) fail('ABORTED'); };
const readTarget = (connection, pageId, deadline) => connection.read({ kind: 'inspectTrash', pageId }, { deadline });
const facts = ({ id, title, spaceKey, parentId, version, childIds }) => ({ id, itemKey: id, title, spaceKey, parentId, version, childIds, type: 'page', status: 'current' });
const scopeOf = (connection, target) => connection.trashScopeFor?.(target)
  ?? connection.scopeFor('v1', target.instance, [{ key: target.spaceKey }]);

async function plan({ pageIds }, connection, signal) {
  let scope;
  const rows = [];
  for (const id of pageIds) {
    phase(signal);
    const target = await readTarget(connection, id);
    const candidateScope = scopeOf(connection, target);
    if (target.id !== id || (scope && !same(candidateScope, scope))) fail('SCOPE_CHANGED');
    scope ??= candidateScope;
    rows.push(facts(target));
  }
  return { scope, rows };
}

async function recheck({ draft }, { rows }, connection, signal) {
  const expected = new Map();
  for (const row of rows) {
    phase(signal);
    const target = await readTarget(connection, row.id);
    if (!same(scopeOf(connection, target), draft.scope)) fail('SCOPE_CHANGED');
    if (!same(facts(target), row)) fail('ITEM_CHANGED');
    expected.set(row.id, target);
  }
  return expected;
}

async function verify(item, exact, connection, clock, signal, progress) {
  const start = clock.monoMs();
  const deadline = start + ITEM_MS;
  let last;
  for (let attempt = 1; attempt <= MAX_CHECKS; attempt++) {
    if (signal?.aborted || clock.monoMs() >= deadline) break;
    const checkStarted = clock.monoMs();
    progress?.('verifying', { attempt, elapsedMs: Math.floor(checkStarted - start) });
    if (signal?.aborted) break;
    try {
      const result = await connection.read({ kind: 'trashStatus', target: {
        id: item.id, instance: exact.instance, apiBase: exact.apiBase, spaceKey: item.spaceKey,
      } }, { deadline });
      last = !signal?.aborted && clock.monoMs() < deadline && result?.id === item.id ? result : undefined;
    } catch { last = undefined; }
    if (last?.state === 'trashed') return { outcome: 'trashed' };
    if ([401, 403].includes(last?.httpStatus) || last?.reason === 'STATUS_INSTANCE_UNVERIFIED' || signal?.aborted) break;
    const wait = Math.min(deadline, checkStarted + CHECK_MS) - clock.monoMs();
    if (attempt < MAX_CHECKS && wait > 0) {
      try { await clock.sleep(wait, signal); } catch { break; }
    }
  }
  if (signal?.aborted) return { outcome: 'unknown', reason: 'ABORTED' };
  if (last?.state === 'current') return { outcome: 'current', reason: 'STILL_CURRENT' };
  return { outcome: 'unknown', reason: 'UNVERIFIED' };
}

async function executeItem({ item, state, connection, clock, signal, requestPermit, recordEvidence, progress }) {
  const deadline = clock.monoMs() + ITEM_MS;
  const exact = state.get(item.id);
  async function refuse(reason) {
    await recordEvidence({ event: 'not_sent', reason });
    fail(reason);
  }
  phase(signal);
  let live;
  try { live = await readTarget(connection, item.id, deadline); }
  catch { phase(signal); return refuse('READ_FAILED'); }
  phase(signal);
  if (!exact || live.instance !== exact.instance || live.apiBase !== exact.apiBase || !same(facts(live), { ...item, childIds: [] })) {
    return refuse('ITEM_CHANGED');
  }
  if (clock.monoMs() >= deadline) return refuse('DEADLINE');
  const permit = await requestPermit({ pageId: item.id });
  let send;
  try { send = connection.bindMutation(permit, { pageId: item.id, target: live, deadline }); }
  catch { return refuse('ADAPTER_REFUSED'); }
  const dispatch = await send();
  if (!dispatch.sent) return refuse(dispatch.reason);
  const verified = await verify(item, exact, connection, clock, signal, progress);
  await recordEvidence({ event: 'settled', ...verified, ...(dispatch.httpStatus === undefined ? {} : { httpStatus: dispatch.httpStatus }) });
  if (verified.outcome !== 'trashed') fail(verified.reason);
}

module.exports = { plan, recheck, executeItem };
