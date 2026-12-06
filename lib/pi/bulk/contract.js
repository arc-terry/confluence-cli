const { createHash } = require('node:crypto');

/**
 * @typedef {{operation:'trash',pageIds:string[]} |
 * {operation:'copy_tree',sourcePageId:string,targetParentId:string,maxDepth:number,delayMs:number,copySuffix:string,title?:string,exclude?:string} |
 * {operation:'purge_versions',pageId:string,throttleSeconds:number}} PlanInput
 * @typedef {{id:string,type:'page',status:'current',title:string,spaceKey:string,parentId:string|null,version:number}} PageFacts
 * @typedef {PageFacts & {itemKey:string,childIds:string[]}} TrashRow
 * @typedef {TrashRow & {ancestorIds:string[],depth:number,storageSha256:string,newTitle:string}} CopyRow
 * @typedef {{itemKey:string,pageId:string,number:number}} PurgeRow
 * @typedef {{itemKey:string,number:number,page:PageFacts}} Keeper
 * @typedef {{instanceLabel:string,apiBase:string,family:'v1'|'v2',deploymentKey:string,authBinding:string,spaces:{key:string,id?:string}[]}} Scope
 * @typedef {{spaces:string[],limits:{maxBodyBytes:number,maxPropertyBytes:number,maxAttachmentFiles:number,maxAttachmentFileBytes:number,maxAttachmentTotalBytes:number}}} Policy
 * @typedef {{scope:Scope,rows:(TrashRow|CopyRow|PurgeRow)[],destination?:PageFacts & {ancestorIds:string[]},keeper?:Keeper}} Draft
 * @typedef {{v:1,planId:string,issuedAt:number,expiresAt:number,normalized:PlanInput,draft:Draft,policy:Policy,planDigest:string}} Plan
 * @typedef {{v:1,planId:string,expiresAt:number,planDigest:string,operation:'trash'|'copy_tree'|'purge_versions',rows:(TrashRow|CopyRow|PurgeRow)[],keeper?:Keeper,selectedIds?:string[],approvalDigest:string}} ApprovedRun
 * @typedef {{id:string,title:string,spaceKey:string,parentId:string|null,newTitle?:string} | {pageId:string,number:number,label:string}} PublicItem
 * @typedef {{planId:string,operation:'trash'|'copy_tree'|'purge_versions',expiresAt:number,scope:{instanceLabel:string,spaces:{key:string,id?:string}[]},items:PublicItem[],keeper?:{pageId:string,number:number,label:string,title:string}}} PublicPlan
 */
