const crypto = require('crypto');
const { normalizePlanInput, parseApplyInput, sealPlan, deriveApproval, phraseFor,
  publicPlan, assertPlan, assertApproval } = require('../lib/pi/bulk/contract');
const { createBulkStore } = require('../lib/pi/bulk/store');

const clone = value => JSON.parse(JSON.stringify(value));
function factsOnly(row) {
  const result = { ...row }; delete result.itemKey; delete result.childIds; return result;
}
const owner = { sessionId: 'session', projectRoot: '/project' };
const policy = { spaces: ['DOC'], limits: { maxBodyBytes: 1048576, maxPropertyBytes: 262144,
  maxAttachmentFiles: 10, maxAttachmentFileBytes: 26214400, maxAttachmentTotalBytes: 104857600 } };
const scope = { instanceLabel: 'Docs', apiBase: 'https://docs.example/wiki/rest/api', family: 'v1',
  deploymentKey: 'dc-7.13.8', authBinding: 'a'.repeat(64), spaces: [{ key: 'DOC' }] };
function page(id, parentId = null, childIds = []) {
  return { itemKey: id, id, type: 'page', status: 'current', title: `Page ${id}`, spaceKey: 'DOC', parentId, version: 1, childIds };
}
function fixture() {
  return { planId: 'plan-1', issuedAt: 1000, normalized: clone(normalizePlanInput({ operation: 'trash', pageIds: ['301', '302', '303'] })),
    draft: { scope: clone(scope), rows: [page('301', null, ['302', '303']), page('302', '301'), page('303', '301')] }, policy: clone(policy) };
}
const invalid = fn => expect(fn).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
function copyFixture() {
  const facts = id => factsOnly(page(id));
  return { planId: 'copy', issuedAt: 1000, policy: clone(policy),
    normalized: clone(normalizePlanInput({ operation: 'copy_tree', sourcePageId: '1', targetParentId: '9' })),
    draft: { scope: clone(scope), destination: { ...facts('9'), ancestorIds: [] }, rows: [
      { ...page('1', null, ['2']), ancestorIds: [], depth: 0, storageSha256: 'b'.repeat(64), newTitle: 'Page 1 (Copy)' },
      { ...page('2', '1'), ancestorIds: ['1'], depth: 1, storageSha256: 'c'.repeat(64), newTitle: 'Page 2' },
    ] } };
}
function purgeFixture() {
  const facts = factsOnly(page('1'));
  return { planId: 'purge', issuedAt: 1000, policy: clone(policy),
    normalized: clone(normalizePlanInput({ operation: 'purge_versions', pageId: '1' })),
    draft: { scope: clone(scope), rows: [{ itemKey: 'snapshot-two', pageId: '1', number: 2 }, { itemKey: 'snapshot-one', pageId: '1', number: 1 }],
      keeper: { itemKey: 'snapshot-current', number: 3, page: { ...facts, version: 3 } } } };
}

