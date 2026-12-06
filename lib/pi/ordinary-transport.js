const https = require('node:https');
const tls = require('node:tls');
const { validateHeaderValue } = require('node:http');
const { isIP } = require('node:net');
const { debuglog } = require('node:util');
const { parseWire } = require('./wire-json');
const { DEFAULT_LIMITS } = require('./write-authorization');
const { validPropertyKey, propertyValueJson, propertyEffect, verifyPropertyNumberSpellings, PROPERTY_BYTES } = require('./ordinary-property');

const METADATA_EXPAND = 'space,version';
const PROOF_EXPAND = 'body.storage,space,version';
const TREE_STORAGE_EXPAND = 'ancestors,body.storage,space,version';
const ANCESTRY_EXPAND = 'space,version,ancestors';
const FOOTER_PROOF_EXPAND = 'ancestors,body.storage,container,version';
const COMMENT_DELETE_EXPAND = 'ancestors,container,version';
const PROPERTY_PROOF_EXPAND = 'content,version';
const PAGE_ID = /^[1-9][0-9]{0,31}$/;
const SPACE_KEY = /^[A-Za-z0-9_~.@-]{1,64}$/;
const validSpaceKey = key => typeof key === 'string' && SPACE_KEY.test(key) && key !== '.' && key !== '..';
const METADATA_BYTES = 64 * 1024;
// One storage body bounded by the existing write limit, worst-case six-byte
// JSON escapes per input byte, and a small envelope. Never decompress.
const EFFECT_BYTES = 6 * DEFAULT_LIMITS.maxBodyBytes + METADATA_BYTES;
const DEADLINE_MS = 30_000;
const LEAF_CHILD_LIMIT = 20;
const PROPERTY_COLLECTION_LIMIT = 20;
const COMMENT_REPLIES_LIMIT = 20;
const childrenRoute = path => ({ path: `${path}/child/page`, params: { limit: LEAF_CHILD_LIMIT } });
// Scoped deletion and title-update evidence accepts only modeled,
// non-authentication headers. A principal name, login reason, or challenge
// is unmodeled even on HTTP 200 and regardless of the value it carries.
const SCOPED_EVIDENCE_HEADERS = new Set([
  'content-type', 'content-encoding', 'transfer-encoding', 'content-length',
  'date', 'server', 'connection', 'keep-alive', 'cache-control', 'pragma', 'expires', 'age', 'vary', 'etag', 'last-modified',
  'strict-transport-security', 'x-content-type-options', 'x-frame-options', 'x-xss-protection', 'content-security-policy',
  'x-arequestid',
]);
// Preserve the already-reviewed leaf read behavior of trash and move.
const LEAF_EVIDENCE_HEADERS = new Set([
  ...SCOPED_EVIDENCE_HEADERS, 'set-cookie', 'x-asen', 'x-ausername', 'x-seraph-loginreason',
]);
const sensitiveDebug = ['http', 'https', 'tls', 'net', 'stream'].map(name => debuglog(name));
const UNSUPPORTED_STARTUP_OPTION = /--(?:tls[-_]keylog|(?:experimental[-_])?(?:default[-_])?config[-_]file)/;
const fail = code => Object.assign(new Error(code), { code });
const invalid = () => { throw fail('WIRE_FAILED'); };

