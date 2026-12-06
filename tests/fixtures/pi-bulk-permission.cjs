// Synthetic observations for the private worker/preload fixtures. No files,
// credential store, or network. Production never imports this module.
function observation(kind, { family = 'v1', mode = 'full', role = 'plan' } = {}) {
  if (kind === 'copy') return { profileName: 'copy-fixture', readOnly: false,
    config: { domain: family === 'v2' ? 'tenant.atlassian.net' : 'wiki.fixture.test', protocol: 'https', apiPath: '/rest/api',
      authType: 'bearer', token: mode === 'serialized-query-marker' ? 'inert%2Fmarker' : 'inert-copy-private-marker' } };
  const token = 'inert-fixture-private-marker';
  return { profileName: mode === 'swap' && role === 'apply' ? 'b' : 'a', readOnly: mode === 'readonly',
    config: { domain: mode === 'cloud-host' ? 'tenant.atlassian.net:443' : 'wiki.fixture.test', protocol: 'https', apiPath: '/rest/api',
      token: mode === 'cookie-value' ? 'inert-separate-bearer'
        : mode === 'credential-swap' && role === 'apply' ? 'inert-replacement-marker' : token, authType: 'bearer',
      cookie: mode === 'cookie-value' ? `session="${token}"; another=value` : undefined,
      readOnly: mode === 'readonly', forceCloud: mode === 'cloud', pageApi: mode === 'v2' ? 'v2' : undefined,
      ...(['unpin', 'cloud-host'].includes(mode) ? {} : { batchTrashDataCenter: {
        version: mode === 'badpin' ? '7.13.9' : '7.13.8', apiBaseUrl: 'https://wiki.fixture.test/rest/api',
      } }) } };
}
function testPermission(kind, options) {
  return { generation: 1, authorize(scopeKey, context) {
    const { bulkPermissionProof } = require('../../lib/pi/permission-runtime');
    return bulkPermissionProof(scopeKey, context, observation(kind, options));
  } };
}
module.exports = { observation, testPermission };
