const { stableFingerprint } = require('./preflight');

const MAX_TRASH_PAGES = 20;
const pageIdPattern = /^[1-9][0-9]*$/;
const inspectMessages = Object.freeze({
  INVALID_PAGE_ID: 'an exact numeric page ID is required',
  UNSUPPORTED_PAGE_API: 'batch trash requires the Data Center v1 API',
  DATA_CENTER_PIN_INVALID: 'the Data Center profile pin does not match a supported HTTPS API base and version',
  SERVER_INFO_HTTP: 'could not read Data Center server information',
  SERVER_INFO_INVALID: 'could not verify Data Center build information',
  PAGE_METADATA_HTTP: 'could not read page metadata',
  PAGE_METADATA_INVALID: 'could not verify page identity or status',
  CHILDREN_HTTP: 'could not read child pages',
  CHILD_PAGINATION_INVALID: 'could not verify child page pagination',
});

function trashInspectDiagnostic(code, status) {
  if (typeof code !== 'string' || !Object.hasOwn(inspectMessages, code)) return null;
  const httpStatus = code.endsWith('_HTTP') && Number.isInteger(status) && status >= 300 && status <= 599 ? status : null;
  return { code, message: inspectMessages[code], status: httpStatus };
}

function inspectError(code, status) {
  const diagnostic = trashInspectDiagnostic(code, status);
  return Object.assign(new Error(diagnostic.message), diagnostic);
}

async function inspectGet(client, path, reason, params, options) {
  try {
    return await client.client.get(path, { ...options, maxRedirects: 0, params });
  } catch (error) {
    throw inspectError(reason, error?.response?.status);
  }
}

async function trashInstance(client, pin, options) {
  if (client.isCloud() || client.usesV2PageApi()) throw inspectError('UNSUPPORTED_PAGE_API');
  if (pin !== undefined) {
    if (pin?.version !== '7.13.8' || pin.apiBaseUrl !== client.baseURL || !URL.canParse(client.baseURL)) {
      throw inspectError('DATA_CENTER_PIN_INVALID');
    }
    const api = new URL(client.baseURL);
    const hostname = api.hostname.replace(/\.$/, '');
    if (hostname === 'api.atlassian.com' || hostname === 'atlassian.net' || hostname.endsWith('.atlassian.net')) {
      throw inspectError('UNSUPPORTED_PAGE_API');
    }
    if (api.protocol !== 'https:' || api.username || api.password || api.search || api.hash
      || api.href !== pin.apiBaseUrl || !api.pathname.endsWith('/rest/api')) {
      throw inspectError('DATA_CENTER_PIN_INVALID');
    }
    return stableFingerprint([api.href, 'pinned-data-center-v1', pin.version]);
  }
  const { data: server } = await inspectGet(client, '/server-information', 'SERVER_INFO_HTTP', undefined, options);
  if (!Number.isInteger(server?.buildNumber) || server.buildNumber < 1 || !/^\d+\.\d+/.test(server.version)
    || typeof server.baseUrl !== 'string' || !/^https?:\/\//i.test(server.baseUrl)) {
    throw inspectError('SERVER_INFO_INVALID');
  }
  return stableFingerprint([client.baseURL, server.baseUrl]);
}

async function inspectTrashTarget(client, id, pin, requestOptions) {
  if (typeof id !== 'string' || !pageIdPattern.test(id)) throw inspectError('INVALID_PAGE_ID');
  const instance = await trashInstance(client, pin, requestOptions);
  const { data: page } = await inspectGet(client, `/content/${id}`, 'PAGE_METADATA_HTTP', {
    status: 'current', expand: 'space,version,ancestors',
  }, requestOptions);
  const parent = Array.isArray(page?.ancestors) ? page.ancestors.at(-1) : undefined;
  if (page?.id !== id || page.type !== 'page' || page.status !== 'current'
    || typeof page.title !== 'string' || !page.title.trim() || typeof page.space?.key !== 'string' || !page.space.key.trim()
    || !Number.isSafeInteger(page.version?.number) || page.version.number < 1 || !Array.isArray(page.ancestors)
    || (page.ancestors.length > 0 && (typeof parent?.id !== 'string' || !pageIdPattern.test(parent.id) || parent.id === id))) {
    throw inspectError('PAGE_METADATA_INVALID');
  }
  const { data: children, headers, status } = await inspectGet(client, `/content/${id}/child/page`, 'CHILDREN_HTTP', { limit: MAX_TRASH_PAGES }, requestOptions);
  const link = headers?.get?.('link') ?? headers?.link ?? '';
  const range = headers?.get?.('content-range') ?? headers?.['content-range'];
  if (status !== 200 || range != null || !Array.isArray(children?.results) || children.size !== children.results.length || children.start !== 0
    || !Number.isInteger(children.limit) || children.limit < Math.max(children.size, 1)
    || (children._links != null && (typeof children._links !== 'object' || Array.isArray(children._links)))
    || children._links?.next != null || /\brel\s*=\s*(?:"[^"]*\bnext\b|next\b)/i.test(link)) {
    throw inspectError('CHILD_PAGINATION_INVALID');
  }
  const childIds = children.results.map(child => child?.id);
  if (!validTrashChildIds(id, childIds)) throw inspectError('CHILD_PAGINATION_INVALID');
  return {
    id, title: page.title, spaceKey: page.space.key, parentId: parent?.id ?? null, version: page.version.number,
    instance, apiBase: stableFingerprint(client.baseURL), childIds: childIds.sort(),
  };
}