// Both the guard and the terminal independently derive the same fixed route.
// None of the Axios URL, query serialization or method options reach Node.
function ordinaryRoute({ method, pageId, spaceKey, commentPageId, propertyPageId, propertyKey, trashPageId, trashPhase,
  movePageId, movePhase, propertyDeletePageId, propertyDeleteKey, propertyDeletePhase,
  commentDeletePageId, commentDeleteId, commentDeletePhase }) {
  if (commentDeletePageId !== undefined || commentDeleteId !== undefined || commentDeletePhase !== undefined) {
    if ([pageId, spaceKey, commentPageId, propertyPageId, propertyKey, trashPageId, trashPhase, movePageId, movePhase,
      propertyDeletePageId, propertyDeleteKey, propertyDeletePhase].some(value => value !== undefined)
      || typeof commentDeletePageId !== 'string' || !PAGE_ID.test(commentDeletePageId)
      || typeof commentDeleteId !== 'string' || !PAGE_ID.test(commentDeleteId) || commentDeleteId === commentDeletePageId) invalid();
    const path = `/content/${commentDeleteId}`;
    if (method === 'GET') {
      if (commentDeletePhase === 'owner') return { path: `/content/${commentDeletePageId}`, params: { status: 'current', expand: METADATA_EXPAND } };
      if (commentDeletePhase === 'target') return { path, params: { status: 'current', expand: COMMENT_DELETE_EXPAND } };
      if (commentDeletePhase === 'replies') return { path: `${path}/child/comment`, params: { start: 0, limit: COMMENT_REPLIES_LIMIT } };
      if (commentDeletePhase === 'tombstone') return { path, params: { status: 'any', expand: COMMENT_DELETE_EXPAND } };
    }
    if (method === 'DELETE' && commentDeletePhase === 'dispatch') return { path, params: { status: 'current' } };
    invalid();
  }
  if (propertyDeletePageId !== undefined || propertyDeleteKey !== undefined || propertyDeletePhase !== undefined) {
    if ([pageId, spaceKey, commentPageId, propertyPageId, propertyKey, trashPageId, trashPhase, movePageId, movePhase]
      .some(value => value !== undefined) || typeof propertyDeletePageId !== 'string' || !PAGE_ID.test(propertyDeletePageId)) invalid();
    const path = `/content/${propertyDeletePageId}`;
    const collection = `${path}/property`;
    if (method === 'GET' && propertyDeleteKey === undefined) {
      if (propertyDeletePhase === 'owner') return { path, params: { status: 'current', expand: METADATA_EXPAND } };
      if (propertyDeletePhase === 'collection') {
        return { path: collection, params: { start: 0, limit: PROPERTY_COLLECTION_LIMIT, expand: PROPERTY_PROOF_EXPAND } };
      }
    }
    if (validPropertyKey(propertyDeleteKey)) {
      const keyed = `${collection}/${propertyDeleteKey}`;
      if (method === 'GET' && propertyDeletePhase === 'keyed') return { path: keyed, expand: PROPERTY_PROOF_EXPAND };
      if (method === 'DELETE' && propertyDeletePhase === 'dispatch') return { path: keyed };
    }
    invalid();
  }
  if (movePageId !== undefined || movePhase !== undefined) {
    if ([pageId, spaceKey, commentPageId, propertyPageId, propertyKey, trashPageId, trashPhase].some(value => value !== undefined)
      || typeof movePageId !== 'string' || !PAGE_ID.test(movePageId)) invalid();
    const path = `/content/${movePageId}`;
    if (method === 'PUT' && movePhase === 'dispatch') return { path, params: { expand: TREE_STORAGE_EXPAND } };
    if (method === 'GET') {
      if (movePhase === 'scope') return { path, params: { status: 'current', expand: METADATA_EXPAND } };
      if (movePhase === 'hierarchy') return { path, params: { status: 'current', expand: ANCESTRY_EXPAND } };
      if (movePhase === 'children') return childrenRoute(path);
      if (movePhase === 'storage') return { path, params: { status: 'current', expand: TREE_STORAGE_EXPAND } };
    }
    invalid();
  }
  if (trashPageId !== undefined || trashPhase !== undefined) {
    if (pageId !== undefined || spaceKey !== undefined || commentPageId !== undefined || propertyPageId !== undefined
      || propertyKey !== undefined || typeof trashPageId !== 'string' || !PAGE_ID.test(trashPageId)) invalid();
    const path = `/content/${trashPageId}`;
    if (method === 'DELETE' && trashPhase === 'dispatch') return { path, params: { status: 'current' } };
    if (method === 'GET') {
      if (trashPhase === 'metadata') return { path, params: { status: 'current', expand: ANCESTRY_EXPAND } };
      if (trashPhase === 'children') return childrenRoute(path);
      if (trashPhase === 'status') return { path, params: { status: 'any', expand: 'space' } };
    }
    invalid();
  }
  if (propertyPageId !== undefined || propertyKey !== undefined) {
    if (pageId !== undefined || spaceKey !== undefined || commentPageId !== undefined
      || typeof propertyPageId !== 'string' || !PAGE_ID.test(propertyPageId)) invalid();
    const ownerPath = `/content/${propertyPageId}`;
    if (method === 'GET' && propertyKey === undefined) return { path: ownerPath, expand: METADATA_EXPAND };
    if ((method === 'GET' || method === 'PUT') && validPropertyKey(propertyKey)) {
      return { path: `${ownerPath}/property/${propertyKey}`, expand: PROPERTY_PROOF_EXPAND };
    }
    invalid();
  }
  if (commentPageId !== undefined) {
    if (pageId !== undefined || spaceKey !== undefined || typeof commentPageId !== 'string' || !PAGE_ID.test(commentPageId)) invalid();
    if (method === 'GET') return { path: `/content/${commentPageId}`, expand: METADATA_EXPAND };
    if (method === 'POST') return { path: '/content', expand: FOOTER_PROOF_EXPAND };
    invalid();
  }
  if (method === 'POST' && pageId === undefined && spaceKey === undefined) {
    return { path: '/content', expand: TREE_STORAGE_EXPAND };
  }
  if (method === 'GET' && pageId === undefined && validSpaceKey(spaceKey)) {
    return { path: `/space/${encodeURIComponent(spaceKey)}` };
  }
  if ((method === 'GET' || method === 'PUT') && spaceKey === undefined
      && typeof pageId === 'string' && PAGE_ID.test(pageId)) {
    return { path: `/content/${pageId}`, expand: method === 'GET' ? METADATA_EXPAND : PROOF_EXPAND };
  }
  invalid();
}

