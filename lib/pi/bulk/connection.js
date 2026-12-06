const axios = require('axios');
const { createHmac, createHash, timingSafeEqual } = require('node:crypto');
const https = require('node:https');
const tls = require('node:tls');
const { isDeepStrictEqual: same } = require('node:util');
const { readWriteConfig } = require('../write-authorization');
const { bulkPermissionProof } = require('../permission-runtime');
const { parseWire } = require('../wire-json');
const { inspectTrashTarget, readTrashStatus, validHttpStatus } = require('../trash-target');
const { encodeFrame, isDigest, isInt } = require('./protocol');
const isPageId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);

const fail = code => Object.assign(new Error(code), { code });
const check = (ok, code) => { if (!ok) throw fail(code); };
const defaultClock = { wallMs: Date.now, monoMs: () => performance.now() };
const LOCAL_REFUSALS = ['ABORTED', 'PLAN_EXPIRED', 'CLOCK_ROLLBACK', 'DEADLINE', 'ADAPTER_REFUSED', 'STALE_GENERATION', 'SCOPE_CHANGED'];
const READ_PATH = /^(?:\/server-information|\/content\/[1-9][0-9]{0,31}(?:\/child\/page)?)$/;
const EVIDENCE_HEADERS = new Set(['content-type', 'content-encoding', 'content-length', 'transfer-encoding', 'content-range', 'trailer', 'link']);

function startWindow(clock, { issuedAt, expiresAt, startCutoffWallMs }) {
  let wall = clock.wallMs(); let mono = clock.monoMs(); let started = false;
  check(isInt(wall) && Number.isFinite(mono) && mono >= 0 && isInt(issuedAt) && isInt(expiresAt)
    && isInt(startCutoffWallMs) && startCutoffWallMs <= expiresAt, 'ADAPTER_REFUSED');
  let cutoff = startCutoffWallMs;
  let monoCutoff = mono + (cutoff - wall);
  function beforeStart() {
    if (started) return;
    const nowWall = clock.wallMs(); const nowMono = clock.monoMs();
    check(isInt(nowWall) && Number.isFinite(nowMono) && nowWall >= Math.max(issuedAt, wall) && nowMono >= mono, 'CLOCK_ROLLBACK');
    wall = nowWall; mono = nowMono;
    check(wall < cutoff && mono < monoCutoff, 'PLAN_EXPIRED');
  }
  function acceptPermit(tighterCutoff) {
    if (started) { check(tighterCutoff === undefined, 'ADAPTER_REFUSED'); return; }
    beforeStart();
    check(isInt(tighterCutoff) && tighterCutoff <= cutoff, 'ADAPTER_REFUSED');
    cutoff = tighterCutoff;
    monoCutoff = Math.min(monoCutoff, mono + (cutoff - wall));
    beforeStart();
  }
  return Object.freeze({ beforeStart, acceptPermit, enter() { beforeStart(); started = true; } });
}

function wireHeaders(message, status) {
  // With the fixed Node HTTP/1 adapter (no redirect transport), Axios's
  // response.request is the ClientRequest; only its IncomingMessage has
  // the parser's original pairs. Normalized headers can drop duplicates.
  const raw = message?.rawHeaders;
  check(message?.statusCode === status && message.complete === true && Array.isArray(raw)
    && raw.length <= 256 && raw.length % 2 === 0
    && Array.isArray(message.rawTrailers) && message.rawTrailers.length === 0, 'WIRE_FAILED');
  const headers = Object.create(null);
  for (let i = 0; i < raw.length; i += 2) {
    check(typeof raw[i] === 'string' && typeof raw[i + 1] === 'string', 'WIRE_FAILED');
    const name = raw[i].toLowerCase();
    if (!EVIDENCE_HEADERS.has(name)) continue;
    check(!Object.hasOwn(headers, name) && name !== 'content-range' && name !== 'trailer', 'WIRE_FAILED');
    const value = /^[ \t]*([!-~](?:[ -~]*[!-~])?)[ \t]*$/.exec(raw[i + 1])?.[1];
    check(value !== undefined, 'WIRE_FAILED');
    headers[name] = value;
  }
  return headers;
}

