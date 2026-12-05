const MockAdapter = require('axios-mock-adapter');
const ConfluenceClient = require('../lib/confluence-client');

let client;
let http;
const page = { id: '123', type: 'page', status: 'current', title: 'Draft', version: { number: 4 }, space: { key: 'ENG' }, ancestors: [{ id: '456', title: 'Runbooks' }] };

beforeEach(() => {
  client = new ConfluenceClient({ domain: 'wiki.example.test', token: 'mock' });
  http = new MockAdapter(client.client, { onNoMatch: 'throwException' });
  http.onGet('/server-information').reply(200, { version: '9.2.0', buildNumber: 9000, baseUrl: 'https://wiki.example.test' });
});

function fixture(target = page, children = { results: [], size: 0, start: 0, limit: 1, _links: {} }, headers) {
  http.onGet('/content/123', { params: { status: 'current', expand: 'space,version,ancestors' } }).reply(200, target);
  http.onGet('/content/123/child/page').reply(200, children, headers);
}

function adapter() { return require('../lib/pi/trash-target'); }

test('identifies an exact current leaf and executes only a non-purge Data Center request', async () => {
  fixture();
  const { inspectTrashTarget, executeTrashTarget } = adapter();
  const target = await inspectTrashTarget(client, '123');
  expect(target).toEqual({ id: '123', title: 'Draft', spaceKey: 'ENG', version: 4, parentId: '456', instance: expect.stringMatching(/^[a-f0-9]{64}$/), apiBase: expect.stringMatching(/^[a-f0-9]{64}$/), childIds: [] });
  http.onDelete('/content/123', { params: { status: 'current' } }).reply(200);
  await expect(executeTrashTarget(client, '123', adapter().trashTargetFingerprint(target))).resolves.toEqual({ id: '123', dispatch: 'sent', httpStatus: 200 });
  expect(http.history.delete).toHaveLength(1);
  expect(http.history.delete[0]).toMatchObject({ maxRedirects: 0 });
});

test.each([
  [{ results: [{ id: '123' }], size: 1, start: 0, limit: 1 }, undefined],
  [{ results: [{ id: '777' }, { id: '777' }], size: 2, start: 0, limit: 20 }, undefined],
  [{ results: [{ id: '777' }, { id: '888' }], size: 2, start: 0, limit: 1 }, undefined],
  [{ size: 0, start: 0, limit: 1 }, undefined],
  [{ results: [], size: 1, start: 0, limit: 1 }, undefined],
  [{ results: [], size: 0, start: 0, limit: 0 }, undefined],
  [{ results: [], size: 0, start: 0, limit: 1, _links: { next: '/next' } }, undefined],
  [{ results: [], size: 0, start: 0, limit: 1 }, { Link: '</next>; rel="next"' }],
])('does not trust unverified leaf evidence: %j', async (children, headers) => {
  fixture(page, children, headers);
  await expect(adapter().inspectTrashTarget(client, '123')).rejects.toThrow();
  expect(http.history.delete).toHaveLength(0);
});

test.each([{ id: '321' }, { type: 'blogpost' }, { status: 'trashed' }, { ancestors: undefined }, { space: undefined }, { version: {} }])('refuses invalid target metadata: %j', async (change) => {
  fixture({ ...page, ...change });
  await expect(adapter().inspectTrashTarget(client, '123')).rejects.toThrow();
});

const pin = { apiBaseUrl: 'https://wiki.example.test/rest/api', version: '7.13.8' };

test('uses the verified pin during both inspection and execution without a server-information request', async () => {
  fixture();
  http.onGet('/server-information').reply(403);
  const { inspectTrashTarget, executeTrashTarget } = adapter();
  const target = await inspectTrashTarget(client, '123', pin);
  http.onDelete('/content/123', { params: { status: 'current' } }).reply(200);
  await expect(executeTrashTarget(client, '123', adapter().trashTargetFingerprint(target), pin)).resolves.toEqual({ id: '123', dispatch: 'sent', httpStatus: 200 });
  expect(http.history.get.map(({ url }) => url)).toEqual(['/content/123', '/content/123/child/page', '/content/123', '/content/123/child/page']);
});