function ordinaryTarget({ path, expand, params }) {
  if (params) return `${path}?${Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&')}`;
  return path + (expand === undefined ? '' : `?expand=${encodeURIComponent(expand)}`);
}

function matchesPinnedDataCenter({ trashPin, baseURL }) {
  if (trashPin?.version !== '7.13.8' || trashPin.apiBaseUrl !== baseURL || !URL.canParse(baseURL)) return false;
  const base = new URL(baseURL);
  const host = base.hostname.replace(/\.$/, '');
  return base.protocol === 'https:' && base.href === baseURL && !base.username && !base.password && !base.search && !base.hash
    && host !== 'api.atlassian.com' && !/(^|\.)atlassian\.net$/.test(host);
}

function footerCommentEffect(pageId, content) {
  return { type: 'comment', container: { id: pageId, type: 'page' },
    body: { storage: { value: content, representation: 'storage' } }, extensions: { location: 'footer' } };
}

function leafMoveEffect(pageId, newParentId, title, spaceKey, version, storage) {
  return { id: pageId, type: 'page', title, space: { key: spaceKey },
    body: { storage: { value: storage, representation: 'storage' } },
    version: { number: version + 1 }, ancestors: [{ id: newParentId }] };
}

const validStorage = storage => typeof storage === 'string' && !/[\uD800-\uDFFF]/u.test(storage);
const validRenameTitle = title => validStorage(title) && title.length > 0 && title.length <= 1024 && title === title.trim()
  && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title);

function renameUpdateEffect(pageId, title, spaceKey, version, storage) {
  return { id: pageId, type: 'page', title, space: { key: spaceKey },
    body: { storage: { value: storage, representation: 'storage' } }, version: { number: version + 1 } };
}