test('copy_and_purge_bind_exact_facts_and_do_not_accept_selection_or_leak_tokens', () => {
  const copy = sealPlan(copyFixture());
  const approved = deriveApproval(copy);
  expect(approved).not.toHaveProperty('selectedIds');
  expect(approved.rows.map(r => r.itemKey)).toEqual(['1', '2']);
  expect(phraseFor(copy, approved)).toMatch(/^COPY 2 PAGES FROM 1 TO 9 [A-F0-9]{8}$/);
  invalid(() => deriveApproval(copy, ['1']));
  const purge = sealPlan(purgeFixture());
  const run = deriveApproval(purge);
  expect(run.keeper.number).toBe(3);
  expect(run).not.toHaveProperty('selectedIds');
  expect(phraseFor(purge, run)).toMatch(/^PURGE 2 VERSIONS FROM 1 [A-F0-9]{8}$/);
  expect(publicPlan(purge).items).toEqual([{ pageId: '1', number: 2, label: 'v2' }, { pageId: '1', number: 1, label: 'v1' }]);
  expect(JSON.stringify(publicPlan(purge))).not.toContain('snapshot-');
  for (const make of [copyFixture, purgeFixture]) {
    const args = make(); const plan = sealPlan(args);
    const changed = clone(plan); changed.normalized.operation = 'trash';
    expect(() => assertPlan(changed)).toThrow();
    expect(() => assertApproval(plan, { ...clone(deriveApproval(plan)), keeper: {} })).toThrow();
  }
  for (const make of [copyFixture, purgeFixture]) {
    const plan = sealPlan(make()); const run = deriveApproval(plan);
    for (const key of Object.keys(plan.normalized)) {
      const changed = clone(plan);
      changed.normalized[key] = typeof changed.normalized[key] === 'number' ? changed.normalized[key] + 1 : `${changed.normalized[key]}changed`;
      expect(() => assertPlan(changed)).toThrow();
      expect(() => assertApproval(changed, run)).toThrow();
    }
    if (plan.draft.keeper) {
      const changed = clone(plan); changed.draft.keeper.itemKey = 'other-current';
      expect(() => assertPlan(changed)).toThrow();
      expect(() => assertApproval(changed, run)).toThrow();
    }
  }
  for (const mutate of [a => { a.draft.rows[1].depth = 0; }, a => { a.draft.rows.reverse(); },
    a => { a.draft.destination.ancestorIds = ['1']; },
    a => { a.normalized.targetParentId = '2'; a.draft.destination.id = '2'; },
    a => { a.draft.rows[0].storageSha256 = 'bad'; },
    a => { a.draft.rows[0].newTitle = 'wrong'; }, a => { a.draft.rows[1].ancestorIds = []; }]) {
    const args = copyFixture(); mutate(args); invalid(() => sealPlan(args));
  }
  for (const mutate of [a => { a.draft.rows[0].itemKey = a.draft.keeper.itemKey; }, a => { a.draft.rows.reverse(); },
    a => { a.draft.rows = []; }, a => { a.draft.keeper.page.version++; }, a => { a.draft.rows[0].pageId = '2'; }]) {
    const args = purgeFixture(); mutate(args); invalid(() => sealPlan(args));
  }
});

test('closed_canonical_facts_budgets_and_sorted_key_digests', () => {
  const args = fixture();
  args.policy.spaces = ['DOC', 'DOC'];
  invalid(() => sealPlan({ ...args, policy: { ...args.policy, spaces: ['doc'] } }));
  invalid(() => sealPlan({ ...args, policy: { ...args.policy, spaces: [' DOC '] } }));
  const plan = sealPlan(args);
  expect(plan.policy.spaces).toEqual(['DOC']);
  const reversed = Object.fromEntries(Object.entries(fixture()).reverse());
  expect(sealPlan(reversed).planDigest).toBe(sealPlan(fixture()).planDigest);
  for (const mutate of [a => { a.draft.rows[0].title = 'é'.repeat(513); }, a => { a.draft.rows[0].body = 'secret'; },
    a => { a.draft.scope.apiBase = 'https://user:pass@example.com/api'; }, a => { a.draft.scope.apiBase += '?token=secret'; },
    a => { a.draft.scope.instanceLabel = 'bad\u001b[31m'; }, a => { a.draft.scope.spaces = [{ key: 'OTHER' }]; },
    a => { a.policy.spaces = []; }, a => { a.policy.limits.maxBodyBytes = 0; }, a => { a.policy.limits.extra = 1; },
    a => { a.draft.scope.family = 'v2'; }, a => { a.draft.rows[0].version = null; },
    a => { a.draft.rows[0].title = undefined; }]) {
    const bad = fixture(); mutate(bad); invalid(() => sealPlan(bad));
  }
  const huge = copyFixture();
  huge.normalized.targetParentId = '1000'; huge.draft.destination.id = '1000';
  huge.normalized.copySuffix = '';
  huge.draft.rows = Array.from({ length: 100 }, (_, i) => ({ ...page(String(i + 1), i === 0 ? null : '1', i === 0 ? Array.from({ length: 99 }, (_, j) => String(j + 2)) : []),
    title: 'x'.repeat(1024), newTitle: 'x'.repeat(1024), ancestorIds: i === 0 ? [] : ['1'], depth: i === 0 ? 0 : 1, storageSha256: 'b'.repeat(64) }));
  expect(() => sealPlan(huge)).toThrow('Bulk result budget exceeded.');
  const tooMany = copyFixture();
  tooMany.draft.rows = Array.from({ length: 101 }, (_, i) => ({ ...tooMany.draft.rows[0], id: String(i + 1), itemKey: String(i + 1) }));
  invalid(() => sealPlan(tooMany));
});

