const { inspectTrashBatch, describeTrashPlan, executeTrashBatch } = require('../lib/pi/batch-trash');

function page(id, parentId, childIds) {
  return { id, title: `Test ${id}`, spaceKey: 'ENG', parentId, version: 7, instance: 'a'.repeat(64), apiBase: 'c'.repeat(64), expected: 'b'.repeat(64), childIds };
}

const tree = [page('100', null, ['200', '300']), page('200', '100', ['400']), page('300', '100', []), page('400', '200', [])];
const ids = tree.map(row => row.id);
const spaces = new Set(['ENG']);
const env = { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG' };
const inspect = (rows) => (_operation, { pageId }) => ({ json: rows.find(row => row.id === pageId), truncated: false });

test.each([[tree], [tree.slice(0, 1)]])('blocks review of a selected parent with an unselected or missing child', (candidates) => {
  expect(() => describeTrashPlan(candidates, ['100'])).toThrow(/parent 100.*child.*200/i);
});

test('only selects explicit rows and orders each descendant before its parent', () => {
  const extra = page('500', null, []);
  const plan = describeTrashPlan([...tree, extra], ids);
  expect(plan.rows.map(row => row.id)).toEqual(['400', '200', '300', '100']);
  expect(plan.phrase).toMatch(/^TRASH 4 PAGES IN ENG [0-9A-F]{8}$/);
});

test.each([
  [page('100', null, ['200', '200']), page('200', '100', [])],
  [page('100', null, ['200']), page('200', '300', [])],
  [page('100', null, []), page('200', '100', [])],
  [page('100', '200', ['200']), page('200', '100', ['100'])],
  [page('100', null, ['999']), page('200', null, ['999']), page('300', null, [])],
])('rejects duplicate, inconsistent, or cyclic child evidence before issuing a preview', async (...rows) => {
  await expect(inspectTrashBatch(rows.map(row => row.id), inspect(rows), spaces)).rejects.toMatchObject({ code: 'TRASH_TARGET_UNVERIFIED' });
});

function observed(id, state, httpStatus) {
  return { json: { id, state, ...(httpStatus === undefined ? {} : { reason: 'STATUS_HTTP_ERROR', httpStatus }) }, truncated: false };
}

function execute(plan, run) {
  return executeTrashBatch({ plan, run, env, now: () => 0, expiresAt: 300000 });
}

test('a new child detected after confirmation prevents the first write', async () => {
  const plan = describeTrashPlan(tree, ids);
  const fresh = tree.map(row => row.id === '100' ? { ...row, childIds: ['200', '300', '500'] } : row);
  const run = jest.fn(inspect(fresh));
  const result = await execute(plan, run);
  expect(result.code).toBe('STALE_PREFLIGHT');
  expect(run.mock.calls.map(([operation]) => operation)).toEqual(Array(4).fill('confluence_trash_page_inspect'));
});

test('an expired preview reports expiry without starting progress, the runner or any write', async () => {
  const run = jest.fn();
  const progress = jest.fn();
  const plan = describeTrashPlan(tree, ids);
  const result = await executeTrashBatch({ plan, run, env, now: () => 300000, expiresAt: 300000, progress });
  expect(result).toMatchObject({ code: 'EXPIRED_APPROVAL', results: ['400', '200', '300', '100'].map(id => ({ id, status: 'not attempted' })) });
  expect(run).not.toHaveBeenCalled();
  expect(progress).not.toHaveBeenCalled();
});

test('reports elapsed time for rechecks and writes, counts only confirmed IDs, and stops its heartbeat', async () => {
  jest.useFakeTimers({ now: 1000 });
  try {
    const plan = describeTrashPlan(tree, ids);
    const updates = [];
    const run = (operation, input) => {
      if (operation === 'confluence_trash_page_inspect') {
        const result = inspect(tree)(operation, input);
        if (input.pageId !== '400') return result;
        return new Promise(resolve => setTimeout(() => resolve(result), 2500));
      }
      if (operation === 'confluence_trash_page_status') return input.pageId === '400' ? observed('400', 'trashed') : observed('200', 'unverified', 403);
      if (input.pageId === '400') return new Promise(resolve => setTimeout(() => resolve({ json: { id: '400', dispatch: 'sent' }, truncated: false }), 2500));
      if (input.pageId === '200') return new Promise((_resolve, reject) => setTimeout(() => reject(Object.assign(new Error('private failure payload'), { code: 'UNKNOWN_RESULT', reason: 'CLI_DEADLINE' })), 3000));
      throw new Error('sibling or ancestor must not start');
    };
    const pending = executeTrashBatch({ plan, run, env, now: Date.now, expiresAt: 300000, pageTimeoutMs: 30000, progress: update => updates.push(update) });
    await jest.advanceTimersByTimeAsync(8000);
    const outcome = await pending;
    expect(updates).toContainEqual(expect.stringMatching(/0\/4 confirmed trashed[\s\S]*Rechecking approved page 400.*2(?:\.0)?s elapsed/));
    expect(updates).toContainEqual(expect.stringMatching(/0\/4 confirmed trashed[\s\S]*Checking and trashing page 400.*2(?:\.0)?s elapsed.*30(?:\.0)?s CLI limit[\s\S]*3 not started/));
    expect(updates).toContainEqual(expect.stringMatching(/1\/4 confirmed trashed · IDs: 400[\s\S]*Checking and trashing page 200.*2(?:\.0)?s elapsed[\s\S]*2 not started/));
    expect(outcome.results).toMatchObject([
      { id: '400', status: 'trashed', elapsedMs: 2500 },
      { id: '200', status: 'unknown', elapsedMs: 3000, dispatchReason: 'CLI_DEADLINE', reason: 'STATUS_HTTP_ERROR' },
      { id: '300', status: 'not attempted' }, { id: '100', status: 'not attempted' },
    ]);
    expect(JSON.stringify(outcome)).not.toContain('private failure payload');
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test.each([200, 204])('only starts a sibling or parent after positive read-back, even after HTTP %s', async (httpStatus) => {
  jest.useFakeTimers();
  try {
    const plan = describeTrashPlan(tree, ids);
    const events = [];
    const responses = [observed('400', 'unverified', 404), observed('400', 'current'), observed('400', 'trashed')];
    const pending = execute(plan, (operation, input) => {
      const { pageId } = input;
      if (operation === 'confluence_trash_page_inspect') return inspect(tree)(operation, input);
      if (operation === 'confluence_trash_page_status') {
        events.push('get:' + pageId);
        if (pageId === '400') return responses.shift();
        return observed(pageId, 'trashed');
      }
      events.push('delete:' + pageId);
      return { json: { id: pageId, dispatch: 'sent', httpStatus } };
    });
    await jest.advanceTimersByTimeAsync(5000);
    expect(events).toEqual(['delete:400', 'get:400', 'get:400']);
    await jest.advanceTimersByTimeAsync(1000);
    expect((await pending).results.map(row => row.status)).toEqual(Array(4).fill('trashed'));
    expect(events).toEqual(['delete:400', 'get:400', 'get:400', 'get:400', 'delete:200', 'get:200', 'delete:300', 'get:300', 'delete:100', 'get:100']);
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

test.each([['current', 'still current'], ['unverified', 'unknown']])('stops after at most ten reads over 30 seconds when the page stays %s', async (state, status) => {
  jest.useFakeTimers();
  try {
    const plan = describeTrashPlan(tree, ids);
    const updates = [];
    const writes = [];
    const reads = [];
    const pending = executeTrashBatch({ plan, env, now: () => 0, expiresAt: 300000, progress: text => updates.push(text), run(operation, { pageId, instance, apiBase, spaceKey }, options) {
      if (operation === 'confluence_trash_page_inspect') return inspect(tree)(operation, { pageId });
      if (operation === 'confluence_trash_page_status') {
        reads.push(performance.now());
        expect({ pageId, instance, apiBase, spaceKey }).toEqual({ pageId: '400', instance: 'a'.repeat(64), apiBase: 'c'.repeat(64), spaceKey: 'ENG' });
        expect(options.timeoutMs).toBeGreaterThan(0);
        expect(options.timeoutMs).toBeLessThanOrEqual(30000 - performance.now());
        return observed(pageId, state, state === 'unverified' ? 404 : undefined);
      }
      writes.push(pageId);
      return { json: { id: pageId, dispatch: 'sent', httpStatus: 204 } };
    } });
    await jest.advanceTimersByTimeAsync(30000);
    const outcome = await pending;
    expect(reads).toEqual([0, 3000, 6000, 9000, 12000, 15000, 18000, 21000, 24000, 27000]);
    expect(writes).toEqual(['400']);
    expect(outcome.results.map(row => row.status)).toEqual([status, 'not attempted', 'not attempted', 'not attempted']);
    expect(updates).toContainEqual(expect.stringMatching(/0\/4 confirmed trashed[\s\S]*400.*10\/10.*27\.0s of 30\.0s/));
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

test('late verification is discarded and the last subprocess gets only the remaining budget', async () => {
  jest.useFakeTimers();
  try {
    const calls = [];
    const plan = describeTrashPlan(tree, ids);
    const pending = execute(plan, (operation, input, options) => {
      if (operation === 'confluence_trash_page_inspect') return inspect(tree)(operation, input);
      calls.push([operation, options?.timeoutMs]);
      if (operation.endsWith('_execute')) return { json: { id: '400', dispatch: 'sent' } };
      const first = options.timeoutMs === 30000;
      return new Promise(resolve => setTimeout(() => resolve(observed('400', first ? 'current' : 'trashed')), first ? 25_000 : 6_000));
    });
    await jest.advanceTimersByTimeAsync(31000);
    expect((await pending).results[0]).toMatchObject({ id: '400', status: 'unknown', reason: 'VERIFICATION_DEADLINE' });
    expect(calls).toEqual([['confluence_trash_page_execute', undefined], ['confluence_trash_page_status', 30000], ['confluence_trash_page_status', 5000]]);
  } finally { jest.useRealTimers(); }
});

test('cancelling between status checks leaves the submitted page unknown without another read or write', async () => {
  jest.useFakeTimers();
  try {
    const controller = new AbortController();
    const plan = describeTrashPlan(tree, ids);
    const calls = [];
    const pending = executeTrashBatch({ plan, env, now: () => 0, expiresAt: 300000, signal: controller.signal, run(operation, input) {
      if (operation === 'confluence_trash_page_inspect') return inspect(tree)(operation, input);
      calls.push(operation);
      return operation === 'confluence_trash_page_status' ? observed(input.pageId, 'current') : { json: { id: input.pageId, dispatch: 'sent' } };
    } });
    await jest.advanceTimersByTimeAsync(100);
    controller.abort();
    expect((await pending).results[0]).toMatchObject({ id: '400', status: 'unknown', reason: 'VERIFICATION_CANCELLED' });
    expect(calls).toEqual(['confluence_trash_page_execute', 'confluence_trash_page_status']);
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

test('an uncertain child stops the batch before either ancestor or its sibling is attempted', async () => {
  const writes = [];
  const plan = describeTrashPlan(tree, ids);
  const run = (operation, input) => {
    if (operation === 'confluence_trash_page_inspect') return inspect(tree)(operation, input);
    if (operation === 'confluence_trash_page_status') return input.pageId === '400' ? observed('400', 'trashed') : observed('200', 'unverified', 403);
    writes.push(input.pageId);
    if (input.pageId === '200') throw Object.assign(new Error('mock timeout'), { code: 'UNKNOWN_RESULT' });
    return { json: { id: input.pageId, dispatch: 'sent' }, truncated: false };
  };
  const { results } = await execute(plan, run);
  expect(writes).toEqual(['400', '200']);
  expect(results).toMatchObject([
    { id: '400', status: 'trashed' }, { id: '200', status: 'unknown' },
    { id: '300', status: 'not attempted' }, { id: '100', status: 'not attempted' },
  ]);
});
