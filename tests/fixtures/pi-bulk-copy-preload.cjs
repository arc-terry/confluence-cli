// Fixed, test-only transport for the real worker entrypoints. No config/socket IO.
const deny = () => { throw new Error('Copy fixture transport denied'); };
require('node:net').Socket.prototype.connect = deny;
require('node:tls').connect = deny;
const axios = require('axios');
const { URL } = require('node:url');
const { writeSync } = require('node:fs');
const { env } = require('node:process');
const { Agent } = require('node:https');
const { Buffer } = require('node:buffer');
const { setImmediate } = require('node:timers');
const { performance } = require('node:perf_hooks');
const family = env.FIXTURE_FAMILY;
const mode = env.FIXTURE_CASE;
const role = env.PI_BULK_ROLE;
const bindingClock = mode.startsWith('binding-clock-');
let mono = 0;
if (bindingClock) Object.defineProperty(performance, 'now', { value: () => mono });
const trace = value => writeSync(4, JSON.stringify(value) + '\n');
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
    this.client.defaults.httpsAgent = new Agent({ ca: Buffer.from('inert-ca'), cert: Buffer.from('inert-cert'), key: Buffer.from('inert-key') });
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
        else this.client.defaults.httpsAgent.options[field][0] ^= 1;
        trace(['gate-drift', field]); release();
      });
      return request;
    });
  }
} };
const configPath = require.resolve('../../lib/config');
require.cache[configPath] = { id: configPath, loaded: true, exports: {
  getConfig(_, { onResolvedProfile }) {
    trace(['config']);
    onResolvedProfile({ source: 'profile', profileName: 'copy-fixture' });
    return { domain: family === 'v2' ? 'tenant.atlassian.net' : 'wiki.fixture.test', authType: 'bearer',
      token: 'inert-copy-private-marker', pageApi: family };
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
  const reply = (status, data) => ({ status, data: JSON.parse(JSON.stringify(data)), config, headers: {} });
  if (method === 'post' && role === 'apply' && path === (family === 'v1' ? '/rest/api/content' : '/api/v2/pages')) {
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
    if (mode === '429') throw Object.assign(new Error('private fixture error'), { config, response: reply(429, { id }) });
    if (mode === 'missing-id') return reply(201, {});
    if (mode === 'sparse-version') return reply(201, { id, version: { number: 2 } });
    if (mode === 'sparse-failure' || mode === 'sparse' || mode === 'nested-space-get') return reply(201, { id });
    const data = family === 'v1' ? raw : { id, status: 'current', title: body.title, spaceId: '7', parentId };
    if (mode === 'rejected-full' || mode === 'rejected-sparse') throw Object.assign(new Error('private rejected fixture'), {
      config, response: reply(201, mode === 'rejected-sparse' ? { id } : data),
    });
    if (mode === 'nested-space') data.space = { key: 'ENG', id: '8' };
    if (mode === 'nested-space-sparse') return reply(201, { id, space: { key: 'ENG', id: '8' } });
    return reply(201, data);
  }
  if (method !== 'get') deny();
  if (path === '/api/v2/spaces/7') return reply(200, { id: '7', key: liveSpaceKey });
  const match = /\/(?:content|pages)\/(\d+)(?:\/(child\/page|children|ancestors))?$/.exec(path);
  if (!match) deny();
  const [, id, kind] = match;
  const raw = pages.get(id);
  if (!raw || (mode === 'sparse-failure' && id === '950')) throw Object.assign(new Error('private fixture'), { config, response: reply(404, {}) });
  if (kind === 'ancestors') return reply(200, { results: raw.ancestors, _links: {} });
  if (kind) {
    const ids = edges.get(id) ?? [];
    const results = ids.map(id => ({ id, title: `Page ${id}`, type: 'page' }));
    return reply(200, { results, _links: {}, ...(family === 'v1' ? { start: 0, size: results.length, limit: 100 } : {}) });
  }
  const data = family === 'v1' ? { ...raw } : { id, title: raw.title, status: raw.status, spaceId: raw.space.id,
    parentId: raw.ancestors.at(-1)?.id ?? null, version: raw.version, body: raw.body };
  if (role === 'apply') {
    const reads = (pageReads.get(id) ?? 0) + 1; pageReads.set(id, reads);
    if ((mode === 'scope-global' && id === '410') || (mode === 'scope-final-root' && id === '410' && reads === 2)
      || (mode === 'scope-final-child' && id === '411' && reads === 2)) {
      liveSpaceKey = 'ALT';
      if (family === 'v1') data.space = { key: 'ALT', id: '7' };
    }
    if (mode === 'nested-space-get' && id === '950') data.space = { key: 'ENG', id: '8' };
  }
  if (mode === 'body-drift' && role === 'apply' && id === '411') data.body = { storage: { representation: 'storage', value: '<p>drift without version</p>' } };
  return reply(200, data);
};
