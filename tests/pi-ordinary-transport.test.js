const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const tls = require('node:tls');
const util = require('node:util');

const profile = {
  domain: 'docs.example.invalid:8443/confluence', authType: 'bearer', token: 'synthetic-wire-token',
  cookie: 'session=synthetic-wire-cookie', piPermissions: { ENG: ['page.update'] },
};
const input = { pageId: '42', content: '<p>Approved wire update — 漢</p>' };
const metadata = {
  id: '42', type: 'page', status: 'current', title: 'Keep title', space: { id: 7, key: 'ENG' }, version: { number: 5 },
};
const proof = {
  ...metadata, version: { number: 6 }, body: { storage: { representation: 'storage', value: input.content } },
};
const jsonHeaders = ['Content-Type', 'application/json; charset="utf-8"'];
const metadataWire = () => ({ bytes: Buffer.from(JSON.stringify(metadata)), headers: jsonHeaders });
const proofWire = () => ({ bytes: Buffer.from(JSON.stringify(proof)), headers: jsonHeaders });
const unknown = { status: 'unknown', code: 'WRITE_UNVERIFIED' };
let dir;
let env;
let createOrdinaryWrite;
let createPiPermissionRuntime;
let RequestGate;
let calls;
let request;
const bundledRoots = Object.freeze(['inert bundled roots marker']);

function save(saved = profile) {
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ activeProfile: 'wire', profiles: { wire: saved } }));
}

beforeEach(() => {
  env = process.env;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ordinary-wire-'));
  process.env = { HOME: dir, XDG_CONFIG_HOME: dir, CONFLUENCE_CONFIG_DIR: dir, CONFLUENCE_KEYCHAIN: 'off' };
  jest.resetModules();
  save();
  calls = [];
  request = jest.spyOn(https, 'request').mockImplementation(() => { throw new Error('Unexpected HTTPS call'); });
  jest.doMock('node:tls', () => ({ checkServerIdentity: tls.checkServerIdentity, rootCertificates: bundledRoots }));
  loadOrdinary();
});

function loadOrdinary() {
  ({ createOrdinaryWrite } = require('../lib/pi/ordinary-write'));
  ({ createPiPermissionRuntime } = require('../lib/pi/permission-runtime'));
  ({ RequestGate } = require('../lib/request-gate'));
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  process.env = env;
  fs.rmSync(dir, { recursive: true, force: true });
});

// Emulate only the request/response stream boundary. No ClientRequest,
// sockets, TLS handshakes/files, or pre-decoded Axios response objects.
function serve(...scripts) {
  request.mockImplementation((options, onResponse) => {
    const script = scripts[calls.length];
    const req = new EventEmitter();
    req.destroy = jest.fn();
    req.end = bytes => {
      call.bytes = bytes;
      if (!script || script.method !== options.method) throw new Error('Unexpected request');
      queueMicrotask(() => {
        if (script.error) {
          req.emit('error', new Error('synthetic-wire-token /fake/raw-credential-path'));
          return;
        }
        const res = new EventEmitter();
        res.statusCode = script.status ?? 200;
        // Node can truncate header pairs independently of its byte cap.
        res.rawHeaders = (script.headers ?? jsonHeaders).slice(0, req.maxHeadersCount === 0 ? undefined : 2000);
        res.destroy = jest.fn();
        call.response = res;
        const finish = () => {
          if (req.destroy.mock.calls.length || res.destroy.mock.calls.length) return;
          const bytes = script.bytes;
          if (bytes) {
            const split = bytes.indexOf(0xe2) + 1 || Math.ceil(bytes.length / 2);
            res.emit('data', bytes.subarray(0, split));
            if (!res.destroy.mock.calls.length) res.emit('data', bytes.subarray(split));
          }
          if (!res.destroy.mock.calls.length) {
            res.complete = !script.truncated;
            res.rawTrailers = script.trailers ?? [];
            res.emit('end');
            res.emit('close');
            req.emit('close');
          }
        };
        onResponse(res);
        if (script.held) script.held(call, finish);
        else finish();
      });
    };
    const call = { options, req };
    calls.push(call);
    return req;
  });
}

function harness(onPrompt = () => true, operation) {
  const runtime = createPiPermissionRuntime();
  const confirm = jest.fn(onPrompt);
  const execute = createOrdinaryWrite({ runtime, operation });
  const run = (signal, payload = input) => execute(payload, { ctx: { mode: 'tui', hasUI: true, ui: { confirm } }, signal });
  return { runtime, confirm, run };
}

const get = (res = metadataWire()) => ({ ...res, method: 'GET' });
const put = (res = proofWire()) => ({ ...res, method: 'PUT' });
const methods = () => calls.map(c => c.options.method);

function deferred() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

function holdWrite(method = 'put') {
  const held = deferred();
  const resume = deferred();
  const acquire = RequestGate.prototype.acquire;
  jest.spyOn(RequestGate.prototype, 'acquire').mockImplementation(async function (options) {
    if (options.method === method) {
      held.release(options);
      await resume.promise;
    }
    return acquire.call(this, options);
  });
  return { held: held.promise, release: resume.release };
}

test('default path sends one exact approved PUT and verifies raw UTF-8 JSON bytes, with metadata-only GETs', async () => {
  const read = metadataWire();
  const declared = ['Content-Type', ' \tApplication/JSON ; Charset = "UTF-8"\t ', 'Content-Length', `\t ${read.bytes.length} \t`];
  const chunked = [...jsonHeaders, 'Content-Encoding', '\tidentity ', 'Transfer-Encoding', ' chunked\t'];
  serve(get({ ...read, headers: declared }), get({ ...read, headers: chunked }), put());
  const abort = new AbortController();
  const h = harness(() => {
    expect(methods()).toEqual(['GET']);
    return true;
  });
  expect(await h.run(abort.signal)).toEqual({ status: 'updated' });
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(h.confirm.mock.calls[0].join(' ')).not.toMatch(/synthetic-wire|Keep title|<p>/);
  expect(calls.map(c => c.options.path)).toEqual([
    '/confluence/rest/api/content/42?expand=space%2Cversion',
    '/confluence/rest/api/content/42?expand=space%2Cversion',
    '/confluence/rest/api/content/42?expand=body.storage%2Cspace%2Cversion',
  ]);
  const expectedBytes = Buffer.from('{"id":"42","type":"page","title":"Keep title","space":{"key":"ENG"},'
    + '"body":{"storage":{"value":"<p>Approved wire update — 漢</p>","representation":"storage"}},"version":{"number":6}}');
  expect(calls.map(c => c.bytes)).toEqual([undefined, undefined, expectedBytes]);
  const agents = new Set(calls.map(c => c.options.agent));
  expect(agents.size).toBe(3);
  for (const { options } of calls) {
    expect(options).toMatchObject({ protocol: 'https:', hostname: 'docs.example.invalid', port: 8443,
      servername: 'docs.example.invalid', insecureHTTPParser: false, signal: abort.signal });
    expect(options.agent).not.toBe(https.globalAgent);
    expect(options.agent.options).toMatchObject({ keepAlive: false, maxCachedSessions: 0, rejectUnauthorized: true,
      minVersion: 'TLSv1.2', checkServerIdentity: tls.checkServerIdentity, ca: bundledRoots });
    expect(options.agent.options).not.toHaveProperty('proxyEnv');
    expect(options.headers).toEqual({
      Host: 'docs.example.invalid:8443', Connection: 'close', Accept: 'application/json',
      'Accept-Encoding': 'identity', 'Content-Type': 'application/json',
      Authorization: 'Bearer synthetic-wire-token', Cookie: 'session=synthetic-wire-cookie',
      ...(options.method === 'PUT' ? { 'Content-Length': String(expectedBytes.length) } : {}),
    });
  }
});

test('ignores unbound Axios knobs rather than forwarding them into the HTTPS terminal', async () => {
  serve(get(), get(), put());
  const h = harness();
  const gate = holdWrite();
  const result = h.run();
  const options = await gate.held;
  const lookup = jest.fn();
  Object.assign(options, { lookup, family: 4, port: 8080, path: '/wrong', hostname: 'wrong.invalid', localAddress: '0.0.0.0',
    servername: 'wrong.invalid', rejectUnauthorized: false, insecureHTTPParser: true, decompress: true,
    ca: 'not a CA', agent: https.globalAgent, maxContentLength: Infinity });
  gate.release();
  expect(await result).toEqual({ status: 'updated' });
  expect(calls[2].options).toMatchObject({ port: 8443, hostname: 'docs.example.invalid',
    servername: 'docs.example.invalid', insecureHTTPParser: false });
  expect(calls[2].options.path).toBe('/confluence/rest/api/content/42?expand=body.storage%2Cspace%2Cversion');
  for (const key of ['lookup', 'family', 'localAddress', 'ca', 'decompress', 'maxContentLength', 'rejectUnauthorized']) {
    expect(calls[2].options).not.toHaveProperty(key);
  }
  expect(lookup).not.toHaveBeenCalled();
});

function withExtraString(make, octets) {
  // Preserve every metadata/proof field; a lossy decode would still give a
  // valid record and the irrelevant field would not affect the evidence.
  return Buffer.concat([make().bytes.subarray(0, -1), Buffer.from(',"extra":"'), octets, Buffer.from('"}')]);
}

const malformed = [
  ['non-UTF-8 octets in an irrelevant JSON string', make => ({ bytes: withExtraString(make, Buffer.from([0xc0, 0xaf])) })],
  ['malformed JSON', () => ({ bytes: Buffer.from('{"remote":"synthetic-wire-token"') })],
  ['BOM', make => ({ bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), make().bytes]) })],
  ['escaped duplicate key', make => ({ bytes: Buffer.from(make().bytes.toString().replace('"id":"42"', '"id":"43","\\u0069d":"42"')) })],
  ['excessive nesting', make => ({ bytes: Buffer.from(make().bytes.toString().replace('"id"', `"extra":${'['.repeat(40)}0${']'.repeat(40)},"id"`)) })],
  ['numeric rounding', make => ({ bytes: Buffer.from(make().bytes.toString().replace(/"number":\d/, '$&.00000000000000001')) })],
  ['gzip', () => ({ headers: [...jsonHeaders, 'Content-Encoding', 'gzip'] })],
  ['unsafe charset', () => ({ headers: ['Content-Type', 'application/json; charset=iso-8859-1'] })],
  ['non-ASCII content type padding', () => ({ headers: ['Content-Type', 'application/json\xa0'] })],
  ['non-ASCII content encoding padding', () => ({ headers: [...jsonHeaders, 'Content-Encoding', '\xa0identity'] })],
  ['control in transfer encoding padding', () => ({ headers: [...jsonHeaders, 'Transfer-Encoding', 'chunked\x0b'] })],
  ['non-ASCII length padding', make => ({ headers: [...jsonHeaders, 'Content-Length', `${make().bytes.length}\xa0`] })],
  ['internal tab in content type', () => ({ headers: ['Content-Type', 'application/json;\tcharset=utf-8'] })],
  ['duplicate content type', () => ({ headers: [...jsonHeaders, 'Content-Type', 'text/html'] })],
  ['encoding hidden after many small headers', () => ({ headers: [
    ...jsonHeaders, ...Array.from({ length: 1100 }, () => ['X', '']).flat(), 'Content-Encoding', 'gzip',
  ] })],
  ['ambiguous framing', () => ({ headers: [...jsonHeaders, 'Transfer-Encoding', 'chunked', 'Content-Length', '1'] })],
  ['encoded transfer', () => ({ headers: [...jsonHeaders, 'Transfer-Encoding', 'gzip, chunked'] })],
  ['late encoding trailer', () => ({ headers: [...jsonHeaders, 'Transfer-Encoding', 'chunked'], trailers: ['Content-Encoding', 'gzip'] })],
  ['unexpected partial content', () => ({ headers: [...jsonHeaders, 'Content-Range', 'bytes 0-150/300'] })],
  ['length mismatch', () => ({ headers: [...jsonHeaders, 'Content-Length', '1'] })],
  ['truncated response', () => ({ truncated: true })],
  ['redirect', () => ({ status: 302, headers: ['Location', 'https://wrong.invalid'] })],
  ['throttle', () => ({ status: 429, headers: ['Retry-After', '0'] })],
  ['request error', () => ({ error: true })],
];

test.each([...malformed,
  ['oversize declared', () => ({ headers: [...jsonHeaders, 'Content-Length', '65537'] })],
  ['oversize streamed', make => ({ bytes: Buffer.concat([make().bytes, Buffer.alloc(65536, 0x20)]) })],
])('GET %s gives no approval or PUT', async (_label, corrupt) => {
  serve(get({ ...metadataWire(), ...corrupt(metadataWire) }));
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'PREFLIGHT_FAILED' });
  expect(methods()).toEqual(['GET']);
  expect(h.confirm).not.toHaveBeenCalled();
  expect(calls[0].req.destroy).toHaveBeenCalledTimes(1);
});

test('valid UTF-8 in the irrelevant string still permits a verified update', async () => {
  const octets = Buffer.from('\ufffd\ufffd');
  serve(get({ bytes: withExtraString(metadataWire, octets) }), get(), put({ bytes: withExtraString(proofWire, octets) }));
  const h = harness();
  expect(await h.run()).toEqual({ status: 'updated' });
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
});

test('unsafe recheck stops after the already-shown prompt without admitting a PUT', async () => {
  serve(get(), get({ bytes: Buffer.alloc(65537, 0x20) }));
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'PREFLIGHT_FAILED' });
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(methods()).toEqual(['GET', 'GET']);
});

test.each([...malformed,
  ['oversize declared', () => ({ headers: [...jsonHeaders, 'Content-Length', '7000000'] })],
  ['oversize streamed', make => ({ bytes: Buffer.concat([make().bytes, Buffer.alloc(6_400_000, 0x20)]) })],
  ['sparse success', () => ({ bytes: Buffer.from('{"id":"42","version":{"number":6}}') })],
  ['wrong storage', () => ({ bytes: Buffer.from(JSON.stringify({ ...proof, body: { storage: { representation: 'storage', value: '<p>Unknown</p>' } } })) })],
])('admitted PUT with %s is unknown without retry or outward raw diagnostics', async (_label, corrupt) => {
  serve(get(), get(), put({ ...proofWire(), ...corrupt(proofWire) }));
  const h = harness();
  expect(await h.run()).toEqual(unknown);
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
});

test('never normalizes an unconnectable saved port to the default HTTPS port', async () => {
  save({ ...profile, domain: 'docs.example.invalid:0/confluence' });
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'ADAPTER_REFUSED' });
  expect(request).not.toHaveBeenCalled();
  expect(h.confirm).not.toHaveBeenCalled();
});

test('refuses a startup TLS keylog override without handing credentials to HTTPS', async () => {
  process.env.NODE_OPTIONS = '--tls_keylog=/not-a-real-log';
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'ADAPTER_REFUSED' });
  expect(request).not.toHaveBeenCalled();
});

test('refuses Node stream diagnostics before handing anything to HTTPS', async () => {
  const debuglog = util.debuglog;
  jest.spyOn(util, 'debuglog').mockImplementation((category, ...args) => category === 'stream'
    ? Object.assign(() => {}, { enabled: true }) : debuglog(category, ...args));
  jest.isolateModules(loadOrdinary);
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'ADAPTER_REFUSED' });
  expect(request).not.toHaveBeenCalled();
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  ['execArgv', ['--experimental-config-file=/not-a-real-node-config.json']],
  ['execArgv', ['--experimental_config_file', '/not-a-real-node-config.json']],
  ['execArgv', ['--experimental-default-config-file']],
  ['NODE_OPTIONS', '"--experimental-config-file=/not-a-real-node-config.json"'],
  ['NODE_OPTIONS', '"--experimental-con\\fig-file=/not-a-real-node-config.json"'],
  ['NODE_OPTIONS', '--no-warnings --experimental_default_config_file'],
])('refuses Node startup config mode in %s (%j) without opening a startup file', async (source, value) => {
  const original = process.execArgv;
  try {
    if (source === 'execArgv') process.execArgv = value;
    else process.env.NODE_OPTIONS = value;
    const { requestOrdinaryHttps } = require('../lib/pi/ordinary-transport');
    const projection = Object.freeze({ baseURL: 'https://docs.example.invalid/confluence/rest/api', pageId: '42',
      method: 'GET', authorization: 'Bearer synthetic-wire-token' });
    const admit = jest.fn();
    const open = jest.spyOn(fs, 'openSync');
    const read = jest.spyOn(fs, 'readFileSync');
    await expect(Promise.resolve().then(() => requestOrdinaryHttps(projection, admit)))
      .rejects.toMatchObject({ code: 'ADAPTER_REFUSED' });
    expect(admit).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  } finally {
    process.execArgv = original;
  }
});

test('does not submit storage containing an unpaired surrogate', async () => {
  const h = harness();
  expect(await h.run(undefined, { ...input, content: '<p>\ud800</p>' })).toEqual({ status: 'not_dispatched', code: 'INVALID_INPUT' });
  expect(request).not.toHaveBeenCalled();
});

