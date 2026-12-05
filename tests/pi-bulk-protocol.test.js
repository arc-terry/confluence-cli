const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { spawn: nodeSpawn } = require('node:child_process');
const path = require('node:path');
const { normalizePlanInput, sealPlan, deriveApproval } = require('../lib/pi/bulk/contract');
const { encodeFrame, createFrameReader } = require('../lib/pi/bulk/protocol');
const { createLedger } = require('../lib/pi/bulk/ledger');
const { createBulkSupervisor } = require('../lib/pi/bulk/supervisor');

const packageRoot = path.resolve(__dirname, '..');
const projectRoot = packageRoot;
const runId = 'r'.repeat(64);
const scope = { instanceLabel: 'Tést\u202e', apiBase: 'https://offline.test', family: 'v1', deploymentKey: 'test-only', authBinding: 'a'.repeat(64), spaces: [{ key: 'ENG' }] };
const policy = { spaces: ['ENG'], limits: { maxBodyBytes: 1024, maxPropertyBytes: 1024, maxAttachmentFiles: 1, maxAttachmentFileBytes: 1024, maxAttachmentTotalBytes: 1024 } };
const page = (id, title = 'Page café') => ({ id, title, parentId: null, spaceKey: 'ENG', version: 1, type: 'page', status: 'current' });
function trash(ids = ['301', '302', '303']) {
  const plan = sealPlan({ planId: 'plan', issuedAt: 1000, normalized: { operation: 'trash', pageIds: ids }, policy,
    draft: { scope, rows: ids.map(id => ({ ...page(id), itemKey: id, childIds: [] })) } });
  return { plan, approved: deriveApproval(plan, ids) };
}
function purge(itemKey = 'snap-old') {
  const plan = sealPlan({ planId: 'purge', issuedAt: 1000, normalized: { operation: 'purge_versions', pageId: '301' }, policy,
    draft: { scope, keeper: { itemKey: 'snap-current', number: 3, page: { ...page('301'), version: 3 } },
      rows: [{ itemKey, number: 2, pageId: '301' }, { itemKey: 'snap-older', number: 1, pageId: '301' }] } });
  return { plan, approved: deriveApproval(plan) };
}
function copyRun() {
  const root = { ...page('301'), itemKey: '301', ancestorIds: [], depth: 0, childIds: ['302'], storageSha256: 'a'.repeat(64), newTitle: 'Page café (Copy)' };
  const child = { ...page('302'), parentId: '301', itemKey: '302', ancestorIds: ['301'], depth: 1, childIds: [], storageSha256: 'b'.repeat(64), newTitle: 'Page café' };
  const plan = sealPlan({ planId: 'copy', issuedAt: 1000, normalized: { operation: 'copy_tree', sourcePageId: '301', targetParentId: '400' }, policy,
    draft: { scope, destination: { ...page('400'), ancestorIds: [] }, rows: [root, child] } });
  return { plan, approved: deriveApproval(plan) };
}
const wire = (kind, seq, fields = {}) => ({ v: 1, runId, kind, seq, ...fields });
const raw = (frame) => Buffer.from(`${JSON.stringify(frame)}\n`);
const turn = () => new Promise(resolve => setImmediate(resolve));

function harness(binding = trash(), { vars = {}, beforeWrite, holdWrites = false, noCloseOnKill = false, ...options } = {}) {
  const { approved, plan } = binding;
  const child = new EventEmitter();
  const output = [];
  child.stdin = new Writable({ highWaterMark: holdWrites ? 1 : 16384, write(chunk, _, callback) {
    const frame = JSON.parse(chunk.toString());
    if (!beforeWrite || beforeWrite(frame, child) !== false) output.push(frame);
    if (!holdWrites) callback();
  } });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr, new PassThrough()];
  child.kill = jest.fn(signal => {
    if (!noCloseOnKill || signal === 'SIGKILL') setImmediate(() => {
      child.emit('exit', null, signal);
      child.emit('close', null, signal);
    });
  });
  let seq = 0;
  const push = chunk => child.stdout.write(chunk);
  const send = (kind, fields = {}) => push(raw(wire(kind, ++seq, fields)));
  const spawn = jest.fn(() => child);
  let wall = 1100; let mono = 0;
  const supervisor = createBulkSupervisor({ packageRoot, spawn, randomRunId: () => runId,
    scopeKey: '1'.repeat(64), clock: { wallMs: () => wall, monoMs: () => mono }, ...vars });
  const alert = new AbortController();
  const apply = (extra = {}) => supervisor.apply({ plan, approved, projectRoot, env: { PATH: '/test-bin', CONFLUENCE_PI_WRITES: 'true', NODE_OPTIONS: 'never-forward', EXTRA: 'never-forward' },
    signal: alert.signal, assertPermit: () => {}, startDeadlineMonoMs: 299900, ...options, ...extra });
  const hello = (role = 'apply') => send('hello', { role });
  const ready = () => send('ready', { approvalDigest: approved.approvalDigest });
  const configured = () => send('configured');
  const init = () => { hello(); configured(); ready(); };
  const item = (kind, index, fields) => send(kind, { approvalDigest: approved.approvalDigest, index, itemKey: approved.rows[index].itemKey, ...fields });
  const last = () => output.at(-1)?.seq;
  const intent = (index, fields = {}) => item('intent', index, { afterSeq: last(), binding: { pageId: approved.rows[index].id }, ...fields });
  const success = index => item('evidence', index, { event: 'settled', outcome: 'trashed', permitSeq: last(), httpStatus: 204 });
  const close = (code = 0) => { child.emit('exit', code, null); child.stdout.end(); child.emit('close', code, null); };
  const permits = () => output.filter(f => f.kind === 'permit').map(f => f.index);
  return { supervisor, apply, hello, configured, ready, init, child, intent, success, item, send, push, close, output, permits, spawn, last, alert,
    time: (w, m) => { wall = w; mono = m; } };
}
const statuses = result => result.rows.map(row => row.status);

