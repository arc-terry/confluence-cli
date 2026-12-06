const { TextDecoder } = require('node:util');

const CONTROL_FRAME_BYTES = 512 * 1024;
const CONTROL_TOTAL_BYTES = 2 * 1024 * 1024;
const PROGRESS_FRAME_BYTES = 4 * 1024;
const PROGRESS_TOTAL_BYTES = 8 * 1024 * 1024; // Separate parse budget; the pipe is still drained.
const ROW_EVIDENCE_BYTES = 4096;
const RESULT_ENVELOPE_BYTES = 8192;
const LIMIT_KEYS = ['maxBodyBytes', 'maxPropertyBytes', 'maxAttachmentFiles', 'maxAttachmentFileBytes', 'maxAttachmentTotalBytes'];
const PHASES = ['startup', 'planning', 'revalidating', 'checking', 'dispatching', 'verifying', 'pacing', 'stopping', 'finished'];
const WORKER_REASONS = ['ABORTED', 'PLAN_EXPIRED', 'CLOCK_ROLLBACK', 'DEADLINE', 'CONFIG_FAILED', 'SCOPE_CHANGED',
  'POLICY_CHANGED', 'STALE_GENERATION', 'ITEM_CHANGED', 'UNSUPPORTED_PURGE_IDENTITY', 'READ_FAILED', 'ADAPTER_REFUSED', 'HTTP_REJECTED',
  'RESPONSE_LOST', 'UNVERIFIED', 'STILL_CURRENT'];
const STOP_CODES = ['DONE', 'PROTOCOL_FAULT', 'WORKER_DIED', 'SPAWN_FAILED', 'PERMIT_DENIED', 'INVALID_CLOCK', ...WORKER_REASONS];

