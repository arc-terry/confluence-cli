// Fixed subprocess preload. Never resolve config or open a socket in this fixture.
const deny = () => { throw new Error('Fixture transport denied'); };
require('node:net').Socket.prototype.connect = deny;
require('node:tls').connect = deny;
const axios = require('axios');
const { writeSync } = require('node:fs');
const { env } = require('node:process');
const trace = value => writeSync(4, JSON.stringify(value) + '\n');
const base = 'https://wiki.fixture.test/rest/api';
const mode = env.FIXTURE_CASE;
const role = env.PI_BULK_ROLE;
const token = 'inert-fixture-private-marker';
const configPath = require.resolve('../../lib/config');
require.cache[configPath] = { id: configPath, loaded: true, exports: {
  getConfig(_, { onResolvedProfile }) {
    trace(['config']);
    onResolvedProfile({ source: 'profile', profileName: mode === 'swap' && role === 'apply' ? 'b' : 'a' });
    return { domain: mode === 'cloud-host' ? 'tenant.atlassian.net:443' : 'wiki.fixture.test', protocol: 'https', apiPath: '/rest/api',
      token: mode === 'cookie-value' ? 'inert-separate-bearer' : token, authType: 'bearer',
      cookie: mode === 'cookie-value' ? `session="${token}"; another=value` : undefined,
      readOnly: mode === 'readonly', forceCloud: mode === 'cloud', pageApi: mode === 'v2' ? 'v2' : 'v1',
      ...(['unpin', 'cloud-host'].includes(mode) ? {} : { batchTrashDataCenter: { version: mode === 'badpin' ? '7.13.9' : '7.13.8', apiBaseUrl: base } }) };
  },
} };
const deleted = new Set();
let badStatusCount = 0;
axios.defaults.adapter = async config => {
  const { method, url, params } = config;
  trace([method, url, params]);
  if (config.baseURL !== base || config.maxRedirects !== 0 || !config.confluenceNoRetry || !config.signal || !(config.timeout > 0 && config.timeout <= 5000)) deny();
  const reply = (status, data) => ({ status, data, config, headers: { 'content-type': 'application/json' } });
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
