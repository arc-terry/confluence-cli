// Fixed, test-only transport for the real worker entrypoints. No config/socket IO.
const deny = () => { throw new Error('Copy fixture transport denied'); };
require('node:net').Socket.prototype.connect = deny;
require('node:tls').connect = deny;
const axios = require('axios');
const { Buffer } = require('node:buffer');
const { inertResponse } = require('./pi-bulk-raw-response.cjs');
const { URL } = require('node:url');
const { createReadStream, writeSync } = require('node:fs');
const { env, stdin } = require('node:process');
const { observation } = require('./pi-bulk-permission.cjs');
const { setImmediate } = require('node:timers');
const { performance } = require('node:perf_hooks');
const family = env.FIXTURE_FAMILY;
const mode = env.FIXTURE_CASE;
const role = env.PI_BULK_ROLE;
const bindingClock = mode.startsWith('binding-clock-');
let mono = 0;
if (bindingClock) Object.defineProperty(performance, 'now', { value: () => mono });
const trace = value => writeSync(4, JSON.stringify(value) + '\n');
let retirement;
if (role === 'apply' && ['retire-queued', 'retire-admitted', 'retire-delayed'].includes(mode)) {
  retirement = new Promise(resolve => {
    let tail = '';
    const onData = bytes => {
      const text = tail + bytes.toString('utf8');
      if (text.includes('"kind":"revoke"')) {
        stdin.removeListener('data', onData);
        resolve();
      } else tail = text.slice(-32);
    };
    stdin.on('data', onData);
  });
  if (mode !== 'retire-admitted') {
    const gate = mode === 'retire-delayed' ? new Promise(resolve => {
      const release = createReadStream(null, { fd: 5 });
      release.once('data', () => { release.destroy(); resolve(); });
    }) : retirement;
    const { RequestGate } = require('../../lib/request-gate');
    const acquire = RequestGate.prototype.acquire;
    RequestGate.prototype.acquire = async function (request) {
      await acquire.call(this, request);
      if (request.method === 'post') { trace(['held-adapter']); await gate; }
    };
  }
}
const clientPath = require.resolve('../../lib/confluence-client');
const ActualClient = require(clientPath);
require.cache[clientPath] = { id: clientPath, loaded: true, exports: class extends ActualClient {
  constructor(config) {
    super(config);
    if (mode === 'rejected-interceptor' && role === 'apply') this.client.interceptors.response.use(response => {
      if (response.config.method === 'post') throw Object.assign(new Error('private interceptor rejection'), { config: response.config, response });
      return response;
    });
    if (!mode.startsWith('gate-') && !bindingClock) return;
    this.client.interceptors.request.use(request => {
      if (role !== 'apply' || request.method !== 'post') return request;
      let release;
      this.gate.tail = new Promise(resolve => { release = resolve; });
      setImmediate(() => {
        if (bindingClock) {
          const auth = this.buildAuthHeaders.bind(this); let calls = 0;
          this.buildAuthHeaders = () => {
            const headers = auth();
            if (++calls === 2) {
              mono = mode === 'binding-clock-request' ? 5000 : 30000;
              trace(['binding-validation-clock', mono]);
            }
            return headers;
          };
          release(); return;
        }
        const field = mode.slice(5);
        if (field === 'pageApi') this.pageApi = 'auto';
        else if (field === 'forceCloud') this.forceCloud = !this.forceCloud;
        else this.client.defaults.httpsAgent.options[field] = 'inert-drift';
        trace(['gate-drift', field]); release();
      });
      return request;
    });
  }
} };
const configPath = require.resolve('../../lib/config');
let loaded = false;
require.cache[configPath] = { id: configPath, loaded: true, exports: {
  loadPiPermissionConnection() {
    if (!loaded) trace(['config']);
    loaded = true;
    return observation('copy', { family, mode, role });
  },
} };
const pages = new Map();
for (const [id, ancestors] of [['410', []], ['411', ['410']], ['412', ['410']], ['413', ['410', '412']], ['900', []]]) {
  pages.set(id, { id, type: 'page', status: 'current', title: `Page ${id}`, space: { key: 'ENG', id: '7' },
    ancestors: ancestors.map(id => ({ id, type: 'page' })), version: { number: 1 },
    body: { storage: { representation: 'storage', value: '<p>checked copy bytes é</p>' } } });
}
const edges = new Map([['410', ['411', '412']], ['412', ['413']]]);
let count = 0;
const pageReads = new Map();
let liveSpaceKey = 'ENG';
axios.defaults.adapter = async config => {
  const { method, params } = config;
  const path = new URL(axios.getUri(config)).pathname;
  const body = config.data ? JSON.parse(config.data) : undefined;
  trace([method, path, params ?? null, body ?? null]);
  const base = family === 'v2' ? 'https://tenant.atlassian.net/api/v2' : 'https://wiki.fixture.test/rest/api';
  if (config.baseURL !== base || config.maxRedirects !== 0 || !config.confluenceNoRetry || !config.signal || !(config.timeout > 0 && config.timeout <= 5000)) deny();
  const reply = (status, data) => inertResponse(config, status, data);
  const wire = (status, bytes) => {
    const response = reply(status, config.responseType === 'arraybuffer' ? bytes : bytes.toString('utf8'));
    if (mode === 'wire-chunked') response.request.res.rawHeaders.splice(2, 2, 'Transfer-Encoding', 'chunked');
    return response;
  };
  const json = (status, data) => wire(status, Buffer.from(JSON.stringify(data)));
  if (method === 'post' && role === 'apply' && path === (family === 'v1' ? '/rest/api/content' : '/api/v2/pages')) {
    if (mode === 'retire-admitted' || mode === 'retire-delayed') { trace(['held-response']); await retirement; }
    const id = String(950 + count++);
    const parentId = family === 'v1' ? body.ancestors[0].id : body.parentId;
    const parent = pages.get(parentId);
    if (!parent) deny();
    const raw = { id, type: 'page', title: body.title, status: 'current', space: { key: 'ENG', id: '7' },
      ancestors: [...parent.ancestors, { id: parentId, type: 'page' }], version: { number: 1 },
      body: { storage: family === 'v1' ? body.body.storage : body.body } };
    pages.set(id, raw);
    if (mode === 'mid-branch' && count === 2) edges.set('412', ['413', '414']);
    if (mode === 'loss') throw Object.assign(new Error('private fixture error'), { config, code: 'ECONNRESET' });
    if (mode === '429') throw Object.assign(new Error('private fixture error'), { config, response: json(429, { id }) });
    if (mode === 'missing-id') return json(201, {});
    if (mode === 'wire-empty-create') return wire(201, Buffer.alloc(0));
    if (mode === 'sparse-version') return json(201, { id, version: { number: 2 } });
    if (['sparse-failure', 'sparse', 'nested-space-get', 'sparse-space-drift'].includes(mode)) return json(201, { id });
    const data = family === 'v1' ? raw : { id, status: 'current', title: body.title, spaceId: '7', parentId };
    if (mode === 'rejected-full' || mode === 'rejected-sparse') throw Object.assign(new Error('private rejected fixture'), {
      config, response: json(201, mode === 'rejected-sparse' ? { id } : data),
    });
    if (mode === 'wire-ambiguous-create') return wire(201, Buffer.from(`{"id":"999",${JSON.stringify(data).slice(1)}`));
    if (['nested-post-ancestor-space', 'nested-v2-ancestor-space-ok'].includes(mode) && id === '950') {
      data.ancestors = [{ id: parentId, type: 'page', space: { id: mode === 'nested-v2-ancestor-space-ok' ? '7' : '8', key: 'ENG' } }];
    }
    if (mode === 'wire-duplicate-post-type') {
      const response = json(201, data);
      response.request.res.rawHeaders.push('content-TYPE', 'text/plain');
      return response;
    }
    if (mode === 'nested-space') data.space = { key: 'ENG', id: '8' };
    if (mode === 'nested-space-sparse') return json(201, { id, space: { key: 'ENG', id: '8' } });
    return json(201, data);
  }
  if (method !== 'get') deny();
  if (path === '/api/v2/spaces/7') return json(200, { id: '7', key: liveSpaceKey });
  const match = /\/(?:content|pages)\/(\d+)(?:\/(child\/page|children|ancestors))?$/.exec(path);
  if (!match) deny();
  const [, id, kind] = match;
  const raw = pages.get(id);
  if (!raw || (mode === 'sparse-failure' && id === '950')) throw Object.assign(new Error('private fixture'), { config, response: json(404, {}) });
  if (kind === 'ancestors') {
    const results = mode === 'nested-space-ancestor' && id === '900'
      ? [{ id: '801', type: 'page', space: { key: 'ENG', id: '8' } }] : raw.ancestors;
    return json(200, { results, _links: {} });
  }
  if (kind) {
    const ids = edges.get(id) ?? [];
    const results = ids.map(id => ({ id, title: `Page ${id}`, type: 'page' }));
    if (mode === 'nested-space-child' && results.length) results[0].space = { key: 'ENG', id: '8' };
    if (['nested-child-ancestor-space', 'nested-v2-ancestor-space-ok'].includes(mode) && id === '410') {
      results[0].ancestors = [{ id, spaceId: mode === 'nested-v2-ancestor-space-ok' ? '7' : '8' }];
    }
    const _links = mode === 'serialized-query-marker' && id === '410' && !params.cursor
      ? { next: '?cursor=inert%2fmarker' } : {};
    return json(200, { results, _links, ...(family === 'v1' ? { start: 0, size: results.length, limit: 100 } : {}) });
  }
  const data = family === 'v1' ? { ...raw } : { id, title: raw.title, status: raw.status, spaceId: raw.space.id,
    parentId: raw.ancestors.at(-1)?.id ?? null, version: raw.version, body: raw.body };
  const storage = params?.['body-format'] === 'storage' || params?.expand?.includes('body.storage');
  if (mode === 'under-source' && id === '900') {
    raw.ancestors = [{ id: '410', type: 'page' }];
    if (family === 'v1') data.ancestors = raw.ancestors; else data.parentId = '410';
  }
  if (mode === 'nested-space-ancestor' && id === '900') data.parentId = '801';
  if (mode === 'wire-object') return reply(200, data);
  if (mode === 'wire-overlimit') return json(200, { ...data, padding: ' '.repeat(512 * 1024) });
  if (mode === 'wire-encoded') {
    const response = json(200, data);
    response.headers['content-encoding'] = 'gzip';
    response.request.res.rawHeaders.push('Content-Encoding', 'gzip');
    return response;
  }
  if (mode.startsWith('wire-raw-') && id === '410' && role === 'plan') {
    const response = json(200, data);
    const res = response.request.res;
    if (mode === 'wire-raw-duplicate-type') res.rawHeaders.push('content-TYPE', 'text/plain');
    if (mode === 'wire-raw-duplicate-length') res.rawHeaders.push('content-length', res.rawHeaders[3]);
    if (mode === 'wire-raw-conflicting-framing') res.rawHeaders.push('Transfer-Encoding', 'chunked');
    if (mode === 'wire-raw-unframed') res.rawHeaders.splice(2);
    if (mode === 'wire-raw-missing') delete res.rawHeaders;
    return response;
  }
  if (mode === 'wire-duplicate-scope' && id === '410') {
    const duplicate = family === 'v1' ? 'spac\\u0065' : 'spaceI\\u0064';
    return wire(200, Buffer.from(`{"${duplicate}":null,${JSON.stringify(data).slice(1)}`));
  }
  if (mode === 'wire-invalid-body' && storage) {
    return wire(200, Buffer.from(JSON.stringify(data).replace('é', '\xFF'), 'latin1'));
  }
  if (role === 'apply') {
    const reads = (pageReads.get(id) ?? 0) + (storage ? 1 : 0); pageReads.set(id, reads);
    if ((mode === 'scope-global' && id === '410') || (mode === 'scope-final-root' && id === '410' && reads >= 2)
      || (mode === 'scope-final-child' && id === '411' && reads >= 2)
      || (mode === 'scope-final-destination' && id === '900' && (pageReads.get('410') ?? 0) > 0)
      || (['sparse-space-drift', 'scope-final-created-parent'].includes(mode) && id === '950')) {
      liveSpaceKey = 'ALT';
      if (family === 'v1') data.space = { key: 'ALT', id: '7' };
    }
    if (mode === 'nested-space-get' && id === '950') data.space = { key: 'ENG', id: '8' };
  }
  if (mode === 'body-drift' && role === 'apply' && id === '411') data.body = { storage: { representation: 'storage', value: '<p>drift without version</p>' } };
  return json(200, data);
};
