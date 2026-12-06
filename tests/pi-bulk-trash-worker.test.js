const { spawn } = require('node:child_process');
const path = require('node:path');
const { createBulkSupervisor } = require('../lib/pi/bulk/supervisor');
const { sealPlan, deriveApproval } = require('../lib/pi/bulk/contract');
const { DEFAULT_LIMITS } = require('../lib/pi/write-authorization');
const trash = require('../lib/pi/bulk/trash');
const root = path.resolve(__dirname, '..');
const preload = require.resolve('./fixtures/pi-bulk-child-preload.cjs');
const normalized = { operation: 'trash', pageIds: ['301', '302', '303'] };
const policy = { spaces: ['ENG'], limits: DEFAULT_LIMITS };
const marker = 'inert-fixture-private-marker';
const { testPermission } = require('./fixtures/pi-bulk-permission.cjs');
function harness(mode) {
  const children = []; const wires = []; const progress = [];
  const options = { env: { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG', NODE_OPTIONS: 'forbidden' },
    ...(mode === 'missing-binding' ? {} : { permission: testPermission('trash', { mode }) }),
    projectRoot: root, onProgress: event => progress.push(event) };
  const supervisor = createBulkSupervisor({ packageRoot: root, spawn(exe, argv, opts) {
    const role = children.length ? 'apply' : 'plan';
    expect(children.every(c => c.closed)).toBe(true);
    expect([exe, argv, opts.shell, opts.cwd]).toEqual([process.execPath, [path.join(root, `lib/pi/bulk/${role}-worker.js`)], false, root]);
    const binding = mode === 'missing-binding' ? [] : ['PI_BULK_GENERATION', 'PI_BULK_PERMISSION'];
    expect(Object.keys(opts.env).sort()).toEqual([...binding, 'PI_BULK_ROLE', 'PI_BULK_RUN_ID', 'PI_BULK_SCOPE_KEY'].sort());
    const child = spawn(exe, ['--require', preload, ...argv], { ...opts, env: { ...opts.env, FIXTURE_CASE: mode }, stdio: [...opts.stdio, 'pipe'] });
    const rec = { trace: '', stdout: '', closed: false }; children.push(rec);
    child.stdio[4].on('data', b => { rec.trace += b; });
    child.stdout.on('data', b => { rec.stdout += b; }); child.stdio[3].on('data', b => wires.push(String(b)));
    child.once('close', () => { rec.closed = true; });
    return child;
  } });
  const plan = (requested = normalized) => supervisor.plan({ ...options, normalized: requested, policy });
  async function run() {
    const frozen = sealPlan({ planId: 'fixture', issuedAt: Date.now(), normalized, policy, draft: await plan() });
    return supervisor.apply({ ...options, plan: frozen, approved: deriveApproval(frozen, normalized.pageIds),
      startDeadlineMonoMs: performance.now() + 120000, assertPermit() {} });
  }
  return { children, run, plan, wires, progress };
}
const lines = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

test('a production worker ignores legacy env grants without a parent permission binding', async () => {
  const h = harness('missing-binding');
  await expect(h.plan()).rejects.toThrow();
  expect(lines(h.children[0].trace)).toEqual([]);
});

test('production worker independently refuses purge before config or reads, even with a signed fixture context', async () => {
  const h = harness('pin');
  await expect(h.plan({ operation: 'purge_versions', pageId: '301' })).rejects.toMatchObject({ code: 'UNSUPPORTED_PURGE_IDENTITY' });
  expect(lines(h.children[0].trace)).toEqual([]);
});

test.each(['pin', 'unpin', 'auth', 'swap', 'credential-swap', 'drift'])('two_worker_child_first_trash_requires_exact_proof: %s', async mode => {
  const h = harness(mode); const result = await h.run();
  expect(h.children).toHaveLength(2);
  const [plan, apply] = h.children.map(c => lines(c.trace));
  expect(plan[0]).toEqual(['config']); expect(apply[0]).toEqual(['config']);
  expect(plan.slice(1).every(([method]) => method === 'get')).toBe(true);
  expect(plan.some(([,url]) => url === '/server-information')).toBe(mode === 'unpin');
  const bindingDrift = ['swap', 'credential-swap'].includes(mode);
  expect(h.children.map(c => lines(c.stdout).slice(0, 2).map(f => f.kind))).toEqual([['hello', 'configured'],
    ['hello', bindingDrift ? 'stopped' : 'configured']]);
  if (bindingDrift) expect(apply).toEqual([['config']]);
  expect(JSON.stringify([h.children, result, h.wires, h.progress])).not.toContain(marker);
  const mutations = apply.filter(([method,,params]) => method === 'delete' || params?.status === 'any' || method === 'post');
  const ids = bindingDrift || mode === 'drift' ? [] : mode === 'auth' ? ['302','303'] : ['302','303','301'];
  expect(mutations).toEqual(ids.flatMap(id => [['delete', `/content/${id}`, { status: 'current' }], ['get', `/content/${id}`, { status: 'any', expand: 'space' }]]));
  expect(result.rows.map(r => r.status)).toEqual(!ids.length ? Array(3).fill('NOT ATTEMPTED') : mode === 'auth' ? ['TRASHED','UNKNOWN','NOT ATTEMPTED'] : Array(3).fill('TRASHED'));
  expect(result.complete).toBe(ids.length === 3);
  if (ids.length === 3) expect(result.stopCode).toBe('DONE');
});
test.each(['readonly', 'cloud', 'cloud-host', 'v2', 'badpin', 'secret', 'cookie-value'])('planning refuses %s without leaking or fallback', async mode => {
  const h = harness(mode); await expect(h.plan()).rejects.toThrow();
  const c = h.children[0]; expect(c.stdout).not.toContain(marker);
  if (!['secret', 'cookie-value'].includes(mode)) expect(lines(c.trace)).toEqual([['config']]);
});

test.each(['missing-status', 'wrong-status', 'malformed-status', 'status-timeout'])('worker rejects real %s evidence and never dispatches the following item', async mode => {
  const h = harness(mode); const result = await h.run();
  const trace = lines(h.children[1].trace);
  expect(trace.filter(([method]) => method === 'delete').map(([, url]) => url)).toEqual(['/content/302', '/content/303']);
  expect(trace.filter(([method, url, params]) => method === 'get' && url === '/content/303' && params?.status === 'any')).toHaveLength(2);
  expect(result.rows.map(row => row.status)).toEqual(['TRASHED', 'UNKNOWN', 'NOT ATTEMPTED']);
  expect(JSON.stringify([result, h.children])).not.toContain(marker);
}, 8000);

test('a new live child after both confirmed deletes blocks the approved parent', async () => {
  const h = harness('late-child'); const result = await h.run();
  const apply = lines(h.children[1].trace);
  expect(apply.filter(([method]) => method === 'delete').map(([, url]) => url)).toEqual(['/content/302', '/content/303']);
  expect(result.rows).toMatchObject([
    { pageId: '302', status: 'TRASHED' }, { pageId: '303', status: 'TRASHED' },
    { pageId: '301', status: 'FAILED', dispatch: 'not_sent', reason: 'ITEM_CHANGED' },
  ]);
});

test.each([[200,'missing'],[204,'wrong'],[404,'malformed'],[429,'current'],[undefined,'timeout'],[204,'aborted'],[204,'late-proof']])('DELETE %s then %s is never proof of trash', async (status, mode) => {
  let now = 0; const attempts = []; const ac = new AbortController(); const evidence = [];
  const target = { id: '303', title: 'Page', spaceKey: 'ENG', parentId: '301', version: 1, childIds: [], instance: 'a'.repeat(64), apiBase: 'b'.repeat(64) };
  const item = { id: '303', itemKey: '303', title: 'Page', spaceKey: 'ENG', parentId: '301', version: 1, childIds: [], type: 'page', status: 'current' };
  const scope = { deploymentKey: target.instance };
  const send = jest.fn(async () => ({ sent: true, httpStatus: status }));
  const connection = { scopeFor: () => scope, bindMutation: () => send, read: async spec => {
    if (spec.kind === 'inspectTrash') return target;
    expect(spec.target).toMatchObject({ id: '303', instance: target.instance, apiBase: target.apiBase }); attempts.push(now);
    if (mode === 'aborted') ac.abort();
    if (mode === 'late-proof') { now = 30001; return { id: '303', state: 'trashed' }; }
    return { id: '303', state: mode === 'current' ? 'current' : 'unverified' };
  } };
  const state = await trash.recheck({ draft: { scope } }, { rows: [item] }, connection, ac.signal);
  await expect(trash.executeItem({ item, state, connection, signal: ac.signal, clock: { monoMs: () => now, sleep: async ms => { now += ms; } },
    requestPermit: async () => ({}), recordEvidence: async event => evidence.push(event) })).rejects.toThrow();
  expect(evidence).toEqual([{ event: 'settled', outcome: mode === 'current' ? 'current' : 'unknown', reason: mode === 'current' ? 'STILL_CURRENT' : mode === 'aborted' ? 'ABORTED' : 'UNVERIFIED', ...(status === undefined ? {} : { httpStatus: status }) }]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(attempts).toEqual(['aborted', 'late-proof'].includes(mode) ? [0] : [0,3000,6000,9000,12000,15000,18000,21000,24000,27000]);
});
