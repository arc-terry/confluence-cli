const { normalizePiPermissions, isPiActionAllowed } = require('../lib/pi/permission-policy');

const actions = [
  'page.create', 'folder.create', 'page.update', 'page.move', 'page.delete',
  'comment.create', 'comment.delete', 'property.set', 'property.delete',
  'attachment.upload', 'attachment.delete', 'version.delete',
  'bulk.copy_tree', 'bulk.trash', 'bulk.purge_versions',
];

// These tests catch implicit grants, partial validation, coercion and mutable aliases.
test.each([undefined, {}])('missing or empty policy grants nothing: %j', raw => {
  const policy = normalizePiPermissions(raw);
  expect(policy).toEqual({});
  expect(Object.getPrototypeOf(policy)).toBe(Object.prototype);
  expect(Object.isFrozen(policy)).toBe(true);
  for (const action of actions) expect(isPiActionAllowed(policy, action, ['ENG'])).toBe(false);
});

test('keeps exact action and space assignments distinct', () => {
  const policy = normalizePiPermissions({ ENG: ['page.update'], SANDBOX: ['bulk.trash'] });
  expect(isPiActionAllowed(policy, 'page.update', ['ENG'])).toBe(true);
  expect(isPiActionAllowed(policy, 'bulk.trash', ['SANDBOX'])).toBe(true);
  for (const [action, keys] of [
    ['bulk.trash', ['ENG']], ['page.update', ['SANDBOX']],
    ['page.update', ['eng']], ['page.update', ['OPS']],
    ['page.update', []], ['page.unknown', ['ENG']], ['PAGE.UPDATE', ['ENG']],
  ]) expect(isPiActionAllowed(policy, action, keys)).toBe(false);
});

test.each(actions)('recognizes only an independent exact grant for %s', action => {
  const policy = normalizePiPermissions({ ENG: [action] });
  for (const requested of actions) {
    expect(isPiActionAllowed(policy, requested, ['ENG']))
      .toBe(requested === action && requested !== 'bulk.purge_versions');
  }
});

test('requires every endpoint, including both copy endpoints, without enabling cross-space routing', () => {
  const policy = normalizePiPermissions({ ENG: ['bulk.copy_tree', 'page.move'], SANDBOX: ['bulk.copy_tree'] });
  expect(isPiActionAllowed(policy, 'bulk.copy_tree', ['ENG', 'SANDBOX'])).toBe(true);
  expect(isPiActionAllowed(policy, 'bulk.copy_tree', ['SANDBOX', 'ENG'])).toBe(true);
  expect(isPiActionAllowed(policy, 'bulk.copy_tree', ['ENG', 'ENG'])).toBe(true);
  expect(isPiActionAllowed(policy, 'bulk.copy_tree', ['ENG', 'OPS'])).toBe(false);
  expect(isPiActionAllowed(policy, 'page.move', ['ENG', 'SANDBOX'])).toBe(false);
});

test('retains purge for display but never grants it, including alongside ordinary version delete', () => {
  const policy = normalizePiPermissions({ ENG: ['version.delete', 'bulk.purge_versions'] });
  expect(policy.ENG).toEqual(['bulk.purge_versions', 'version.delete']);
  expect(isPiActionAllowed(policy, 'version.delete', ['ENG'])).toBe(true);
  expect(isPiActionAllowed(policy, 'bulk.purge_versions', ['ENG'])).toBe(false);
});

test('copies, sorts and recursively freezes the normalized map', () => {
  const raw = { SANDBOX: ['page.update', 'bulk.trash'], ENG: ['page.update'] };
  const policy = normalizePiPermissions(raw);
  expect(Object.keys(policy)).toEqual(['ENG', 'SANDBOX']);
  expect(policy.SANDBOX).toEqual(['bulk.trash', 'page.update']);
  expect(policy).not.toBe(raw);
  expect(policy.ENG).not.toBe(raw.ENG);
  expect(Object.isFrozen(policy)).toBe(true);
  expect(Object.isFrozen(policy.ENG)).toBe(true);
  expect(Object.isFrozen(policy.SANDBOX)).toBe(true);
  raw.ENG.push('page.delete');
  raw.SANDBOX.reverse();
  raw.OPS = ['page.delete'];
  expect(Reflect.set(policy, 'OPS', ['page.delete'])).toBe(false);
  expect(() => policy.ENG.push('page.delete')).toThrow(TypeError);
  expect(policy).toEqual({ ENG: ['page.update'], SANDBOX: ['bulk.trash', 'page.update'] });
  expect(isPiActionAllowed(policy, 'page.delete', ['ENG'])).toBe(false);
});

test('supports null-prototype records, empty lists and own special-name keys safely', () => {
  const raw = Object.create(null);
  raw.__proto__ = ['page.update'];
  raw.constructor = [];
  raw['~alice_1.@-'] = ['page.create'];
  raw['A'.repeat(64)] = [];
  const policy = normalizePiPermissions(raw);
  expect(Object.getPrototypeOf(policy)).toBe(Object.prototype);
  expect(Object.hasOwn(policy, '__proto__')).toBe(true);
  expect(isPiActionAllowed(policy, 'page.update', ['__proto__'])).toBe(true);
  expect(isPiActionAllowed(policy, 'page.update', ['constructor'])).toBe(false);
  expect(isPiActionAllowed(policy, 'page.update', ['toString'])).toBe(false);
  expect(isPiActionAllowed(policy, 'page.create', ['~alice_1.@-'])).toBe(true);
});

