const { createHash } = require('node:crypto');
const { isDeepStrictEqual, types: { isProxy } } = require('node:util');
const { bindPiPermissionClient } = require('./permission-runtime');
const { getPiAction } = require('./operation-policy');
const { requestOrdinaryHttps, ordinaryRoute, ordinaryTarget, footerCommentEffect, leafMoveEffect, renameUpdateEffect,
  validStorage, validRenameTitle, validSpaceKey, PAGE_ID, matchesPinnedDataCenter } = require('./ordinary-transport');
const { confirmWrite, DEFAULT_LIMITS, readWriteConfig, validateAndNormalizePayload } = require('./write-authorization');
const { record, validPropertyKey, propertyValueJson, propertyEffect, PROPERTY_BYTES } = require('./ordinary-property');

const UPDATE = 'confluence_update';
const CREATE = 'confluence_create';
const CHILD = 'confluence_create_child';
const COMMENT = 'confluence_comment_create';
const DELETE_COMMENT = 'confluence_comment_delete';
const PROPERTY = 'confluence_property_set';
const DELETE_PROPERTY = 'confluence_property_delete';
const TRASH = 'confluence_delete';
const MOVE = 'confluence_move';
const INPUT_FIELDS = new Map([
  [UPDATE, new Set(['pageId', 'content', 'format'])],
  [CREATE, new Set(['spaceKey', 'title', 'content', 'format', 'type'])],
  [CHILD, new Set(['parentId', 'title', 'content', 'format', 'type'])],
  [COMMENT, new Set(['pageId', 'content'])],
  [DELETE_COMMENT, new Set(['pageId', 'commentId'])],
  [PROPERTY, new Set(['pageId', 'key', 'value'])],
  [DELETE_PROPERTY, new Set(['pageId', 'key'])],
  [TRASH, new Set(['pageId'])],
  [MOVE, new Set(['pageId', 'newParentId'])],
]);
const TITLE_UPDATE_FIELDS = new Set([...INPUT_FIELDS.get(UPDATE), 'title']);
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;
const REASONS = new Set([
  'NO_UI', 'CANCELLED', 'CONFIRMATION_BUSY', 'WRITE_BUSY', 'INVALID_INPUT', 'INVALID_LIMITS',
  'PAYLOAD_TOO_LARGE', 'INPUT_CHANGED', 'NOT_ALLOWED', 'STALE_GENERATION', 'CONNECTION_CHANGED',
  'UNSUPPORTED_CONNECTION', 'TARGET_CHANGED', 'ADAPTER_REFUSED', 'PREFLIGHT_FAILED', 'AUTH_MATERIAL_REFUSED', 'CONFIRMATION_MISMATCH',
]);
const activeWrites = new WeakSet();
const UPDATED = Object.freeze({ status: 'updated' });
const UNKNOWN = Object.freeze({ status: 'unknown', code: 'WRITE_UNVERIFIED' });
const denied = code => Object.freeze({ status: 'not_dispatched', code });
const fail = code => Object.assign(new Error(code), { code });
const requireThat = (condition, code) => { if (!condition) throw fail(code); };
const validPageId = id => typeof id === 'string' && PAGE_ID.test(id);
const validTitle = title => typeof title === 'string' && title.length <= 1024 && title.trim()
  && !UNPAIRED_SURROGATE.test(title);

// The title is already bounded. Keep it visibly quoted; escape controls,
// invisible formatting and line separators that JSON.stringify can leave raw.
const quoteOwnerTitle = title => JSON.stringify(title).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
  char.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));

function inputSnapshot(operation, raw, renaming = false) {
  requireThat(raw && !isProxy(raw) && [Object.prototype, null].includes(Object.getPrototypeOf(raw)), 'INVALID_INPUT');
  const fields = Object.getOwnPropertyDescriptors(raw);
  const allowed = renaming ? TITLE_UPDATE_FIELDS : INPUT_FIELDS.get(operation);
  requireThat(Reflect.ownKeys(fields).every(key => allowed.has(key) && fields[key].enumerable
    && Object.hasOwn(fields[key], 'value')), 'INVALID_INPUT');
  if (operation === MOVE) {
    const pageId = fields.pageId?.value;
    const newParentId = fields.newParentId?.value;
    requireThat(validPageId(pageId) && validPageId(newParentId) && pageId !== newParentId, 'INVALID_INPUT');
    const { limits, limitsValid } = readWriteConfig(process.env);
    requireThat(limitsValid, 'INVALID_LIMITS');
    return Object.freeze({ pageId, newParentId, bodyLimit: Math.min(limits.maxBodyBytes, DEFAULT_LIMITS.maxBodyBytes) });
  }
  if (operation === TRASH) {
    const pageId = fields.pageId?.value;
    requireThat(validPageId(pageId), 'INVALID_INPUT');
    return Object.freeze({ pageId });
  }
  if (operation === DELETE_COMMENT) {
    const pageId = fields.pageId?.value;
    const commentId = fields.commentId?.value;
    requireThat(validPageId(pageId) && validPageId(commentId) && commentId !== pageId, 'INVALID_INPUT');
    return Object.freeze({ pageId, commentId });
  }
  if (operation === DELETE_PROPERTY) {
    const pageId = fields.pageId?.value;
    const key = fields.key?.value;
    requireThat(validPageId(pageId) && validPropertyKey(key), 'INVALID_INPUT');
    const { limits, limitsValid } = readWriteConfig(process.env);
    requireThat(limitsValid, 'INVALID_LIMITS');
    return Object.freeze({ pageId, key, valueLimit: Math.min(limits.maxPropertyBytes, PROPERTY_BYTES) });
  }
  if (operation === PROPERTY) {
    const pageId = fields.pageId?.value;
    const key = fields.key?.value;
    requireThat(validPageId(pageId) && validPropertyKey(key) && Object.hasOwn(fields, 'value'), 'INVALID_INPUT');
    const { limits, limitsValid } = readWriteConfig(process.env);
    requireThat(limitsValid, 'INVALID_LIMITS');
    const valueJson = propertyValueJson(fields.value.value, Math.min(limits.maxPropertyBytes, PROPERTY_BYTES));
    return Object.freeze({ pageId, key, valueJson, propertyBytes: Buffer.byteLength(valueJson) });
  }
  const content = fields.content?.value;
  requireThat(typeof content === 'string' && content.trim() && !UNPAIRED_SURROGATE.test(content)
    && (!Object.hasOwn(fields, 'format') || fields.format.value === 'storage'), 'INVALID_INPUT');
  let target;
  if (operation === UPDATE || operation === COMMENT) {
    const pageId = fields.pageId?.value;
    requireThat(validPageId(pageId), 'INVALID_INPUT');
    const title = fields.title?.value;
    if (renaming) requireThat(validRenameTitle(title), 'INVALID_INPUT');
    target = renaming ? { pageId, title } : { pageId };
  } else {
    const title = fields.title?.value;
    requireThat(validTitle(title) && title === title.trim() && !/\p{Cc}|\p{Bidi_Control}/u.test(title)
      && (!Object.hasOwn(fields, 'type') || fields.type.value === 'page'), 'INVALID_INPUT');
    if (operation === CHILD) {
      const parentId = fields.parentId?.value;
      requireThat(validPageId(parentId), 'INVALID_INPUT');
      target = { parentId, title, type: 'page' };
    } else {
      const spaceKey = fields.spaceKey?.value;
      requireThat(validSpaceKey(spaceKey), 'INVALID_INPUT');
      target = { spaceKey, title, type: 'page' };
    }
  }
  const { limits, limitsValid } = readWriteConfig(process.env); // Limits only; never consume legacy grants.
  requireThat(limitsValid, 'INVALID_LIMITS');
  return validateAndNormalizePayload(operation, { ...target, content, format: 'storage' }, undefined, {
    ...limits, maxBodyBytes: Math.min(limits.maxBodyBytes, DEFAULT_LIMITS.maxBodyBytes),
  }).input;
}

const spaceIdString = value => Number.isSafeInteger(value) ? String(value) : value;
const matches = (value, key, expected) => !Object.hasOwn(value, key) || value[key] === expected;
const matchesSpaceAliases = (value, { spaceKey, spaceId }) => matches(value, 'spaceKey', spaceKey)
  && (!Object.hasOwn(value, 'spaceId') || spaceIdString(value.spaceId) === spaceId);

function readSpace(data, key) {
  const spaceId = spaceIdString(data?.id);
  requireThat(validSpaceKey(key) && data?.key === key && validPageId(spaceId), 'TARGET_CHANGED');
  return { spaceId, spaceKey: key };
}

function readPage(data, pageId) {
  requireThat(validPageId(pageId) && data?.id === pageId && data.type === 'page' && data.status === 'current'
    && validTitle(data.title) && Number.isSafeInteger(data.version?.number) && data.version.number >= 1, 'TARGET_CHANGED');
  return Object.freeze({ ...readSpace(data.space, data.space?.key), pageId, version: data.version.number, title: data.title });
}

