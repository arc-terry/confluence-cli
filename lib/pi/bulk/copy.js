const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { normalizePlanInput } = require('./contract');

const runs = new WeakMap();
const ITEM_MS = 30_000;

const fail = code => { throw Object.assign(new Error(code), { code }); };
const check = (ok, code = 'UNSUPPORTED_COPY_SCOPE') => { if (!ok) fail(code); };
const id = value => { check(typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value)); return value; };
const text = value => {
  check(typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 1024 && Buffer.from(value).toString('utf8') === value);
  return value;
};
const phase = signal => { if (signal?.aborted) fail('ABORTED'); };
const digest = value => createHash('sha256').update(value).digest('hex');
const excludeFor = normalized => {
  // Only single literal code points enter these anchored comparators. Wildcard
  // matching stays in the bounded DP; /iu supplies exact Unicode equivalence.
  const patterns = (normalized.exclude ?? '').split(',').filter(Boolean).map(pattern => Array.from(pattern.trim(), char =>
    char === '*' || char === '?' ? char : new RegExp(`^\\u{${char.codePointAt(0).toString(16)}}$`, 'iu')));
  return title => {
    const chars = Array.from(title);
    return patterns.some(pattern => {
      // Dynamic programming: O(pattern code points * title code points),
      // O(title code points) memory. No regular-expression backtracking.
      let previous = new Uint8Array(chars.length + 1); previous[0] = 1;
      for (const token of pattern) {
        const next = new Uint8Array(chars.length + 1);
        if (token === '*') next[0] = previous[0];
        for (let n = 1; n <= chars.length; n++) {
          next[n] = token === '*' ? previous[n] || next[n - 1] : previous[n - 1] && (token === '?' || token.test(chars[n - 1]));
        }
        previous = next;
      }
      return previous[chars.length] === 1;
    });
  };
};

function ancestryClaims() {
  const parents = new Map();
  return facts => {
    const chain = [...facts.ancestorIds, facts.id];
    for (let n = 0; n < chain.length; n++) {
      const parent = chain[n - 1] ?? null;
      check(!parents.has(chain[n]) || parents.get(chain[n]) === parent);
      parents.set(chain[n], parent);
    }
  };
}

function ancestry(raw, self, { space, requireType = false, code } = {}) {
  check(Array.isArray(raw) && Buffer.byteLength(JSON.stringify(raw)) <= 128 * 1024, code);
  const ids = raw.map(ancestor => {
    check(ancestor && (ancestor.type === 'page' || (!requireType && ancestor.type === undefined)), code);
    if (space) checkSpaceClaims(ancestor, space, code);
    return id(ancestor.id);
  });
  check(!ids.includes(self) && new Set(ids).size === ids.length);
  return ids;
}

function checkSpaceClaims(raw, space, code) {
  check(raw.spaceId === undefined || raw.spaceId === space.id, code);
  if (raw.space !== undefined) check(raw.space && typeof raw.space === 'object' && !Array.isArray(raw.space)
    && (raw.space.id === undefined || raw.space.id === space.id)
    && (raw.space.key === undefined || raw.space.key === space.key), code);
}

async function pageIdentity(response, expectedId, connection, read, expectedScope) {
  const { data: raw, family } = response;
  check(raw && ['v1', 'v2'].includes(family) && id(raw.id) === expectedId && raw.status === 'current');
  // The fixed /pages/{id} endpoint proves v2 page type; explicit conflicting
  // type/parent evidence is never filled in from the request or child list.
  check(family === 'v2' ? raw.type === undefined || raw.type === 'page' : raw.type === 'page');
  const title = text(raw.title);
  check(Number.isSafeInteger(raw.version?.number) && raw.version.number > 0);
  let spaceKey; let spaceId;
  if (family === 'v1') spaceKey = raw.space?.key;
  else {
    spaceId = id(raw.spaceId);
    if (expectedScope) checkSpaceClaims(raw, expectedScope.spaces[0], 'SCOPE_CHANGED');
    const space = (await read({ kind: 'copySpace', family, spaceId })).data;
    check(space?.id === spaceId); spaceKey = space.key;
    checkSpaceClaims(raw, { id: spaceId, key: spaceKey }, expectedScope ? 'SCOPE_CHANGED' : undefined);
  }
  check(typeof spaceKey === 'string' && /^[A-Za-z0-9_~.@-]{1,64}$/.test(spaceKey));
  const scope = connection.scopeFor(family, response.deploymentKey, [{ key: spaceKey, ...(family === 'v2' ? { id: spaceId } : {}) }]);
  if (expectedScope) check(same(scope, expectedScope), 'SCOPE_CHANGED');
  return { scope, title, spaceKey };
}

