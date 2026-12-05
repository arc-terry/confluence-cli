// Scenario functions execute in the ESM subprocess's `setup` scope, not Jest.
/* global assert, path, dir, root, jiti, Value, harness, input, scope, page, draft, exact, rejects, framed, deferred, turn, createLedger, createBulkSupervisor, withConfirmation, phraseFor, deriveApproval, spawn */
const { spawnSync } = require('node:child_process');

// Only register against this private stub. No public entrypoint imports/cutover.
const setup = String.raw`
/* global queueMicrotask, AbortController */
import process from 'node:process';
import { setImmediate } from 'node:timers';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createJiti } from 'jiti';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
const require = createRequire(import.meta.url);
const root = process.cwd();
const dir = process.env.PI_TUI_PACKAGE_DIR;
assert.equal(JSON.parse(readFileSync(path.join(dir, 'package.json'))).version, '1.7.0');
const jiti = createJiti(import.meta.url, { fsCache: false, alias: { '@earendil-works/pi-tui': path.join(dir, 'dist/index.js') } });
const { registerBulkTools } = await jiti.import(path.join(root, '.pi/extensions/lib/bulk-tools.ts'));
const { deriveApproval, phraseFor } = require('./lib/pi/bulk/contract');
const { createLedger } = require('./lib/pi/bulk/ledger');
const { createBulkSupervisor } = require('./lib/pi/bulk/supervisor');
const { withConfirmation } = require('./lib/pi/write-authorization');
const { Value } = await import('typebox/value');
const turn = () => new Promise(r => setImmediate(r));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const scope = { instanceLabel: 'Fixture', apiBase: 'https://offline.invalid/rest/api', family: 'v1', deploymentKey: 'fixture', authBinding: 'a'.repeat(64), spaces: [{ key: 'ENG' }] };
const page = id => ({ id, type: 'page', status: 'current', title: 'Untrusted page', spaceKey: 'ENG', parentId: null, version: 1 });
const draft = { scope, rows: ['301','302','303','304'].map(id => ({ ...page(id), itemKey: id, childIds: [] })) };
const input = { operation: 'trash', pageIds: ['301','302','303','304'] };
const exact = plan => { const selectedIds = plan.normalized.operation === 'trash' ? ['303','301','302'] : undefined; return { ...(selectedIds ? { selectedIds } : {}), typedPhrase: phraseFor(plan, deriveApproval(plan, selectedIds)) }; };
function harness(overrides = {}) {
  const env = { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG' };
  const time = { wall: 1000, mono: 20 };
  const clock = { wallMs: () => time.wall, monoMs: () => time.mono };
  const calls = []; const tools = {}; const hooks = {}; let id = 0;
  const ctx = { cwd: root, mode: 'tui', hasUI: true, ui: {}, sessionManager: { getSessionId: () => 'session-one' } };
  const supervisor = { async plan(options) { calls.push(['plan', options]); return draft; }, async apply(options) {
    calls.push(['apply', options]); options.assertPermit();
    return createLedger(options.plan, options.approved).finish('ABORTED', 0);
  } };
  const deps = { env, packageRoot: root, clock, randomId: () => 'plan-' + ++id, supervisor, showReview: async (_ctx, plan) => exact(plan), ...overrides };
  registerBulkTools({ registerTool: t => { assert(!tools[t.name]); tools[t.name] = t; }, on: (name, fn) => { hooks[name] = fn; } }, deps);
  const execute = (name, args, c = ctx, signal, update) => tools['confluence_bulk_' + name].execute('call', args, signal, update, c);
  return { env, time, clock, calls, ctx, tools, hooks, deps, execute, plan: async () => (await execute('plan', input)).details.planId };
}
const rejects = async (fn, code) => assert.rejects(fn, e => !code || e.code === code);
// A complete framed child double: real supervisor, ACK lineage, permits and ledger.
function framed(clock, mode = 'loss', before = () => {}, planDraft = draft) {
  const spawns = []; const frames = [];
  const supervisor = createBulkSupervisor({ packageRoot: root, clock, spawn(exe, argv, opts) {
    const role = opts.env.PI_BULK_ROLE; spawns.push(role);
    const child = new EventEmitter(); let seq = 0; let init; let approved; let index = 0; let closed = false; let purgeAck = false;
    const send = (kind, fields = {}) => child.stdout.write(JSON.stringify({ v: 1, kind, runId: opts.env.PI_BULK_RUN_ID, seq: ++seq, ...fields }) + '\n');
    const close = () => { if (closed) return; closed = true; child.emit('exit', 0, null); child.stdout.end(); child.emit('close', 0, null); };
    const item = fields => ({ approvalDigest: init.approvalDigest, index, itemKey: approved.rows[index].itemKey, ...fields });
    const intent = afterSeq => {
      const row = approved.rows[index];
      const binding = approved.operation === 'purge_versions' ? { pageId: row.pageId, itemKey: row.itemKey, locator: 'stable_number', expectedNumber: row.number } : { pageId: row.id };
      send('intent', item({ binding, afterSeq }));
    };
    child.stdin = new Writable({ write(b, _, done) { const f = JSON.parse(b); frames.push(f); done(); queueMicrotask(() => {
      if (before(f, child, send, close) === false || closed) return;
      if (f.kind === 'init_plan') { send('configured'); send('planned', { draft: planDraft }); send('done'); close(); }
      if (f.kind === 'init_apply') { init = f; approved = deriveApproval(f.plan, f.selectedIds); send('configured'); send('ready', { approvalDigest: f.approvalDigest }); intent(f.seq); }
      if (f.kind === 'permit') {
        if (mode === 'loss' && index === 1) { close(); return; }
        if (approved.operation === 'purge_versions') { purgeAck = f.seq; send('evidence', item({ event: 'purge_ack', permitSeq: f.seq, httpStatus: 204 })); }
        else send('evidence', item({ event: 'settled', outcome: 'trashed', permitSeq: f.seq, httpStatus: 204 }));
      }
      if (f.kind === 'recorded') {
        if (purgeAck) { const permitSeq = purgeAck; purgeAck = false; send('evidence', item({ event: 'purge_absent', permitSeq, afterSeq: f.seq })); }
        else { index++; if (index === approved.rows.length) { send('done'); close(); } else intent(f.seq); }
      }
      if (f.kind === 'abort') close();
    }); } });
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdio = [child.stdin, child.stdout, child.stderr, new PassThrough()];
    child.kill = () => { close(); return true; };
    queueMicrotask(() => send('hello', { role })); return child;
  } });
  return { supervisor, spawns, frames };
}
`;