function checkedWire(response, method, limit) {
  const status = response?.status;
  try {
    const { data } = response;
    check(validHttpStatus(status) && Buffer.isBuffer(data) && data.length <= limit, 'WIRE_FAILED');
    const headers = wireHeaders(response.request?.res, status);
    const encoding = headers['content-encoding'];
    const length = headers['content-length'];
    const transfer = headers['transfer-encoding'];
    check(encoding === undefined || /^identity$/i.test(encoding), 'WIRE_FAILED');
    check(length === undefined || (/^(?:0|[1-9]\d*)$/.test(length) && Number(length) === data.length), 'WIRE_FAILED');
    // Only trash DELETE has a defined no-content response. Its independent
    // status read, not this empty acknowledgment, establishes the outcome.
    if (method === 'delete' && status === 204 && data.length === 0 && transfer === undefined) {
      return { ...response, headers, data: undefined };
    }
    const type = headers['content-type'];
    check(status !== 204 && (transfer === undefined ? length !== undefined : /^chunked$/i.test(transfer) && length === undefined)
      && /^application\/(?:[a-z0-9.+-]+\+)?json(?: *; *charset *= *(?:utf-8|"utf-8"))?$/i.test(type), 'WIRE_FAILED');
    return { ...response, headers, data: parseWire(data) };
  } catch {
    // An ambiguous body is never evidence, not even for a candidate ID.
    const error = fail('WIRE_FAILED');
    if (validHttpStatus(status)) error.response = { status };
    throw error;
  }
}

