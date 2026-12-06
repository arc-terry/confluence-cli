const { isDeepStrictEqual } = require('node:util');
const { createHmac } = require('node:crypto');
const { loadPiPermissionProfile, loadPiPermissionConnection } = require('../config');
const { normalizePiPermissions, isPiActionAllowed } = require('./permission-policy');

const SAFE_PROFILE_LABEL = /^[A-Za-z0-9_-]{1,64}$/;
const DENIAL_CODES = new Set(['CONFIG_UNAVAILABLE', 'INVALID_CONFIG', 'INVALID_POLICY', 'PROFILE_REQUIRED', 'READ_ONLY']);
const EMPTY_GRANTS = normalizePiPermissions();
const RELOAD_WAIT_MS = 1000;
// The session's public runtime (including the command adapter) gets no client factory.
const clientBindings = new WeakMap();
const bulkBindings = new WeakMap();
const reloadObservers = new WeakMap();

const fail = code => Object.assign(new Error(code), { code });
const requireThat = (condition, code) => { if (!condition) throw fail(code); };

function observeConnection(observation) {
  // The checked resolver only returns saved profiles; environment-only and
  // legacy resolution throw. Honor an explicit source from an injected loader.
  const { profileName, config, readOnly, source = 'profile' } = observation ?? {};
  requireThat(source === 'profile' && typeof profileName === 'string' && profileName
    && typeof readOnly === 'boolean' && config && typeof config === 'object' && !Array.isArray(config), 'INVALID_CONFIG');
  return { source, profileName, config: freezeTree(structuredClone(config)), readOnly };
}

function denialCode(error) {
  try {
    const code = error?.code;
    if (DENIAL_CODES.has(code)) return code;
  } catch {
    // An injected loader may throw an arbitrary value. Never reflect it.
  }
  return 'CONFIG_UNAVAILABLE';
}

function freezeTree(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freezeTree);
  }
  return value;
}

function authMaterial(config, auth = {}) {
  const authorization = auth.Authorization ?? (config.authType === 'basic'
    && typeof config.email === 'string' && typeof config.token === 'string'
    ? `Basic ${Buffer.from(`${config.email}:${config.token}`).toString('base64')}` : undefined);
  const cookie = auth.Cookie ?? config.cookie;
  const cookieValues = (typeof cookie === 'string' ? cookie : '').split(';').flatMap(pair => {
    const separator = pair.indexOf('=');
    if (separator < 0) return [];
    const value = pair.slice(separator + 1).trim();
    return [value, value.replace(/^"(.*)"$/s, '$1')];
  });
  return [...new Set([
    config.token, config.cookie, config.authType === 'basic' ? config.email : undefined,
    authorization, authorization?.slice(authorization.indexOf(' ') + 1), cookie, ...cookieValues,
  ].filter(value => typeof value === 'string' && value.length > 0))];
}

const containsAuth = (text, secrets) => secrets.some(secret => text.includes(secret));

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

// Both ends calculate this from their own checked observation. Neither the
// resolver record nor the per-supervisor key is encoded in the protocol.
function bulkPermissionProof(scopeKey, context, observation) {
  requireThat(typeof scopeKey === 'string' && /^[a-f0-9]{64}$/.test(scopeKey), 'ADAPTER_REFUSED');
  return createHmac('sha256', Buffer.from(scopeKey, 'hex'))
    .update(JSON.stringify(canonical(['pi-bulk-permission-v1', context, observeConnection(observation)]))).digest('hex');
}