function project({ baseURL, pageId, spaceKey, commentPageId, propertyPageId, propertyKey, priorVersion,
  trashPageId, trashPhase, trashPin, movePageId, movePhase, moveParentId, moveBodyLimit,
  propertyDeletePageId, propertyDeleteKey, propertyDeletePhase, commentDeletePageId, commentDeleteId, commentDeletePhase,
  titleUpdate, deadlineMonoMs, method, body, authorization, cookie, signal }) {
  // Key logging can come from a Node startup file too: refuse either config
  // mode without opening any file. Scan NODE_OPTIONS conservatively across
  // double quotes/escapes rather than interpreting any option values.
  const nodeOptions = (process.env.NODE_OPTIONS ?? '').replace(/["\\]/g, '');
  if (sensitiveDebug.some(debug => debug.enabled) || UNSUPPORTED_STARTUP_OPTION.test(nodeOptions)
      || process.execArgv.some(arg => UNSUPPORTED_STARTUP_OPTION.test(arg))) invalid();
  const base = new URL(baseURL);
  const hostname = base.hostname.replace(/^\[|\]$/g, '');
  if (base.protocol !== 'https:' || !hostname || base.port === '0'
      || base.username || base.password || base.search || base.hash
      || base.href !== baseURL || !/^\/(?:[A-Za-z0-9_.~-]+\/)*rest\/api$/.test(base.pathname)) invalid();
  const target = ordinaryTarget(ordinaryRoute({ method, pageId, spaceKey, commentPageId, propertyPageId, propertyKey,
    trashPageId, trashPhase, movePageId, movePhase, propertyDeletePageId, propertyDeleteKey, propertyDeletePhase,
    commentDeletePageId, commentDeleteId, commentDeletePhase }));
  const deleting = method === 'DELETE';
  const writing = method === 'PUT' || method === 'POST';
  const propertyEvidence = propertyKey !== undefined || propertyDeletePhase === 'keyed' || propertyDeletePhase === 'collection';
  const moveStorage = movePhase === 'storage' || movePhase === 'dispatch';
  const scopedDeletePhase = propertyDeletePhase ?? commentDeletePhase;
  const pinnedPhase = trashPhase ?? movePhase ?? scopedDeletePhase;
  if (pinnedPhase !== undefined && !matchesPinnedDataCenter({ baseURL, trashPin })) invalid();
  if (titleUpdate !== undefined && (titleUpdate !== true || typeof pageId !== 'string' || !PAGE_ID.test(pageId)
    || !['GET', 'PUT'].includes(method) || pinnedPhase !== undefined)) invalid();
  const titleMutation = titleUpdate === true && method === 'PUT';
  const strictEvidence = pinnedPhase !== undefined || titleUpdate === true;
  if ((titleUpdate === true || movePhase !== undefined || scopedDeletePhase !== undefined || trashPhase === 'status'
    || deleting || deadlineMonoMs !== undefined) && (!strictEvidence || !Number.isFinite(deadlineMonoMs))) invalid();
  if (moveStorage ? !Number.isSafeInteger(moveBodyLimit) || moveBodyLimit < 1 || moveBodyLimit > DEFAULT_LIMITS.maxBodyBytes
    : moveBodyLimit !== undefined) invalid();
  if (!(writing && (propertyEvidence || movePhase === 'dispatch' || titleMutation)) && priorVersion !== undefined) invalid();
  if (movePhase !== 'dispatch' && moveParentId !== undefined) invalid();
  const limit = moveStorage ? 6 * moveBodyLimit + METADATA_BYTES
    : propertyEvidence ? PROPERTY_BYTES + METADATA_BYTES : writing ? EFFECT_BYTES : METADATA_BYTES;
  if (writing ? typeof body !== 'string' || !body.length || Buffer.byteLength(body) > limit : body !== undefined) invalid();
  const bytes = writing ? Buffer.from(body, 'utf8') : undefined;
  if (propertyEvidence && writing) {
    // This is not an upsert or an arbitrary keyed request. Only the exact
    // code-owned key and next-version envelope of an existing property enters.
    if (!Number.isSafeInteger(priorVersion) || priorVersion < 1 || priorVersion >= Number.MAX_SAFE_INTEGER) invalid();
    const decoded = parseWire(bytes);
    if (!Object.hasOwn(decoded, 'value') || body !== propertyEffect(propertyKey, propertyValueJson(decoded.value), priorVersion)) invalid();
  }
  if (movePhase === 'dispatch') {
    const move = parseWire(bytes);
    const storage = move.body?.storage?.value;
    if (typeof moveParentId !== 'string' || !PAGE_ID.test(moveParentId) || moveParentId === movePageId
      || !Number.isSafeInteger(priorVersion) || priorVersion < 1 || priorVersion >= Number.MAX_SAFE_INTEGER
      || typeof move.title !== 'string' || !move.title.trim() || move.title.length > 1024 || !validStorage(move.title)
      || !validSpaceKey(move.space?.key) || !validStorage(storage) || Buffer.byteLength(storage) > moveBodyLimit
      || body !== JSON.stringify(leafMoveEffect(movePageId, moveParentId, move.title, move.space.key, priorVersion, storage))) invalid();
  }
  if (titleMutation) {
    const update = parseWire(bytes);
    const storage = update.body?.storage?.value;
    // The same content route as body-only update, with an independently
    // checked next-version envelope and no parent/space-change selector.
    if (!Number.isSafeInteger(priorVersion) || priorVersion < 1 || priorVersion >= Number.MAX_SAFE_INTEGER
      || !validRenameTitle(update.title) || !validSpaceKey(update.space?.key) || !validStorage(storage) || !storage.trim()
      || Buffer.byteLength(storage) > DEFAULT_LIMITS.maxBodyBytes
      || body !== JSON.stringify(renameUpdateEffect(pageId, update.title, update.space.key, priorVersion, storage))) invalid();
  }
  if (commentPageId !== undefined && writing) {
    // This POST shares /content with page create, not its effect. Reject any
    // alternate container, reply, anchor or noncanonical serialization here
    // as well as at the guard comparing the reviewed bytes.
    const content = parseWire(bytes).body?.storage?.value;
    if (typeof content !== 'string' || !content.trim() || /[\uD800-\uDFFF]/u.test(content)
      || Buffer.byteLength(content) > DEFAULT_LIMITS.maxBodyBytes || body !== JSON.stringify(footerCommentEffect(commentPageId, content))) invalid();
  }
  const headers = {
    Host: base.host, Connection: 'close', Accept: 'application/json',
    'Accept-Encoding': 'identity', 'Content-Type': 'application/json',
    ...(!writing && !deleting && (commentPageId !== undefined || propertyPageId !== undefined || strictEvidence)
      ? { 'Cache-Control': 'no-cache' } : {}),
  };
  for (const [name, value] of [['Authorization', authorization], ['Cookie', cookie]]) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value) invalid();
    validateHeaderValue(name, value);
    headers[name] = value;
  }
  if (authorization === undefined && cookie === undefined) invalid();
  if (bytes) headers['Content-Length'] = String(bytes.length);

  // Don't use the global Agent (including --use-env-proxy/default trust
  // customizations). One request per new agent, no reuse, no session cache,
  // no proxy, and explicit bundled trust and normal hostname verification.
  const agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0, maxSockets: 1, maxTotalSockets: 1,
    ca: tls.rootCertificates, rejectUnauthorized: true, checkServerIdentity: tls.checkServerIdentity,
    minVersion: 'TLSv1.2', enableTrace: false });
  const evidenceHeaders = titleUpdate === true || (scopedDeletePhase !== undefined && method === 'GET') ? SCOPED_EVIDENCE_HEADERS
    : pinnedPhase === 'children' ? LEAF_EVIDENCE_HEADERS : undefined;
  return { bytes, limit, propertyEvidence, strictEvidence, deadlineMonoMs, evidenceHeaders, options: {
    protocol: 'https:', hostname, port: base.port ? Number(base.port) : 443,
    servername: isIP(hostname) ? '' : hostname,
    path: base.pathname + target,
    method, headers, signal, agent, insecureHTTPParser: false, maxHeaderSize: 16 * 1024,
  } };
}

