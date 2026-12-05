const { stableFingerprint } = require('./preflight');
const { MAX_TRASH_PAGES, trashInspectDiagnostic, validTrashChildIds, validHttpStatus } = require('./trash-target');
const { assertAllowedSpaces, assertWriteEnabled } = require('./write-authorization');

const PAGE_ID_PATTERN = '^[1-9][0-9]*$';
const canonicalId = new RegExp(PAGE_ID_PATTERN);
const spaceKey = /^[A-Za-z0-9_~.@-]{1,64}$/;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function validId(id) { return typeof id === 'string' && canonicalId.test(id); }

function validateTrashIds(input) {
  const ids = input?.pageIds;
  if (Object.keys(input || {}).length !== 1 || !Array.isArray(ids) || ids.length === 0 || ids.length > MAX_TRASH_PAGES
    || !Array.from(ids).every(validId) || new Set(ids).size !== ids.length) {
    fail('INVALID_TRASH_INPUT', `Provide 1–${MAX_TRASH_PAGES} unique canonical numeric page IDs.`);
  }
  return ids;
}

function previewDiagnostic(error) {
  if (error?.code !== 'CLI_FAILED' || typeof error.stderr !== 'string') return null;
  try {
    const diagnostic = JSON.parse(error.stderr);
    return trashInspectDiagnostic(diagnostic?.code, diagnostic?.status);
  } catch {
    return null;
  }
}

async function inspectTrashBatch(ids, run, spaces) {
  const rows = [];
  for (const id of ids) {
    let response;
    try {
      response = await run('confluence_trash_page_inspect', { pageId: id });
    } catch (error) {
      const diagnostic = previewDiagnostic(error);
      const reason = diagnostic?.message ?? 'could not verify a current Data Center page';
      const status = diagnostic?.status ? ` (HTTP ${diagnostic.status})` : '';
      fail('TRASH_TARGET_UNVERIFIED', `Page ${id}: ${reason}${status}. No changes made.`);
    }
    const row = response.json;
    if (response.truncated || row?.id !== id || typeof row.title !== 'string' || !row.title.trim()
      || typeof row.spaceKey !== 'string' || !spaceKey.test(row.spaceKey)
      || (row.parentId !== null && !validId(row.parentId)) || row.parentId === id
      || !Number.isSafeInteger(row.version) || row.version < 1
      || typeof row.instance !== 'string' || !/^[a-f0-9]{64}$/.test(row.instance)
      || typeof row.apiBase !== 'string' || !/^[a-f0-9]{64}$/.test(row.apiBase)
      || typeof row.expected !== 'string' || !/^[a-f0-9]{64}$/.test(row.expected)
      || (row.dataCenterVersion !== undefined && row.dataCenterVersion !== '7.13.8')
      || !validTrashChildIds(id, row.childIds)) {
      fail('TRASH_TARGET_UNVERIFIED', `Page ${id}: invalid page inspector output. No changes made.`);
    }
    assertAllowedSpaces([row], spaces);
    if (rows.length && (rows[0].spaceKey !== row.spaceKey || rows[0].instance !== row.instance || rows[0].apiBase !== row.apiBase)) {
      fail('MIXED_TARGET_SCOPE', 'Choose pages in one allowed space on one Confluence instance.');
    }
    rows.push({ id, title: row.title, spaceKey: row.spaceKey, parentId: row.parentId, version: row.version,
      instance: row.instance, apiBase: row.apiBase, expected: row.expected, childIds: [...row.childIds].sort(), dataCenterVersion: row.dataCenterVersion });
  }
  orderTrashRows(rows, false);
  return rows;
}

