const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const ConfluenceClient = require('../lib/confluence-client');
const { createPurgeAdapter, readHistory, matchRemaining } = require('../lib/pi/bulk/purge');
const { openConnection, startWindow } = require('../lib/pi/bulk/connection');
const { normalizePlanInput, sealPlan, deriveApproval } = require('../lib/pi/bulk/contract');
const { createLedger } = require('../lib/pi/bulk/ledger');
const { runPlanWorker, runApplyWorker } = require('../lib/pi/bulk/worker-loop');
const { createFrameReader, encodeFrame } = require('../lib/pi/bulk/protocol');
const { DEFAULT_LIMITS } = require('../lib/pi/write-authorization');

beforeAll(() => {
  const deny = () => { throw new Error('Purge fixture sockets forbidden'); };
  jest.spyOn(require('node:net').Socket.prototype, 'connect').mockImplementation(deny);
  jest.spyOn(require('node:tls'), 'connect').mockImplementation(deny);
});
afterAll(() => jest.restoreAllMocks());
const clone = x => JSON.parse(JSON.stringify(x));
const policy = { spaces: ['ENG'], limits: DEFAULT_LIMITS };
const normalized = normalizePlanInput({ operation: 'purge_versions', pageId: '301' });
const page = () => ({ id: '301', type: 'page', status: 'current', title: 'History', spaceKey: 'ENG', parentId: null, version: 4 });

