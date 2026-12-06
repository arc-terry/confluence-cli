const { TextDecoder } = require('node:util');

const invalid = () => { throw new SyntaxError('Invalid JSON wire evidence'); };

// Callers bound the bytes and decide what HTTP status/metadata counts as
// evidence. This grammar never silently repairs byte or JSON ambiguity.
function parseWire(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // JSON.parse alone keeps the last duplicate key and can round a fractional
  // version/space identity to an integer. Walk before decoding into objects.
  let i = 0;
  const space = /[ \t\r\n]*/y;
  const scalar = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  function skipSpace() {
    space.lastIndex = i;
    space.exec(text);
    i = space.lastIndex;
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
    skipSpace();
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      if (depth >= 32) invalid();
      i++;
      const keys = ch === '{' ? new Set() : null;
      const end = keys ? '}' : ']';
      skipSpace();
      if (text[i] !== end) {
        for (;;) {
          skipSpace();
          if (keys) {
            if (text[i] !== '"') invalid();
            const start = string();
            const key = JSON.parse(text.slice(start, i));
            if (keys.has(key)) invalid();
            keys.add(key);
            skipSpace();
            if (text[i++] !== ':') invalid();
          }
          value(depth + 1);
          skipSpace();
          if (text[i] !== ',') break;
          i++;
        }
      }
      if (text[i++] !== end) invalid();
    } else if (ch === '"') {
      string();
    } else {
      scalar.lastIndex = i;
      const match = scalar.exec(text);
      if (!match) invalid();
      i = scalar.lastIndex;
      if (ch === '-' || (ch >= '0' && ch <= '9')) {
        const number = Number(match[0]);
        if (!Number.isFinite(number) || (Number.isInteger(number)
            && (!Number.isSafeInteger(number) || !/^-?\d+$/.test(match[0])))) invalid();
      }
    }
  }
  skipSpace();
  if (text[i] !== '{') invalid();
  value(0);
  skipSpace();
  if (i !== text.length) invalid();
  return JSON.parse(text);
}

module.exports = { parseWire };
