const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const inline = { pageId: '42', content: '<p>Approved replacement</p>', format: 'storage' };
const fixture = {
  domain: 'docs.example.invalid/confluence', token: 'synthetic-bearer-secret',
  authType: 'bearer', cookie: 'session=synthetic-cookie-secret',
  piPermissions: { ENG: ['page.update'] },
};
const record = {
  id: '42', type: 'page', status: 'current', title: 'Unchanged current title',
  space: { id: 700, key: 'ENG', name: 'Engineering' }, version: { number: 5 },
  body: { storage: { representation: 'storage', value: '<p>Old</p>' } },
  _links: { self: 'https://docs.example.invalid/confluence/rest/api/content/42' },
};
const updated = {
  ...record, version: { number: 6 },
  body: { storage: { representation: 'storage', value: '<p>Approved replacement</p>' } },
};

let dir;
let originalEnv;
let createPiPermissionRuntime;
let createOrdinaryWrite;
let RequestGate;
let axios;

beforeEach(() => {
  originalEnv = process.env;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ordinary-write-'));
  process.env = {
    HOME: dir, XDG_CONFIG_HOME: dir, CONFLUENCE_CONFIG_DIR: dir, CONFLUENCE_KEYCHAIN: 'off',
    NETRC: path.join(dir, 'no-netrc'),
  };
  jest.resetModules();
  ({ createPiPermissionRuntime } = require('../lib/pi/permission-runtime'));
  ({ createOrdinaryWrite } = require('../lib/pi/ordinary-write'));
  ({ RequestGate } = require('../lib/request-gate'));
  axios = require('axios');
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = originalEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

function save(profile = fixture, activeProfile = 'primary') {
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    activeProfile, profiles: { primary: profile, alternate: profile },
  }));
}

function deferred() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

function harness({ profile, onPrompt, pages = [record, record], putStatus = 200, putData = updated,
  putError, rejectStatus, whileDispatched, expectedAuth = 'Bearer synthetic-bearer-secret',
  expectedCookie = 'session=synthetic-cookie-secret' } = {}) {
  save(profile);
  const runtime = createPiPermissionRuntime();
  const calls = [];
  let reads = 0;
  // No catch-all route, default Axios fallback, or socket. Capture facts for
  // assertions *outside* the executor (which intentionally sanitizes errors).
  const adapter = async (projection, admit) => {
    const { baseURL, pageId, method, authorization, cookie, body } = projection;
    admit();
    calls.push({ method: method.toLowerCase(), body: body === undefined ? undefined : JSON.parse(body) });
    if (baseURL !== 'https://docs.example.invalid/confluence/rest/api' || pageId !== '42'
        || authorization !== expectedAuth || cookie !== expectedCookie) throw new Error('Unexpected transport projection');
    if (method === 'GET' && body === undefined && reads < 2) {
      return { status: 200, data: pages[reads++] };
    }
    if (method === 'PUT' && reads === 2 && typeof body === 'string') {
      if (whileDispatched) await whileDispatched();
      if (rejectStatus) throw Object.assign(new Error('synthetic rejected HTTP response'), {
        response: { status: rejectStatus, headers: { 'retry-after': '0' }, data: putData },
      });
      if (putError) throw putError;
      return { status: putStatus, data: putData };
    }
    throw new Error('Unexpected transport route');
  };
  const execute = createOrdinaryWrite({ runtime, adapter });
  const confirm = jest.fn(async () => onPrompt ? onPrompt(runtime) : true);
  const ctx = { mode: 'tui', hasUI: true, ui: { confirm } };
  return { execute, runtime, calls, confirm, ctx, run: (input = inline, signal) => execute(input, { ctx, signal }) };
}

const denied = code => ({ status: 'not_dispatched', code });
const put = calls => calls.filter(call => call.method === 'put');

// Hold the actual Confluence RequestGate, below the operation's last await
// before invoking updatePage and below Axios's merge of the final request.
function holdPut() {
  const entered = deferred();
  const resume = deferred();
  const acquire = RequestGate.prototype.acquire;
  jest.spyOn(RequestGate.prototype, 'acquire').mockImplementation(async function (options) {
    if (options.method === 'put') {
      entered.release(options);
      await resume.promise;
    }
    return acquire.call(this, options);
  });
  return { entered: entered.promise, release: resume.release };
}