function responseLength(response, limit, method, strictEvidence, evidenceHeaders) {
  const emptyDelete = method === 'DELETE' && response.statusCode === 204;
  if (response.statusCode !== 200 && !(method === 'POST' && response.statusCode === 201) && !emptyDelete) invalid();
  // The normalized headers can discard or join duplicates. Decide from the
  // parser's raw header pairs; only content-length or plain chunk framing.
  const fields = new Map();
  const checked = new Set(['content-type', 'content-encoding', 'transfer-encoding', 'content-length']);
  const { rawHeaders } = response;
  if (strictEvidence && (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0)) invalid();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (strictEvidence && (typeof rawHeaders[i] !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(rawHeaders[i])
      || typeof rawHeaders[i + 1] !== 'string' || !/^[\t -~\u0080-\u00ff]*$/.test(rawHeaders[i + 1]))) invalid();
    const name = rawHeaders[i].toLowerCase();
    if (name === 'content-range' || name === 'trailer' || (strictEvidence && name === 'range')
      || (evidenceHeaders && !evidenceHeaders.has(name))) invalid();
    if (!checked.has(name)) continue;
    if (fields.has(name)) invalid();
    // Only HTTP SP/HTAB at the edges is OWS. The nonempty interior must
    // be printable ASCII before any case folding or evidence checks.
    const value = /^[ \t]*([!-~](?:[ -~]*[!-~])?)[ \t]*$/.exec(rawHeaders[i + 1])?.[1];
    if (value === undefined) invalid();
    fields.set(name, value.toLowerCase());
  }
  const type = fields.get('content-type');
  const encoding = fields.get('content-encoding');
  const transfer = fields.get('transfer-encoding');
  const length = fields.get('content-length');
  if ((method !== 'DELETE' && !/^application\/json(?: *; *charset *= *(?:utf-8|"utf-8"))?$/.test(type))
      || (encoding !== undefined && encoding !== 'identity')
      || (transfer !== undefined && (transfer !== 'chunked' || length !== undefined))
      || (length !== undefined && (!/^(?:0|[1-9]\d*)$/.test(length) || Number(length) > limit))) invalid();
  if (emptyDelete) {
    if (transfer !== undefined || (length !== undefined && length !== '0')) invalid();
    return 0;
  }
  if (strictEvidence && method !== 'DELETE' && transfer === undefined && length === undefined) invalid();
  return length === undefined ? undefined : Number(length);
}