function orderTrashRows(rows, requireComplete) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const visiting = new Set();
  const visited = new Set();
  const claimedChildren = new Set();
  const ordered = [];
  const invalidTree = () => fail('TRASH_TARGET_UNVERIFIED', 'Candidate pages report an inconsistent or cyclic tree.');

  function visit(row) {
    if (visited.has(row.id)) return;
    if (visiting.has(row.id)) invalidTree();
    visiting.add(row.id);
    const parent = byId.get(row.parentId);
    if (parent && !parent.childIds.includes(row.id)) invalidTree();
    for (const id of row.childIds) {
      if (claimedChildren.has(id)) invalidTree();
      claimedChildren.add(id);
      const child = byId.get(id);
      if (child && child.parentId !== row.id) invalidTree();
      if (!child && requireComplete) {
        fail('TRASH_DEPENDENCY_MISSING', `Cannot review: selected parent ${row.id} still has an unselected child (${id}). Select it, include it in a new preview, or uncheck the parent.`);
      }
    }
    // Retain candidate order among siblings rather than sorting by ID.
    for (const child of rows) if (child.parentId === row.id) visit(child);
    visiting.delete(row.id);
    visited.add(row.id);
    ordered.push(row);
  }

  rows.forEach(visit);
  return ordered;
}

function describeTrashPlan(candidates, ids) {
  const selected = new Set(ids);
  const chosen = candidates.filter(row => selected.has(row.id));
  if (!chosen.length || chosen.length !== ids.length || chosen.some((row, i) => row.id !== ids[i])) {
    fail('INVALID_TRASH_SELECTION', 'Selection does not match the candidate preview.');
  }
  const rows = orderTrashRows(chosen, true);
  const fingerprint = stableFingerprint(rows);
  return { rows, fingerprint, phrase: `TRASH ${rows.length} PAGES IN ${rows[0].spaceKey} ${fingerprint.slice(0, 8).toUpperCase()}` };
}

const outcomeReasons = Object.freeze({
  TARGET_CHANGED: 'final target or leaf check did not pass',
  HTTP_ERROR: 'Confluence returned an error',
  HTTP_TIMEOUT: 'HTTP request timed out',
  TRANSPORT_ERROR: 'HTTP transport failed',
  CLI_DEADLINE: 'CLI deadline reached',
  CLI_ABORTED: 'CLI aborted after it started',
  CLI_OUTPUT_TRUNCATED: 'CLI output was truncated',
  CLI_FAILED: 'CLI exited without a usable result',
  CLI_SPAWN_FAILED: 'CLI could not start',
  INVALID_CLI_RESULT: 'invalid or mismatched CLI result',
  UNCONFIRMED_RESULT: 'trash request outcome is unclear',
  STATUS_SCOPE_INVALID: 'invalid scope for verification',
  STATUS_INSTANCE_UNVERIFIED: 'could not verify the approved instance',
  STATUS_HTTP_ERROR: 'could not verify page state',
  STATUS_INVALID_RESPONSE: 'status response did not verify the exact page',
  STATUS_TIMEOUT: 'status request timed out',
  STATUS_TRANSPORT: 'status request transport failed',
  VERIFICATION_DEADLINE: 'verification window ended',
  VERIFICATION_CANCELLED: 'verification was cancelled',
  VERIFICATION_NOT_CONFIRMED: 'page state could not be confirmed',
  STILL_CURRENT: 'the last verified state was current',
});
const adapterReasons = ['TARGET_CHANGED', 'HTTP_ERROR', 'HTTP_TIMEOUT', 'TRANSPORT_ERROR'];
const unknownRunnerReasons = ['CLI_DEADLINE', 'CLI_ABORTED', 'CLI_OUTPUT_TRUNCATED'];
const readReasons = ['STATUS_SCOPE_INVALID', 'STATUS_INSTANCE_UNVERIFIED', 'STATUS_HTTP_ERROR', 'STATUS_INVALID_RESPONSE', 'STATUS_TIMEOUT', 'STATUS_TRANSPORT'];
const VERIFY_ATTEMPTS = 10;
const VERIFY_WINDOW_MS = 30_000;
const VERIFY_INTERVAL_MS = 3_000;

