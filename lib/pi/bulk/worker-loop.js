const { isDeepStrictEqual: same } = require('node:util');
const { sealPlan, deriveApproval, normalizePlanInput, normalizePolicy } = require('./contract');
const { openConnection, startWindow } = require('./connection');
const { permissionContext } = require('./permission');
const { createFrameReader, encodeFrame, isRunId, isDigest, requireFrame, CONTROL_TOTAL_BYTES, WORKER_REASONS } = require('./protocol');

const failure = code => Object.assign(new Error(code), { code });
const defaultClock = {
  wallMs: Date.now, monoMs: () => performance.now(),
  sleep: (ms, signal) => require('node:timers/promises').setTimeout(ms, undefined, { signal }),
};
const safeReason = (code, fallback) => WORKER_REASONS.includes(code) ? code : fallback;

async function runWorker(role, { input, output, progress, env = process.env }, deps = {}) {
  const runId = env.PI_BULK_RUN_ID;
  const scopeKey = env.PI_BULK_SCOPE_KEY;
  requireFrame(env.PI_BULK_ROLE === role && isRunId(runId) && isDigest(scopeKey));
  const clock = deps.clock ?? defaultClock;
  const controller = new AbortController();
  const { signal } = controller;
  let waiting; let sentSeq = 0; let sentBytes = 0; let lastProgress = -Infinity; let progressSeq = 0;
  let progressBroken = false;
  let fallback = 'CONFIG_FAILED';
  let revoked = false; let initialized = false; let inFlight = false;
  function assertMutationAllowed() { if (revoked) throw failure('STALE_GENERATION'); }
  function assertReadAllowed() { if (!inFlight) assertMutationAllowed(); }
  function enterMutation() { assertMutationAllowed(); inFlight = true; }
  function stop(error) {
    if (!signal.aborted) controller.abort(error);
    waiting?.reject(signal.reason);
    waiting = undefined;
  }
  function active() { if (signal.aborted) throw signal.reason; }
  const reader = createFrameReader({ lane: 'control', onFault: stop, onFrame(frame) {
    requireFrame(frame.runId === runId);
    if (signal.aborted) return;
    if (frame.kind === 'abort') { stop(failure(safeReason(frame.reason, 'ABORTED'))); return; }
    if (frame.kind === 'revoke') {
      requireFrame(initialized && role === 'apply' && !revoked);
      revoked = true;
      return;
    }
    requireFrame(waiting && frame.kind === waiting.kind);
    waiting.validate(frame);
    const resolve = waiting.resolve;
    waiting = undefined;
    resolve(frame);
  } });
  function inputClosed() { reader.end(); stop(failure('ABORTED')); }
  function outputFailed() { stop(failure('ABORTED')); }
  function progressFailed() { progressBroken = true; }
  input.on('data', reader.push).on('end', inputClosed).on('error', inputClosed);
  output.on('error', outputFailed);
  progress?.on('error', progressFailed);

  function send(kind, fields = {}) {
    const bytes = encodeFrame({ ...fields, v: 1, kind, runId, seq: ++sentSeq });
    sentBytes += bytes.length;
    requireFrame(sentBytes <= CONTROL_TOTAL_BYTES && !output.destroyed && !output.writableEnded);
    return new Promise((resolve, reject) => output.write(bytes, error => error ? reject(error) : resolve()));
  }
  async function exchange(kind, fields, expect, validate = () => {}) {
    active(); requireFrame(!waiting);
    const response = new Promise((resolve, reject) => { waiting = { kind: expect, validate, resolve, reject }; });
    const [frame] = await Promise.all([response, send(kind, fields)]);
    active(); // A duplicate in the same chunk can fault after resolving the waiter.
    return frame;
  }
  function report(phase, details = {}) {
    if (!progress || progressBroken || progress.destroyed || progress.writableNeedDrain || signal.aborted) return;
    const now = clock.monoMs();
    if (now - lastProgress < 250) return;
    try {
      progress.write(encodeFrame({ ...details, v: 1, kind: 'progress', runId, seq: ++progressSeq, phase }));
      lastProgress = now;
    } catch { progressBroken = true; }
  }

  try {
    const init = await exchange('hello', { role }, role === 'plan' ? 'init_plan' : 'init_apply', () => { initialized = true; });
    const planning = role === 'plan';
    const plan = planning ? undefined : init.plan;
    const normalized = normalizePlanInput(planning ? init.normalized : plan.normalized);
    requireFrame(!planning || same(init.normalized, normalized));
    const approved = planning ? undefined : deriveApproval(plan, init.selectedIds);
    requireFrame(planning || approved.approvalDigest === init.approvalDigest);
    const window = planning ? undefined : startWindow(clock, { ...plan, startCutoffWallMs: init.startCutoffWallMs });
    const policy = planning ? normalizePolicy(init.policy) : plan.policy;
    requireFrame(!planning || same(policy, init.policy));
    active();
    const generation = Number(env.PI_BULK_GENERATION);
    const context = permissionContext(role, generation, normalized, policy, plan);
    if (!deps.openConnection) {
      if (context.action === 'bulk.purge_versions') throw failure('UNSUPPORTED_PURGE_IDENTITY');
      if (!Number.isSafeInteger(generation) || generation < 1 || !isDigest(env.PI_BULK_PERMISSION)) throw failure('CONFIG_FAILED');
    }
    const connection = await (deps.openConnection ?? openConnection)({ role, scopeKey, policy, signal, env, clock, window,
      permission: { context, proof: env.PI_BULK_PERMISSION }, assertMutationAllowed, assertReadAllowed, enterMutation,
      loadConnection: deps.loadConnection, createClient: deps.createClient });
    active();
    await send('configured');
    active();
    fallback = 'READ_FAILED';
    const adapter = deps.adapters ? deps.adapters[normalized.operation]
      : normalized.operation === 'trash' ? require('./trash')
        : normalized.operation === 'copy_tree' ? require('./copy')
          : normalized.operation === 'purge_versions' ? require('./purge') : undefined;
    if (!adapter) throw failure('ADAPTER_REFUSED');
    if (planning) {
      report('planning');
      const raw = await adapter.plan(normalized, connection, signal);
      active();
      const { draft } = sealPlan({ planId: '00000000-0000-0000-0000-000000000000', issuedAt: clock.wallMs(), normalized, draft: raw, policy });
      await send('planned', { draft });
    } else {
      const scope = plan.draft.scope;
      if (!same(connection.scopeFor(scope.family, scope.deploymentKey, scope.spaces), scope)) throw failure('SCOPE_CHANGED');
      report('revalidating');
      const state = await adapter.recheck(plan, approved, connection, signal);
      active();
      window.beforeStart();
      const approvalDigest = approved.approvalDigest;
      await send('ready', { approvalDigest });
      let afterSeq = init.seq;
      for (const [index, item] of approved.rows.entries()) {
        active(); assertMutationAllowed();
        const identity = { approvalDigest, index, itemKey: item.itemKey };
        const matches = frame => frame.approvalDigest === identity.approvalDigest && frame.index === index && frame.itemKey === item.itemKey;
        let requested = false; let permit; let stage = 'waiting';
        const requestPermit = async binding => {
          active(); assertMutationAllowed(); requireFrame(!requested && stage === 'waiting');
          requested = true;
          const intentSeq = sentSeq + 1;
          try {
            return await exchange('intent', { ...identity, binding, afterSeq }, 'permit', frame => {
              requireFrame(matches(frame) && frame.intentSeq === intentSeq && same(frame.binding, binding)
                && (index === 0 ? frame.startCutoffWallMs !== undefined && frame.startCutoffWallMs <= init.startCutoffWallMs
                  : frame.startCutoffWallMs === undefined));
              permit = frame;
            });
          } catch (error) {
            // Revocation can share a chunk with a valid permit. Retain its sequence as no-send proof only.
            if (permit && signal.aborted && signal.reason?.code !== 'PROTOCOL_FAULT') {
              await recordEvidence({ event: 'not_sent', reason: 'ABORTED' });
            }
            throw error;
          }
        };
        const recordEvidence = async evidence => {
          const { event, outcome } = evidence;
          if (event !== 'purge_ack') inFlight = false;
          const purgeAbsence = event === 'purge_absent';
          requireFrame((stage === 'waiting' && !purgeAbsence) || (stage === 'acknowledged' && purgeAbsence));
          requireFrame(permit || (!requested && event === 'not_sent'));
          if (event === 'purge_ack' || purgeAbsence) requireFrame(normalized.operation === 'purge_versions');
          const evidenceSeq = sentSeq + 1;
          const fields = { ...evidence, ...identity, ...(permit ? { permitSeq: permit.seq } : { afterSeq }), ...(purgeAbsence ? { afterSeq } : {}) };
          stage = 'reporting';
          if (signal.aborted && signal.reason?.code !== 'PROTOCOL_FAULT') {
            // A revoked worker may still have evidence for its in-flight row, but no ACK will be issued.
            await send('evidence', fields);
            active();
          }
          const ack = await exchange('evidence', fields, 'recorded', frame => requireFrame(matches(frame) && frame.evidenceSeq === evidenceSeq));
          afterSeq = ack.seq;
          stage = event === 'purge_ack' ? 'acknowledged' : purgeAbsence || ['trashed', 'created'].includes(outcome) ? 'positive' : 'stopped';
        };
        report('checking', { index, count: index, total: approved.rows.length });
        await adapter.executeItem({ item, state, connection, clock, signal, requestPermit, recordEvidence,
          progress: (phase, details) => report(phase, { ...details, index, count: index, total: approved.rows.length }) });
        active();
        if (stage !== 'positive') throw failure('UNVERIFIED');
      }
    }
    active();
    await send('done');
  } catch (error) {
    const reason = signal.reason?.code ?? error?.code;
    if (reason === 'PROTOCOL_FAULT') throw failure(reason);
    await send('stopped', { reason: safeReason(reason, fallback) });
  } finally {
    waiting = undefined;
    input.removeListener('data', reader.push).removeListener('end', inputClosed).removeListener('error', inputClosed);
    output.removeListener('error', outputFailed);
    input.pause();
  }
}

const runPlanWorker = (io, deps) => runWorker('plan', io, deps);
const runApplyWorker = (io, deps) => runWorker('apply', io, deps);
function main(role) {
  const { stdin: input, stdout: output } = process;
  const progress = require('node:fs').createWriteStream(null, { fd: 3 });
  return runWorker(role, { input, output, progress }).catch(() => { process.exitCode = 1; }).finally(() => progress.end());
}
module.exports = { runPlanWorker, runApplyWorker, main };