async function pageFacts(response, expectedId, connection, read, expectedScope, body = true, retainStorage = false) {
  const { data: raw, family } = response;
  const { scope, title, spaceKey } = await pageIdentity(response, expectedId, connection, read, expectedScope);
  let ancestorIds;
  if (family === 'v1') {
    ancestorIds = ancestry(raw.ancestors, expectedId);
    if (raw.parentId !== undefined) check(raw.parentId === (ancestorIds.at(-1) ?? null));
  } else {
    const ancestors = await read({ kind: 'copyAncestors', family, pageId: expectedId });
    // The actual client ancestor endpoint is capped at 250, not a documented
    // cursor collection. Reject its cap/continuations instead of inventing one.
    check(Array.isArray(ancestors.data?.results) && ancestors.data.results.length < 250
      && ancestors.data._links?.next === undefined && ancestors.link == null);
    ancestorIds = ancestry(ancestors.data.results, expectedId, { space: scope.spaces[0], requireType: true });
    check(Object.hasOwn(raw, 'parentId') && raw.parentId === (ancestorIds.at(-1) ?? null));
    if (raw.parentType != null) check(raw.parentType === 'page');
  }
  const facts = { id: expectedId, type: 'page', status: 'current', title, spaceKey, parentId: ancestorIds.at(-1) ?? null,
    version: raw.version.number, ancestorIds };
  const storage = raw.body?.storage;
  let bytes;
  if (body || storage !== undefined) {
    check(storage?.representation === 'storage' && typeof storage.value === 'string');
    bytes = Buffer.from(storage.value, 'utf8');
    check(bytes.toString('utf8') === storage.value && Number.isSafeInteger(response.bodyLimit) && response.bodyLimit > 0
      && bytes.length <= Math.min(response.bodyLimit, 4 * 1024 * 1024), 'COPY_BODY_LIMIT');
  }
  return { facts, scope, ...(body ? { storageSha256: (connection.digestStorage ?? digest)(bytes) } : {}),
    ...(retainStorage ? { storage: bytes.toString('utf8') } : {}) };
}

async function endpoints(normalized, connection, read, expected) {
  const first = await read(expected ? { kind: 'copyIdentity', family: expected.family, pageId: normalized.sourcePageId }
    : { kind: 'copyRoot', pageId: normalized.sourcePageId });
  const source = await pageIdentity(first, normalized.sourcePageId, connection, read, expected);
  await identityInScope(normalized.targetParentId, connection, read, source.scope);
  check(normalized.sourcePageId !== normalized.targetParentId, 'SCOPE_CHANGED');
  connection.authorizeCopyScope?.(source.scope);
  return source.scope;
}

async function identityInScope(pageId, connection, read, expected) {
  return pageIdentity(await read({ kind: 'copyIdentity', family: expected.family, pageId }), pageId, connection, read, expected);
}