const invalidMaps = [
  ['null', null], ['array record', []], ['string', 'ENG'], ['number', 1], ['boolean', true],
  ['non-plain record', new Date()], ['inherited record', Object.create({ ENG: ['page.update'] })],
  ...['*', '', ' ENG', 'ENG ', 'A/B', 'A\n', 'é', 'A'.repeat(65)].map(key => [JSON.stringify(key), { [key]: [] }]),
  ['unknown beside valid', { ENG: ['page.update'], OPS: ['secret-unknown-action'] }],
  ['duplicate action', { ENG: ['page.update', 'page.update'] }],
  ['case collision', { ENG: ['page.update'], eng: [] }],
  ['non-array', { ENG: 'page.update' }], ['null list', { ENG: null }],
  ['sparse array', { ENG: new Array(1) }], ['non-string action', { ENG: [1] }],
  ['too many actions', { ENG: Array(16).fill('page.update') }],
  ['array extra field', { ENG: Object.assign(['page.update'], { extra: true }) }],
  ['array subclass', { ENG: new (class extends Array {})('page.update') }],
  ['non-enumerable map field', Object.defineProperty({}, 'ENG', { value: ['page.update'] })],
  ['symbol map field', { [Symbol('space')]: [] }],
  ['symbol array field', { ENG: Object.assign([], { [Symbol('action')]: true }) }],
  ['non-enumerable array item', { ENG: Object.defineProperty([], '0', { value: 'page.update' }) }],
  ['too many spaces', Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`S${i}`, []]))],
];

test.each(invalidMaps)('rejects the entire invalid policy with a fixed safe diagnostic: %s', (_name, raw) => {
  expect(() => normalizePiPermissions(raw)).toThrow(expect.objectContaining({
    code: 'INVALID_POLICY', message: 'Invalid Pi permission policy.',
  }));
});

test('accepts the entry and action-count boundaries', () => {
  const raw = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`S${i}`, []]));
  raw.S0 = actions;
  const policy = normalizePiPermissions(raw);
  expect(Object.keys(policy)).toHaveLength(256);
  expect(isPiActionAllowed(policy, 'page.update', ['S0'])).toBe(true);
  expect(isPiActionAllowed(policy, 'page.update', ['S1'])).toBe(false);
});

test('rejects map and array accessors without evaluating them', () => {
  let reads = 0;
  const get = () => { reads++; throw new Error('must not leak'); };
  const raw = Object.defineProperty({ ENG: ['page.update'] }, 'OPS', { enumerable: true, get });
  const list = Object.defineProperty([], '0', { enumerable: true, get });
  for (const value of [raw, { ENG: list }]) {
    expect(() => normalizePiPermissions(value)).toThrow(expect.objectContaining({ code: 'INVALID_POLICY' }));
  }
  expect(reads).toBe(0);
});

test.each([undefined, null, 'ENG', {}, [], [undefined], [null], [1], [''], ['*'], [' ENG'], ['A\n'], new Array(1)])(
  'denies missing or invalid endpoint scope: %j', endpoints => {
    const policy = normalizePiPermissions({ ENG: ['page.update'] });
    expect(isPiActionAllowed(policy, 'page.update', endpoints)).toBe(false);
  },
);

test('accepts 256 endpoints but denies 257, checking every endpoint within the bound', () => {
  const policy = normalizePiPermissions({ ENG: ['page.update'], OPS: [] });
  const endpoints = Array(256).fill('ENG');
  expect(isPiActionAllowed(policy, 'page.update', endpoints)).toBe(true);
  expect(isPiActionAllowed(policy, 'page.update', [...endpoints, 'ENG'])).toBe(false);
  endpoints[255] = 'OPS';
  expect(isPiActionAllowed(policy, 'page.update', endpoints)).toBe(false);
});

test('rejects oversized decoded arrays before enumerating their entries or descriptors', () => {
  const policy = normalizePiPermissions({ ENG: ['page.update'] });
  const actions = Array(16).fill('page.update');
  const endpoints = Array(257).fill('ENG');
  const ownKeys = jest.spyOn(Reflect, 'ownKeys');
  const descriptors = jest.spyOn(Object, 'getOwnPropertyDescriptors');
  try {
    expect(() => normalizePiPermissions({ ENG: actions }))
      .toThrow(expect.objectContaining({ code: 'INVALID_POLICY' }));
    const allowed = isPiActionAllowed(policy, 'page.update', endpoints);
    for (const array of [actions, endpoints]) {
      expect(ownKeys.mock.calls.some(([value]) => value === array)).toBe(false);
      expect(descriptors.mock.calls.some(([value]) => value === array)).toBe(false);
    }
    expect(allowed).toBe(false);
  } finally {
    ownKeys.mockRestore();
    descriptors.mockRestore();
  }
});

test('denies invalid policies and endpoint accessors without evaluating them', () => {
  let reads = 0;
  const endpoints = Object.defineProperty([], '0', { get() { reads++; return 'ENG'; } });
  const policy = normalizePiPermissions({ ENG: ['page.update'] });
  expect(isPiActionAllowed(policy, 'page.update', endpoints)).toBe(false);
  for (const invalid of [null, undefined, { ENG: ['page.update'], OPS: ['bad'] }, Object.create({ ENG: ['page.update'] })]) {
    expect(isPiActionAllowed(invalid, 'page.update', ['ENG'])).toBe(false);
  }
  expect(reads).toBe(0);
});
