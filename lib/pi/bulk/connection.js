const axios = require('axios');
const { createHmac, createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { assertWriteEnabled, assertAllowedSpaces } = require('../write-authorization');
const { inspectTrashTarget, readTrashStatus, validHttpStatus } = require('../trash-target');
const { encodeFrame, isDigest, isInt } = require('./protocol');
const isPageId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value);

const fail = code => Object.assign(new Error(code), { code });
const check = (ok, code) => { if (!ok) throw fail(code); };
const defaultClock = { wallMs: Date.now, monoMs: () => performance.now() };
const PROFILE_SOURCES = ['environment', 'profile'];
const LOCAL_REFUSALS = ['ABORTED', 'PLAN_EXPIRED', 'CLOCK_ROLLBACK', 'DEADLINE', 'ADAPTER_REFUSED'];
const READ_PATH = /^(?:\/server-information|\/content\/[1-9][0-9]{0,31}(?:\/child\/page)?)$/;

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

async function openConnection({ role, scopeKey, policy, signal, env = process.env, clock = defaultClock, window,
  loadConfig = require('../../config').getConfig, createClient = config => new (require('../../confluence-client'))(config),
  purgeCapabilities = [] }) {
  check(['plan', 'apply'].includes(role) && isDigest(scopeKey) && (role !== 'apply' || window), 'ADAPTER_REFUSED');
  const write = assertWriteEnabled(env);
  check(same([...write.spaces].sort(), policy.spaces) && same(write.limits, policy.limits), 'POLICY_CHANGED');
  check(!signal?.aborted, 'ABORTED');
  window?.beforeStart();
  let profile;
  const config = await loadConfig(env.CONFLUENCE_PROFILE, { throwOnError: true, onResolvedProfile: resolved => { profile = resolved; } });
  check(config && config.readOnly !== true && config.authType !== 'none' && PROFILE_SOURCES.includes(profile?.source)
    && (profile.source === 'environment' ? profile.profileName === null : typeof profile.profileName === 'string' && profile.profileName.length > 0), 'ADAPTER_REFUSED');
  const client = createClient(config);
  const api = client.client;
  const base = new URL(client.baseURL);
  check(['https:', 'http:'].includes(base.protocol) && !base.username && !base.password && !base.search && !base.hash
    && api.defaults.baseURL === client.baseURL, 'ADAPTER_REFUSED');
  const host = base.hostname.replace(/\.$/, '');
  const cloud = () => client.isCloud() || host === 'api.atlassian.com' || host === 'atlassian.net' || host.endsWith('.atlassian.net');
  const headers = client.buildAuthHeaders();
  const cookies = (headers.Cookie ?? '').split(';').flatMap(pair => {
    const separator = pair.indexOf('=');
    if (separator < 0) return [];
    const value = pair.slice(separator + 1).trim();
    return [value, value.replace(/^"(.*)"$/, '$1')];
  });
  const httpsAgent = api.defaults.httpsAgent;
  const copyHeaders = JSON.stringify(api.defaults.headers);
  const tls = [httpsAgent?.options?.ca, httpsAgent?.options?.cert, httpsAgent?.options?.key];
  check(Object.keys(headers).length > 0 || (tls[1] && tls[2]), 'ADAPTER_REFUSED');
  const material = [config.token, config.cookie, headers.Authorization, headers.Cookie, ...cookies, ...tls.map(data => data?.toString())]
    .filter(value => typeof value === 'string' && value.length > 0);
  // Recompute from actual loaded bytes at copy adapter entry; the initial
  // digest is immutable even if an Agent's Buffer options mutate in place.
  const connectionBinding = agent => createHmac('sha256', Buffer.from(scopeKey, 'hex')).update(JSON.stringify([
    profile.source, profile.profileName, client.authType, client.buildAuthHeaders(),
    [agent?.options?.ca, agent?.options?.cert, agent?.options?.key], client.pageApi, client.forceCloud, config.batchTrashDataCenter,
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
    assertAllowedSpaces(spaces.map(({ key }) => ({ spaceKey: key })), write.spaces);
    const apiBase = family === 'v2' ? copyV2Base() : client.baseURL;
    return { ...clean({ instanceLabel: base.host, apiBase, family, deploymentKey, spaces }), authBinding };
  }

  function copyV2Base() {
    const url = new URL(client.v2BaseUrl());
    check(cloud() && url.origin === base.origin && !url.username && !url.password && !url.search && !url.hash, 'UNSUPPORTED_COPY_SCOPE');
    return url.href.replace(/\/$/, '');
  }

  async function request(method, url, params, { deadline = Infinity, timeout = 5000, headers: requestHeaders, readBase, data } = {}, enter, validate) {
    check(readBase === undefined || (['get', 'post'].includes(method) && readBase === copyV2Base()), 'ADAPTER_REFUSED');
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
    try {
      const response = await Promise.race([cancelled, api.request({ method, url, params, ...(data === undefined ? {} : { data }), ...(readBase ? { baseURL: readBase } : {}), headers: requestHeaders, maxRedirects: 0,
        proxy: false, confluenceNoRetry: true, signal: controller.signal, timeout: Math.max(1, Math.floor(remaining)),
        adapter: options => {
          check(!signal?.aborted, 'ABORTED');
          if (controller.signal.aborted) throw controller.signal.reason;
          let left = Math.floor(due - clock.monoMs());
          check(left > 0 && left <= 5000, 'DEADLINE');
          check(options.baseURL === (readBase ?? client.baseURL) && options.httpsAgent === httpsAgent && options.auth == null
            && options.headers.get('Authorization') === headers.Authorization && options.headers.get('Cookie') === headers.Cookie, 'ADAPTER_REFUSED');
          if (validate) {
            validate(options);
            check(!signal?.aborted, 'ABORTED');
            if (controller.signal.aborted) throw controller.signal.reason;
            // Copy's effective-config/TLS validation may consume time. Keep
            // the original absolute cutoff and refresh immediately before entry.
            left = Math.floor(due - clock.monoMs());
            check(left > 0 && left <= 5000, 'DEADLINE');
          }
          if (enter) enter(options);
          else window?.beforeStart();
          options.timeout = left;
          return adapter(options);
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
  async function readCopy(spec, deadline) {
    const targetId = spec.kind === 'copySpace' ? spec.spaceId : spec.pageId;
    check(typeof targetId === 'string' && /^[1-9][0-9]{0,31}$/.test(targetId), 'ADAPTER_REFUSED');
    const page = (family, pageId) => request('get', family === 'v1' ? `/content/${pageId}` : client.v2Url(`/pages/${pageId}`),
      family === 'v1' ? { expand: 'body.storage,space,version,ancestors' } : { 'body-format': 'storage' },
      { deadline, ...(family === 'v2' ? { readBase: copyV2Base() } : {}) });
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
        let family = client.usesV2PageApi() ? 'v2' : 'v1';
        check(family !== 'v2' || cloud(), 'UNSUPPORTED_COPY_SCOPE');
        let response;
        try { response = await page(family, spec.pageId); }
        catch (error) {
          if (family !== 'v1' || client.pageApi !== 'auto' || !cloud() || error?.response?.status !== 410) throw error;
          family = 'v2'; response = await page(family, spec.pageId);
        }
        return wrap(response, family);
      }
      const { family } = spec;
      check(['v1', 'v2'].includes(family) && (family !== 'v2' || cloud()), 'UNSUPPORTED_COPY_SCOPE');
      if (spec.kind === 'copyPage') return wrap(await page(family, spec.pageId), family);
      if (spec.kind === 'copySpace') {
        check(family === 'v2', 'ADAPTER_REFUSED');
        return wrap(await request('get', client.v2Url(`/spaces/${spec.spaceId}`), undefined, { deadline, readBase: copyV2Base() }), family);
      }
      if (spec.kind === 'copyAncestors') {
        check(family === 'v2', 'ADAPTER_REFUSED');
        return wrap(await request('get', client.v2Url(`/pages/${spec.pageId}/ancestors`), { limit: 250 }, { deadline, readBase: copyV2Base() }), family);
      }
      check(spec.kind === 'copyChildren', 'ADAPTER_REFUSED');
      const path = family === 'v1' ? `/content/${spec.pageId}/child/page` : client.v2Url(`/pages/${spec.pageId}/children`);
      const params = { limit: 100 };
      if (family === 'v1') {
        check(Number.isSafeInteger(spec.start) && spec.start >= 0, 'ADAPTER_REFUSED'); params.start = spec.start;
      } else {
        params.sort = 'child-position';
        if (spec.cursor !== undefined) {
          check(typeof spec.cursor === 'string' && spec.cursor.length > 0 && Buffer.byteLength(spec.cursor) <= 2048, 'ADAPTER_REFUSED');
          params.cursor = spec.cursor;
        }
      }
      const collectionUrl = family === 'v1' ? `${client.baseURL}${path}` : path;
      return wrap(await request('get', path, params, { deadline, ...(family === 'v2' ? { readBase: copyV2Base() } : {}) }), family, collectionUrl);
    } catch (error) {
      throw fail(['ABORTED', 'DEADLINE', 'PLAN_EXPIRED', 'CLOCK_ROLLBACK', 'UNSUPPORTED_COPY_SCOPE', 'ADAPTER_REFUSED'].includes(error?.code) ? error.code : 'COPY_READ_FAILED');
    }
  }

  function read(spec, { deadline } = {}) {
    if (['copyRoot', 'copyPage', 'copyChildren', 'copySpace', 'copyAncestors'].includes(spec.kind)) return readCopy(spec, deadline);
    const trashClient = {
      baseURL: client.baseURL,
      isCloud: cloud,
      usesV2PageApi: () => client.usesV2PageApi(),
      client: { get(path, options) {
        check(READ_PATH.test(path), 'ADAPTER_REFUSED');
        return request('get', path, options?.params, { deadline, timeout: Math.min(options?.timeout ?? 5000, 5000), headers: options?.headers });
      } },
    };
    const pin = config.batchTrashDataCenter;
    if (spec.kind === 'inspectTrash') return inspectTrashTarget(trashClient, spec.pageId, pin).then(clean);
    check(spec.kind === 'trashStatus', 'ADAPTER_REFUSED');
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
  function bindMutation(permit, { pageId, deadline }) {
    encodeFrame(permit);
    check(permit.kind === 'permit' && permit.itemKey === pageId && same(permit.binding, { pageId })
      && Number.isFinite(deadline) && !permits.has(permit.seq) && !pages.has(pageId), 'ADAPTER_REFUSED');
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
          check(!cloud() && !client.usesV2PageApi(), 'ADAPTER_REFUSED');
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
  function bindCopy(permit, { item, scope, parentId, storage, deadline }) {
    encodeFrame(permit);
    check(role === 'apply' && permit.kind === 'permit' && isPageId(item?.id) && item.itemKey === item.id && permit.itemKey === item.itemKey
      && item.type === 'page' && item.status === 'current' && isPageId(parentId) && same(permit.binding, { parentId })
      && Number.isFinite(deadline) && !permits.has(permit.seq) && !pages.has(item.id), 'ADAPTER_REFUSED');
    check(same(scopeFor(scope.family, scope.deploymentKey, scope.spaces), scope) && scope.deploymentKey === base.origin
      && scope.spaces.length === 1 && scope.spaces[0].key === item.spaceKey, 'ADAPTER_REFUSED');
    clean(item); clean(scope);
    check(typeof item.newTitle === 'string' && item.newTitle.length > 0 && Buffer.byteLength(item.newTitle) <= 1024
      && Buffer.from(item.newTitle).toString('utf8') === item.newTitle && typeof storage === 'string', 'ADAPTER_REFUSED');
    const bytes = Buffer.from(storage, 'utf8');
    check(bytes.toString('utf8') === storage && bytes.length <= Math.min(policy.limits.maxBodyBytes, 4 * 1024 * 1024)
      && createHash('sha256').update(bytes).digest('hex') === item.storageSha256, 'ADAPTER_REFUSED');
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
  return Object.freeze({ scopeFor, read, guardCopyDraft: draft => clean(draft), guardPurgeHistory: history => clean(history),
    ...(role === 'apply' ? { bindMutation, bindCopy, bindPurge } : {}) });
}

module.exports = { openConnection, startWindow };
