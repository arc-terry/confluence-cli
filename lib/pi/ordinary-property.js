const { types: { isProxy } } = require('node:util');
const { DEFAULT_LIMITS } = require('./write-authorization');

const validPropertyKey = key => typeof key === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => { throw Object.assign(new Error('INVALID_INPUT'), { code: 'INVALID_INPUT' }); };
const tooLarge = () => { throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' }); };
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;
const PROPERTY_BYTES = DEFAULT_LIMITS.maxPropertyBytes;

// Snapshot only JSON data, without calling accessors, invoking toJSON,
// interpolating non-JSON values, or losing their identity through JSON.stringify.
// The result is deterministic across object key order; it is the actual value
// spelling inserted into the one approved PUT.
function propertyValueJson(value, limit = PROPERTY_BYTES, assertText) {
  const chunks = [];
  const ancestors = new Set();
  let used = 0;
  function append(text) {
    used += Buffer.byteLength(text);
    if (used > limit) tooLarge();
    chunks.push(text);
  }
  function text(s) {
    if (s.length > limit - used) tooLarge();
    if (UNPAIRED_SURROGATE.test(s)) invalid();
    assertText?.(s);
    append(JSON.stringify(s));
  }
  function visit(v, depth) {
    if (v === null || typeof v === 'boolean') { append(String(v)); return; }
    if (typeof v === 'string') { text(v); return; }
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || Object.is(v, -0) || (Number.isInteger(v) && !Number.isSafeInteger(v))) invalid();
      append(JSON.stringify(v)); return;
    }
    if (typeof v !== 'object' || isProxy(v) || ancestors.has(v) || depth >= 30) invalid();
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalid();
    const keys = Reflect.ownKeys(v);
    if (keys.length > limit) tooLarge();
    if (array ? keys.length !== v.length + 1 : keys.some(key => typeof key !== 'string')) invalid();
    if (!array) keys.sort();
    ancestors.add(v);
    append(array ? '[' : '{');
    const total = array ? v.length : keys.length;
    for (let i = 0; i < total; i++) {
      const key = array ? String(i) : keys[i];
      const field = Object.getOwnPropertyDescriptor(v, key);
      if (!field?.enumerable || !Object.hasOwn(field, 'value')) invalid();
      if (i) append(',');
      if (!array) { text(key); append(':'); }
      visit(field.value, depth + 1);
    }
    append(array ? ']' : '}');
    ancestors.delete(v);
  }
  visit(value, 0);
  return chunks.join('');
}

function propertyEffect(key, serializedValue, priorVersion) {
  return `{"key":${JSON.stringify(key)},"value":${serializedValue},"version":{"number":${priorVersion + 1}}}`;
}

// Call only after the checked wire parser has established valid UTF-8/JSON.
// Evidence must not depend on parsing two different decimal spellings to the
// same IEEE-754 value (e.g. a partially rounded stored property value).
function verifyPropertyNumberSpellings(bytes) {
  const source = bytes.toString('utf8');
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted && ch === '\\') { i++; continue; }
    if (ch === '"') { quoted = !quoted; continue; }
    if (!quoted && (ch === '-' || (ch >= '0' && ch <= '9'))) {
      number.lastIndex = i;
      const literal = number.exec(source)?.[0];
      if (literal !== JSON.stringify(Number(literal))) invalid();
      i = number.lastIndex - 1;
    }
  }
}

module.exports = { validPropertyKey, record, propertyValueJson, propertyEffect, verifyPropertyNumberSpellings, PROPERTY_BYTES };