function continuation(response, family, start, count, seen) {
  const rawNext = response.data._links?.next;
  let headerNext;
  if (response.link != null) {
    check(typeof response.link === 'string');
    for (const part of response.link.split(/,\s*(?=<)/)) {
      const match = part.match(/^\s*<([^>]*)>\s*;\s*rel="?([^";]+)"?\s*$/);
      check(match);
      if (match[2].replace(/[A-Z]/g, char => char.toLowerCase()).split(/\s+/).includes('next')) { check(headerNext === undefined); headerNext = match[1]; }
    }
  }
  const parse = next => {
    check(typeof next === 'string' && next.length > 0 && Buffer.byteLength(next) <= 4096 && !/[\s\\#]/.test(next));
    const base = new URL(response.collectionUrl);
    const url = new URL(next, base);
    check(url.origin === base.origin && url.pathname === base.pathname && !url.username && !url.password && !url.hash);
    const allowed = family === 'v1' ? ['start', 'limit', 'expand'] : ['cursor', 'limit', 'sort'];
    for (const key of url.searchParams.keys()) check(allowed.includes(key) && url.searchParams.getAll(key).length === 1);
    if (url.searchParams.has('limit')) check(url.searchParams.get('limit') === '100');
    if (url.searchParams.has('sort')) check(url.searchParams.get('sort') === 'child-position');
    if (url.searchParams.has('expand')) check(url.searchParams.get('expand') === 'space,version,ancestors');
    if (family === 'v1') {
      const value = url.searchParams.get('start');
      check(typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value));
      const offset = Number(value); check(Number.isSafeInteger(offset) && offset === start + count && offset > start);
      return offset;
    }
    const cursor = url.searchParams.get('cursor');
    check(typeof cursor === 'string' && cursor.length > 0 && Buffer.byteLength(cursor) <= 2048);
    return cursor;
  };
  const fromBody = rawNext === undefined ? undefined : parse(rawNext);
  const fromHeader = headerNext === undefined ? undefined : parse(headerNext);
  if (fromBody !== undefined && fromHeader !== undefined) check(fromBody === fromHeader);
  const next = fromBody ?? fromHeader;
  if (next !== undefined) { check(count > 0 && !seen.has(next)); seen.add(next); }
  return next;
}

async function children(parent, scope, read, exclude) {
  const pageId = parent.id; const family = scope.family;
  const all = []; const ids = new Set(); const seen = new Set();
  let start = 0; let cursor;
  for (let n = 0; n < 20; n++) {
    const response = await read({ kind: 'copyChildren', family, pageId, ...(family === 'v1' ? { start } : cursor === undefined ? {} : { cursor }) });
    const data = response.data;
    check(Array.isArray(data?.results) && data.results.length <= 100);
    if (family === 'v1') check(data.start === start && data.size === data.results.length && data.limit === 100);
    for (const child of data.results) {
      id(child.id); text(child.title);
      check(child.type === undefined || child.type === 'page');
      if (child.parentId !== undefined) check(child.parentId === pageId);
      if (child.ancestors !== undefined) {
        const space = family === 'v2' ? scope.spaces[0] : undefined;
        check(same(ancestry(child.ancestors, child.id, { space }), [...parent.ancestorIds, pageId]));
      }
      if (child.space?.key !== undefined) check(child.space.key === parent.spaceKey);
      if (family === 'v2') checkSpaceClaims(child, scope.spaces[0]);
      check(child.id !== pageId && !ids.has(child.id)); ids.add(child.id);
      if (!exclude(child.title)) all.push({ id: child.id, title: child.title });
    }
    const next = continuation(response, family, start, data.results.length, seen);
    if (next === undefined) {
      // Neither family's full response without continuation proves exhaustion.
      check(data.results.length < 100);
      return all;
    }
    if (family === 'v1') start = next; else cursor = next;
  }
  fail('COPY_COLLECTION_LIMIT');
}

function reader(connection, signal, deadline) {
  return async spec => {
    phase(signal);
    const result = await connection.read(spec, { deadline });
    phase(signal);
    return result;
  };
}
function rowFor(page, depth, normalized) {
  const newTitle = page.facts.id === normalized.sourcePageId ? normalized.title ?? `${page.facts.title}${normalized.copySuffix}` : page.facts.title;
  text(newTitle);
  return { ...page.facts, itemKey: page.facts.id, childIds: [], depth, storageSha256: page.storageSha256, newTitle };
}