test('will not review a server title with an unpaired surrogate', async () => {
  serve(get({ bytes: Buffer.from(JSON.stringify({ ...metadata, title: 'Keep title \ud800' })) }));
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'TARGET_CHANGED' });
  expect(methods()).toEqual(['GET']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test('does not echo wire credentials that a server put in the current title', async () => {
  serve(get({ bytes: Buffer.from(JSON.stringify({ ...metadata, title: 'Keep synthetic-wire-cookie private' })) }));
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'AUTH_MATERIAL_REFUSED' });
  expect(methods()).toEqual(['GET']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test('binding is re-observed after preparing HTTPS options, not just at Axios entry', async () => {
  serve(get(), get());
  const Agent = https.Agent;
  let agents = 0;
  jest.spyOn(https, 'Agent').mockImplementation(options => {
    if (++agents === 3) save({ ...profile, token: 'new-synthetic-wire-token' });
    return new Agent(options);
  });
  const h = harness();
  expect(await h.run()).toEqual({ status: 'not_dispatched', code: 'CONNECTION_CHANGED' });
  expect(methods()).toEqual(['GET', 'GET']);
});

test.each(['abort', 'token change', 'reload'])('held before terminal entry: %s prevents any PUT admission', async action => {
  serve(get(), get());
  const gate = holdWrite();
  const abort = new AbortController();
  const h = harness();
  const pending = h.run(abort.signal);
  await gate.held;
  if (action === 'abort') abort.abort(new Error('synthetic raw abort reason'));
  if (action === 'token change') save({ ...profile, token: 'new-synthetic-wire-token' });
  if (action === 'reload') h.runtime.reload();
  gate.release();
  expect(await pending).toEqual({ status: 'not_dispatched', code: {
    abort: 'CANCELLED', 'token change': 'CONNECTION_CHANGED', reload: 'STALE_GENERATION',
  }[action] });
  expect(methods()).toEqual(['GET', 'GET']);
});

test.each(['abort', 'reload', 'deadline'])('held after terminal admission: %s cannot convert dispatched work to a no-write claim', async action => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const held = deferred();
  serve(get(), get(), put({ ...proofWire(), held: (call, finish) => held.release({ call, finish }) }));
  const abort = new AbortController();
  const h = harness();
  const pending = h.run(abort.signal);
  const { call, finish } = await held.promise;
  if (action === 'abort') abort.abort(new Error('synthetic raw abort reason'));
  if (action === 'reload') h.runtime.reload();
  if (action === 'deadline') await jest.advanceTimersByTimeAsync(30_001);
  finish();
  expect(await pending).toEqual(action === 'reload' ? { status: 'updated' } : unknown);
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
  if (action !== 'reload') {
    expect(call.req.destroy).toHaveBeenCalledTimes(1);
    expect(call.response.destroy).toHaveBeenCalledTimes(1);
  }
  expect(jest.getTimerCount()).toBe(0);
});

const footerInput = { pageId: '42', content: '<p>Reviewed footer — 漢</p>' };
const footerProof = {
  id: '84', type: 'comment', status: 'current', version: { number: 1 },
  container: { id: '42', type: 'page', status: 'current', space: metadata.space }, ancestors: [],
  extensions: { location: 'footer' }, body: { storage: { representation: 'storage', value: footerInput.content } },
};
const postFooter = (patch = {}, status = 201) => ({ method: 'POST', status,
  bytes: Buffer.from(JSON.stringify({ ...footerProof, ...patch })) });
const footerDenied = code => ({ status: 'not_dispatched', code });
function footerHarness({ grants = { ENG: ['comment.create'] }, onPrompt, saved } = {}) {
  save({ ...profile, piPermissions: grants, ...saved });
  const h = harness(onPrompt, 'confluence_comment_create');
  return { ...h, run: (signal, content = footerInput) => h.run(signal, content) };
}

test.each([200, 201])('isolated footer: one exact metadata-bound POST with positive wire evidence at %s', async status => {
  const scoped = spaceId => get({ bytes: Buffer.from(JSON.stringify({ ...metadata, spaceId, spaceKey: 'ENG' })) });
  serve(scoped(7), scoped('7'), postFooter({}, status));
  const h = footerHarness({ onPrompt: () => { expect(methods()).toEqual(['GET']); return true; } });
  expect(await h.run()).toEqual({ status: 'created', commentId: '84' });
  expect(h.confirm).toHaveBeenCalledTimes(1);
  const prompt = h.confirm.mock.calls[0][1];
  expect(prompt).toMatch(/comment\.create.*top-level footer.*42.*ENG.*version 5/is);
  expect(prompt).toContain(`${Buffer.byteLength(footerInput.content)} bytes`);
  expect(prompt).toMatch(/SHA-256 [0-9a-f]{64}/);
  expect(prompt).toContain('Untrusted owner title: "Keep title"');
  expect(prompt).not.toMatch(/synthetic-wire|<p>/);
  expect(methods()).toEqual(['GET', 'GET', 'POST']);
  expect(calls.map(call => call.options.path)).toEqual([
    '/confluence/rest/api/content/42?expand=space%2Cversion',
    '/confluence/rest/api/content/42?expand=space%2Cversion',
    '/confluence/rest/api/content?expand=ancestors%2Cbody.storage%2Ccontainer%2Cversion',
  ]);
  expect(calls.slice(0, 2).every(call => call.bytes === undefined && call.options.headers['Cache-Control'] === 'no-cache')).toBe(true);
  const effect = { type: 'comment', container: { id: '42', type: 'page' },
    body: { storage: { value: footerInput.content, representation: 'storage' } }, extensions: { location: 'footer' } };
  expect(calls[2].bytes).toEqual(Buffer.from(JSON.stringify(effect)));
  expect(calls[2].options.headers).toMatchObject({ Authorization: 'Bearer synthetic-wire-token', Cookie: 'session=synthetic-wire-cookie',
    'Content-Type': 'application/json', 'Content-Length': String(calls[2].bytes.length) });
});

test.each([{ OPS: ['comment.create'] }, { eng: ['comment.create'] }, { ENG: ['page.create', 'page.update'] }])('isolated footer: exact grant required before prompting: %j', async grants => {
  serve(get());
  const h = footerHarness({ grants });
  expect(await h.run()).toEqual(footerDenied('NOT_ALLOWED'));
  expect(methods()).toEqual(['GET']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([{ id: '43' }, { type: 'folder' }, { status: 'draft' }, { space: { key: 'ENG' } }, { version: { number: 0 } },
  { spaceId: 8 }, { spaceId: '07' }, { spaceId: null }, { spaceKey: 'eng' }, { spaceKey: null },
])('isolated footer: unproved current owner does not get a prompt: %j', async patch => {
  serve(get({ bytes: Buffer.from(JSON.stringify({ ...metadata, ...patch })) }));
  const h = footerHarness();
  expect(await h.run()).toEqual(footerDenied('TARGET_CHANGED'));
  expect(methods()).toEqual(['GET']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([{ id: '43' }, { space: { id: 8, key: 'ENG' } }, { space: { id: 7, key: 'OPS' } }, { version: { number: 6 } }, { title: 'Different title' }])('isolated footer: drift at the independent post-review owner read prevents POST: %j', async patch => {
  serve(get(), get({ bytes: Buffer.from(JSON.stringify({ ...metadata, ...patch })) }));
  const h = footerHarness();
  expect(await h.run()).toEqual(footerDenied('TARGET_CHANGED'));
  expect(methods()).toEqual(['GET', 'GET']);
  expect(h.confirm).toHaveBeenCalledTimes(1);
});

test.each([{ parent: '84' }, { parentId: '84' }, { location: 'inline' }, { location: 'footer' }, { inlineSelection: 'x' }, { inlineProperties: {} },
  { contentFile: 'fixture.xml' }, { format: 'markdown' }, { type: 'comment' }, { spaceKey: 'ENG' },
  { content: ' \n ' }, { content: '\ud800' }, { pageId: '0042' }, { pageId: 42 }, { pageId: 'https://docs.example.invalid/?pageId=42' },
])('isolated footer: rejects unsupported argument or body before reading: %j', async patch => {
  const h = footerHarness();
  expect(await h.run(undefined, { ...footerInput, ...patch })).toEqual(footerDenied('INVALID_INPUT'));
  expect(request).not.toHaveBeenCalled();
  expect(h.confirm).not.toHaveBeenCalled();
});

test('isolated footer: configured byte cap and literal local yes both fail closed', async () => {
  process.env.CONFLUENCE_PI_MAX_BODY_BYTES = '10';
  const limited = footerHarness();
  expect(await limited.run()).toEqual(footerDenied('PAYLOAD_TOO_LARGE'));
  expect(request).not.toHaveBeenCalled();
  delete process.env.CONFLUENCE_PI_MAX_BODY_BYTES;
  serve(get());
  const h = footerHarness({ onPrompt: () => 'true' });
  expect(await h.run()).toEqual(footerDenied('CANCELLED'));
  expect(methods()).toEqual(['GET']);
});

test.each(['reload', 'binding', 'raw body', 'serialized effect', 'abort'])('isolated footer: %s changes while POST is queued, with zero terminal POSTs', async trigger => {
  serve(get(), get());
  const gate = holdWrite('post');
  const h = footerHarness();
  const raw = { ...footerInput };
  const stop = new AbortController();
  const pending = h.run(stop.signal, raw);
  const options = await gate.held;
  if (trigger === 'reload') h.runtime.reload();
  if (trigger === 'binding') save({ ...profile, token: 'other-synthetic-wire-token', piPermissions: { ENG: ['comment.create'] } });
  if (trigger === 'raw body') raw.content = '<p>Not approved</p>';
  if (trigger === 'serialized effect') options.data = '{"type":"page"}';
  if (trigger === 'abort') stop.abort();
  gate.release();
  expect(await pending).toEqual(footerDenied({ reload: 'STALE_GENERATION', binding: 'CONNECTION_CHANGED', 'raw body': 'INPUT_CHANGED',
    'serialized effect': 'ADAPTER_REFUSED', abort: 'CANCELLED' }[trigger]));
  expect(methods()).toEqual(['GET']);
});

test.each([{ space: { id: 8, key: 'ENG' } }, { spaceId: 8 }, { spaceKey: 'OPS' }])('isolated footer: the fresh owner read runs after the POST gate; queued drift %j cannot dispatch', async patch => {
  const recheck = get();
  serve(get(), recheck, postFooter());
  const gate = holdWrite('post');
  const h = footerHarness();
  const pending = h.run();
  await gate.held;
  const beforeRelease = methods();
  recheck.bytes = Buffer.from(JSON.stringify({ ...metadata, ...patch }));
  gate.release();
  expect(await pending).toEqual(footerDenied('TARGET_CHANGED'));
  expect(beforeRelease).toEqual(['GET']);
  expect(methods()).toEqual(['GET', 'GET']);
});

test('isolated footer: final terminal admission rechecks approval after constructing HTTPS options', async () => {
  serve(get(), get());
  const h = footerHarness();
  const raw = { ...footerInput };
  const Agent = https.Agent;
  let agents = 0;
  jest.spyOn(https, 'Agent').mockImplementation(options => {
    if (++agents === 3) raw.content = '<p>Different bytes after adapter checks</p>';
    return new Agent(options);
  });
  expect(await h.run(undefined, raw)).toEqual(footerDenied('INPUT_CHANGED'));
  expect(methods()).toEqual(['GET', 'GET']);
});

test.each([
  { id: '42' }, { id: 84 }, { id: '0' }, { type: 'page' }, { status: 'draft' },
  { version: undefined }, { version: null }, { version: {} }, { version: { number: '1' } }, { version: { number: 2 } },
  { container: undefined }, { container: { id: '42' } }, { container: { id: '43', type: 'page' } },
  { container: { ...footerProof.container, status: 'trashed' } }, { container: { ...footerProof.container, space: { id: 8, key: 'ENG' } } },
  { pageId: '43' }, { space: { id: 7, key: 'OPS' } },
  { extensions: {} }, { extensions: { location: 'inline' } }, { extensions: { location: 'footer', inlineProperties: {} } },
  { location: 'inline' }, { ancestors: undefined }, { ancestors: [{ id: '78', type: 'comment' }] }, { parentId: '78' },
  { body: undefined }, { body: { storage: { value: footerInput.content, representation: 'view' } } },
  { body: { storage: { value: '<p>Not the approved bytes</p>', representation: 'storage' } } },
])('isolated footer: contradictory or sparse success is UNKNOWN with no retry: %j', async patch => {
  serve(get(), get(), postFooter(patch));
  const h = footerHarness();
  expect(await h.run()).toEqual(unknown);
  expect(methods()).toEqual(['GET', 'GET', 'POST']);
});

test.each([
  { status: 204 }, { status: 429, headers: ['Retry-After', '0'] }, { status: 302, headers: ['Location', 'https://wrong.invalid'] },
  { error: true }, { bytes: Buffer.from(JSON.stringify(footerProof).replace('"id":"84"', '"id":"85","\\u0069d":"84"')) },
  { bytes: Buffer.concat([Buffer.from(JSON.stringify(footerProof).slice(0, -1) + ',"bad":"'), Buffer.from([0xff]), Buffer.from('"}')]) },
])('isolated footer: unusable POST wire supplies no verified outcome: %j', async patch => {
  serve(get(), get(), { ...postFooter(), ...patch });
  const h = footerHarness();
  expect(await h.run()).toEqual(unknown);
  expect(methods()).toEqual(['GET', 'GET', 'POST']);
});

test('isolated footer: owner title projection is quoted, bounded, and inert in the prompt', async () => {
  const title = '"Title"\n\u001b[31m\u0085\u2028\u2029🧪' + '\u202e'.repeat(1000);
  const owner = get({ bytes: Buffer.from(JSON.stringify({ ...metadata, title })) });
  serve(owner, owner, postFooter());
  const h = footerHarness();
  expect(await h.run()).toEqual({ status: 'created', commentId: '84' });
  const prompt = h.confirm.mock.calls[0][1];
  expect(prompt.length).toBeLessThan(7000);
  expect(prompt).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  const quoted = prompt.match(/Untrusted owner title: (".*") Post inline storage/u)?.[1];
  expect(quoted).toBeDefined();
  expect(JSON.parse(quoted)).toBe(title);
});

test.each([
  ['escaping the owner title', 'projected\\u202e-marker', 'projected\u202e-marker'],
  ['scrubbing the whole dialog', '5)? Untrusted owner title:', 'Keep title'],
])('isolated footer: no prompt if %s would form a literal bound credential', async (_description, token, title) => {
  const owner = get({ bytes: Buffer.from(JSON.stringify({ ...metadata, title })) });
  serve(owner, owner, postFooter());
  const h = footerHarness({ saved: { token } });
  const outcome = await h.run();
  expect(outcome).toEqual(footerDenied('AUTH_MATERIAL_REFUSED'));
  expect(JSON.stringify(outcome)).not.toContain(token);
  expect(h.confirm).not.toHaveBeenCalled();
  expect(methods()).toEqual(['GET']);
});

test('isolated footer: an admitted result cannot return a bound credential as its comment ID', async () => {
  const marker = '73625184';
  serve(get(), get(), postFooter({ id: marker }));
  const h = footerHarness({ saved: { token: marker } });
  const result = await h.run();
  expect(result).toEqual(unknown);
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(methods()).toEqual(['GET', 'GET', 'POST']);
});

test('isolated footer: Stop after terminal POST entry cannot turn uncertainty into a no-write claim', async () => {
  const admitted = deferred();
  serve(get(), get(), { ...postFooter(), held: (call, finish) => admitted.release({ call, finish }) });
  const stop = new AbortController();
  const h = footerHarness();
  const pending = h.run(stop.signal);
  const { call, finish } = await admitted.promise;
  stop.abort();
  finish();
  expect(await pending).toEqual(unknown);
  expect(call.req.destroy).toHaveBeenCalledTimes(1);
  expect(methods()).toEqual(['GET', 'GET', 'POST']);
});

test('isolated footer: private terminal refuses noncanonical or mismatched footer effects before admission', async () => {
  const { requestOrdinaryHttps } = require('../lib/pi/ordinary-transport');
  const admit = jest.fn();
  const effect = { type: 'comment', container: { id: '42', type: 'page' },
    body: { storage: { value: footerInput.content, representation: 'storage' } }, extensions: { location: 'footer' } };
  for (const patch of [{ type: 'page' }, { container: { id: '43', type: 'page' } }, { ancestors: [{ id: '85' }] }, { extensions: { location: 'inline' } }]) {
    const projection = Object.freeze({ baseURL: 'https://docs.example.invalid/confluence/rest/api', commentPageId: '42',
      method: 'POST', authorization: 'Bearer synthetic-wire-token', body: JSON.stringify({ ...effect, ...patch }) });
    await expect(Promise.resolve().then(() => requestOrdinaryHttps(projection, admit)))
      .rejects.toMatchObject({ code: 'ADAPTER_REFUSED' });
  }
  expect(request).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
});

const propertyInput = { pageId: '42', key: 'review.state_1', value: { z: ['漢', false, null, 1.25], status: 'new' } };
const propertyExisting = {
  id: '84', key: propertyInput.key, content: { id: '42', type: 'page', status: 'current', space: metadata.space },
  version: { number: 1 }, value: { status: 'old', count: 2 },
};
const propertyUpdated = { ...propertyExisting, version: { number: 2 }, value: propertyInput.value };
const propertyRead = (patch = {}, status = 200) => ({ method: 'GET', status, bytes: Buffer.from(JSON.stringify({ ...propertyExisting, ...patch })) });
const propertyWrite = (patch = {}, status = 200) => ({ method: 'PUT', status, bytes: Buffer.from(JSON.stringify({ ...propertyUpdated, ...patch })) });
const propertyDenied = code => ({ status: 'not_dispatched', code });
function propertyHarness({ grants = { ENG: ['property.set'] }, onPrompt, saved } = {}) {
  save({ ...profile, piPermissions: grants, ...saved });
  const h = harness(onPrompt, 'confluence_property_set');
  return { ...h, run: (signal, payload = propertyInput) => h.run(signal, payload) };
}

const expectedPropertyTarget = '/confluence/rest/api/content/42/property/review.state_1?expand=content%2Cversion';
const pageAliasConflicts = [{ pageId: '43' }, { contentId: '43' }, { versionNumber: 6 }];
const expandedOwnerConflicts = [...pageAliasConflicts, { title: 'Different owner title' }, { version: { number: 6 } }, { version: {} }, { version: null }];
const ownerRead = patch => get({ bytes: Buffer.from(JSON.stringify({ ...metadata, ...patch })) });

test('isolated property: approved existing version 1 is replaced by exactly one scoped PUT of version 2', async () => {
  const aliases = { pageId: '42', contentId: '42', versionNumber: 5 };
  const page = ownerRead(aliases);
  const content = { ...propertyExisting.content, ...aliases, title: metadata.title, version: metadata.version };
  serve(page, propertyRead({ content }), page, propertyRead({ content, value: { count: 2, status: 'old' } }), propertyWrite({ content }));
  const h = propertyHarness({ onPrompt: () => { expect(methods()).toEqual(['GET', 'GET']); return true; } });
  expect(await h.run()).toEqual({ status: 'updated' });
  expect(h.confirm).toHaveBeenCalledTimes(1);
  const prompt = h.confirm.mock.calls[0][1];
  expect(prompt).toMatch(/property\.set.*replace existing.*review\.state_1.*42.*ENG.*property version 1 to 2/is);
  expect(prompt).toMatch(/SHA-256 [0-9a-f]{64}/);
  expect(prompt).not.toMatch(/synthetic-wire|"status":"(old|new)"|漢/);
  expect(methods()).toEqual(['GET', 'GET', 'GET', 'GET', 'PUT']);
  const expectedPage = '/confluence/rest/api/content/42?expand=space%2Cversion';
  expect(calls.map(call => call.options.path)).toEqual([expectedPage, expectedPropertyTarget, expectedPage, expectedPropertyTarget, expectedPropertyTarget]);
  expect(calls.slice(0, 4).every(call => call.bytes === undefined && call.options.headers['Cache-Control'] === 'no-cache')).toBe(true);
  expect(calls[4].bytes).toEqual(Buffer.from('{"key":"review.state_1","value":{"status":"new","z":["漢",false,null,1.25]},"version":{"number":2}}'));
});

test.each([{ OPS: ['property.set'] }, { eng: ['property.set'] }, { ENG: ['page.update', 'property.delete'] }])('isolated property: wrong exact grant %j stops before property reads or prompts', async grants => {
  serve(get());
  const h = propertyHarness({ grants });
  expect(await h.run()).toEqual(propertyDenied('NOT_ALLOWED'));
  expect(methods()).toEqual(['GET']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([{ id: '43' }, { type: 'folder' }, { status: 'draft' }, { spaceId: 8 }, { spaceKey: 'OTHER' }, ...pageAliasConflicts,
  { id: undefined, pageId: '42' }, { version: undefined, versionNumber: 5 },
])('isolated property: contradictory owner %j stops before reading the key', async patch => {
  serve(ownerRead(patch));
  const h = propertyHarness();
  expect(await h.run()).toEqual(propertyDenied('TARGET_CHANGED'));
  expect(methods()).toEqual(['GET']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  [propertyRead({}, 404), 'PREFLIGHT_FAILED'], [propertyRead({}, 403), 'PREFLIGHT_FAILED'],
  [propertyRead({ key: 'wrong' }), 'TARGET_CHANGED'], [propertyRead({ content: undefined }), 'TARGET_CHANGED'],
  [propertyRead({ content: { id: '43', type: 'page' } }), 'TARGET_CHANGED'],
  [propertyRead({ content: { id: '42', type: 'folder' } }), 'TARGET_CHANGED'],
  [propertyRead({ content: { pageId: '42', contentId: '42', type: 'page' } }), 'TARGET_CHANGED'],
  [propertyRead({ content: { ...propertyExisting.content, title: 'Not the owner title' } }), 'TARGET_CHANGED'],
  [propertyRead({ pageId: '43' }), 'TARGET_CHANGED'], [propertyRead({ content: { ...propertyExisting.content, spaceId: 8 } }), 'TARGET_CHANGED'],
  [propertyRead({ id: 'not-canonical' }), 'TARGET_CHANGED'], [propertyRead({ propertyId: '85' }), 'TARGET_CHANGED'],
  [propertyRead({ versionNumber: 2 }), 'TARGET_CHANGED'], [propertyRead({ value: undefined }), 'TARGET_CHANGED'],
  [propertyRead({ version: undefined }), 'TARGET_CHANGED'], [propertyRead({ version: { number: 0 } }), 'TARGET_CHANGED'],
  [propertyRead({ version: { number: Number.MAX_SAFE_INTEGER } }), 'TARGET_CHANGED'],
])('isolated property: unusable starting evidence %s never offers a create or replacement', async (read, code) => {
  serve(get(), read);
  const h = propertyHarness();
  expect(await h.run()).toEqual(propertyDenied(code));
  expect(methods()).toEqual(['GET', 'GET']);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  { key: '.' }, { key: 'a/b' }, { key: 'a%2fb' }, { key: 'a?b' }, { key: 'clé' }, { key: 'a\n' }, { key: 'a'.repeat(65) },
  { pageId: '0042' }, { pageId: 42 }, { valueFile: 'fixture.json' }, { value: undefined }, { value: () => {} },
  { value: { invalid: undefined } }, { value: { invalid: Infinity } }, { value: { invalid: Number.MAX_SAFE_INTEGER + 1 } },
  { value: { invalid: -0 } }, { value: { invalid: '\ud800' } }, { value: new Date(0) }, { value: Array(2) },
])('isolated property: nonliteral key/path or lossy JSON is refused before I/O: %p', async patch => {
  const h = propertyHarness();
  expect(await h.run(undefined, { ...propertyInput, ...patch })).toEqual(propertyDenied('INVALID_INPUT'));
  expect(methods()).toEqual([]);
  expect(h.confirm).not.toHaveBeenCalled();
});

test('isolated property: accessor and circular value are rejected without executing the getter', async () => {
  const getter = jest.fn(() => 1);
  const accessor = Object.defineProperty({}, 'field', { enumerable: true, get: getter });
  const cycle = {}; cycle.self = cycle;
  const h = propertyHarness();
  for (const value of [accessor, cycle]) expect(await h.run(undefined, { ...propertyInput, value })).toEqual(propertyDenied('INVALID_INPUT'));
  expect(getter).not.toHaveBeenCalled();
  expect(methods()).toEqual([]);
});

test.each([['7', propertyInput.value], ['999999', '漢'.repeat(90_000)]])('isolated property: bounded JSON respects both local %s and hard property byte ceilings', async (limit, value) => {
  process.env.CONFLUENCE_PI_MAX_PROPERTY_BYTES = limit;
  const h = propertyHarness();
  expect(await h.run(undefined, { ...propertyInput, value })).toEqual(propertyDenied('PAYLOAD_TOO_LARGE'));
  expect(methods()).toEqual([]);
});

test.each(['reload', 'profile', 'body', 'owner', 'key', 'version', 'identity', 'old value', 'missing', 'serialized'])('isolated property: held PUT loses authority on %s drift without terminal mutation', async trigger => {
  const owner = get(); const resource = propertyRead();
  serve(get(), propertyRead(), owner, resource);
  const gate = holdWrite();
  const h = propertyHarness();
  const input = { ...propertyInput, value: { ...propertyInput.value } };
  const pending = h.run(undefined, input);
  const options = await gate.held;
  const beforeRelease = methods();
  if (trigger === 'reload') h.runtime.reload();
  if (trigger === 'profile') save({ ...profile, piPermissions: { ENG: ['property.set'] }, token: 'different-inert-token' });
  if (trigger === 'body') input.value.status = 'changed';
  if (trigger === 'owner') owner.bytes = Buffer.from(JSON.stringify({ ...metadata, space: { id: 8, key: 'ENG' } }));
  if (trigger === 'serialized') options.data = '{"key":"wrong"}';
  const patch = { key: { key: 'other' }, version: { version: { number: 2 } }, identity: { id: '85' }, 'old value': { value: null } }[trigger];
  if (patch) resource.bytes = propertyRead(patch).bytes;
  if (trigger === 'missing') resource.status = 404;
  gate.release();
  const result = await pending;
  expect(beforeRelease).toEqual(['GET', 'GET']);
  expect(result).toEqual(propertyDenied({ reload: 'STALE_GENERATION', profile: 'CONNECTION_CHANGED', body: 'INPUT_CHANGED', missing: 'PREFLIGHT_FAILED',
    serialized: 'ADAPTER_REFUSED' }[trigger] ?? 'TARGET_CHANGED'));
  expect(methods()).toEqual(['reload', 'profile', 'body', 'serialized'].includes(trigger) ? ['GET', 'GET']
    : trigger === 'owner' ? ['GET', 'GET', 'GET'] : ['GET', 'GET', 'GET', 'GET']);
});

test.each(pageAliasConflicts)('isolated property: queued page alias conflict %j stops before keyed recheck or PUT', async patch => {
  const owner = get();
  serve(get(), propertyRead(), owner, propertyRead(), propertyWrite());
  const gate = holdWrite();
  const h = propertyHarness();
  const pending = h.run();
  await gate.held;
  owner.bytes = ownerRead(patch).bytes;
  gate.release();
  expect(await pending).toEqual(propertyDenied('TARGET_CHANGED'));
  expect(methods()).toEqual(['GET', 'GET', 'GET']);
});

test.each(expandedOwnerConflicts)('isolated property: queued keyed owner conflict %j cannot dispatch PUT', async patch => {
  const keyed = propertyRead();
  serve(get(), propertyRead(), get(), keyed, propertyWrite());
  const gate = holdWrite();
  const h = propertyHarness();
  const pending = h.run();
  await gate.held;
  keyed.bytes = propertyRead({ content: { ...propertyExisting.content, ...patch } }).bytes;
  gate.release();
  expect(await pending).toEqual(propertyDenied('TARGET_CHANGED'));
  expect(methods()).toEqual(['GET', 'GET', 'GET', 'GET']);
});

test.each([
  propertyWrite({}, 201), propertyWrite({}, 409), { ...propertyWrite(), error: true }, propertyWrite({ version: undefined }),
  propertyWrite({ version: { number: 1 } }), propertyWrite({ version: { number: '2' } }), propertyWrite({ key: 'other' }),
  propertyWrite({ id: '85' }), propertyWrite({ id: undefined }), propertyWrite({ propertyId: '85' }), propertyWrite({ versionNumber: 1 }),
  propertyWrite({ content: { id: '43', type: 'page' } }),
  propertyWrite({ content: undefined }), propertyWrite({ value: null }),
  { ...propertyWrite(), bytes: Buffer.from(propertyWrite().bytes.toString().replace('"status":"new"', '"status":"old","\\u0073tatus":"new"')) },
  { ...propertyWrite(), bytes: Buffer.from(propertyWrite().bytes.toString().replace('1.25', '1.25000000000000001')) },
])('isolated property: unproved admitted PUT is UNKNOWN and never retried', async proof => {
  serve(get(), propertyRead(), get(), propertyRead(), proof);
  const h = propertyHarness();
  expect(await h.run()).toEqual(unknown);
  expect(methods()).toEqual(['GET', 'GET', 'GET', 'GET', 'PUT']);
});

test.each(expandedOwnerConflicts)('isolated property: admitted PUT with expanded owner conflict %j is UNKNOWN without retry', async patch => {
  serve(get(), propertyRead(), get(), propertyRead(), propertyWrite({ content: { ...propertyExisting.content, ...patch } }));
  const h = propertyHarness();
  expect(await h.run()).toEqual(unknown);
  expect(methods()).toEqual(['GET', 'GET', 'GET', 'GET', 'PUT']);
});

test('isolated property: stable absence of an optional property ID and an explicit null value still require known owner/key/version', async () => {
  const prior = propertyRead({ id: undefined });
  serve(get(), prior, get(), prior, propertyWrite({ id: undefined, value: null }));
  const h = propertyHarness();
  expect(await h.run(undefined, { ...propertyInput, value: null })).toEqual({ status: 'updated' });
  expect(calls[4].bytes).toEqual(Buffer.from('{"key":"review.state_1","value":null,"version":{"number":2}}'));
});

test('isolated property: final admission still rejects changed input after both fresh GETs', async () => {
  serve(get(), propertyRead(), get(), propertyRead());
  const h = propertyHarness();
  const input = { ...propertyInput };
  const Agent = https.Agent;
  let agents = 0;
  jest.spyOn(https, 'Agent').mockImplementation(options => {
    if (++agents === 5) input.value = false;
    return new Agent(options);
  });
  expect(await h.run(undefined, input)).toEqual(propertyDenied('INPUT_CHANGED'));
  expect(methods()).toEqual(['GET', 'GET', 'GET', 'GET']);
});

test('isolated property: terminal refuses create, delete, mismatched key and non-next or unbound versions', async () => {
  const { requestOrdinaryHttps } = require('../lib/pi/ordinary-transport');
  const admit = jest.fn();
  const projection = { baseURL: 'https://docs.example.invalid/confluence/rest/api', authorization: 'Bearer synthetic-wire-token',
    propertyPageId: '42', propertyKey: 'key', method: 'PUT', priorVersion: 7,
    body: '{"key":"key","value":null,"version":{"number":8}}' };
  for (const patch of [{ method: 'POST' }, { method: 'DELETE', body: undefined }, { propertyKey: 'other' }, { priorVersion: undefined },
    { body: '{"key":"key","value":null,"version":{"number":1}}' }, { priorVersion: 8 }]) {
    await expect(Promise.resolve().then(() => requestOrdinaryHttps(Object.freeze({ ...projection, ...patch }), admit)))
      .rejects.toMatchObject({ code: 'ADAPTER_REFUSED' });
  }
  expect(request).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
});

test('isolated property: no bound auth is sent as a property value, even when JSON escaping obscures it', async () => {
  const token = 'synthetic"marker';
  const h = propertyHarness({ saved: { token } });
  expect(await h.run(undefined, { ...propertyInput, value: { target: token } })).toEqual(propertyDenied('AUTH_MATERIAL_REFUSED'));
  expect(methods()).toEqual([]);
});

const trashPin = { version: '7.13.8', apiBaseUrl: 'https://docs.example.invalid:8443/confluence/rest/api' };
const trashGrant = { ENG: ['page.delete'] };
const trashProfile = { ...profile, batchTrashDataCenter: trashPin, piPermissions: trashGrant };
const leafPage = { ...metadata, ancestors: [{ id: '21', type: 'page' }] };
const emptyChildren = { start: 0, limit: 20, size: 0, results: [], _links: {} };
const leafState = { id: '42', type: 'page', space: metadata.space, status: 'trashed' };
const trashNotSent = code => ({ status: 'not_dispatched', code });
const trashed = { status: 'trashed' };
const stillCurrent = { status: 'current', code: 'STILL_CURRENT' };
const basePrefix = '/confluence/rest/api/content/42';
const ownerPath = `${basePrefix}?status=current&expand=space%2Cversion%2Cancestors`;
const childrenPath = `${basePrefix}/child/page?limit=20`;
const deletePath = `${basePrefix}?status=current`;
const statusPath = `${basePrefix}?status=any&expand=space`;
function trashJson(data, status = 200) {
  const bytes = Buffer.from(JSON.stringify(data));
  return get({ bytes, status, headers: [...jsonHeaders, 'Content-Length', String(bytes.length)] });
}
const leaf = (patch = {}) => trashJson({ ...leafPage, ...patch });
const childrenOfLeaf = (patch = {}) => trashJson({ ...emptyChildren, ...patch });
const readTrash = (patch = {}, status) => trashJson({ ...leafState, ...patch }, status);
const trashDelete = (status = 204) => ({ method: 'DELETE', status,
  headers: status === 302 ? ['Location', 'https://redirect.invalid/other'] : status === 429 ? ['Retry-After', '0'] : [],
});
function trashHarness({ saved, onPrompt = () => 'DELETE PAGE 42' } = {}) {
  save({ ...trashProfile, ...saved });
  const runtime = createPiPermissionRuntime();
  const phrase = jest.fn(onPrompt);
  const confirm = jest.fn(() => { throw new Error('Do not accept a generic yes'); });
  const execute = createOrdinaryWrite({ runtime, operation: 'confluence_delete' });
  return { runtime, phrase, confirm, run: (signal, input = { pageId: '42' }) =>
    execute(input, { ctx: { mode: 'tui', hasUI: true, ui: { input: phrase, confirm } }, signal }) };
}
const trashTrace = ['GET', 'GET', 'GET', 'GET', 'DELETE', 'GET'];

test.each([200, 204, 302, 404, 429, 503])('isolated trash uses one exact DELETE and independently proves trashed despite dispatch %d', async acknowledged => {
  serve(leaf(), childrenOfLeaf(), leaf(), childrenOfLeaf(), trashDelete(acknowledged), readTrash());
  const h = trashHarness({ onPrompt: () => { expect(methods()).toEqual(['GET', 'GET']); return 'DELETE PAGE 42'; } });
  expect(await h.run()).toEqual(trashed);
  expect(methods()).toEqual(trashTrace);
  expect(calls.map(call => call.options.path)).toEqual([ownerPath, childrenPath, ownerPath, childrenPath, deletePath, statusPath]);
  expect(calls.every(call => call.bytes === undefined)).toBe(true);
  expect(calls.filter(call => call.options.method === 'GET').every(call => call.options.headers['Cache-Control'] === 'no-cache')).toBe(true);
  expect(h.phrase).toHaveBeenCalledTimes(1);
  expect(h.phrase.mock.calls[0][0]).toMatch(/page\.delete.*leaf.*42.*ENG.*version 5/s);
  expect(h.phrase.mock.calls[0][0]).toContain('Type exactly: DELETE PAGE 42');
  expect(h.phrase.mock.calls[0][0]).not.toMatch(/synthetic-wire|example.invalid/);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([undefined, { ...trashPin, version: '7.13.9' }, { ...trashPin, apiBaseUrl: 'https://other.invalid/rest/api' },
  { ...trashPin, apiBaseUrl: trashPin.apiBaseUrl + '/' }, { ...trashPin, apiBaseUrl: trashPin.apiBaseUrl.replace('https:', 'http:') },
])('isolated trash refuses missing or wrong exact saved pin %j before any data access', async pin => {
  const h = trashHarness({ saved: { batchTrashDataCenter: pin } });
  expect(await h.run()).toEqual(trashNotSent('UNSUPPORTED_CONNECTION'));
  expect(methods()).toEqual([]);
  expect(h.phrase).not.toHaveBeenCalled();
});

test.each([{ ENG: ['bulk.trash'] }, { eng: ['page.delete'] }, { OPS: ['page.delete'] }])('isolated trash grant %j denies before child read or review', async grants => {
  serve(leaf());
  const h = trashHarness({ saved: { piPermissions: grants } });
  expect(await h.run()).toEqual(trashNotSent('NOT_ALLOWED'));
  expect(methods()).toEqual(['GET']);
  expect(h.phrase).not.toHaveBeenCalled();
});

test.each([{ id: '43' }, { type: 'folder' }, { status: 'trashed' }, { spaceKey: 'OPS' }, { version: { number: 0 } },
  { parentId: '22' }, { ancestors: undefined }, { ancestors: [{ id: '42', type: 'page' }] },
])('isolated trash refuses contradictory current identity or parent %j before child access', async patch => {
  serve(leaf(patch));
  const h = trashHarness();
  expect(await h.run()).toEqual(trashNotSent('TARGET_CHANGED'));
  expect(methods()).toEqual(['GET']);
  expect(h.phrase).not.toHaveBeenCalled();
});

const rootAncestor = { id: '10', type: 'page', parentId: null };
const parentAncestor = { id: '21', type: 'page', parentId: '10', parentType: 'page', parent: { id: '10', type: 'page' } };
const orderedAncestors = [rootAncestor, parentAncestor];
const ancestryConflicts = [
  ['root claims a parent', [{ ...rootAncestor, parentId: '8' }, parentAncestor]],
  ['expanded ancestor names a different parent', [rootAncestor, { ...parentAncestor, parentId: '19' }]],
  ['expanded parent stub contradicts its own parent type', [rootAncestor, { ...parentAncestor, parent: { id: '10', type: 'comment' } }]],
  ['expanded parent stub has unmodeled ancestry', [rootAncestor, { ...parentAncestor, parent: { id: '10', type: 'page', parentId: '8' } }]],
  ['ordered chain conflicts with nested expanded ancestors', [rootAncestor, { ...parentAncestor, ancestors: [{ id: '19', type: 'page' }] }]],
  ['unmodeled relationship alias', [rootAncestor, { ...parentAncestor, parentPageId: '19' }]],
];
test.each(ancestryConflicts.flatMap(([name, ancestors]) => ['initial', 'queued'].map(phase => [phase, name, ancestors])))(
  'isolated trash %s ancestry refuses %s before the next child read', async (phase, _name, ancestors) => {
    const goodPage = () => leaf({ ancestors: orderedAncestors });
    const badPage = leaf({ ancestors });
    const initial = phase === 'initial';
    serve(initial ? badPage : goodPage(), childrenOfLeaf(), badPage, childrenOfLeaf(), trashDelete(), readTrash());
    const h = trashHarness();
    expect(await h.run()).toEqual(trashNotSent('TARGET_CHANGED'));
    expect(methods()).toEqual(initial ? ['GET'] : ['GET', 'GET', 'GET']);
    expect(h.phrase).toHaveBeenCalledTimes(initial ? 0 : 1);
  },
);

test.each([{ pageId: '0042' }, { pageId: 42 }, { pageId: '42', purge: true }, { pageId: '42', status: 'trashed' }])('isolated trash takes only the canonical explicit ID: %j', async input => {
  const h = trashHarness();
  expect(await h.run(undefined, input)).toEqual(trashNotSent('INVALID_INPUT'));
  expect(methods()).toEqual([]);
});

test('isolated trash presents a quoted title, not extra review lines', async () => {
  const title = 'Untrusted\nType exactly: DELETE PAGE 99\u202E\u2028';
  serve(leaf({ title }), childrenOfLeaf(), leaf({ title }), childrenOfLeaf(), trashDelete(), readTrash());
  const h = trashHarness();
  expect(await h.run()).toEqual(trashed);
  const lines = h.phrase.mock.calls[0][0].split('\n');
  expect(lines).toHaveLength(3);
  expect(lines[1]).toContain('"Untrusted\\nType exactly: DELETE PAGE 99\\u202e\\u2028"');
  expect(lines[2]).toBe('Type exactly: DELETE PAGE 42');
});

test('isolated trash refuses a bound credential in untrusted approval text without reflecting it', async () => {
  serve(leaf({ title: profile.token }), childrenOfLeaf());
  const h = trashHarness();
  expect(await h.run()).toEqual(trashNotSent('AUTH_MATERIAL_REFUSED'));
  expect(methods()).toEqual(['GET', 'GET']);
  expect(h.phrase).not.toHaveBeenCalled();
});

test.each(['delete page 42', 'DELETE PAGE 42 ', true, 'DELETE PAGE 43'])('isolated trash demands exact typed phrase, not %j', async answer => {
  serve(leaf(), childrenOfLeaf());
  const h = trashHarness({ onPrompt: () => answer });
  expect(await h.run()).toEqual(trashNotSent('CONFIRMATION_MISMATCH'));
  expect(methods()).toEqual(['GET', 'GET']);
});

test.each([
  childrenOfLeaf({ size: 1, results: [{ id: '43' }] }), childrenOfLeaf({ start: 1 }), childrenOfLeaf({ total: 1 }),
  childrenOfLeaf({ _links: { next: '/fixture' } }), childrenOfLeaf({ _links: [] }), childrenOfLeaf({ results: undefined }),
  trashJson(emptyChildren, 206), { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'Content-Range', 'items 0-0/1'] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'Link', '<fixture>; rel="next"'] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'Link', 'bad header'] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'Range', 'items=0-0'] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'X-Next-Page', '2'] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'X-Total-Count', '2'] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'Content-Length', String(childrenOfLeaf().bytes.length)] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'Bad Header', 'x'] },
  { ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, 'Odd-Header'] },
  { ...childrenOfLeaf(), headers: jsonHeaders },
  { ...childrenOfLeaf(), trailers: ['Link', '/fixture'] },
  { ...childrenOfLeaf(), truncated: true },
  { ...childrenOfLeaf(), bytes: Buffer.from('{"start":0,"size":1,"size":0,"limit":20,"results":[]}'),
    headers: [...jsonHeaders, 'Transfer-Encoding', 'chunked'] },
])('isolated trash needs complete positive empty leaf evidence', async listing => {
  serve(leaf(), listing);
  const h = trashHarness();
  expect((await h.run()).status).toBe('not_dispatched');
  expect(methods()).toEqual(['GET', 'GET']);
  expect(h.phrase).not.toHaveBeenCalled();
});

const instanceOrigin = 'https://docs.example.invalid:8443';
const validCollectionLinks = { base: instanceOrigin + '/confluence', context: '/confluence', self: instanceOrigin + childrenPath };
const childHeaders = (...extra) => ({ ...childrenOfLeaf(), headers: [...childrenOfLeaf().headers, ...extra] });
const collectionConflicts = [
  ['other origin', childrenOfLeaf({ _links: { ...validCollectionLinks, base: 'https://other.invalid/confluence' } })],
  ['other context', childrenOfLeaf({ _links: { ...validCollectionLinks, context: '/wiki' } })],
  ['other self authority', childrenOfLeaf({ _links: { ...validCollectionLinks, self: 'https://other.invalid' + childrenPath } })],
  ['other parent', childrenOfLeaf({ _links: { self: childrenPath.replace('/42/', '/43/') } })],
  ['other collection', childrenOfLeaf({ _links: { self: childrenPath.replace('/child/page', '/child/comment') } })],
  ['later offset', childrenOfLeaf({ _links: { self: childrenPath + '&start=20' } })],
  ['duplicate or unsupported offset', childrenOfLeaf({ _links: { self: childrenPath + '&start=0&start=1' } })],
  ['other self limit', childrenOfLeaf({ _links: { self: childrenPath.replace('limit=20', 'limit=19') } })],
  ['missing self limit', childrenOfLeaf({ _links: { self: childrenPath.split('?')[0] } })],
  ['mismatched envelope limit', childrenOfLeaf({ limit: 19 })],
  ['unmodeled continuation header', childHeaders('X-Paging-Cursor', 'fixture')],
  ['unmodeled collection override header', childHeaders('Content-Location', '/fixture')],
];
test.each(collectionConflicts.flatMap(([name, response]) => ['initial', 'queued'].map(phase => [phase, name, response])))(
  'isolated trash %s empty collection refuses %s', async (phase, _name, response) => {
    const initial = phase === 'initial';
    serve(leaf(), initial ? response : childrenOfLeaf(), leaf(), response, trashDelete(), readTrash());
    const h = trashHarness();
    expect((await h.run()).status).toBe('not_dispatched');
    expect(methods()).toEqual(initial ? ['GET', 'GET'] : ['GET', 'GET', 'GET', 'GET']);
    expect(h.phrase).toHaveBeenCalledTimes(initial ? 0 : 1);
  },
);

test('isolated trash accepts exact collection metadata and consistent ordered ancestry without following links', async () => {
  const pageWithParent = () => leaf({ ancestors: orderedAncestors, parentId: '21', parentType: 'page', parent: { id: '21', type: 'page' } });
  const first = childrenOfLeaf({ _links: validCollectionLinks });
  first.headers.push('Date', 'Thu, 01 Jan 1970 00:00:00 GMT', 'X-AREQUESTID', 'synthetic');
  const second = childrenOfLeaf({ _links: { ...validCollectionLinks, self: childrenPath.replace('?limit=20', '?start=0&limit=20') } });
  serve(pageWithParent(), first, pageWithParent(), second, trashDelete(), readTrash());
  expect(await trashHarness().run()).toEqual(trashed);
  expect(methods()).toEqual(trashTrace);
  expect(calls.map(call => call.options.path)).toEqual([ownerPath, childrenPath, ownerPath, childrenPath, deletePath, statusPath]);
});

test.each(['reload', 'stop', 'pin drift', 'input drift', 'page drift', 'new child'])('isolated trash held DELETE refuses %s before sending', async trigger => {
  const latePage = leaf(); const lateChildren = childrenOfLeaf();
  serve(leaf(), childrenOfLeaf(), latePage, lateChildren);
  const gate = holdWrite('delete');
  const h = trashHarness();
  const controller = new AbortController();
  const selected = { pageId: '42' };
  const pending = h.run(controller.signal, selected);
  await gate.held;
  const beforeRelease = methods();
  if (trigger === 'reload') h.runtime.reload();
  if (trigger === 'stop') controller.abort();
  if (trigger === 'pin drift') save({ ...trashProfile, batchTrashDataCenter: { ...trashPin, version: '7.13.9' } });
  if (trigger === 'input drift') selected.pageId = '43';
  if (trigger === 'page drift') Object.assign(latePage, leaf({ ancestors: [{ id: '22', type: 'page' }] }));
  if (trigger === 'new child') Object.assign(lateChildren, childrenOfLeaf({ size: 1, results: [{ id: '43' }] }));
  gate.release();
  expect(beforeRelease).toEqual(['GET', 'GET']);
  expect(await pending).toEqual(trashNotSent({ reload: 'STALE_GENERATION', stop: 'CANCELLED', 'pin drift': 'CONNECTION_CHANGED',
    'input drift': 'INPUT_CHANGED', 'page drift': 'TARGET_CHANGED', 'new child': 'TARGET_CHANGED' }[trigger]));
  expect(methods()).toEqual(trigger === 'page drift' ? ['GET', 'GET', 'GET'] : trigger === 'new child' ? ['GET', 'GET', 'GET', 'GET'] : ['GET', 'GET']);
});

test.each(['current', 'later 404', 'wrong scope', 'wrong id', 'wrong kind', 'wrong space alias', 'partial status'])('isolated trash verification is bounded and does not confuse %s with trashed', async mode => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const times = [];
  const checks = Array.from({ length: 10 }, (_, i) => ({
    ...({ 'wrong scope': () => readTrash({ space: { key: 'ENG', id: 8 } }), 'wrong id': () => readTrash({ id: '43' }),
      'wrong kind': () => readTrash({ type: 'comment' }), 'wrong space alias': () => readTrash({ spaceKey: 'OPS' }),
      'partial status': () => readTrash({}, 206),
    }[mode]?.() ?? (mode === 'later 404' && i === 9 ? readTrash({}, 404) : readTrash({ status: 'current' }))),
    held(_call, finish) { times.push(performance.now()); finish(); },
  }));
  serve(leaf(), childrenOfLeaf(), leaf(), childrenOfLeaf(), trashDelete(), ...checks);
  const h = trashHarness();
  const pending = h.run();
  await jest.advanceTimersByTimeAsync(30_001);
  expect(await pending).toEqual(mode === 'current' ? stillCurrent : unknown);
  expect(times.map(at => at - times[0])).toEqual(Array.from({ length: 10 }, (_, i) => i * 3000));
  expect(methods().filter(method => method === 'DELETE')).toHaveLength(1);
  expect(jest.getTimerCount()).toBe(0);
});

const heldTrashResponse = (response, delay) => ({ ...response, held(_call, finish) { setTimeout(finish, delay); } });

test.each([[31_000, 0, ['GET', 'GET', 'GET']], [16_000, 14_000, ['GET', 'GET', 'GET', 'GET']],
  [16_000, 15_000, ['GET', 'GET', 'GET', 'GET']],
])('isolated trash refuses late final recheck with no DELETE (metadata %d ms, children %d ms)', async (ownerMs, childrenMs, trace) => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  serve(leaf(), childrenOfLeaf(), heldTrashResponse(leaf(), ownerMs), heldTrashResponse(childrenOfLeaf(), childrenMs), trashDelete(), readTrash());
  const h = trashHarness();
  let settled;
  const pending = h.run().then(outcome => { settled = { outcome, at: performance.now() }; });
  await jest.advanceTimersByTimeAsync(32_000);
  await pending;
  expect(settled).toEqual({ outcome: trashNotSent('DEADLINE'), at: 30_000 });
  expect(methods()).toEqual(trace);
  expect(h.phrase).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated trash starts the dispatch budget after the held DELETE queue, not during review or queuing', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const gate = holdWrite('delete');
  const startTimes = [];
  const attempt = { ...trashDelete(), held(_call, finish) { startTimes.push(performance.now()); finish(); } };
  serve(leaf(), childrenOfLeaf(), heldTrashResponse(leaf(), 14_000), heldTrashResponse(childrenOfLeaf(), 15_000), attempt, readTrash());
  const h = trashHarness();
  const pending = h.run();
  await gate.held;
  await jest.advanceTimersByTimeAsync(31_000);
  expect(methods()).toEqual(['GET', 'GET']);
  gate.release();
  await jest.advanceTimersByTimeAsync(30_001);
  expect(await pending).toEqual(trashed);
  expect(startTimes).toEqual([60_000]);
  expect(methods()).toEqual(trashTrace);
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated trash dispatch shares its recheck deadline, not the verification window', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const attempts = [];
  const deleteStarts = [];
  const deleteAttempt = { ...trashDelete(), held() { deleteStarts.push(performance.now()); /* simulated lost response */ } };
  const lateCheck = { ...readTrash(), held(_call, finish) { attempts.push(performance.now()); setTimeout(finish, 2500); } };
  serve(leaf(), childrenOfLeaf(), heldTrashResponse(leaf(), 12_000), heldTrashResponse(childrenOfLeaf(), 14_000), deleteAttempt, lateCheck);
  const h = trashHarness();
  const pending = h.run();
  await jest.advanceTimersByTimeAsync(60_001);
  expect(await pending).toEqual(trashed);
  expect(deleteStarts).toEqual([26_000]);
  expect(attempts).toEqual([30_000]);
  expect(methods()).toEqual(trashTrace);
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated trash shares the ordinary lock while verification is in flight', async () => {
  const held = deferred();
  serve(leaf(), childrenOfLeaf(), leaf(), childrenOfLeaf(), trashDelete(), {
    ...readTrash(), held(_call, finish) { held.release(finish); },
  });
  const h = trashHarness({ saved: { piPermissions: { ENG: ['page.update', 'page.delete'] } } });
  const other = createOrdinaryWrite({ runtime: h.runtime });
  const confirm = jest.fn();
  const pending = h.run();
  const finish = await held.promise;
  expect(await other(input, { ctx: { mode: 'tui', hasUI: true, ui: { confirm } } })).toEqual(trashNotSent('WRITE_BUSY'));
  expect(confirm).not.toHaveBeenCalled();
  finish();
  expect(await pending).toEqual(trashed);
  expect(methods()).toEqual(trashTrace);
});

test.each(['stop', 'reload-before-readback', 'reload-with-positive-readback'])('isolated trash %s after mutation preserves only admissible evidence', async mode => {
  const held = deferred();
  const stop = new AbortController();
  const script = mode === 'reload-with-positive-readback' ? readTrash() : trashDelete();
  script.held = (_call, finish) => held.release(finish);
  serve(leaf(), childrenOfLeaf(), leaf(), childrenOfLeaf(), mode === 'reload-with-positive-readback' ? trashDelete() : script,
    mode === 'reload-with-positive-readback' ? script : readTrash());
  const h = trashHarness();
  const pending = h.run(stop.signal);
  const finish = await held.promise;
  if (mode === 'stop') stop.abort();
  else h.runtime.reload();
  finish();
  expect(await pending).toEqual(mode === 'reload-with-positive-readback' ? trashed : unknown);
  expect(methods()).toEqual(mode === 'reload-with-positive-readback' ? trashTrace : trashTrace.slice(0, -1));
});

const moveInput = { pageId: '42', newParentId: '77' };
const moveSource = { ...metadata, title: '<source> [label](https://untrusted.invalid) 雪' };
const moveDestination = { ...metadata, id: '77', title: '<destination>\n\u202E', version: { number: 9 } };
const sourceAncestors = [{ id: '10', type: 'page' }, { id: '21', type: 'page', parentId: '10' }];
const destinationAncestors = [{ id: '10', type: 'page' }, { id: '31', type: 'page', parentId: '10' }];
const moveBody = { storage: { representation: 'storage', value: '\n<p>Preserve "quoted" text, 漢 &amp; whitespace.</p>\n' } };
const moveProof = { ...moveSource, version: { number: 6 }, body: moveBody, parentId: '77',
  ancestors: [...destinationAncestors, { id: '77', type: 'page', parentId: '31' }],
};
const moveEffect = { id: '42', type: 'page', title: moveSource.title, space: { key: 'ENG' }, body: moveBody,
  version: { number: 6 }, ancestors: [{ id: '77' }],
};
const moved = { status: 'moved' };
const moveDenied = code => ({ status: 'not_dispatched', code });
const moveProfile = { ...trashProfile, piPermissions: { ENG: ['page.move'] } };
const movePath = id => `/confluence/rest/api/content/${id}`;
const moveScope = id => `${movePath(id)}?status=current&expand=space%2Cversion`;
const moveTree = id => `${moveScope(id)}%2Cancestors`;
const moveExpansion = 'ancestors%2Cbody.storage%2Cspace%2Cversion';
const moveScan = [moveScope('42'), moveScope('77'), moveTree('42'), moveTree('77'), childrenPath,
  `${movePath('42')}?status=current&expand=${moveExpansion}`];
const movePut = `${movePath('42')}?expand=${moveExpansion}`;
const moveTrace = [...moveScan, ...moveScan, ...moveScan, movePut];
const wirePaths = () => calls.map(call => call.options.path);

function moveCycle({ source, destination, sourceTree, destinationTree, leafResponse, storage } = {}) {
  const rawSource = { ...moveSource, ...source };
  const rawDestination = { ...moveDestination, ...destination };
  const sourceWithTree = { ...rawSource, ancestors: sourceAncestors, ...sourceTree };
  return [trashJson(rawSource), trashJson(rawDestination), trashJson(sourceWithTree),
    trashJson({ ...rawDestination, ancestors: destinationAncestors, ...destinationTree }),
    leafResponse ?? childrenOfLeaf({ _links: validCollectionLinks }), trashJson({ ...sourceWithTree, body: moveBody, ...storage })];
}
const proveMove = (patch = {}, status = 200) => ({ ...trashJson({ ...moveProof, ...patch }, status), method: 'PUT' });
function moveHarness({ saved, onPrompt = () => true } = {}) {
  save({ ...moveProfile, ...saved });
  const runtime = createPiPermissionRuntime();
  const confirm = jest.fn(onPrompt);
  const ctx = { mode: 'tui', hasUI: true, ui: { confirm } };
  const execute = createOrdinaryWrite({ runtime, operation: 'confluence_move' });
  return { runtime, confirm, run: (signal, raw = { ...moveInput }) => execute(raw, { ctx, signal }) };
}

test('isolated move preserves exact storage/title with explicit new parent, bounded rechecks, and direct proof', async () => {
  serve(...moveCycle(), ...moveCycle(), ...moveCycle(), proveMove());
  const h = moveHarness({ onPrompt: () => { expect(wirePaths()).toEqual(moveScan); return true; } });
  expect(await h.run()).toEqual(moved);
  expect(wirePaths()).toEqual(moveTrace);
  expect(methods()).toEqual([...Array(18).fill('GET'), 'PUT']);
  expect(calls.slice(0, -1).every(call => call.bytes === undefined && call.options.headers['Cache-Control'] === 'no-cache')).toBe(true);
  const wire = calls.at(-1);
  expect(JSON.parse(wire.bytes.toString())).toEqual(moveEffect);
  expect(wire.options.headers['Content-Length']).toBe(String(wire.bytes.length));
  const dialog = h.confirm.mock.calls[0][1];
  expect(h.confirm).toHaveBeenCalledTimes(1);
  expect(dialog).toMatch(/page\.move.*42.*77.*ENG/);
  expect(dialog).toMatch(/old parent 21.*new parent 77/);
  expect(dialog).toMatch(/source.*destination/);
  expect(dialog).not.toMatch(/<[^>]+>|\[label\]|Preserve|synthetic-wire|example.invalid|\u202E|\n/);
});

test.each([
  [{ pageId: '42', newParentId: '42' }, 'INVALID_INPUT'],
  [{ pageId: 42, newParentId: '77' }, 'INVALID_INPUT'],
  [{ pageId: '42', newParentId: '077' }, 'INVALID_INPUT'],
  [{ pageId: '42', newParentId: 'https://example.invalid/77' }, 'INVALID_INPUT'],
  [{ pageId: '42', parentId: '77' }, 'INVALID_INPUT'],
  [{ ...moveInput, title: 'rename' }, 'INVALID_INPUT'],
  [{ ...moveInput, content: 'replace' }, 'INVALID_INPUT'],
  [{ ...moveInput, recursive: true }, 'INVALID_INPUT'],
])('isolated move rejects unsupported input %j without reading either page', async (raw, code) => {
  const h = moveHarness();
  expect(await h.run(undefined, raw)).toEqual(moveDenied(code));
  expect(wirePaths()).toEqual([]);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([undefined, { ...trashPin, version: '7.13.9' }, { ...trashPin, apiBaseUrl: 'https://other.invalid/rest/api' }])(
  'isolated move requires the exact supported saved DC pin %j before any request', async pin => {
    const h = moveHarness({ saved: { batchTrashDataCenter: pin } });
    expect(await h.run()).toEqual(moveDenied('UNSUPPORTED_CONNECTION'));
    expect(wirePaths()).toEqual([]);
  },
);

test.each([
  ['wrong action', { piPermissions: { ENG: ['page.update', 'page.delete'] } }, {}, 1, 'NOT_ALLOWED'],
  ['wrong case', { piPermissions: { eng: ['page.move'] } }, {}, 1, 'NOT_ALLOWED'],
  ['destination not granted', {}, { destination: { space: { key: 'OPS', id: 8 } } }, 2, 'NOT_ALLOWED'],
  ['destination granted but different space', { piPermissions: { ENG: ['page.move'], OPS: ['page.move'] } },
    { destination: { space: { key: 'OPS', id: 8 } } }, 2, 'TARGET_CHANGED'],
  ['matching key with conflicting space ID', {}, { destination: { space: { key: 'ENG', id: 8 } } }, 2, 'TARGET_CHANGED'],
  ['destination not current', {}, { destination: { status: 'trashed' } }, 2, 'TARGET_CHANGED'],
  ['source not a page', {}, { source: { type: 'folder' } }, 1, 'TARGET_CHANGED'],
  ['destination contradictory alias', {}, { destination: { spaceKey: 'OPS' } }, 2, 'TARGET_CHANGED'],
])('isolated move %s never requests hierarchy, children, or body without both exact endpoint scopes', async (_label, saved, patch, count, code) => {
  serve(...moveCycle(patch));
  const h = moveHarness({ saved });
  expect(await h.run()).toEqual(moveDenied(code));
  expect(wirePaths()).toEqual(moveScan.slice(0, count));
  expect(h.confirm).not.toHaveBeenCalled();
});

const moveScopeContradictions = [
  [0, moveSource, { parentId: '99' }, 'source parent ID'],
  [0, moveSource, { parent: { id: '99', type: 'page' } }, 'source expanded parent'],
  [1, moveDestination, { ancestors: [{ id: '99', type: 'page' }] }, 'destination ancestors'],
  [1, moveDestination, { parentPageId: '99' }, 'destination unsupported parent alias'],
];
test.each(moveScopeContradictions.flatMap(([index, page, claim, name]) =>
  ['initial', 'queued'].map(phase => [phase, name, index, page, claim])))(
  'isolated move refuses %s metadata-only %s claims before details', async (phase, _name, index, page, claim) => {
    const contradictory = moveCycle();
    contradictory[index] = trashJson({ ...page, ...claim });
    const prefix = phase === 'queued' ? [...moveScan, ...moveScan] : [];
    if (phase === 'queued') serve(...moveCycle(), ...moveCycle(), ...contradictory, proveMove());
    else serve(...contradictory, ...moveCycle(), ...moveCycle(), proveMove());
    const h = moveHarness();
    expect(await h.run()).toEqual(moveDenied('TARGET_CHANGED'));
    expect(wirePaths()).toEqual([...prefix, ...moveScan.slice(0, index + 1)]);
    expect(h.confirm).toHaveBeenCalledTimes(phase === 'queued' ? 1 : 0);
  },
);

test.each([
  ['source ancestry missing', { sourceTree: { ancestors: undefined } }, 3],
  ['source ancestry expanded contradiction', { sourceTree: { ancestors: [{ id: '21', type: 'page', parentId: '10' }] } }, 3],
  ['source tree scope changed', { sourceTree: { space: { id: 8, key: 'OPS' } } }, 3],
  ['destination is the current parent', { sourceTree: { ancestors: [{ id: '77', type: 'page' }] } }, 4],
  ['destination is in the source subtree', { destinationTree: { ancestors: [...sourceAncestors, { id: '42', type: 'page' }] } }, 4],
  ['shared ancestor has conflicting chains', { destinationTree: { ancestors: [{ id: '12', type: 'page' }, { id: '21', type: 'page' }] } }, 4],
  ['nonleaf source', { leafResponse: childrenOfLeaf({ results: [{ id: '43' }], size: 1 }) }, 5],
  ['child collection names another parent', { leafResponse: childrenOfLeaf({ _links: { self: childrenPath.replace('/42/', '/43/') } }) }, 5],
])('isolated move %s does not ask for storage or approval', async (_label, patch, count) => {
  serve(...moveCycle(patch));
  const h = moveHarness();
  expect(await h.run()).toEqual(moveDenied('TARGET_CHANGED'));
  expect(wirePaths()).toEqual(moveScan.slice(0, count));
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  ['missing storage', { storage: { body: undefined } }, {}, 'TARGET_CHANGED'],
  ['alternate representation', { storage: { body: { storage: { value: 'page', representation: 'view' } } } }, {}, 'TARGET_CHANGED'],
  ['changed version inside body response', { storage: { version: { number: 6 } } }, {}, 'TARGET_CHANGED'],
  ['configured decoded byte limit', {}, { CONFLUENCE_PI_MAX_BODY_BYTES: '16' }, 'PAYLOAD_TOO_LARGE'],
  ['bound material in storage', { storage: { body: { storage: { value: 'synthetic"token', representation: 'storage' } } } }, { token: 'synthetic"token' }, 'AUTH_MATERIAL_REFUSED'],
  ['bound material in title', { destination: { title: profile.token } }, {}, 'AUTH_MATERIAL_REFUSED'],
])('isolated move fails closed on %s before approval', async (_label, patch, options, code) => {
  if (options.CONFLUENCE_PI_MAX_BODY_BYTES) process.env.CONFLUENCE_PI_MAX_BODY_BYTES = options.CONFLUENCE_PI_MAX_BODY_BYTES;
  serve(...moveCycle(patch));
  const h = moveHarness({ saved: options.token ? { token: options.token } : undefined });
  expect(await h.run()).toEqual(moveDenied(code));
  expect(wirePaths()).toEqual(moveScan);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  ['post-review storage', { storage: { body: { storage: { ...moveBody.storage, value: 'changed' } } } }, false, 6],
  ['queued storage', { storage: { body: { storage: { ...moveBody.storage, value: 'changed' } } } }, true, 6],
  ['queued destination version', { destination: { version: { number: 10 } } }, true, 2],
  ['queued scoped source space drift', { source: { space: { key: 'ENG', id: 8 } } }, true, 1],
  ['queued source parent', { sourceTree: { ancestors: [{ id: '22', type: 'page' }] } }, true, 3],
  ['queued destination ancestry', { destinationTree: { ancestors: [{ id: '10', type: 'page' }, { id: '32', type: 'page' }] } }, true, 4],
  ['queued child listing', { leafResponse: childrenOfLeaf({ size: 1, results: [{ id: '43' }] }) }, true, 5],
])('isolated move refuses %s drift without a PUT', async (_label, patch, queued, checks) => {
  serve(...moveCycle(), ...moveCycle(queued ? {} : patch), ...moveCycle(patch), proveMove());
  const h = moveHarness();
  expect(await h.run()).toEqual(moveDenied('TARGET_CHANGED'));
  expect(wirePaths()).toEqual([...moveScan, ...(queued ? moveScan : []), ...moveScan.slice(0, checks)]);
  expect(h.confirm).toHaveBeenCalledTimes(1);
});

function holdOneOrdinaryGate(method, occurrence, rejectLate) {
  const held = deferred();
  const resume = deferred();
  const returned = deferred();
  let seen = 0;
  const acquire = RequestGate.prototype.acquire;
  jest.spyOn(RequestGate.prototype, 'acquire').mockImplementation(async function (options) {
    if (options.method !== method || ++seen !== occurrence) return acquire.call(this, options);
    held.release();
    await resume.promise;
    try {
      if (rejectLate) throw new Error('synthetic late queue failure');
      return await acquire.call(this, options);
    } finally { returned.release(); }
  });
  return { held: held.promise, release: resume.release, returned: returned.promise };
}

test.each([
  ['initial GET', 'get', 1, 0, false],
  ['post-review GET', 'get', 2, 1, true],
  ['final PUT', 'put', 1, 2, false],
])('isolated move expires held %s before gate release and cannot resume once retired', async (_name, method, nth, scans, rejectLate) => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const gate = holdOneOrdinaryGate(method, nth, rejectLate);
  const prefixScripts = Array.from({ length: scans }, () => moveCycle()).flat();
  const prefix = Array.from({ length: scans }, () => moveScan).flat();
  serve(...prefixScripts, get(), get(), put());
  const h = moveHarness({ saved: { piPermissions: { ENG: ['page.move', 'page.update'] } } });
  const update = createOrdinaryWrite({ runtime: h.runtime });
  const confirm = jest.fn(() => true);
  let expiry;
  const pending = h.run().then(outcome => { expiry = { outcome, at: performance.now() }; });
  await gate.held;
  let recovered;
  try {
    expect(wirePaths()).toEqual(prefix);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(expiry).toEqual({ outcome: moveDenied('DEADLINE'), at: 30_000 });
    expect(wirePaths()).toEqual(prefix);
    expect(await update(input, { ctx: { mode: 'tui', hasUI: true, ui: { confirm } } })).toEqual({ status: 'updated' });
    expect(confirm).toHaveBeenCalledTimes(1);
    recovered = wirePaths();
    expect(recovered).toHaveLength(prefix.length + 3);
  } finally {
    gate.release();
    await gate.returned;
    await pending;
  }
  await jest.advanceTimersByTimeAsync(1);
  expect(wirePaths()).toEqual(recovered);
  expect(methods().slice(prefix.length)).toEqual(['GET', 'GET', 'PUT']);
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['stop', 'reload', 'pin drift', 'raw input drift'])('isolated move blocked by %s in the held PUT queue', async mode => {
  const gate = holdWrite();
  serve(...moveCycle(), ...moveCycle(), ...moveCycle(), proveMove());
  const h = moveHarness();
  const user = new AbortController();
  const raw = { ...moveInput };
  const pending = h.run(user.signal, raw);
  await gate.held;
  expect(wirePaths()).toEqual([...moveScan, ...moveScan]);
  if (mode === 'stop') user.abort();
  if (mode === 'reload') h.runtime.reload();
  if (mode === 'pin drift') save({ ...moveProfile, batchTrashDataCenter: { ...trashPin, version: '7.13.9' } });
  if (mode === 'raw input drift') raw.newParentId = '78';
  gate.release();
  expect(await pending).toEqual(moveDenied({ stop: 'CANCELLED', reload: 'STALE_GENERATION',
    'pin drift': 'CONNECTION_CHANGED', 'raw input drift': 'INPUT_CHANGED',
  }[mode]));
  expect(wirePaths()).toEqual([...moveScan, ...moveScan]);
});

const moveStorageWithClaim = { storage: { ...moveBody.storage, content: { id: '43', type: 'page' } } };
test.each(['initial', 'post-review', 'queued', 'proof'])('isolated move rejects conflicting %s storage ownership', async phase => {
  const snapshots = ['initial', 'post-review', 'queued'];
  serve(...snapshots.flatMap(checkpoint => moveCycle(checkpoint === phase ? { storage: { body: moveStorageWithClaim } } : {})),
    proveMove(phase === 'proof' ? { body: moveStorageWithClaim } : {}));
  const h = moveHarness();
  expect(await h.run()).toEqual(phase === 'proof' ? unknown : moveDenied('TARGET_CHANGED'));
  const count = snapshots.indexOf(phase) + 1;
  expect(wirePaths()).toEqual(phase === 'proof' ? moveTrace : moveTrace.slice(0, count * moveScan.length));
  expect(h.confirm).toHaveBeenCalledTimes(phase === 'initial' ? 0 : 1);
});

test.each([
  ['wrong parent', { ancestors: sourceAncestors, parentId: '21' }],
  ['missing ancestry', { ancestors: undefined }],
  ['ancestry alias contradiction', { parent: { id: '21', type: 'page' } }],
  ['noncurrent proof', { status: 'trashed' }],
  ['wrong space', { space: { key: 'ENG', id: 8 } }],
  ['wrong identity', { id: '43' }],
  ['wrong kind', { type: 'folder' }],
  ['stale version', { version: { number: 5 } }],
  ['rewritten title', { title: 'Different' }],
  ['rewritten storage', { body: { storage: { ...moveBody.storage, value: moveBody.storage.value.trim() } } }],
  ['ack-only 204', {}, 204], ['redirect', {}, 302], ['404', {}, 404], ['throttle', {}, 429],
].map(([label, patch, status = 200]) => [label, patch, status]))('isolated move %s is unknown after admission and never retried', async (_label, patch, status) => {
  serve(...moveCycle(), ...moveCycle(), ...moveCycle(), proveMove(patch, status));
  expect(await moveHarness().run()).toEqual(unknown);
  expect(wirePaths()).toEqual(moveTrace);
});

test('isolated move does not dispatch after the shared post-review budget expires in the final body read', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const review = moveCycle();
  const queued = moveCycle();
  review[2] = heldTrashResponse(review[2], 17_000);
  queued[5] = heldTrashResponse(queued[5], 14_000);
  serve(...moveCycle(), ...review, ...queued, proveMove());
  const h = moveHarness();
  let result;
  const pending = h.run().then(outcome => { result = { outcome, at: performance.now() }; });
  await jest.advanceTimersByTimeAsync(31_001);
  await pending;
  expect(result).toEqual({ outcome: moveDenied('DEADLINE'), at: 30_000 });
  expect(wirePaths()).toEqual(moveTrace.slice(0, -1));
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated move bounds preflight independently and never opens confirmation on late evidence', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const initial = moveCycle();
  initial[3] = heldTrashResponse(initial[3], 18_000);
  initial[4] = heldTrashResponse(initial[4], 15_000);
  serve(...initial);
  const h = moveHarness();
  let result;
  const pending = h.run().then(outcome => { result = { outcome, at: performance.now() }; });
  await jest.advanceTimersByTimeAsync(34_000);
  await pending;
  expect(result).toEqual({ outcome: moveDenied('DEADLINE'), at: 30_000 });
  expect(wirePaths()).toEqual(moveScan.slice(0, 5));
  expect(h.confirm).not.toHaveBeenCalled();
});

test('isolated move mutation proof arriving beyond the remaining post-review budget is unknown', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const queued = moveCycle();
  queued[5] = heldTrashResponse(queued[5], 28_000);
  serve(...moveCycle(), ...moveCycle(), ...queued, heldTrashResponse(proveMove(), 3_000));
  let result;
  const pending = moveHarness().run().then(outcome => { result = { outcome, at: performance.now() }; });
  await jest.advanceTimersByTimeAsync(31_001);
  await pending;
  expect(result).toEqual({ outcome: unknown, at: 30_000 });
  expect(wirePaths()).toEqual(moveTrace);
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated move confirmation refuses a truthy non-boolean answer', async () => {
  serve(...moveCycle());
  const h = moveHarness({ onPrompt: () => 'yes' });
  expect(await h.run()).toEqual(moveDenied('CANCELLED'));
  expect(wirePaths()).toEqual(moveScan);
});

test('isolated move Stop after one admitted PUT cannot assert a move without wire proof', async () => {
  const held = deferred();
  serve(...moveCycle(), ...moveCycle(), ...moveCycle(), { ...proveMove(), held(_call, finish) { held.release(finish); } });
  const user = new AbortController();
  const h = moveHarness();
  const pending = h.run(user.signal);
  const finish = await held.promise;
  user.abort();
  finish();
  expect(await pending).toEqual(unknown);
  expect(wirePaths()).toEqual(moveTrace);
});

const deletePropertyInput = { pageId: '42', key: propertyInput.key };
const deletePropertyOwner = { ...metadata, title: '<owner> [quoted]\u202E' };
const priorProperty = { ...propertyExisting, content: deletePropertyOwner };
const otherProperty = { ...priorProperty, id: '93', key: 'unrelated', value: false };
const deletePropertyProfile = { ...trashProfile, piPermissions: { ENG: ['property.delete'] } };
const propertyDeleteRoot = `${basePrefix}/property`;
const propertyDeletePath = `${propertyDeleteRoot}/${deletePropertyInput.key}`;
const propertyDeleteOwnerPath = `${basePrefix}?status=current&expand=space%2Cversion`;
const propertyDeleteKeyPath = `${propertyDeletePath}?expand=content%2Cversion`;
const propertyDeleteListPath = `${propertyDeleteRoot}?start=0&limit=20&expand=content%2Cversion`;
const deletePropertyScan = [propertyDeleteOwnerPath, propertyDeleteKeyPath, propertyDeleteListPath];
const deletePropertyTrace = [...deletePropertyScan, ...deletePropertyScan, propertyDeletePath, propertyDeleteOwnerPath, propertyDeleteListPath];
const deletePhrase = `DELETE PROPERTY ${deletePropertyInput.key} FROM 42`;
const propertyAbsent = { status: 'absent' };
const deleteOwner = (patch = {}, status = 200) => trashJson({ ...deletePropertyOwner, ...patch }, status);
const deletePrior = (patch = {}, status = 200) => trashJson({ ...priorProperty, ...patch }, status);
const deleteAck = (status = 204) => trashDelete(status);
function propertyCollection(results = [otherProperty], patch = {}, status = 200) {
  return trashJson({ content: deletePropertyOwner, start: 0, limit: 20, size: results.length, totalSize: results.length,
    visibility: 'all', complete: true, _links: { base: validCollectionLinks.base, context: '/confluence', self: propertyDeleteListPath },
    results, ...patch,
  }, status);
}
function deletePropertySnapshot({ owner, prior, listing } = {}) {
  return [owner ?? deleteOwner(), prior ?? deletePrior(), listing ?? propertyCollection([priorProperty, otherProperty])];
}
function deletePropertyHarness({ saved, onPrompt = () => deletePhrase } = {}) {
  save({ ...deletePropertyProfile, ...saved });
  const runtime = createPiPermissionRuntime();
  const input = jest.fn(onPrompt);
  const confirm = jest.fn(() => { throw new Error('Do not accept a generic yes'); });
  const execute = createOrdinaryWrite({ runtime, operation: 'confluence_property_delete' });
  return { runtime, input, confirm, run: (signal, raw = { ...deletePropertyInput }) =>
    execute(raw, { ctx: { mode: 'tui', hasUI: true, ui: { input, confirm } }, signal }) };
}

test.each([200, 204, 302, 404, 429])('isolated property deletion proves absence independently of acknowledgment %d', async status => {
  serve(...deletePropertySnapshot(), ...deletePropertySnapshot(), deleteAck(status), deleteOwner(), propertyCollection());
  const h = deletePropertyHarness({ onPrompt: () => { expect(wirePaths()).toEqual(deletePropertyScan); return deletePhrase; } });
  expect(await h.run()).toEqual(propertyAbsent);
  expect(wirePaths()).toEqual(deletePropertyTrace);
  expect(methods()).toEqual(['GET', 'GET', 'GET', 'GET', 'GET', 'GET', 'DELETE', 'GET', 'GET']);
  expect(calls.every(call => call.bytes === undefined)).toBe(true);
  expect(calls.filter(call => call.options.method === 'GET').every(call => call.options.headers['Cache-Control'] === 'no-cache')).toBe(true);
  expect(h.input).toHaveBeenCalledTimes(1);
  expect(h.input.mock.calls[0][0]).toMatch(/property\.delete.*review\.state_1.*42.*ENG.*property ID 84.*property version 1/s);
  expect(h.input.mock.calls[0][0]).toContain(`Type exactly: ${deletePhrase}`);
  expect(h.input.mock.calls[0][0]).not.toMatch(/<owner>|\[quoted\]|\u202e|synthetic-wire|"status":"old"|example.invalid/);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([{ pageId: 42 }, { pageId: '0042' }, { key: '../key' }, { key: 'a%2fkey' }, { key: 'é' }, { key: 'a'.repeat(65) },
  { value: null }, { propertyId: '84' }, { version: 1 }, { purge: true },
])('isolated property deletion rejects nonliteral or extra selector %j before any I/O', async patch => {
  const h = deletePropertyHarness();
  expect(await h.run(undefined, { ...deletePropertyInput, ...patch })).toEqual(propertyDenied('INVALID_INPUT'));
  expect(wirePaths()).toEqual([]);
  expect(h.input).not.toHaveBeenCalled();
});

test.each([undefined, { ...trashPin, version: '7.13.9' }, { ...trashPin, apiBaseUrl: 'https://other.invalid/rest/api' }])(
  'isolated property deletion refuses unsupported saved pin %j before any read', async pin => {
    const h = deletePropertyHarness({ saved: { batchTrashDataCenter: pin } });
    expect(await h.run()).toEqual(propertyDenied('UNSUPPORTED_CONNECTION'));
    expect(wirePaths()).toEqual([]);
  },
);

test.each([{ ENG: ['property.set', 'page.delete'] }, { eng: ['property.delete'] }, { OPS: ['property.delete'] }])(
  'isolated property deletion grant %j cannot read the key or collection', async grants => {
    serve(deleteOwner());
    const h = deletePropertyHarness({ saved: { piPermissions: grants } });
    expect(await h.run()).toEqual(propertyDenied('NOT_ALLOWED'));
    expect(wirePaths()).toEqual([propertyDeleteOwnerPath]);
    expect(h.input).not.toHaveBeenCalled();
  },
);

test.each([
  [deleteOwner({ id: '43' }), 'TARGET_CHANGED', 1], [deleteOwner({ status: 'trashed' }), 'TARGET_CHANGED', 1],
  [deletePrior({}, 404), 'PREFLIGHT_FAILED', 2], [deletePrior({ id: undefined }), 'TARGET_CHANGED', 2],
  [deletePrior({ propertyId: '85' }), 'TARGET_CHANGED', 2], [deletePrior({ version: { number: 0 } }), 'TARGET_CHANGED', 2],
  [deletePrior({ key: 'REVIEW.state_1' }), 'TARGET_CHANGED', 2], [deletePrior({ value: undefined }), 'TARGET_CHANGED', 2],
  [deletePrior({ content: { id: '42', type: 'page' } }), 'TARGET_CHANGED', 2],
  [deletePrior({ content: { ...deletePropertyOwner, space: { id: 8, key: 'ENG' } } }), 'TARGET_CHANGED', 2],
])('isolated property deletion refuses unusable owner/key evidence before review', async (response, code, count) => {
  serve(...(count === 1 ? [response] : [deleteOwner(), response]));
  const h = deletePropertyHarness();
  expect(await h.run()).toEqual(propertyDenied(code));
  expect(wirePaths()).toEqual(deletePropertyScan.slice(0, count));
  expect(h.input).not.toHaveBeenCalled();
});

test.each([true, deletePhrase.toLowerCase(), `${deletePhrase} `, `DELETE PROPERTY ${deletePropertyInput.key} FROM 43`])(
  'isolated property deletion rejects nonliteral typed reply %j', async answer => {
    serve(...deletePropertySnapshot());
    const h = deletePropertyHarness({ onPrompt: () => answer });
    expect(await h.run()).toEqual(propertyDenied('CONFIRMATION_MISMATCH'));
    expect(wirePaths()).toEqual(deletePropertyScan);
  },
);

test('isolated property deletion refuses a bound credential in the old value without showing it', async () => {
  const token = 'synthetic"old-property-marker';
  const prior = deletePrior({ value: { nested: [token] } });
  serve(deleteOwner(), prior);
  const h = deletePropertyHarness({ saved: { token } });
  expect(await h.run()).toEqual(propertyDenied('AUTH_MATERIAL_REFUSED'));
  expect(wirePaths()).toEqual(deletePropertyScan.slice(0, 2));
  expect(h.input).not.toHaveBeenCalled();
});

test.each([
  ['no authoritative visibility', propertyCollection([priorProperty], { visibility: undefined })],
  ['different prior version in visible list', propertyCollection([{ ...priorProperty, version: { number: 7 } }])],
  ['target omitted from otherwise complete list', propertyCollection()],
  ['same key but different property in the list', propertyCollection([{ ...priorProperty, id: '85' }])],
])('isolated property deletion refuses pre-send collection with %s', async (_label, listing) => {
  serve(...deletePropertySnapshot({ listing }));
  const h = deletePropertyHarness();
  expect(await h.run()).toEqual(propertyDenied('TARGET_CHANGED'));
  expect(wirePaths()).toEqual(deletePropertyScan);
  expect(h.input).not.toHaveBeenCalled();
});

test.each(['reload', 'stop', 'pin drift', 'raw key drift', 'new keyed ID', 'old value drift', 'queued list conflict']) (
  'isolated property deletion held DELETE refuses %s before terminal admission', async mode => {
    const gate = holdWrite('delete');
    const prior = deletePrior();
    const listing = propertyCollection([priorProperty, otherProperty]);
    serve(...deletePropertySnapshot(), ...deletePropertySnapshot({ prior, listing }), deleteAck());
    const h = deletePropertyHarness();
    const controller = new AbortController();
    const selected = { ...deletePropertyInput };
    const pending = h.run(controller.signal, selected);
    await gate.held;
    expect(wirePaths()).toEqual(deletePropertyScan);
    if (mode === 'reload') h.runtime.reload();
    if (mode === 'stop') controller.abort();
    if (mode === 'pin drift') save({ ...deletePropertyProfile, batchTrashDataCenter: { ...trashPin, version: '7.13.9' } });
    if (mode === 'raw key drift') selected.key = 'changed';
    if (mode === 'new keyed ID') Object.assign(prior, deletePrior({ id: '85' }));
    if (mode === 'old value drift') Object.assign(prior, deletePrior({ value: null }));
    if (mode === 'queued list conflict') Object.assign(listing, propertyCollection([priorProperty], { complete: false }));
    gate.release();
    const code = { reload: 'STALE_GENERATION', stop: 'CANCELLED', 'pin drift': 'CONNECTION_CHANGED', 'raw key drift': 'INPUT_CHANGED' }[mode];
    expect(await pending).toEqual(propertyDenied(code ?? 'TARGET_CHANGED'));
    const extra = code ? 0 : mode === 'queued list conflict' ? 3 : 2;
    expect(wirePaths()).toEqual([...deletePropertyScan, ...deletePropertyScan.slice(0, extra)]);
  },
);

const authEvidenceHeaders = [
  ['X-Seraph-LoginReason', 'AUTHENTICATION_DENIED'],
  ['x-SeRaPh-LoGiNrEaSoN', 'OK'],
  ['X-AUSERNAME', 'anonymous'],
  ['X-AUsername', 'synthetic-principal'],
  ['WWW-Authenticate', 'Basic realm="synthetic"'],
  ['Proxy-Authenticate', 'Basic realm="synthetic"'],
  ['X-Forwarded-User', 'synthetic-principal'],
  ['Authentication-Info', 'nextnonce="synthetic"'],
];
const withAuthEvidenceHeader = (response, name, value) => ({ ...response, headers: [...response.headers, name, value] });

test.each(authEvidenceHeaders)('isolated property deletion refuses initial HTTP 200 owner with auth header %s before nested reads', async (name, value) => {
  const initial = deletePropertySnapshot();
  initial[0] = withAuthEvidenceHeader(initial[0], name, value);
  serve(...initial, ...deletePropertySnapshot(), deleteAck(), deleteOwner(), propertyCollection());
  const h = deletePropertyHarness();
  expect(await h.run()).toEqual(propertyDenied('PREFLIGHT_FAILED'));
  expect(wirePaths()).toEqual(deletePropertyScan.slice(0, 1));
  expect(h.input).not.toHaveBeenCalled();
});

test.each([[0, 'owner', 'WWW-Authenticate', 'Basic realm="synthetic"'],
  [1, 'keyed', 'Proxy-Authenticate', 'Basic realm="synthetic"'],
  [1, 'keyed', 'X-AUSERNAME', 'synthetic-principal'],
  [2, 'collection', 'X-Seraph-LoginReason', 'OK'],
])('isolated property deletion refuses queued auth evidence at index %i (%s) before DELETE', async (index, _stage, name, value) => {
  const gate = holdWrite('delete');
  const queued = deletePropertySnapshot();
  queued[index] = withAuthEvidenceHeader(queued[index], name, value);
  serve(...deletePropertySnapshot(), ...queued, deleteAck(), deleteOwner(), propertyCollection());
  const h = deletePropertyHarness();
  const pending = h.run();
  await gate.held;
  expect(wirePaths()).toEqual(deletePropertyScan);
  gate.release();
  expect(await pending).toEqual(propertyDenied('PREFLIGHT_FAILED'));
  expect(wirePaths()).toEqual([...deletePropertyScan, ...deletePropertyScan.slice(0, index + 1)]);
  expect(h.input).toHaveBeenCalledTimes(1);
});

test.each(authEvidenceHeaders)('isolated property deletion denies absence proof from HTTP 200 with auth header %s', async (name, value) => {
  const listing = withAuthEvidenceHeader(propertyCollection([]), name, value);
  serve(...deletePropertySnapshot(), ...deletePropertySnapshot(), deleteAck(), deleteOwner(), listing);
  expect(await deletePropertyHarness().run()).toEqual(unknown);
  expect(wirePaths()).toEqual(deletePropertyTrace);
  expect(methods().filter(method => method === 'DELETE')).toHaveLength(1);
});

test('isolated property deletion uses only fresh proof when DELETE acknowledgment carries an auth challenge', async () => {
  const ack = withAuthEvidenceHeader(deleteAck(), 'WWW-Authenticate', 'Basic realm="synthetic"');
  serve(...deletePropertySnapshot(), ...deletePropertySnapshot(), ack, deleteOwner(), propertyCollection([]));
  expect(await deletePropertyHarness().run()).toEqual(propertyAbsent);
  expect(wirePaths()).toEqual(deletePropertyTrace);
});

const conflictingPropertyLists = [
  ['a still-present original', propertyCollection([priorProperty])],
  ['a replacement at the same key', propertyCollection([{ ...priorProperty, id: '85' }])],
  ['the old ID at a new key', propertyCollection([{ ...priorProperty, key: 'another.key' }])],
  ['a case-folded key alias', propertyCollection([{ ...otherProperty, key: priorProperty.key.toUpperCase() }])],
  ['duplicates by key', propertyCollection([otherProperty, { ...otherProperty, id: '94' }])],
  ['duplicates by ID', propertyCollection([otherProperty, { ...otherProperty, key: 'also.unrelated' }])],
  ['a result from another owner', propertyCollection([{ ...otherProperty, contentId: '43' }])],
  ['a collection bound to another owner', propertyCollection([], { content: { ...deletePropertyOwner, id: '43' } })],
  ['missing owner on empty list', propertyCollection([], { content: undefined })],
  ['foreign collection target link', propertyCollection([], { _links: { self: propertyDeleteListPath.replace('/42/', '/43/') } })],
  ['next link', propertyCollection([], { _links: { next: '/fixture' } })],
  ['unknown continuation header', { ...propertyCollection(), headers: [...propertyCollection().headers, 'X-Paging-Cursor', 'fixture'] }],
  ['partial response', propertyCollection([], {}, 206)],
  ['collection 404', propertyCollection([], {}, 404)],
  ['missing visibility', propertyCollection([], { visibility: undefined })],
  ['filtered visibility', propertyCollection([], { visibility: 'granted-only' })],
  ['missing completeness', propertyCollection([], { complete: undefined })],
  ['partial counts', propertyCollection([], { totalSize: 1 })],
  ['missing counts', propertyCollection([], { totalSize: undefined })],
  ['truncated bytes', { ...propertyCollection(), truncated: true }],
];
test.each(conflictingPropertyLists)('isolated property deletion sends once and reports unknown for %s', async (_label, listing) => {
  serve(...deletePropertySnapshot(), ...deletePropertySnapshot(), deleteAck(), deleteOwner(), listing);
  expect(await deletePropertyHarness().run()).toEqual(unknown);
  expect(wirePaths()).toEqual(deletePropertyTrace);
});

test.each([{ status: 'trashed' }, { version: { number: 6 } }, { space: { key: 'ENG', id: 8 } }])(
  'isolated property deletion cannot use collection as evidence after owner drift %j', async patch => {
    serve(...deletePropertySnapshot(), ...deletePropertySnapshot(), deleteAck(), deleteOwner(patch), propertyCollection());
    expect(await deletePropertyHarness().run()).toEqual(unknown);
    expect(wirePaths()).toEqual(deletePropertyTrace.slice(0, -1));
  },
);

test.each([['initial GET', 'get', false], ['final DELETE released', 'delete', false], ['final DELETE rejects late', 'delete', true]])(
  'isolated property deletion expires held %s, releases its lock, and fences late admission', async (_label, method, rejectLate) => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const gate = holdOneOrdinaryGate(method, 1, rejectLate);
    const prefix = method === 'delete' ? deletePropertyScan : [];
    serve(...(prefix.length ? deletePropertySnapshot() : []), get(), get(), put());
    const h = deletePropertyHarness({ saved: { piPermissions: { ENG: ['property.delete', 'page.update'] } } });
    const update = createOrdinaryWrite({ runtime: h.runtime });
    let settled;
    const pending = h.run().then(outcome => { settled = { outcome, at: performance.now() }; });
    await gate.held;
    try {
      await jest.advanceTimersByTimeAsync(30_000);
      expect(settled).toEqual({ outcome: propertyDenied('DEADLINE'), at: 30_000 });
      expect(wirePaths()).toEqual(prefix);
      expect(await update(input, { ctx: { mode: 'tui', hasUI: true, ui: { confirm: () => true } } })).toEqual({ status: 'updated' });
    } finally {
      gate.release();
      await gate.returned;
      await pending;
    }
    await jest.advanceTimersByTimeAsync(1);
    expect(methods()).toEqual([...prefix.map(() => 'GET'), 'GET', 'GET', 'PUT']);
    expect(jest.getTimerCount()).toBe(0);
  },
);

test.each(['stop', 'reload'])('isolated property deletion %s after admission does not use an acknowledgment or read on stale authority', async mode => {
  const held = deferred();
  const ack = { ...deleteAck(), held(_call, finish) { held.release(finish); } };
  serve(...deletePropertySnapshot(), ...deletePropertySnapshot(), ack, deleteOwner(), propertyCollection([]));
  const h = deletePropertyHarness();
  const controller = new AbortController();
  const pending = h.run(controller.signal);
  const finish = await held.promise;
  if (mode === 'stop') controller.abort();
  else h.runtime.reload();
  finish();
  expect(await pending).toEqual(unknown);
  expect(wirePaths()).toEqual(deletePropertyTrace.slice(0, -2));
});

test('isolated property deletion accepts explicitly complete and visible empty collection proof', async () => {
  serve(...deletePropertySnapshot(), ...deletePropertySnapshot(), deleteAck(), deleteOwner(), propertyCollection([]));
  expect(await deletePropertyHarness().run()).toEqual(propertyAbsent);
  expect(wirePaths()).toEqual(deletePropertyTrace);
});

test('isolated property deletion with an admitted but held proof expires unknown with no second DELETE', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const queued = deletePropertySnapshot();
  queued[1] = heldTrashResponse(queued[1], 22_000);
  serve(...deletePropertySnapshot(), ...queued, deleteAck(), deleteOwner(), heldTrashResponse(propertyCollection(), 9_000));
  const h = deletePropertyHarness();
  let settled;
  const pending = h.run().then(outcome => { settled = { outcome, at: performance.now() }; });
  await jest.advanceTimersByTimeAsync(31_001);
  await pending;
  expect(settled).toEqual({ outcome: unknown, at: 30_000 });
  expect(wirePaths()).toEqual(deletePropertyTrace);
  expect(jest.getTimerCount()).toBe(0);
});

const deleteCommentInput = { pageId: '42', commentId: '84' };
const deleteCommentProfile = { ...trashProfile, piPermissions: { ENG: ['comment.delete'] } };
const currentFooter = { id: '84', type: 'comment', status: 'current', version: { number: 7 },
  container: deletePropertyOwner, ancestors: [], extensions: { location: 'footer' },
};
const commentDeleteOwnerPath = `${basePrefix}?status=current&expand=space%2Cversion`;
const commentDeleteBase = '/confluence/rest/api/content/84';
const commentDeleteExpand = 'ancestors%2Ccontainer%2Cversion';
const commentCurrentPath = `${commentDeleteBase}?status=current&expand=${commentDeleteExpand}`;
const commentRepliesPath = `${commentDeleteBase}/child/comment?start=0&limit=20`;
const commentDeletePath = `${commentDeleteBase}?status=current`;
const commentTombstonePath = `${commentDeleteBase}?status=any&expand=${commentDeleteExpand}`;
const deleteCommentScan = [commentDeleteOwnerPath, commentCurrentPath, commentRepliesPath];
const commentDeleteTrace = [...deleteCommentScan, ...deleteCommentScan, ...deleteCommentScan,
  commentDeletePath, commentDeleteOwnerPath, commentTombstonePath,
];
const deleteCommentPhrase = 'DELETE COMMENT 84 FROM 42';
const deleteCommentDenied = code => ({ status: 'not_dispatched', code });
const commentOwner = (patch = {}, status) => trashJson({ ...deletePropertyOwner, ...patch }, status);
const commentCurrent = (patch = {}, status) => trashJson({ ...currentFooter, ...patch }, status);
const commentTombstone = (patch = {}, status) => commentCurrent({ status: 'trashed', ...patch }, status);
function commentReplies(patch = {}, status = 200) {
  return trashJson({ content: currentFooter, results: [], start: 0, limit: 20, size: 0, totalSize: 0,
    complete: true, visibility: 'all', _links: { self: commentRepliesPath, base: validCollectionLinks.base, context: '/confluence' },
    ...patch,
  }, status);
}
function deleteCommentSnapshot({ owner, target, replies } = {}) {
  return [owner ?? commentOwner(), target ?? commentCurrent(), replies ?? commentReplies()];
}
function titledFooterSnapshot(title, replyTitle = title) {
  return deleteCommentSnapshot({ target: commentCurrent({ title }), replies: commentReplies({ content: { ...currentFooter, title: replyTitle } }) });
}

function deleteCommentHarness({ saved, onPrompt = () => deleteCommentPhrase } = {}) {
  save({ ...deleteCommentProfile, ...saved });
  const runtime = createPiPermissionRuntime();
  const input = jest.fn(onPrompt);
  const confirm = jest.fn(() => { throw new Error('A generic yes is not destructive approval'); });
  const execute = createOrdinaryWrite({ runtime, operation: 'confluence_comment_delete' });
  return { runtime, input, confirm, run: (signal, raw = { ...deleteCommentInput }) =>
    execute(raw, { ctx: { mode: 'tui', hasUI: true, ui: { input, confirm } }, signal }) };
}

test.each([200, 204, 302, 404, 429])('isolated comment deletion requires an exact fresh tombstone independently of acknowledgment %d', async status => {
  serve(...deleteCommentSnapshot(), ...deleteCommentSnapshot(), ...deleteCommentSnapshot(), deleteAck(status), commentOwner(), commentTombstone());
  const h = deleteCommentHarness({ onPrompt: () => { expect(wirePaths()).toEqual(deleteCommentScan); return deleteCommentPhrase; } });
  expect(await h.run()).toEqual(trashed);
  expect(wirePaths()).toEqual(commentDeleteTrace);
  expect(methods()).toEqual([...Array(9).fill('GET'), 'DELETE', 'GET', 'GET']);
  expect(calls.every(call => call.bytes === undefined && !call.options.path.includes('body.storage'))).toBe(true);
  expect(calls.filter(call => call.options.method === 'GET').every(call => call.options.headers['Cache-Control'] === 'no-cache')).toBe(true);
  const dialog = h.input.mock.calls[0][0];
  expect(h.input).toHaveBeenCalledTimes(1);
  expect(h.confirm).not.toHaveBeenCalled();
  expect(dialog).toMatch(/comment\.delete.*top-level footer comment 84.*page 42.*ENG.*comment version 7/s);
  expect(dialog).toMatch(/remov.*comment.*permanent.*repl/i);
  expect(dialog).toContain(`Type exactly: ${deleteCommentPhrase}`);
  expect(dialog).not.toMatch(/<owner>|\[quoted\]|\u202e|synthetic-wire|example.invalid/);
});

test('isolated comment deletion accepts an agreed optional comment title without reflecting it', async () => {
  const title = `<comment>${profile.token}</comment>`;
  serve(...titledFooterSnapshot(title), ...titledFooterSnapshot(title), ...titledFooterSnapshot(title),
    deleteAck(), commentOwner(), commentTombstone({ title }));
  const h = deleteCommentHarness();
  const result = await h.run();
  expect(result).toEqual(trashed);
  expect(JSON.stringify(result)).not.toContain(profile.token);
  expect(h.input.mock.calls[0][0]).not.toMatch(/comment>|synthetic-wire/);
  expect(wirePaths()).toEqual(commentDeleteTrace);
});

test.each([['Original footer', 'Different footer'], [undefined, 'Uncorroborated footer']])(
  'isolated comment deletion refuses initial target/reply title mismatch %j vs %j before review', async (title, replyTitle) => {
    const prior = titledFooterSnapshot(title);
    serve(...titledFooterSnapshot(title, replyTitle), ...prior, ...prior, deleteAck(), commentOwner(), commentTombstone({ title }));
    const h = deleteCommentHarness();
    expect(await h.run()).toEqual(deleteCommentDenied('TARGET_CHANGED'));
    expect(wirePaths()).toEqual(deleteCommentScan);
    expect(h.input).not.toHaveBeenCalled();
  },
);

test.each([['queued target', 'Changed footer', 'Changed footer', 2], ['queued replies', 'Reviewed footer', 'Different footer', 3]])(
  'isolated comment deletion refuses %s title drift before dispatch', async (_label, title, replyTitle, reads) => {
    const gate = holdWrite('delete');
    serve(...titledFooterSnapshot('Reviewed footer'), ...titledFooterSnapshot('Reviewed footer'), ...titledFooterSnapshot(title, replyTitle),
      deleteAck(), commentOwner(), commentTombstone({ title: 'Reviewed footer' }));
    const h = deleteCommentHarness();
    const pending = h.run();
    await gate.held;
    expect(wirePaths()).toEqual([...deleteCommentScan, ...deleteCommentScan]);
    gate.release();
    expect(await pending).toEqual(deleteCommentDenied('TARGET_CHANGED'));
    expect(wirePaths()).toEqual([...deleteCommentScan, ...deleteCommentScan, ...deleteCommentScan.slice(0, reads)]);
    expect(h.input).toHaveBeenCalledTimes(1);
  },
);

test.each(['Changed footer', undefined])('isolated comment deletion treats contradictory or missing frozen tombstone title %j as unknown', async title => {
  serve(...titledFooterSnapshot('Reviewed footer'), ...titledFooterSnapshot('Reviewed footer'), ...titledFooterSnapshot('Reviewed footer'),
    deleteAck(), commentOwner(), commentTombstone({ title }));
  expect(await deleteCommentHarness().run()).toEqual(unknown);
  expect(wirePaths()).toEqual(commentDeleteTrace);
  expect(methods().filter(method => method === 'DELETE')).toHaveLength(1);
});

test.each([{ pageId: '0084' }, { pageId: 42 }, { commentId: '42' }, { commentId: 84 }, { commentId: '084' },
  { commentId: 'https://example.invalid/comment/84' }, { parentId: '21' }, { force: true }, { location: 'footer' },
])('isolated comment deletion rejects unsupported or page-as-comment selector %j before data access', async patch => {
  const h = deleteCommentHarness();
  expect(await h.run(undefined, { ...deleteCommentInput, ...patch })).toEqual(deleteCommentDenied('INVALID_INPUT'));
  expect(wirePaths()).toEqual([]);
});

test.each([undefined, { ...trashPin, version: '7.13.9' }, { ...trashPin, apiBaseUrl: 'https://other.invalid/rest/api' }])(
  'isolated comment deletion refuses a missing or wrong saved pin %j before any request', async pin => {
    const h = deleteCommentHarness({ saved: { batchTrashDataCenter: pin } });
    expect(await h.run()).toEqual(deleteCommentDenied('UNSUPPORTED_CONNECTION'));
    expect(wirePaths()).toEqual([]);
  },
);

test.each([{ ENG: ['comment.create', 'page.delete'] }, { eng: ['comment.delete'] }, { OPS: ['comment.delete'] }])(
  'isolated comment deletion grant %j cannot read the comment or replies', async grants => {
    serve(commentOwner());
    const h = deleteCommentHarness({ saved: { piPermissions: grants } });
    expect(await h.run()).toEqual(deleteCommentDenied('NOT_ALLOWED'));
    expect(wirePaths()).toEqual([commentDeleteOwnerPath]);
    expect(h.input).not.toHaveBeenCalled();
  },
);

test.each([{ status: 'trashed' }, { id: '43' }, { type: 'blogpost' }, { spaceKey: 'OPS' }, { version: { number: 0 } }])(
  'isolated comment deletion refuses contradictory page owner %j before comment IO', async patch => {
    serve(commentOwner(patch));
    const h = deleteCommentHarness();
    expect(await h.run()).toEqual(deleteCommentDenied('TARGET_CHANGED'));
    expect(wirePaths()).toEqual([commentDeleteOwnerPath]);
    expect(h.input).not.toHaveBeenCalled();
  },
);

test.each([
  { id: '42' }, { id: '85' }, { type: 'page' }, { status: 'trashed' }, { status: undefined }, { version: undefined }, { version: { number: '7' } },
  { container: undefined }, { container: { id: '42', type: 'page' } }, { container: { ...deletePropertyOwner, id: '43' } },
  { container: { ...deletePropertyOwner, space: { key: 'ENG', id: 8 } } }, { containerId: '43' }, { pageId: '43' },
  { extensions: { location: 'inline' } }, { extensions: { location: 'footer', inlineProperties: {} } }, { location: 'inline' },
  { parentId: '83' }, { parentCommentId: '83' }, { ancestorIds: ['83'] }, { ancestors: undefined }, { ancestors: [{ id: '83', type: 'comment' }] },
])('isolated comment deletion refuses unsafe target shape %j before reply reads', async patch => {
  serve(commentOwner(), commentCurrent(patch), commentReplies());
  const h = deleteCommentHarness();
  expect(await h.run()).toEqual(deleteCommentDenied('TARGET_CHANGED'));
  expect(wirePaths()).toEqual(deleteCommentScan.slice(0, 2));
  expect(h.input).not.toHaveBeenCalled();
});

const invalidReplyEvidence = [
  ['reply present', commentReplies({ results: [{ id: '85', type: 'comment' }], size: 1, totalSize: 1 })],
  ['missing visibility', commentReplies({ visibility: undefined })],
  ['filtered visibility', commentReplies({ visibility: 'visible' })],
  ['missing completeness', commentReplies({ complete: undefined })],
  ['wrong comment', commentReplies({ content: { ...currentFooter, id: '85' } })],
  ['wrong comment version', commentReplies({ content: { ...currentFooter, version: { number: 8 } } })],
  ['wrong owner', commentReplies({ content: { ...currentFooter, container: { ...deletePropertyOwner, id: '43' } } })],
  ['partial counts', commentReplies({ totalSize: 1 })],
  ['different first offset', commentReplies({ start: 1 })],
  ['foreign collection', commentReplies({ _links: { self: commentRepliesPath.replace('/84/', '/85/') } })],
  ['continuation link', commentReplies({ _links: { next: '/fixture' } })],
  ['continuation header', withAuthEvidenceHeader(commentReplies(), 'X-Paging-Cursor', 'fixture')],
  ['challenge header', withAuthEvidenceHeader(commentReplies(), 'WWW-Authenticate', 'Basic realm="synthetic"')],
  ['partial status', commentReplies({}, 206)],
];
test.each(invalidReplyEvidence.flatMap(([name, replies]) => ['initial', 'queued'].map(phase => [phase, name, replies])))(
  'isolated comment deletion %s no-reply proof refuses %s without dispatch', async (phase, _name, replies) => {
    const initial = phase === 'initial';
    serve(...deleteCommentSnapshot(initial ? { replies } : {}), ...deleteCommentSnapshot(), ...deleteCommentSnapshot({ replies }));
    const h = deleteCommentHarness();
    expect((await h.run()).status).toBe('not_dispatched');
    expect(wirePaths()).toEqual(initial ? deleteCommentScan : [...deleteCommentScan, ...deleteCommentScan, ...deleteCommentScan]);
    expect(h.input).toHaveBeenCalledTimes(initial ? 0 : 1);
  },
);

test.each([true, 'delete comment 84 from 42', `${deleteCommentPhrase} `, 'DELETE COMMENT 84 FROM 43'])(
  'isolated comment deletion rejects nonliteral typed approval %j', async answer => {
    serve(...deleteCommentSnapshot());
    const h = deleteCommentHarness({ onPrompt: () => answer });
    expect(await h.run()).toEqual(deleteCommentDenied('CONFIRMATION_MISMATCH'));
    expect(wirePaths()).toEqual(deleteCommentScan);
  },
);

test('isolated comment deletion never presents bound material hidden in the owner title', async () => {
  const token = 'synthetic-owner-bound';
  const owner = { ...deletePropertyOwner, title: token };
  const content = { ...currentFooter, container: owner };
  serve(...deleteCommentSnapshot({ owner: commentOwner({ title: token }), target: commentCurrent({ container: owner }), replies: commentReplies({ content }) }));
  const h = deleteCommentHarness({ saved: { token } });
  expect(await h.run()).toEqual(deleteCommentDenied('AUTH_MATERIAL_REFUSED'));
  expect(h.input).not.toHaveBeenCalled();
  expect(wirePaths()).toEqual(deleteCommentScan);
});

test('isolated comment deletion catches post-review version drift before the DELETE queue', async () => {
  const acquire = jest.spyOn(RequestGate.prototype, 'acquire');
  serve(...deleteCommentSnapshot(), ...deleteCommentSnapshot({ target: commentCurrent({ version: { number: 8 } }) }));
  const h = deleteCommentHarness();
  expect(await h.run()).toEqual(deleteCommentDenied('TARGET_CHANGED'));
  expect(wirePaths()).toEqual([...deleteCommentScan, ...deleteCommentScan.slice(0, 2)]);
  expect(acquire.mock.calls.every(([options]) => options.method !== 'delete')).toBe(true);
});

test.each(['reload', 'stop', 'pin drift', 'raw ID drift', 'comment drift'])('isolated comment deletion refuses %s after DELETE is queued', async phase => {
  const gate = holdWrite('delete');
  const queued = deleteCommentSnapshot();
  serve(...deleteCommentSnapshot(), ...deleteCommentSnapshot(), ...queued);
  const h = deleteCommentHarness();
  const controller = new AbortController();
  const input = { ...deleteCommentInput };
  const pending = h.run(controller.signal, input);
  await gate.held;
  expect(wirePaths()).toEqual([...deleteCommentScan, ...deleteCommentScan]);
  if (phase === 'reload') h.runtime.reload();
  if (phase === 'stop') controller.abort();
  if (phase === 'pin drift') save({ ...deleteCommentProfile, batchTrashDataCenter: { ...trashPin, version: '7.13.9' } });
  if (phase === 'raw ID drift') input.commentId = '85';
  if (phase === 'comment drift') Object.assign(queued[1], commentCurrent({ version: { number: 8 } }));
  gate.release();
  expect(await pending).toEqual(deleteCommentDenied({ reload: 'STALE_GENERATION', stop: 'CANCELLED', 'pin drift': 'CONNECTION_CHANGED',
    'raw ID drift': 'INPUT_CHANGED', 'comment drift': 'TARGET_CHANGED',
  }[phase]));
  expect(wirePaths()).toEqual([...deleteCommentScan, ...deleteCommentScan, ...deleteCommentScan.slice(0, phase === 'comment drift' ? 2 : 0)]);
});

const invalidCommentTombstones = [
  ['404', commentTombstone({}, 404)], ['partial HTTP', commentTombstone({}, 206)],
  ['still current', commentTombstone({ status: 'current' })], ['missing state', commentTombstone({ status: undefined })],
  ['unspecified deleted state', commentTombstone({ status: 'deleted' })], ['wrong kind', commentTombstone({ type: 'page' })],
  ['wrong comment ID', commentTombstone({ id: '85' })], ['wrong version', commentTombstone({ version: { number: 8 } })],
  ['missing container', commentTombstone({ container: undefined })], ['wrong page', commentTombstone({ container: { ...deletePropertyOwner, id: '43' } })],
  ['wrong space', commentTombstone({ spaceKey: 'OPS' })], ['inline location', commentTombstone({ extensions: { location: 'inline' } })],
  ['reply ancestry', commentTombstone({ ancestors: [{ id: '83', type: 'comment' }] })],
  ['unmodeled auth principal', withAuthEvidenceHeader(commentTombstone(), 'X-AUSERNAME', 'synthetic-principal')],
  ['incomplete wire data', { ...commentTombstone(), truncated: true }],
];
test.each(invalidCommentTombstones)('isolated comment deletion after admitted DELETE treats %s as unknown and never retries', async (_label, proof) => {
  serve(...deleteCommentSnapshot(), ...deleteCommentSnapshot(), ...deleteCommentSnapshot(), deleteAck(), commentOwner(), proof);
  expect(await deleteCommentHarness().run()).toEqual(unknown);
  expect(wirePaths()).toEqual(commentDeleteTrace);
});

test('isolated comment deletion retires a held DELETE queue before release and another ordinary write recovers the lock', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const gate = holdOneOrdinaryGate('delete', 1, false);
  serve(...deleteCommentSnapshot(), ...deleteCommentSnapshot(), get(), get(), put());
  const h = deleteCommentHarness({ saved: { piPermissions: { ENG: ['comment.delete', 'page.update'] } } });
  const update = createOrdinaryWrite({ runtime: h.runtime });
  let settled;
  const pending = h.run().then(outcome => { settled = { outcome, at: performance.now() }; });
  await gate.held;
  try {
    await jest.advanceTimersByTimeAsync(30_000);
    expect(settled).toEqual({ outcome: deleteCommentDenied('DEADLINE'), at: 30_000 });
    expect(wirePaths()).toEqual([...deleteCommentScan, ...deleteCommentScan]);
    expect(await update(input, { ctx: { mode: 'tui', hasUI: true, ui: { confirm: () => true } } })).toEqual({ status: 'updated' });
  } finally {
    gate.release();
    await gate.returned;
    await pending;
  }
  await jest.advanceTimersByTimeAsync(1);
  expect(methods()).toEqual([...Array(8).fill('GET'), 'PUT']);
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['stop', 'reload'])('isolated comment deletion %s after admission cannot send a stale proof read', async mode => {
  const held = deferred();
  const ack = { ...deleteAck(), held(_call, finish) { held.release(finish); } };
  serve(...deleteCommentSnapshot(), ...deleteCommentSnapshot(), ...deleteCommentSnapshot(), ack, commentOwner(), commentTombstone());
  const h = deleteCommentHarness();
  const controller = new AbortController();
  const pending = h.run(controller.signal);
  const finish = await held.promise;
  if (mode === 'stop') controller.abort();
  else h.runtime.reload();
  finish();
  expect(await pending).toEqual(unknown);
  expect(wirePaths()).toEqual(commentDeleteTrace.slice(0, -2));
});

test('isolated comment deletion rechecks input at synchronous terminal admission after all nine reads', async () => {
  serve(...deleteCommentSnapshot(), ...deleteCommentSnapshot(), ...deleteCommentSnapshot());
  const h = deleteCommentHarness();
  const raw = { ...deleteCommentInput };
  const Agent = https.Agent;
  let agents = 0;
  jest.spyOn(https, 'Agent').mockImplementation(options => {
    if (++agents === 10) raw.commentId = '85';
    return new Agent(options);
  });
  expect(await h.run(undefined, raw)).toEqual(deleteCommentDenied('INPUT_CHANGED'));
  expect(wirePaths()).toEqual([...deleteCommentScan, ...deleteCommentScan, ...deleteCommentScan]);
});

test('isolated comment deletion cannot take a late tombstone as proof after the shared budget', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const recheck = deleteCommentSnapshot();
  recheck[2] = heldTrashResponse(recheck[2], 21_000);
  serve(...deleteCommentSnapshot(), ...recheck, ...deleteCommentSnapshot(), deleteAck(), commentOwner(), heldTrashResponse(commentTombstone(), 10_000));
  let settled;
  const pending = deleteCommentHarness().run().then(outcome => { settled = { outcome, at: performance.now() }; });
  await jest.advanceTimersByTimeAsync(31_001);
  await pending;
  expect(settled).toEqual({ outcome: unknown, at: 30_000 });
  expect(wirePaths()).toEqual(commentDeleteTrace);
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated comment deletion rejects a selected ID that is also bound auth material before I/O', async () => {
  const token = deleteCommentInput.commentId;
  const h = deleteCommentHarness({ saved: { token } });
  const result = await h.run();
  expect(result).toEqual(deleteCommentDenied('AUTH_MATERIAL_REFUSED'));
  expect(JSON.stringify(result)).not.toContain(token);
  expect(h.input).not.toHaveBeenCalled();
  expect(wirePaths()).toEqual([]);
});

const titleUpdatePrior = { ...metadata, title: 'Old <heading> [review] 漢' };
const titleUpdateInput = { ...input, title: 'New <heading> [approved] 雪' };
const titleUpdateResult = { ...titleUpdatePrior, title: titleUpdateInput.title, version: { number: 6 },
  body: { storage: { representation: 'storage', value: titleUpdateInput.content } },
};
const titleUpdateReadPath = `${basePrefix}?expand=space%2Cversion`;
const titleUpdatePutPath = `${basePrefix}?expand=body.storage%2Cspace%2Cversion`;
const titleUpdateTrace = [titleUpdateReadPath, titleUpdateReadPath, titleUpdatePutPath];
const titleUpdateRead = (patch = {}, status) => trashJson({ ...titleUpdatePrior, ...patch }, status);
const titleUpdateProof = (patch = {}, status) => ({ ...trashJson({ ...titleUpdateResult, ...patch }, status), method: 'PUT' });
function titleUpdateHarness({ saved, onPrompt = () => true, allow = true } = {}) {
  save({ ...profile, ...saved });
  const runtime = createPiPermissionRuntime();
  const confirm = jest.fn(onPrompt);
  const ctx = { mode: 'tui', hasUI: true, ui: { confirm } };
  const run = createOrdinaryWrite({ runtime, allowTitleUpdate: allow });
  return { runtime, confirm, run: (signal, raw = { ...titleUpdateInput }) => run(raw, { ctx, signal }) };
}

test('isolated title update sends the exact new title, storage and next version on the existing PUT route', async () => {
  serve(titleUpdateRead(), titleUpdateRead(), titleUpdateProof());
  const h = titleUpdateHarness({ onPrompt: () => { expect(wirePaths()).toEqual([titleUpdateReadPath]); return true; } });
  expect(await h.run()).toEqual({ status: 'updated' });
  expect(wirePaths()).toEqual(titleUpdateTrace);
  expect(methods()).toEqual(['GET', 'GET', 'PUT']);
  expect(JSON.parse(calls[2].bytes.toString())).toEqual({ id: '42', type: 'page', title: titleUpdateInput.title, space: { key: 'ENG' },
    body: { storage: { value: titleUpdateInput.content, representation: 'storage' } }, version: { number: 6 },
  });
  expect(calls.slice(0, 2).every(call => call.bytes === undefined && call.options.headers['Cache-Control'] === 'no-cache')).toBe(true);
  const prompt = h.confirm.mock.calls[0][1];
  expect(prompt).toMatch(/page\.update.*page 42.*ENG.*version 5/);
  expect(prompt).toMatch(/Old title:.*Old.*New title:.*New/);
  expect(prompt).toMatch(/SHA-256 [0-9a-f]{64}/);
  expect(prompt).not.toMatch(/<heading>|\[review\]|\[approved\]|<p>|synthetic-wire|\n/);
});

test('isolated title update is not reachable through the existing factory default', async () => {
  const h = titleUpdateHarness({ allow: false });
  expect(await h.run()).toEqual(propertyDenied('INVALID_INPUT'));
  expect(h.confirm).not.toHaveBeenCalled();
  expect(wirePaths()).toEqual([]);
});

test('isolated title update opt-in preserves the old path when no title is supplied', async () => {
  serve(get(), get(), put());
  const h = titleUpdateHarness();
  expect(await h.run(undefined, input)).toEqual({ status: 'updated' });
  expect(wirePaths()).toEqual(titleUpdateTrace);
  expect(JSON.parse(calls[2].bytes.toString()).title).toBe(metadata.title);
  expect(h.confirm.mock.calls[0][1]).toContain('keep title and space unchanged');
  expect(h.confirm.mock.calls[0][1]).not.toContain(metadata.title);
});

test.each([null, undefined, 12, '', ' ', ' leading', 'trailing ', 'title\nline', 'escape\u001b', 'bidi\u202e',
  'invisible\u200b', 'separator\u2028', '\ud800', 'a'.repeat(1025),
])('isolated title update refuses invalid explicit title %j before I/O', async title => {
  const h = titleUpdateHarness();
  expect(await h.run(undefined, { ...titleUpdateInput, title })).toEqual(propertyDenied('INVALID_INPUT'));
  expect(wirePaths()).toEqual([]);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([{ content: undefined }, { content: ' ' }, { contentFile: 'fixture.xml' }, { file: 'fixture.xml' },
  { format: 'markdown' }, { parentId: '41' }, { spaceKey: 'OPS' },
])('isolated title update refuses rename-only, files, conversion or move input %j', async patch => {
  const h = titleUpdateHarness();
  expect(await h.run(undefined, { ...titleUpdateInput, ...patch })).toEqual(propertyDenied('INVALID_INPUT'));
  expect(wirePaths()).toEqual([]);
});

test('isolated title update never calls an accessor for a proposed title', async () => {
  const title = jest.fn(() => 'Accessor title');
  const raw = Object.defineProperty({ ...input }, 'title', { get: title, enumerable: true });
  const h = titleUpdateHarness();
  expect(await h.run(undefined, raw)).toEqual(propertyDenied('INVALID_INPUT'));
  expect(title).not.toHaveBeenCalled();
  expect(wirePaths()).toEqual([]);
});

test('isolated title update refuses an unchanged exact title before showing confirmation', async () => {
  serve(titleUpdateRead());
  const h = titleUpdateHarness();
  expect(await h.run(undefined, { ...titleUpdateInput, title: titleUpdatePrior.title })).toEqual(propertyDenied('INVALID_INPUT'));
  expect(wirePaths()).toEqual([titleUpdateReadPath]);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([{ id: '43' }, { type: 'folder' }, { status: 'draft' }, { title: undefined }, { title: 'old\nline' },
  { space: { key: 'ENG' } }, { spaceKey: 'OPS' }, { version: { number: 0 } }, { versionNumber: 1 },
])('isolated title update refuses unusable prior page evidence %j', async patch => {
  serve(titleUpdateRead(patch));
  const h = titleUpdateHarness();
  expect(await h.run()).toEqual(propertyDenied('TARGET_CHANGED'));
  expect(wirePaths()).toEqual([titleUpdateReadPath]);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([{ ENG: ['page.create', 'page.move'] }, { eng: ['page.update'] }, { OPS: ['page.update'] }])(
  'isolated title update cannot reuse grant %j', async grants => {
    serve(titleUpdateRead());
    const h = titleUpdateHarness({ saved: { piPermissions: grants } });
    expect(await h.run()).toEqual(propertyDenied('NOT_ALLOWED'));
    expect(wirePaths()).toEqual([titleUpdateReadPath]);
    expect(h.confirm).not.toHaveBeenCalled();
  },
);

test('isolated title update cannot distinguish equal from different titles on an ungranted page', async () => {
  serve(titleUpdateRead(), titleUpdateRead());
  const h = titleUpdateHarness({ saved: { piPermissions: { ENG: ['page.create'] } } });
  const equal = await h.run(undefined, { ...titleUpdateInput, title: titleUpdatePrior.title });
  const different = await h.run();
  expect(equal).toEqual(propertyDenied('NOT_ALLOWED'));
  expect(different).toEqual(equal);
  expect(wirePaths()).toEqual([titleUpdateReadPath, titleUpdateReadPath]);
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each([
  ['new raw title', 'new synthetic-title-token', 'Plain old', 'new synthetic-title-token', 0],
  ['old raw title', 'old synthetic-title-token', 'old synthetic-title-token', 'Plain new', 1],
  ['escaped new title', 'protected\\u003c', 'Plain old', 'protected<heading>', 1],
])('isolated title update refuses auth material in %s without opening the prompt', async (_label, token, oldTitle, newTitle, reads) => {
  serve(titleUpdateRead({ title: oldTitle }));
  const h = titleUpdateHarness({ saved: { token } });
  const result = await h.run(undefined, { ...titleUpdateInput, title: newTitle });
  expect(result).toEqual(propertyDenied('AUTH_MATERIAL_REFUSED'));
  expect(JSON.stringify(result)).not.toContain(token);
  expect(wirePaths()).toEqual(titleUpdateTrace.slice(0, reads));
  expect(h.confirm).not.toHaveBeenCalled();
});

test.each(['reload', 'stop', 'binding drift', 'raw title drift', 'raw body drift', 'serialized drift', 'prior title drift', 'space drift', 'version drift']) (
  'isolated title update refuses %s while queued, before sending', async reason => {
    const gate = holdWrite('put');
    const late = titleUpdateRead();
    serve(titleUpdateRead(), late, titleUpdateProof());
    const h = titleUpdateHarness();
    const controller = new AbortController();
    const raw = { ...titleUpdateInput };
    const pending = h.run(controller.signal, raw);
    let finished;
    const marker = await Promise.race([gate.held.then(options => ({ options })), pending.then(result => { finished = result; return null; })]);
    expect(finished).toBeUndefined();
    expect(wirePaths()).toEqual([titleUpdateReadPath]);
    if (reason === 'reload') h.runtime.reload();
    if (reason === 'stop') controller.abort();
    if (reason === 'binding drift') save({ ...profile, token: 'new-synthetic-token' });
    if (reason === 'raw title drift') raw.title = 'Unreviewed title';
    if (reason === 'raw body drift') raw.content = '<p>Unreviewed body</p>';
    if (reason === 'serialized drift') marker.options.data = '{"title":"wrong"}';
    if (reason === 'prior title drift') Object.assign(late, titleUpdateRead({ title: 'Changed prior title' }));
    if (reason === 'space drift') Object.assign(late, titleUpdateRead({ space: { key: 'ENG', id: 8 } }));
    if (reason === 'version drift') Object.assign(late, titleUpdateRead({ version: { number: 6 } }));
    gate.release();
    const code = { reload: 'STALE_GENERATION', stop: 'CANCELLED', 'binding drift': 'CONNECTION_CHANGED',
      'raw title drift': 'INPUT_CHANGED', 'raw body drift': 'INPUT_CHANGED', 'serialized drift': 'ADAPTER_REFUSED',
    }[reason];
    expect(await pending).toEqual(propertyDenied(code ?? 'TARGET_CHANGED'));
    expect(wirePaths()).toEqual(titleUpdateTrace.slice(0, code ? 1 : 2));
  },
);

const badTitleUpdateProofs = [
  ['old title', titleUpdateProof({ title: titleUpdatePrior.title })], ['wrong title', titleUpdateProof({ title: 'Different' })],
  ['wrong ID', titleUpdateProof({ id: '43' })], ['wrong kind', titleUpdateProof({ type: 'folder' })],
  ['wrong status', titleUpdateProof({ status: 'draft' })], ['wrong space', titleUpdateProof({ space: { key: 'ENG', id: 8 } })],
  ['contradictory space alias', titleUpdateProof({ spaceKey: 'OPS' })], ['contradictory ID alias', titleUpdateProof({ pageId: '43' })],
  ['wrong version', titleUpdateProof({ version: { number: 7 } })], ['missing version', titleUpdateProof({ version: undefined })],
  ['wrong body', titleUpdateProof({ body: { storage: { representation: 'storage', value: '<p>Wrong</p>' } } })],
  ['wrong representation', titleUpdateProof({ body: { storage: { representation: 'view', value: input.content } } })],
  ['foreign storage owner', titleUpdateProof({ body: { storage: { ...titleUpdateResult.body.storage, content: { id: '43', type: 'page' } } } })],
  ['unmodeled storage owner', titleUpdateProof({ body: { storage: { ...titleUpdateResult.body.storage, content: { id: '42', type: 'page' } } } })],
  ['foreign body owner', titleUpdateProof({ body: { ...titleUpdateResult.body, content: { id: '43', type: 'page' } } })],
  ['201', titleUpdateProof({}, 201)], ['429', titleUpdateProof({}, 429)], ['redirect', titleUpdateProof({}, 302)],
  ['auth challenge', withAuthEvidenceHeader(titleUpdateProof(), 'WWW-Authenticate', 'Basic realm="synthetic"')],
  ['truncated proof', { ...titleUpdateProof(), truncated: true }],
];
test.each(badTitleUpdateProofs)('isolated title update after admitted PUT is UNKNOWN for %s and never retries', async (_label, proof) => {
  serve(titleUpdateRead(), titleUpdateRead(), proof);
  expect(await titleUpdateHarness().run()).toEqual(unknown);
  expect(wirePaths()).toEqual(titleUpdateTrace);
  expect(methods().filter(method => method === 'PUT')).toHaveLength(1);
});

test('isolated title update honors the configured inline body cap before I/O', async () => {
  process.env.CONFLUENCE_PI_MAX_BODY_BYTES = '10';
  const h = titleUpdateHarness();
  expect(await h.run()).toEqual(propertyDenied('PAYLOAD_TOO_LARGE'));
  expect(wirePaths()).toEqual([]);
});

test('isolated title update actively expires the held PUT, releases the lock and fences late entry', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  const gate = holdOneOrdinaryGate('put', 1, false);
  serve(titleUpdateRead(), get(), get(), put());
  const h = titleUpdateHarness();
  const other = createOrdinaryWrite({ runtime: h.runtime });
  let settled;
  const pending = h.run().then(outcome => { settled = { outcome, at: performance.now() }; });
  const held = await Promise.race([gate.held.then(() => true), pending.then(() => false)]);
  try {
    expect(held).toBe(true);
    expect(settled).toBeUndefined();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(settled).toEqual({ outcome: propertyDenied('DEADLINE'), at: 30_000 });
    expect(wirePaths()).toEqual([titleUpdateReadPath]);
    expect(await other(input, { ctx: { mode: 'tui', hasUI: true, ui: { confirm: () => true } } })).toEqual({ status: 'updated' });
  } finally {
    gate.release();
    if (held) await gate.returned;
    await pending;
  }
  await jest.advanceTimersByTimeAsync(1);
  expect(methods()).toEqual(['GET', 'GET', 'GET', 'PUT']);
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated title update an admitted proof past the shared deadline stays unknown', async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  serve(titleUpdateRead(), heldTrashResponse(titleUpdateRead(), 24_000), heldTrashResponse(titleUpdateProof(), 7_000));
  let settled;
  const pending = titleUpdateHarness().run().then(outcome => { settled = { outcome, at: performance.now() }; });
  await jest.advanceTimersByTimeAsync(31_001);
  await pending;
  expect(settled).toEqual({ outcome: unknown, at: 30_000 });
  expect(wirePaths()).toEqual(titleUpdateTrace);
  expect(jest.getTimerCount()).toBe(0);
});

test('isolated title update rechecks the title at synchronous terminal entry', async () => {
  serve(titleUpdateRead(), titleUpdateRead());
  const h = titleUpdateHarness();
  const raw = { ...titleUpdateInput };
  const Agent = https.Agent;
  let agents = 0;
  jest.spyOn(https, 'Agent').mockImplementation(options => {
    if (++agents === 3) raw.title = 'Late unreviewed title';
    return new Agent(options);
  });
  expect(await h.run(undefined, raw)).toEqual(propertyDenied('INPUT_CHANGED'));
  expect(wirePaths()).toEqual(titleUpdateTrace.slice(0, 2));
});

test('isolated title update terminal admits the canonical effect but refuses alternate effects and mismatched next versions', async () => {
  const { requestOrdinaryHttps } = require('../lib/pi/ordinary-transport');
  const admit = jest.fn();
  const effect = { id: '42', type: 'page', title: titleUpdateInput.title, space: { key: 'ENG' },
    body: { storage: { value: titleUpdateInput.content, representation: 'storage' } }, version: { number: 6 },
  };
  const projection = { baseURL: `https://${profile.domain}/rest/api`,
    pageId: '42', titleUpdate: true, priorVersion: 5, method: 'PUT', deadlineMonoMs: performance.now() + 30_000,
    authorization: 'Bearer synthetic-wire-token', body: JSON.stringify(effect),
  };
  serve(titleUpdateProof());
  await expect(requestOrdinaryHttps(Object.freeze(projection), admit)).resolves.toMatchObject({ status: 200 });
  expect(admit).toHaveBeenCalledTimes(1);
  expect(wirePaths()).toEqual([titleUpdatePutPath]);
  for (const patch of [{ priorVersion: 6 }, { deadlineMonoMs: undefined }, { pageId: '43' }, { method: 'POST' },
    { body: JSON.stringify({ ...effect, ancestors: [{ id: '21' }] }) }, { body: JSON.stringify({ ...effect, title: 'invisible\u200b' }) },
  ]) {
    expect(() => requestOrdinaryHttps(Object.freeze({ ...projection, ...patch }), admit)).toThrow('ADAPTER_REFUSED');
  }
  expect(admit).toHaveBeenCalledTimes(1);
  expect(wirePaths()).toEqual([titleUpdatePutPath]);
});

test('isolated title update Stop during the admitted PUT yields UNKNOWN without retry', async () => {
  const held = deferred();
  serve(titleUpdateRead(), titleUpdateRead(), { ...titleUpdateProof(), held(_call, finish) { held.release(finish); } });
  const h = titleUpdateHarness();
  const controller = new AbortController();
  const pending = h.run(controller.signal);
  const finish = await held.promise;
  controller.abort();
  finish();
  expect(await pending).toEqual(unknown);
  expect(wirePaths()).toEqual(titleUpdateTrace);
});