const cases = {
  async strict_schema_and_runtime_reject_extra_wrong_types_and_operations() {
    const h = harness();
    const invalid = [null, {}, { operation: 'delete', pageIds: ['301'] }, { ...input, extra: true }, { ...input, pageId: '301' },
      { ...input, pageIds: ['301', '301'] }, { ...input, pageIds: [' 301'] }, { ...input, pageIds: ['301' + String.fromCharCode(10)] }, { ...input, pageIds: [301] },
      { operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', maxDepth: 0 },
      { operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', delayMs: 10001 },
      { operation: 'purge_versions', pageId: '1', throttleSeconds: 6 },
      ...['', ' ', 'a,,b', 'a, ,b', 'a,', ',a', Array(21).fill('a').join(',')].map(exclude => ({ operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', exclude }))];
    for (const args of invalid) {
      assert.equal(Value.Check(h.tools.confluence_bulk_plan.parameters, args), false, JSON.stringify(args));
      await rejects(() => h.execute('plan', args));
    }
    for (const args of [input, { operation: 'copy_tree', sourcePageId: '1', targetParentId: '2' }, { operation: 'copy_tree', sourcePageId: '1', targetParentId: '2', exclude: 'a, b ,*.tmp' }, { operation: 'purge_versions', pageId: '1' }]) assert(Value.Check(h.tools.confluence_bulk_plan.parameters, args));
    for (const args of [{}, { planId: '' }, { planId: ' ' }, { planId: 1 }, { planId: 'x', operation: 'trash' }, { planId: 'x', selectedIds: ['1'] }, { planId: 'x', typedPhrase: 'yes' }]) {
      assert.equal(Value.Check(h.tools.confluence_bulk_apply.parameters, args), false);
      await rejects(() => h.execute('apply', args));
    }
    assert.equal(h.calls.length, 0);
  },
  async round1_real_pi_preparation_rejects_raw_input_before_coercion() {
    const { runToolCall } = await import(path.resolve(dir, '../pi-agent-core/dist/agent-loop.js'));
    async function call(h, kind, args) {
      const definition = h.tools['confluence_bulk_' + kind]; let validated = false;
      const tool = { ...definition, execute: (id, input, signal, update) => definition.execute(id, input, signal, update, h.ctx) };
      const toolCall = { type: 'toolCall', id: 'raw-call', name: definition.name, arguments: args };
      const outcome = await runToolCall(toolCall, { tools: [tool], assistantMessage: { role: 'assistant', content: [toolCall] }, context: { messages: [], tools: [tool] }, beforeToolCall() { validated = true; } });
      return { outcome, validated };
    }
    for (const raw of [{ ...input, pageIds: [301,302,303,304] }, { ...input, foreign: true },
      { operation: 'copy_tree', sourcePageId: 301, targetParentId: '900' },
      { operation: 'copy_tree', sourcePageId: '301', targetParentId: 900 },
      { operation: 'copy_tree', sourcePageId: '301', targetParentId: '900', maxDepth: '10' },
      { operation: 'purge_versions', pageId: 301 }]) {
      const h = harness(); const { outcome, validated } = await call(h, 'plan', raw);
      assert.equal(outcome.isError, true); assert.equal(validated, false); assert.equal(h.calls.length, 0);
    }
    const h = harness({ randomId: () => '123' }); const planned = await call(h, 'plan', input);
    assert.equal(planned.outcome.isError, false); assert.equal(planned.validated, true);
    for (const raw of [{ planId: 123 }, { planId: '123', selectedIds: ['301'] }, { planId: '123', foreign: true }]) {
      const { outcome, validated } = await call(h, 'apply', raw);
      assert.equal(outcome.isError, true); assert.equal(validated, false); assert.equal(h.calls.length, 1);
    }
    await call(h, 'apply', { planId: '123' }); assert.equal(h.calls.length, 2);
  },
  async round1_surrogate_schema_and_runtime_parity_preserves_astral_copy_options() {
    const h = harness();
    const { validateToolArguments } = await import(path.resolve(dir, '../pi-ai/dist/utils/validation.js'));
    for (const field of ['title','exclude','copySuffix']) {
      for (const value of [String.fromCharCode(0xd800), String.fromCharCode(0xdc00), 'a' + String.fromCharCode(0xd800) + 'b']) {
        const args = { operation: 'copy_tree', sourcePageId: '301', targetParentId: '900', [field]: value };
        assert.equal(Value.Check(h.tools.confluence_bulk_plan.parameters, args), false, field + ' lone surrogate');
        assert.throws(() => validateToolArguments(h.tools.confluence_bulk_plan, { arguments: args }));
        await rejects(() => h.execute('plan', args), 'INVALID_ARGUMENT');
      }
      const args = { operation: 'copy_tree', sourcePageId: '301', targetParentId: '900', [field]: '🌳漢字' };
      assert.equal(Value.Check(h.tools.confluence_bulk_plan.parameters, args), true);
      assert.deepEqual(validateToolArguments(h.tools.confluence_bulk_plan, { arguments: args }), args);
      // prepareArguments is the real pre-coercion guard, not a codec/default setter.
      assert.equal(h.tools.confluence_bulk_plan.prepareArguments(args), args);
    }
    assert.equal(h.calls.length, 0);
    h.deps.supervisor.plan = async ({ normalized }) => ({ scope, destination: { ...page('900'), ancestorIds: [] }, rows: [{ ...page('301'), itemKey: '301', childIds: [], ancestorIds: [], depth: 0, storageSha256: 'b'.repeat(64), newTitle: normalized.title ?? 'Untrusted page' + normalized.copySuffix }] });
    const result = await h.execute('plan', { operation: 'copy_tree', sourcePageId: '301', targetParentId: '900', title: '🌳漢字', copySuffix: '🌳', exclude: '*🌳*' });
    assert.equal(result.details.items[0].newTitle, '🌳漢字');
  },
  async round1_consumption_sample_is_the_controller_clock_floor() {
    for (const kind of ['wall','mono']) {
      const h = harness(); const id = await h.plan(); h.time.wall = 5000; h.time.mono = 1000;
      let consumption = true;
      h.clock.monoMs = () => {
        const current = h.time.mono;
        if (consumption) { consumption = false; if (kind === 'wall') h.time.wall = 4999; else h.time.mono = 999; }
        return current;
      };
      await rejects(() => h.execute('apply', { planId: id }), 'CLOCK_ROLLBACK');
      assert.equal(h.calls.length, 1);
      await rejects(() => h.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND');
    }
  },
  async round1_last_dialog_sample_reaches_supervisor_without_IPC_disclosure() {
    for (const kind of ['wall','mono']) {
      const h = harness({ showReview: async (_ctx, plan, options) => { h.time.wall = 6000; h.time.mono = 1000; options.clock.wallMs(); return exact(plan); } });
      const wire = framed(h.clock, 'full'); h.deps.supervisor.plan = wire.supervisor.plan;
      h.deps.supervisor.apply = options => {
        assert.deepEqual(options.startClockFloor, { wallMs: 6000, monoMs: 1000 });
        if (kind === 'wall') h.time.wall = 5999; else h.time.mono = 999;
        return wire.supervisor.apply(options);
      };
      const result = await h.execute('apply', { planId: await h.plan() });
      assert.equal(result.details.stopCode, 'CLOCK_ROLLBACK'); assert.equal(result.details.noWriteStarted, true);
      assert.deepEqual(wire.spawns, ['plan']); assert(!wire.frames.some(f => f.kind === 'permit'));
      assert(!JSON.stringify(wire.frames).match(/observedAt|startClockFloor|monoMs|wallMs/));
    }
  },
  async round1_owner_is_rechecked_at_first_and_later_permits() {
    for (const kind of ['session','project']) for (const afterSuccess of [false,true]) {
      const h = harness();
      const wire = framed(h.clock, 'full', f => {
        if (f.kind === (afterSuccess ? 'recorded' : 'init_apply')) {
          if (kind === 'session') h.ctx.sessionManager.getSessionId = () => 'another-session';
          else h.ctx.cwd = '/tmp';
        }
      });
      h.deps.supervisor.plan = wire.supervisor.plan; h.deps.supervisor.apply = wire.supervisor.apply;
      const result = await h.execute('apply', { planId: await h.plan() });
      assert.deepEqual(result.details.rows.map(r => r.status), afterSuccess ? ['TRASHED','NOT ATTEMPTED','NOT ATTEMPTED'] : Array(3).fill('NOT ATTEMPTED'));
      assert.equal(wire.frames.filter(f => f.kind === 'permit').length, afterSuccess ? 1 : 0);
      assert.equal(result.details.stopCode, 'PERMIT_DENIED');
    }
  },
  async plan_is_private_read_only_and_opens_no_ui() {
    const h = harness({ showReview: () => { throw Error('must not show'); } });
    const result = await h.execute('plan', input);
    assert.deepEqual(Object.keys(result.details).sort(), ['expiresAt','items','operation','planId','scope']);
    assert.equal(result.details.items.length, 4);
    assert.match(result.content[0].text, /No writes made/);
    assert.match(result.content[0].text, /human/i);
    for (const secret of ['authBinding', 'apiBase', 'deploymentKey', 'planDigest', 'TRASH 3 PAGES']) assert(!JSON.stringify(result).includes(secret));
    assert.deepEqual(h.calls.map(c => c[0]), ['plan']);
  },
  async public_plan_describes_material_consequences_without_private_purge_keys() {
    for (const operation of ['trash','copy_tree','purge_versions']) {
      const h = harness();
      let args = input;
      if (operation === 'copy_tree') {
        args = { operation, sourcePageId: '301', targetParentId: '900' };
        h.deps.supervisor.plan = async () => ({ scope, destination: { ...page('900'), ancestorIds: [] }, rows: [{ ...page('301'), itemKey: '301', childIds: [], ancestorIds: [], depth: 0, storageSha256: 'b'.repeat(64), newTitle: 'Untrusted page (Copy)' }] });
      }
      if (operation === 'purge_versions') {
        args = { operation, pageId: '301' };
        h.deps.supervisor.plan = async () => ({ scope, rows: [{ itemKey: 'private-old-snapshot', pageId: '301', number: 1 }], keeper: { itemKey: 'private-keeper', number: 2, page: { ...page('301'), version: 2 } } });
      }
      const result = await h.execute('plan', args); const text = result.content[0].text;
      assert.match(text, operation === 'trash' ? /trash only/i : operation === 'copy_tree' ? /no attachments/i : /irreversible/i);
      assert(!JSON.stringify(result).includes('private-old-snapshot')); assert(!JSON.stringify(result).includes('private-keeper'));
    }
  },
  async foreign_owner_does_not_consume_and_exact_lookup_is_not_trimmed() {
    const h = harness(); const id = await h.plan();
    for (const ctx of [{ ...h.ctx, sessionManager: { getSessionId: () => 'foreign' } }, { ...h.ctx, cwd: '/tmp' }]) await rejects(() => h.execute('apply', { planId: id }, ctx), 'BULK_PLAN_NOT_FOUND');
    await rejects(() => h.execute('apply', { planId: ' ' + id }), 'BULK_PLAN_NOT_FOUND');
    await rejects(() => h.execute('apply', { planId: id, typedPhrase: 'forged' }), 'INVALID_ARGUMENT');
    await h.execute('apply', { planId: id }, { ...h.ctx, cwd: root + '/.pi/..' });
    await rejects(() => h.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND');
    assert.equal(h.calls.filter(c => c[0] === 'apply').length, 1);
  },
  async cancelled_forged_selection_and_phrase_consume_without_worker() {
    for (const choice of [undefined, { selectedIds: ['999'], typedPhrase: 'yes' }, { selectedIds: ['301'], typedPhrase: 'TRASH 1' }, { selectedIds: ['301'], typedPhrase: 'yes', approvalDigest: 'forged' }]) {
      const h = harness({ showReview: async () => choice }); const id = await h.plan();
      await rejects(() => h.execute('apply', { planId: id }));
      await rejects(() => h.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND');
      assert.equal(h.calls.length, 1);
    }
  },
  async mismatch_cancellation_and_supervisor_errors_release_both_locks() {
    for (const alter of [s => s + ' ', s => s.toLowerCase(), s => s + String.fromCharCode(10), s => s.slice(0,-1) + (s.at(-1) === 'A' ? 'B' : 'A')]) {
      const h = harness({ showReview: async (_ctx, plan) => { const choice = exact(plan); choice.typedPhrase = alter(choice.typedPhrase); return choice; } });
      const id = await h.plan(); await rejects(() => h.execute('apply', { planId: id }), 'CONFIRMATION_MISMATCH');
      assert.equal(h.calls.length, 1); await withConfirmation(h.ctx, async () => {});
    }
    const h = harness(); const apply = h.deps.supervisor.apply;
    h.deps.supervisor.apply = async () => { throw Object.assign(Error('safe worker failure'), { code: 'SPAWN_FAILED' }); };
    const id = await h.plan(); await rejects(() => h.execute('apply', { planId: id }), 'SPAWN_FAILED');
    h.deps.supervisor.apply = apply;
    await h.execute('apply', { planId: await h.plan() }); await withConfirmation(h.ctx, async () => {});
    const expired = harness(); const old = await expired.plan(); expired.time.wall = 301000;
    await rejects(() => expired.execute('apply', { planId: old }), 'BULK_PLAN_EXPIRED');
    await rejects(() => expired.execute('apply', { planId: old }), 'BULK_PLAN_NOT_FOUND');
  },
  async only_exact_human_choice_reaches_apply_worker() {
    const h = harness(); const id = await h.plan(); await h.execute('apply', { planId: id });
    const options = h.calls[1][1];
    assert.deepEqual(options.approved.rows.map(r => r.id), ['301','302','303']);
    assert.deepEqual(options.approved.selectedIds, ['301','302','303']);
    assert.match(options.approved.approvalDigest, /^[a-f0-9]{64}$/);
    assert.equal(options.startDeadlineMonoMs, 300020);
    assert(!JSON.stringify(options).includes('typedPhrase'));
  },
  async no_tui_or_ui_consumes_before_gate() {
    for (const patch of [{ mode: 'rpc' }, { mode: 'print' }, { hasUI: false }, { ui: undefined }]) {
      const h = harness(); const id = await h.plan(); Object.assign(h.ctx, patch);
      await rejects(() => h.execute('apply', { planId: id }), 'NO_UI');
      await rejects(() => h.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND');
      assert.equal(h.calls.length, 1);
    }
  },
  async write_gates_apply_to_plan_and_are_rechecked_after_review() {
    for (const patch of [{ CONFLUENCE_READ_ONLY: 'true' }, { CONFLUENCE_PI_WRITES: 'false' }, { CONFLUENCE_PI_WRITE_SPACES: '*' }, { CONFLUENCE_PI_MAX_BODY_BYTES: '0' }]) {
      const h = harness(); Object.assign(h.env, patch); await rejects(() => h.plan()); assert.equal(h.calls.length, 0);
      const k = harness({ showReview: async (_ctx, plan) => { Object.assign(k.env, patch); return exact(plan); } });
      const id = await k.plan(); await rejects(() => k.execute('apply', { planId: id })); assert.equal(k.calls.length, 1);
      await rejects(() => k.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND');
    }
    const h = harness(); h.env.CONFLUENCE_PI_WRITE_SPACES = 'OTHER'; await rejects(() => h.plan());
  },
  async policy_equality_not_only_containment_at_every_permit() {
    for (const patch of [{ CONFLUENCE_PI_WRITE_SPACES: 'ENG,ALT' }, { CONFLUENCE_PI_MAX_BODY_BYTES: '100' }, { CONFLUENCE_READ_ONLY: 'true' }]) {
      const h = harness(); const wire = framed(h.clock, 'full', f => { if (f.kind === 'recorded') Object.assign(h.env, patch); });
      h.deps.supervisor.plan = wire.supervisor.plan; h.deps.supervisor.apply = wire.supervisor.apply;
      const result = await h.execute('apply', { planId: await h.plan() });
      assert.deepEqual(result.details.rows.map(r => r.status), ['TRASHED','NOT ATTEMPTED','NOT ATTEMPTED']);
      assert.equal(wire.frames.filter(f => f.kind === 'permit').length, 1);
    }
  },
  async shared_confirmation_lock_prevents_ordinary_overlay_overlap() {
    const h = harness(); const hold = deferred(); const ordinary = withConfirmation(h.ctx, () => hold.promise);
    const id = await h.plan(); await rejects(() => h.execute('apply', { planId: id }), 'CONFIRMATION_BUSY');
    hold.resolve(); await ordinary; assert.equal(h.calls.length, 1);
    await rejects(() => h.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND');
  },
  async concurrent_same_and_different_ids_one_active_apply_through_execution() {
    const hold = deferred(); let entered = false;
    const h = harness({ showReview: async (_ctx, plan) => { entered = true; await hold.promise; return exact(plan); } });
    const a = await h.plan(); const b = await h.plan(); const first = h.execute('apply', { planId: a });
    assert(entered); await rejects(() => h.execute('apply', { planId: a }), 'BULK_PLAN_NOT_FOUND');
    await rejects(() => h.execute('apply', { planId: b }), 'BULK_APPLY_BUSY');
    hold.resolve(); await first; await rejects(() => h.execute('apply', { planId: b }), 'BULK_PLAN_NOT_FOUND');
    const work = deferred(); h.deps.supervisor.apply = async options => { await work.promise; return createLedger(options.plan, options.approved).finish('ABORTED', 0); };
    const c = await h.plan(); const d = await h.plan(); const pending = h.execute('apply', { planId: c }); await turn();
    await rejects(() => h.execute('apply', { planId: d }), 'BULK_APPLY_BUSY');
    work.resolve(); await pending;
  },
  async expiry_and_rollback_after_modal_preserve_original_monotonic_cutoff() {
    for (const change of [h => { h.time.wall = 301000; }, h => { h.time.mono = 300020; }, h => { h.time.wall = 999; }, h => { h.time.mono = 19; }]) {
      const h = harness({ showReview: async (_ctx, plan) => { change(h); return exact(plan); } });
      const id = await h.plan(); await rejects(() => h.execute('apply', { planId: id })); assert.equal(h.calls.length, 1);
      await rejects(() => h.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND');
    }
    const h = harness({ showReview: async (_ctx, plan) => { h.time.mono = 290000; return exact(plan); } });
    h.time.mono = 20; const id = await h.plan(); h.time.mono = 5000; await h.execute('apply', { planId: id });
    assert.equal(h.calls[1][1].startDeadlineMonoMs, 300020);
  },
  async modal_clock_is_nonthrowing_and_observed_faults_are_sticky() {
    for (const fault of ['rollback','mono-expiry']) {
      const h = harness({ showReview: async (_ctx, plan, options) => {
        h.time.wall = fault === 'rollback' ? 999 : 1000;
        if (fault === 'mono-expiry') h.time.mono = 300020;
        assert.doesNotThrow(() => options.clock.wallMs());
        h.time.wall = 1001; h.time.mono = 21;
        options.clock.wallMs(); return exact(plan);
      } });
      const id = await h.plan(); await rejects(() => h.execute('apply', { planId: id }), fault === 'rollback' ? 'CLOCK_ROLLBACK' : 'BULK_PLAN_EXPIRED');
      assert.equal(h.calls.length, 1);
    }
  },
  async lifecycle_clears_store_aborts_review_and_prevents_late_planning_issue() {
    for (const event of ['session_tree','session_shutdown']) {
      const hold = deferred(); const h = harness({ showReview: async () => hold.promise });
      const id = await h.plan(); const other = await h.plan(); const pending = h.execute('apply', { planId: id });
      const stopped = rejects(() => pending); await h.hooks[event]({}, h.ctx); await stopped;
      hold.resolve(); await rejects(() => h.execute('apply', { planId: other }), 'BULK_PLAN_NOT_FOUND'); assert.equal(h.calls.length, 2);
      const planning = deferred(); h.deps.supervisor.plan = async ({ signal }) => { assert(!signal.aborted); await planning.promise; return draft; };
      const late = h.plan(); const rejection = rejects(() => late); await h.hooks[event]({}, h.ctx); planning.resolve(); await rejection;
    }
  },
  async transport_failure_full_ledger_survives_update_and_renderer_errors() {
    const h = harness(); const wire = framed(h.clock);
    h.deps.supervisor.plan = wire.supervisor.plan; h.deps.supervisor.apply = wire.supervisor.apply;
    const updates = []; const result = await h.execute('apply', { planId: await h.plan() }, h.ctx, undefined, partial => { updates.push(partial); throw Error('paint failed'); });
    assert.deepEqual(wire.spawns, ['plan','apply']);
    assert.deepEqual(result.details.rows.map(r => [r.pageId,r.status]), [['301','TRASHED'],['302','UNKNOWN'],['303','NOT ATTEMPTED']]);
    const text = result.content[0].text; for (const line of ['301 TRASHED','302 UNKNOWN','303 NOT ATTEMPTED']) assert(text.includes(line));
    assert(!text.includes('304')); assert(updates.length > 0);
    const component = h.tools.confluence_bulk_apply.renderResult(result, { expanded: true }, {}, { keyText() { throw Error('renderer failed'); } });
    assert(component.render(60).join('\n').includes('301 TRASHED'));
    assert.equal(result.details.rows.length, 3);
  },
  async progress_current_id_is_owned_not_worker_text() {
    const h = harness(); h.deps.supervisor.apply = async options => {
      for (const index of [0, 2, 3, -1, 0.5]) options.onProgress({ phase: 'checking', index, count: 0, total: 3, elapsedMs: 1, currentItemId: '999', title: 'secret' });
      return createLedger(options.plan, options.approved).finish('ABORTED', 0);
    };
    const updates = []; await h.execute('apply', { planId: await h.plan() }, h.ctx, undefined, p => updates.push(p));
    assert.deepEqual(updates.map(p => p.details.currentItemId), ['301','303',undefined,undefined,undefined]);
    for (const u of updates) { assert.deepEqual(Object.keys(u.details).sort(), u.details.currentItemId ? ['currentItemId','operation','progress'] : ['operation','progress']); assert(!JSON.stringify(u).includes('999')); assert(!JSON.stringify(u).includes('secret')); }
  },
  async original_cutoff_survives_startup_and_first_permit_then_expiry_does_not_cut_verification() {
    for (const expireAt of ['startup','after-grant']) {
      const h = harness({ showReview: async (_ctx, plan) => { h.time.mono = 300019; return exact(plan); } });
      const wire = framed(h.clock, 'full', f => {
        if (f.kind === (expireAt === 'startup' ? 'init_apply' : 'permit')) { h.time.wall = 301000; h.time.mono = 300020; }
      });
      h.deps.supervisor.plan = wire.supervisor.plan; h.deps.supervisor.apply = wire.supervisor.apply;
      const result = await h.execute('apply', { planId: await h.plan() });
      const init = wire.frames.find(f => f.kind === 'init_apply'); assert.equal(init.startCutoffWallMs, 1001);
      const permits = wire.frames.filter(f => f.kind === 'permit');
      assert.equal(permits.length, expireAt === 'startup' ? 0 : 3);
      if (permits.length) assert.equal(permits[0].startCutoffWallMs, 1001);
      assert.deepEqual(result.details.rows.map(r => r.status), Array(3).fill(expireAt === 'startup' ? 'NOT ATTEMPTED' : 'TRASHED'));
      assert.equal(result.details.complete, expireAt === 'after-grant');
    }
  },
  async lifecycle_aborts_active_worker_but_preserves_recorded_success() {
    const h = harness(); let shutdown;
    const wire = framed(h.clock, 'full', f => { if (f.kind === 'recorded' && !shutdown) shutdown = h.hooks.session_shutdown({}, h.ctx); });
    h.deps.supervisor.plan = wire.supervisor.plan; h.deps.supervisor.apply = wire.supervisor.apply;
    const result = await h.execute('apply', { planId: await h.plan() }); await shutdown;
    assert.deepEqual(result.details.rows.map(r => r.status), ['TRASHED','NOT ATTEMPTED','NOT ATTEMPTED']);
    assert.match(result.content[0].text, /301 TRASHED/); assert.equal(result.details.stopCode, 'ABORTED');
  },
  async preaborted_calls_spawn_nothing_and_apply_consumes() {
    const h = harness(); const id = await h.plan(); const abort = new AbortController(); abort.abort();
    await rejects(() => h.execute('plan', input, h.ctx, abort.signal), 'ABORTED');
    await rejects(() => h.execute('apply', { planId: id }, h.ctx, abort.signal), 'ABORTED');
    await rejects(() => h.execute('apply', { planId: id }), 'BULK_PLAN_NOT_FOUND'); assert.equal(h.calls.length, 1);
  },
  async hundred_version_maximum_pacing_has_scaled_watchdog_not_five_minutes() {
    const h = harness();
    const purgeDraft = { scope, rows: Array.from({ length: 100 }, (_, i) => ({ itemKey: 'snapshot-' + (100-i), pageId: '301', number: 100-i })), keeper: { itemKey: 'keeper', number: 101, page: { ...page('301'), version: 101 } } };
    let acks = 0;
    const wire = framed(h.clock, 'full', f => {
      if (f.kind === 'recorded' && ++acks % 2 === 0 && acks < 200) { h.time.mono += 34999; h.time.wall += 34999; }
    }, purgeDraft);
    h.deps.supervisor.plan = wire.supervisor.plan; h.deps.supervisor.apply = wire.supervisor.apply;
    const planned = await h.execute('plan', { operation: 'purge_versions', pageId: '301', throttleSeconds: 5 });
    const result = await h.execute('apply', { planId: planned.details.planId });
    assert.equal(result.details.complete, true); assert.equal(result.details.rows.length, 100);
    assert(result.details.rows.every(r => r.status === 'DELETED' && r.verification === 'verified_absent'));
    assert.equal(wire.frames.filter(f => f.kind === 'permit').length, 100);
    assert(result.details.elapsedMs > 300000);
  },
  async version_mismatch_and_cancellation_never_spawn_apply() {
    const h = harness(); const wire = framed(h.clock, 'full', (f, child) => {
      if (f.kind === 'init_plan') child.stdout.write(JSON.stringify({ v: 2, kind: 'configured', runId: f.runId, seq: 2 }) + '\n');
    });
    h.deps.supervisor.plan = wire.supervisor.plan; h.deps.supervisor.apply = wire.supervisor.apply;
    await rejects(() => h.plan(), 'PROTOCOL_FAULT'); assert.deepEqual(wire.spawns, ['plan']);
    const k = harness({ showReview: async () => undefined }); const w = framed(k.clock);
    k.deps.supervisor.plan = w.supervisor.plan; k.deps.supervisor.apply = w.supervisor.apply;
    const id = await k.plan(); await rejects(() => k.execute('apply', { planId: id }), 'CANCELLED'); assert.deepEqual(w.spawns, ['plan']);
  },
  async heartbeat_progress_during_http_gate_and_pacing_is_not_terminal_evidence() {
    const h = harness(); const waiting = []; let release; let progressSeq = 0;
    const wire = framed(h.clock, 'full', (f, child, send) => {
      if ((f.kind === 'permit' && f.index === 0) || (f.kind === 'recorded' && f.index === 0)) {
        const pacing = f.kind === 'recorded';
        child.stdio[3].write(JSON.stringify({ v: 1, kind: 'progress', runId: f.runId, seq: ++progressSeq, phase: pacing ? 'pacing' : 'dispatching', index: pacing ? 1 : 0 }) + '\n');
        release = () => {
          if (pacing) send('intent', { approvalDigest: f.approvalDigest, index: 1, itemKey: '302', binding: { pageId: '302' }, afterSeq: f.seq });
          else send('evidence', { approvalDigest: f.approvalDigest, index: 0, itemKey: '301', event: 'settled', outcome: 'trashed', permitSeq: f.seq, httpStatus: 204 });
        };
        return false;
      }
    });
    // The framed fixture's local cursor normally advances on ACK; intercepting
    // that ACK needs the rest of this test to stop after its next granted row.
    const originalApply = wire.supervisor.apply;
    h.deps.supervisor.plan = wire.supervisor.plan;
    const abort = new AbortController();
    h.deps.supervisor.apply = originalApply;
    const result = await h.execute('apply', { planId: await h.plan() }, h.ctx, abort.signal, partial => {
      if (!partial.details.progress.final && release) {
        waiting.push(partial); const done = release; release = undefined;
        if (waiting.length === 2) { done(); abort.abort(); } else done();
      }
      return Promise.reject(Error('ignored UI rejection'));
    });
    assert.deepEqual(waiting.map(p => [p.details.progress.phase, p.details.currentItemId]), [['dispatching','301'], ['pacing','302']]);
    assert(waiting.every(p => !('rows' in p.details)));
    assert.equal(result.details.rows[0].status, 'TRASHED');
  },
  async default_review_uses_real_pi_permission_overlay_before_worker() {
    const T = await import(path.join(dir, 'dist/index.js'));
    const terminal = { columns: 48, rows: 16, kittyProtocolActive: false,
      start(input) { this.input = input; }, stop() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {}, async drainInput() {} };
    const tui = new T.TuiMainScreen(terminal, true); const editor = new T.Input(); tui.addChild(editor); tui.setFocus(editor); tui.start();
    const h = harness({ showReview: undefined }); let overlays = 0;
    h.ctx.ui.custom = (factory, options) => new Promise((resolve, reject) => {
      overlays++; assert.equal(h.calls.length, 1); assert.equal(options.overlay, true); assert.equal(options.blocked.kind, 'permission');
      let component; let overlay; let panel;
      const done = value => { overlay.hide(); component.dispose(); resolve(value); };
      component = factory(tui, {}, new T.KeybindingsManager(T.TUI_KEYBINDINGS), done);
      const render = component.render.bind(component); component.render = w => { panel = render(w); return panel; };
      overlay = tui.showOverlay(component, options.overlayOptions);
      queueMicrotask(async () => { try {
        const frame = () => { tui.renderNow(true); assert.equal(overlay.getBounds().width, 46); assert(panel.length <= 14); };
        frame(); terminal.input(' '); frame(); terminal.input('\r'); frame();
        const label = panel.indexOf('Type exactly:'); assert(label >= 0);
        const phrase = panel[label + 1]; assert.match(phrase, /^TRASH 1 PAGES IN ENG [A-F0-9]{8}$/);
        await rejects(() => withConfirmation(h.ctx, async () => {}), 'CONFIRMATION_BUSY');
        terminal.input(phrase); frame(); terminal.input('\r');
      } catch (e) { overlay.hide(); component.dispose(); reject(e); } });
    });
    try { await h.execute('apply', { planId: await h.plan() }); assert.equal(overlays, 1); assert.deepEqual(h.calls[1][1].approved.rows.map(r => r.id), ['301']); }
    finally { tui.stop(); }
  },
  async real_worker_adapter_gate_checks_absolute_expiry_before_first_http_write() {
    const records = [];
    // Test-only bootstrap: reuse the inert transport preload, hold the actual
    // RequestGate, and advance only the worker's wall clock after its permit.
    const bootstrap = String.raw`
      const { RequestGate } = require('./lib/request-gate');
      const { writeSync } = require('node:fs');
      const now = Date.now; let offset = 0; Date.now = () => now() + offset;
      const acquire = RequestGate.prototype.acquire;
      RequestGate.prototype.acquire = async function(config) {
        await acquire.call(this, config);
        if (config.method === 'post') {
          await new Promise(resolve => setImmediate(resolve));
          writeSync(4, JSON.stringify(['held-adapter-gate']) + '\n'); offset = 300001;
        }
      };
      require(process.argv[1]);
    `;
    const supervisor = createBulkSupervisor({ packageRoot: root, spawn(exe, argv, opts) {
      assert.deepEqual(argv, [path.join(root, 'lib/pi/bulk/' + opts.env.PI_BULK_ROLE + '-worker.js')]);
      const child = spawn(exe, ['--require', path.join(root, 'tests/fixtures/pi-bulk-copy-preload.cjs'), '--eval', bootstrap, argv[0]], {
        ...opts, env: { ...opts.env, FIXTURE_CASE: 'full', FIXTURE_FAMILY: 'v1' }, stdio: [...opts.stdio, 'pipe'],
      });
      const rec = { trace: '', control: '' }; records.push(rec);
      child.stdio[4].on('data', b => { rec.trace += b; }); child.stdout.on('data', b => { rec.control += b; }); return child;
    } });
    const h = harness({ supervisor, clock: { wallMs: Date.now, monoMs: () => performance.now() } });
    const planned = await h.execute('plan', { operation: 'copy_tree', sourcePageId: '410', targetParentId: '900', delayMs: 0 });
    const result = await h.execute('apply', { planId: planned.details.planId });
    assert.equal(records.length, 2); assert(records[1].trace.includes('held-adapter-gate'));
    const trace = records[1].trace.trim().split('\n').map(JSON.parse); assert(!trace.some(r => r[0] === 'post'));
    assert.deepEqual(result.details.rows.map(r => r.status), ['FAILED','NOT ATTEMPTED','NOT ATTEMPTED','NOT ATTEMPTED']);
    assert.equal(result.details.rows[0].dispatch, 'not_sent'); assert.equal(result.details.noWriteStarted, true);
    assert.equal(result.details.rows[0].reason, 'PLAN_EXPIRED');
    assert(!JSON.stringify(result).includes('private-marker'));
  },
  async helper_import_does_not_add_to_public_inventory() {
    const { createConfluenceExtension } = await jiti.import(path.join(root, '.pi/extensions/confluence-cli.ts'));
    for (const [env, count] of [[{}, 13], [{ CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG' }, 31]]) {
      const registered = [];
      createConfluenceExtension({ env })({ registerTool: tool => registered.push(tool.name) });
      assert.equal(registered.length, count);
      assert(!registered.includes('confluence_bulk_plan')); assert(!registered.includes('confluence_bulk_apply'));
    }
  },
  async real_worker_roles_copy_snapshot_and_trash_results_no_config_or_network() {
    for (const [kind, mode] of [['trash','pin'], ['trash','swap'], ['copy','body-drift'], ['copy','mid-branch'], ['copy','full']]) {
      const records = []; const supervisor = createBulkSupervisor({ packageRoot: root, spawn(exe, argv, opts) {
        assert(records.every(r => r.closed)); const role = opts.env.PI_BULK_ROLE;
        assert.deepEqual(argv, [path.join(root, 'lib/pi/bulk/' + role + '-worker.js')]);
        const child = spawn(exe, ['--require', path.join(root, 'tests/fixtures/pi-bulk-' + (kind === 'trash' ? 'child' : 'copy') + '-preload.cjs'), ...argv], { ...opts, env: { ...opts.env, FIXTURE_CASE: mode, FIXTURE_FAMILY: 'v1' }, stdio: [...opts.stdio, 'pipe'] });
        const rec = { role, trace: '', closed: false }; records.push(rec); child.stdio[4].on('data', b => { rec.trace += b; }); child.once('close', () => { rec.closed = true; }); return child;
      } });
      const h = harness({ supervisor, clock: { wallMs: Date.now, monoMs: () => performance.now() }, showReview: async (_ctx, plan) => kind === 'trash' ? { selectedIds: ['301','302','303'], typedPhrase: phraseFor(plan, deriveApproval(plan, ['301','302','303'])) } : exact(plan) });
      const args = kind === 'trash' ? { operation: 'trash', pageIds: ['301','302','303'] } : { operation: 'copy_tree', sourcePageId: '410', targetParentId: '900', delayMs: 0 };
      const planned = await h.execute('plan', args); const result = await h.execute('apply', { planId: planned.details.planId });
      assert.deepEqual(records.map(r => r.role), ['plan','apply']);
      assert(!JSON.stringify([planned,result]).includes('private-marker')); assert(!JSON.stringify([planned,result]).includes('<p>'));
      const writes = records[1].trace.trim().split('\n').map(JSON.parse).filter(r => ['post','delete'].includes(r[0]));
      assert.equal(writes.length, ['body-drift','swap'].includes(mode) ? 0 : mode === 'mid-branch' ? 2 : kind === 'trash' ? 3 : 4);
      assert.deepEqual(result.details.rows.map(r => r.status), ['body-drift','swap'].includes(mode) ? Array(kind === 'trash' ? 3 : 4).fill('NOT ATTEMPTED') : mode === 'mid-branch' ? ['CREATED','CREATED','FAILED','NOT ATTEMPTED'] : Array(kind === 'trash' ? 3 : 4).fill(kind === 'trash' ? 'TRASHED' : 'CREATED'));
    }
  },
};

for (const [name, run] of Object.entries(cases)) {
  test(name, () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', setup + '\nawait (' + run.toString().replace(/^async /, 'async function ') + ')();'], {
      env: process.env, encoding: 'utf8', timeout: 40000, maxBuffer: 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw Error(`${result.error || ''}\n${result.stdout}\n${result.stderr}`);
  }, 45000);
}