const TTL = 300000;
const ID = /^[1-9][0-9]{0,31}$/;
const SPACE = /^[A-Za-z0-9_~.@-]{1,64}$/;
const HASH = /^[a-f0-9]{64}$/;
const LIMITS = ['maxBodyBytes', 'maxPropertyBytes', 'maxAttachmentFiles', 'maxAttachmentFileBytes', 'maxAttachmentTotalBytes'];
const PAGE = ['id', 'type', 'status', 'title', 'spaceKey', 'parentId', 'version'];
function fail(message = 'Invalid bulk contract.') { throw Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' }); }
function check(ok, message) { if (!ok) fail(message); }
function object(value, required, optional = []) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  check(Reflect.ownKeys(value).every(k => typeof k === 'string' && [...required, ...optional].includes(k)));
  for (const key of required) check(Object.hasOwn(value, key));
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    check(Object.hasOwn(descriptor, 'value') && descriptor.enumerable && descriptor.value !== undefined);
  }
}
function text(value, max = 1024, empty = false) {
  check(typeof value === 'string' && (empty || value.trim().length > 0) && Buffer.byteLength(value) <= max
    && [...value].every(char => {
      const point = char.codePointAt(0);
      return point >= 32 && !(point >= 127 && point <= 159) && !(point >= 0xd800 && point <= 0xdfff);
    }));
  return value;
}
function id(value) { check(typeof value === 'string' && ID.test(value)); return value; }
function integer(value, min, max = Number.MAX_SAFE_INTEGER) { check(Number.isSafeInteger(value) && value >= min && value <= max); return value; }
function list(value, min, max) {
  check(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length >= min && value.length <= max);
  check(Reflect.ownKeys(value).length === value.length + 1);
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    check(descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable);
  }
  return value;
}
function ids(value, min = 0, max = 100) {
  list(value, min, max).forEach(id); check(new Set(value).size === value.length); return value;
}
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
function digest(value) { return createHash('sha256').update(canonical(value)).digest('hex'); }
function frozen(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
}
function copy(value) { return JSON.parse(canonical(value)); }
function normalizePlanInput(raw) {
  object(raw, ['operation'], ['pageIds', 'sourcePageId', 'targetParentId', 'title', 'maxDepth', 'exclude', 'copySuffix', 'delayMs', 'pageId', 'throttleSeconds']);
  let result;
  switch (raw.operation) {
  case 'trash':
    object(raw, ['operation', 'pageIds']); ids(raw.pageIds, 1, 20);
    result = { operation: 'trash', pageIds: [...raw.pageIds] }; break;
  case 'copy_tree': {
    object(raw, ['operation', 'sourcePageId', 'targetParentId'], ['title', 'maxDepth', 'exclude', 'copySuffix', 'delayMs']);
    result = { operation: 'copy_tree', sourcePageId: id(raw.sourcePageId), targetParentId: id(raw.targetParentId),
      maxDepth: integer(raw.maxDepth ?? 10, 1, 100), delayMs: integer(raw.delayMs ?? 100, 0, 10000),
      copySuffix: text(raw.copySuffix ?? ' (Copy)', 1024, true) };
    if (Object.hasOwn(raw, 'title')) result.title = text(raw.title);
    if (Object.hasOwn(raw, 'exclude')) {
      text(raw.exclude); const patterns = raw.exclude.split(',').map(s => s.trim());
      check(patterns.length <= 20 && patterns.every(Boolean)); result.exclude = patterns.join(',');
    }
    // Null is not an omitted option.
    for (const key of ['maxDepth', 'delayMs', 'copySuffix']) if (Object.hasOwn(raw, key)) check(raw[key] !== null);
    break;
  }
  case 'purge_versions':
    object(raw, ['operation', 'pageId'], ['throttleSeconds']);
    check(raw.throttleSeconds !== null);
    result = { operation: 'purge_versions', pageId: id(raw.pageId), throttleSeconds: integer(raw.throttleSeconds ?? 1, 0, 5) }; break;
  default: fail();
  }
  return frozen(result);
}
function getBulkAction(normalized) {
  switch (normalized.operation) {
  case 'trash': return 'bulk.trash';
  case 'copy_tree': return 'bulk.copy_tree';
  case 'purge_versions': return 'bulk.purge_versions';
  default: fail();
  }
}
function parseApplyInput(raw) {
  object(raw, ['planId']);
  check(typeof raw.planId === 'string' && raw.planId.trim().length > 0);
  return raw.planId; // Exact lookup: this is not an ID normalization endpoint.
}
function normalizePolicy(raw) {
  object(raw, ['spaces', 'limits']); object(raw.limits, LIMITS);
  LIMITS.forEach(k => integer(raw.limits[k], 1));
  list(raw.spaces, 1, Number.MAX_SAFE_INTEGER);
  const spaces = [...new Set(raw.spaces.map(s => { text(s, 64); check(SPACE.test(s)); return s; }))].sort();
  return { spaces, limits: copy(raw.limits) };
}
function validateScope(scope, policy) {
  object(scope, ['instanceLabel', 'apiBase', 'family', 'deploymentKey', 'authBinding', 'spaces']);
  text(scope.instanceLabel, 256); text(scope.apiBase, 2048); text(scope.deploymentKey, 256);
  check(typeof scope.authBinding === 'string' && HASH.test(scope.authBinding));
  check(['v1', 'v2'].includes(scope.family));
  let url; try { url = new URL(scope.apiBase); } catch { fail(); }
  check(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash);
  list(scope.spaces, 1, 1);
  const keys = new Set(); const spaceIds = new Set();
  for (const space of scope.spaces) {
    object(space, ['key'], ['id']); check(typeof space.key === 'string' && SPACE.test(space.key));
    check(!keys.has(space.key) && policy.spaces.includes(space.key)); keys.add(space.key);
    if (scope.family === 'v2') check(Object.hasOwn(space, 'id'));
    if (Object.hasOwn(space, 'id')) { id(space.id); check(!spaceIds.has(space.id)); spaceIds.add(space.id); }
  }
}
function pageFacts(row, scope) {
  id(row.id); check(row.type === 'page' && row.status === 'current'); text(row.title);
  check(scope.spaces.some(s => s.key === row.spaceKey));
  if (row.parentId !== null) id(row.parentId);
  check(row.parentId !== row.id); integer(row.version, 1);
}
function trashOrder(rows, complete) {
  const byId = new Map(rows.map(r => [r.id, r])); const visiting = new Set(); const visited = new Set();
  const claimed = new Set(); const ordered = [];
  for (const row of rows) {
    const parent = byId.get(row.parentId); if (parent) check(parent.childIds.includes(row.id));
    for (const childId of row.childIds) {
      check(!claimed.has(childId)); claimed.add(childId);
      const child = byId.get(childId);
      if (child) check(child.parentId === row.id);
      else check(!complete, `Selected parent ${row.id} requires explicit child ${childId}. Select it or uncheck the parent.`);
    }
  }
  function visit(row) {
    if (visited.has(row.id)) return;
    check(!visiting.has(row.id)); visiting.add(row.id);
    for (const child of rows) if (child.parentId === row.id) visit(child);
    visiting.delete(row.id); visited.add(row.id); ordered.push(row);
  }
  rows.forEach(visit); return ordered;
}
function validateDraft(normalized, draft, policy) {
  const operation = normalized.operation;
  object(draft, ['scope', 'rows'], operation === 'copy_tree' ? ['destination'] : operation === 'purge_versions' ? ['keeper'] : []);
  validateScope(draft.scope, policy);
  list(draft.rows, 1, operation === 'trash' ? 20 : 100);
  const keys = new Set();
  for (const row of draft.rows) {
    if (operation === 'purge_versions') {
      object(row, ['itemKey', 'pageId', 'number']); text(row.itemKey, 256); id(row.pageId);
      check(row.pageId === normalized.pageId); integer(row.number, 1);
    } else {
      object(row, [...PAGE, 'itemKey', 'childIds'], operation === 'copy_tree' ? ['ancestorIds', 'depth', 'storageSha256', 'newTitle'] : []);
      pageFacts(row, draft.scope); check(row.itemKey === row.id); ids(row.childIds, 0, operation === 'trash' ? 20 : 100);
      check(!row.childIds.includes(row.id));
    }
    check(!keys.has(row.itemKey)); keys.add(row.itemKey);
  }
  if (operation === 'trash') {
    check(draft.scope.family === 'v1' && draft.scope.spaces.length === 1);
    check(canonical(draft.rows.map(r => r.id)) === canonical(normalized.pageIds)); trashOrder(draft.rows, false);
  } else if (operation === 'copy_tree') {
    const dest = draft.destination; object(dest, [...PAGE, 'ancestorIds']); pageFacts(dest, draft.scope); ids(dest.ancestorIds, 0, Number.MAX_SAFE_INTEGER);
    check(dest.id === normalized.targetParentId && !keys.has(dest.id) && !dest.ancestorIds.some(ancestorId => keys.has(ancestorId)) && !dest.ancestorIds.includes(dest.id));
    check(dest.parentId === (dest.ancestorIds.at(-1) ?? null));
    // Validate every row's own copy facts before any parent/child cross-reference.
    for (const row of draft.rows) {
      ids(row.ancestorIds, 0, Number.MAX_SAFE_INTEGER); integer(row.depth, 0, normalized.maxDepth); check(typeof row.storageSha256 === 'string' && HASH.test(row.storageSha256)); text(row.newTitle);
      check(row.spaceKey === dest.spaceKey && !row.ancestorIds.includes(row.id) && row.parentId === (row.ancestorIds.at(-1) ?? null));
      check(row.newTitle === (row.id === normalized.sourcePageId ? normalized.title ?? `${row.title}${normalized.copySuffix}` : row.title));
    }
    const byId = new Map(draft.rows.map(r => [r.id, r])); const visited = [];
    function visit(row, depth) {
      check(!visited.includes(row.id)); visited.push(row.id); check(row.depth === depth);
      for (const childId of row.childIds) { const child = byId.get(childId); check(child && child.parentId === row.id); visit(child, depth + 1); }
    }
    for (const row of draft.rows) {
      if (row.id !== normalized.sourcePageId) {
        const parent = byId.get(row.parentId); check(parent && parent.childIds.includes(row.id));
        check(canonical(row.ancestorIds) === canonical([...parent.ancestorIds, parent.id]));
      }
    }
    check(draft.rows[0].id === normalized.sourcePageId); visit(draft.rows[0], 0);
    check(canonical(visited) === canonical(draft.rows.map(r => r.id)));
  } else {
    const keeper = draft.keeper; object(keeper, ['itemKey', 'number', 'page']); text(keeper.itemKey, 256); integer(keeper.number, 1);
    object(keeper.page, PAGE); pageFacts(keeper.page, draft.scope);
    check(keeper.page.id === normalized.pageId && keeper.page.version === keeper.number && !keys.has(keeper.itemKey));
    let previous = keeper.number;
    for (const row of draft.rows) { check(row.number < previous); previous = row.number; }
  }
  // Reserve 4 KiB of bounded terminal evidence per row plus envelope. A later
  // ledger must keep evidence within this reservation; never truncate labels.
  check(Buffer.byteLength(canonical(draft)) + draft.rows.length * 4096 + 8192 <= 512 * 1024, 'Bulk result budget exceeded.');
}
function sealPlan(raw) {
  object(raw, ['planId', 'issuedAt', 'normalized', 'draft', 'policy']);
  const { planId, issuedAt, normalized, draft, policy } = raw;
  text(planId, 1024); integer(issuedAt, 0, Number.MAX_SAFE_INTEGER - TTL);
  const input = normalizePlanInput(normalized); const boundPolicy = normalizePolicy(policy);
  validateDraft(input, draft, boundPolicy);
  const boundDraft = copy(draft); boundDraft.scope.spaces.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const plan = { v: 1, planId, issuedAt, expiresAt: issuedAt + TTL, normalized: input, draft: boundDraft, policy: boundPolicy };
  const sealed = { ...plan, planDigest: digest(plan) };
  // init_apply sends this plan, selected IDs, digest and control fields, not a
  // duplicate of approved rows. Reserve 2 KiB for that bounded envelope.
  check(Buffer.byteLength(canonical(sealed)) + 2048 <= 512 * 1024, 'Bulk init_apply budget exceeded.');
  return frozen(sealed);
}
function assertPlan(plan) {
  object(plan, ['v', 'planId', 'issuedAt', 'expiresAt', 'normalized', 'draft', 'policy', 'planDigest']);
  check(plan.v === 1); text(plan.planId); integer(plan.issuedAt, 0, Number.MAX_SAFE_INTEGER - TTL);
  integer(plan.expiresAt, 0); check(typeof plan.planDigest === 'string' && HASH.test(plan.planDigest));
  const rebuilt = sealPlan({ planId: plan.planId, issuedAt: plan.issuedAt, normalized: plan.normalized, draft: plan.draft, policy: plan.policy });
  assertExact(rebuilt, plan);
}
function deriveApproval(plan, selectedIds) {
  assertPlan(plan);
  const operation = plan.normalized.operation;
  let rows; let selection;
  if (operation === 'trash') {
    ids(selectedIds, 1, 20); const selected = new Set(selectedIds);
    const chosen = plan.draft.rows.filter(r => selected.has(r.id)); check(chosen.length === selectedIds.length);
    selection = chosen.map(r => r.id); rows = trashOrder(chosen, true);
  } else { check(selectedIds === undefined); rows = plan.draft.rows; }
  const approved = { v: 1, planId: plan.planId, expiresAt: plan.expiresAt, planDigest: plan.planDigest, operation, rows: copy(rows) };
  if (selection) approved.selectedIds = selection;
  if (plan.draft.keeper) approved.keeper = copy(plan.draft.keeper);
  return frozen({ ...approved, approvalDigest: digest(approved) });
}
function assertExact(expected, actual) {
  if (Array.isArray(expected)) {
    list(actual, expected.length, expected.length);
    expected.forEach((value, index) => assertExact(value, actual[index]));
  } else if (expected !== null && typeof expected === 'object') {
    object(actual, Object.keys(expected));
    for (const key of Object.keys(expected)) assertExact(expected[key], actual[key]);
  } else check(expected === actual, 'Approval binding mismatch.');
}
function assertApproval(plan, approved) {
  object(approved, ['v', 'planId', 'expiresAt', 'planDigest', 'operation', 'rows', 'approvalDigest'], ['selectedIds', 'keeper']);
  check(approved.v === 1); text(approved.planId); integer(approved.expiresAt, 0);
  check(typeof approved.planDigest === 'string' && HASH.test(approved.planDigest));
  check(typeof approved.approvalDigest === 'string' && HASH.test(approved.approvalDigest));
  check(['trash', 'copy_tree', 'purge_versions'].includes(approved.operation));
  const expected = deriveApproval(plan, approved.selectedIds);
  assertExact(expected, approved);
}
/** The plan argument is required to format the transitively bound copy destination. */
function phraseFor(plan, approved) {
  assertApproval(plan, approved);
  const { approvalDigest } = approved;
  const tag = approvalDigest.slice(0, 8).toUpperCase();
  if (approved.operation === 'trash') return `TRASH ${approved.rows.length} PAGES IN ${approved.rows[0].spaceKey} ${tag}`;
  if (approved.operation === 'copy_tree') return `COPY ${approved.rows.length} PAGES FROM ${approved.rows[0].id} TO ${plan.normalized.targetParentId} ${tag}`;
  check(approved.operation === 'purge_versions');
  return `PURGE ${approved.rows.length} VERSIONS FROM ${approved.keeper.page.id} ${tag}`;
}
function publicLabel(value) { return value.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''); }
function publicPlan(plan) {
  assertPlan(plan);
  const scope = { instanceLabel: publicLabel(plan.draft.scope.instanceLabel), spaces: copy(plan.draft.scope.spaces) };
  const purge = plan.normalized.operation === 'purge_versions';
  const items = plan.draft.rows.map(row => purge ? { pageId: row.pageId, number: row.number, label: `v${row.number}` }
    : { id: row.id, title: publicLabel(row.title), spaceKey: row.spaceKey, parentId: row.parentId, ...(row.newTitle === undefined ? {} : { newTitle: publicLabel(row.newTitle) }) });
  const result = { planId: plan.planId, operation: plan.normalized.operation, expiresAt: plan.expiresAt, scope, items };
  if (purge) result.keeper = { pageId: plan.draft.keeper.page.id, number: plan.draft.keeper.number, label: `v${plan.draft.keeper.number}`, title: publicLabel(plan.draft.keeper.page.title) };
  return frozen(result);
}
module.exports = { getBulkAction, normalizePlanInput, normalizePolicy, parseApplyInput, sealPlan, deriveApproval, phraseFor, publicLabel, publicPlan, assertPlan, assertApproval };
