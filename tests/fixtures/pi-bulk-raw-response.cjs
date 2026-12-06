const { Buffer } = require('node:buffer');

// Mirror the fixed Node adapter's response shape without creating a socket.
// Normalized headers are intentionally separate from the raw parser evidence.
function inertResponse(config, status, data) {
  const rawHeaders = status === 204 ? [] : ['Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(Buffer.isBuffer(data) ? data : JSON.stringify(data)))];
  return { config, status, data, headers: { 'content-type': 'application/json' },
    request: { res: { statusCode: status, complete: true, rawHeaders, rawTrailers: [] } } };
}

module.exports = { inertResponse };