function createPiPermissionRuntime({ loadProfile = loadPiPermissionProfile } = {}) {
  // Preserve the trusted injected loader contract; the saved-file path has a
  // distinct checked connection read that never interprets pending grants.
  const reobserve = loadProfile === loadPiPermissionProfile ? loadPiPermissionConnection : loadProfile;
  let current;
  let generation = 0;
  let pending;
  const retire = new Set();
  const observers = new Set();
  const applyWorkers = new Set();

  function denied(nextGeneration, code, label = {}) {
    return Object.freeze({ generation: nextGeneration, status: 'denied', ...label, grants: EMPTY_GRANTS, code });
  }

  function observe(nextGeneration) {
    try {
      const observation = loadProfile();
      const connection = observeConnection(observation);
      const { profileName, readOnly, config } = connection;
      const secrets = authMaterial(config);
      const label = SAFE_PROFILE_LABEL.test(profileName) && !containsAuth(profileName, secrets) ? { profileName } : {};
      if (readOnly || config.readOnly === true) {
        return Object.freeze({ view: denied(nextGeneration, 'READ_ONLY', label) });
      }
      const grants = normalizePiPermissions(observation.grants);
      const displayed = Object.freeze(Object.fromEntries(Object.entries(grants)
        .filter(([key]) => !containsAuth(key, secrets))
        .map(([key, actions]) => [key, Object.freeze(actions.filter(action => !containsAuth(action, secrets)))])));
      const view = Object.freeze({ generation: nextGeneration, status: 'loaded', ...label, grants: displayed });
      return Object.freeze({ view, grants, connection: Object.freeze(connection) });
    } catch (error) {
      return Object.freeze({ view: denied(nextGeneration, denialCode(error)) });
    }
  }

  function publishIfRetired() {
    const transaction = pending;
    if (!transaction?.ready || applyWorkers.size !== 0) return;
    transaction.ready = false; // Reentrant reloads join this publication.
    current = observe(transaction.view.generation);
    pending = undefined;
    clearTimeout(transaction.timer);
    transaction.resolve(current.view);
  }

  function reload() {
    if (pending) return pending.response;
    const view = Object.freeze({ generation: ++generation, status: 'pending', grants: EMPTY_GRANTS });
    let resolve;
    const response = new Promise(complete => { resolve = complete; });
    const transaction = { view, response, resolve, ready: false };
    pending = transaction;
    current = Object.freeze({ view }); // Close all host authorization synchronously, before notifying anybody.
    const listeners = [...observers, ...retire, ...[...applyWorkers].map(worker => worker.retire)];
    retire.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* Notification cannot release a tracked worker. */ }
    }
    transaction.ready = true;
    publishIfRetired();
    if (!pending) return current.view;
    // A timed-out caller gets an honest pending view. The barrier remains
    // closed; retries join it and a later proven exit can complete it.
    transaction.timer = setTimeout(() => resolve(view), RELOAD_WAIT_MS);
    return response;
  }

  function list() {
    return current.view;
  }

  function allows(requestedGeneration, action, spaceKeys) {
    const view = current?.view;
    return requestedGeneration === generation && view?.generation === generation && view.status === 'loaded'
      && isPiActionAllowed(current.grants, action, spaceKeys);
  }

  function capture(requestedGeneration) {
    const bound = current;
    function assertCurrent() {
      const stillCurrent = () => requestedGeneration === generation && current === bound
        && bound?.view.generation === requestedGeneration && bound.view.status === 'loaded';
      requireThat(stillCurrent(), 'STALE_GENERATION');
      let observed;
      try {
        observed = observeConnection(reobserve());
      } catch {
        // No last-good connection approval if the checked resolver cannot observe it.
      }
      requireThat(stillCurrent(), 'STALE_GENERATION');
      // Compare effective resolver inputs, not grants or a published fingerprint.
      requireThat(isDeepStrictEqual(observed, bound.connection), 'CONNECTION_CHANGED');
    }

    assertCurrent();
    return { bound, assertCurrent };
  }

  function bindBulk(requestedGeneration, action) {
    requireThat(action === 'bulk.trash' || action === 'bulk.copy_tree', 'NOT_ALLOWED');
    const { bound, assertCurrent } = capture(requestedGeneration);
    const spaces = Object.keys(bound.grants).filter(key => allows(requestedGeneration, action, [key]));
    requireThat(spaces.length > 0, 'NOT_ALLOWED');
    const secrets = authMaterial(bound.connection.config);
    function assertSafe(value) {
      requireThat(!containsAuth(JSON.stringify(value), secrets), 'AUTH_MATERIAL_REFUSED');
      // JSON escaping can change literal spellings; inspect decoded strings too.
      if (typeof value === 'string') requireThat(!containsAuth(value, secrets), 'AUTH_MATERIAL_REFUSED');
      else if (value && typeof value === 'object') Object.values(value).forEach(assertSafe);
    }
    return Object.freeze({ generation: requestedGeneration, spaces: Object.freeze(spaces), assertCurrent, assertSafe,
      onRetire(listener) {
        requireThat(generation === requestedGeneration && current === bound, 'STALE_GENERATION');
        retire.add(listener);
        return () => retire.delete(listener);
      },
      trackApplyWorker(listener) {
        requireThat(generation === requestedGeneration && current === bound, 'STALE_GENERATION');
        // A bounded Apply result can precede actual reap even without reload.
        // Only the supervisor's proof, not the tool/UI lock, frees this slot.
        requireThat(applyWorkers.size === 0, 'BULK_APPLY_BUSY');
        const worker = { retire: listener };
        applyWorkers.add(worker);
        // Private to the trusted supervisor; only invoke after proved exit
        // (or when this attempt provably never started a process).
        return () => { if (applyWorkers.delete(worker)) publishIfRetired(); };
      },
      assertSpaces(keys) {
        requireThat(allows(requestedGeneration, action, keys), 'NOT_ALLOWED');
      },
      authorize(scopeKey, context) {
        assertCurrent();
        requireThat(context.generation === requestedGeneration && context.action === action
          && isDeepStrictEqual(context.policy.spaces, [...spaces].sort()), 'POLICY_CHANGED');
        assertSafe(context);
        return bulkPermissionProof(scopeKey, context, bound.connection);
      },
    });
  }

  function bindClient(requestedGeneration, adapter) {
    const { bound, assertCurrent } = capture(requestedGeneration);
    const { config } = bound.connection;
    // Default HTTPS trust only; never construct an agent from configured
    // paths. Pin the DC v1 family rather than enabling Cloud fallback.
    requireThat(config.protocol === 'https' && config.mtls == null && !config.forceCloud
      && ['basic', 'bearer', 'cookie'].includes(config.authType)
      && [undefined, 'auto', 'v1'].includes(config.pageApi), 'UNSUPPORTED_CONNECTION');
    const ConfluenceClient = require('../confluence-client');
    const client = new ConfluenceClient({ ...config, pageApi: 'v1' });
    const baseURL = client.baseURL;
    const base = new URL(baseURL);
    const host = base.hostname.replace(/\.$/, '');
    requireThat(base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash
      && base.href === baseURL && /^\/(?:[A-Za-z0-9_.~-]+\/)*rest\/api$/.test(base.pathname)
      && !client.isCloud() && !/(^|\.)atlassian\.net$/.test(host) && host !== 'api.atlassian.com', 'UNSUPPORTED_CONNECTION');
    const auth = client.buildAuthHeaders();
    requireThat(Object.keys(auth).length > 0 && client.client.defaults.httpsAgent == null, 'UNSUPPORTED_CONNECTION');
    const transportBinding = Object.freeze({ baseURL, authorization: auth.Authorization, cookie: auth.Cookie,
      // Private, immutable saved-profile attestation; never a runtime view.
      ...(config.batchTrashDataCenter ? { trashPin: config.batchTrashDataCenter } : {}),
    });
    const boundMaterial = authMaterial(config, auth);

    // Inspect only approved effects/presentation, not the necessary auth headers.
    // The material is never returned, interpolated into errors, or published.
    function assertNoBoundAuth(...strings) {
      requireThat(strings.every(text => typeof text === 'string' && !containsAuth(text, boundMaterial)),
        'AUTH_MATERIAL_REFUSED');
    }

    // Per-client only. This slice never resolves or invokes Axios's underlying
    // default transport. The supplied terminal adapter is trusted host code.
    const { defaults } = client.client;
    Object.assign(defaults, { proxy: false, maxRedirects: 0, confluenceNoRetry: true, timeout: 30_000 });
    defaults.adapter = options => {
      assertCurrent();
      const { headers } = options;
      requireThat(options.baseURL === baseURL && options.proxy === false && options.maxRedirects === 0
        && options.confluenceNoRetry === true && options.timeout === 30_000
        && options.httpsAgent == null && options.httpAgent == null && options.socketPath == null
        && options.transport == null && options.auth == null && options.beforeRedirect == null
        && headers.get('Authorization') === auth.Authorization && headers.get('Cookie') === auth.Cookie
        && Object.keys(headers.toJSON()).every(name => ['accept', 'content-type', 'authorization', 'cookie'].includes(name.toLowerCase())), 'ADAPTER_REFUSED');
      // No async hop between the binding check and the operation's admission.
      return adapter(options, transportBinding);
    };
    return Object.freeze({ client, assertCurrent, assertNoBoundAuth });
  }

  reload();
  const runtime = Object.freeze({ reload, list, allows });
  clientBindings.set(runtime, bindClient);
  bulkBindings.set(runtime, bindBulk);
  reloadObservers.set(runtime, observers);
  return runtime;
}

// Internal only. Neither the preflight's client nor a dispatch capability is
// returned to the model/UI; callers must supply their own route/effect gate.
function bindPiPermissionClient(runtime, generation, adapter) {
  const bind = clientBindings.get(runtime);
  requireThat(bind && typeof adapter === 'function', 'ADAPTER_REFUSED');
  return bind(generation, adapter);
}

function bindPiPermissionBulk(runtime, generation, action) {
  const bind = bulkBindings.get(runtime);
  requireThat(bind, 'NOT_ALLOWED');
  return bind(generation, action);
}

function onPiPermissionReload(runtime, listener) {
  const observers = reloadObservers.get(runtime);
  requireThat(observers && typeof listener === 'function', 'NOT_ALLOWED');
  observers.add(listener);
}

module.exports = { createPiPermissionRuntime, bindPiPermissionClient, bindPiPermissionBulk, bulkPermissionProof, onPiPermissionReload };
