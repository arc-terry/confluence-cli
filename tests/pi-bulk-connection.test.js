const { PassThrough } = require('node:stream');
const { Agent } = require('node:https');
const ConfluenceClient = require('../lib/confluence-client');
const { openConnection, startWindow } = require('../lib/pi/bulk/connection');
const { DEFAULT_LIMITS } = require('../lib/pi/write-authorization');
const { stableFingerprint } = require('../lib/pi/preflight');
const env = { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG' };
const policy = { spaces: ['ENG'], limits: DEFAULT_LIMITS };
const key = 'f'.repeat(64);
function setup({ profile = 'a', token = 'synthetic-marker', cert = 'a', role = 'apply', status = 204, pin, reply } = {}) {
  let wall = 100; let mono = 0; const clock = { monoMs: () => mono, wallMs: () => wall };
  const window = startWindow(clock, { issuedAt: 99, expiresAt: 200, startCutoffWallMs: 180 });
  let client; const ac = new AbortController();
  const adapter = jest.fn(async config => {
    if (reply) return reply(config, value => { mono = value; });
    const response = { config, status, data: null, headers: {} };
    if (status >= 300) throw Object.assign(new Error('fixture error'), { config, response });
    return response;
  });
  const promise = openConnection({ role, env, policy, clock, window, scopeKey: key, signal: ac.signal,
    loadConnection: () => ({ profileName: profile, readOnly: false, config: { domain: 'wiki.test', authType: 'bearer', token, batchTrashDataCenter: pin } }),
    createClient: conf => { client = new ConfluenceClient(conf); client.client.defaults.adapter = adapter;
      client.client.defaults.httpsAgent = new Agent({ cert: Buffer.from(`inert-certificate-${cert}`), key: Buffer.from('fake-key') }); return client; } });
  return { promise, client: () => client, adapter, ac, window, clock, advance: (w, m) => { wall = w; mono = m; } };
}
const permit = () => ({ v: 1, kind: 'permit', runId: 'fixture', seq: 2, intentSeq: 3, binding: { pageId: '303' },
  approvalDigest: key, itemKey: '303', index: 0, startCutoffWallMs: 180 });
test('scope_binding_rejects_same_base_profile_swap and changed effective credential or loaded certificate', async () => {
  const scopes = [];
  for (const opts of [{}, { profile: 'b' }, { token: 'different' }, { cert: 'different' }, {}]) {
    const c = await setup(opts).promise; scopes.push(c.scopeFor('v1', 'dc', [{ key: 'ENG' }]));
  }
  expect(scopes[0]).toEqual(scopes[4]); expect(new Set(scopes.map(s => s.authBinding)).size).toBe(4);
  expect(JSON.stringify(scopes)).not.toContain('synthetic-marker');
});
test('planner_cannot_write even directly through underlying axios', async () => {
  const f = setup({ role: 'plan' }); const c = await f.promise;
  expect(c.bindMutation).toBeUndefined();
  await expect(f.client().client.post('/content')).rejects.toThrow(); expect(f.adapter).not.toHaveBeenCalled();
});
test.each(['wall','elapsed','rollback','abort','item deadline'])('no_request_after_deadline_at_adapter: %s while gate held', async cause => {
  const f = setup(); const c = await f.promise; let release;
  f.client().gate.tail = new Promise(resolve => { release = resolve; });
  const dispatch = c.bindMutation(permit(), { pageId: '303', deadline: 500 });
  const pending = dispatch(); await Promise.resolve();
  if (cause === 'wall') f.advance(180, 1);
  if (cause === 'elapsed') f.advance(101, 80);
  if (cause === 'rollback') f.advance(99, 1);
  if (cause === 'abort') f.ac.abort();
  if (cause === 'item deadline') f.advance(101, 500);
  release(); expect(await pending).toMatchObject({ sent: false }); expect(f.adapter).not.toHaveBeenCalled();
});
test.each([204,302,429])('one matching permit never replays mutation HTTP %d', async status => {
  const f = setup({ status }); const c = await f.promise; const p = permit();
  expect(() => c.bindMutation(p, { pageId: '301', deadline: 500 })).toThrow();
  const send = c.bindMutation(p, { pageId: '303', deadline: 500 });
  expect(await send()).toEqual({ sent: true, httpStatus: status });
  await expect(send()).rejects.toThrow(); expect(() => c.bindMutation(p, { pageId: '303', deadline: 500 })).toThrow();
  expect(f.adapter).toHaveBeenCalledTimes(1); expect(f.adapter.mock.calls[0][0]).toMatchObject({ maxRedirects: 0, confluenceNoRetry: true });
});
test('one matching permit for the first adapter entry must carry the start cutoff', async () => {
  const f = setup(); const c = await f.promise;
  const { startCutoffWallMs, ...withoutCutoff } = permit();
  expect(startCutoffWallMs).toBe(180);
  expect(await c.bindMutation(withoutCutoff, { pageId: '303', deadline: 500 })()).toMatchObject({ sent: false });
  expect(f.adapter).not.toHaveBeenCalled();
});
test('one matching permit cannot extend an absolute item deadline between clock samples', async () => {
  const f = setup(); const c = await f.promise;
  const send = c.bindMutation(permit(), { pageId: '303', deadline: 25 });
  f.clock.monoMs = jest.fn(() => 30).mockReturnValueOnce(0);
  expect(await send()).toMatchObject({ sent: false, reason: 'DEADLINE' });
  expect(f.adapter).not.toHaveBeenCalled();
});
test('one matching permit clamps the tighter first cutoff to elapsed time while queued', async () => {
  const f = setup(); const c = await f.promise; let release;
  f.client().gate.tail = new Promise(resolve => { release = resolve; });
  f.advance(150, 30);
  const pending = c.bindMutation({ ...permit(), startCutoffWallMs: 151 }, { pageId: '303', deadline: 500 })();
  await Promise.resolve();
  f.advance(150, 40); release();
  expect(await pending).toMatchObject({ sent: false, reason: 'PLAN_EXPIRED' });
  expect(f.adapter).not.toHaveBeenCalled();
});
test('one matching permit after a valid first entry does not reapply the preview deadline', async () => {
  const f = setup(); const c = await f.promise;
  expect(await c.bindMutation(permit(), { pageId: '303', deadline: 500 })()).toMatchObject({ sent: true });
  f.advance(200, 100);
  const { startCutoffWallMs, ...next } = permit();
  expect(startCutoffWallMs).toBe(180);
  const later = { ...next, seq: 4, index: 1, itemKey: '301', binding: { pageId: '301' } };
  expect(await c.bindMutation(later, { pageId: '301', deadline: 500 })()).toMatchObject({ sent: true });
  expect(f.adapter).toHaveBeenCalledTimes(2);
});
test('one matching permit cannot issue a second DELETE for a previously permitted page', async () => {
  const f = setup(); const c = await f.promise;
  expect(await c.bindMutation(permit(), { pageId: '303', deadline: 500 })()).toMatchObject({ sent: true });
  expect(() => c.bindMutation({ ...permit(), seq: 4 }, { pageId: '303', deadline: 500 })).toThrow();
  expect(f.adapter).toHaveBeenCalledTimes(1);
});
test.each([
  ['method', request => { request.method = 'put'; }],
  ['target', request => { request.url = '/content/301'; }],
  ['status', request => { request.params = { status: 'trashed' }; }],
  ['origin', request => { request.baseURL = 'https://other.invalid/rest/api'; }],
])('trash permit refuses an incompatible final %s without transport', async (_label, change) => {
  const f = setup(); const c = await f.promise;
  const acquire = f.client().gate.acquire.bind(f.client().gate);
  f.client().gate.acquire = async request => { await acquire(request); change(request); };
  expect(await c.bindMutation(permit(), { pageId: '303', deadline: 500 })()).toEqual({ sent: false, reason: 'ADAPTER_REFUSED' });
  expect(f.adapter).not.toHaveBeenCalled();
});

test('one matching permit refuses mismatched effective auth at the adapter', async () => {
  const f = setup(); const c = await f.promise;
  f.client().client.defaults.headers.Authorization = 'Bearer other-fixture-credential';
  expect(await c.bindMutation(permit(), { pageId: '303', deadline: 500 })()).toMatchObject({ sent: false });
  expect(f.adapter).not.toHaveBeenCalled();
});
test('status read rejects exact proof returned after its own elapsed deadline', async () => {
  const apiBaseUrl = 'https://wiki.test/rest/api';
  const f = setup({ pin: { version: '7.13.8', apiBaseUrl }, reply(config, advance) {
    advance(3001);
    return { status: 200, config, data: { id: '303', type: 'page', status: 'trashed', space: { key: 'ENG' } }, headers: { 'content-type': 'application/json' } };
  } });
  const c = await f.promise;
  const target = { id: '303', instance: stableFingerprint([apiBaseUrl, 'pinned-data-center-v1', '7.13.8']), apiBase: stableFingerprint(apiBaseUrl), spaceKey: 'ENG' };
  expect(await c.read({ kind: 'trashStatus', target })).toMatchObject({ state: 'unverified' });
  expect(f.adapter).toHaveBeenCalledTimes(1);
});

function workerExample() {
  const { sealPlan, deriveApproval } = require('../lib/pi/bulk/contract');
  const scope = { instanceLabel: 'wiki.test', apiBase: 'https://wiki.test/rest/api', family: 'v1', deploymentKey: 'mock', authBinding: key, spaces: [{ key: 'ENG' }] };
  const item = { id: '303', itemKey: '303', title: 'Draft', spaceKey: 'ENG', parentId: null, version: 1, childIds: [], type: 'page', status: 'current' };
  const plan = sealPlan({ planId: 'fixture', issuedAt: Date.now(), normalized: { operation: 'trash', pageIds: ['303'] }, policy, draft: { scope, rows: [item] } });
  return { scope, plan, approved: deriveApproval(plan, ['303']) };
}

test.each(['wrongRun','wrongRole','badInput','badPolicy','wrongDigest','duplicate'])('reject %s before config or HTTP', async mode => {
  const { runPlanWorker, runApplyWorker } = require('../lib/pi/bulk/worker-loop');
  const input = new PassThrough(); const output = new PassThrough(); const frames = []; const loadConnection = jest.fn();
  const applying = mode === 'wrongDigest'; const role = applying ? 'apply' : 'plan';
  output.on('data', b => {
    const frame = JSON.parse(b); frames.push(frame.kind);
    if (frame.kind === 'hello') queueMicrotask(() => {
      const workerPolicy = mode === 'badPolicy' ? { ...policy, spaces: ['BAD SPACE', 'ENG'] } : policy;
      const init = { v: 1, seq: 1, runId: mode === 'wrongRun' ? 'other' : 'fixture', kind: 'init_plan',
        normalized: { operation: 'trash', pageIds: mode === 'badInput' ? ['01'] : ['1'] }, policy: workerPolicy };
      const sealed = workerExample().plan;
      const msg = (applying || mode === 'wrongRole') ? { v: 1, seq: 1, runId: 'fixture', kind: 'init_apply', plan: sealed,
        selectedIds: ['303'], approvalDigest: key, startCutoffWallMs: sealed.expiresAt } : init;
      input.write(JSON.stringify(msg) + '\n' + (mode === 'duplicate' ? JSON.stringify({ ...msg, seq: 2 }) + '\n' : ''));
    });
  });
  const workerEnv = { ...env, ...(mode === 'badPolicy' ? { CONFLUENCE_PI_WRITE_SPACES: 'BAD SPACE,ENG' } : {}),
    PI_BULK_ROLE: role, PI_BULK_SCOPE_KEY: key, PI_BULK_RUN_ID: 'fixture' };
  await (applying ? runApplyWorker : runPlanWorker)({ input, output, env: workerEnv }, { loadConnection }).catch(() => {});
  expect(loadConnection).not.toHaveBeenCalled(); expect(frames[0]).toBe('hello'); expect(frames).not.toContain('configured');
});

test.each(['success', 'wrong intent', 'abort before permit', 'permit then abort', 'abort after dispatch', 'wrong acknowledgement', 'ack EOF'])('worker permit exchange: %s', async mode => {
  const { runApplyWorker } = require('../lib/pi/bulk/worker-loop');
  const input = new PassThrough(); const output = new PassThrough(); const frames = [];
  const { scope, plan, approved } = workerExample();
  const identity = { approvalDigest: approved.approvalDigest, index: 0, itemKey: '303' };
  let seq = 0;
  function parentFrame(kind, fields) { return JSON.stringify({ v: 1, runId: 'fixture', seq: ++seq, kind, ...fields }) + '\n'; }
  function parent(kind, fields) { input.write(parentFrame(kind, fields)); }
  output.on('data', data => {
    const frame = JSON.parse(data); frames.push(frame);
    if (frame.kind === 'hello') parent('init_apply', { plan, approvalDigest: identity.approvalDigest, selectedIds: ['303'], startCutoffWallMs: plan.expiresAt });
    if (frame.kind === 'intent') {
      expect(frame.afterSeq).toBe(1);
      const permitFields = { ...identity, binding: { pageId: '303' }, intentSeq: frame.seq + Number(mode === 'wrong intent'), startCutoffWallMs: plan.expiresAt };
      if (mode === 'abort before permit') parent('abort', { reason: 'ABORTED' });
      else if (mode === 'permit then abort') input.write(parentFrame('permit', permitFields) + parentFrame('abort', { reason: 'ABORTED' }));
      else parent('permit', permitFields);
    }
    if (frame.kind === 'evidence' && mode === 'ack EOF') input.end();
    else if (frame.kind === 'evidence' && !['abort after dispatch', 'permit then abort'].includes(mode)) parent('recorded', { ...identity, evidenceSeq: frame.seq + Number(mode === 'wrong acknowledgement') });
  });
  const simulateDispatch = jest.fn();
  const operation = { recheck: jest.fn(async () => ({})), async executeItem({ requestPermit, recordEvidence }) {
    const permit = await requestPermit({ pageId: '303' });
    simulateDispatch(permit);
    if (mode === 'abort after dispatch') parent('abort', { reason: 'ABORTED' });
    await recordEvidence(mode === 'abort after dispatch'
      ? { event: 'settled', outcome: 'unknown', reason: 'ABORTED' }
      : { event: 'settled', outcome: 'trashed', httpStatus: 204 });
  } };
  const envForWorker = { ...env, PI_BULK_ROLE: 'apply', PI_BULK_RUN_ID: 'fixture', PI_BULK_SCOPE_KEY: key };
  const run = runApplyWorker({ input, output, env: envForWorker }, { adapters: { trash: operation }, openConnection: async () => ({ scopeFor: () => scope }) });
  if (['wrong intent', 'wrong acknowledgement'].includes(mode)) await expect(run).rejects.toMatchObject({ code: 'PROTOCOL_FAULT' });
  else await run;
  expect(frames.slice(0, 4).map(frame => frame.kind)).toEqual(['hello', 'configured', 'ready', 'intent']);
  expect(simulateDispatch).toHaveBeenCalledTimes(['wrong intent', 'abort before permit', 'permit then abort'].includes(mode) ? 0 : 1);
  expect(frames.at(-1).kind === 'done').toBe(mode === 'success');
  if (mode.includes('abort') || mode === 'ack EOF') expect(frames.at(-1)).toMatchObject({ kind: 'stopped', reason: 'ABORTED' });
  if (mode === 'permit then abort') expect(frames.at(-2)).toMatchObject({ kind: 'evidence', event: 'not_sent', permitSeq: 2, reason: 'ABORTED' });
  if (mode === 'abort after dispatch') expect(frames.at(-2)).toMatchObject({ kind: 'evidence', event: 'settled', outcome: 'unknown', reason: 'ABORTED' });
});