async function plan(raw, connection, signal) {
  const normalized = normalizePlanInput(raw);
  check(normalized.operation === 'copy_tree');
  const read = reader(connection, signal); const exclude = excludeFor(normalized);
  const scope = await endpoints(normalized, connection, read);
  const { family } = scope;
  const destination = await pageFacts(await read({ kind: 'copyPage', family, pageId: normalized.targetParentId }),
    normalized.targetParentId, connection, read, scope, false);
  check(!destination.facts.ancestorIds.includes(normalized.sourcePageId));
  const root = await pageFacts(await read({ kind: 'copyPage', family, pageId: normalized.sourcePageId, storage: true }),
    normalized.sourcePageId, connection, read, scope);
  const claim = ancestryClaims(); claim(root.facts); claim(destination.facts);
  const rows = []; const visited = new Set();
  async function visit(page, depth, parent) {
    claim(page.facts);
    check(!visited.has(page.facts.id) && rows.length < 100, 'COPY_PAGE_LIMIT'); visited.add(page.facts.id);
    check(same(page.scope, root.scope));
    if (parent) check(same(page.facts.ancestorIds, [...parent.ancestorIds, parent.id]));
    const row = rowFor(page, depth, normalized); rows.push(row);
    if (depth >= normalized.maxDepth) return;
    const included = await children(row, root.scope, read, exclude);
    row.childIds = included.map(child => child.id);
    for (const child of included) {
      check(!visited.has(child.id) && rows.length < 100, 'COPY_PAGE_LIMIT');
      const page = await pageFacts(await read({ kind: 'copyPage', family, pageId: child.id, storage: true }), child.id, connection, read, scope);
      check(page.facts.title === child.title);
      await visit(page, depth + 1, row);
    }
  }
  await visit(root, 0);
  return connection.guardCopyDraft({ scope: root.scope, rows, destination: destination.facts });
}

async function recheck({ normalized: raw, draft }, { rows }, connection, signal) {
  const normalized = normalizePlanInput(raw);
  check(normalized.operation === 'copy_tree' && same(rows, draft.rows), 'ITEM_CHANGED');
  connection.guardCopyDraft(draft);
  const claim = ancestryClaims(); claim(draft.destination); rows.forEach(claim);
  const read = reader(connection, signal); const family = draft.scope.family; const exclude = excludeFor(normalized);
  await endpoints(normalized, connection, read, draft.scope);
  const destination = await pageFacts(await read({ kind: 'copyPage', family, pageId: normalized.targetParentId }),
    normalized.targetParentId, connection, read, draft.scope, false);
  check(same(destination.scope, draft.scope) && same(destination.facts, draft.destination), 'ITEM_CHANGED');
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const row of rows) {
    const page = await pageFacts(await read({ kind: 'copyPage', family, pageId: row.id, storage: true }), row.id, connection, read, draft.scope);
    check(same(page.scope, draft.scope), 'SCOPE_CHANGED');
    const live = rowFor(page, row.depth, normalized);
    if (row.depth < normalized.maxDepth) {
      const included = await children(row, draft.scope, read, exclude);
      // Only compare IDs/titles. Never follow live child IDs, even on drift.
      check(same(included, row.childIds.map(childId => ({ id: childId, title: byId.get(childId)?.title }))), 'ITEM_CHANGED');
      live.childIds = included.map(child => child.id);
    }
    check(same(live, row), 'ITEM_CHANGED');
  }
  // Private frozen snapshot: no body or authorization in the public marker.
  const state = Object.freeze({ family });
  const snapshot = JSON.parse(JSON.stringify({ normalized, draft }), (_key, value) =>
    value !== null && typeof value === 'object' ? Object.freeze(value) : value);
  runs.set(state, { ...snapshot, created: new Map(), index: 0, busy: false, halted: false });
  return state;
}