function requireFrame(condition) {
  if (!condition) throw Object.assign(new Error('Invalid bulk worker protocol.'), { code: 'PROTOCOL_FAULT' });
}
function shape(value, required, optional = []) {
  requireFrame(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  for (const key of required) requireFrame(Object.hasOwn(value, key));
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireFrame((required.includes(key) || optional.includes(key)) && descriptor.enumerable
      && Object.hasOwn(descriptor, 'value') && descriptor.value !== undefined);
  }
}
const oneOf = (value, choices) => choices.includes(value);
const isInt = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const isRunId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isPageId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);
function isToken(value) {
  return typeof value === 'string' && Boolean(value.trim()) && Buffer.byteLength(value) <= 256
    && [...value].every(char => {
      const point = char.codePointAt(0);
      return point >= 32 && !(point >= 127 && point <= 159) && !(point >= 0xd800 && point <= 0xdfff);
    });
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function isSelection(value) {
  return Array.isArray(value) && value.length >= 1 && value.length <= 20
    && Array.from(value).every(isPageId) && new Set(value).size === value.length;
}
function validateBinding(binding) {
  if (Object.hasOwn(binding ?? {}, 'parentId')) {
    shape(binding, ['parentId']); requireFrame(isPageId(binding.parentId));
  } else if (Object.hasOwn(binding ?? {}, 'locator')) {
    shape(binding, ['pageId', 'itemKey', 'locator', 'expectedNumber'], ['precondition']);
    requireFrame(isPageId(binding.pageId) && isToken(binding.itemKey) && isInt(binding.expectedNumber, 1)
      && oneOf(binding.locator, ['stable_number', 'immutable', 'conditional']));
    requireFrame(binding.locator === 'conditional' ? isToken(binding.precondition) : binding.precondition === undefined);
  } else {
    shape(binding, ['pageId']); requireFrame(isPageId(binding.pageId));
  }
}
function validateEvidence(evidence, required) {
  const { event, outcome, reason, httpStatus, permitSeq, afterSeq, newId } = evidence;
  switch (event) {
  case 'settled':
    shape(evidence, [...required, 'outcome'], ['reason', 'httpStatus', 'permitSeq', 'newId']);
    requireFrame(oneOf(outcome, ['trashed', 'created', 'current', 'failed', 'unknown']));
    requireFrame(outcome === 'created' ? isPageId(newId) : newId === undefined || (outcome === 'unknown' && isPageId(newId)));
    if (outcome === 'created' || outcome === 'trashed') requireFrame(reason === undefined);
    if (outcome === 'current') requireFrame(reason === undefined || reason === 'STILL_CURRENT');
    if (outcome === 'failed' || outcome === 'unknown') requireFrame(reason !== undefined);
    break;
  case 'not_sent':
    shape(evidence, [...required, 'reason'], ['permitSeq', 'afterSeq']);
    requireFrame(!(permitSeq !== undefined && afterSeq !== undefined));
    break;
  case 'purge_ack':
    shape(evidence, [...required, 'httpStatus'], ['permitSeq']);
    requireFrame(isInt(httpStatus, 200, 299));
    break;
  case 'purge_absent':
    shape(evidence, required, ['permitSeq', 'afterSeq']);
    break;
  default: requireFrame(false);
  }
  if (reason !== undefined) requireFrame(oneOf(reason, WORKER_REASONS));
  if (httpStatus !== undefined) requireFrame(isInt(httpStatus, 100, 599));
  if (permitSeq !== undefined) requireFrame(isInt(permitSeq, 1));
  if (afterSeq !== undefined) requireFrame(isInt(afterSeq, 1));
}

// Large canonical payloads are checked against the role's T1 contract by their
// recipient; this layer owns the closed message envelope and bounded metadata.
function validateFrame(frame) {
  requireFrame(isObject(frame));
  const base = ['v', 'kind', 'runId', 'seq'];
  const approval = [...base, 'approvalDigest'];
  const item = [...approval, 'index', 'itemKey'];
  switch (frame.kind) {
  case 'hello':
    shape(frame, [...base, 'role']); requireFrame(oneOf(frame.role, ['plan', 'apply'])); break;
  case 'init_plan':
    shape(frame, [...base, 'normalized', 'policy']);
    shape(frame.policy, ['spaces', 'limits']); shape(frame.policy.limits, LIMIT_KEYS);
    requireFrame(isObject(frame.normalized) && Array.isArray(frame.policy.spaces)
      && LIMIT_KEYS.every(key => isInt(frame.policy.limits[key], 1)));
    break;
  case 'init_apply':
    shape(frame, [...approval, 'plan', 'startCutoffWallMs'], ['selectedIds']);
    requireFrame(isObject(frame.plan) && isInt(frame.startCutoffWallMs)
      && (frame.selectedIds === undefined || isSelection(frame.selectedIds)));
    break;
  case 'planned':
    shape(frame, [...base, 'draft']); requireFrame(isObject(frame.draft)); break;
  case 'ready': shape(frame, approval); break;
  case 'intent':
    shape(frame, [...item, 'binding', 'afterSeq']); validateBinding(frame.binding);
    requireFrame(isInt(frame.afterSeq, 1)); break;
  case 'permit':
    shape(frame, [...item, 'binding', 'intentSeq'], ['startCutoffWallMs']); validateBinding(frame.binding);
    requireFrame(isInt(frame.intentSeq, 1) && (frame.startCutoffWallMs === undefined || isInt(frame.startCutoffWallMs)));
    break;
  case 'evidence':
    validateEvidence(frame, [...item, 'event']);
    if (frame.event === 'not_sent') requireFrame(frame.permitSeq !== undefined || frame.afterSeq !== undefined);
    else requireFrame(frame.permitSeq !== undefined && (frame.event !== 'purge_absent' || frame.afterSeq !== undefined));
    break;
  case 'recorded':
    shape(frame, [...item, 'evidenceSeq']); requireFrame(isInt(frame.evidenceSeq, 1)); break;
  case 'stopped': case 'abort':
    shape(frame, [...base, 'reason']); requireFrame(oneOf(frame.reason, frame.kind === 'stopped' ? WORKER_REASONS : STOP_CODES)); break;
  case 'configured': case 'done': case 'revoke': shape(frame, base); break;
  case 'progress':
    shape(frame, [...base, 'phase'], ['index', 'count', 'total', 'attempt', 'elapsedMs']);
    requireFrame(oneOf(frame.phase, PHASES));
    for (const key of ['index', 'count', 'total', 'attempt']) {
      if (frame[key] !== undefined) requireFrame(isInt(frame[key], 0, key === 'index' ? 99 : 100));
    }
    if (frame.elapsedMs !== undefined) requireFrame(isInt(frame.elapsedMs));
    break;
  default: requireFrame(false);
  }
  requireFrame(frame.v === 1 && isRunId(frame.runId) && isInt(frame.seq, 1));
  if (Object.hasOwn(frame, 'approvalDigest')) requireFrame(isDigest(frame.approvalDigest));
  if (Object.hasOwn(frame, 'index') && frame.kind !== 'progress') requireFrame(isInt(frame.index, 0, 99) && isToken(frame.itemKey));
  return frame;
}

function encodeFrame(frame) {
  validateFrame(frame);
  const bytes = Buffer.from(`${JSON.stringify(frame)}\n`);
  requireFrame(bytes.length <= (frame.kind === 'progress' ? PROGRESS_FRAME_BYTES : CONTROL_FRAME_BYTES));
  return bytes;
}

/** Ordered reliable reader, or a separate lossy lane with bounded storage. */
function createFrameReader({ lane, onFrame, onFault }) {
  requireFrame(oneOf(lane, ['control', 'progress']));
  const progress = lane === 'progress';
  const max = progress ? PROGRESS_FRAME_BYTES : CONTROL_FRAME_BYTES;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let buffer; let used = 0; let total = 0; let lastSeq = 0; let runId; let ended = false;
  function fault() {
    ended = true; buffer = undefined;
    onFault(Object.assign(new Error('Invalid bulk worker protocol.'), { code: 'PROTOCOL_FAULT' }));
  }
  function push(chunk) {
    if (ended) return;
    try {
      requireFrame(Buffer.isBuffer(chunk));
      for (let start = 0; start < chunk.length && !ended;) {
        const nl = chunk.indexOf(10, start);
        const end = nl < 0 ? chunk.length : nl;
        const size = end - start;
        total += size + Number(nl >= 0);
        requireFrame(used + size < max && total <= (progress ? PROGRESS_TOTAL_BYTES : CONTROL_TOTAL_BYTES));
        if (nl < 0 || used) {
          buffer ??= Buffer.allocUnsafe(max - 1);
          chunk.copy(buffer, used, start, end);
          used += size;
        }
        if (nl < 0) return;
        const line = used ? buffer.subarray(0, used) : chunk.subarray(start, end);
        used = 0; start = nl + 1;
        const frame = validateFrame(JSON.parse(decoder.decode(line)));
        requireFrame((frame.kind === 'progress') === progress);
        runId ??= frame.runId;
        requireFrame(frame.runId === runId);
        if (progress && frame.seq <= lastSeq) continue;
        requireFrame(progress || frame.seq === lastSeq + 1);
        lastSeq = frame.seq;
        onFrame(frame);
      }
    } catch {
      fault();
    }
  }
  function end() {
    if (ended) return;
    if (used) fault();
    ended = true; buffer = undefined;
  }
  return { push, end };
}

module.exports = { encodeFrame, createFrameReader, requireFrame, validateBinding, validateEvidence, isRunId, isDigest, isInt,
  CONTROL_FRAME_BYTES, CONTROL_TOTAL_BYTES, ROW_EVIDENCE_BYTES, RESULT_ENVELOPE_BYTES, LIMIT_KEYS, WORKER_REASONS, STOP_CODES };