test('reader fragments multibyte data and multiple frames, then freezes the valid prefix on invalid UTF-8', () => {
  const planned = wire('planned', 2, { draft: trash().plan.draft });
  const hello = wire('hello', 1, { role: 'plan' });
  const first = Buffer.concat([encodeFrame(hello), encodeFrame(planned)]);
  const split = first.indexOf(Buffer.from('é')) + 1;
  const frames = []; const faults = [];
  const reader = createFrameReader({ lane: 'control', onFrame: f => frames.push(f), onFault: f => faults.push(f) });
  reader.push(first.subarray(0, split));
  reader.push(Buffer.concat([first.subarray(split), Buffer.from([0xff, 10]), raw(wire('done', 3))]));
  reader.end();
  expect(frames).toEqual([hello, planned]);
  expect(faults).toHaveLength(1);
});

test.each([
  ['version', f => ({ ...f, v: 2 })], ['role', f => ({ ...f, role: 'plan' })],
  ['run', f => ({ ...f, runId: 'different' })], ['kind', f => ({ ...f, kind: 'ready' })],
])('bad hello %s cannot initialize a worker', async (_, corrupt) => {
  const h = harness(); const result = h.apply();
  h.push(raw(corrupt(wire('hello', 1, { role: 'apply' }))));
  h.close();
  expect((await result).stopCode).toBe('PROTOCOL_FAULT');
  expect(h.output.map(f => f.kind)).not.toContain('init_apply');
});