async function openConnection({ role, scopeKey, policy, signal, env = process.env, clock = defaultClock, window,
  permission, assertMutationAllowed = () => {}, assertReadAllowed = () => {}, enterMutation = () => {},
  loadConnection, createClient, purgeCapabilities = [] }) {
  check(['plan', 'apply'].includes(role) && isDigest(scopeKey) && (role !== 'apply' || window), 'ADAPTER_REFUSED');
  // Only direct in-process fixtures may inject both an observation and a
  // client. Neither a production worker nor its env can select this seam.
  const synthetic = !permission && typeof loadConnection === 'function' && typeof createClient === 'function';
  check(synthetic || (permission?.context?.role === role && isDigest(permission.proof)), 'CONFIG_FAILED');
  const action = permission?.context.action;
  if (!synthetic) check(action === 'bulk.copy_tree' || action === 'bulk.trash', 'UNSUPPORTED_PURGE_IDENTITY');
  const write = readWriteConfig(env);
  check(write.limitsValid && same(write.limits, policy.limits), 'POLICY_CHANGED');
  check(!signal?.aborted, 'ABORTED');
  window?.beforeStart();
  const load = loadConnection ?? require('../../config').loadPiPermissionConnection;
  function observe() {
    if (synthetic) return load();
    let observed;
    try { observed = load(); } catch { throw fail('SCOPE_CHANGED'); }
    check(observed?.readOnly === false && observed.config?.readOnly !== true && observed.config?.protocol === 'https'
      && observed.config.mtls == null && ['basic', 'bearer', 'cookie'].includes(observed.config.authType)
      && timingSafeEqual(Buffer.from(permission.proof, 'hex'), Buffer.from(bulkPermissionProof(scopeKey, permission.context, observed), 'hex')),
    'SCOPE_CHANGED');
    return observed;
  }
  const observed = observe();
  const { config } = observed;
  const hostHint = new URL(`https://${config.domain}`).hostname.replace(/\.$/, '');
  const cloudHint = config.forceCloud || /(^|\.)atlassian\.net$/.test(hostHint) || hostHint === 'api.atlassian.com';
  const family = cloudHint ? 'v2' : 'v1';
  if (!synthetic) check((action !== 'bulk.trash' || family === 'v1')
    && (config.pageApi === undefined || config.pageApi === family), 'ADAPTER_REFUSED');
  const factory = createClient ?? (options => new (require('../../confluence-client'))(options));
  const client = factory(synthetic ? config : { ...config, pageApi: family });
  const api = client.client;
  const base = new URL(client.baseURL);
  check(base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash
    && api.defaults.baseURL === client.baseURL && base.port !== '0'
    && /^\/(?:[A-Za-z0-9_.~-]+\/)*rest\/api$/.test(base.pathname), 'ADAPTER_REFUSED');
  const boundBase = client.baseURL;
  const host = base.hostname.replace(/\.$/, '');
  const cloud = () => client.isCloud() || host === 'api.atlassian.com' || host === 'atlassian.net' || host.endsWith('.atlassian.net');
  const headers = client.buildAuthHeaders();
  if (!synthetic) {
    const expected = config.authType === 'basic' ? { Authorization: `Basic ${Buffer.from(`${config.email}:${config.token}`).toString('base64')}` }
      : config.authType === 'bearer' ? { Authorization: `Bearer ${config.token}` } : {};
    if (config.cookie) expected.Cookie = config.cookie;
    check(boundBase === `https://${config.domain}${config.apiPath ?? '/rest/api'}` && same(headers, expected)
      && client.pageApi === family && client.authType === config.authType && api.defaults.httpsAgent == null, 'ADAPTER_REFUSED');
    api.defaults.httpsAgent = new https.Agent({ keepAlive: false, maxCachedSessions: 0, rejectUnauthorized: true,
      ca: tls.rootCertificates, checkServerIdentity: tls.checkServerIdentity, minVersion: 'TLSv1.2', enableTrace: false });
  }
  const cookies = (headers.Cookie ?? '').split(';').flatMap(pair => {
    const separator = pair.indexOf('=');
    if (separator < 0) return [];
    const value = pair.slice(separator + 1).trim();
    return [value, value.replace(/^"(.*)"$/, '$1')];
  });
  const httpsAgent = api.defaults.httpsAgent;
  const copyHeaders = JSON.stringify(api.defaults.headers);
  const tlsMaterial = [httpsAgent?.options?.ca, httpsAgent?.options?.cert, httpsAgent?.options?.key];
  check(Object.keys(headers).length > 0 || (tlsMaterial[1] && tlsMaterial[2]), 'ADAPTER_REFUSED');
  const material = [config.token, config.cookie, config.authType === 'basic' ? config.email : undefined, headers.Authorization,
    headers.Authorization?.split(' ')[1], headers.Cookie, ...cookies, ...(synthetic ? tlsMaterial.map(data => data?.toString()) : [])]
    .filter(value => typeof value === 'string' && value.length > 0);
  // Recompute from actual loaded bytes at copy adapter entry; the initial
  // digest is immutable even if an Agent's Buffer options mutate in place.
  const connectionBinding = agent => createHmac('sha256', Buffer.from(scopeKey, 'hex')).update(JSON.stringify([
    observed.source ?? 'profile', observed.profileName, client.authType, client.buildAuthHeaders(),
    agent?.options, client.pageApi, client.forceCloud, config.batchTrashDataCenter,
  ])).digest('hex');
  const authBinding = connectionBinding(httpsAgent);
  const adapter = axios.getAdapter(api.defaults.adapter);
  // Only the narrow closures below can reach the original transport.
  api.defaults.adapter = async () => { throw fail('ADAPTER_REFUSED'); };
  check(!signal?.aborted, 'ABORTED');
  window?.beforeStart();

  function clean(value) {
    if (typeof value === 'string') check(!material.some(secret => value.includes(secret)), 'ADAPTER_REFUSED');
    else if (value && typeof value === 'object') Object.values(value).forEach(clean);
    return value;
  }
  function scopeFor(family, deploymentKey, spaces) {
    check(['v1', 'v2'].includes(family), 'ADAPTER_REFUSED');
    check(spaces.length > 0 && spaces.every(({ key }) => policy.spaces.includes(key)), 'SCOPE_CHANGED');
    const apiBase = family === 'v2' ? copyV2Base() : client.baseURL;
    return { ...clean({ instanceLabel: base.host, apiBase, family, deploymentKey, spaces }), authBinding };
  }

  function copyV2Base() {
    const url = new URL(client.v2BaseUrl());
    check(cloud() && url.origin === base.origin && !url.username && !url.password && !url.search && !url.hash
      && /^\/(?:[A-Za-z0-9_.~-]+\/)*api\/v2\/?$/.test(url.pathname), 'UNSUPPORTED_COPY_SCOPE');
    return url.href.replace(/\/$/, '');
  }

  if (!synthetic) clean(permission.context);

  async function request(method, url, params, { deadline = Infinity, timeout = 5000, headers: requestHeaders, readBase, data } = {}, enter, validate) {
    check(readBase === undefined || (['get', 'post'].includes(method) && readBase === copyV2Base()), 'ADAPTER_REFUSED');
    const baseURL = readBase ?? boundBase;
    clean([baseURL, url, params, data]);
    if (method === 'get') assertReadAllowed();
    const controller = new AbortController();
    const now = clock.monoMs();
    const due = Math.min(deadline, now + timeout);
    const remaining = due - now;
    check(!signal?.aborted, 'ABORTED');
    check(Number.isFinite(remaining) && remaining > 0, 'DEADLINE');
    const onAbort = () => controller.abort(fail('ABORTED'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(fail('DEADLINE')), remaining);
    const cancelled = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
    let terminalEntered = false;
    const limit = (method === 'get' && params?.expand?.includes('body.storage')) || params?.['body-format']
      ? 25 * 1024 * 1024 : 512 * 1024;
    try {
      const response = await Promise.race([cancelled, api.request({ method, url, params, ...(data === undefined ? {} : { data }), ...(readBase ? { baseURL: readBase } : {}), headers: requestHeaders, maxRedirects: 0,
        proxy: false, confluenceNoRetry: true, signal: controller.signal, timeout: Math.max(1, Math.floor(remaining)),
        ...(synthetic ? {} : { responseType: 'arraybuffer', transformResponse: [] }),
        adapter: options => {
          check(!terminalEntered, 'ADAPTER_REFUSED');
          check(!signal?.aborted, 'ABORTED');
          if (controller.signal.aborted) throw controller.signal.reason;
          let left = Math.floor(due - clock.monoMs());
          check(left > 0 && left <= 5000, 'DEADLINE');
          if (!synthetic) observe(); // connection-only; never load pending grants
          check(options.baseURL === baseURL && client.baseURL === boundBase && options.httpsAgent === httpsAgent && options.auth == null
            && options.method === method && options.url === url && same(options.params, params) && options.data === data
            && options.maxRedirects === 0 && options.proxy === false && options.confluenceNoRetry === true
            && (synthetic || (options.responseType === 'arraybuffer' && same(options.transformResponse, [])))
            && options.headers.get('Authorization') === headers.Authorization && options.headers.get('Cookie') === headers.Cookie, 'ADAPTER_REFUSED');
          if (!synthetic || method === 'delete') check(connectionBinding(options.httpsAgent) === authBinding
            && (synthetic || (httpsAgent.options.checkServerIdentity === tls.checkServerIdentity && httpsAgent.options.proxyEnv === undefined)), 'ADAPTER_REFUSED');
          if (method === 'get') assertReadAllowed();
          else assertMutationAllowed();
          validate?.(options);
          check(!signal?.aborted, 'ABORTED');
          if (controller.signal.aborted) throw controller.signal.reason;
          // Pin the same default query encoding in getUri and the HTTP
          // adapter. Check the serialized path/query, not only its inputs.
          const route = { baseURL, url, params, paramsSerializer: {}, allowAbsoluteUrls: true };
          const path = new URL(axios.getUri({ ...route, params: {} }));
          check(path.href === base.origin + path.pathname, 'ADAPTER_REFUSED');
          // The HTTP adapter parses the base/path before appending the query.
          const wireTarget = axios.getUri({ ...route, url: path.href });
          check(wireTarget === path.href || wireTarget.startsWith(`${path.href}?`), 'ADAPTER_REFUSED');
          clean([wireTarget, wireTarget.slice(base.origin.length)]);
          // Effective-config, TLS and target validation count against the deadline.
          left = Math.floor(due - clock.monoMs());
          check(left > 0 && left <= 5000, 'DEADLINE');
          if (enter) { enter(options); enterMutation(); }
          else window?.beforeStart();
          terminalEntered = true;
          // Do not forward Axios mutations of routing/TLS/query control to
          // the terminal. Axios is used for request gating, not authority.
          const response = adapter({ method, ...route, data, signal: controller.signal, timeout: left, httpsAgent,
            headers: new axios.AxiosHeaders({ Accept: 'application/json', 'Content-Type': 'application/json', 'Accept-Encoding': 'identity', ...requestHeaders, ...headers }),
            maxRedirects: 0, proxy: false, confluenceNoRetry: true,
            ...(synthetic ? {} : { responseType: 'arraybuffer', decompress: false }), maxContentLength: limit,
            maxBodyLength: 25 * 1024 * 1024, validateStatus: status => status >= 200 && status < 300 });
          // The explicit in-process test seam may supply parsed domain
          // fixtures. Every signed subprocess requires raw wire bytes.
          if (synthetic) return response;
          return response.then(value => checkedWire(value, method, limit), error => {
            // HTTP rejections may carry checked diagnostics but can never
            // become a successful dispatch or authorize a second attempt.
            if (!error?.response) throw error;
            const rejection = fail('HTTP_REJECTED');
            rejection.response = checkedWire(error.response, method, limit);
            throw rejection;
          });
        },
      })]);
      if (method === 'get') {
        check(!signal?.aborted, 'ABORTED');
        const completed = clock.monoMs();
        check(completed >= now && completed < due, 'DEADLINE');
      }
      return response;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  // Copy reads expose raw evidence only inside the worker, never normalized
  // request-derived types/parents. No generic URL or continuation is accepted.
  let copyScope;
  function authorizeCopyScope(scope) {
    check((synthetic || action === 'bulk.copy_tree') && scope.spaces.length === 1
      && same(scopeFor(scope.family, scope.deploymentKey, scope.spaces), scope)
      && (synthetic || scope.family === family) && (!copyScope || same(copyScope, scope)), 'SCOPE_CHANGED');
    copyScope = Object.freeze({ ...scope, spaces: Object.freeze(scope.spaces.map(space => Object.freeze({ ...space }))) });
  }

  async function readCopy(spec, deadline) {
    const targetId = spec.kind === 'copySpace' ? spec.spaceId : spec.pageId;
    check(typeof targetId === 'string' && /^[1-9][0-9]{0,31}$/.test(targetId), 'ADAPTER_REFUSED');
    const page = (family, pageId, detail = 'identity') => request('get',
      family === 'v1' ? `/content/${pageId}` : client.v2Url(`/pages/${pageId}`),
      family === 'v1' ? { expand: detail === 'storage' ? 'body.storage,space,version,ancestors'
        : detail === 'hierarchy' ? 'space,version,ancestors' : 'space,version' }
        : detail === 'storage' ? { 'body-format': 'storage' } : undefined,
      { deadline, ...(family === 'v2' ? { readBase: copyV2Base() } : {}) });
    const space = spaceId => request('get', client.v2Url(`/spaces/${spaceId}`), undefined, { deadline, readBase: copyV2Base() });
    async function checkPageScope(family, pageId) {
      const raw = wrap(await page(family, pageId), family).data;
      const approved = copyScope.spaces[0];
      check(raw?.id === pageId && raw.status === 'current'
        && (family === 'v1' ? raw.type === 'page' : raw.type === undefined || raw.type === 'page'), 'SCOPE_CHANGED');
      if (family === 'v1') check(raw.space?.key === approved.key, 'SCOPE_CHANGED');
      else {
        check(raw.spaceId === approved.id && isPageId(raw.spaceId), 'SCOPE_CHANGED');
        if (raw.space !== undefined) check(raw.space && typeof raw.space === 'object' && !Array.isArray(raw.space)
          && (raw.space.id === undefined || raw.space.id === approved.id)
          && (raw.space.key === undefined || raw.space.key === approved.key), 'SCOPE_CHANGED');
        const resolved = wrap(await space(raw.spaceId), 'v2').data;
        check(resolved?.id === approved.id && resolved?.key === approved.key, 'SCOPE_CHANGED');
      }
    }
    const wrap = (response, family, collectionUrl) => {
      check(response.status === 200 && response.data && typeof response.data === 'object', 'COPY_READ_FAILED');
      const header = name => {
        const entries = Object.entries(response.headers ?? {}).filter(([key]) => key.toLowerCase() === name);
        check(entries.length <= 1 && (entries.length === 0 || typeof entries[0][1] === 'string'), 'UNSUPPORTED_COPY_SCOPE');
        return entries[0]?.[1] ?? null;
      };
      const link = header('link'); const contentRange = header('content-range');
      check(contentRange === null, 'UNSUPPORTED_COPY_SCOPE');
      if (Object.hasOwn(response.data, '_links')) check(response.data._links !== null && typeof response.data._links === 'object'
        && !Array.isArray(response.data._links), 'UNSUPPORTED_COPY_SCOPE');
      if (!collectionUrl) check(response.data._links?.next === undefined && link === null, 'UNSUPPORTED_COPY_SCOPE');
      return clean({ family, deploymentKey: base.origin, bodyLimit: Math.min(policy.limits.maxBodyBytes, 4 * 1024 * 1024),
        data: response.data, link, contentRange, ...(collectionUrl ? { collectionUrl } : {}) });
    };
    try {
      if (spec.kind === 'copyRoot') {
        check(role === 'plan', 'ADAPTER_REFUSED');
        const chosen = client.usesV2PageApi() ? 'v2' : 'v1';
        check(chosen !== 'v2' || cloud(), 'UNSUPPORTED_COPY_SCOPE');
        return wrap(await page(chosen, spec.pageId), chosen);
      }
      const { family: chosen } = spec;
      check(['v1', 'v2'].includes(chosen) && (chosen !== 'v2' || cloud()) && (synthetic || chosen === family), 'UNSUPPORTED_COPY_SCOPE');
      if (spec.kind === 'copyIdentity') return wrap(await page(chosen, spec.pageId), chosen);
      if (spec.kind === 'copyPage') {
        check(copyScope?.family === chosen, 'SCOPE_CHANGED');
        // A v2 hierarchy page GET is itself identity-only; the separate
        // ancestors endpoint below independently checks the approved space.
        if (chosen === 'v1' || spec.storage === true) await checkPageScope(chosen, spec.pageId);
        return wrap(await page(chosen, spec.pageId, spec.storage === true ? 'storage' : 'hierarchy'), chosen);
      }
      if (spec.kind === 'copySpace') {
        check(chosen === 'v2', 'ADAPTER_REFUSED');
        return wrap(await space(spec.spaceId), chosen);
      }
      check(copyScope?.family === chosen, 'SCOPE_CHANGED');
      await checkPageScope(chosen, spec.pageId);
      if (spec.kind === 'copyAncestors') {
        check(chosen === 'v2', 'ADAPTER_REFUSED');
        return wrap(await request('get', client.v2Url(`/pages/${spec.pageId}/ancestors`), { limit: 250 }, { deadline, readBase: copyV2Base() }), chosen);
      }
      check(spec.kind === 'copyChildren', 'ADAPTER_REFUSED');
      const path = chosen === 'v1' ? `/content/${spec.pageId}/child/page` : client.v2Url(`/pages/${spec.pageId}/children`);
      const params = { limit: 100 };
      if (chosen === 'v1') {
        check(Number.isSafeInteger(spec.start) && spec.start >= 0, 'ADAPTER_REFUSED'); params.start = spec.start;
      } else {
        params.sort = 'child-position';
        if (spec.cursor !== undefined) {
          check(typeof spec.cursor === 'string' && spec.cursor.length > 0 && Buffer.byteLength(spec.cursor) <= 2048, 'ADAPTER_REFUSED');
          params.cursor = spec.cursor;
        }
      }
      const collectionUrl = chosen === 'v1' ? `${boundBase}${path}` : path;
      return wrap(await request('get', path, params, { deadline, ...(chosen === 'v2' ? { readBase: copyV2Base() } : {}) }), chosen, collectionUrl);
    } catch (error) {
      throw fail([...LOCAL_REFUSALS, 'UNSUPPORTED_COPY_SCOPE'].includes(error?.code) ? error.code : 'COPY_READ_FAILED');
    }
  }

  const inspected = new Map();
  function read(spec, { deadline } = {}) {
    if (['copyRoot', 'copyIdentity', 'copyPage', 'copyChildren', 'copySpace', 'copyAncestors'].includes(spec.kind)) {
      check(synthetic || action === 'bulk.copy_tree', 'ADAPTER_REFUSED');
      return readCopy(spec, deadline);
    }
    check(synthetic || action === 'bulk.trash', 'ADAPTER_REFUSED');
    const trashClient = {
      baseURL: client.baseURL,
      isCloud: cloud,
      usesV2PageApi: () => client.usesV2PageApi(),
      client: { async get(path, options) {
        check(READ_PATH.test(path), 'ADAPTER_REFUSED');
        const result = await request('get', path, options?.params, { deadline,
          timeout: Math.min(options?.timeout ?? 5000, 5000), headers: options?.headers });
        if (spec.kind === 'inspectTrash' && path === `/content/${spec.pageId}`) {
          check(result.status === 200 && result.data?.id === spec.pageId && result.data.type === 'page'
            && result.data.status === 'current' && policy.spaces.includes(result.data.space?.key), 'SCOPE_CHANGED');
        }
        return result;
      } },
    };
    const pin = config.batchTrashDataCenter;
    if (spec.kind === 'inspectTrash') return inspectTrashTarget(trashClient, spec.pageId, pin).then(target => {
      clean(target);
      inspected.set(target.id, Object.freeze({ ...target, childIds: Object.freeze([...target.childIds]) }));
      return target;
    });
    check(spec.kind === 'trashStatus' && policy.spaces.includes(spec.target?.spaceKey), 'ADAPTER_REFUSED');
    return readTrashStatus(trashClient, spec.target, pin);
  }

  // No production purge transport exists. These functions are inert, explicitly
  // injected code-owned capabilities, never routes/URLs from a plan or model.
  check(Array.isArray(purgeCapabilities), 'UNSUPPORTED_PURGE_IDENTITY');
  const purgeRegistry = [...purgeCapabilities];
  const permits = new Set(); const pages = new Set();
  function bindPurge(permit, { capability, item, scope, selector, keeper, deadline }) {
    check(role === 'apply' && purgeRegistry.includes(capability), 'UNSUPPORTED_PURGE_IDENTITY');
    encodeFrame(permit);
    const pageId = item?.pageId;
    const key = `purge:${pageId}:${item?.itemKey}`;
    check(permit.kind === 'permit' && permit.itemKey === item?.itemKey && isPageId(pageId)
      && permit.binding.pageId === pageId && !Object.hasOwn(selector, 'pageId')
      && same(permit.binding, { pageId, ...selector }) && selector.itemKey === item.itemKey
      && selector.itemKey !== keeper.itemKey && selector.locator === capability.locator && capability.currentGuard === true
      && ['stable_number', 'immutable', 'conditional'].includes(capability.locator)
      && (capability.renumbers === true ? capability.locator !== 'stable_number' : selector.expectedNumber === item.number)
      && typeof capability.deleteSnapshot === 'function' && typeof capability.acknowledges === 'function'
      && Number.isFinite(deadline) && !permits.has(permit.seq) && !pages.has(key), 'ADAPTER_REFUSED');
    check(scope.family === capability.family && scope.deploymentKey === capability.deploymentKey
      && same(scopeFor(scope.family, scope.deploymentKey, scope.spaces), scope), 'ADAPTER_REFUSED');
    clean({ pageId, itemKey: item.itemKey, number: item.number }); clean(keeper); clean(selector);
    const checkedSelector = Object.freeze({ ...selector }); const checkedKeeper = Object.freeze({ ...keeper });
    permits.add(permit.seq); pages.add(key);
    let notSentReason;
    try { window.acceptPermit(permit.startCutoffWallMs); }
    catch (error) { notSentReason = LOCAL_REFUSALS.includes(error?.code) ? error.code : 'ADAPTER_REFUSED'; }
    let used = false;
    return async () => {
      check(!used, 'ADAPTER_REFUSED'); used = true;
      if (notSentReason) return { sent: false, reason: notSentReason };
      const controller = new AbortController(); const now = clock.monoMs();
      const due = Math.min(deadline, now + 5000);
      let sent = false; let finished = false;
      const onAbort = () => controller.abort(fail('ABORTED'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(fail('DEADLINE')), Math.max(0, due - now));
      const enter = () => {
        check(!sent && !finished, 'ADAPTER_REFUSED');
        check(!signal?.aborted, 'ABORTED');
        if (controller.signal.aborted) throw controller.signal.reason;
        check(api.defaults.baseURL === client.baseURL && JSON.stringify(api.defaults.headers) === copyHeaders
          && same(client.buildAuthHeaders(), headers) && api.defaults.httpsAgent === httpsAgent
          && connectionBinding(httpsAgent) === authBinding, 'ADAPTER_REFUSED');
        const entry = clock.monoMs(); check(entry >= now && entry < due, 'DEADLINE');
        window.enter(); sent = true;
      };
      try {
        check(!signal?.aborted, 'ABORTED'); check(due > now, 'DEADLINE');
        const cancelled = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
        const response = await Promise.race([cancelled, capability.deleteSnapshot({
          pageId, selector: checkedSelector, keeper: checkedKeeper, signal: controller.signal, deadline: due, enter,
        })]);
        check(sent, 'ADAPTER_REFUSED');
        const httpStatus = response?.status;
        const completed = clock.monoMs();
        return { sent, ...(validHttpStatus(httpStatus) ? { httpStatus } : {}),
          acknowledged: !signal?.aborted && !controller.signal.aborted && completed >= now && completed < due
            && httpStatus >= 200 && httpStatus < 300 && capability.acknowledges(response) === true };
      } catch (error) {
        if (!sent) return { sent: false, reason: LOCAL_REFUSALS.includes(error?.code) ? error.code : 'ADAPTER_REFUSED' };
        const httpStatus = error?.response?.status;
        return { sent: true, ...(validHttpStatus(httpStatus) ? { httpStatus } : {}), acknowledged: false };
      } finally {
        finished = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); controller.abort(fail('ADAPTER_REFUSED'));
      }
    };
  }
  function bindMutation(permit, { pageId, target, deadline }) {
    encodeFrame(permit);
    check(role === 'apply' && (synthetic || action === 'bulk.trash') && permit.kind === 'permit' && isPageId(pageId)
      && permit.itemKey === pageId && same(permit.binding, { pageId })
      && Number.isFinite(deadline) && !permits.has(permit.seq) && !pages.has(pageId), 'ADAPTER_REFUSED');
    const live = inspected.get(pageId);
    if (!synthetic) check(live && same(live, target) && live.childIds.length === 0 && policy.spaces.includes(live.spaceKey), 'ADAPTER_REFUSED');
    permits.add(permit.seq);
    pages.add(pageId);
    let notSentReason;
    try { window.acceptPermit(permit.startCutoffWallMs); }
    catch (error) { notSentReason = LOCAL_REFUSALS.includes(error?.code) ? error.code : 'ADAPTER_REFUSED'; }
    let used = false;
    return async () => {
      check(!used, 'ADAPTER_REFUSED');
      used = true;
      if (notSentReason) return { sent: false, reason: notSentReason };
      let sent = false;
      try {
        const response = await request('delete', `/content/${pageId}`, { status: 'current' }, { deadline }, () => {
          check(!cloud() && !client.usesV2PageApi() && boundBase === client.baseURL
            && (synthetic || (inspected.get(pageId) === live && policy.spaces.includes(live.spaceKey))), 'ADAPTER_REFUSED');
          window.enter();
          sent = true;
        });
        return { sent, ...(validHttpStatus(response.status) ? { httpStatus: response.status } : {}) };
      } catch (error) {
        const httpStatus = error?.response?.status;
        if (!sent) return { sent: false, reason: LOCAL_REFUSALS.includes(error?.code) ? error.code : 'ADAPTER_REFUSED' };
        return { sent: true, ...(validHttpStatus(httpStatus) ? { httpStatus } : {}) };
      }
    };
  }
  const digestStorage = value => (synthetic ? createHash('sha256')
    : createHmac('sha256', Buffer.from(scopeKey, 'hex')).update('pi-bulk-storage-v1\0')).update(value).digest('hex');
  function bindCopy(permit, { item, scope, parentId, storage, deadline }) {
    encodeFrame(permit);
    check(role === 'apply' && (synthetic || action === 'bulk.copy_tree') && permit.kind === 'permit' && isPageId(item?.id) && item.itemKey === item.id && permit.itemKey === item.itemKey
      && item.type === 'page' && item.status === 'current' && isPageId(parentId) && same(permit.binding, { parentId })
      && Number.isFinite(deadline) && !permits.has(permit.seq) && !pages.has(item.id), 'ADAPTER_REFUSED');
    check(same(scopeFor(scope.family, scope.deploymentKey, scope.spaces), scope) && scope.deploymentKey === base.origin
      && scope.spaces.length === 1 && scope.spaces[0].key === item.spaceKey, 'ADAPTER_REFUSED');
    clean(item); clean(scope);
    check(typeof item.newTitle === 'string' && item.newTitle.length > 0 && Buffer.byteLength(item.newTitle) <= 1024
      && Buffer.from(item.newTitle).toString('utf8') === item.newTitle && typeof storage === 'string', 'ADAPTER_REFUSED');
    const bytes = Buffer.from(storage, 'utf8');
    check(bytes.toString('utf8') === storage && bytes.length <= Math.min(policy.limits.maxBodyBytes, 4 * 1024 * 1024)
      && digestStorage(bytes) === item.storageSha256, 'ADAPTER_REFUSED');
    const family = scope.family;
    check(family !== 'v2' || (cloud() && isPageId(scope.spaces[0].id)), 'ADAPTER_REFUSED');
    const body = { representation: 'storage', value: storage };
    const payload = family === 'v1'
      ? { type: 'page', title: item.newTitle, space: { key: item.spaceKey }, ancestors: [{ id: parentId }], body: { storage: body } }
      : { spaceId: scope.spaces[0].id, status: 'current', title: item.newTitle, parentId, body };
    const wire = JSON.stringify(payload);
    const url = family === 'v1' ? '/content' : client.v2Url('/pages');
    const readBase = family === 'v2' ? copyV2Base() : undefined;
    permits.add(permit.seq); pages.add(item.id);
    let notSentReason;
    try { window.acceptPermit(permit.startCutoffWallMs); }
    catch (error) { notSentReason = LOCAL_REFUSALS.includes(error?.code) ? error.code : 'ADAPTER_REFUSED'; }
    let used = false;
    return async () => {
      check(!used, 'ADAPTER_REFUSED'); used = true;
      if (notSentReason) return { sent: false, reason: notSentReason };
      let sent = false;
      const result = (response, rejected = false) => {
        const httpStatus = response?.status;
        let data;
        // Never let untrusted response material escape via frames/errors. Only
        // worker-local checked evidence is returned; preserve a safe ID on refusal.
        try {
          check(!rejected && !Object.keys(response?.headers ?? {}).some(name => ['link', 'content-range'].includes(name.toLowerCase())), 'ADAPTER_REFUSED');
          data = clean(response?.data);
        } catch {
          try { data = isPageId(response?.data?.id) ? { id: clean(response.data.id), type: 'unverified' } : undefined; }
          catch { data = undefined; }
        }
        return { sent, ...(validHttpStatus(httpStatus) ? { httpStatus } : {}), ...(rejected ? { rejected: true } : {}), data };
      };
      try {
        const response = await request('post', url, undefined, { deadline, data: wire, readBase }, () => {
          window.enter();
          sent = true;
        }, options => {
          check(api.defaults.baseURL === client.baseURL && JSON.stringify(api.defaults.headers) === copyHeaders
            && same(client.buildAuthHeaders(), headers) && api.defaults.httpsAgent === httpsAgent
            && connectionBinding(options.httpsAgent) === authBinding, 'ADAPTER_REFUSED');
          check(options.method === 'post' && options.url === url && options.data === wire && options.params === undefined
            && options.maxRedirects === 0 && options.confluenceNoRetry === true && options.baseURL === scope.apiBase, 'ADAPTER_REFUSED');
        });
        return result(response);
      } catch (error) {
        if (!sent) return { sent: false, reason: LOCAL_REFUSALS.includes(error?.code) ? error.code : 'ADAPTER_REFUSED' };
        // A rejected request is never success evidence, even if an adapter or
        // response interceptor attaches a canonical-looking 2xx error.response.
        return result(error?.response, true);
      }
    };
  }
  const trashScopeFor = target => scopeFor('v1', synthetic ? target.instance
    : createHmac('sha256', Buffer.from(scopeKey, 'hex')).update('pi-bulk-trash-instance-v1\0').update(target.instance).digest('hex'),
  [{ key: target.spaceKey }]);
  return Object.freeze({ scopeFor, trashScopeFor, read, authorizeCopyScope, digestStorage, guardCopyDraft: draft => clean(draft), guardPurgeHistory: history => clean(history),
    ...(role === 'apply' ? { bindMutation, bindCopy, bindPurge } : {}) });
}

module.exports = { openConnection, startWindow };