// Private terminal for the guarded inline DC v1 ordinary routes. Input comes
// from the binding and the checked effect, not an Axios config or tool args.
function requestOrdinaryHttps(projection, admit) {
  let wire;
  try { wire = project(projection); } catch { throw fail('ADAPTER_REFUSED'); }
  const { bytes, limit, propertyEvidence, strictEvidence, deadlineMonoMs, evidenceHeaders, options } = wire;
  const { agent, signal } = options;
  return new Promise((resolve, reject) => {
    let req;
    let res;
    let timer;
    let deadline;
    let settled = false;
    const live = () => !signal?.aborted && performance.now() < deadline;
    function finish(data) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', rejectWire);
      if (data === undefined) {
        res?.destroy();
        req?.destroy();
      }
      agent.destroy();
      if (data === undefined) reject(fail('WIRE_FAILED'));
      else resolve({ status: res.statusCode, data });
    }
    function rejectWire() { finish(); }
    function receive(response) {
      res = response;
      res.on('error', rejectWire);
      if (settled) { res.destroy(); return; }
      res.once('aborted', rejectWire);
      res.once('close', rejectWire);
      let expected;
      try { expected = responseLength(res, limit, options.method, strictEvidence, evidenceHeaders); } catch { rejectWire(); return; }
      if (!live()) { rejectWire(); return; }
      const cap = expected ?? limit;
      // Grow one byte buffer, not an unbounded list of tiny chunk objects.
      let buffer = Buffer.alloc(0);
      let used = 0;
      res.on('data', chunk => {
        if (settled) return;
        if (!live() || !Buffer.isBuffer(chunk) || chunk.length > cap - used) { rejectWire(); return; }
        const total = used + chunk.length;
        if (total > buffer.length) {
          const next = Buffer.allocUnsafe(Math.min(cap, Math.max(total, buffer.length * 2, 4096)));
          buffer.copy(next, 0, 0, used);
          buffer = next;
        }
        chunk.copy(buffer, used);
        used = total;
      });
      res.once('end', () => {
        if (settled) return;
        if (!live() || !res.complete || res.rawTrailers.length || (expected !== undefined && expected !== used)) {
          rejectWire();
          return;
        }
        // A DELETE acknowledgment is diagnostic only. No response body on
        // this path, including an empty 200/204, can prove a deleted effect.
        if (options.method === 'DELETE') { finish({}); return; }
        try {
          const evidence = buffer.subarray(0, used);
          const data = parseWire(evidence);
          if (propertyEvidence) verifyPropertyNumberSpellings(evidence);
          if (!live()) { rejectWire(); return; }
          finish(data);
        } catch { rejectWire(); }
      });
    }

    if (signal?.aborted) { rejectWire(); return; }
    if (deadlineMonoMs !== undefined && performance.now() >= deadlineMonoMs) { agent.destroy(); reject(fail('DEADLINE')); return; }
    // No await, retry, or asynchronous pre-admission queue. Re-observe the
    // approval's binding in admit() after preparation, immediately before entry.
    // A throw from this trusted guard is a pre-admission denial, not a wire error.
    try { admit(); } catch (error) { agent.destroy(); reject(error); return; }
    try {
      deadline = Math.min(performance.now() + DEADLINE_MS, deadlineMonoMs ?? Infinity);
      req = https.request(options, receive);
      // Keep Node's byte cap, but don't silently lose late critical headers
      // to its separate header-pair truncation limit.
      req.maxHeadersCount = 0;
      req.on('error', rejectWire);
      req.once('close', rejectWire);
      req.once('upgrade', (_response, socket) => { socket.destroy(); rejectWire(); });
      signal?.addEventListener('abort', rejectWire, { once: true });
      if (!live()) { rejectWire(); return; }
      timer = setTimeout(rejectWire, Math.ceil(deadline - performance.now()));
      req.end(bytes);
    } catch { rejectWire(); }
  });
}

module.exports = { requestOrdinaryHttps, ordinaryRoute, ordinaryTarget, footerCommentEffect, leafMoveEffect, renameUpdateEffect,
  validStorage, validRenameTitle, validSpaceKey, PAGE_ID, METADATA_EXPAND, PROOF_EXPAND, matchesPinnedDataCenter };