function validTrashChildIds(id, children) {
  return Array.isArray(children) && children.length <= MAX_TRASH_PAGES && new Set(children).size === children.length
    && Array.from(children).every(child => typeof child === 'string' && pageIdPattern.test(child) && child !== id);
}

function trashTargetFingerprint({ id, title, spaceKey, parentId, version, instance }) {
  return stableFingerprint({ id, title, spaceKey, parentId, version, instance });
}

function validHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

async function executeTrashTarget(client, id, expected, pin) {
  const notVerified = { id, dispatch: 'not_sent', reason: 'TARGET_CHANGED' };
  try {
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return notVerified;
    const target = await inspectTrashTarget(client, id, pin);
    if (target.childIds.length || trashTargetFingerprint(target) !== expected) return notVerified;
  } catch {
    return notVerified;
  }
  try {
    // Data Center v1 documents 200 for trash and 204 for purge. Never request a purge.
    const { status } = await client.client.delete(`/content/${id}`, {
      params: { status: 'current' }, maxRedirects: 0, confluenceNoRetry: true,
    });
    return validHttpStatus(status) ? { id, dispatch: 'sent', httpStatus: status } : { id, dispatch: 'unknown' };
  } catch (error) {
    const httpStatus = error?.response?.status;
    if (validHttpStatus(httpStatus)) return { id, dispatch: 'sent', reason: 'HTTP_ERROR', httpStatus };
    const reason = ['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code) ? 'HTTP_TIMEOUT' : 'TRANSPORT_ERROR';
    return { id, dispatch: 'unknown', reason };
  }
}

async function readTrashStatus(client, { id, instance, apiBase, spaceKey }, pin, requestOptions) {
  const unverified = (reason, httpStatus) => ({ id, state: 'unverified', reason, ...(validHttpStatus(httpStatus) ? { httpStatus } : {}) });
  if (typeof id !== 'string' || !pageIdPattern.test(id) || typeof spaceKey !== 'string' || !spaceKey.trim()
    || typeof instance !== 'string' || !/^[a-f0-9]{64}$/.test(instance)) return unverified('STATUS_SCOPE_INVALID');
  if (apiBase !== stableFingerprint(client.baseURL)) return unverified('STATUS_INSTANCE_UNVERIFIED');
  const options = { ...requestOptions, timeout: Math.min(requestOptions?.timeout ?? 3000, 3000), maxRedirects: 0, confluenceNoRetry: true };
  try {
    if (await trashInstance(client, pin, options) !== instance) return unverified('STATUS_INSTANCE_UNVERIFIED');
  } catch (error) {
    return unverified('STATUS_INSTANCE_UNVERIFIED', error?.status);
  }
  try {
    const { status, data, headers } = await client.client.get(`/content/${id}`, {
      ...options, params: { status: 'any', expand: 'space' }, headers: { 'Cache-Control': 'no-cache' },
    });
    const contentType = headers?.get?.('content-type') ?? headers?.['content-type'] ?? '';
    const range = headers?.get?.('content-range') ?? headers?.['content-range'];
    if (status !== 200 || range != null || !/^application\/json(?:\s*;|$)/i.test(contentType)
      || data?.id !== id || data.type !== 'page' || data.space?.key !== spaceKey
      || !['current', 'trashed'].includes(data.status)) return unverified('STATUS_INVALID_RESPONSE', status);
    return { id, state: data.status };
  } catch (error) {
    const httpStatus = error?.response?.status;
    if (validHttpStatus(httpStatus)) return unverified('STATUS_HTTP_ERROR', httpStatus);
    return unverified(['ECONNABORTED', 'ETIMEDOUT'].includes(error?.code) ? 'STATUS_TIMEOUT' : 'STATUS_TRANSPORT');
  }
}

module.exports = { MAX_TRASH_PAGES, inspectTrashTarget, executeTrashTarget, readTrashStatus, trashInspectDiagnostic, trashTargetFingerprint, validTrashChildIds, validHttpStatus };