test('strict_union_and_exact_apply_id', () => {
  const sparse = new Array(1);
  const decorated = ['1']; decorated.extra = 'not-json';
  for (const input of [
    { operation: 'trash', pageIds: sparse }, { operation: 'trash', pageIds: decorated },
    { operation: 'trash', pageIds: ['1', '1'] }, { operation: 'trash', pageIds: ['01'] },
    { operation: 'trash', pageIds: [1] }, { operation: 'trash', pageIds: ['1'], delayMs: 0 },
    { operation: 'purge_versions' }, { operation: 'unknown' },
    { operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', exclude: 'foo,,bar' },
    { operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', delayMs: 10001 },
    { operation: 'purge_versions', pageId: '1', throttleSeconds: 6 },
    { operation: 'trash', pageIds: ['1'], title: undefined }, null, [],
  ]) invalid(() => normalizePlanInput(input));
  expect(normalizePlanInput({ operation: 'copy_tree', sourcePageId: '1', targetParentId: '2' }))
    .toEqual({ operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', maxDepth: 10, delayMs: 100, copySuffix: ' (Copy)' });
  expect(normalizePlanInput({ operation: 'purge_versions', pageId: '1' })).toEqual({ operation: 'purge_versions', pageId: '1', throttleSeconds: 1 });
  expect(normalizePlanInput({ operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', exclude: ' A* , b? ', copySuffix: '' }).exclude).toBe('A*,b?');
  expect(parseApplyInput({ planId: ' a ' })).toBe(' a ');
  expect(parseApplyInput({ planId: ' a \n' })).toBe(' a \n');
  for (const input of [{ planId: ' ' }, { planId: 'a', phrase: 'yes' }, { planId: 'a', selectedIds: ['1'] }, { planId: 'a', targetParentId: '2' }]) invalid(() => parseApplyInput(input));
});

test('seal_and_take_cannot_be_repurposed', () => {
  const args = fixture();
  const plan = sealPlan(args);
  args.draft.rows[0].title = 'changed';
  expect(plan.draft.rows[0].title).toBe('Page 301');
  expect(Object.isFrozen(plan.draft.rows[0].childIds)).toBe(true);
  expect(() => assertPlan(clone(plan))).not.toThrow();
  const approved = deriveApproval(plan, ['301', '302', '303']);
  for (const mutate of [p => { p.normalized.pageIds.reverse(); }, p => { p.draft.scope.authBinding = 'b'.repeat(64); },
    p => { p.draft.rows[1].parentId = null; }, p => { p.expiresAt++; }, p => { p.normalized.operation = 'copy_tree'; },
    p => { p.draft.keeper = { itemKey: 'foreign' }; }, p => { p.policy.limits.maxBodyBytes++; }]) {
    const changed = clone(plan); mutate(changed);
    expect(() => assertPlan(changed)).toThrow();
    expect(() => assertApproval(changed, approved)).toThrow();
  }
  let wall = 1000; let mono = 10; let id = 0;
  const store = createBulkStore({ clock: { wallMs: () => wall, monoMs: () => mono, sleep: async () => {} }, randomId: () => `id-${++id}` });
  const issue = () => store.issue(owner, fixture().normalized, fixture().draft, policy);
  const issued = issue();
  expect(() => store.take({ ...owner, sessionId: 'other' }, issued.planId)).toThrow();
  expect(() => store.take({ ...owner, projectRoot: '/other' }, issued.planId)).toThrow();
  expect(store.take(owner, issued.planId).plan.planId).toBe(issued.planId);
  expect(() => store.take(owner, issued.planId)).toThrow();
  const literal = issue();
  expect(() => store.take(owner, ` ${literal.planId} `)).toThrow();
  expect(store.take(owner, literal.planId)).toEqual({ plan: literal, startDeadlineMonoMs: 300010, observedAt: { wallMs: 1000, monoMs: 10 } });
  for (let i = 0; i < 16; i++) issue();
  expect(issue).toThrow();
  wall += 300000; mono += 300000;
  expect(() => store.take(owner, 'id-3')).toThrow();
  expect(issue).not.toThrow();
  store.clear();
  expect(() => store.take(owner, `id-${id}`)).toThrow();
});

test('trash_approval_binds_exact_child_first_rows', () => {
  const plan = sealPlan(fixture());
  invalid(() => deriveApproval(plan));
  invalid(() => deriveApproval(plan, []));
  invalid(() => deriveApproval(plan, ['301']));
  invalid(() => deriveApproval(plan, ['302', '302']));
  invalid(() => deriveApproval(plan, ['999']));
  const approved = deriveApproval(plan, ['301', '302', '303']);
  // Independently calculated with Python hashlib + json.dumps(sort_keys=True).
  expect(plan.planDigest).toBe('cf9e5ef2df9aeda4f7886e42cb4b9677b9196e60e3d57ed1623ac6a4bc14a85a');
  expect(approved.approvalDigest).toBe('494188c0970039f2a3171564900b1df82e62f22b84bd388a2766d60483a49376');
  expect(approved.rows.map(row => row.itemKey)).toEqual(['302', '303', '301']);
  expect(approved.selectedIds).toEqual(['301', '302', '303']);
  expect(() => assertApproval(plan, clone(approved))).not.toThrow();
  expect(phraseFor(plan, approved)).toBe('TRASH 3 PAGES IN DOC 494188C0');
  expect(phraseFor(plan, deriveApproval(plan, ['302']))).not.toBe(phraseFor(plan, approved));
  for (const mutate of [a => { a.rows.reverse(); }, a => { a.operation = 'copy_tree'; }, a => { a.expiresAt++; }, a => { a.rows[0].title = 'changed'; }, a => { a.selectedIds.pop(); }]) {
    const changed = clone(approved); mutate(changed);
    expect(() => assertApproval(plan, changed)).toThrow();
  }
  const exposed = publicPlan(plan);
  expect(exposed.items[0].title).toBe('Page 301');
  expect(JSON.stringify(exposed)).not.toContain('authBinding');
  expect(JSON.stringify(exposed)).not.toContain(scope.authBinding);
  expect(exposed).not.toHaveProperty('planDigest');
});

test('rejects_inconsistent_duplicate_and_cyclic_drafts_but_unknown_children_only_block_selection', () => {
  for (const mutate of [a => { a.draft.rows[1].parentId = '303'; },
    a => { a.draft.rows[0].childIds.push('302'); }, a => { a.draft.rows.push(clone(a.draft.rows[0])); },
    a => { a.draft.rows[0].parentId = '302'; a.draft.rows[1].childIds = ['301']; }]) {
    const args = fixture(); mutate(args); expect(() => sealPlan(args)).toThrow();
  }
  const overflow = fixture();
  overflow.draft.rows[0].childIds = ['302', '303', ...Array.from({ length: 19 }, (_, i) => String(i + 500))];
  invalid(() => sealPlan(overflow));
  const args = fixture(); args.draft.rows[0].childIds.push('999');
  const plan = sealPlan(args);
  expect(() => deriveApproval(plan, ['302'])).not.toThrow();
  invalid(() => deriveApproval(plan, ['301', '302', '303']));
});

test('absolute_ancestry_and_allowlist_are_byte_bounded_not_copy_count_bounded', () => {
  const args = copyFixture();
  const ancestors = Array.from({ length: 101 }, (_, i) => String(i + 100));
  args.draft.rows[0].ancestorIds = ancestors; args.draft.rows[0].parentId = '200';
  args.draft.rows[1].ancestorIds = [...ancestors, '1'];
  args.policy.spaces = ['DOC', ...Array.from({ length: 101 }, (_, i) => `SPACE_${i}`)];
  expect(() => sealPlan(args)).not.toThrow();
  const mixed = fixture(); mixed.policy.spaces.push('OTHER'); mixed.draft.scope.spaces.push({ key: 'OTHER' });
  invalid(() => sealPlan(mixed));
});

test('take_returns_original_private_monotonic_deadline_not_a_restarted_ttl', () => {
  let wall = 1000; let mono = 100;
  const store = createBulkStore({ clock: { wallMs: () => wall, monoMs: () => mono }, randomId: () => 'private-clock' });
  const plan = store.issue(owner, fixture().normalized, fixture().draft, policy);
  wall = 1100; mono = 200100;
  const taken = store.take(owner, plan.planId);
  expect(taken).toEqual({ plan, startDeadlineMonoMs: 300100, observedAt: { wallMs: 1100, monoMs: 200100 } });
  expect(Object.isFrozen(taken)).toBe(true);
  expect(Object.isFrozen(taken.observedAt)).toBe(true);
  expect(taken.plan).not.toHaveProperty('observedAt');
  expect(taken.plan).not.toHaveProperty('startDeadlineMonoMs');
  expect(deriveApproval(taken.plan, ['302'])).not.toHaveProperty('startDeadlineMonoMs');
});

test('take_observation_is_the_actual_consumption_sample_without_an_extra_clock_read', () => {
  const wallMs = jest.fn().mockReturnValueOnce(1000).mockReturnValueOnce(2000).mockReturnValue(1999);
  const monoMs = jest.fn().mockReturnValueOnce(10).mockReturnValueOnce(100).mockReturnValue(99);
  const store = createBulkStore({ clock: { wallMs, monoMs }, randomId: () => 'observed-clock' });
  const plan = store.issue(owner, fixture().normalized, fixture().draft, policy);
  const taken = store.take(owner, plan.planId);
  expect(taken.observedAt).toEqual({ wallMs: 2000, monoMs: 100 });
  expect(wallMs).toHaveBeenCalledTimes(2); expect(monoMs).toHaveBeenCalledTimes(2);
  expect(Object.isFrozen(taken.observedAt)).toBe(true);
  expect(deriveApproval(plan, ['302'])).not.toHaveProperty('observedAt');
});

test('non_json_hidden_fields_cannot_bypass_closed_contract_validation', () => {
  const raw = { operation: 'trash' };
  Object.defineProperty(raw, 'pageIds', { value: ['1'] });
  invalid(() => normalizePlanInput(raw));
  const plan = sealPlan(fixture());
  for (const decorate of [
    a => Object.defineProperty(a, 'foreign', { value: 'hidden' }),
    a => { a[Symbol('foreign')] = true; },
    a => { a.rows.extra = true; },
    a => { a.rows[0][Symbol('foreign')] = true; },
  ]) {
    const approved = clone(deriveApproval(plan, ['302'])); decorate(approved);
    invalid(() => assertApproval(plan, approved));
  }
});

test('strict_records_and_arrays_reject_accessors_and_custom_prototypes_without_reading_them', () => {
  let reads = 0;
  const getter = { enumerable: true, get() { reads++; throw new Error('getter executed'); } };
  const raw = { pageIds: ['1'] }; Object.defineProperty(raw, 'operation', getter);
  invalid(() => normalizePlanInput(raw));
  const args = fixture(); Object.defineProperty(args, 'planId', getter);
  invalid(() => sealPlan(args));
  const plan = sealPlan(fixture());
  const approved = clone(deriveApproval(plan, ['302'])); Object.defineProperty(approved, 'selectedIds', getter);
  invalid(() => assertApproval(plan, approved));
  const owning = { projectRoot: '/project' }; Object.defineProperty(owning, 'sessionId', getter);
  invalid(() => createBulkStore().issue(owning, fixture().normalized, fixture().draft, policy));
  expect(reads).toBe(0);
  const custom = ['1']; Object.setPrototypeOf(custom, Object.create(Array.prototype));
  invalid(() => normalizePlanInput({ operation: 'trash', pageIds: custom }));
  const customRows = clone(deriveApproval(plan, ['302'])); Object.setPrototypeOf(customRows.rows, Object.create(Array.prototype));
  invalid(() => assertApproval(plan, customRows));
});

test('malformed_envelope_primitives_fail_before_recursive_serialization', () => {
  const plan = sealPlan(fixture()); const cycle = {}; cycle.self = cycle;
  for (const field of ['v', 'planId', 'issuedAt', 'expiresAt', 'planDigest']) {
    for (const bad of [cycle, undefined, null, NaN, Infinity, Symbol('not-json')]) {
      const received = clone(plan); received[field] = bad;
      invalid(() => assertPlan(received));
    }
  }
  const run = deriveApproval(plan, ['302']);
  for (const field of ['v', 'planId', 'expiresAt', 'planDigest', 'operation', 'approvalDigest']) {
    const received = clone(run); received[field] = cycle;
    invalid(() => assertApproval(plan, received));
  }
  const received = clone(run); received.rows[0].title = cycle;
  invalid(() => assertApproval(plan, received));
});

test('public_labels_strip_bidi_controls_without_changing_bound_facts', () => {
  const args = copyFixture();
  args.draft.scope.instanceLabel = 'Do\u202ecs\u2069';
  args.draft.rows[0].title = 'P\u061cage\u200e'; args.draft.rows[0].newTitle = 'P\u061cage\u200e (Copy)';
  const plan = sealPlan(args); const projection = publicPlan(plan);
  expect(projection.scope.instanceLabel).toBe('Docs');
  expect(projection.items[0]).toMatchObject({ title: 'Page', newTitle: 'Page (Copy)' });
  expect(plan.draft.rows[0].title).toBe('P\u061cage\u200e');
  expect(() => assertPlan(plan)).not.toThrow();
  const purge = purgeFixture(); purge.draft.keeper.page.title = 'H\u202aistory\u202c';
  expect(publicPlan(sealPlan(purge)).keeper.title).toBe('History');
});

test('dependency_diagnostic_names_the_explicit_missing_child', () => {
  const plan = sealPlan(fixture());
  expect(() => deriveApproval(plan, ['301', '303'])).toThrow(/301.*302/);
});

test('child_before_malformed_parent_fails_with_sanitized_invalid_argument', () => {
  for (const ancestorIds of [null, 7, {}]) {
    const args = copyFixture();
    args.draft.rows[0].ancestorIds = ancestorIds;
    args.draft.rows.reverse();
    const received = clone(args); // Exercise malformed, out-of-order JSON data.
    invalid(() => sealPlan(received));
  }
});

test('destination_ancestry_cannot_claim_any_included_source_item', () => {
  const args = copyFixture(); args.draft.destination.ancestorIds = ['2', '8']; args.draft.destination.parentId = '8';
  invalid(() => sealPlan(args));
});

test('sealed_plan_reserves_two_kib_for_init_apply_envelope', () => {
  const args = fixture();
  args.policy.spaces.push(...Array.from({ length: 7780 }, (_, i) => `SPACE_${i}`.padEnd(64, 'X')));
  const candidate = { v: 1, ...args, expiresAt: 301000, planDigest: '0'.repeat(64) };
  const size = Buffer.byteLength(JSON.stringify(candidate));
  expect(size).toBeGreaterThan(512 * 1024 - 2048);
  expect(size).toBeLessThan(512 * 1024 - 256);
  invalid(() => sealPlan(args));
  args.policy.spaces.splice(-40);
  const plan = sealPlan(args);
  expect(Buffer.byteLength(JSON.stringify(plan))).toBeLessThanOrEqual(512 * 1024 - 2048);
  const frame = { v: 1, kind: 'init_apply', runId: 'test-run', seq: 1, plan,
    selectedIds: plan.normalized.pageIds, approvalDigest: deriveApproval(plan, plan.normalized.pageIds).approvalDigest };
  expect(Buffer.byteLength(`${JSON.stringify(frame)}\n`)).toBeLessThanOrEqual(512 * 1024);
});

test('consume_rejects_equality_at_the_same_absolute_monotonic_cutoff_it_returns', () => {
  const origin = 2 ** 58 + 64; let mono = origin;
  const store = createBulkStore({ clock: { wallMs: () => 1000, monoMs: () => mono }, randomId: () => 'cutoff' });
  const plan = store.issue(owner, fixture().normalized, fixture().draft, policy);
  mono = origin + 300000;
  expect(mono - origin).toBeLessThan(300000); // Demonstrates subtraction rounding below TTL.
  expect(() => store.take(owner, plan.planId)).toThrow(expect.objectContaining({ code: 'BULK_PLAN_EXPIRED' }));
});

test('store_enforces_independent_elapsed_expiry_and_observed_clock_rollback', () => {
  let wall = 1000; let mono = 100;
  const store = createBulkStore({ clock: { wallMs: () => wall, monoMs: () => mono, sleep: async () => {} }, randomId: crypto.randomUUID });
  const issue = () => store.issue(owner, fixture().normalized, fixture().draft, policy);
  let plan = issue(); mono += 300000;
  expect(() => store.take(owner, plan.planId)).toThrow();
  plan = issue(); wall--; expect(() => store.take(owner, plan.planId)).toThrow();
  wall = 2000; plan = issue(); wall = 2100; issue(); wall = 2050;
  expect(() => store.take(owner, plan.planId)).toThrow();
});