// Only this explicitly injected, in-memory capability has a delete implementation.
// It models atomic token+keeper+non-current selection, not any Confluence route.
function fixture({ locator = 'conditional', renumbers = true, limit = 25 } = {}) {
  const f = { page: page(), keeper: { itemKey: 'K', number: 4 }, snapshots: [
    { itemKey: 'C', number: 3 }, { itemKey: 'B', number: 2 }, { itemKey: 'A', number: 1 },
  ], reads: [], attempts: [], writes: [], sleeps: [], now: 0, wall: 1000 };
  f.clock = { wallMs: () => f.wall, monoMs: () => f.now, sleep: async (ms, signal) => {
    f.sleeps.push(ms); await f.onSleep?.(signal); if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' }); f.now += ms;
  } };
  f.capability = {
    family: 'v1', deploymentKey: 'inert-history-contract', locator, renumbers, currentGuard: true,
    matchDeployment: async () => true,
    readSnapshotPage: async (_connection, spec) => {
      f.reads.push(clone({ pageId: spec.pageId, start: spec.start, limit: spec.limit }));
      if (f.readFailure) throw new Error('synthetic GET failure');
      const results = clone(f.snapshots.slice(spec.start, spec.start + limit));
      const more = spec.start + results.length < f.snapshots.length;
      const response = { page: clone(f.page), keeper: clone(f.keeper), snapshots: results, start: spec.start, limit,
        total: f.snapshots.length, historyRevision: createHash('sha256').update(JSON.stringify([f.page, f.keeper, f.snapshots])).digest('hex'),
        size: results.length, complete: !more, ...(more ? { next: { pageId: '301', start: spec.start + results.length } } : {}) };
      f.editRead?.(response, spec);
      return response;
    },
    selectorFor: (history, item) => ({ itemKey: item.itemKey, locator, expectedNumber: item.number,
      ...(locator === 'conditional' ? { precondition: `${item.itemKey}:${history.keeper.itemKey}` } : {}) }),
    acknowledges: response => response?.status === 204 && response?.receipt === 'deleted',
    deleteSnapshot: async request => {
      f.attempts.push(clone(request.selector));
      await f.beforeEntry?.(request);
      request.enter(); // Gate/queue wait finishes before the deadline/abort entry check.
      f.atEntry?.(request);
      if (typeof f.response === 'number') return { status: f.response };
      const selector = request.selector;
      const target = f.snapshots.find(row => locator === 'immutable' ? row.itemKey === selector.itemKey : row.number === selector.expectedNumber);
      if (!target || target.itemKey !== selector.itemKey || f.keeper.itemKey !== request.keeper.itemKey
        || selector.itemKey === f.keeper.itemKey || (locator === 'conditional' && selector.precondition !== `${target.itemKey}:${f.keeper.itemKey}`)) return { status: 412 };
      f.snapshots = f.snapshots.filter(row => row !== target);
      f.writes.push({ itemKey: target.itemKey, at: f.now });
      if (renumbers) {
        f.snapshots.forEach((row, n) => { row.number = f.snapshots.length - n; });
        f.keeper.number = f.snapshots.length + 1; f.page.version = f.keeper.number;
      }
      if (f.response === 'loss') throw new Error('dropped response after synthetic mutation');
      return { status: 204, receipt: f.response === 'bad receipt' ? 'unproved' : 'deleted' };
    },
  };
  f.adapter = createPurgeAdapter({ capabilities: [f.capability] });
  return f;
}
async function connection(f, role = 'plan', capabilities = [f.capability]) {
  return openConnection({ role, clock: f.clock, signal: f.controller?.signal, scopeKey: 'a'.repeat(64), policy,
    purgeCapabilities: capabilities,
    window: role === 'apply' ? startWindow(f.clock, { issuedAt: 1000, expiresAt: 301000, startCutoffWallMs: 121000 }) : undefined,
    env: { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG' },
    loadConfig: (_, { onResolvedProfile }) => { onResolvedProfile({ source: 'profile', profileName: 'inert-fixture' });
      return { domain: 'fixture.invalid', authType: 'bearer', token: 'inert-fixture-secret', batchTrashDataCenter: { version: '7.13.8' } }; },
    createClient: config => {
      const client = new ConfluenceClient(config);
      client.client.defaults.adapter = async () => { throw new Error('No HTTP transport permitted, including server-information'); };
      return client;
    },
  });
}
async function prepared({ controller, ...options } = {}) {
  const f = fixture(options); f.controller = controller;
  const draft = await f.adapter.plan(normalized, await connection(f));
  f.plan = sealPlan({ planId: 'synthetic-purge', issuedAt: 1000, normalized, draft, policy });
  f.approved = deriveApproval(f.plan);
  f.connection = await connection(f, 'apply');
  f.state = await f.adapter.recheck(f.plan, f.approved, f.connection);
  f.ledger = createLedger(f.plan, f.approved); f.evidence = []; f.intents = [];
  f.runItem = (index, record = async event => {
    f.evidence.push(event);
    f.ledger.record({ ...event, approvalDigest: f.approved.approvalDigest, index, itemKey: f.approved.rows[index].itemKey }, f.now);
  }) => f.adapter.executeItem({ item: f.approved.rows[index], state: f.state, connection: f.connection, clock: f.clock,
    signal: f.controller?.signal, requestPermit: async binding => {
      const intent = { approvalDigest: f.approved.approvalDigest, index, itemKey: f.approved.rows[index].itemKey, binding };
      f.ledger.grant(intent, f.now); f.intents.push(intent);
      return { ...intent, v: 1, kind: 'permit', runId: 'inert', seq: index * 3 + 2, intentSeq: index * 3 + 1,
        ...(index === 0 ? { startCutoffWallMs: 121000 } : {}) };
    }, recordEvidence: record });
  f.run = async () => { for (let n = 0; n < 3; n++) await f.runItem(n); };
  f.result = () => f.ledger.finish('WORKER_DIED', f.now);
  f.reads.length = 0;
  return f;
}

test('unsupported_numbered_history_is_not_approval', async () => {
  const f = fixture(); const c = await connection(f, 'plan', []);
  f.snapshots = [3, 2, 1].map(number => ({ number, when: '2026-12-03', by: { displayName: 'Same author' }, body: 'same body' }));
  await expect(createPurgeAdapter().plan(normalized, c)).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(f.reads).toEqual([]); expect(f.writes).toEqual([]);
});

test.each(['unmatched', 'ambiguous', 'unstable numeric', 'no current guard', 'missing reader', 'unknown family'])('capability %s rejects before history or delete', async issue => {
  const f = fixture();
  if (issue === 'unmatched') f.capability.matchDeployment = () => false;
  if (issue === 'unstable numeric') f.capability.locator = 'numeric';
  if (issue === 'no current guard') f.capability.currentGuard = false;
  if (issue === 'missing reader') delete f.capability.readSnapshotPage;
  if (issue === 'unknown family') f.capability.family = 'unknown';
  const adapter = createPurgeAdapter({ capabilities: issue === 'ambiguous' ? [f.capability, { ...f.capability }] : [f.capability] });
  await expect(adapter.plan(normalized, await connection(f))).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(f.reads).toEqual([]); expect(f.attempts).toEqual([]);
});

test.each(['duplicate token', 'duplicate number', 'no token', 'no keeper', 'keeper in history', 'bad page', 'bad status', 'bad version', 'inconsistent keeper', 'foreign next', 'URL next', 'overlap', 'incomplete', 'malformed', 'empty', '101 histories', '20 page bound'])('complete history rejects %s without plan', async issue => {
  const f = fixture({ limit: issue === '20 page bound' ? 1 : 25 });
  if (issue === 'duplicate token') f.snapshots[1].itemKey = 'C';
  if (issue === 'duplicate number') f.snapshots[1].number = 3;
  if (issue === 'no token') delete f.snapshots[1].itemKey;
  if (issue === 'no keeper') f.keeper = null;
  if (issue === 'keeper in history') f.snapshots[0].itemKey = 'K';
  if (issue === 'bad page') f.page.id = '302';
  if (issue === 'bad status') f.page.status = 'draft';
  if (issue === 'bad version') f.page.version = 5;
  if (issue === 'empty') f.snapshots = [];
  if (issue === '101 histories' || issue === '20 page bound') {
    const count = issue === '101 histories' ? 101 : 21;
    f.snapshots = Array.from({ length: count }, (_, n) => ({ itemKey: `T${n}`, number: count - n }));
    f.keeper.number = count + 1; f.page.version = count + 1;
  }
  f.editRead = (r, spec) => {
    if (issue === 'foreign next') { r.complete = false; r.next = { pageId: '302', start: r.size }; }
    if (issue === 'URL next') { r.complete = false; r.next = 'https://foreign.invalid/history'; }
    if (issue === 'overlap') { r.complete = false; r.next = { pageId: '301', start: 0 }; }
    if (issue === 'incomplete') r.complete = false;
    if (issue === 'malformed') r.size++;
    if (issue === 'inconsistent keeper') {
      if (spec.start === 0) { r.snapshots = r.snapshots.slice(0, 1); r.size = 1; r.complete = false; r.next = { pageId: '301', start: 1 }; }
      else { r.keeper.itemKey = 'NEW'; }
    }
  };
  await expect(f.adapter.plan(normalized, await connection(f))).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(f.attempts).toEqual([]);
});

test('complete multipage and full final page require bounded terminal extra read', async () => {
  const f = fixture({ limit: 1 });
  const draft = await f.adapter.plan(normalized, await connection(f));
  expect(f.reads.map(r => r.start)).toEqual([0, 1, 2, 3]);
  expect(draft.rows).toEqual([{ itemKey: 'C', pageId: '301', number: 3 }, { itemKey: 'B', pageId: '301', number: 2 }, { itemKey: 'A', pageId: '301', number: 1 }]);
  expect(draft.keeper).toEqual({ itemKey: 'K', number: 4, page: page() });
  expect(JSON.stringify(draft)).not.toContain('receipt');
});

test.each(['conditional', 'immutable', 'stable_number'])('purge_matches_tokens_across_renumber_without_retarget: %s', async locator => {
  const f = await prepared({ locator, renumbers: locator !== 'stable_number' });
  await f.run();
  expect(f.writes).toEqual([{ itemKey: 'C', at: 0 }, { itemKey: 'B', at: 1000 }, { itemKey: 'A', at: 2000 }]);
  expect(f.intents.map(i => i.binding.expectedNumber)).toEqual([3, 2, 1]);
  expect(f.sleeps).toEqual([1000, 1000]);
  expect(f.result()).toMatchObject({ complete: true, rows: [
    { status: 'DELETED', verification: 'verified_absent', itemKey: 'C' },
    { status: 'DELETED', verification: 'verified_absent', itemKey: 'B' },
    { status: 'DELETED', verification: 'verified_absent', itemKey: 'A' },
  ] });
  expect(f.keeper.itemKey).toBe('K');
});

test('supported renumber mapping follows approved identities, not original numbers', async () => {
  const f = await prepared(); await f.runItem(0);
  f.snapshots = [{ itemKey: 'B', number: 8 }, { itemKey: 'A', number: 5 }]; f.keeper.number = 9; f.page.version = 9;
  await f.runItem(1);
  expect(f.intents[1].binding).toMatchObject({ itemKey: 'B', expectedNumber: 8 });
  expect(f.writes.map(w => w.itemKey)).toEqual(['C', 'B']);
});

test('atomic selector refuses reassigned checked number in final GET/delete gap without retry', async () => {
  const f = await prepared();
  f.beforeEntry = async () => { f.snapshots[0] = { itemKey: 'UNAPPROVED', number: 3 }; };
  await expect(f.run()).rejects.toThrow();
  expect(f.writes).toEqual([]); expect(f.attempts).toHaveLength(1);
  expect(f.result().rows.map(r => r.status)).toEqual(['UNKNOWN', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
});

test.each(['current', 'missing', 'new', 'order', 'renumber', 'keeper blocked'])('post-dialog %s drift rejects before first permit', async issue => {
  const f = await prepared();
  if (issue === 'current') f.keeper.itemKey = 'NEW';
  if (issue === 'missing') f.snapshots.pop();
  if (issue === 'new') f.snapshots[2].itemKey = 'NEW';
  if (issue === 'order') [f.snapshots[0].number, f.snapshots[1].number] = [2, 3];
  if (issue === 'renumber') { f.keeper.number = 8; f.page.version = 8; }
  if (issue === 'keeper blocked') f.readFailure = true;
  await expect(f.adapter.recheck(f.plan, f.approved, f.connection)).rejects.toThrow();
  await expect(f.runItem(0)).rejects.toThrow();
  expect(f.intents).toEqual([]); expect(f.attempts).toEqual([]);
});

test.each(['current', 'missing', 'new', 'order', 'keeper blocked'])('mid-run %s drift stops before next permit', async issue => {
  const f = await prepared(); await f.runItem(0);
  if (issue === 'current') f.keeper.itemKey = 'NEW';
  if (issue === 'missing') f.snapshots.pop();
  if (issue === 'new') f.snapshots[1].itemKey = 'NEW';
  if (issue === 'order') [f.snapshots[0].number, f.snapshots[1].number] = [1, 2];
  if (issue === 'keeper blocked') f.readFailure = true;
  await expect(f.runItem(1)).rejects.toThrow();
  expect(f.attempts).toHaveLength(1); expect(f.intents).toHaveLength(1);
  expect(f.result().rows[0]).toMatchObject({ status: 'DELETED', verification: 'verified_absent' });
});

test.each(['loss', 404, 405, 302, 429, 'bad receipt'])('ambiguous delete %s is UNKNOWN with one attempt and no absence read', async response => {
  const f = await prepared(); f.response = response;
  await expect(f.run()).rejects.toThrow();
  expect(f.attempts).toHaveLength(1); expect(f.reads).toHaveLength(1);
  expect(f.result()).toMatchObject({ complete: false, rows: [{ status: 'UNKNOWN' }, { status: 'NOT ATTEMPTED' }, { status: 'NOT ATTEMPTED' }] });
  await expect(f.runItem(1)).rejects.toThrow(); expect(f.attempts).toHaveLength(1);
});

test('ACK must resolve before absence read; loss retains acknowledged not verified evidence', async () => {
  const f = await prepared(); let release;
  const task = f.runItem(0, async event => {
    f.evidence.push(event); f.ledger.record({ ...event, approvalDigest: f.approved.approvalDigest, index: 0, itemKey: 'C' });
    await new Promise((_, reject) => { release = () => reject(new Error('worker/ACK lost')); });
  });
  for (let n = 0; n < 50 && !release; n++) await new Promise(resolve => setImmediate(resolve));
  expect(typeof release).toBe('function'); expect(f.reads).toHaveLength(1);
  expect(f.result().rows[0]).toMatchObject({ status: 'DELETED', verification: 'acknowledged' });
  release(); await expect(task).rejects.toThrow('worker/ACK lost');
  expect(f.result().complete).toBe(false); expect(f.reads).toHaveLength(1);
  await expect(f.runItem(1)).rejects.toThrow();
});

test.each(['read failure', 'still present', 'new keeper', 'missing remaining'])('acknowledged delete with %s is never verified', async issue => {
  const f = await prepared();
  await expect(f.runItem(0, async event => {
    f.evidence.push(event); f.ledger.record({ ...event, approvalDigest: f.approved.approvalDigest, index: 0, itemKey: 'C' });
    if (event.event === 'purge_ack') {
      if (issue === 'read failure') f.readFailure = true;
      if (issue === 'still present') { f.snapshots.unshift({ itemKey: 'C', number: 3 }); f.keeper.number = 4; f.page.version = 4; }
      if (issue === 'new keeper') f.keeper.itemKey = 'NEW';
      if (issue === 'missing remaining') f.snapshots.pop();
    }
  })).rejects.toThrow();
  expect(f.evidence.map(e => e.event)).toEqual(['purge_ack']);
  expect(f.result()).toMatchObject({ complete: false, rows: [{ status: 'DELETED', verification: 'acknowledged' }, { status: 'NOT ATTEMPTED' }, { status: 'NOT ATTEMPTED' }] });
});

test('abort during awaited pacing stops before next permit', async () => {
  const f = await prepared({ controller: new AbortController() });
  await f.runItem(0); f.onSleep = () => f.controller.abort();
  await expect(f.runItem(1)).rejects.toThrow();
  expect(f.intents).toHaveLength(1); expect(f.attempts).toHaveLength(1);
});

test.each(['deadline', 'rollback', 'item deadline'])('first adapter entry after gate refuses %s with no mutation', async issue => {
  const f = await prepared();
  f.beforeEntry = async () => {
    if (issue === 'deadline') { f.wall = 121000; f.now = 120000; }
    if (issue === 'rollback') f.wall = 999;
    if (issue === 'item deadline') f.now = 30000;
  };
  await expect(f.runItem(0)).rejects.toThrow();
  expect(f.writes).toEqual([]); expect(f.result().rows[0]).toMatchObject({ status: 'FAILED', dispatch: 'not_sent' });
});

test('valid start permits original remaining items after expiry during pacing', async () => {
  const f = await prepared(); await f.runItem(0);
  f.onSleep = () => { f.wall = 400000; };
  await f.runItem(1); await f.runItem(2);
  expect(f.result().complete).toBe(true);
});

test.each(['revision changes', 'total changes', 'missing revision', 'short partial', 'duplicate across pages'])('pagination rejects %s rather than sealing a mixed snapshot', async issue => {
  const f = fixture({ limit: issue === 'short partial' ? 25 : 1 });
  f.editRead = (r, spec) => {
    if (issue === 'revision changes' && spec.start > 0) r.historyRevision = 'different-generation';
    if (issue === 'total changes' && spec.start > 0) r.total++;
    if (issue === 'missing revision') delete r.historyRevision;
    if (issue === 'short partial') { r.snapshots = r.snapshots.slice(0, 1); r.size = r.snapshots.length; r.complete = true; delete r.next; }
    if (issue === 'duplicate across pages' && spec.start > 0 && r.size) r.snapshots[0].itemKey = 'C';
  };
  await expect(f.adapter.plan(normalized, await connection(f))).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(f.attempts).toEqual([]);
});

test.each(['wrong item', 'wrong number', 'wrong route', 'missing condition', 'foreign page', 'URL field'])('unsafe selector %s never yields a plan', async issue => {
  const f = fixture(); const original = f.capability.selectorFor;
  f.capability.selectorFor = (history, item) => {
    const selector = original(history, item);
    if (issue === 'wrong item') selector.itemKey = 'UNAPPROVED';
    if (issue === 'wrong number') selector.expectedNumber = 2;
    if (issue === 'wrong route') selector.locator = 'immutable';
    if (issue === 'missing condition') delete selector.precondition;
    if (issue === 'foreign page') selector.pageId = '302';
    if (issue === 'URL field') selector.url = 'https://foreign.invalid/';
    return selector;
  };
  await expect(f.adapter.plan(normalized, await connection(f))).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(f.attempts).toEqual([]);
});

test('100 historical identities succeed without truncation, with terminal full-page read', async () => {
  const f = fixture();
  f.snapshots = Array.from({ length: 100 }, (_, n) => ({ itemKey: `T${n}`, number: 100 - n }));
  f.keeper.number = 101; f.page.version = 101;
  const draft = await f.adapter.plan(normalized, await connection(f));
  expect(draft.rows).toHaveLength(100); expect(draft.rows[99]).toEqual({ itemKey: 'T99', number: 1, pageId: '301' });
  expect(f.reads.map(r => r.start)).toEqual([0, 25, 50, 75, 100]);
});

test('production typed purge dispatch refuses even a synthetic approved selector without injected registry', async () => {
  const f = fixture(); const c = await connection(f, 'apply', []);
  expect(() => c.bindPurge({}, { capability: f.capability })).toThrow('UNSUPPORTED_PURGE_IDENTITY');
  expect(f.attempts).toEqual([]); expect(f.writes).toEqual([]);
});

test('unverified build, version and Cloud/v2 cannot activate the production adapter', async () => {
  for (const deploymentKey of ['7.13.8', 'server-information', 'Cloud-v2', 'unknown-build']) {
    const f = fixture(); f.capability.deploymentKey = deploymentKey; f.capability.family = 'v2';
    await expect(createPurgeAdapter().plan(normalized, await connection(f))).rejects.toThrow('UNSUPPORTED_PURGE_IDENTITY');
    expect(f.reads).toEqual([]); expect(f.writes).toEqual([]);
  }
});

test('typed binder independently refuses a selector overriding the approved page', async () => {
  const f = await prepared();
  const selector = { itemKey: 'C', locator: 'conditional', expectedNumber: 3, precondition: 'C:K', pageId: '302' };
  const permit = { v: 1, kind: 'permit', runId: 'inert', seq: 2, intentSeq: 1, approvalDigest: f.approved.approvalDigest,
    index: 0, itemKey: 'C', binding: { ...selector }, startCutoffWallMs: 121000 };
  expect(() => f.connection.bindPurge(permit, { capability: f.capability, item: f.approved.rows[0], scope: f.plan.draft.scope,
    selector, keeper: f.keeper, deadline: 30000 })).toThrow('ADAPTER_REFUSED');
  expect(f.attempts).toEqual([]); expect(f.writes).toEqual([]);
});

test('new current in final GET/delete gap is atomically refused by bound keeper guard', async () => {
  const f = await prepared(); f.beforeEntry = async () => { f.keeper.itemKey = 'NEW'; };
  await expect(f.runItem(0)).rejects.toThrow();
  expect(f.attempts).toHaveLength(1); expect(f.writes).toEqual([]); expect(f.result().rows[0].status).toBe('UNKNOWN');
});

test('deployment proof resolving at the 5 s bound cannot earn a permit', async () => {
  const f = await prepared(); f.capability.matchDeployment = async () => { f.now += 5000; return true; };
  await expect(f.runItem(0)).rejects.toThrow('DEADLINE');
  expect(f.intents).toEqual([]); expect(f.writes).toEqual([]);
});

test('late complete absence read cannot upgrade durable acknowledgment', async () => {
  const f = await prepared();
  f.editRead = () => { if (f.writes.length) f.now += 5000; };
  await expect(f.runItem(0)).rejects.toThrow('DEADLINE');
  expect(f.evidence.map(e => e.event)).toEqual(['purge_ack']);
  expect(f.result().rows[0]).toMatchObject({ status: 'DELETED', verification: 'acknowledged' });
});

test('absence ACK loss permanently stops rather than allowing another permit', async () => {
  const f = await prepared();
  await expect(f.runItem(0, async event => {
    f.evidence.push(event); f.ledger.record({ ...event, approvalDigest: f.approved.approvalDigest, index: 0, itemKey: 'C' });
    if (event.event === 'purge_absent') throw new Error('absence ACK lost');
  })).rejects.toThrow('absence ACK lost');
  await expect(f.runItem(1)).rejects.toThrow();
  expect(f.result().rows[0]).toMatchObject({ status: 'DELETED', verification: 'verified_absent' });
  expect(f.attempts).toHaveLength(1);
});

test('matchRemaining refuses non-prefix acknowledgments and cannot invent a selector from unproven history', async () => {
  const f = await prepared(); const history = await readHistory(f.connection, f.capability, '301');
  expect(() => matchRemaining(f.approved, history, new Set(['B']))).toThrow('ITEM_CHANGED');
  expect(() => matchRemaining(f.approved, clone(history), new Set())).toThrow('UNSUPPORTED_PURGE_IDENTITY');
});

test('round1 credential condition is rejected before intent with no secret worker frames', async () => {
  const f = await prepared(); const original = f.capability.selectorFor;
  f.capability.selectorFor = (history, item) => ({ ...original(history, item), precondition: 'inert-fixture-secret' });
  const h = workerHarness('apply', { clock: f.clock, openConnection: async () => f.connection, adapters: { purge_versions: f.adapter } },
    { plan: f.plan, approvalDigest: f.approved.approvalDigest, startCutoffWallMs: 121000 }, (frame, send, input) => {
      if (frame.kind === 'intent') input.end(); // Never grant a credential-bearing frame, even on RED.
      if (frame.kind === 'evidence') send('recorded', { approvalDigest: frame.approvalDigest, index: frame.index, itemKey: frame.itemKey, evidenceSeq: frame.seq });
    });
  await h.promise;
  expect(h.frames.filter(frame => frame.kind === 'intent')).toEqual([]);
  expect(JSON.stringify(h.frames)).not.toContain('inert-fixture-secret');
  expect(h.frames.at(-1)).toMatchObject({ kind: 'stopped', reason: 'ADAPTER_REFUSED' });
  expect(f.attempts).toEqual([]); expect(f.writes).toEqual([]);
});

test('round1 planning checks allowed scope on the first page before continuation', async () => {
  const f = fixture({ limit: 1 }); f.editRead = r => { r.page.spaceKey = 'OTHER'; };
  await expect(f.adapter.plan(normalized, await connection(f))).rejects.toMatchObject({ code: 'SCOPE_CHANGED' });
  expect(f.reads.map(r => r.start)).toEqual([0]); expect(f.attempts).toEqual([]);
});

test('round1 global scope drift leaves every row not attempted and follows no continuation', async () => {
  const f = await prepared({ limit: 1 }); const ledger = createLedger(f.plan, f.approved);
  f.editRead = r => { r.page.spaceKey = 'OTHER'; };
  const h = workerHarness('apply', { clock: f.clock, openConnection: async () => f.connection, adapters: { purge_versions: f.adapter } },
    { plan: f.plan, approvalDigest: f.approved.approvalDigest, startCutoffWallMs: 121000 }, (frame, _send, input) => {
      if (frame.kind === 'intent') input.end();
    });
  await h.promise;
  expect(h.frames.at(-1)).toMatchObject({ kind: 'stopped', reason: 'SCOPE_CHANGED' });
  expect(f.reads.map(r => r.start)).toEqual([0]);
  expect(ledger.finish('SCOPE_CHANGED', 0).rows.map(row => row.status)).toEqual(['NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect(h.frames.some(frame => ['intent', 'evidence', 'ready'].includes(frame.kind))).toBe(false);
});

test('round1 per-row approved scope drift preserves SCOPE_CHANGED with ITEM_CHANGED no-send evidence', async () => {
  const f = await prepared({ limit: 1 }); f.editRead = r => { r.page.spaceKey = 'eng'; };
  await expect(f.runItem(0)).rejects.toMatchObject({ code: 'SCOPE_CHANGED' });
  expect(f.evidence).toEqual([{ event: 'not_sent', reason: 'ITEM_CHANGED' }]);
  expect(f.reads.map(r => r.start)).toEqual([0]); expect(f.intents).toEqual([]); expect(f.attempts).toEqual([]);
});

test('round1 contradictory full-page terminal total is rejected before extra read', async () => {
  const f = fixture({ limit: 1 });
  f.editRead = r => { r.complete = true; delete r.next; };
  await expect(f.adapter.plan(normalized, await connection(f))).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(f.reads.map(r => r.start)).toEqual([0]); expect(f.attempts).toEqual([]);
});

test('round1 selector mutation cannot retarget certified history or freeze borrowed response objects', async () => {
  const f = await prepared(); let raw;
  f.editRead = r => { raw = r; };
  const history = await readHistory(f.connection, f.capability, '301');
  raw.page.id = '302'; raw.keeper.itemKey = 'RAW'; raw.snapshots[0].number = 7;
  const original = f.capability.selectorFor;
  f.capability.selectorFor = (proof, item) => {
    Reflect.set(proof.page, 'id', '303'); Reflect.set(proof.keeper, 'itemKey', 'CALLBACK');
    Reflect.set(item, 'number', 99); Reflect.set(proof.snapshots, '1', { itemKey: 'NEW', number: 2 });
    Reflect.set(proof, 'page', { ...page(), id: '304' });
    return original(proof, item);
  };
  expect(matchRemaining(f.approved, history, new Set())).toEqual({ itemKey: 'C', locator: 'conditional', expectedNumber: 3, precondition: 'C:K' });
  expect(history).toEqual({ page: page(), keeper: { itemKey: 'K', number: 4 }, snapshots: [
    { itemKey: 'C', number: 3 }, { itemKey: 'B', number: 2 }, { itemKey: 'A', number: 1 },
  ] });
  expect(raw.page.id).toBe('302'); expect(raw.keeper.itemKey).toBe('RAW'); expect(raw.snapshots[0].number).toBe(7);
});

test.each(['mutable', 'getter'])('round1 binder captures validated page scalar once: %s item', async kind => {
  const f = await prepared(); const observed = []; const original = f.capability.deleteSnapshot;
  f.capability.deleteSnapshot = request => { observed.push(request.pageId); return original(request); };
  let accesses = 0; const item = { ...f.approved.rows[0] };
  if (kind === 'getter') Object.defineProperty(item, 'pageId', { enumerable: true, get() { accesses++; return accesses === 1 ? '301' : '302'; } });
  const selector = { itemKey: 'C', locator: 'conditional', expectedNumber: 3, precondition: 'C:K' };
  const permit = { v: 1, kind: 'permit', runId: 'inert', seq: 2, intentSeq: 1, approvalDigest: f.approved.approvalDigest,
    index: 0, itemKey: 'C', binding: { pageId: '301', ...selector }, startCutoffWallMs: 121000 };
  const send = f.connection.bindPurge(permit, { capability: f.capability, item, scope: f.plan.draft.scope, selector, keeper: f.keeper, deadline: 30000 });
  if (kind === 'mutable') item.pageId = '302';
  await expect(send()).resolves.toMatchObject({ sent: true, acknowledged: true });
  expect(observed).toEqual(['301']);
  if (kind === 'getter') expect(accesses).toBe(1);
});

test('round1 proven absence is ACKed before refusing the next selector without another permit', async () => {
  const f = await prepared(); const ledger = createLedger(f.plan, f.approved); const original = f.capability.selectorFor;
  f.capability.selectorFor = (history, item) => f.writes.length && item.itemKey === 'B' ? null : original(history, item);
  const h = workerHarness('apply', { clock: f.clock, openConnection: async () => f.connection, adapters: { purge_versions: f.adapter } },
    { plan: f.plan, approvalDigest: f.approved.approvalDigest, startCutoffWallMs: 121000 }, (frame, send) => {
      const identity = { approvalDigest: frame.approvalDigest, index: frame.index, itemKey: frame.itemKey };
      if (frame.kind === 'intent') {
        ledger.grant(frame); send('permit', { ...identity, binding: frame.binding, intentSeq: frame.seq, startCutoffWallMs: 121000 });
      }
      if (frame.kind === 'evidence') {
        const { v, kind, runId, seq, ...evidence } = frame;
        expect([v, kind, runId]).toEqual([1, 'evidence', 'inert-worker']);
        ledger.record(evidence); send('recorded', { ...identity, evidenceSeq: seq });
      }
    });
  await h.promise;
  expect(h.frames.filter(frame => frame.kind === 'evidence').map(frame => [frame.itemKey, frame.event])).toEqual([
    ['C', 'purge_ack'], ['C', 'purge_absent'], ['B', 'not_sent'],
  ]);
  expect(h.frames.filter(frame => frame.kind === 'intent').map(frame => frame.itemKey)).toEqual(['C']);
  expect(ledger.finish('READ_FAILED', f.now)).toMatchObject({ complete: false, rows: [
    { status: 'DELETED', verification: 'verified_absent' }, { status: 'FAILED', dispatch: 'not_sent' }, { status: 'NOT ATTEMPTED' },
  ] });
  expect(f.writes.map(row => row.itemKey)).toEqual(['C']);
});

test.each(['accessor', 'hidden extra', 'custom prototype', 'symbol', 'hidden field', 'undefined condition'])('round2 malformed %s selector after verified deletion emits no second intent', async issue => {
  const f = await prepared({ locator: issue === 'undefined condition' ? 'immutable' : 'conditional' });
  const ledger = createLedger(f.plan, f.approved); const original = f.capability.selectorFor;
  let getterReads = 0;
  f.capability.selectorFor = (history, item) => {
    const selector = original(history, item);
    if (!f.writes.length || item.itemKey !== 'B') return selector;
    if (issue === 'accessor') Object.defineProperty(selector, 'expectedNumber', { enumerable: true, get() {
      getterReads++; return getterReads === 1 ? item.number : item.number + 20;
    } });
    if (issue === 'hidden extra') Object.defineProperty(selector, 'unapproved', { value: 'hidden' });
    if (issue === 'custom prototype') Object.setPrototypeOf(selector, { unapproved: 'inherited' });
    if (issue === 'symbol') Object.defineProperty(selector, Symbol('unapproved'), { value: 'hidden' });
    if (issue === 'hidden field') Object.defineProperty(selector, 'expectedNumber', { value: item.number, enumerable: false });
    if (issue === 'undefined condition') selector.precondition = undefined;
    return selector;
  };
  const h = workerHarness('apply', { clock: f.clock, openConnection: async () => f.connection, adapters: { purge_versions: f.adapter } },
    { plan: f.plan, approvalDigest: f.approved.approvalDigest, startCutoffWallMs: 121000 }, (frame, send, input) => {
      const identity = { approvalDigest: frame.approvalDigest, index: frame.index, itemKey: frame.itemKey };
      if (frame.kind === 'intent') {
        if (frame.index !== 0) { input.end(); return; } // RED must never grant the malformed selector.
        ledger.grant(frame); send('permit', { ...identity, binding: frame.binding, intentSeq: frame.seq, startCutoffWallMs: 121000 });
      }
      if (frame.kind === 'evidence') {
        const { v, kind, runId, seq, ...evidence } = frame;
        expect([v, kind, runId]).toEqual([1, 'evidence', 'inert-worker']);
        ledger.record(evidence); send('recorded', { ...identity, evidenceSeq: seq });
      }
    });
  await h.promise;
  expect(h.frames.filter(frame => frame.kind === 'intent').map(frame => frame.itemKey)).toEqual(['C']);
  expect(h.frames.filter(frame => frame.kind === 'evidence').map(frame => [frame.itemKey, frame.event])).toEqual([
    ['C', 'purge_ack'], ['C', 'purge_absent'], ['B', 'not_sent'],
  ]);
  expect(ledger.finish('READ_FAILED', f.now)).toMatchObject({ complete: false, rows: [
    { status: 'DELETED', verification: 'verified_absent' }, { status: 'FAILED', dispatch: 'not_sent' }, { status: 'NOT ATTEMPTED' },
  ] });
  expect(getterReads).toBe(0); expect(f.attempts).toHaveLength(1); expect(f.writes.map(row => row.itemKey)).toEqual(['C']);
});

test.each(['page accessor', 'page hidden', 'page prototype', 'page symbol', 'envelope accessor', 'keeper accessor', 'snapshot accessor',
  'next accessor', 'array accessor', 'array hidden', 'unexpected nested metadata', 'nested page scalar'])('round2 rejects raw %s without invoking or traversing it', async issue => {
  const f = fixture({ limit: issue === 'next accessor' ? 1 : 25 }); let touches = 0;
  f.editRead = response => {
    const accessor = (object, key, value) => Object.defineProperty(object, key, { enumerable: true, get() { touches++; return value; } });
    if (issue === 'page accessor') accessor(response.page, 'title', 'History');
    if (issue === 'page hidden') Object.defineProperty(response.page, 'unapproved', { value: 'hidden' });
    if (issue === 'page prototype') Object.setPrototypeOf(response.page, { unapproved: 'inherited' });
    if (issue === 'page symbol') Object.defineProperty(response.page, Symbol('unapproved'), { value: 'hidden' });
    if (issue === 'envelope accessor') accessor(response, 'page', response.page);
    if (issue === 'keeper accessor') accessor(response.keeper, 'number', 4);
    if (issue === 'snapshot accessor') accessor(response.snapshots[0], 'number', 3);
    if (issue === 'next accessor' && response.next) accessor(response.next, 'start', response.next.start);
    if (issue === 'array accessor') accessor(response.snapshots, '0', response.snapshots[0]);
    if (issue === 'array hidden') Object.defineProperty(response.snapshots, 'unapproved', { value: 'hidden' });
    if (issue === 'unexpected nested metadata' || issue === 'nested page scalar') {
      const nested = {}; Object.defineProperty(nested, 'read', { enumerable: true, get() { touches++; return 'do not traverse'; } });
      if (issue === 'unexpected nested metadata') response.page.unapproved = nested;
      else response.page.title = nested;
    }
  };
  await expect(f.adapter.plan(normalized, await connection(f))).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(touches).toBe(0); expect(f.reads.map(r => r.start)).toEqual([0]); expect(f.attempts).toEqual([]);
});

function workerHarness(role, deps, init, onFrame) {
  const input = new PassThrough(); const output = new PassThrough(); const frames = []; let seq = 0;
  const send = (kind, fields = {}) => input.write(encodeFrame({ ...fields, v: 1, kind, runId: 'inert-worker', seq: ++seq }));
  const reader = createFrameReader({ lane: 'control', onFault: error => { throw error; }, onFrame(frame) {
    frames.push(frame);
    if (frame.kind === 'hello') send(role === 'plan' ? 'init_plan' : 'init_apply', init);
    onFrame?.(frame, send, input);
  } });
  output.on('data', reader.push);
  const promise = (role === 'plan' ? runPlanWorker : runApplyWorker)({ input, output,
    env: { PI_BULK_ROLE: role, PI_BULK_RUN_ID: 'inert-worker', PI_BULK_SCOPE_KEY: 'a'.repeat(64) } }, deps);
  return { promise, frames };
}

test('production worker handler returns unsupported without history probe, plan or write', async () => {
  const f = fixture();
  const h = workerHarness('plan', { clock: f.clock, openConnection: () => connection(f, 'plan', []) }, { normalized, policy });
  await h.promise;
  expect(h.frames.map(frame => frame.kind)).toEqual(['hello', 'configured', 'stopped']);
  expect(h.frames[2].reason).toBe('UNSUPPORTED_PURGE_IDENTITY');
  expect(f.reads).toEqual([]); expect(f.attempts).toEqual([]); expect(f.writes).toEqual([]);
});

test('production apply handler cannot authorize even a sealed synthetic history plan', async () => {
  const f = await prepared();
  const h = workerHarness('apply', { clock: f.clock, openConnection: async () => f.connection },
    { plan: f.plan, approvalDigest: f.approved.approvalDigest, startCutoffWallMs: 121000 });
  await h.promise;
  expect(h.frames.map(frame => frame.kind)).toEqual(['hello', 'configured', 'stopped']);
  expect(h.frames[2].reason).toBe('UNSUPPORTED_PURGE_IDENTITY');
  expect(f.reads).toEqual([]); expect(f.attempts).toEqual([]); expect(f.writes).toEqual([]);
});

test('worker waits for both host ACKs per approved token before next intent and clean done', async () => {
  const f = await prepared(); const ledger = createLedger(f.plan, f.approved);
  const h = workerHarness('apply', { clock: f.clock, openConnection: async () => f.connection, adapters: { purge_versions: f.adapter } },
    { plan: f.plan, approvalDigest: f.approved.approvalDigest, startCutoffWallMs: 121000 }, (frame, send) => {
      const identity = { approvalDigest: frame.approvalDigest, index: frame.index, itemKey: frame.itemKey };
      if (frame.kind === 'intent') {
        ledger.grant(frame);
        send('permit', { ...identity, binding: frame.binding, intentSeq: frame.seq, ...(frame.index === 0 ? { startCutoffWallMs: 121000 } : {}) });
      }
      if (frame.kind === 'evidence') {
        const { v, kind, runId, seq, ...evidence } = frame;
        expect([v, kind, runId]).toEqual([1, 'evidence', 'inert-worker']);
        ledger.record(evidence); send('recorded', { ...identity, evidenceSeq: seq });
      }
    });
  await h.promise;
  expect(h.frames.filter(frame => frame.kind === 'evidence').map(frame => [frame.itemKey, frame.event])).toEqual([
    ['C', 'purge_ack'], ['C', 'purge_absent'], ['B', 'purge_ack'], ['B', 'purge_absent'], ['A', 'purge_ack'], ['A', 'purge_absent'],
  ]);
  expect(h.frames.at(-1).kind).toBe('done'); expect(ledger.finish('DONE', f.now).complete).toBe(true);
  expect(f.reads).toHaveLength(7); expect(f.writes).toEqual([{ itemKey: 'C', at: 0 }, { itemKey: 'B', at: 1000 }, { itemKey: 'A', at: 2000 }]);
});

test('real worker death after purge_ack retains host acknowledgment and never verifies or advances', async () => {
  const f = await prepared(); const ledger = createLedger(f.plan, f.approved); let permitSeq;
  const h = workerHarness('apply', { clock: f.clock, openConnection: async () => f.connection, adapters: { purge_versions: f.adapter } },
    { plan: f.plan, approvalDigest: f.approved.approvalDigest, startCutoffWallMs: 121000 }, (frame, send, input) => {
      if (frame.kind === 'intent') {
        ledger.grant(frame); permitSeq = 2;
        send('permit', { approvalDigest: frame.approvalDigest, index: frame.index, itemKey: frame.itemKey, binding: frame.binding,
          intentSeq: frame.seq, startCutoffWallMs: 121000 });
      }
      if (frame.kind === 'evidence') {
        expect(frame.permitSeq).toBe(permitSeq);
        const { v, kind, runId, seq, ...evidence } = frame;
        expect([v, kind, runId, seq]).toEqual([1, 'evidence', 'inert-worker', frame.seq]);
        ledger.record(evidence); input.end(); // Host accepted ACK evidence; no recorded ACK reaches worker.
      }
    });
  await h.promise;
  expect(h.frames.filter(frame => frame.kind === 'evidence').map(frame => frame.event)).toEqual(['purge_ack']);
  expect(ledger.finish('WORKER_DIED', 0)).toMatchObject({ complete: false, rows: [
    { status: 'DELETED', verification: 'acknowledged' }, { status: 'NOT ATTEMPTED' }, { status: 'NOT ATTEMPTED' },
  ] });
  expect(f.writes.map(row => row.itemKey)).toEqual(['C']);
});