test.each([
  ['duplicate sequence', f => raw({ ...f, seq: 5 })], ['gap', f => raw({ ...f, seq: 7 })],
  ['digest', f => raw({ ...f, approvalDigest: '0'.repeat(64) })], ['index', f => raw({ ...f, index: 2 })],
  ['ack reference', f => raw({ ...f, afterSeq: 1 })], ['extra field', f => raw({ ...f, argv: ['ignore'] })],
  ['binding', f => raw({ ...f, binding: { pageId: '303' } })], ['utf8', () => Buffer.from([0xff, 10])],
  ['oversized', () => Buffer.alloc(512 * 1024 + 1, 65)],
])('protocol_rejects_bad_frames_without_losing_valid_prefix: %s', async (_, corrupt) => {
  const binding = trash(); const h = harness(binding); const result = h.apply();
  h.init(); h.intent(0); h.success(0);
  const next = wire('intent', 6, { approvalDigest: binding.approved.approvalDigest, index: 1, itemKey: '302', afterSeq: 3, binding: { pageId: '302' } });
  h.push(Buffer.concat([corrupt(next), raw(next)]));
  h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT', complete: false });
  expect(statuses(await result)).toEqual(['TRASHED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0]);
});

test.each([
  ['before intent', 0, false, ['NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']],
  ['after grant', 0, true, ['UNKNOWN', 'NOT ATTEMPTED', 'NOT ATTEMPTED']],
  ['after success before ACK delivered', 1, false, ['TRASHED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']],
  ['during second write', 1, true, ['TRASHED', 'UNKNOWN', 'NOT ATTEMPTED']],
  ['during third write', 2, true, ['TRASHED', 'TRASHED', 'UNKNOWN']],
])('permit_survives_child_death: %s', async (label, completed, grant, expected) => {
  const h = harness(trash(), { beforeWrite: frame => label.includes('ACK') && frame.kind === 'recorded' ? false : undefined });
  const result = h.apply(); h.init();
  for (let i = 0; i < completed; i++) { h.intent(i); h.success(i); }
  if (grant) h.intent(completed);
  h.close();
  expect(await result).toMatchObject({ stopCode: 'WORKER_DIED', complete: false });
  expect(statuses(await result)).toEqual(expected);
  expect(h.permits()).toHaveLength(completed + Number(grant));
  expect(h.spawn).toHaveBeenCalledTimes(1);
});

test('absent done is not a clean exit even when all evidence was recorded', async () => {
  const h = harness(trash(['301'])); const result = h.apply();
  h.init(); h.intent(0); h.success(0); h.close();
  expect(await result).toMatchObject({ stopCode: 'WORKER_DIED', complete: true, rows: [{ status: 'TRASHED' }] });
});

test('buffered final evidence after exit earns completeness but no clean done without a recorded ACK', async () => {
  const h = harness(trash(['301'])); const result = h.apply(); h.init(); h.intent(0);
  h.child.emit('exit', 0, null);
  h.success(0); h.send('done'); h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT', complete: true, rows: [{ status: 'TRASHED' }] });
  expect(h.output.map(f => f.kind)).toEqual(['init_apply', 'permit']);
});

test.each(['abort', 'exit'])('an overlapping intent during %s drain freezes the prior validated prefix', async mode => {
  const h = harness(); const result = h.apply(); h.init(); h.intent(0); h.success(0); h.intent(1);
  const permitSeq = h.last();
  if (mode === 'abort') h.alert.abort();
  else h.child.emit('exit', 0, null);
  h.intent(1, { afterSeq: 3 });
  h.item('evidence', 1, { event: 'settled', outcome: 'trashed', permitSeq });
  h.close();
  expect(await result).toMatchObject({ stopCode: mode === 'abort' ? 'ABORTED' : 'PROTOCOL_FAULT' });
  expect(statuses(await result)).toEqual(['TRASHED', 'UNKNOWN', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0, 1]);
});

test.each([
  ['bad ACK lineage', { afterSeq: 1 }],
  ['wrong binding', { binding: { pageId: '303' } }],
  ['wrong index', { index: 2 }],
])('exit-drain intent keeps checking phase, lineage and binding: %s', async (_, patch) => {
  const h = harness(); const result = h.apply(); h.init(); h.intent(0); h.success(0);
  const afterSeq = h.last();
  h.child.emit('exit', 0, null);
  h.intent(1, patch);
  h.item('evidence', 1, { event: 'not_sent', reason: 'ITEM_CHANGED', afterSeq });
  h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT' });
  expect(statuses(await result)).toEqual(['TRASHED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0]);
});

test('exit revokes even a valid next intent in the drain window', async () => {
  const h = harness(); const result = h.apply(); h.init(); h.intent(0); h.success(0);
  h.child.emit('exit', 0, null); h.intent(1); h.close();
  expect(await result).toMatchObject({ stopCode: 'WORKER_DIED' });
  expect(statuses(await result)).toEqual(['TRASHED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0]);
});

test('an intent that was valid but revoked cannot be repeated during drain', async () => {
  const h = harness(); const result = h.apply(); h.init(); h.intent(0); h.success(0);
  h.child.emit('exit', 0, null); h.intent(1); h.intent(1); h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT' });
  expect(statuses(await result)).toEqual(['TRASHED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0]);
});

test('abort_drains_after_exit_before_close and revokes next permit', async () => {
  const h = harness(); const result = h.apply();
  let resolved = false; result.then(() => { resolved = true; });
  h.init(); h.intent(0);
  const permitSeq = h.last();
  h.alert.abort(); h.child.emit('exit', 0, null);
  await turn(); expect(resolved).toBe(false);
  h.item('evidence', 0, { event: 'settled', outcome: 'trashed', permitSeq });
  h.intent(1, { afterSeq: permitSeq + 1 });
  h.close();
  expect(await result).toMatchObject({ stopCode: 'ABORTED', rows: [{ status: 'TRASHED' }, { status: 'NOT ATTEMPTED' }, { status: 'NOT ATTEMPTED' }] });
  expect(h.permits()).toEqual([0]);
  expect(h.output.some(f => f.kind === 'abort')).toBe(true);
});

test('abort does not upgrade a row with evidence arriving after the 250ms drain window', async () => {
  jest.useFakeTimers();
  try {
    const h = harness(trash(), { noCloseOnKill: true }); const result = h.apply();
    h.init(); h.intent(0); const permitSeq = h.last(); h.alert.abort();
    await jest.advanceTimersByTimeAsync(250);
    h.item('evidence', 0, { event: 'settled', outcome: 'trashed', permitSeq });
    h.close();
    expect((await result).rows[0].status).toBe('UNKNOWN');
  } finally { jest.useRealTimers(); }
});

test.each(['abort', 'exit', 'execution deadline'])('monotonic %s drain cutoff holds even when timers have not run', async mode => {
  const h = harness(); const result = h.apply(); h.init(); h.intent(0); h.success(0); h.intent(1);
  const permitSeq = h.last();
  if (mode === 'abort') h.alert.abort();
  if (mode === 'exit') h.child.emit('exit', 0, null);
  h.time(1100, mode === 'execution deadline' ? 60251 : 251);
  h.item('evidence', 1, { event: 'settled', outcome: 'trashed', permitSeq });
  h.close();
  expect(await result).toMatchObject({ stopCode: { abort: 'ABORTED', exit: 'WORKER_DIED', 'execution deadline': 'DEADLINE' }[mode] });
  expect(statuses(await result)).toEqual(['TRASHED', 'UNKNOWN', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0, 1]);
});

test.each([
  [60251, 60252, 'UNKNOWN'],
  [60100, 60250, 'UNKNOWN'],
  [60100, 60249, 'TRASHED'],
])('delayed watchdog: abort at %s and proof at %s retains original grace (%s)', async (abortAt, proofAt, status) => {
  jest.useFakeTimers();
  try {
    const h = harness(); const result = h.apply(); h.init(); h.intent(0); h.success(0); h.intent(1);
    const permitSeq = h.last();
    // Move the injected clock without running the pending watchdog callback.
    h.time(1100, abortAt); h.alert.abort();
    h.time(1100, proofAt); h.child.emit('exit', 0, null);
    h.item('evidence', 1, { event: 'settled', outcome: 'trashed', permitSeq, httpStatus: 204 });
    h.close();
    expect(await result).toMatchObject({ stopCode: 'ABORTED', rows: [{ status: 'TRASHED' }, { status }, { status: 'NOT ATTEMPTED' }] });
    expect(h.permits()).toEqual([0, 1]);
    expect(h.output.filter(f => f.kind === 'abort')).toEqual([expect.objectContaining({ reason: 'ABORTED' })]);
  } finally { jest.useRealTimers(); }
});

test('nonresponsive child is drained, terminated, killed and reaped', async () => {
  jest.useFakeTimers();
  try {
    const h = harness(trash(), { noCloseOnKill: true }); const result = h.apply(); let done = false;
    result.then(() => { done = true; });
    h.init(); h.intent(0); h.alert.abort();
    await jest.advanceTimersByTimeAsync(249);
    expect(h.child.kill).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(250);
    expect(h.child.kill.mock.calls).toEqual([['SIGTERM']]);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(2);
    expect(h.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect((await result).rows[0].status).toBe('UNKNOWN');
  } finally { jest.useRealTimers(); }
});

test.each(['death', 'early intent', 'success'])('awaits_purge_absence_before_next_grant: %s', async scenario => {
  const binding = purge(); const h = harness(binding); const result = h.apply(); h.init();
  const selector = { pageId: '301', itemKey: 'snap-old', locator: 'immutable', expectedNumber: 2 };
  h.intent(0, { binding: selector }); const permitSeq = h.last();
  h.item('evidence', 0, { event: 'purge_ack', permitSeq, httpStatus: 204 });
  expect(h.output.at(-1)).toMatchObject({ kind: 'recorded', index: 0, evidenceSeq: 5 });
  if (scenario === 'success') h.item('evidence', 0, { event: 'purge_absent', permitSeq, afterSeq: h.last() });
  if (scenario !== 'death') h.intent(1, { binding: { ...selector, itemKey: 'snap-older', expectedNumber: 1 } });
  h.close();
  expect(await result).toMatchObject({ complete: false, rows: [{ status: 'DELETED', verification: scenario === 'success' ? 'verified_absent' : 'acknowledged' },
    { status: scenario === 'success' ? 'UNKNOWN' : 'NOT ATTEMPTED' }] });
  expect(h.permits()).toEqual(scenario === 'success' ? [0, 1] : [0]);
});

test.each([false, true])('explicit not_sent settles without ambiguity (granted=%s)', async granted => {
  const h = harness(); const result = h.apply(); h.init();
  if (granted) h.intent(0);
  h.item('evidence', 0, { event: 'not_sent', reason: granted ? 'ADAPTER_REFUSED' : 'ITEM_CHANGED',
    ...(granted ? { permitSeq: h.last() } : { afterSeq: h.last() }) });
  h.send('stopped', { reason: granted ? 'ADAPTER_REFUSED' : 'ITEM_CHANGED' }); h.close();
  expect(await result).toMatchObject({ noWriteStarted: true, rows: [{ status: 'FAILED', dispatch: 'not_sent' }, { status: 'NOT ATTEMPTED' }, { status: 'NOT ATTEMPTED' }] });
});

test('done cannot fabricate statuses and global revalidation stop carries no item failure', async () => {
  const h = harness(); const first = h.apply(); h.init();
  h.send('done', { rows: [{ status: 'TRASHED' }] }); h.close();
  expect(statuses(await first)).toEqual(['NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect((await first).stopCode).toBe('PROTOCOL_FAULT');
  const global = harness(); const second = global.apply(); global.hello(); global.send('stopped', { reason: 'SCOPE_CHANGED' }); global.close();
  expect(statuses(await second)).toEqual(['NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect((await second).stopCode).toBe('SCOPE_CHANGED');
});

test('copy grants only the planned destination or previously confirmed created parent ID', async () => {
  const h = harness(copyRun()); const result = h.apply(); h.init();
  h.intent(0, { binding: { parentId: '400' } });
  h.item('evidence', 0, { event: 'settled', outcome: 'created', newId: '991', permitSeq: h.last(), httpStatus: 201 });
  h.intent(1, { binding: { parentId: '301' } }); h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT', rows: [{ status: 'CREATED', newId: '991', intendedParentId: '400' }, { status: 'NOT ATTEMPTED', intendedParentId: '991' }] });
  expect(h.permits()).toEqual([0]);
});

test('contradictory CREATED proof cannot install a parent mapping or grant a child', async () => {
  const h = harness(copyRun()); const result = h.apply(); h.init(); h.intent(0, { binding: { parentId: '400' } });
  h.item('evidence', 0, { event: 'settled', outcome: 'created', newId: '991', permitSeq: h.last(), httpStatus: 201, reason: 'UNVERIFIED' });
  h.intent(1, { binding: { parentId: '991' } }); h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT', rows: [{ status: 'UNKNOWN' }, { status: 'NOT ATTEMPTED' }] });
  expect(h.permits()).toEqual([0]);
  expect((await result).rows[0]).not.toHaveProperty('newId');
  expect((await result).rows[1]).not.toHaveProperty('intendedParentId');
});

test.each([
  ['created', 'UNVERIFIED', false], ['trashed', 'UNVERIFIED', false], ['trashed', 'STILL_CURRENT', false],
  ['current', 'UNVERIFIED', false], ['current', 'STILL_CURRENT', true], ['current', undefined, true],
  ['created', undefined, true], ['trashed', undefined, true],
  ['unknown', 'UNVERIFIED', true], ['failed', 'HTTP_REJECTED', true],
])('settled evidence reason contract: %s / %s (valid=%s)', (outcome, reason, valid) => {
  const frame = wire('evidence', 1, { approvalDigest: 'a'.repeat(64), index: 0, itemKey: '301',
    event: 'settled', outcome, permitSeq: 1, httpStatus: outcome === 'created' ? 201 : 403,
    ...(outcome === 'created' ? { newId: '991' } : {}), ...(reason === undefined ? {} : { reason }) });
  if (valid) expect(() => encodeFrame(frame)).not.toThrow();
  else expect(() => encodeFrame(frame)).toThrow('Invalid bulk worker protocol.');
});

test.each([403, undefined])('copy rejects CREATED without a positive mutation status: %s', async httpStatus => {
  const h = harness(copyRun()); const result = h.apply(); h.init(); h.intent(0, { binding: { parentId: '400' } });
  h.item('evidence', 0, { event: 'settled', outcome: 'created', newId: '991', permitSeq: h.last(), httpStatus });
  h.intent(1, { binding: { parentId: '991' } }); h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT', rows: [{ status: 'UNKNOWN' }, { status: 'NOT ATTEMPTED' }] });
  expect(h.permits()).toEqual([0]);
  expect((await result).rows[0]).not.toHaveProperty('newId');
});

test.each([
  ['trash', 404, 'failed', 'UNKNOWN', 'PROTOCOL_FAULT'],
  ['trash', 404, 'trashed', 'TRASHED', 'WORKER_DIED'],
  ['trash', 404, 'current', 'STILL CURRENT', 'WORKER_DIED'],
  ['trash', 404, 'unknown', 'UNKNOWN', 'WORKER_DIED'],
  ['purge', 404, 'failed', 'UNKNOWN', 'PROTOCOL_FAULT'],
  ['purge', 405, 'failed', 'UNKNOWN', 'PROTOCOL_FAULT'],
  ['purge', 405, 'unknown', 'UNKNOWN', 'WORKER_DIED'],
])('%s HTTP %s cannot prove refusal or absence: %s', async (op, httpStatus, outcome, status, stopCode) => {
  const h = harness(op === 'trash' ? trash() : purge()); const result = h.apply(); h.init();
  const fields = op === 'purge' ? { binding: { pageId: '301', itemKey: 'snap-old', locator: 'immutable', expectedNumber: 2 } } : {};
  h.intent(0, fields);
  h.item('evidence', 0, { event: 'settled', outcome, permitSeq: h.last(), httpStatus,
    reason: outcome === 'failed' ? 'HTTP_REJECTED' : outcome === 'unknown' ? 'UNVERIFIED' : undefined });
  h.close();
  expect(await result).toMatchObject({ stopCode, rows: [expect.objectContaining({ status }), ...Array(op === 'trash' ? 2 : 1).fill(expect.objectContaining({ status: 'NOT ATTEMPTED' }))] });
  expect(h.permits()).toEqual([0]);
});

test('an already backpressured stdin cannot cause a new write-ahead grant', async () => {
  const h = harness(trash(), { holdWrites: true }); const result = h.apply();
  h.init(); h.intent(0); h.close();
  expect(await result).toMatchObject({ stopCode: 'WORKER_DIED', noWriteStarted: true });
  expect(h.permits()).toEqual([]);
});

test('private monotonic cutoff can expire in startup and is never serialized', async () => {
  const h = harness(); const result = h.apply({ startDeadlineMonoMs: 50 });
  h.hello();
  expect(h.output[0]).toMatchObject({ kind: 'init_apply', startCutoffWallMs: 1150, selectedIds: ['301', '302', '303'] });
  expect(h.output[0]).not.toHaveProperty('approved');
  expect(h.output[0]).not.toHaveProperty('startDeadlineMonoMs');
  h.configured(); h.time(1101, 50); h.ready(); h.intent(0); h.close();
  expect(await result).toMatchObject({ stopCode: 'PLAN_EXPIRED', noWriteStarted: true });
  expect(h.permits()).toEqual([]);
});

test('init and first permit carry the original 120s prestart ceiling under divergent clocks', async () => {
  const h = harness(); const result = h.apply(); h.hello(); h.configured();
  h.time(1200, 119998); h.ready();
  h.time(1200, 119999); h.intent(0); h.close();
  expect(h.output.map(f => [f.kind, f.startCutoffWallMs])).toEqual([['init_apply', 121100], ['permit', 1201]]);
  expect(await result).toMatchObject({ stopCode: 'WORKER_DIED', rows: [expect.objectContaining({ status: 'UNKNOWN' }),
    expect.objectContaining({ status: 'NOT ATTEMPTED' }), expect.objectContaining({ status: 'NOT ATTEMPTED' })] });
});

test('an observed clock rollback behind plan issuance rejects apply before spawn', async () => {
  const h = harness(); h.time(999, 0);
  const result = h.apply();
  if (h.spawn.mock.calls.length) h.close();
  expect(await result).toMatchObject({ stopCode: 'CLOCK_ROLLBACK', noWriteStarted: true });
  expect(h.spawn).not.toHaveBeenCalled();
});

test.each(['wall', 'mono'])('private after-dialog %s floor detects rollback before spawn or first permit', async clockKind => {
  const h = harness(); h.time(clockKind === 'wall' ? 1999 : 2000, clockKind === 'mono' ? 99 : 100);
  const result = h.apply({ startClockFloor: { wallMs: 2000, monoMs: 100 } });
  if (h.spawn.mock.calls.length) h.close();
  expect(await result).toMatchObject({ stopCode: 'CLOCK_ROLLBACK', noWriteStarted: true });
  expect(h.spawn).not.toHaveBeenCalled(); expect(h.permits()).toEqual([]);
});

test.each([null, {}, { wallMs: 1100, monoMs: -1 }, { wallMs: 1100.5, monoMs: 0 },
  { wallMs: 1100, monoMs: NaN }, { wallMs: 1100, monoMs: 0, extra: true }])('invalid private clock floor rejects before work: %p', async startClockFloor => {
  const h = harness(); const result = h.apply({ startClockFloor });
  if (h.spawn.mock.calls.length) h.close();
  await expect(result).rejects.toMatchObject({ code: 'PROTOCOL_FAULT' });
  expect(h.spawn).not.toHaveBeenCalled();
});

test('private clock floor rejects accessors without invoking them', async () => {
  let accessed = false;
  const startClockFloor = Object.defineProperty({ monoMs: 0 }, 'wallMs', { enumerable: true, get() { accessed = true; throw new Error('must not evaluate'); } });
  const h = harness(); const result = h.apply({ startClockFloor });
  if (h.spawn.mock.calls.length) h.close();
  await expect(result).rejects.toMatchObject({ code: 'PROTOCOL_FAULT' });
  expect(accessed).toBe(false); expect(h.spawn).not.toHaveBeenCalled();
});

test('private floor never crosses IPC and preview expiry is not checked after first grant', async () => {
  const h = harness(); h.time(2000, 100);
  const result = h.apply({ startClockFloor: { wallMs: 1900, monoMs: 90 } });
  h.init(); h.intent(0); h.success(0); h.time(301000, 500); h.intent(1); h.success(1); h.close();
  expect(statuses(await result)).toEqual(['TRASHED', 'TRASHED', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0, 1]);
  expect(JSON.stringify(h.output)).not.toMatch(/startClockFloor|observedAt|monoMs|wallMs/);
});

test('a thenable policy gate cannot be mistaken for a synchronous approval', async () => {
  let checks = 0;
  const h = harness(); const result = h.apply({ assertPermit: () => ++checks === 1 ? undefined : Promise.resolve() });
  h.init(); h.intent(0); h.close();
  expect(await result).toMatchObject({ stopCode: 'PERMIT_DENIED', noWriteStarted: true });
  expect(h.permits()).toEqual([]);
});

test('first cutoff is not reapplied after dispatch; revoked policy still blocks later permits', async () => {
  let permitted = true;
  const h = harness(); const result = h.apply({ assertPermit: () => { if (!permitted) throw new Error('private details'); } });
  h.init(); h.intent(0); h.success(0);
  h.time(301000, 500); h.intent(1); h.success(1);
  permitted = false;
  h.intent(2); h.close();
  expect(await result).toMatchObject({ stopCode: 'PERMIT_DENIED' });
  expect(statuses(await result)).toEqual(['TRASHED', 'TRASHED', 'NOT ATTEMPTED']);
  expect(h.permits()).toEqual([0, 1]);
  expect(h.spawn.mock.calls[0]).toEqual([process.execPath, [path.join(packageRoot, 'lib/pi/bulk/apply-worker.js')],
    { cwd: projectRoot, shell: false, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: { PATH: '/test-bin', CONFLUENCE_PI_WRITES: 'true', PI_BULK_SCOPE_KEY: '1'.repeat(64), PI_BULK_RUN_ID: runId, PI_BULK_ROLE: 'apply' } }]);
});

test('planner returns checked draft only after terminal close; no planner-minted approval', async () => {
  const h = harness(); const draft = trash().plan.draft;
  const result = h.supervisor.plan({ normalized: { operation: 'trash', pageIds: ['301', '302', '303'] }, policy, projectRoot, env: {} });
  h.hello('plan'); h.configured(); h.send('planned', { draft }); h.send('done'); h.close();
  await expect(result).resolves.toEqual(draft);
  expect(h.spawn.mock.calls[0][1]).toEqual([path.join(packageRoot, 'lib/pi/bulk/plan-worker.js')]);
  expect(h.output[0]).toMatchObject({ kind: 'init_plan', normalized: normalizePlanInput({ operation: 'trash', pageIds: ['301', '302', '303'] }) });
});

test('planner cannot mint a draft before receiving init_plan, even with buffered stdout after exit', async () => {
  const h = harness(); const draft = trash().plan.draft;
  const result = h.supervisor.plan({ normalized: { operation: 'trash', pageIds: ['301', '302', '303'] }, policy, projectRoot, env: {} });
  const rejection = expect(result).rejects.toMatchObject({ code: 'PROTOCOL_FAULT' });
  h.child.emit('exit', 0, null);
  h.hello('plan'); h.configured(); h.send('planned', { draft }); h.send('done'); h.close();
  await rejection;
});

test('ready cannot bypass the reliable configured phase', async () => {
  const h = harness(); const result = h.apply(); h.hello(); h.ready(); h.intent(0); h.close();
  expect(await result).toMatchObject({ stopCode: 'PROTOCOL_FAULT', noWriteStarted: true });
  expect(h.permits()).toEqual([]);
});

test.each(['hello', 'config', 'revalidation', 'checking', 'verifying'])('host watchdog settles a stalled %s phase using monotonic time', async phase => {
  jest.useFakeTimers();
  try {
    const h = harness(); const result = h.apply();
    if (phase !== 'hello') h.hello();
    if (['revalidation', 'checking', 'verifying'].includes(phase)) h.configured();
    if (['checking', 'verifying'].includes(phase)) h.ready();
    if (phase === 'verifying') h.intent(0);
    h.time(1100, { hello: 10000, config: 10000, revalidation: 120000, checking: 30000, verifying: 60000 }[phase]);
    await jest.advanceTimersByTimeAsync(250);
    expect(h.output.at(-1)).toMatchObject({ kind: 'abort', reason: 'DEADLINE' });
    h.close();
    expect(await result).toMatchObject({ stopCode: 'DEADLINE', noWriteStarted: phase !== 'verifying' });
  } finally { jest.useRealTimers(); }
});

test('a timely buffered planning result and done need no parent recorded ACK', async () => {
  const h = harness(); const draft = trash().plan.draft;
  const result = h.supervisor.plan({ normalized: { operation: 'trash', pageIds: ['301', '302', '303'] }, policy, projectRoot, env: {} });
  h.hello('plan'); h.configured(); h.child.emit('exit', 0, null);
  h.send('planned', { draft }); h.send('done'); h.close();
  await expect(result).resolves.toEqual(draft);
  expect(h.output.map(f => f.kind)).toEqual(['init_plan']);
});

test.each(['startup', 'prestart'])('buffered planning frames cannot beat actual %s expiry after exit', async boundary => {
  const h = harness(); const draft = trash().plan.draft;
  const result = h.supervisor.plan({ normalized: { operation: 'trash', pageIds: ['301', '302', '303'] }, policy, projectRoot, env: {} });
  const rejection = expect(result).rejects.toMatchObject({ code: 'DEADLINE' });
  h.hello('plan');
  if (boundary === 'prestart') h.configured();
  const due = boundary === 'startup' ? 10000 : 120000;
  h.time(1100, due - 1);
  h.child.emit('exit', 0, null);
  h.time(1100, due);
  if (boundary === 'startup') h.configured();
  h.send('planned', { draft }); h.send('done'); h.close();
  await rejection;
});

test('control total budget rejects a fifth large frame while preserving validated frames', () => {
  const frames = []; const faults = [];
  const reader = createFrameReader({ lane: 'control', onFrame: f => frames.push(f), onFault: f => faults.push(f) });
  for (let i = 1; i <= 5; i++) reader.push(raw(wire('planned', i, { draft: { scope, rows: [{ title: 'x'.repeat(500 * 1024) }] } })));
  expect(frames).toHaveLength(4);
  expect(faults).toHaveLength(1);
});

test('sealed near-limit plan fits init_apply with max metadata and result retains full escaped labels', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => String(i + 101).padEnd(32, '0'));
  const base = trash(ids).plan;
  const spaces = Array.from({ length: 8000 }, (_, i) => `S${i.toString(36)}`.padEnd(64, '_'));
  // A long configured allowlist fills the plan independently of terminal row budget.
  const input = { planId: 'x'.repeat(1024), issuedAt: Number.MAX_SAFE_INTEGER - 300000, normalized: base.normalized,
    draft: { scope, rows: base.draft.rows.map(r => ({ ...r, title: '\\"'.repeat(512) })) }, policy };
  const measure = n => ({ ...input, policy: { ...policy, spaces: ['ENG', ...spaces.slice(0, n)] } });
  const estimate = Buffer.byteLength(JSON.stringify(sealPlan(measure(0))));
  const count = Math.floor((512 * 1024 - 2048 - estimate) / 67);
  const plan = sealPlan(measure(count)); const approved = deriveApproval(plan, ids);
  expect(Buffer.byteLength(JSON.stringify(plan))).toBeGreaterThan(512 * 1024 - 2200);
  const frame = wire('init_apply', 1, { plan, selectedIds: ids, approvalDigest: approved.approvalDigest, startCutoffWallMs: plan.issuedAt + 120000 });
  expect(encodeFrame(frame).length).toBeLessThanOrEqual(512 * 1024);
  const h = harness({ plan, approved }); h.time(plan.issuedAt, 0);
  const settled = h.apply({ startDeadlineMonoMs: 300000 }); h.hello(); h.close();
  expect(h.output).toEqual([frame]);
  expect(await settled).toMatchObject({ stopCode: 'WORKER_DIED' });
  const result = createLedger(plan, approved).finish('ABORTED', 100);
  expect(result.rows.map(row => row.title)).toEqual(Array(20).fill(input.draft.rows[0].title));
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
  expect(() => encodeFrame({ ...frame, runId: 'r'.repeat(65) })).toThrow();
});

test('ledger returns every maximum escaped copy label near the reserved result boundary', () => {
  const title = '\\"'.repeat(512);
  const children = Array.from({ length: 70 }, (_, i) => String(310 + i));
  const makeDraft = count => ({ scope, destination: { ...page('400'), ancestorIds: [] }, rows: [
    { ...page('301', title), itemKey: '301', childIds: children.slice(0, count), ancestorIds: [], depth: 0, newTitle: title, storageSha256: 'a'.repeat(64) },
    ...children.slice(0, count).map(id => ({ ...page(id, title), parentId: '301', itemKey: id, childIds: [], ancestorIds: ['301'], depth: 1, newTitle: title, storageSha256: 'a'.repeat(64) })),
  ] });
  const normalized = { operation: 'copy_tree', sourcePageId: '301', targetParentId: '400', copySuffix: '' };
  const seal = draft => sealPlan({ planId: '"'.repeat(1024), issuedAt: 1000, normalized, draft, policy });
  const cost = draft => Buffer.byteLength(JSON.stringify(draft)) + draft.rows.length * 4096 + 8192;
  const count = children.findIndex((_, i) => cost(makeDraft(i)) > 512 * 1024) - 1;
  const draft = makeDraft(count);
  expect(cost(draft)).toBeGreaterThan(512 * 1024 - 9000);
  expect(() => seal(makeDraft(count + 1))).toThrow('Bulk result budget exceeded.');
  const plan = seal(draft); const approved = deriveApproval(plan); const ledger = createLedger(plan, approved);
  for (const [index, row] of approved.rows.entries()) {
    const binding = { approvalDigest: approved.approvalDigest, index, itemKey: row.itemKey };
    ledger.grant({ ...binding, binding: { parentId: index === 0 ? '400' : '999' } });
    ledger.record({ ...binding, event: 'settled', outcome: 'created', newId: String(999 + index), httpStatus: 201 });
  }
  const result = ledger.finish('DONE', 100);
  expect(result.complete).toBe(true);
  expect(result.rows.map(row => [row.title, row.newTitle, row.newId])).toEqual(draft.rows.map((_, index) => [title, title, String(999 + index)]));
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
});

test('purge result preserves exact stable key and safe selector/keeper evidence without exposing scope internals', () => {
  const key = '\\"'.repeat(128); const { plan, approved } = purge(key);
  const ledger = createLedger(plan, approved);
  ledger.grant({ approvalDigest: approved.approvalDigest, index: 0, itemKey: key,
    binding: { pageId: '301', itemKey: key, locator: 'conditional', expectedNumber: 2, precondition: '\\"'.repeat(128) } });
  ledger.record({ approvalDigest: approved.approvalDigest, index: 0, itemKey: key, event: 'purge_ack', httpStatus: 204 });
  const result = ledger.finish('WORKER_DIED', 100);
  expect(result.rows[0]).toMatchObject({ itemKey: key, number: 2, label: 'v2', status: 'DELETED', verification: 'acknowledged', selector: { itemKey: key, locator: 'conditional', expectedNumber: 2 } });
  expect(result.scope).toEqual({ instanceLabel: 'Tést', spaces: [{ key: 'ENG' }] });
  expect(result.keeper).toMatchObject({ pageId: '301', number: 3, label: 'v3' });
  expect(JSON.stringify(result)).not.toContain('precondition');
  expect(result.recovery).toMatch(/keeper/i);
});

test('progress keeps only the latest sample, then heartbeats without output, even when callbacks reject', async () => {
  jest.useFakeTimers();
  try {
    const updates = [];
    const h = harness(trash(['301']), { onProgress: update => { updates.push(update); return Promise.reject(new Error('UI unavailable')); } });
    const result = h.apply(); h.init();
    for (let i = 1; i <= 30; i++) h.child.stdio[3].write(raw(wire('progress', i, { phase: 'checking', index: 0, attempt: i })));
    h.child.stdio[3].write(raw(wire('progress', 29, { phase: 'checking', index: 0, attempt: 99 })));
    await jest.advanceTimersByTimeAsync(249); expect(updates).toEqual([]);
    await jest.advanceTimersByTimeAsync(1); expect(updates).toMatchObject([{ phase: 'checking', attempt: 30, final: false }]);
    h.intent(0); h.time(1300, 500);
    await jest.advanceTimersByTimeAsync(250);
    expect(updates[1]).toMatchObject({ phase: 'verifying', elapsedMs: 500, final: false });
    h.success(0); h.send('done'); h.close();
    expect(await result).toMatchObject({ stopCode: 'DONE', complete: true });
    expect(updates.slice(2)).toMatchObject([{ phase: 'finished', count: 1, final: true }]);
  } finally { jest.useRealTimers(); }
});

test.each([
  ['noise', 'TRASHED', 'DONE'], ['mid-evidence', 'UNKNOWN', 'PROTOCOL_FAULT'], ['before-intent', 'NOT ATTEMPTED', 'WORKER_DIED'],
  ['after-permit', 'UNKNOWN', 'WORKER_DIED'], ['after-evidence', 'TRASHED', 'WORKER_DIED'],
])('fixed process boundary: %s; no stderr or progress can overwrite the ledger', async (scenario, status, stopCode) => {
  const binding = trash(['301']); const updates = [];
  const supervisor = createBulkSupervisor({ packageRoot, randomRunId: () => runId, scopeKey: '1'.repeat(64),
    clock: { wallMs: () => 1100, monoMs: () => performance.now() },
    spawn: (node, _, options) => nodeSpawn(node, [path.join(__dirname, 'fixtures/pi-bulk-scripted-child.cjs'), scenario], options) });
  const start = performance.now();
  const result = await supervisor.apply({ ...binding, projectRoot, env: {}, startDeadlineMonoMs: start + 10000, assertPermit: () => {},
    onProgress: update => { updates.push(update); throw new Error('renderer failed'); } });
  expect(result.rows[0].status).toBe(status);
  expect(result.stopCode).toBe(stopCode);
  expect(updates.at(-1)).toMatchObject({ final: true });
  expect(updates.filter(u => !u.final).length).toBeLessThanOrEqual(1 + Math.floor((performance.now() - start) / 250));
  expect(JSON.stringify([result, updates])).not.toMatch(/fake-secret-marker|truncated/);
});
