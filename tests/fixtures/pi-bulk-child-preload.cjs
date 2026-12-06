// Fixed subprocess preload. Never resolve config or open a socket in this fixture.
const deny = () => { throw new Error('Fixture transport denied'); };
require('node:net').Socket.prototype.connect = deny;
require('node:tls').connect = deny;
const axios = require('axios');
const { Buffer } = require('node:buffer');
const { inertResponse } = require('./pi-bulk-raw-response.cjs');
const { writeSync } = require('node:fs');
const { env } = require('node:process');
const trace = value => writeSync(4, JSON.stringify(value) + '\n');
const base = 'https://wiki.fixture.test/rest/api';
const mode = env.FIXTURE_CASE;
const role = env.PI_BULK_ROLE;
const token = 'inert-fixture-private-marker';
const { observation } = require('./pi-bulk-permission.cjs');
const configPath = require.resolve('../../lib/config');
let loaded = false;
if (mode !== 'saved-file') require.cache[configPath] = { id: configPath, loaded: true, exports: {
  loadPiPermissionConnection() {
    if (!loaded) trace(['config']);
    loaded = true;
    return observation('trash', { mode, role });
  },
} };
const deleted = new Set();
let badStatusCount = 0;
axios.defaults.adapter = async config => {
  const { method, url, params } = config;
  trace([method, url, params]);
  if (config.baseURL !== base || config.maxRedirects !== 0 || !config.confluenceNoRetry || !config.signal || !(config.timeout > 0 && config.timeout <= 5000)) deny();
  const reply = (status, data) => inertResponse(config, status, status === 204 ? Buffer.alloc(0)
    : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)));
  if (mode === 'unpin' && method === 'get' && url === '/server-information') return reply(200, { version: '9.2.0', buildNumber: 9200, baseUrl: 'https://wiki.fixture.test' });
  const match = /^\/content\/(301|302|303)(\/child\/page)?$/.exec(url);
  if (!match) deny();
  const [, id, children] = match;
  if (method === 'get' && children && params.limit === 20) {
    const ids = id === '301' ? ['302', '303'].filter(n => !deleted.has(n)) : [];
    if (id === '302' && mode === 'drift' && role === 'apply') ids.push('999');
    if (id === '301' && mode === 'late-child' && deleted.size === 2) ids.push('999');
    return reply(200, { results: ids.map(id => ({ id })), start: 0, size: ids.length, limit: 20 });
  }
  if (!children && method === 'get') {
    const page = { id, type: 'page', status: 'current', space: { key: 'ENG' } };
    if (params.status === 'current' && params.expand === 'space,version,ancestors') return reply(200, { ...page,
      title: ['secret', 'cookie-value'].includes(mode) ? token : `Page ${id}`, version: { number: 4 }, ancestors: id === '301' ? [] : [{ id: '301' }] });
    if (role === 'apply' && params.status === 'any' && params.expand === 'space' && config.timeout <= 3000 && deleted.has(id)) {
      if (id === '303' && ['missing-status', 'wrong-status', 'malformed-status', 'status-timeout'].includes(mode)) {
        if (badStatusCount++) throw Object.assign(new Error(token), { config, response: reply(403, {}) });
        if (mode === 'missing-status') throw Object.assign(new Error(token), { config, response: reply(404, {}) });
        if (mode === 'wrong-status') return reply(200, { ...page, id: '999', status: 'trashed' });
        if (mode === 'malformed-status') return reply(200, '<invalid>');
        throw Object.assign(new Error(token), { config, code: 'ETIMEDOUT' });
      }
      if (mode === 'auth' && id === '303') throw Object.assign(new Error(token), { config, response: reply(403, {}) });
      return reply(200, { ...page, status: 'trashed' });
    }
  }
  if (role === 'apply' && !children && method === 'delete' && params.status === 'current' && !deleted.has(id)) {
    deleted.add(id);
    return reply(204, '');
  }
  deny();
};
