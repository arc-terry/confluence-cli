// Eligibility only: callers must supply trusted actions and verified endpoint keys.
// This module neither resolves a profile nor issues execution authority.
const ACTIONS = new Set([
  'page.create', 'folder.create', 'page.update', 'page.move', 'page.delete',
  'comment.create', 'comment.delete', 'property.set', 'property.delete',
  'attachment.upload', 'attachment.delete', 'version.delete',
  'bulk.copy_tree', 'bulk.trash', 'bulk.purge_versions',
]);
const SPACE_KEY = /^[A-Za-z0-9_~.@-]{1,64}$/;
const MAX_SPACES = 256;

function invalidPolicy() {
  const error = new Error('Invalid Pi permission policy.');
  error.code = 'INVALID_POLICY';
  return error;
}

function validSpaceKey(value) {
  return typeof value === 'string' && SPACE_KEY.test(value);
}

// Inspect descriptors, not values, so decoded data cannot invoke accessors.
function denseArrayValues(value, maxLength) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) throw invalidPolicy();
  const length = Object.getOwnPropertyDescriptor(value, 'length').value;
  if (length > maxLength) throw invalidPolicy();
  if (Reflect.ownKeys(value).length !== length + 1) throw invalidPolicy();
  const result = [];
  for (let i = 0; i < length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, String(i));
    if (!field || !field.enumerable || !Object.hasOwn(field, 'value')) throw invalidPolicy();
    result.push(field.value);
  }
  return result;
}

/** Normalize only the decoded profile piPermissions map; absence grants nothing. */
function normalizePiPermissions(raw) {
  try {
    if (raw === undefined) return Object.freeze({});
    if (raw === null || typeof raw !== 'object') throw invalidPolicy();
    const prototype = Object.getPrototypeOf(raw);
    if (prototype !== Object.prototype && prototype !== null) throw invalidPolicy();
    const keys = Reflect.ownKeys(raw);
    if (keys.length > MAX_SPACES) throw invalidPolicy();
    const seen = new Set();
    const entries = [];
    for (const key of keys) {
      if (!validSpaceKey(key) || seen.has(key.toLowerCase())) throw invalidPolicy();
      seen.add(key.toLowerCase());
      const field = Object.getOwnPropertyDescriptor(raw, key);
      if (!field || !field.enumerable || !Object.hasOwn(field, 'value')) throw invalidPolicy();
      const actions = denseArrayValues(field.value, ACTIONS.size);
      if (actions.some(action => !ACTIONS.has(action)) || new Set(actions).size !== actions.length) {
        throw invalidPolicy();
      }
      entries.push([key, Object.freeze(actions.sort())]);
    }
    entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    // fromEntries makes even __proto__ an own data field without changing the prototype.
    return Object.freeze(Object.fromEntries(entries));
  } catch {
    // Never propagate data, accessor/parser messages or partial grants.
    throw invalidPolicy();
  }
}

/** Exact all-endpoint eligibility; deployment/routing restrictions remain independent. */
function isPiActionAllowed(policy, action, spaceKeys) {
  if (!ACTIONS.has(action) || action === 'bulk.purge_versions') return false;
  try {
    const endpoints = denseArrayValues(spaceKeys, MAX_SPACES);
    if (endpoints.length === 0 || endpoints.some(key => !validSpaceKey(key))) return false;
    // Validate as a whole even on defensive calls with something other than a snapshot.
    const snapshot = normalizePiPermissions(policy);
    return endpoints.every(key => Object.hasOwn(snapshot, key) && snapshot[key].includes(action));
  } catch {
    return false;
  }
}

module.exports = { normalizePiPermissions, isPiActionAllowed };