function creationProof(raw, family, expected, storageDigest) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'UNVERIFIED');
  const present = (key, value) => { if (Object.hasOwn(raw, key)) check(same(raw[key], value), 'UNVERIFIED'); };
  present('id', expected.id); present('type', 'page'); present('status', 'current'); present('title', expected.title);
  present('parentId', expected.parentId);
  if (raw.parentType != null) check(raw.parentType === 'page', 'UNVERIFIED');
  if (Object.hasOwn(raw, 'version')) check(Number.isSafeInteger(raw.version?.number) && raw.version.number > 0, 'UNVERIFIED');
  if (Object.hasOwn(raw, '_links')) check(raw._links && typeof raw._links === 'object' && !Array.isArray(raw._links)
    && raw._links.next === undefined, 'UNVERIFIED');
  if (Object.hasOwn(raw, 'ancestors')) {
    const space = family === 'v2' ? { id: expected.spaceId, key: expected.spaceKey } : undefined;
    const ids = ancestry(raw.ancestors, expected.id, { space, requireType: family === 'v2', code: 'UNVERIFIED' });
    check(same(ids, expected.ancestorIds), 'UNVERIFIED');
  }
  if (Object.hasOwn(raw, 'space')) {
    check(raw.space?.key === expected.spaceKey, 'UNVERIFIED');
    if (family === 'v2' && Object.hasOwn(raw.space, 'id')) check(raw.space.id === expected.spaceId, 'UNVERIFIED');
  }
  if (Object.hasOwn(raw, 'body')) {
    const storage = raw.body?.storage;
    check(storage?.representation === 'storage' && typeof storage.value === 'string'
      && Buffer.from(storage.value).toString('utf8') === storage.value && storageDigest(storage.value) === expected.storageSha256, 'UNVERIFIED');
  }
  if (family === 'v2') present('spaceId', expected.spaceId);
  return ['id', 'status', 'title', ...(family === 'v1' ? ['type', 'space', 'ancestors'] : ['spaceId', 'parentId'])]
    .every(key => Object.hasOwn(raw, key));
}