function hasCompatibleSpace(value, owner) {
  return matchesSpaceAliases(value, owner) && (!Object.hasOwn(value, 'space')
    || (record(value.space) && readSpace(value.space, owner.spaceKey).spaceId === owner.spaceId));
}

function readFooterProof(response, owner, content) {
  const data = response?.data;
  const { container, ancestors, extensions } = data ?? {};
  const { pageId } = owner;
  const matchesSpace = value => hasCompatibleSpace(value, owner);
  const noReplyOrAnchor = value => ['parent', 'parentId', 'parentCommentId', 'parentType', 'parentComment',
    'inlineSelection', 'inlineOriginalSelection', 'inlineMarkerRef', 'inlineProperties', 'inlineCommentProperties']
    .every(key => matches(value, key, null));
  // Only direct positive DC v1 evidence. A missing ancestors field does not
  // prove top-level, and a label or resolved location from the request is not
  // proof of the enclosing page or the actual footer.
  requireThat((response?.status === 200 || response?.status === 201)
    && record(data) && validPageId(data.id) && data.id !== pageId && data.type === 'comment' && data.status === 'current'
    && Object.hasOwn(data, 'version') && record(data.version) && Object.hasOwn(data.version, 'number') && data.version.number === 1
    && record(container) && container.id === pageId && container.type === 'page'
    && matches(container, 'status', 'current') && matchesSpace(container) && matchesSpace(data)
    && matches(data, 'pageId', pageId) && matches(data, 'containerId', pageId) && matches(data, 'containerType', 'page')
    && record(extensions) && extensions.location === 'footer' && matches(data, 'location', 'footer')
    && Array.isArray(ancestors) && ancestors.length === 0 && noReplyOrAnchor(data) && noReplyOrAnchor(extensions)
    && data.body?.storage?.representation === 'storage' && data.body.storage.value === content, 'WRITE_UNVERIFIED');
  return data.id;
}

// Corroborating aliases never replace positive canonical page evidence.
function hasConsistentPageOwner(value, owner) {
  return hasCompatibleSpace(value, owner) && matches(value, 'pageId', owner.pageId) && matches(value, 'contentId', owner.pageId)
    && matches(value, 'status', 'current') && matches(value, 'title', owner.title) && matches(value, 'versionNumber', owner.version)
    && (!Object.hasOwn(value, 'version') || (record(value.version) && Object.hasOwn(value.version, 'number')
      && value.version.number === owner.version));
}

function readPropertyEvidence(data, owner, key) {
  const pageId = owner.pageId;
  const container = data?.content;
  const version = data?.version?.number;
  // The request path, _links and a 2xx status alone do not prove ownership.
  requireThat(record(data) && ['key', 'content', 'version', 'value'].every(field => Object.hasOwn(data, field)) && data.key === key
    && record(container) && Object.hasOwn(container, 'id') && Object.hasOwn(container, 'type') && container.id === pageId && container.type === 'page'
    && hasConsistentPageOwner(container, owner) && hasCompatibleSpace(data, owner)
    && matches(data, 'pageId', pageId) && matches(data, 'contentId', pageId)
    && record(data.version) && Object.hasOwn(data.version, 'number') && Number.isSafeInteger(version) && version >= 1
    && matches(data, 'versionNumber', version), 'TARGET_CHANGED');
  const hasId = Object.hasOwn(data, 'id');
  const id = hasId ? spaceIdString(data.id) : undefined;
  requireThat((!hasId || validPageId(id)) && (!Object.hasOwn(data, 'propertyId') || (hasId && spaceIdString(data.propertyId) === id)), 'TARGET_CHANGED');
  let valueJson;
  try { valueJson = propertyValueJson(data.value); } catch { throw fail('TARGET_CHANGED'); }
  return Object.freeze({ id, key, version, valueJson });
}

function requestParams(route) {
  return route.params ?? (route.expand === undefined ? undefined : { expand: route.expand });
}

const TRASHED = Object.freeze({ status: 'trashed' });
const CURRENT = Object.freeze({ status: 'current', code: 'STILL_CURRENT' });
const TRASH_DISPATCH_MS = 30_000;
const VERIFY_WINDOW_MS = 30_000;
const VERIFY_INTERVAL_MS = 3_000;
const MAX_VERIFY_READS = 10;

const TRASH_PARENT_FIELDS = new Set(['parent', 'parentId', 'parentType']);
const TRASH_ANCESTOR_FIELDS = new Set(['id', 'type', 'status', 'title', ...TRASH_PARENT_FIELDS]);

function hasConsistentTrashParent(row, expectedId) {
  const { parent } = row;
  return matches(row, 'parentId', expectedId) && matches(row, 'parentType', expectedId === null ? null : 'page')
    && (!Object.hasOwn(row, 'parent') || (expectedId === null ? parent === null
      : record(parent) && parent.id === expectedId && parent.type === 'page'
        && Object.keys(parent).every(key => key === 'id' || key === 'type')));
}

function readHierarchyPage(response, pageId, maxAncestors = Infinity) {
  requireThat(response?.status === 200 && record(response.data), 'PREFLIGHT_FAILED');
  const data = response.data;
  const page = readPage(data, pageId);
  requireThat(hasConsistentPageOwner(data, page) && Array.isArray(data.ancestors) && data.ancestors.length <= maxAncestors
    && Object.keys(data).every(key => !/^(?:parent|ancestor)/i.test(key) || key === 'ancestors' || TRASH_PARENT_FIELDS.has(key)), 'TARGET_CHANGED');
  // Check each explicit relationship against the preceding node in the
  // root-to-parent list before reducing rows to the canonical ID chain.
  // Larger or recursively expanded ancestor shapes are not modeled here.
  const ancestors = [];
  const seen = new Set([pageId]);
  for (const row of data.ancestors) {
    requireThat(record(row) && validPageId(row.id) && !seen.has(row.id) && row.type === 'page'
      && Object.keys(row).every(key => TRASH_ANCESTOR_FIELDS.has(key)) && matches(row, 'status', 'current')
      && (!Object.hasOwn(row, 'title') || validTitle(row.title))
      && hasConsistentTrashParent(row, ancestors.at(-1) ?? null), 'TARGET_CHANGED');
    seen.add(row.id);
    ancestors.push(row.id);
  }
  const parentId = ancestors.at(-1) ?? null;
  requireThat(hasConsistentTrashParent(data, parentId), 'TARGET_CHANGED');
  return Object.freeze({ ...page, parentId, ancestors: Object.freeze(ancestors) });
}

function hasExactCollectionLinks(links, baseURL, route) {
  if (!record(links)) return false;
  const { origin, pathname } = new URL(baseURL);
  const context = pathname.slice(0, -'/rest/api'.length);
  const selfPaths = [route.params, { start: 0, ...route.params }, { ...route.params, start: 0 }]
    .map(params => pathname + ordinaryTarget({ ...route, params }));
  // Compare only against literal forms derived from the checked base and
  // first-page request. No link parsing, normalizing, or dereferencing.
  return Object.entries(links).every(([key, value]) => {
    if (key === 'context') return value === context;
    if (key === 'base') return value === origin + context;
    if (key === 'self') return selfPaths.some(path => value === path || value === origin + path);
    return false;
  });
}

function requireEmptyChildren(response, baseURL, route) {
  requireThat(response?.status === 200, 'PREFLIGHT_FAILED');
  const data = response.data;
  // Only the bounded DC v1 empty first-page envelope. Do not infer zero
  // children from missing counters or follow any continuation. Raw headers
  // and complete framing are checked separately at the HTTPS terminal.
  requireThat(record(data) && Array.isArray(data.results) && data.results.length === 0
    && Object.is(data.start, 0) && Object.is(data.size, 0) && data.limit === route.params.limit
    && Object.keys(data).every(key => ['start', 'size', 'limit', 'results', '_links', 'total', 'totalSize'].includes(key))
    && (!Object.hasOwn(data, 'total') || Object.is(data.total, 0))
    && (!Object.hasOwn(data, 'totalSize') || Object.is(data.totalSize, 0))
    && (!Object.hasOwn(data, '_links') || hasExactCollectionLinks(data._links, baseURL, route)), 'TARGET_CHANGED');
}

function trashStatus(response, target) {
  const data = response?.data;
  if (response?.status !== 200 || !record(data) || !record(data.space) || data.id !== target.pageId || data.type !== 'page'
    || !matches(data, 'pageId', target.pageId) || !matches(data, 'contentId', target.pageId)
    || !hasCompatibleSpace(data, target)) return undefined;
  if (data.status === 'trashed') return TRASHED;
  if (data.status === 'current') return CURRENT;
}

