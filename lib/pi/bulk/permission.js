const { getBulkAction } = require('./contract');

// Mirrored by the worker from checked protocol input, not from model policy.
function permissionContext(role, generation, normalized, policy, plan) {
  return { role, generation, action: getBulkAction(normalized), normalized, policy,
    planDigest: plan?.planDigest ?? null };
}

module.exports = { permissionContext };