test.each([
  [{ apiBaseUrl: 'https://other.example.test/rest/api', version: '7.13.8' }, 'auto'],
  [{ apiBaseUrl: 'https://wiki.example.test/wiki/rest/api', version: '7.13.8' }, 'auto'],
  [{ apiBaseUrl: 'http://wiki.example.test/rest/api', version: '7.13.8' }, 'auto'],
  [{ ...pin, version: '7.13.9' }, 'auto'], [null, 'auto'], [pin, 'v2'],
])('refuses an invalid or incompatible profile pin %j without probing the server', async (candidate, pageApi) => {
  client.pageApi = pageApi;
  await expect(adapter().inspectTrashTarget(client, '123', candidate)).rejects.toMatchObject({
    code: pageApi === 'v2' ? 'UNSUPPORTED_PAGE_API' : 'DATA_CENTER_PIN_INVALID',
  });
  expect(http.history.get).toHaveLength(0);
});

test.each(['tenant.atlassian.net/wiki', 'api.atlassian.com/wiki', 'tenant.atlassian.net./wiki'])(
  'rejects a pinned Cloud hostname even when the saved domain includes a context path: %s', async (domain) => {
    client = new ConfluenceClient({ domain, apiPath: '/rest/api', token: 'mock', pageApi: 'auto' });
    http = new MockAdapter(client.client, { onNoMatch: 'throwException' });
    fixture();
    await expect(adapter().inspectTrashTarget(client, '123', { ...pin, apiBaseUrl: client.baseURL }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_PAGE_API' });
    expect(http.history.get).toHaveLength(0);
  },
);

test('fails closed without Data Center build evidence', async () => {
  http.onGet('/server-information').reply(200, { version: 'cloud' });
  await expect(adapter().inspectTrashTarget(client, '123')).rejects.toThrow(/Data Center/);
  expect(http.history.get).toHaveLength(1);
});

test('inspects complete direct children but never trashes the parent until it is a leaf', async () => {
  fixture(page, { results: [{ id: '800' }, { id: '700' }], size: 2, start: 0, limit: 20 });
  const { inspectTrashTarget, executeTrashTarget, trashTargetFingerprint } = adapter();
  const target = await inspectTrashTarget(client, '123');
  expect(target.childIds).toEqual(['700', '800']);
  expect(http.history.get.at(-1).params.limit).toBe(20);
  const expected = trashTargetFingerprint(target);
  http.onDelete('/content/123', { params: { status: 'current' } }).reply(200);
  await expect(executeTrashTarget(client, '123', expected)).resolves.toEqual({ id: '123', dispatch: 'not_sent', reason: 'TARGET_CHANGED' });
  expect(http.history.delete).toHaveLength(0);
  fixture();
  await expect(executeTrashTarget(client, '123', expected)).resolves.toEqual({ id: '123', dispatch: 'sent', httpStatus: 200 });
  expect(http.history.delete).toHaveLength(1);
});

test.each([
  [200, { Link: '</more>; rel="alternate next"' }],
  [200, { Link: '</more>; rel="next alternate"' }],
  [206, {}],
  [200, { 'Content-Range': 'items 0-0/10' }],
])('refuses to write when empty child evidence is partial (HTTP %s %j)', async (status, headers) => {
  fixture();
  const { inspectTrashTarget, executeTrashTarget, trashTargetFingerprint } = adapter();
  const expected = trashTargetFingerprint(await inspectTrashTarget(client, '123'));
  http.onGet('/content/123/child/page').reply(status, { results: [], size: 0, start: 0, limit: 20 }, headers);
  await expect(inspectTrashTarget(client, '123')).rejects.toMatchObject({ code: expect.stringMatching(/^CHILD/) });
  await expect(executeTrashTarget(client, '123', expected)).resolves.toEqual({ id: '123', dispatch: 'not_sent', reason: 'TARGET_CHANGED' });
  expect(http.history.delete).toHaveLength(0);
});

test('a changed parent invalidates the approved target before dispatch', async () => {
  const { inspectTrashTarget, executeTrashTarget } = adapter();
  fixture();
  const expected = adapter().trashTargetFingerprint(await inspectTrashTarget(client, '123'));
  fixture({ ...page, ancestors: [{ id: '888' }] });
  await expect(executeTrashTarget(client, '123', expected)).resolves.toEqual({ id: '123', dispatch: 'not_sent', reason: 'TARGET_CHANGED' });
  expect(http.history.delete).toHaveLength(0);
});

test.each([
  [403, 'sent', 'HTTP_ERROR', 403], [429, 'sent', 'HTTP_ERROR', 429], [503, 'sent', 'HTTP_ERROR', 503],
  [204, 'sent', undefined, 204], ['network', 'unknown', 'TRANSPORT_ERROR', undefined],
  ['timeout', 'unknown', 'HTTP_TIMEOUT', undefined], ['html-200', 'sent', undefined, 200],
  ['error-json-200', 'sent', undefined, 200],
])('reports dispatch and diagnostics for HTTP %s without treating it as confirmation', async (code, dispatch, reason, httpStatus) => {
  const { inspectTrashTarget, executeTrashTarget } = adapter();
  fixture();
  const expected = adapter().trashTargetFingerprint(await inspectTrashTarget(client, '123'));
  const deleteStub = http.onDelete('/content/123');
  if (code === 'network') deleteStub.networkError();
  else if (code === 'timeout') deleteStub.timeout();
  else if (code === 'html-200') deleteStub.reply(200, '<html>Sign in</html>', { 'Content-Type': 'text/html' });
  else if (code === 'error-json-200') deleteStub.reply(200, { error: 'not applied' }, { 'Content-Type': 'application/json' });
  else deleteStub.reply(code);
  await expect(executeTrashTarget(client, '123', expected)).resolves.toEqual({ id: '123', dispatch, ...(reason ? { reason } : {}), ...(httpStatus === undefined ? {} : { httpStatus }) });
  expect(http.history.delete).toHaveLength(1);
});

const statusQuery = { params: { status: 'any', expand: 'space' } };
const { stableFingerprint } = require('../lib/pi/preflight');
const pinnedInstance = stableFingerprint([pin.apiBaseUrl, 'pinned-data-center-v1', pin.version]);
const approvedStatus = { id: '123', instance: pinnedInstance, apiBase: stableFingerprint(pin.apiBaseUrl), spaceKey: 'ENG' };

test.each([
  [200, { ...page, status: 'trashed' }, 'application/json; charset=UTF-8', 'trashed'],
  [200, page, 'application/json', 'current'],
  [200, { ...page, status: 'trashed', id: '999' }, 'application/json', 'unverified'],
  [200, { ...page, status: 'trashed', space: { key: 'OTHER' } }, 'application/json', 'unverified'],
  [200, { ...page, status: 'trashed', type: 'blogpost' }, 'application/json', 'unverified'],
  [200, { ...page, status: undefined }, 'application/json', 'unverified'],
  [200, { ...page, status: 'trashed' }, 'text/html', 'unverified'],
  [404, { error: 'mock missing' }, 'application/json', 'unverified'],
  [403, { error: 'mock forbidden' }, 'application/json', 'unverified'],
  [429, { error: 'mock throttled' }, 'application/json', 'unverified'],
])('one scoped status read reports HTTP %s as %s only when trustworthy', async (status, body, contentType, state) => {
  http.onGet('/content/123', statusQuery).reply(status, body, { 'Content-Type': contentType });
  const result = await adapter().readTrashStatus(client, approvedStatus, pin);
  expect(result).toMatchObject({ id: '123', state });
  if (status !== 200) expect(result).toMatchObject({ reason: 'STATUS_HTTP_ERROR', httpStatus: status });
  expect(http.history.get).toHaveLength(1);
  expect(http.history.get[0]).toMatchObject({ ...statusQuery, maxRedirects: 0, confluenceNoRetry: true });
  expect(http.history.delete).toHaveLength(0);
});

test('rejects a changed API base before even probing unpinned instance information', async () => {
  const original = new ConfluenceClient({ domain: 'other.example.test', token: 'mock' });
  const changed = new MockAdapter(original.client, { onNoMatch: 'throwException' });
  await expect(adapter().readTrashStatus(original, approvedStatus)).resolves.toMatchObject({
    id: '123', state: 'unverified', reason: 'STATUS_INSTANCE_UNVERIFIED',
  });
  expect(changed.history.get).toHaveLength(0);
});

test('does not read the target when the approved instance does not match the effective profile', async () => {
  await expect(adapter().readTrashStatus(client, { ...approvedStatus, instance: 'f'.repeat(64) }, pin)).resolves.toMatchObject({
    id: '123', state: 'unverified', reason: 'STATUS_INSTANCE_UNVERIFIED',
  });
  expect(http.history.get).toHaveLength(0);
});
