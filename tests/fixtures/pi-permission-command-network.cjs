/* global process */
// Preload for isolated command tests/stock Pi smoke. Never contacts a service.
const fs = require('node:fs');
function deny() {
  if (process.env.PI_PERMISSION_NETWORK_AUDIT) fs.appendFileSync(process.env.PI_PERMISSION_NETWORK_AUDIT, 'blocked\n');
  throw new Error('NETWORK_DISABLED_FOR_PERMISSION_COMMAND_TEST');
}
require('node:net').Socket.prototype.connect = deny;
require('node:http').request = deny;
require('node:http').get = deny;
require('node:https').request = deny;
require('node:https').get = deny;
for (const method of ['lookup', 'resolve', 'resolve4', 'resolve6']) require('node:dns')[method] = deny;
require('node:dgram').createSocket = deny;
globalThis.fetch = deny;
globalThis.WebSocket = class { constructor() { deny(); } };