async function executeItem({ item, state, connection, clock, signal, requestPermit, recordEvidence, progress }) {
  const run = runs.get(state);
  if (!run || run.halted || run.busy || !same(item, run.draft.rows[run.index])) {
    if (run) run.halted = true;
    fail('ITEM_CHANGED');
  }
  run.busy = true;
  try {
    phase(signal);
    const { draft, normalized, created, index } = run;
    // In a root-first DFS, any non-root next row at the same or lesser depth
    // begins the next included sibling branch (possibly of an ancestor).
    if (index > 0 && item.depth <= draft.rows[index - 1].depth && normalized.delayMs > 0) {
      progress?.('pacing');
      await clock.sleep(normalized.delayMs, signal);
      phase(signal);
    }
    const deadline = clock.monoMs() + ITEM_MS;
    const read = reader(connection, signal, deadline);
    const family = draft.scope.family;
    const parent = index === 0 ? draft.destination : created.get(item.parentId);
    let page; let parentFacts;
    try {
      check(parent, 'ITEM_CHANGED');
      // Check all distinct endpoints without body/hierarchy first. A moved
      // item or a moved previously created parent stops the entire row.
      await endpoints(normalized, connection, read, draft.scope);
      if (item.id !== normalized.sourcePageId) await identityInScope(item.id, connection, read, draft.scope);
      if (parent.id !== normalized.targetParentId) await identityInScope(parent.id, connection, read, draft.scope);
      const destination = await pageFacts(await read({ kind: 'copyPage', family, pageId: draft.destination.id }),
        draft.destination.id, connection, read, draft.scope, false);
      check(same(destination.scope, draft.scope), 'SCOPE_CHANGED');
      check(same(destination.facts, draft.destination), 'ITEM_CHANGED');
      if (index === 0) parentFacts = destination.facts;
      else {
        const liveParent = await pageFacts(await read({ kind: 'copyPage', family, pageId: parent.id }), parent.id, connection, read, draft.scope, false);
        check(same(liveParent.scope, draft.scope), 'SCOPE_CHANGED');
        const { version, ...location } = liveParent.facts;
        const { version: confirmedVersion, ...confirmed } = parent;
        check(same(location, confirmed) && (confirmedVersion === undefined || version === confirmedVersion), 'ITEM_CHANGED');
        parentFacts = liveParent.facts;
      }
      page = await pageFacts(await read({ kind: 'copyPage', family, pageId: item.id, storage: true }), item.id, connection, read, draft.scope, true, true);
      check(same(page.scope, draft.scope), 'SCOPE_CHANGED');
      const live = rowFor(page, item.depth, normalized);
      if (item.depth < normalized.maxDepth) {
        const included = await children(item, draft.scope, read, excludeFor(normalized));
        const byId = new Map(draft.rows.map(row => [row.id, row]));
        check(same(included, item.childIds.map(id => ({ id, title: byId.get(id)?.title }))), 'ITEM_CHANGED');
        live.childIds = included.map(child => child.id);
      }
      check(same(live, item), 'ITEM_CHANGED');
      phase(signal);
      check(clock.monoMs() < deadline, 'DEADLINE');
    } catch (error) {
      phase(signal);
      if (error?.code === 'SCOPE_CHANGED') {
        await recordEvidence({ event: 'not_sent', reason: 'ITEM_CHANGED' });
        throw error;
      }
      const reason = error?.code === 'DEADLINE' ? 'DEADLINE' : error?.code === 'COPY_READ_FAILED' ? 'READ_FAILED' : 'ITEM_CHANGED';
      await recordEvidence({ event: 'not_sent', reason });
      fail(reason);
    }
    const parentId = parentFacts.id;
    const permit = await requestPermit({ parentId });
    let send; let dispatch;
    try { send = connection.bindCopy(permit, { item, scope: draft.scope, parentId, storage: page.storage, deadline }); }
    catch {
      await recordEvidence({ event: 'not_sent', reason: 'ADAPTER_REFUSED' });
      fail('ADAPTER_REFUSED');
    }
    // Only the already checked immutable string reaches this single dispatch.
    page = undefined;
    try { dispatch = await send(); }
    catch {
      await recordEvidence({ event: 'settled', outcome: 'unknown', reason: 'RESPONSE_LOST' });
      fail('RESPONSE_LOST');
    } finally { send = undefined; }
    if (!dispatch.sent) {
      await recordEvidence({ event: 'not_sent', reason: dispatch.reason });
      fail(dispatch.reason);
    }
    const http = dispatch.httpStatus === undefined ? {} : { httpStatus: dispatch.httpStatus };
    const knownIds = new Set([draft.destination.id, ...draft.destination.ancestorIds,
      ...draft.rows.flatMap(row => [row.id, ...row.ancestorIds]), ...[...created.values()].map(row => row.id)]);
    const candidate = dispatch.data?.id;
    const newId = typeof candidate === 'string' && /^[1-9][0-9]{0,31}$/.test(candidate) && !knownIds.has(candidate) ? candidate : undefined;
    let confirmed;
    try {
      phase(signal);
      check(clock.monoMs() < deadline, 'DEADLINE');
      check(!dispatch.rejected && dispatch.httpStatus >= 200 && dispatch.httpStatus < 300 && newId, 'UNVERIFIED');
      const expected = { id: newId, type: 'page', status: 'current', title: item.newTitle, spaceKey: item.spaceKey,
        parentId, ancestorIds: [...parentFacts.ancestorIds, parentId] };
      const proofFacts = { ...expected, spaceId: draft.scope.spaces[0].id, storageSha256: item.storageSha256 };
      const storageDigest = connection.digestStorage ?? digest;
      const complete = creationProof(dispatch.data, family, proofFacts, storageDigest);
      if (complete) confirmed = { ...expected, ...(dispatch.data.version ? { version: dispatch.data.version.number } : {}) };
      else {
        // Only missing evidence may be filled in. Contradictory response fields
        // above are terminal, never repaired by a second response.
        const response = await read({ kind: 'copyPage', family, pageId: newId });
        creationProof(response.data, family, proofFacts, storageDigest);
        const proof = await pageFacts(response, newId, connection, read, draft.scope, false);
        const { version, ...location } = proof.facts;
        check(same(proof.scope, draft.scope) && same(location, expected)
          && (dispatch.data.version === undefined || version === dispatch.data.version.number), 'UNVERIFIED');
        confirmed = { ...expected, version };
      }
      phase(signal);
      check(clock.monoMs() < deadline, 'DEADLINE');
    } catch {
      const reason = signal?.aborted ? 'ABORTED' : 'UNVERIFIED';
      await recordEvidence({ event: 'settled', outcome: 'unknown', reason, ...http, ...(newId ? { newId } : {}) });
      fail(reason);
    }
    dispatch = undefined;
    await recordEvidence({ event: 'settled', outcome: 'created', newId, ...http });
    phase(signal);
    check(!run.halted, 'ITEM_CHANGED');
    // The callback resolves only after the host's final recorded ACK.
    created.set(item.id, confirmed);
    run.index++;
  } catch (error) {
    run.halted = true;
    throw error;
  } finally { run.busy = false; }
}

module.exports = { plan, recheck, executeItem };