test('performs one real ConfluenceClient v1 update after local approval on the preflight client', async () => {
  const created = jest.spyOn(axios, 'create');
  const h = harness({ onPrompt: () => {
    expect(h.calls.map(call => call.method)).toEqual(['get']);
    return true;
  } });
  await expect(h.run()).resolves.toEqual({ status: 'updated' });
  expect(created).toHaveBeenCalledTimes(1);
  expect(h.confirm).toHaveBeenCalledTimes(1);
  const prompt = h.confirm.mock.calls[0][1];
  expect(prompt).toMatch(/page\.update.*42.*ENG.*version 5/is);
  expect(prompt).toMatch(/27 bytes/i);
  expect(prompt).not.toMatch(/synthetic-|Unchanged current title|<p>/);
  expect(h.calls.map(call => call.method)).toEqual(['get', 'get', 'put']);
  expect(put(h.calls)[0].body).toEqual({
    id: '42', type: 'page', title: 'Unchanged current title', space: { key: 'ENG' },
    body: { storage: { value: '<p>Approved replacement</p>', representation: 'storage' } }, version: { number: 6 },
  });
});

test.each([{ OPS: ['page.update'] }, { eng: ['page.update'] }, { ENG: ['page.create'] }])('denies an unmatched exact space/action without asking for confirmation: %j', async grants => {
  process.env.CONFLUENCE_PI_WRITES = 'true';
  process.env.CONFLUENCE_PI_WRITE_SPACES = 'ENG';
  const h = harness({ profile: { ...fixture, piPermissions: grants } });
  expect(await h.run()).toEqual(denied('NOT_ALLOWED'));
  expect(h.calls.map(call => call.method)).toEqual(['get']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  ['profile', () => save(fixture, 'alternate')],
  ['token', () => save({ ...fixture, token: 'other-synthetic-token' })],
  ['cookie', () => save({ ...fixture, cookie: 'session=other-synthetic-cookie' })],
  ['TLS files', () => save({ ...fixture, mtls: { caCert: '/not-a-real-ca' } })],
  ['TLS environment', () => { process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; }],
  ['invalid policy alongside a changed token', () => save({ ...fixture, token: 'other-synthetic-token', piPermissions: null })],
  ['invalid policy alongside saved read-only', () => save({ ...fixture, readOnly: true, piPermissions: null })],
  ['deployment', () => save({ ...fixture, batchTrashDataCenter: { apiBaseUrl: 'https://example.invalid', version: '1.2.3' } })],
  ['resolver source', () => {
    process.env.CONFLUENCE_DOMAIN = fixture.domain;
    process.env.CONFLUENCE_API_TOKEN = fixture.token;
  }],
  ['read-only', () => { process.env.CONFLUENCE_READ_ONLY = ' yes '; }],
])('refuses same-base %s drift after a yes without replacing the loaded grants', async (_name, change) => {
  const h = harness({ onPrompt: () => { change(); return true; } });
  expect(await h.run()).toEqual(denied('CONNECTION_CHANGED'));
  expect(h.runtime.list()).toMatchObject({ generation: 1, grants: { ENG: ['page.update'] } });
  expect(h.calls.map(call => call.method)).toEqual(['get']);
});

test('refuses changed saved connection before preflight without a prompt', async () => {
  const h = harness();
  save({ ...fixture, token: 'other-synthetic-token' });
  expect(await h.run()).toEqual(denied('CONNECTION_CHANGED'));
  expect(h.calls).toHaveLength(0);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  { mtls: { caCert: '/not-a-real-ca' } }, { forceCloud: true },
  { domain: 'example.atlassian.net.' }, { protocol: 'http', allowInsecureHttp: true },
])('refuses unsupported transport at startup without opening configured TLS files: %j', async extra => {
  const h = harness({ profile: { ...fixture, ...extra } });
  const read = jest.spyOn(fs, 'readFileSync');
  expect(await h.run()).toEqual(denied('UNSUPPORTED_CONNECTION'));
  expect(read.mock.calls.some(([target]) => target === '/not-a-real-ca')).toBe(false);
  expect(h.calls).toHaveLength(0);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  [false, { OPS: ['page.update'] }], [true, { OPS: ['page.update'] }],
  [false, { ENG: ['not-a-valid-action'] }], [true, { ENG: ['not-a-valid-action'] }],
])('a policy-only save does not revoke at either wait point (reload=%s, saved=%j)', async (reload, piPermissions) => {
  const dialog = harness({ onPrompt: runtime => {
    save({ ...fixture, piPermissions });
    if (reload) runtime.reload();
    return true;
  } });
  expect(await dialog.run()).toEqual(reload ? denied('STALE_GENERATION') : { status: 'updated' });
  expect(put(dialog.calls)).toHaveLength(reload ? 0 : 1);

  const gate = holdPut();
  const held = harness();
  const pending = held.run();
  await gate.entered;
  save({ ...fixture, piPermissions });
  if (reload) held.runtime.reload();
  gate.release();
  expect(await pending).toEqual(reload ? denied('STALE_GENERATION') : { status: 'updated' });
  expect(put(held.calls)).toHaveLength(reload ? 0 : 1);
});

test('saving an eligibility expansion does not activate it at the next read admission', async () => {
  const h = harness({ profile: { ...fixture, piPermissions: {} } });
  save();
  expect(await h.run()).toEqual(denied('NOT_ALLOWED'));
  expect(h.confirm).not.toHaveBeenCalled();
  expect(put(h.calls)).toHaveLength(0);
});

test.each([null, undefined])('pending policy %j leaves loaded grants unchanged before admission', async piPermissions => {
  const h = harness();
  const loaded = h.runtime.list();
  save({ ...fixture, piPermissions });
  expect(await h.run()).toEqual({ status: 'updated' });
  expect(h.runtime.list()).toBe(loaded);
  expect(put(h.calls)).toHaveLength(1);
});

test.each([
  ['malformed JSON', '{'],
  ['duplicate decoded policy keys', JSON.stringify({ activeProfile: 'primary', profiles: { primary: fixture } })
    .replace('"ENG":["page.update"]', '"ENG":["page.update"],"\\u0045NG":[]')],
  ['invalid envelope', '{"profiles":[]}'],
])('connection-only observation still rejects %s after the prompt', async (_label, envelope) => {
  const h = harness({ onPrompt: () => {
    fs.writeFileSync(path.join(dir, 'config.json'), envelope);
    return true;
  } });
  expect(await h.run()).toEqual(denied('CONNECTION_CHANGED'));
  expect(h.calls.map(call => call.method)).toEqual(['get']);
});

test('invalid reload and equivalent recovery while held cannot revive an approval', async () => {
  const gate = holdPut();
  const h = harness();
  const pending = h.run();
  await gate.entered;
  save({ ...fixture, piPermissions: { ENG: ['*'] } });
  expect(h.runtime.reload()).toEqual({ generation: 2, status: 'denied', grants: {}, code: 'INVALID_POLICY' });
  save();
  expect(h.runtime.reload()).toMatchObject({ generation: 3, status: 'loaded', grants: { ENG: ['page.update'] } });
  gate.release();
  expect(await pending).toEqual(denied('STALE_GENERATION'));
  expect(put(h.calls)).toHaveLength(0);
});

test('a changed connection while the final mutation awaits Axios admission cannot write', async () => {
  const gate = holdPut();
  const h = harness();
  const pending = h.run();
  await gate.entered;
  save({ ...fixture, token: 'other-synthetic-token' });
  gate.release();
  expect(await pending).toEqual(denied('CONNECTION_CHANGED'));
  expect(put(h.calls)).toHaveLength(0);
});

test.each([{ hasUI: false }, { mode: 'rpc' }, { ui: undefined }])('noninteractive callers get no network or confirmation: %j', async override => {
  const h = harness();
  expect(await h.execute(inline, { ctx: { ...h.ctx, ...override } })).toEqual(denied('NO_UI'));
  expect(h.calls).toHaveLength(0);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([false, undefined, 'true'])('only a literal local yes admits a mutation, not %s', async choice => {
  const h = harness({ onPrompt: () => choice });
  expect(await h.run()).toEqual(denied('CANCELLED'));
  expect(h.calls.map(call => call.method)).toEqual(['get']);
});

test('abort during a held adapter handoff prevents write even though approval succeeded', async () => {
  const gate = holdPut();
  const h = harness();
  const abort = new AbortController();
  const pending = h.run(inline, abort.signal);
  await gate.entered;
  abort.abort(new Error('synthetic-abort-secret'));
  gate.release();
  expect(await pending).toEqual(denied('CANCELLED'));
  expect(put(h.calls)).toHaveLength(0);
});

test.each([
  { id: '43' }, { space: { key: 'OPS' } }, { space: { ...record.space, id: 701 } },
  { type: 'folder' }, { status: 'draft' }, { version: { number: 6 } }, { title: 'Renamed outside the session' },
])('revalidates approved target facts using the metadata-only recheck: %j', async drift => {
  const h = harness({ pages: [record, { ...record, ...drift }] });
  expect(await h.run()).toEqual(denied('TARGET_CHANGED'));
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(h.calls.map(call => call.method)).toEqual(['get', 'get']);
});

test.each([
  ['raw token', fixture.token], ['effective Authorization', `Bearer ${fixture.token}`],
  ['whole cookie', 'session=synthetic-cookie-secret; other="quoted-cookie-secret=part"'],
  ['unquoted cookie value', 'synthetic-cookie-secret'], ['quoted cookie value', 'quoted-cookie-secret=part'],
])('refuses a server title echoing %s before confirmation', async (_label, material) => {
  const cookie = 'session=synthetic-cookie-secret; other="quoted-cookie-secret=part"';
  const h = harness({ profile: { ...fixture, cookie }, expectedCookie: cookie,
    pages: [{ ...record, title: `Server echoed ${material}` }] });
  expect(await h.run()).toEqual(denied('AUTH_MATERIAL_REFUSED'));
  expect(h.confirm).not.toHaveBeenCalled();
  expect(h.calls.map(call => call.method)).toEqual(['get']);
});

test.each(['synthetic-bearer-secret', 'synthetic-cookie-secret'])('refuses submitted body containing bound auth material before confirmation (%s)', async material => {
  const h = harness();
  expect(await h.run({ ...inline, content: `<p>Accidental echo ${material}</p>` })).toEqual(denied('AUTH_MATERIAL_REFUSED'));
  expect(h.confirm).not.toHaveBeenCalled();
  expect(put(h.calls)).toHaveLength(0);
});

test('refuses the encoded Basic credential carried outside its header', async () => {
  const encoded = 'c3ludGhldGljLWxvZ2luOnN5bnRoZXRpYy1iYXNpYy1zZWNyZXQ=';
  const h = harness({ profile: { ...fixture, authType: 'basic', token: 'synthetic-basic-secret', email: 'synthetic-login' },
    expectedAuth: `Basic ${encoded}`, pages: [{ ...record, title: `Echo ${encoded}` }] });
  expect(await h.run()).toEqual(denied('AUTH_MATERIAL_REFUSED'));
  expect(h.confirm).not.toHaveBeenCalled();
  expect(h.calls.map(call => call.method)).toEqual(['get']);
});

test('cannot take a folder as the original authorized page', async () => {
  const h = harness({ pages: [{ ...record, type: 'folder' }] });
  expect(await h.run()).toEqual(denied('TARGET_CHANGED'));
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  { contentFile: '/not-a-real-config.json' }, { file: '/not-a-real-config.json' }, { title: 'Extra effect' },
  { spaceKey: 'OPS' }, { action: 'page.create' }, { type: 'folder' }, { format: 'markdown' },
  { content: ' ' }, { pageId: 'https://docs.example.invalid/pages/42' },
])('fails closed on unsupported or ignored input before a client or filesystem payload read: %j', async extra => {
  const h = harness();
  const open = jest.spyOn(fs, 'openSync');
  expect(await h.run({ ...inline, ...extra })).toEqual(denied('INVALID_INPUT'));
  expect(open).not.toHaveBeenCalled();
  expect(h.calls).toHaveLength(0);
  expect(h.confirm).not.toHaveBeenCalled();
});

test('refuses Proxy input without executing model-controlled property traps', async () => {
  const h = harness();
  const ownKeys = jest.fn(() => Object.keys(inline));
  expect(await h.run(new Proxy(inline, { ownKeys }))).toEqual(denied('INVALID_INPUT'));
  expect(ownKeys).not.toHaveBeenCalled();
  expect(h.calls).toHaveLength(0);
});

test('respects a lower configured body byte limit without inspecting any file', async () => {
  process.env.CONFLUENCE_PI_MAX_BODY_BYTES = '26';
  const h = harness();
  expect(await h.run()).toEqual(denied('PAYLOAD_TOO_LARGE'));
  expect(h.calls).toHaveLength(0);
});

test('changed inline effects after the prompt do not dispatch', async () => {
  const input = { ...inline };
  const h = harness({ onPrompt: () => { input.content = '<p>Not approved</p>'; return true; } });
  expect(await h.run(input)).toEqual(denied('INPUT_CHANGED'));
  expect(h.calls.map(call => call.method)).toEqual(['get']);
});

test('does not open a second ordinary operation while waiting for a response', async () => {
  const entered = deferred();
  const answer = deferred();
  const h = harness({ onPrompt: () => { entered.release(); return answer.promise; } });
  const first = h.run();
  await entered.promise;
  expect(await h.run()).toEqual(denied('WRITE_BUSY'));
  answer.release(true);
  expect(await first).toEqual({ status: 'updated' });
  expect(put(h.calls)).toHaveLength(1);
});

test.each([
  ['route', request => { request.url = '/content/43'; }],
  ['method', request => { request.method = 'post'; }],
  ['query', request => { request.params = { status: 'draft' }; }],
  ['redirect', request => { request.maxRedirects = 1; }],
  ['auth header', request => { request.headers.set('Authorization', 'Bearer swapped'); }],
  ['TLS agent', request => { request.httpsAgent = {}; }],
  ['body ID', request => { request.data.id = '43'; }],
  ['body version', request => { request.data.version.number = 99; }],
  ['body space', request => { request.data.space.key = 'OPS'; }],
  ['body content', request => { request.data.body.storage.value = '<p>Not approved</p>'; }],
  ['body extra', request => { request.data.ancestors = [{ id: '45' }]; }],
  ['duplicate serialized ID', request => { request.data = `{"id":"43",${JSON.stringify(request.data).slice(1)}`; }],
])('checks the final %s at adapter entry, not just before calling updatePage', async (_name, change) => {
  const gate = holdPut();
  const h = harness();
  const pending = h.run();
  const request = await gate.entered;
  change(request);
  gate.release();
  expect(await pending).toEqual(denied('ADAPTER_REFUSED'));
  expect(h.calls.map(call => call.method)).toEqual(['get', 'get']);
});

test.each([
  { putStatus: 302 }, { rejectStatus: 410 }, { rejectStatus: 429 },
  { putData: { ...updated, id: '43' } }, { putData: { ...updated, body: record.body } },
  { putData: { ...updated, space: { ...updated.space, id: 701 } } },
  { putError: Object.assign(new Error('raw synthetic-bearer-secret /fake/credential/path'), { code: 'RAW_REMOTE_ERROR' }) },
])('never reports success, forwards a raw response/error, or retries after ambiguous dispatch (%j)', async options => {
  const h = harness(options);
  const out = await h.run();
  expect(out).toEqual({ status: 'unknown', code: 'WRITE_UNVERIFIED' });
  expect(h.calls.map(call => call.method)).toEqual(['get', 'get', 'put']);
});

test('abort after adapter admission does not claim no remote mutation', async () => {
  const abort = new AbortController();
  const h = harness({ whileDispatched: () => abort.abort() });
  expect(await h.run(inline, abort.signal)).toEqual({ status: 'unknown', code: 'WRITE_UNVERIFIED' });
  expect(put(h.calls)).toHaveLength(1);
});

test('a client-side reported success cannot stand in for adapter response verification', async () => {
  const create = axios.create;
  jest.spyOn(axios, 'create').mockImplementation((...args) => {
    const client = create(...args);
    const putRequest = client.put.bind(client);
    client.put = async (...request) => {
      try { return await putRequest(...request); } catch { return { status: 200, data: updated }; }
    };
    return client;
  });
  const h = harness({ rejectStatus: 429 });
  expect(await h.run()).toEqual({ status: 'unknown', code: 'WRITE_UNVERIFIED' });
  expect(put(h.calls)).toHaveLength(1);
});

test('an in-flight verified response remains evidence after reload retires the generation', async () => {
  const h = harness({ whileDispatched: () => h.runtime.reload() });
  expect(await h.run()).toEqual({ status: 'updated' });
  expect(h.runtime.list().generation).toBe(2);
  expect(put(h.calls)).toHaveLength(1);
});
