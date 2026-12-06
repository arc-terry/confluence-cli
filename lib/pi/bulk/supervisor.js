const { ChildProcess, spawn: nodeSpawn } = require('node:child_process');
const { constants: { signals } } = require('node:os');
const { randomBytes, randomUUID } = require('node:crypto');
const { isAbsolute, parse, resolve } = require('node:path');
const { permissionContext } = require('./permission');
const { normalizePlanInput, sealPlan, assertApproval } = require('./contract');
const { createLedger } = require('./ledger');
const { encodeFrame, createFrameReader, requireFrame, isRunId, isInt, CONTROL_TOTAL_BYTES, LIMIT_KEYS } = require('./protocol');

const STARTUP_MS = 10000;
const PRESTART_MS = 120000;
const ITEM_MS = 30000;
const DRAIN_MS = 250;
const SAMPLE_MS = 250;
const WORKERS = Object.freeze({ plan: 'lib/pi/bulk/plan-worker.js', apply: 'lib/pi/bulk/apply-worker.js' });
const ASYNC_SPAWN_FAILURES = new Set(['EACCES', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOENT']);
const HOME_SELECTORS = ['HOME', 'USERPROFILE'];
const CONFIG_SELECTORS = [...HOME_SELECTORS, 'XDG_CONFIG_HOME', 'CONFLUENCE_CONFIG_DIR'];
const WORKER_ENV = [...CONFIG_SELECTORS, 'CONFLUENCE_PROFILE', 'CONFLUENCE_READ_ONLY',
  ...LIMIT_KEYS.map(key => `CONFLUENCE_PI_${key.replace(/[A-Z]/g, ch => `_${ch}`).toUpperCase()}`)];

const defaultClock = { wallMs: Date.now, monoMs: () => performance.now() };
const failure = code => Object.assign(new Error(`Bulk worker stopped (${code}).`), { code });
const snapshot = value => JSON.parse(JSON.stringify(value));

/** Supervises one fixed, single-use process per call. Never retries a run. */
function createBulkSupervisor({ packageRoot, spawn = nodeSpawn, clock = defaultClock, scopeKey = randomBytes(32).toString('hex'), randomRunId = randomUUID }) {
  requireFrame(isAbsolute(packageRoot) && typeof scopeKey === 'string' && /^[a-f0-9]{64}$/.test(scopeKey));

  async function plan({ normalized, policy, ...options }) {
    return run('plan', { ...options, normalized: normalizePlanInput(normalized), policy: snapshot(policy) });
  }

  async function apply({ plan, approved, assertPermit, startDeadlineMonoMs, startClockFloor, ...options }) {
    assertApproval(plan, approved);
    requireFrame(typeof assertPermit === 'function' && Number.isFinite(startDeadlineMonoMs) && startDeadlineMonoMs >= 0);
    let floor;
    if (startClockFloor !== undefined) {
      requireFrame(startClockFloor && typeof startClockFloor === 'object'
        && [Object.prototype, null].includes(Object.getPrototypeOf(startClockFloor)));
      const keys = Reflect.ownKeys(startClockFloor);
      requireFrame(keys.length === 2 && keys.every(key => key === 'wallMs' || key === 'monoMs'));
      const fields = Object.getOwnPropertyDescriptors(startClockFloor);
      for (const key of keys) requireFrame(fields[key].enumerable && Object.hasOwn(fields[key], 'value'));
      const wallMs = fields.wallMs.value; const monoMs = fields.monoMs.value;
      requireFrame(isInt(wallMs) && Number.isFinite(monoMs) && monoMs >= 0);
      floor = { wallMs, monoMs }; // Private host observation; never encoded in IPC.
    }
    return run('apply', { ...options, plan: snapshot(plan), approved: snapshot(approved), assertPermit, startDeadlineMonoMs, startClockFloor: floor });
  }

  function run(role, options) {
    const { projectRoot, env = process.env, signal, onProgress, plan, approved, startDeadlineMonoMs, startClockFloor } = options;
    requireFrame(isAbsolute(projectRoot) && resolve(projectRoot) === projectRoot);
    const applying = role === 'apply';
    const ledger = applying ? createLedger(plan, approved) : null;
    const runId = randomRunId();
    requireFrame(isRunId(runId));
    const operation = plan?.normalized.operation;
    const pacingMs = operation === 'copy_tree' ? plan.normalized.delayMs : operation === 'purge_versions' ? 1000 * plan.normalized.throttleSeconds : 0;
    const total = approved?.rows.length ?? 0;

    return new Promise((resolveRun, rejectRun) => {
      let child; let exited = false; let cleanExit = false; let finished = false; let frozen = false; let stopCode;
      let unsubscribe; let releaseAuthority; let retired = false;
      let drainTimer; let drainDue; let drained = false; let killTimer; let reapTimer; let retireTimer; let watchdog; let progressTimer;
      let began; let firstGrant;
      // Seed the first prestart comparison from the controller's last dialog
      // observation, rather than silently resetting its rollback high-water.
      let lastWall = applying && startClockFloor ? Math.max(plan.issuedAt, startClockFloor.wallMs) : undefined;
      let lastMono = applying ? startClockFloor?.monoMs : undefined;
      let phase = 'startup'; let stage = 'hello'; let phaseDue = Infinity; let ackSeq; let permitSeq; let initCutoff;
      let unpermittedIntent = false;
      let draft; let terminal; let latest; let cursor = 0;
      let sendSeq = 0; let sentBytes = 0; let backpressured = false; let sentAbort = false;

      function elapsed(mono = lastMono) { return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor((mono ?? 0) - (began ?? 0)))); }
      function readMono() {
        try {
          const mono = clock.monoMs();
          if (Number.isFinite(mono) && mono >= 0) return mono;
        } catch { /* Invalid clock; callers can fail closed or use the scheduled grace timer. */ }
        return undefined;
      }
      function observedElapsed() {
        const mono = readMono();
        return began !== undefined && mono >= lastMono ? elapsed(mono) : elapsed();
      }
      function updateProgress(final, elapsedMs = observedElapsed()) {
        if (typeof onProgress !== 'function') return;
        const progress = { index: cursor < total ? cursor : undefined, count: cursor, total, ...latest,
          phase: final ? 'finished' : latest?.phase ?? phase, elapsedMs, final };
        if (final) { progress.count = cursor; progress.total = total; delete progress.index; delete progress.attempt; }
        try { Promise.resolve(onProgress(progress)).catch(() => {}); } catch { /* UI is not part of control. */ }
      }
      function finish(code) {
        if (finished) return;
        finished = true;
        for (const timer of [drainTimer, killTimer, reapTimer, retireTimer, watchdog, progressTimer]) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        unsubscribe?.();
        const duration = observedElapsed();
        updateProgress(true, duration);
        try {
          if (applying) resolveRun(ledger.finish(code, duration));
          else if (code === 'DONE') resolveRun(draft);
          else rejectRun(failure(code));
        } catch (error) { rejectRun(error); }
        // The caller's result can finish without an exit (honest unknown).
        // Keep the barrier authority until the OS proves that child is gone.
        if (exited) releaseAuthority?.();
      }
      function finishAfterExit() { finish(stopCode ?? (cleanExit && terminal ? terminal : 'WORKER_DIED')); }
      function sample() {
        let wall;
        try { wall = clock.wallMs(); } catch { return 'INVALID_CLOCK'; }
        const mono = readMono();
        if (!isInt(wall) || mono === undefined) return 'INVALID_CLOCK';
        if ((lastMono !== undefined && mono < lastMono)
          || (applying && firstGrant === undefined && wall < (lastWall ?? plan.issuedAt))) return 'CLOCK_ROLLBACK';
        lastWall = wall; lastMono = mono;
        if (applying && firstGrant === undefined && (wall >= plan.expiresAt || mono >= startDeadlineMonoMs)) return 'PLAN_EXPIRED';
        return undefined;
      }
      function cutoff() {
        return lastWall + Math.floor(Math.min(plan.expiresAt - lastWall, startDeadlineMonoMs - lastMono, began + PRESTART_MS - lastMono));
      }
      function preflight() {
        if (signal?.aborted) return 'ABORTED';
        const problem = sample();
        if (problem || !applying) return problem;
        try {
          const verdict = options.assertPermit();
          if (typeof verdict?.then === 'function') {
            Promise.resolve(verdict).catch(() => {});
            return 'PERMIT_DENIED'; // Gate decisions must be synchronous.
          }
        } catch { return 'PERMIT_DENIED'; }
        return signal?.aborted ? 'ABORTED' : sample();
      }
      function setPhase(next, due = phaseDue) { phase = next; phaseDue = due; latest = undefined; }
      function deadline() {
        let due = phaseDue;
        if (!applying || firstGrant === undefined) due = Math.min(due, began + PRESTART_MS);
        else due = Math.min(due, firstGrant + total * (operation === 'trash' ? 2 * ITEM_MS : ITEM_MS + pacingMs));
        if (applying && firstGrant === undefined) due = Math.min(due, startDeadlineMonoMs, lastMono + (plan.expiresAt - lastWall));
        return due;
      }
      function checkDeadline() {
        const problem = sample();
        if (problem) { stop(problem); return 0; }
        const due = deadline();
        if (lastMono >= due) { stop('DEADLINE', due); return 0; }
        return due - lastMono;
      }
      function watch() {
        clearTimeout(watchdog);
        if (finished || exited || stopCode) return;
        const remaining = checkDeadline();
        if (remaining > 0) watchdog = setTimeout(watch, Math.min(SAMPLE_MS, remaining));
      }
      function send(kind, fields) {
        const input = child?.stdin;
        if (exited || finished || !input || input.destroyed || input.writableEnded) return undefined;
        if (backpressured && kind !== 'abort') { stop('WORKER_DIED'); return undefined; }
        const bytes = encodeFrame({ v: 1, kind, runId, seq: sendSeq + 1, ...fields });
        requireFrame(sentBytes + bytes.length <= CONTROL_TOTAL_BYTES);
        sentBytes += bytes.length;
        const seq = ++sendSeq;
        try { backpressured = !input.write(bytes); } catch { stop('WORKER_DIED'); return undefined; }
        return seq;
      }
      function kill(name) {
        if (!exited) {
          try { child.kill(name); } catch { /* A signal attempt never proves retirement. */ }
        }
      }
      function armDrain(from) {
        const now = readMono() ?? lastMono;
        const until = Math.min(now, from ?? Infinity, deadline()) + DRAIN_MS;
        // Every stop is capped by the existing deadline, even if its watchdog
        // has not run yet. Exit or a second stop cannot extend the window.
        if (drained || (drainTimer !== undefined && (from === undefined || until >= drainDue))) return;
        drainDue = until;
        clearTimeout(drainTimer);
        drainTimer = setTimeout(() => {
          if (finished) return;
          drained = true;
          if (exited) { closePipes(); finishAfterExit(); return; }
          kill('SIGTERM');
          if (finished) return;
          killTimer = setTimeout(() => {
            if (finished) return;
            kill('SIGKILL');
            if (finished || exited) return;
            reapTimer = setTimeout(() => {
              // Bound the caller without claiming the process was reaped. A
              // later exit still clears its registry entry, even after finish.
              closePipes(); finish(stopCode ?? 'WORKER_DIED');
            }, DRAIN_MS);
          }, DRAIN_MS);
        }, Math.max(0, Math.min(DRAIN_MS, drainDue - now)));
      }
      function canReadControl() {
        if (finished || frozen || drained) return false;
        if (drainDue === undefined) return true;
        const now = readMono();
        return now === undefined || now < drainDue;
      }
      function childPipes() {
        // A failed spawn may not create a stdio array at all.
        return new Set([...(child.stdio ?? []), child.stdin, child.stdout, child.stderr].filter(Boolean));
      }
      function closePipes() {
        // If a descriptor outlives the reaped child, do not wait indefinitely.
        for (const stream of childPipes()) {
          try { stream.destroy?.(); } catch { /* Best effort; not proof of exit. */ }
        }
      }
      function stop(code, from) {
        if (finished) return;
        if (code === 'PROTOCOL_FAULT') frozen = true;
        stopCode ??= code;
        clearTimeout(watchdog);
        setPhase('stopping');
        if (!child) { finish(stopCode); return; }
        armDrain(from);
        if (!exited && !sentAbort) {
          sentAbort = true;
          try { send('abort', { reason: stopCode }); } catch { /* still drain/terminate */ }
        }
      }
      function onAbort() { stop('ABORTED'); }
      function retireWorker() {
        retired = true;
        if (!child || finished || exited || stopCode) return;
        if (!applying || permitSeq === undefined) { stop('STALE_GENERATION'); return; }
        // Keep the existing admitted-row readback/ACK path alive but never
        // let phase changes extend the retirement drain beyond this row.
        const remaining = Math.min(operation === 'trash' ? 2 * ITEM_MS : ITEM_MS, deadline() - (readMono() ?? lastMono));
        retireTimer = setTimeout(() => stop('STALE_GENERATION'), Math.max(0, remaining));
        try { send('revoke', {}); } catch { stop('PROTOCOL_FAULT'); }
      }
      function checkGate() {
        if (stopCode || exited) return false;
        if (retired) { stop('STALE_GENERATION'); return false; }
        const problem = preflight();
        if (problem) { stop(problem); return false; }
        // The synchronous gate itself can cross a phase or execution deadline.
        watch();
        if (retired) { stop('STALE_GENERATION'); return false; }
        return !stopCode && !exited;
      }
      function onHello(frame) {
        requireFrame(frame.kind === 'hello' && frame.role === role);
        stage = 'init';
        if (stopCode || exited) return;
        if (applying) {
          initCutoff = cutoff();
          if (initCutoff <= lastWall) { stop('PLAN_EXPIRED'); return; }
          ackSeq = send('init_apply', { plan, approvalDigest: approved.approvalDigest, startCutoffWallMs: initCutoff,
            ...(approved.selectedIds ? { selectedIds: approved.selectedIds } : {}) });
        } else {
          ackSeq = send('init_plan', { normalized: options.normalized, policy: options.policy });
        }
      }
      function onIntent(frame, item) {
        requireFrame(stage === 'ready' && frame.afterSeq === ackSeq && permitSeq === undefined && !unpermittedIntent);
        ledger.validateIntent(item);
        // Validate even with permits revoked; only a valid prefix can contribute
        // buffered evidence. A checked intent cannot be repeated during drain.
        unpermittedIntent = true;
        if (!checkGate()) return;
        if (backpressured || child.stdin.destroyed || child.stdin.writableEnded) { stop('WORKER_DIED'); return; }
        const first = firstGrant === undefined;
        const startCutoffWallMs = first ? Math.min(initCutoff, cutoff()) : undefined;
        if (first && startCutoffWallMs <= lastWall) { stop('PLAN_EXPIRED'); return; }
        // State becomes ambiguous before exposing permission to the child, even
        // when the write itself loses the pipe or hits backpressure.
        ledger.grant(item, elapsed());
        firstGrant ??= lastMono;
        permitSeq = send('permit', { approvalDigest: item.approvalDigest, index: item.index, itemKey: item.itemKey,
          binding: item.binding, intentSeq: frame.seq, ...(first ? { startCutoffWallMs } : {}) });
        if (permitSeq !== undefined) unpermittedIntent = false;
        // The worker owns the split dispatch/verification deadlines, with this
        // host ceiling covering both from the start of the trash item check.
        setPhase(operation === 'trash' ? 'verifying' : 'dispatching', phaseDue + (operation === 'trash' ? ITEM_MS : 0));
      }
      function onEvidence(frame, item) {
        requireFrame(stage === 'ready');
        if (permitSeq === undefined) {
          requireFrame(!unpermittedIntent && frame.event === 'not_sent' && frame.permitSeq === undefined && frame.afterSeq === ackSeq && ackSeq !== undefined);
        } else {
          requireFrame(frame.permitSeq === permitSeq);
          if (frame.event === 'purge_absent') requireFrame(frame.afterSeq === ackSeq && ackSeq !== undefined);
        }
        ledger.record({ ...item, event: frame.event, ...(frame.outcome === undefined ? {} : { outcome: frame.outcome }),
          ...(frame.reason === undefined ? {} : { reason: frame.reason }), ...(frame.httpStatus === undefined ? {} : { httpStatus: frame.httpStatus }),
          ...(frame.newId === undefined ? {} : { newId: frame.newId }) }, elapsed());
        ackSeq = !stopCode && !exited ? send('recorded', { ...item, evidenceSeq: frame.seq }) : undefined;
        if (frame.event === 'purge_ack') { setPhase('verifying'); return; }
        permitSeq = undefined;
        if (ledger.halted()) return;
        cursor++;
        if (ledger.complete()) setPhase('finished', lastMono + STARTUP_MS);
        else setPhase(pacingMs ? 'pacing' : 'checking', lastMono + ITEM_MS + pacingMs);
      }
      function onControl(frame) {
        if (!canReadControl()) return;
        if (!stopCode) {
          // Exit disables permits and watchdog scheduling, not the deadline
          // checks on data already buffered in stdout.
          if (exited) checkDeadline();
          else watch();
        }
        if (!canReadControl()) return;
        requireFrame(frame.runId === runId && terminal === undefined);
        if (stage === 'hello') { onHello(frame); return; }
        if (frame.kind === 'stopped') {
          requireFrame(ackSeq !== undefined || stage === 'ready' || stopCode || exited);
          terminal = frame.reason;
          setPhase('stopping', lastMono + STARTUP_MS);
          return;
        }
        if (frame.kind === 'configured') {
          requireFrame(stage === 'init' && ackSeq !== undefined);
          stage = 'configured';
          setPhase(applying ? 'revalidating' : 'planning', began + PRESTART_MS);
          return;
        }
        if (frame.kind === 'done') {
          // A buffered last evidence frame can complete the ledger even if we
          // cannot issue its ACK. That does not complete the protocol.
          requireFrame(applying ? ledger.complete() && ackSeq !== undefined : draft !== undefined);
          terminal = 'DONE';
          setPhase('finished', lastMono + STARTUP_MS);
          return;
        }
        if (!applying) {
          requireFrame(frame.kind === 'planned' && stage === 'configured');
          // Validate the entire response using the real sealing constraints;
          // issuance with the actual ID/clock still belongs to the store.
          const checked = sealPlan({ planId: '00000000-0000-0000-0000-000000000000', issuedAt: Number.MAX_SAFE_INTEGER - 300000,
            normalized: options.normalized, draft: frame.draft, policy: options.policy });
          draft = checked.draft;
          stage = 'planned';
          return;
        }
        requireFrame(frame.approvalDigest === approved.approvalDigest);
        if (frame.kind === 'ready') {
          requireFrame(stage === 'configured');
          stage = 'ready'; setPhase('checking', lastMono + ITEM_MS); return;
        }
        const item = { approvalDigest: frame.approvalDigest, index: frame.index, itemKey: frame.itemKey };
        if (frame.kind === 'intent') onIntent(frame, { ...item, afterSeq: frame.afterSeq, binding: frame.binding });
        else if (frame.kind === 'evidence') onEvidence(frame, item);
        else requireFrame(false);
      }

      let problem;
      try { problem = preflight(); } catch { problem = 'INVALID_CLOCK'; }
      began = lastMono;
      if (problem) { finish(problem); return; }
      phaseDue = began + STARTUP_MS;
      const childEnv = {};
      for (const key of WORKER_ENV) {
        const value = env?.[key];
        if (value === undefined) continue;
        if (typeof value !== 'string' || value.includes('\0')) { finish('CONFIG_FAILED'); return; }
        childEnv[key] = value;
      }
      // The child runs in projectRoot, not the host cwd. Empty home can
      // produce a relative fallback; drive-rooted Windows paths can also rebase.
      if (CONFIG_SELECTORS.some(key => {
        const value = childEnv[key];
        if (value === undefined) return false;
        if (value === '') return HOME_SELECTORS.includes(key);
        return !isAbsolute(value) || (process.platform === 'win32' && parse(value).root.length === 1);
      })) { finish('CONFIG_FAILED'); return; }
      const { permission } = options;
      // Only injected protocol fixtures can omit the private capability.
      // Real entrypoints independently refuse a missing signed context.
      if (spawn === nodeSpawn && (!permission || (applying && !permission.trackApplyWorker))) { finish('PERMIT_DENIED'); return; }
      if (permission) {
        try {
          const context = permissionContext(role, permission.generation, plan?.normalized ?? options.normalized, plan?.policy ?? options.policy, plan);
          permission.assertSafe?.(plan ?? context);
          permission.assertSafe?.(Object.values(childEnv));
          childEnv.PI_BULK_GENERATION = String(permission.generation);
          childEnv.PI_BULK_PERMISSION = permission.authorize(scopeKey, context);
          // Register before spawn, not on hello/init/permit. The entry stays
          // even if the worker's pipes or the host's Apply call end first.
          if (applying) releaseAuthority = permission.trackApplyWorker?.(retireWorker);
          else unsubscribe = permission.onRetire?.(retireWorker);
        } catch { finish('PERMIT_DENIED'); return; }
      }
      Object.assign(childEnv, { PI_BULK_RUN_ID: runId, PI_BULK_ROLE: role, PI_BULK_SCOPE_KEY: scopeKey });
      const args = [resolve(packageRoot, WORKERS[role])];
      if (process.versions.bun) { childEnv.BUN_BE_BUN = '1'; args.unshift('--no-env-file'); }
      const control = createFrameReader({ lane: 'control', onFrame: onControl, onFault: () => stop('PROTOCOL_FAULT') });
      const progress = createFrameReader({ lane: 'progress', onFrame: frame => {
        if (frame.runId !== runId || stopCode || (frame.index !== undefined && frame.index >= total)
          || (frame.count !== undefined && frame.count > total) || (frame.total !== undefined && frame.total !== total)) return;
        latest = { phase: frame.phase };
        for (const key of ['index', 'count', 'attempt']) if (frame[key] !== undefined) latest[key] = frame[key];
      }, onFault() {} });
      try {
        child = spawn(process.execPath, args, { cwd: projectRoot, shell: false,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: childEnv });
      } catch {
        // Synchronous spawn failure: no ChildProcess was returned or sent init.
        exited = true; finish('SPAWN_FAILED'); return;
      }

      // Attach lifecycle listeners before inspecting any streams. Node can
      // return an incompletely initialized ChildProcess and report failure
      // on the next tick. An arbitrary error or missing PID is not proof.
      let spawned = false;
      child.on('error', error => {
        const noProcess = child instanceof ChildProcess && !spawned && child.pid === undefined
          && typeof child.spawnfile === 'string' && ASYNC_SPAWN_FAILURES.has(error?.code)
          && error.syscall === `spawn ${child.spawnfile}` && error.path === child.spawnfile;
        if (noProcess && !exited) {
          exited = true;
          if (finished) releaseAuthority?.();
          else { closePipes(); finish('SPAWN_FAILED'); }
        } else stop('SPAWN_FAILED');
      });
      child.once('spawn', () => { spawned = true; });
      child.on('exit', (code, killedBy) => {
        const valid = (isInt(code) && killedBy === null)
          || (code === null && typeof killedBy === 'string' && Object.hasOwn(signals, killedBy));
        if (exited || !valid) return;
        exited = true;
        cleanExit = code === 0;
        if (finished) { releaseAuthority?.(); return; }
        clearTimeout(watchdog);
        clearTimeout(killTimer);
        clearTimeout(reapTimer);
        // Exit revokes permits but does not seal buffered evidence. Do not
        // extend an already-open cancellation drain window.
        if (drained) { closePipes(); finishAfterExit(); }
        else armDrain();
      });
      child.once('close', () => {
        control.end(); progress.end();
        if (!exited) { stop('WORKER_DIED'); return; }
        finishAfterExit();
      });
      const { stdin, stdout, stderr } = child;
      const progressPipe = child.stdio?.[3];
      if (!stdin || !stdout || !stderr || !progressPipe) {
        // Guard any partially initialized descriptors during bounded teardown.
        for (const stream of childPipes()) stream.on?.('error', () => {});
        stop('SPAWN_FAILED'); return;
      }
      stdout.on('data', chunk => { if (canReadControl()) control.push(chunk); }).on('end', () => {
        control.end();
        if (!terminal && !exited && !stopCode) stop('WORKER_DIED');
      }).on('error', () => stop('WORKER_DIED'));
      stdin.on('drain', () => { backpressured = false; }).on('error', () => { if (!terminal && !exited) stop('WORKER_DIED'); });
      stderr.on('error', () => {}).resume();
      progressPipe.on('data', progress.push).on('end', progress.end).on('error', progress.end);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (retired) stop('STALE_GENERATION'); // also covers retirement reentering spawn
      else if (signal?.aborted) onAbort();
      watch();
      if (typeof onProgress === 'function') {
        const tick = () => {
          if (finished) return;
          updateProgress(false);
          if (!finished) progressTimer = setTimeout(tick, SAMPLE_MS);
        };
        progressTimer = setTimeout(tick, SAMPLE_MS);
      }
    });
  }
  return Object.freeze({ plan, apply });
}

module.exports = { createBulkSupervisor };
