const fs = require('node:fs');
const { TextDecoder } = require('node:util');

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 32;

class PiPermissionConfigError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function invalid() {
  throw new PiPermissionConfigError('INVALID_CONFIG');
}

// Walk the JSON structure before parsing into objects: JSON.parse itself keeps
// the last spelling of each key. Decode each key with the same JSON semantics.
function decodeJson(text) {
  let i = 0;
  const scalar = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  function whitespace() {
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n') i++;
  }
  function string() {
    const start = i++;
    while (i < text.length) {
      const ch = text[i++];
      if (ch === '"') return start;
      if (ch === '\\') i++;
    }
    invalid();
  }
  function value(depth) {
    whitespace();
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      if (depth >= MAX_DEPTH) invalid();
      i++;
      const keys = ch === '{' ? new Set() : null;
      const end = keys ? '}' : ']';
      whitespace();
      if (text[i] !== end) {
        for (;;) {
          whitespace();
          if (keys) {
            if (text[i] !== '"') invalid();
            const start = string();
            const key = JSON.parse(text.slice(start, i));
            if (keys.has(key)) invalid();
            keys.add(key);
            whitespace();
            if (text[i++] !== ':') invalid();
          }
          value(depth + 1);
          whitespace();
          if (text[i] !== ',') break;
          i++;
        }
      }
      if (text[i++] !== end) invalid();
    } else if (ch === '"') {
      string();
    } else {
      scalar.lastIndex = i;
      if (!scalar.test(text)) invalid();
      i = scalar.lastIndex;
    }
  }
  value(0);
  whitespace();
  if (i !== text.length) invalid();
  return JSON.parse(text);
}

function readBytes(file) {
  // Nonblocking open avoids waiting on a FIFO before we can reject its type.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) invalid();
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_BYTES) invalid();
    return bytes.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function readPiPermissionFile(file) {
  let bytes;
  try {
    bytes = readBytes(file);
  } catch (error) {
    if (error instanceof PiPermissionConfigError) throw error;
    throw new PiPermissionConfigError('CONFIG_UNAVAILABLE');
  }
  try {
    // Preserve a BOM so it is rejected as non-JSON, just as with JSON.parse.
    return decodeJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    invalid();
  }
}

module.exports = { readPiPermissionFile, PiPermissionConfigError };