function formatElapsed(ms) { return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`; }

function formatTrashRow({ id, status, elapsedMs, reason, httpStatus, dispatchReason, verificationHttpStatus }) {
  return [
    `${id}: ${status}`,
    elapsedMs === undefined ? null : `${formatElapsed(elapsedMs)} elapsed`,
    reason ? `${outcomeReasons[reason]}${verificationHttpStatus === undefined ? '' : ` (verification HTTP ${verificationHttpStatus})`}` : null,
    httpStatus === undefined ? null : `DELETE HTTP ${httpStatus}`,
    dispatchReason ? `DELETE: ${outcomeReasons[dispatchReason]}` : null,
  ].filter(Boolean).join(' · ');
}

function waitForCheck(ms, signal) {
  if (ms <= 0 || signal?.aborted) return;
  return new Promise(resolve => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
}

async function verifyTrashPage(row, run, signal, progress) {
  const start = performance.now();
  const deadline = start + VERIFY_WINDOW_MS;
  const unverified = (reason) => ({ state: 'unverified', reason });
  let last = unverified('VERIFICATION_DEADLINE');
  for (let i = 0; i < VERIFY_ATTEMPTS; i++) {
    if (signal?.aborted) return unverified('VERIFICATION_CANCELLED');
    if (performance.now() >= deadline) return unverified('VERIFICATION_DEADLINE');
    progress(`Checking page ${row.id} · Verification ${i + 1}/${VERIFY_ATTEMPTS} · ${formatElapsed(Math.round(performance.now() - start))} of ${formatElapsed(VERIFY_WINDOW_MS)}`);
    if (signal?.aborted) return unverified('VERIFICATION_CANCELLED');
    const checkStart = performance.now();
    const timeoutMs = Math.floor(deadline - checkStart);
    if (timeoutMs <= 0) return unverified('VERIFICATION_DEADLINE');
    last = unverified('VERIFICATION_NOT_CONFIRMED');
    try {
      const answer = await run('confluence_trash_page_status', { pageId: row.id, instance: row.instance, apiBase: row.apiBase, spaceKey: row.spaceKey }, { timeoutMs });
      const data = answer?.json;
      if (!answer?.truncated && data?.id === row.id && ['trashed', 'current', 'unverified'].includes(data.state)) {
        if (data.state === 'unverified') {
          last.reason = readReasons.includes(data.reason) ? data.reason : last.reason;
          if (readReasons.includes(data.reason) && validHttpStatus(data.httpStatus)) last.httpStatus = data.httpStatus;
        } else last = { state: data.state };
      }
    } catch (error) {
      if (error?.code === 'TIMEOUT') last.reason = 'STATUS_TIMEOUT';
    }
    if (signal?.aborted) return unverified('VERIFICATION_CANCELLED');
    if (performance.now() >= deadline) return unverified('VERIFICATION_DEADLINE');
    if (last.state === 'trashed' || [401, 403].includes(last.httpStatus)
      || ['STATUS_SCOPE_INVALID', 'STATUS_INSTANCE_UNVERIFIED'].includes(last.reason)) return last;
    if (i + 1 < VERIFY_ATTEMPTS) await waitForCheck(Math.ceil(Math.min(deadline, checkStart + VERIFY_INTERVAL_MS) - performance.now()), signal);
  }
  return last;
}

async function executeTrashBatch({ plan, run, env, signal, now, expiresAt, pageTimeoutMs, progress }) {
  const results = plan.rows.map(({ id }) => ({ id, status: 'not attempted' }));
  const stop = (code, message) => ({ results, code, message });

  function report(message, inFlight = false) {
    if (!progress) return;
    const confirmed = results.filter(row => row.status === 'trashed').map(row => row.id);
    const notStarted = results.filter(row => row.status === 'not attempted').length - Number(inFlight);
    try {
      progress(`${confirmed.length}/${results.length} confirmed trashed${confirmed.length ? ` · IDs: ${confirmed.join(', ')}` : ''}\n${message}\n${notStarted} not started`);
    } catch {
      // A progress renderer must not interrupt execution or hide the ledger.
    }
  }

  async function trackedRun(operation, input, result) {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const limit = result && pageTimeoutMs ? ` · ${formatElapsed(pageTimeoutMs)} CLI limit` : '';
    const label = result ? 'Checking and trashing page' : 'Rechecking approved page';
    const tick = () => report(`${label} ${input.pageId} · ${formatElapsed(elapsed())} elapsed${limit}`, Boolean(result));
    tick();
    if (signal?.aborted) fail('ABORTED', 'Cancelled before the next command.');
    const timer = progress ? setInterval(tick, 2000) : undefined;
    try {
      return await run(operation, input);
    } finally {
      clearInterval(timer);
      if (result) result.elapsedMs = elapsed();
    }
  }
  if (signal?.aborted) return stop('CANCELLED', 'Cancelled before any page write.');
  if (now() >= expiresAt) return stop('EXPIRED_APPROVAL', 'Preview expired before execution. Create a new preview.');
  let fresh;
  try {
    fresh = await inspectTrashBatch(plan.rows.map(row => row.id), trackedRun, assertWriteEnabled(env).spaces);
  } catch {
    if (signal?.aborted) return stop('CANCELLED', 'Cancelled before any page write.');
    return stop('STALE_PREFLIGHT', 'Could not revalidate the approved targets or write settings. Create a new preview.');
  }
  if (stableFingerprint(fresh) !== plan.fingerprint) return stop('STALE_PREFLIGHT', 'Approved targets changed. Create a new preview.');
  if (now() >= expiresAt) return stop('EXPIRED_APPROVAL', 'Preview expired before execution. Create a new preview.');

  for (const [i, row] of fresh.entries()) {
    if (signal?.aborted) return stop('CANCELLED', 'Cancelled before the next page write.');
    try {
      assertAllowedSpaces([row], assertWriteEnabled(env).spaces);
    } catch {
      return stop('WRITE_DISABLED', 'Write settings changed. No further pages were attempted.');
    }
    const result = results[i];
    const attemptStart = performance.now();
    let dispatch = 'unknown';
    let reason = 'INVALID_CLI_RESULT';
    try {
      const response = await trackedRun('confluence_trash_page_execute', { pageId: row.id, expected: row.expected }, result);
      if (response?.truncated) reason = 'CLI_OUTPUT_TRUNCATED';
      else if (response?.json?.id === row.id && ['sent', 'unknown', 'not_sent'].includes(response.json.dispatch)) {
        dispatch = response.json.dispatch;
        reason = adapterReasons.includes(response.json.reason) ? response.json.reason
          : dispatch === 'sent' ? undefined : 'UNCONFIRMED_RESULT';
        if (dispatch === 'sent' && validHttpStatus(response.json.httpStatus)) result.httpStatus = response.json.httpStatus;
      }
    } catch (error) {
      if (error?.code === 'ABORTED') {
        delete result.elapsedMs;
        return stop('CANCELLED', 'Cancelled before the next page write.');
      }
      if (error?.code === 'SPAWN_FAILED') {
        dispatch = 'not_sent';
        reason = 'CLI_SPAWN_FAILED';
      } else if (error?.code === 'UNKNOWN_RESULT' && unknownRunnerReasons.includes(error.reason)) {
        reason = error.reason;
      } else {
        reason = error?.code === 'INVALID_JSON' ? 'INVALID_CLI_RESULT'
          : error?.code === 'CLI_FAILED' ? 'CLI_FAILED' : 'UNCONFIRMED_RESULT';
      }
    }
    if (dispatch === 'not_sent') {
      result.status = 'failed';
      result.reason = reason;
      return stop('TRASH_FAILED', `No trash request was sent for page ${row.id}. No further pages were attempted.`);
    }
    if (reason) result.dispatchReason = reason;
    const verified = await verifyTrashPage(row, run, signal, message => report(message, true));
    result.elapsedMs = Math.round(performance.now() - attemptStart);
    if (verified.state === 'current') {
      result.status = 'still current';
      result.reason = 'STILL_CURRENT';
      return stop('STILL_CURRENT', `Page ${row.id} was still current on the last check. No further pages were attempted. No automatic retry.`);
    }
    if (verified.state !== 'trashed') {
      result.status = 'unknown';
      result.reason = verified.reason;
      if (verified.httpStatus !== undefined) result.verificationHttpStatus = verified.httpStatus;
      return stop('UNKNOWN_RESULT', `Verify page ${row.id} by exact ID or title in Space tools → Content Tools → Trash, or ask a space admin to check. A 404 alone does not confirm trash. Verify before creating a new preview. No automatic retry.`);
    }
    result.status = 'trashed';
    report(`Confirmed page ${row.id} · ${formatElapsed(result.elapsedMs)} elapsed`);
  }
  return { results };
}

module.exports = { MAX_TRASH_PAGES, PAGE_ID_PATTERN, validateTrashIds, inspectTrashBatch, describeTrashPlan, executeTrashBatch, formatTrashRow };