function waitBeforeTrashRead(ms, signal) {
  if (ms <= 0 || signal?.aborted) return;
  return new Promise(resolve => {
    const timer = setTimeout(done, Math.ceil(ms));
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

// Use the same session write lock, checked client and fixed HTTPS terminal.
// The leaf check is repeated after the DELETE queue but is not a server-side
// precondition: a remote writer can still change the hierarchy before DELETE.
function createOrdinaryTrash({ runtime, adapter }) {
  return async function execute(raw, { ctx, signal } = {}) {
    let entered = false;
    let locked = false;
    let phase = 'preflight';
    let dispatchDeadline;
    let target;
    let result;
    function checkLocal() {
      requireThat(!signal?.aborted, 'CANCELLED');
      requireThat(ctx?.mode === 'tui' && ctx.hasUI === true && typeof ctx.ui?.input === 'function', 'NO_UI');
    }

    try {
      checkLocal();
      requireThat(!activeWrites.has(runtime), 'WRITE_BUSY');
      activeWrites.add(runtime);
      locked = true;
      const input = inputSnapshot(TRASH, raw);
      const { pageId } = input;
      const action = getPiAction(TRASH, input);
      const { generation, status } = runtime.list();
      requireThat(status === 'loaded', 'NOT_ALLOWED');
      const requestFor = (trashPhase, method = 'GET') => Object.freeze({ method, trashPageId: pageId, trashPhase });
      const metadata = requestFor('metadata');
      const children = requestFor('children');
      const deletion = requestFor('dispatch', 'DELETE');
      const statusRead = requestFor('status');
      const metadataRoute = ordinaryRoute(metadata);
      const childrenRoute = ordinaryRoute(children);
      const deleteRoute = ordinaryRoute(deletion);

      function checkScope() {
        assertCurrent();
        checkLocal();
        requireThat(runtime.allows(generation, action, [target.spaceKey]), 'NOT_ALLOWED');
      }
      function checkInput() {
        let current;
        try { current = inputSnapshot(TRASH, raw); } catch { /* Deny a changed request. */ }
        requireThat(isDeepStrictEqual(current, input), 'INPUT_CHANGED');
      }

      const { client, assertCurrent, assertNoBoundAuth } = bindPiPermissionClient(runtime, generation, async (options, binding) => {
        const initial = phase === 'preflight';
        requireThat(initial || phase === 'queued', 'ADAPTER_REFUSED');
        // The approved request just left the client queue. Recheck and DELETE
        // share this absolute budget; individual reads cannot renew it.
        if (!initial) dispatchDeadline = performance.now() + TRASH_DISPATCH_MS;
        phase = 'running';
        checkLocal();
        const route = initial ? metadataRoute : deleteRoute;
        requireThat(options.method === (initial ? 'get' : 'delete') && options.url === route.path
          && options.signal === signal && options.paramsSerializer == null && options.data === undefined
          && isDeepStrictEqual(options.params, route.params) && options.headers.get('Content-Type') === 'application/json', 'ADAPTER_REFUSED');
        requireThat(matchesPinnedDataCenter(binding), 'UNSUPPORTED_CONNECTION');
        if (!initial) checkInput();

        async function send(request, deadlineMonoMs) {
          assertNoBoundAuth(binding.baseURL + ordinaryTarget(ordinaryRoute(request)));
          let admitted = false;
          const response = await adapter(Object.freeze({ ...binding, ...request, signal, deadlineMonoMs }), () => {
            requireThat(phase === 'running' && !admitted, 'ADAPTER_REFUSED');
            if (request === deletion) {
              requireThat(!entered, 'ADAPTER_REFUSED');
              checkInput();
            }
            if (request === metadata) {
              assertCurrent();
              checkLocal();
            } else checkScope();
            // The synchronous binding check may have spent the remaining budget.
            requireThat(deadlineMonoMs === undefined || performance.now() < deadlineMonoMs, 'DEADLINE');
            if (request === deletion) entered = true;
            admitted = true;
          });
          requireThat(admitted, 'ADAPTER_REFUSED');
          return response;
        }

        const fresh = readHierarchyPage(await send(metadata, dispatchDeadline), pageId);
        if (initial) target = fresh;
        else requireThat(isDeepStrictEqual(target, fresh), 'TARGET_CHANGED');
        // Do not even list children without the exact page.delete space grant.
        checkScope();
        requireEmptyChildren(await send(children, dispatchDeadline), binding.baseURL, childrenRoute);
        checkScope();
        if (initial) phase = 'review';
        else {
          try { await send(deletion, dispatchDeadline); } catch (error) { if (!entered) throw error; }
          // DELETE's result is never evidence of trash. Run on the same
          // binding, with a separate monotonic budget after dispatch settles.
          const deadline = performance.now() + VERIFY_WINDOW_MS;
          let last;
          for (let attempt = 0; attempt < MAX_VERIFY_READS; attempt++) {
            const start = performance.now();
            if (start >= deadline) break;
            checkScope();
            try {
              const proof = await send(statusRead, Math.min(deadline, start + VERIFY_INTERVAL_MS));
              last = !signal?.aborted && performance.now() < deadline ? trashStatus(proof, target) : undefined;
            } catch { last = undefined; }
            // The admitted read's exact positive result survives a subsequent
            // reload. A new read still requires the original current binding.
            if (last === TRASHED) { result = TRASHED; break; }
            if (attempt + 1 < MAX_VERIFY_READS) {
              checkScope();
              await waitBeforeTrashRead(Math.min(deadline, start + VERIFY_INTERVAL_MS) - performance.now(), signal);
            }
          }
          if (result !== TRASHED) {
            checkScope();
            result = last ?? UNKNOWN;
          }
          phase = 'verified';
        }
        return { status: 200, headers: {}, config: options, data: {} };
      });

      if (signal !== undefined) client.client.defaults.signal = signal;
      await client.client.get(metadataRoute.path, { params: metadataRoute.params });
      requireThat(phase === 'review', 'ADAPTER_REFUSED');
      checkScope();
      const phrase = `DELETE PAGE ${pageId}`;
      const message = `Approve page.delete for current leaf page ${pageId} in ${target.spaceKey} (version ${target.version}, parent ${target.parentId ?? 'none'})? `
        + `Untrusted page title: ${quoteOwnerTitle(target.title)} Move this page to trash only; no purge. `
        + 'The leaf check and trash request are not atomic.';
      assertNoBoundAuth(target.title, `Confluence destructive confirmation\n${message}\nType exactly: ${phrase}`);
      await confirmWrite({ ctx, signal, message, phrase });
      checkScope();
      checkInput();
      phase = 'queued';
      await client.client.delete(deleteRoute.path, { params: deleteRoute.params });
      requireThat(entered, 'ADAPTER_REFUSED');
      return result === TRASHED ? TRASHED : phase === 'verified' && !signal?.aborted ? result : UNKNOWN;
    } catch (error) {
      if (entered) return result === TRASHED ? TRASHED : UNKNOWN;
      if (signal?.aborted) return denied('CANCELLED');
      if (dispatchDeadline !== undefined && performance.now() >= dispatchDeadline) return denied('DEADLINE');
      let code;
      try { code = error?.code; } catch { /* Never reflect raw diagnostics. */ }
      return denied(REASONS.has(code) ? code : 'PREFLIGHT_FAILED');
    } finally {
      phase = 'closed';
      if (locked) activeWrites.delete(runtime);
    }
  };
}

const MOVED = Object.freeze({ status: 'moved' });
const ORDINARY_REQUEST_WINDOW_MS = 30_000;
const MAX_MOVE_ANCESTORS = 128;
const sameSpace = (a, b) => a.spaceKey === b.spaceKey && a.spaceId === b.spaceId;
const sameMovePage = (a, b) => sameSpace(a, b) && a.pageId === b.pageId && a.title === b.title && a.version === b.version;
const quoteReviewedTitle = title => quoteOwnerTitle(title).replace(/[<>&`*_~#!|()[\]]/g,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

function readMoveScope(response, pageId) {
  requireThat(response?.status === 200 && record(response.data), 'PREFLIGHT_FAILED');
  const data = response.data;
  const page = readPage(data, pageId);
  // The metadata-only endpoint is not a second source of relationship facts.
  // Refuse supplied claims rather than discarding them before the chain check.
  requireThat(hasConsistentPageOwner(data, page) && Object.keys(data).every(key => !/^(?:parent|ancestor)/i.test(key)), 'TARGET_CHANGED');
  return page;
}

function moveStorage(data, bodyLimit) {
  const storage = data?.body?.storage;
  // Only the plain storage value is modeled. A nested content/owner field
  // could contradict the source proven by the surrounding page envelope.
  requireThat(record(data?.body) && record(storage) && Object.keys(storage).every(key => key === 'value' || key === 'representation')
    && storage.representation === 'storage' && validStorage(storage.value), 'TARGET_CHANGED');
  requireThat(Buffer.byteLength(storage.value) <= bodyLimit, 'PAYLOAD_TOO_LARGE');
  return storage.value;
}

function checkMoveTopology(source, destination) {
  requireThat(source.parentId !== destination.pageId && !destination.ancestors.includes(source.pageId)
    && destination.ancestors.length < MAX_MOVE_ANCESTORS, 'TARGET_CHANGED');
  const sourcePath = [...source.ancestors, source.pageId];
  const destinationPath = [...destination.ancestors, destination.pageId];
  let split = 0;
  while (split < sourcePath.length && sourcePath[split] === destinationPath[split]) split++;
  // A common ancestor cannot be reached by different paths in one space.
  const sourceSuffix = new Set(sourcePath.slice(split));
  requireThat(!destinationPath.slice(split).some(id => sourceSuffix.has(id)), 'TARGET_CHANGED');
}

async function withinOrdinaryBudget(work, deadline, signal, retire) {
  let timer;
  let stop;
  const expiry = new Promise((_resolve, reject) => {
    function expire(code) {
      // Axios can remain in its async gate even after abort. Retire the
      // operation before settling our caller and releasing the lock.
      retire();
      reject(fail(code));
    }
    timer = setTimeout(() => expire('DEADLINE'), Math.max(0, Math.ceil(deadline - performance.now())));
    stop = () => expire('CANCELLED');
    signal?.addEventListener('abort', stop, { once: true });
  });
  try {
    // Both branches have rejection handlers even if the gate rejects
    // long after expiry. Only the caller owns lock release.
    return await Promise.race([expiry, Promise.resolve().then(work)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

function createOrdinaryMove({ runtime, adapter }) {
  return async function execute(raw, { ctx, signal } = {}) {
    let locked = false;
    let entered = false;
    let verified = false;
    let phase = 'preflight';
    let deadline;
    let approved;
    let effect;
    const lifetime = new AbortController();
    const requestSignal = lifetime.signal;
    function retire() {
      phase = 'closed';
      lifetime.abort();
    }
    function checkLocal() {
      requireThat(!signal?.aborted, 'CANCELLED');
      requireThat(!requestSignal.aborted, 'DEADLINE');
      requireThat(ctx?.mode === 'tui' && ctx.hasUI === true && typeof ctx.ui?.confirm === 'function', 'NO_UI');
    }
    const checkTime = () => requireThat(performance.now() < deadline, 'DEADLINE');

    function withinBudget(work) {
      checkLocal();
      deadline = performance.now() + ORDINARY_REQUEST_WINDOW_MS;
      return withinOrdinaryBudget(work, deadline, signal, retire);
    }

    try {
      checkLocal();
      requireThat(!activeWrites.has(runtime), 'WRITE_BUSY');
      activeWrites.add(runtime);
      locked = true;
      const input = inputSnapshot(MOVE, raw);
      const { pageId, newParentId, bodyLimit } = input;
      const action = getPiAction(MOVE, input);
      const { status, generation } = runtime.list();
      requireThat(status === 'loaded', 'NOT_ALLOWED');
      const request = (movePhase, movePageId = pageId, method = 'GET') => Object.freeze({ method, movePhase, movePageId });
      const sourceScope = request('scope');
      const destinationScope = request('scope', newParentId);
      const sourceTree = request('hierarchy');
      const destinationTree = request('hierarchy', newParentId);
      const children = request('children');
      const storage = request('storage');
      const mutation = request('dispatch', pageId, 'PUT');
      const entryRoute = ordinaryRoute(sourceScope);
      const leafRoute = ordinaryRoute(children);
      const mutationRoute = ordinaryRoute(mutation);

      function checkGrants(...pages) {
        requireThat(runtime.allows(generation, action, pages.map(page => page.spaceKey)), 'NOT_ALLOWED');
      }
      function checkInput() {
        let current;
        try { current = inputSnapshot(MOVE, raw); } catch { /* Refuse changed inputs or limits. */ }
        requireThat(isDeepStrictEqual(input, current), 'INPUT_CHANGED');
      }

      const { client, assertCurrent, assertNoBoundAuth } = bindPiPermissionClient(runtime, generation, async (options, binding) => {
        const initial = phase === 'preflight';
        const queued = phase === 'queued';
        requireThat(initial || queued || phase === 'post_review', 'ADAPTER_REFUSED');
        phase = 'running';
        checkTime();
        checkLocal();
        checkInput();
        const route = queued ? mutationRoute : entryRoute;
        requireThat(options.method === (queued ? 'put' : 'get') && options.url === route.path
          && options.signal === requestSignal && options.paramsSerializer == null
          && options.data === (queued ? effect : undefined) && isDeepStrictEqual(options.params, route.params)
          && options.headers.get('Content-Type') === 'application/json', 'ADAPTER_REFUSED');
        requireThat(matchesPinnedDataCenter(binding), 'UNSUPPORTED_CONNECTION');

        async function send(request, endpointGrants) {
          requireThat(phase === 'running', 'ADAPTER_REFUSED');
          checkLocal();
          checkTime();
          const writing = request === mutation;
          const target = binding.baseURL + ordinaryTarget(ordinaryRoute(request));
          assertNoBoundAuth(target, ...(writing ? [effect, approved.storage] : []));
          const projection = Object.freeze({ ...binding, ...request, signal: requestSignal, deadlineMonoMs: deadline,
            ...(request === storage || writing ? { moveBodyLimit: bodyLimit } : {}),
            ...(writing ? { body: effect, moveParentId: newParentId, priorVersion: approved.source.version } : {}),
          });
          let admitted = false;
          const response = await adapter(projection, () => {
            requireThat(phase === 'running' && !admitted && !entered, 'ADAPTER_REFUSED');
            if (writing) {
              requireThat(queued, 'ADAPTER_REFUSED');
              checkInput();
            }
            assertCurrent();
            checkLocal();
            if (endpointGrants) checkGrants(...endpointGrants);
            checkTime();
            if (writing) entered = true;
            admitted = true;
          });
          requireThat(phase === 'running' && admitted, 'ADAPTER_REFUSED');
          return response;
        }

        // Establish each endpoint in minimal metadata before any hierarchy,
        // leaf or storage read. Exact grants never follow a changed endpoint.
        const sourcePage = readMoveScope(await send(sourceScope), pageId);
        checkGrants(sourcePage);
        requireThat(sourcePage.version < Number.MAX_SAFE_INTEGER && (!approved || sameMovePage(sourcePage, approved.source)), 'TARGET_CHANGED');
        const destinationPage = readMoveScope(await send(destinationScope), newParentId);
        const endpoints = [sourcePage, destinationPage];
        checkGrants(...endpoints);
        requireThat(sameSpace(...endpoints) && (!approved || sameMovePage(destinationPage, approved.destination)), 'TARGET_CHANGED');

        const source = readHierarchyPage(await send(sourceTree, endpoints), pageId, MAX_MOVE_ANCESTORS);
        requireThat(sameMovePage(source, sourcePage) && (!approved || isDeepStrictEqual(source, approved.source)), 'TARGET_CHANGED');
        const destination = readHierarchyPage(await send(destinationTree, endpoints), newParentId, MAX_MOVE_ANCESTORS);
        requireThat(sameMovePage(destination, destinationPage) && (!approved || isDeepStrictEqual(destination, approved.destination)), 'TARGET_CHANGED');
        checkMoveTopology(source, destination);
        requireEmptyChildren(await send(children, endpoints), binding.baseURL, leafRoute);
        const storageResponse = await send(storage, endpoints);
        requireThat(isDeepStrictEqual(readHierarchyPage(storageResponse, pageId, MAX_MOVE_ANCESTORS), source), 'TARGET_CHANGED');
        const preserved = moveStorage(storageResponse.data, bodyLimit);
        checkTime();
        if (initial) {
          approved = Object.freeze({ source, destination, storage: preserved });
          phase = 'review';
        } else {
          requireThat(preserved === approved.storage, 'TARGET_CHANGED');
          if (!queued) phase = 'queueable';
          else {
            const response = await send(mutation, endpoints);
            const proof = readHierarchyPage(response, pageId, MAX_MOVE_ANCESTORS);
            const expected = { ...source, version: source.version + 1, parentId: newParentId,
              ancestors: [...destination.ancestors, newParentId] };
            requireThat(isDeepStrictEqual(proof, expected) && moveStorage(response.data, bodyLimit) === approved.storage, 'WRITE_UNVERIFIED');
            checkTime();
            verified = true;
            phase = 'verified';
          }
        }
        return { status: 200, headers: {}, config: options, data: {} };
      });

      client.client.defaults.signal = requestSignal;
      const scan = () => client.client.get(entryRoute.path, { params: entryRoute.params });
      await withinBudget(scan);
      requireThat(phase === 'review', 'ADAPTER_REFUSED');
      checkTime();
      deadline = undefined; // Human confirmation is not part of the wire budget.
      checkLocal();
      assertCurrent();
      const { source, destination, storage: preserved } = approved;
      checkGrants(source, destination);
      effect = JSON.stringify(leafMoveEffect(pageId, newParentId, source.title, source.spaceKey, source.version, preserved));
      const promptTitle = 'Confluence write confirmation';
      const message = `Approve page.move for current leaf page ${pageId} under page ${newParentId} in ${source.spaceKey}? `
        + `Untrusted source title: ${quoteReviewedTitle(source.title)} (version ${source.version}); `
        + `untrusted destination title: ${quoteReviewedTitle(destination.title)} (version ${destination.version}). `
        + `Change old parent ${source.parentId ?? 'none'} to new parent ${newParentId}; preserve exact title and storage (${Buffer.byteLength(preserved)} bytes). `
        + 'No rename or recursion. The hierarchy and leaf checks are not atomic with the move.';
      assertNoBoundAuth(promptTitle, message, source.title, destination.title, preserved, effect);
      await confirmWrite({ ctx, signal, title: promptTitle, message });
      await withinBudget(async () => {
        checkLocal();
        assertCurrent();
        checkInput();
        checkGrants(source, destination);
        phase = 'post_review';
        await scan();
        requireThat(phase === 'queueable', 'ADAPTER_REFUSED');
        checkTime();
        phase = 'queued';
        await client.client.put(mutationRoute.path, effect, { params: mutationRoute.params });
        requireThat(entered, 'ADAPTER_REFUSED');
      });
      return verified ? MOVED : UNKNOWN;
    } catch (error) {
      if (entered) return verified ? MOVED : UNKNOWN;
      if (signal?.aborted) return denied('CANCELLED');
      if (requestSignal.aborted || (deadline !== undefined && performance.now() >= deadline)) return denied('DEADLINE');
      let code;
      try { code = error?.code; } catch { /* Never reflect raw diagnostics. */ }
      return denied(REASONS.has(code) ? code : 'PREFLIGHT_FAILED');
    } finally {
      retire();
      if (locked) activeWrites.delete(runtime);
    }
  };
}

const PROPERTY_ABSENT = Object.freeze({ status: 'absent' });
const DELETE_PROPERTY_FIELDS = new Set(['id', 'key', 'content', 'version', 'value', 'propertyId', 'pageId', 'contentId',
  'spaceId', 'spaceKey', 'space', 'versionNumber']);
const DELETE_COLLECTION_FIELDS = new Set(['results', 'start', 'limit', 'size', 'totalSize', 'total', 'content',
  'visibility', 'complete', '_links']);

function readScopedDeleteOwner(data, pageId) {
  requireThat(record(data), 'TARGET_CHANGED');
  const owner = readPage(data, pageId);
  requireThat(hasConsistentPageOwner(data, owner), 'TARGET_CHANGED');
  return owner;
}

function readDeleteProperty(data, owner, key) {
  requireThat(record(data) && validPropertyKey(key) && Object.keys(data).every(field => DELETE_PROPERTY_FIELDS.has(field)), 'TARGET_CHANGED');
  const property = readPropertyEvidence(data, owner, key);
  requireThat(validPageId(property.id) && isDeepStrictEqual(readScopedDeleteOwner(data.content, owner.pageId), owner), 'TARGET_CHANGED');
  return property;
}

function readCompleteDeleteCollection(response, baseURL, route) {
  requireThat(response?.status === 200, 'PREFLIGHT_FAILED');
  const data = response.data;
  // Do not equate a first page, a total of visible rows, or an unlabeled
  // empty result with full visibility. This is a narrow evidence contract,
  // not an assertion that stock DC reports authoritative visibility.
  requireThat(record(data) && Array.isArray(data.results) && data.results.length < route.params.limit
    && Object.is(data.start, 0) && data.limit === route.params.limit && Object.is(data.size, data.results.length)
    && Object.is(data.totalSize, data.results.length) && (!Object.hasOwn(data, 'total') || Object.is(data.total, data.results.length))
    && data.visibility === 'all' && data.complete === true
    && Object.keys(data).every(key => DELETE_COLLECTION_FIELDS.has(key))
    && (!Object.hasOwn(data, '_links') || hasExactCollectionLinks(data._links, baseURL, route)), 'TARGET_CHANGED');
  return data;
}

function readCompletePropertyCollection(response, owner, baseURL, route) {
  const data = readCompleteDeleteCollection(response, baseURL, route);
  requireThat(isDeepStrictEqual(readScopedDeleteOwner(data.content, owner.pageId), owner), 'TARGET_CHANGED');
  const keys = new Map();
  const ids = new Set();
  for (const row of data.results) {
    const item = readDeleteProperty(row, owner, row?.key);
    const key = item.key.toLowerCase();
    requireThat(!keys.has(key) && !ids.has(item.id), 'TARGET_CHANGED');
    keys.set(key, item);
    ids.add(item.id);
  }
  return { keys, ids };
}

function propertyDeleteWorkflow({ pageId, key, valueLimit }) {
  const request = (propertyDeletePhase, method = 'GET', propertyDeleteKey) =>
    Object.freeze({ method, propertyDeletePageId: pageId, propertyDeletePhase, propertyDeleteKey });
  const keyed = request('keyed', 'GET', key);
  const collection = request('collection');
  const collectionRoute = ordinaryRoute(collection);
  const list = async ({ read, owner, baseURL }) => readCompletePropertyCollection(await read(collection), owner, baseURL, collectionRoute);
  return {
    selector: key, ownerRequest: request('owner'), deletion: request('dispatch', 'DELETE', key), success: PROPERTY_ABSENT,
    async snapshot(context, expected) {
      const { read, owner, assertNoBoundAuth } = context;
      const response = await read(keyed);
      requireThat(response?.status === 200, 'PREFLIGHT_FAILED');
      const property = readDeleteProperty(response.data, owner, key);
      propertyValueJson(response.data.value, valueLimit, assertNoBoundAuth);
      requireThat(!expected || isDeepStrictEqual(expected, property), 'TARGET_CHANGED');
      // Do not send if the deployment can't even express the prior visible
      // row and the same complete collection used by the after-read.
      const before = await list(context);
      requireThat(isDeepStrictEqual(before.keys.get(key.toLowerCase()), property), 'TARGET_CHANGED');
      return property;
    },
    async verify(context, property) {
      const remaining = await list(context);
      requireThat(!remaining.keys.has(key.toLowerCase()) && !remaining.ids.has(property.id), 'WRITE_UNVERIFIED');
    },
    review(owner, property) {
      return { phrase: `DELETE PROPERTY ${key} FROM ${pageId}`,
        message: `Approve property.delete for existing ${key} on page ${pageId} in ${owner.spaceKey} (property ID ${property.id}, property version ${property.version})? `
          + `Untrusted owner title: ${quoteReviewedTitle(owner.title)} (page version ${owner.version}). `
          + 'Remove this property only; do not create or replace any property. The check and keyed DELETE are not atomic.' };
    },
  };
}

const COMMENT_REPLY_OR_INLINE_FIELDS = new Set(['parent', 'parentId', 'parentCommentId', 'parentType', 'parentComment',
  'inlineSelection', 'inlineOriginalSelection', 'inlineMarkerRef', 'inlineProperties', 'inlineCommentProperties']);
const FOOTER_DELETE_FIELDS = new Set(['id', 'type', 'status', 'version', 'container', 'ancestors', 'extensions', 'title',
  'commentId', 'pageId', 'contentId', 'containerId', 'containerType', 'versionNumber', 'location', 'spaceId', 'spaceKey', 'space',
  ...COMMENT_REPLY_OR_INLINE_FIELDS]);

function readScopedFooter(data, owner, commentId, status) {
  const noReplyOrInline = value => [...COMMENT_REPLY_OR_INLINE_FIELDS].every(key => matches(value, key, null));
  requireThat(record(data) && data.id === commentId && commentId !== owner.pageId && data.type === 'comment' && data.status === status
    && Object.keys(data).every(key => FOOTER_DELETE_FIELDS.has(key))
    && isDeepStrictEqual(readScopedDeleteOwner(data.container, owner.pageId), owner)
    && hasCompatibleSpace(data, owner) && matches(data, 'pageId', owner.pageId) && matches(data, 'containerId', owner.pageId)
    && matches(data, 'containerType', 'page') && matches(data, 'commentId', commentId) && matches(data, 'contentId', commentId)
    && record(data.version) && Object.keys(data.version).length === 1
    && Number.isSafeInteger(data.version.number) && data.version.number >= 1 && matches(data, 'versionNumber', data.version.number)
    && Array.isArray(data.ancestors) && data.ancestors.length === 0 && noReplyOrInline(data)
    && record(data.extensions) && data.extensions.location === 'footer' && matches(data, 'location', 'footer')
    && Object.keys(data.extensions).every(key => key === 'location' || COMMENT_REPLY_OR_INLINE_FIELDS.has(key))
    && noReplyOrInline(data.extensions) && (!Object.hasOwn(data, 'title') || validTitle(data.title)), 'TARGET_CHANGED');
  // The title is optional on the wire but never display text. Freeze its
  // presence and value so a later or embedded title cannot contradict it.
  return Object.freeze({ id: commentId, version: data.version.number, status, location: 'footer', ancestors: Object.freeze([]),
    ...(Object.hasOwn(data, 'title') ? { title: data.title } : {}) });
}

function commentDeleteWorkflow({ pageId, commentId }) {
  const request = (commentDeletePhase, method = 'GET') => Object.freeze({ method, commentDeletePhase,
    commentDeletePageId: pageId, commentDeleteId: commentId });
  const target = request('target');
  const replies = request('replies');
  const repliesRoute = ordinaryRoute(replies);
  const tombstone = request('tombstone');
  return {
    selector: commentId, ownerRequest: request('owner'), deletion: request('dispatch', 'DELETE'), success: TRASHED, postReview: true,
    async snapshot({ read, owner, baseURL }, expected) {
      const response = await read(target);
      requireThat(response?.status === 200, 'PREFLIGHT_FAILED');
      const comment = readScopedFooter(response.data, owner, commentId, 'current');
      requireThat(!expected || isDeepStrictEqual(expected, comment), 'TARGET_CHANGED');
      const noReplies = readCompleteDeleteCollection(await read(replies), baseURL, repliesRoute);
      requireThat(noReplies.results.length === 0
        && isDeepStrictEqual(readScopedFooter(noReplies.content, owner, commentId, 'current'), comment), 'TARGET_CHANGED');
      return comment;
    },
    async verify({ read, owner }, comment) {
      const response = await read(tombstone);
      requireThat(response?.status === 200
        && isDeepStrictEqual(readScopedFooter(response.data, owner, commentId, 'trashed'), { ...comment, status: 'trashed' }), 'WRITE_UNVERIFIED');
    },
    review(owner, comment) {
      return { phrase: `DELETE COMMENT ${commentId} FROM ${pageId}`,
        message: `Approve comment.delete for top-level footer comment ${commentId} on page ${pageId} in ${owner.spaceKey} (comment version ${comment.version})? `
          + `Untrusted owner title: ${quoteReviewedTitle(owner.title)} (page version ${owner.version}). `
          + 'Remove this comment from the discussion; removal may be permanent. No replies or page removal are approved. A concurrent reply can race the check.' };
    },
  };
}

function createOrdinaryScopedDelete({ runtime, adapter, operation }) {
  return async function execute(raw, { ctx, signal } = {}) {
    let phase = 'preflight';
    let locked = false;
    let entered = false;
    let proved;
    let deadline;
    let approved;
    const lifetime = new AbortController();
    const requestSignal = lifetime.signal;
    function retire() {
      phase = 'closed';
      lifetime.abort();
    }
    function checkLocal() {
      requireThat(!signal?.aborted, 'CANCELLED');
      requireThat(!requestSignal.aborted, 'DEADLINE');
      requireThat(ctx?.mode === 'tui' && ctx.hasUI === true && typeof ctx.ui?.input === 'function', 'NO_UI');
    }
    const checkTime = () => requireThat(performance.now() < deadline, 'DEADLINE');
    function withinBudget(work) {
      checkLocal();
      deadline = performance.now() + ORDINARY_REQUEST_WINDOW_MS;
      return withinOrdinaryBudget(work, deadline, signal, retire);
    }

    try {
      checkLocal();
      requireThat(!activeWrites.has(runtime), 'WRITE_BUSY');
      activeWrites.add(runtime);
      locked = true;
      const input = inputSnapshot(operation, raw);
      const { pageId } = input;
      const action = getPiAction(operation, input);
      const { status, generation } = runtime.list();
      requireThat(status === 'loaded', 'NOT_ALLOWED');
      // Only these two code-owned recipes share the pinned destructive
      // boundary; neither receives an arbitrary route or mutation selector.
      const workflow = operation === DELETE_COMMENT ? commentDeleteWorkflow(input) : propertyDeleteWorkflow(input);
      const { ownerRequest, deletion } = workflow;
      const ownerRoute = ordinaryRoute(ownerRequest);
      const deleteRoute = ordinaryRoute(deletion);

      function checkGrant(owner) {
        requireThat(runtime.allows(generation, action, [owner.spaceKey]), 'NOT_ALLOWED');
      }
      function checkInput() {
        let current;
        try { current = inputSnapshot(operation, raw); } catch { /* Refuse changed input or limits. */ }
        requireThat(isDeepStrictEqual(current, input), 'INPUT_CHANGED');
      }

      const { client, assertCurrent, assertNoBoundAuth } = bindPiPermissionClient(runtime, generation, async (options, binding) => {
        const initial = phase === 'preflight';
        const queued = phase === 'queued';
        requireThat(initial || queued || (workflow.postReview && phase === 'post_review'), 'ADAPTER_REFUSED');
        phase = 'running';
        checkTime();
        checkLocal();
        checkInput();
        const route = queued ? deleteRoute : ownerRoute;
        requireThat(options.method === (queued ? 'delete' : 'get') && options.url === route.path
          && options.signal === requestSignal && options.paramsSerializer == null && options.data === undefined
          && isDeepStrictEqual(options.params, requestParams(route))
          && options.headers.get('Content-Type') === 'application/json', 'ADAPTER_REFUSED');
        requireThat(matchesPinnedDataCenter(binding), 'UNSUPPORTED_CONNECTION');

        async function send(request, owner) {
          requireThat(phase === 'running', 'ADAPTER_REFUSED');
          checkLocal();
          checkTime();
          assertNoBoundAuth(binding.baseURL + ordinaryTarget(ordinaryRoute(request)));
          let admitted = false;
          const response = await adapter(Object.freeze({ ...binding, ...request, signal: requestSignal, deadlineMonoMs: deadline }), () => {
            requireThat(phase === 'running' && !admitted, 'ADAPTER_REFUSED');
            if (request === deletion) {
              requireThat(queued && !entered, 'ADAPTER_REFUSED');
              checkInput();
            }
            assertCurrent();
            checkLocal();
            if (request !== ownerRequest || owner !== undefined) checkGrant(owner);
            checkTime();
            if (request === deletion) entered = true;
            admitted = true;
          });
          requireThat(phase === 'running' && admitted, 'ADAPTER_REFUSED');
          return response;
        }

        async function readOwner() {
          const response = await send(ownerRequest, approved?.owner);
          requireThat(response?.status === 200, 'PREFLIGHT_FAILED');
          const owner = readScopedDeleteOwner(response.data, pageId);
          checkGrant(owner);
          requireThat(!approved || isDeepStrictEqual(approved.owner, owner), 'TARGET_CHANGED');
          return owner;
        }
        const contextFor = owner => ({ owner, baseURL: binding.baseURL, assertNoBoundAuth, read: request => {
          requireThat(request.method === 'GET', 'ADAPTER_REFUSED');
          return send(request, owner);
        } });
        const owner = await readOwner();
        const target = await workflow.snapshot(contextFor(owner), approved?.target);
        requireThat(!approved || isDeepStrictEqual(approved.target, target), 'TARGET_CHANGED');
        checkTime();
        if (!queued) {
          if (initial) approved = Object.freeze({ owner, target });
          phase = initial ? 'review' : 'queueable';
        } else {
          try { await send(deletion, owner); } catch (error) { if (!entered) throw error; }
          // An acknowledgment (even ambiguous) never verifies the effect.
          // Each recipe gets one exact readback; no second DELETE or fallback.
          await workflow.verify(contextFor(await readOwner()), target);
          checkTime();
          proved = workflow.success;
          phase = 'verified';
        }
        return { status: 200, headers: {}, config: options, data: {} };
      });

      client.client.defaults.signal = requestSignal;
      assertNoBoundAuth(pageId, workflow.selector);
      const scan = () => client.client.get(ownerRoute.path, { params: ownerRoute.params });
      await withinBudget(scan);
      requireThat(phase === 'review', 'ADAPTER_REFUSED');
      checkTime();
      deadline = undefined;
      checkLocal();
      assertCurrent();
      const { owner, target } = approved;
      checkGrant(owner);
      const { phrase, message } = workflow.review(owner, target);
      assertNoBoundAuth(owner.title, `Confluence destructive confirmation\n${message}\nType exactly: ${phrase}`);
      await confirmWrite({ ctx, signal, message, phrase });
      await withinBudget(async () => {
        checkLocal();
        assertCurrent();
        checkInput();
        checkGrant(owner);
        if (workflow.postReview) {
          phase = 'post_review';
          await scan();
          requireThat(phase === 'queueable', 'ADAPTER_REFUSED');
          checkTime();
        }
        phase = 'queued';
        await client.client.delete(deleteRoute.path, { params: requestParams(deleteRoute) });
        requireThat(entered, 'ADAPTER_REFUSED');
      });
      return proved ?? UNKNOWN;
    } catch (error) {
      if (entered) return proved ?? UNKNOWN;
      if (signal?.aborted) return denied('CANCELLED');
      if (requestSignal.aborted || (deadline !== undefined && performance.now() >= deadline)) return denied('DEADLINE');
      let code;
      try { code = error?.code; } catch { /* Never reflect raw diagnostics. */ }
      return denied(REASONS.has(code) ? code : 'PREFLIGHT_FAILED');
    } finally {
      retire();
      if (locked) activeWrites.delete(runtime);
    }
  };
}

/** Private ordinary write. Trusted host wiring selects the fixed route. An
 * injected in-process test adapter receives only a frozen request projection
 * and must call admit synchronously at entry.
 */
function createOrdinaryWrite({ runtime, adapter = requestOrdinaryHttps, operation = UPDATE, allowTitleUpdate = false }) {
  requireThat(typeof adapter === 'function' && INPUT_FIELDS.has(operation)
    && (allowTitleUpdate === false || (allowTitleUpdate === true && operation === UPDATE)), 'ADAPTER_REFUSED');
  if (operation === TRASH) return createOrdinaryTrash({ runtime, adapter });
  if (operation === MOVE) return createOrdinaryMove({ runtime, adapter });
  if (operation === DELETE_PROPERTY || operation === DELETE_COMMENT) return createOrdinaryScopedDelete({ runtime, adapter, operation });

  return async function execute(raw, { ctx, signal } = {}) {
    let entered = false;
    let locked = false;
    let approvedTarget;
    let approvedProperty;
    let approvedEffect;
    let verified;
    let phase = 'preflight';
    const updating = operation === UPDATE;
    const commenting = operation === COMMENT;
    const replacingProperty = operation === PROPERTY;
    // Code-owned opt-in: an extra title sent to the shipped factory cannot
    // enable it. Even with opt-in, a title-less request keeps the old path.
    const renaming = allowTitleUpdate && raw != null && !isProxy(raw) && Object.hasOwn(raw, 'title');
    const lifetime = renaming ? new AbortController() : undefined;
    const requestSignal = lifetime?.signal ?? signal;
    let deadline;
    function retire() {
      phase = 'closed';
      lifetime?.abort();
    }
    function checkLocal() {
      requireThat(!signal?.aborted, 'CANCELLED');
      requireThat(!renaming || !requestSignal.aborted, 'DEADLINE');
      requireThat(ctx?.mode === 'tui' && ctx.hasUI === true && typeof ctx.ui?.confirm === 'function', 'NO_UI');
    }
    const checkTime = () => requireThat(!renaming || performance.now() < deadline, 'DEADLINE');
    function withinRenameBudget(work) {
      checkLocal();
      deadline = performance.now() + ORDINARY_REQUEST_WINDOW_MS;
      return withinOrdinaryBudget(work, deadline, signal, retire);
    }

    try {
      checkLocal();
      requireThat(!activeWrites.has(runtime), 'WRITE_BUSY');
      activeWrites.add(runtime);
      locked = true;
      const input = inputSnapshot(operation, raw, renaming);
      const { pageId, parentId, spaceKey: requestedSpace, content, bodyBytes, key, valueJson, propertyBytes } = input;
      const action = getPiAction(operation, input);
      const readPageId = pageId ?? parentId;
      const payloadText = replacingProperty ? valueJson : content;
      const readRequest = replacingProperty ? { method: 'GET', propertyPageId: pageId }
        : commenting ? { method: 'GET', commentPageId: pageId } : { method: 'GET', pageId: readPageId, spaceKey: requestedSpace };
      const propertyRequest = replacingProperty ? { method: 'GET', propertyPageId: pageId, propertyKey: key } : undefined;
      const writeRequest = replacingProperty ? { ...propertyRequest, method: 'PUT' }
        : commenting ? { method: 'POST', commentPageId: pageId } : { method: updating ? 'PUT' : 'POST', pageId };
      const readRoute = ordinaryRoute(readRequest);
      const propertyRoute = propertyRequest && ordinaryRoute(propertyRequest);
      const writeRoute = ordinaryRoute(writeRequest);
      const view = runtime.list();
      requireThat(view.status === 'loaded', 'NOT_ALLOWED');
      const { generation } = view;

      function checkEligible() {
        requireThat(runtime.allows(generation, action, [approvedTarget.spaceKey]), 'NOT_ALLOWED');
      }

      function checkInput() {
        let current;
        try { current = inputSnapshot(operation, raw, renaming); } catch { /* Do not use invalid or changed effects. */ }
        requireThat(isDeepStrictEqual(current, input), 'INPUT_CHANGED');
      }

      function verifyWrite(response) {
        if (replacingProperty) {
          requireThat(response?.status === 200, 'WRITE_UNVERIFIED');
          const checked = readPropertyEvidence(response.data, approvedTarget, key);
          requireThat(checked.version === approvedProperty.version + 1 && checked.valueJson === valueJson
            && (approvedProperty.id === undefined || checked.id === approvedProperty.id), 'WRITE_UNVERIFIED');
          return UPDATED;
        }
        if (commenting) {
          const commentId = readFooterProof(response, approvedTarget, content);
          assertNoBoundAuth(commentId);
          return Object.freeze({ status: 'created', commentId });
        }
        const { spaceKey, spaceId, version, title } = approvedTarget;
        const data = response?.data;
        const target = readPage(data, updating ? pageId : data?.id);
        requireThat(target.spaceKey === spaceKey && target.spaceId === spaceId
          && data.body?.storage?.representation === 'storage' && data.body.storage.value === content, 'WRITE_UNVERIFIED');
        if (updating) {
          if (renaming) {
            // A storage payload cannot independently claim a different
            // owner. Only the modeled value/representation envelope is proof.
            const { body } = data;
            requireThat(record(body) && Object.keys(body).every(key => key === 'storage') && record(body.storage)
              && Object.keys(body.storage).every(key => key === 'value' || key === 'representation'), 'WRITE_UNVERIFIED');
          }
          requireThat(response.status === 200 && target.title === (renaming ? input.title : title) && target.version === version + 1
            && (!renaming || hasConsistentPageOwner(data, target)), 'WRITE_UNVERIFIED');
          return UPDATED;
        }
        requireThat((response.status === 200 || response.status === 201) && target.title === input.title && target.version === 1
          && target.pageId !== parentId && Array.isArray(data.ancestors), 'WRITE_UNVERIFIED');
        const ids = data.ancestors.map(ancestor => ancestor?.id);
        requireThat(ids.every(id => validPageId(id) && id !== target.pageId) && new Set(ids).size === ids.length
          && (parentId ? ids.at(-1) === parentId && data.ancestors.at(-1).type === 'page' : ids.length === 0), 'WRITE_UNVERIFIED');
        assertNoBoundAuth(target.pageId);
        return Object.freeze({ status: 'created', pageId: target.pageId });
      }

      const { client, assertCurrent, assertNoBoundAuth } = bindPiPermissionClient(runtime, generation, async (options, binding) => {
        checkLocal();
        requireThat(options.signal === requestSignal && options.paramsSerializer == null
          && options.headers.get('Content-Type') === 'application/json', 'ADAPTER_REFUSED');

        function checkRoute(request, route) {
          requireThat(options.method === request.method.toLowerCase() && options.url === route.path
            && isDeepStrictEqual(options.params, requestParams(route)), 'ADAPTER_REFUSED');
        }

        async function send(request, waiting, admitted, body) {
          if (renaming) { checkLocal(); checkTime(); }
          const route = request === readRequest ? readRoute : request === propertyRequest ? propertyRoute : writeRoute;
          assertNoBoundAuth(binding.baseURL + ordinaryTarget(route));
          const projection = Object.freeze({ ...binding, ...request, body, signal: requestSignal,
            ...(replacingProperty && request === writeRequest ? { priorVersion: approvedProperty.version } : {}),
            ...(renaming ? { titleUpdate: true, deadlineMonoMs: deadline,
              ...(request === writeRequest ? { priorVersion: approvedTarget.version } : {}),
            } : {}),
          });
          const response = await adapter(projection, () => {
            requireThat(phase === waiting, 'ADAPTER_REFUSED');
            if (request.method !== 'GET') checkInput();
            assertCurrent();
            checkLocal();
            if (request === propertyRequest || request.method !== 'GET' || (renaming && approvedTarget)) checkEligible();
            checkTime();
            if (request.method !== 'GET') entered = true;
            phase = admitted;
          });
          requireThat(phase === admitted, 'ADAPTER_REFUSED');
          return response;
        }

        async function readTarget(initial) {
          phase = 'pending_read';
          const response = await send(readRequest, 'pending_read', 'reading');
          checkLocal();
          requireThat(response?.status === 200, 'PREFLIGHT_FAILED');
          const data = response.data;
          if (requestedSpace) requireThat(data?.type === 'global' || data?.type === 'personal', 'TARGET_CHANGED');
          const target = requestedSpace ? Object.freeze({ ...readSpace(data, requestedSpace), kind: data.type })
            : readPage(data, readPageId);
          if (updating) requireThat(target.version < Number.MAX_SAFE_INTEGER, 'TARGET_CHANGED');
          if (renaming) requireThat(validRenameTitle(target.title) && hasConsistentPageOwner(data, target), 'TARGET_CHANGED');
          if (replacingProperty) requireThat(hasConsistentPageOwner(data, target), 'TARGET_CHANGED');
          else if (commenting) requireThat(matchesSpaceAliases(data, target), 'TARGET_CHANGED');
          if (initial) approvedTarget = target;
          else requireThat(isDeepStrictEqual(target, approvedTarget), 'TARGET_CHANGED');
          phase = initial ? 'review' : 'ready';
        }

        async function readProperty(initial) {
          phase = 'pending_property';
          const response = await send(propertyRequest, 'pending_property', 'reading_property');
          checkLocal();
          // 404, including an ACL-masked one, is never creation authority.
          requireThat(response?.status === 200, 'PREFLIGHT_FAILED');
          const checked = readPropertyEvidence(response.data, approvedTarget, key);
          requireThat(checked.version < Number.MAX_SAFE_INTEGER, 'TARGET_CHANGED');
          if (initial) approvedProperty = checked;
          else requireThat(isDeepStrictEqual(checked, approvedProperty), 'TARGET_CHANGED');
          phase = initial ? 'review' : 'ready';
        }

        function checkEffect() {
          checkRoute(writeRequest, writeRoute);
          // Check the actual serialized bytes, not parsed equivalence.
          requireThat(options.data === approvedEffect, 'ADAPTER_REFUSED');
          assertNoBoundAuth(writeRoute.path, approvedEffect, payloadText);
        }

        if (phase === 'preflight' || phase === 'recheck') {
          checkRoute(readRequest, readRoute);
          requireThat(options.data === undefined, 'ADAPTER_REFUSED');
          const initial = phase === 'preflight';
          await readTarget(initial);
          if (replacingProperty) await readProperty(initial);
        } else {
          if (commenting || replacingProperty || renaming) {
            requireThat(phase === 'queued_recheck', 'ADAPTER_REFUSED');
            checkEffect();
            checkInput();
            // These effects have passed the client's request queue. Refresh
            // owner (then property) through the same narrow bound terminal.
            await readTarget(false);
            if (replacingProperty) await readProperty(false);
          }
          requireThat(phase === 'ready', 'ADAPTER_REFUSED');
          checkEffect();
          const proof = verifyWrite(await send(writeRequest, 'ready', 'dispatched', approvedEffect));
          checkTime();
          verified = proof;
          phase = 'verified';
        }
        // The protected caller only consumes the private evidence above. Do
        // not pass remote metadata or response headers into Axios transforms.
        return { status: 200, headers: {}, config: options, data: {} };
      });
      if (requestSignal !== undefined) client.client.defaults.signal = requestSignal;

      const read = () => renaming ? client.client.get(readRoute.path, { params: requestParams(readRoute) })
        : readPageId ? client.fetchContent(readPageId, readRoute.expand) : client.client.get(readRoute.path);
      assertNoBoundAuth(readRoute.path, writeRoute.path, payloadText,
        ...(requestedSpace === undefined ? [] : [requestedSpace]), ...(input.title === undefined ? [] : [input.title]));
      // JSON spelling can obscure a literal quote/backslash in an auth token.
      // Inspect each decoded string and member name, in addition to wire bytes.
      if (replacingProperty) propertyValueJson(JSON.parse(valueJson), propertyBytes, assertNoBoundAuth);
      if (renaming) {
        await withinRenameBudget(read);
        checkTime();
        deadline = undefined;
      } else await read();
      requireThat(phase === 'review', 'ADAPTER_REFUSED');
      checkLocal();
      assertCurrent();
      checkEligible();
      const { title, spaceKey, version } = approvedTarget;
      // Title equality is information about the verified target. Do not
      // reveal it before the exact grant check.
      if (renaming) requireThat(title !== input.title, 'INVALID_INPUT');
      const effect = renaming ? renameUpdateEffect(pageId, input.title, spaceKey, version, content)
        : replacingProperty ? propertyEffect(key, valueJson, approvedProperty.version)
          : commenting ? footerCommentEffect(pageId, content) : {
            ...(updating ? { id: pageId } : {}), type: 'page', title: updating ? title : input.title, space: { key: spaceKey },
            ...(parentId ? { ancestors: [{ id: parentId }] } : {}),
            body: { storage: { value: content, representation: 'storage' } }, ...(updating ? { version: { number: version + 1 } } : {}),
          };
      approvedEffect = replacingProperty ? effect : JSON.stringify(effect);
      const digest = createHash('sha256').update(payloadText).digest('hex');
      const promptTitle = 'Confluence write confirmation';
      const message = renaming ? `Approve page.update for page ${pageId} in ${spaceKey} (version ${version})? `
        + `Old title: ${quoteReviewedTitle(title)}. New title: ${quoteReviewedTitle(input.title)}. `
        + `Replace storage body (${bodyBytes} bytes; SHA-256 ${digest}) and rename this page; keep its space and location unchanged.`
        : replacingProperty ? `Approve property.set: replace existing property ${key} on page ${pageId} in ${spaceKey} (property version ${approvedProperty.version} to ${approvedProperty.version + 1})? `
          + `Untrusted owner title: ${quoteOwnerTitle(title)} Replace JSON (${propertyBytes} bytes; SHA-256 ${digest}).`
          : updating ? `Approve page.update for page ${pageId} in ${spaceKey} (version ${version})?\n`
            + `Replace storage body (${bodyBytes} bytes; SHA-256 ${digest}); keep title and space unchanged.`
            // Build the footer dialog in its final single-line form so the
            // shared confirmation sanitizer cannot create an unchecked join.
            : commenting ? `Approve comment.create: post a top-level footer comment on page ${pageId} in ${spaceKey} (version ${version})? `
              + `Untrusted owner title: ${quoteOwnerTitle(title)} `
              + `Post inline storage (${bodyBytes} bytes; SHA-256 ${digest}). No reply or inline anchor.`
              : `Approve page.create: ${JSON.stringify(input.title)} ${parentId ? `under page ${parentId} (version ${version})` : 'at space root'} in ${spaceKey}?\n`
                + `Create a current page with inline storage (${bodyBytes} bytes; SHA-256 ${digest}).`;
      assertNoBoundAuth(approvedEffect, promptTitle, message, ...(title === undefined ? [] : [title]));
      await confirmWrite({ ctx, signal, title: promptTitle, message });
      if (renaming) {
        await withinRenameBudget(async () => {
          checkLocal();
          assertCurrent();
          checkInput();
          checkEligible();
          phase = 'queued_recheck';
          await client.client.put(writeRoute.path, effect, { params: requestParams(writeRoute) });
          requireThat(entered, 'ADAPTER_REFUSED');
        });
        return verified ?? UNKNOWN;
      }
      checkLocal();
      assertCurrent();
      checkInput();
      if (commenting || replacingProperty) phase = 'queued_recheck';
      else {
        phase = 'recheck';
        // Reuse the bound client's narrow read and guard. updatePage would
        // request old body.storage, and other shared handlers allow fallback.
        await read();
        requireThat(phase === 'ready', 'ADAPTER_REFUSED');
      }
      const options = { params: requestParams(writeRoute) };
      if (updating || replacingProperty) await client.client.put(writeRoute.path, effect, options);
      else await client.client.post(writeRoute.path, effect, options);
      requireThat(entered, 'ADAPTER_REFUSED');
      return phase === 'verified' && !signal?.aborted ? verified : UNKNOWN;
    } catch (error) {
      if (entered) return renaming ? verified ?? UNKNOWN : UNKNOWN; // Dispatch is not undone by abort, reload, or a rejected response.
      if (signal?.aborted) return denied('CANCELLED');
      if (renaming && (requestSignal.aborted || (deadline !== undefined && performance.now() >= deadline))) return denied('DEADLINE');
      let code;
      try { code = error?.code; } catch { /* Never reflect raw diagnostics. */ }
      return denied(REASONS.has(code) ? code : 'PREFLIGHT_FAILED');
    } finally {
      retire();
      if (locked) activeWrites.delete(runtime);
    }
  };
}

module.exports = { createOrdinaryWrite };
