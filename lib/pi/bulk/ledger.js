const { assertApproval, publicPlan } = require('./contract');
const { requireFrame, validateBinding, validateEvidence, isInt, CONTROL_FRAME_BYTES, ROW_EVIDENCE_BYTES,
  RESULT_ENVELOPE_BYTES, STOP_CODES } = require('./protocol');

const RECOVERY = Object.freeze({
  trash: 'Inspect the exact page ID in Space Trash or ask an administrator. A 404 alone proves nothing. Do not blindly replay this run.',
  copy_tree: 'Inspect exact returned page IDs and the intended destination branch. A title match alone proves nothing. Do not blindly replay this run.',
  purge_versions: 'Reconcile fresh scoped history and the keeper; version numbers may have changed. Do not blindly replay this run.',
});
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const POSITIVE = ['TRASHED', 'CREATED', 'DELETED'];
const ITEM_REFUSAL = ['ITEM_CHANGED', 'READ_FAILED', 'DEADLINE', 'ADAPTER_REFUSED'];
const ADAPTER_REFUSAL = [...ITEM_REFUSAL, 'ABORTED', 'PLAN_EXPIRED', 'CLOCK_ROLLBACK', 'HTTP_REJECTED'];

/** The ledger owns write-ahead state; only verified positives advance its cursor. */
function createLedger(plan, approved) {
  assertApproval(plan, approved);
  const { operation, approvalDigest, rows: approvedRows } = approved;
  const { planId, scope, keeper } = publicPlan(plan);
  const destId = plan.normalized.targetParentId;
  const knownIds = new Set(destId ? [destId, ...plan.draft.destination.ancestorIds,
    ...approvedRows.flatMap(row => [row.id, ...row.ancestorIds])] : []);
  const created = new Map();
  const newIds = new Set();
  const planned = approvedRows.map(row => operation === 'purge_versions'
    ? { itemKey: row.itemKey, pageId: row.pageId, number: row.number, label: `v${row.number}` }
    : { itemKey: row.itemKey, pageId: row.id, title: cleanLabel(row.title), spaceKey: row.spaceKey, parentId: row.parentId,
      ...(row.newTitle === undefined ? {} : { newTitle: cleanLabel(row.newTitle) }) });
  const entries = planned.map(() => ({ state: 'waiting' }));
  let cursor = 0;
  let halted = false;
  let purgeLocator;

  function current({ index, itemKey, approvalDigest: digest }) {
    requireFrame(!halted && digest === approvalDigest && index === cursor && index < planned.length && itemKey === planned[index].itemKey);
    return entries[index];
  }
  const intendedParent = index => index === 0 ? destId : created.get(planned[index].parentId);
  function validateIntent(intent) {
    const { binding } = intent;
    const entry = current(intent);
    const row = planned[cursor];
    requireFrame(entry.state === 'waiting');
    validateBinding(binding);
    if (operation === 'trash') requireFrame(binding.pageId === row.pageId && Object.keys(binding).length === 1);
    else if (operation === 'copy_tree') {
      const parent = intendedParent(cursor);
      requireFrame(parent !== undefined && binding.parentId === parent);
    } else {
      requireFrame(binding.pageId === row.pageId && binding.itemKey === row.itemKey && binding.locator !== undefined
        && (purgeLocator === undefined || binding.locator === purgeLocator));
      // At first dispatch no prior removal could have renumbered history.
      if (!cursor || binding.locator === 'stable_number') requireFrame(binding.expectedNumber === row.number);
    }
  }
  function grant(intent, elapsedMs = 0) {
    validateIntent(intent);
    const { binding } = intent;
    const entry = entries[cursor];
    requireFrame(isInt(elapsedMs));
    entry.startedAt = elapsedMs;
    entry.state = 'permitted';
    entry.dispatch = 'possibly_sent';
    if (operation === 'purge_versions') {
      purgeLocator = binding.locator;
      // Keep the identity and display number, never the transport precondition.
      entry.selector = { pageId: binding.pageId, itemKey: binding.itemKey, locator: binding.locator, expectedNumber: binding.expectedNumber };
    }
  }
  function record(evidence, elapsedMs = 0) {
    const entry = current(evidence);
    const { event, outcome, reason, httpStatus, newId } = evidence;
    validateEvidence(evidence, ['approvalDigest', 'index', 'itemKey', 'event']);
    requireFrame(isInt(elapsedMs));
    const millis = Math.max(0, elapsedMs - (entry.startedAt ?? 0));
    switch (event) {
    case 'not_sent':
      requireFrame(entry.state === 'waiting' ? ITEM_REFUSAL.includes(reason)
        : entry.state === 'permitted' && ADAPTER_REFUSAL.includes(reason));
      Object.assign(entry, { state: 'terminal', status: 'FAILED', dispatch: 'not_sent', reason, elapsedMs: millis });
      halted = true;
      return;
    case 'purge_ack':
      requireFrame(operation === 'purge_versions' && entry.state === 'permitted');
      Object.assign(entry, { state: 'acknowledged', status: 'DELETED', dispatch: 'response', verification: 'acknowledged', httpStatus, elapsedMs: millis });
      return;
    case 'purge_absent':
      requireFrame(operation === 'purge_versions' && entry.state === 'acknowledged');
      Object.assign(entry, { state: 'terminal', verification: 'verified_absent', elapsedMs: millis });
      cursor++;
      return;
    case 'settled': {
      requireFrame(entry.state === 'permitted');
      const status = { trashed: 'TRASHED', current: 'STILL CURRENT', created: 'CREATED', failed: 'FAILED', unknown: 'UNKNOWN' }[outcome];
      if (outcome === 'trashed' || outcome === 'current') requireFrame(operation === 'trash');
      if (outcome === 'created' || newId !== undefined) requireFrame(operation === 'copy_tree' && !knownIds.has(newId) && !newIds.has(newId));
      if (outcome === 'created') requireFrame(isInt(httpStatus, 200, 299));
      if (outcome === 'failed') {
        // Trash uses status read-back, not DELETE response codes, as evidence.
        // Missing/unsupported purge routes are ambiguous and never retried.
        requireFrame(operation !== 'trash' && reason === 'HTTP_REJECTED' && isInt(httpStatus, 400, 499)
          && httpStatus !== 408 && httpStatus !== 429 && !(operation === 'purge_versions' && [404, 405].includes(httpStatus)));
      }
      Object.assign(entry, { state: 'terminal', status, dispatch: httpStatus === undefined ? 'possibly_sent' : 'response', elapsedMs: millis });
      if (['trashed', 'current', 'created'].includes(outcome)) entry.verification = outcome;
      if (newId !== undefined) entry.newId = newId;
      if (httpStatus !== undefined) entry.httpStatus = httpStatus;
      if (reason !== undefined) entry.reason = reason;
      else if (outcome === 'current') entry.reason = 'STILL_CURRENT';
      if (outcome === 'created') {
        created.set(evidence.itemKey, newId);
        newIds.add(newId);
      }
      if (POSITIVE.includes(status)) cursor++;
      else halted = true;
      return;
    }
    default: requireFrame(false);
    }
  }
  function finish(stopCode, elapsedMs) {
    requireFrame(STOP_CODES.includes(stopCode) && isInt(elapsedMs));
    const envelope = { v: 1, planId, operation, scope, ...(keeper ? { keeper } : {}), stopCode,
      complete: cursor === entries.length, noWriteStarted: entries.every(entry => !entry.dispatch || entry.dispatch === 'not_sent'), elapsedMs, recovery: RECOVERY[operation] };
    requireFrame(bytes({ ...envelope, rows: [] }) <= RESULT_ENVELOPE_BYTES);
    const rows = entries.map((entry, index) => {
      const { state, startedAt, ...evidence } = entry;
      const terminal = { status: state === 'waiting' ? 'NOT ATTEMPTED' : 'UNKNOWN', dispatch: 'not_sent', verification: 'none',
        elapsedMs: startedAt === undefined ? 0 : Math.max(0, elapsedMs - startedAt), ...evidence };
      if (operation === 'copy_tree') {
        const parent = intendedParent(index);
        if (parent !== undefined) terminal.intendedParentId = parent;
      }
      if (!terminal.reason && (['NOT ATTEMPTED', 'UNKNOWN'].includes(terminal.status) || state === 'acknowledged')) terminal.reason = stopCode;
      requireFrame(bytes(terminal) + 1 <= ROW_EVIDENCE_BYTES);
      return { ...planned[index], ...terminal, ...(terminal.selector ? { selector: { ...terminal.selector } } : {}) };
    });
    const result = { ...envelope, rows };
    // T1 already reserved this space; these checks are invariant guards, not truncation.
    requireFrame(bytes(result) <= CONTROL_FRAME_BYTES);
    return result;
  }
  return Object.freeze({ validateIntent, grant, record, finish, complete: () => cursor === entries.length, halted: () => halted });
}

function cleanLabel(value) { return value.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''); }

module.exports = { createLedger };
