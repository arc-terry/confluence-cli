const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const maxBytes = 256 * 1024;
const fixture = {
  domain: ' HTTPS://docs.example.invalid/confluence/ ',
  apiPath: ' /rest/api/ ',
  protocol: ' HTTPS ',
  authType: ' BASIC ',
  token: ' test-only-token ',
  email: ' test-only-login ',
  cookie: ' session=test-only-cookie ',
  piPermissions: { ENG: ['page.update'] },
};
let dir;
let file;
let originalEnv;
let configApi;

beforeEach(() => {
  originalEnv = process.env;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-permission-runtime-'));
  file = path.join(dir, 'config.json');
  process.env = {
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    CONFLUENCE_CONFIG_DIR: dir,
    CONFLUENCE_KEYCHAIN: 'off',
    NETRC: path.join(dir, 'no-netrc'),
  };
  jest.resetModules();
  configApi = require('../lib/config');
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = originalEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

function envelope(profile = fixture) {
  return { activeProfile: 'default', profiles: { default: profile } };
}

function save(contents = envelope()) {
  fs.writeFileSync(file, typeof contents === 'string' || Buffer.isBuffer(contents)
    ? contents : JSON.stringify(contents));
}

function load() {
  expect(configApi.loadPiPermissionProfile).toEqual(expect.any(Function));
  return configApi.loadPiPermissionProfile();
}

function expectLoadError(code) {
  // Check the interface first, so a missing implementation is not mistaken for sanitized failure.
  expect(configApi.loadPiPermissionProfile).toEqual(expect.any(Function));
  try {
    configApi.loadPiPermissionProfile();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code, message: code });
    expect(error.cause).toBeUndefined();
    return;
  }
  throw new Error(`Expected ${code}`);
}

describe('checked Pi permission profile', () => {
  test('normalizes the connection and grants from one bounded descriptor observation', () => {
    save();
    const open = jest.spyOn(fs, 'openSync');
    const read = jest.spyOn(fs, 'readSync');
    const close = jest.spyOn(fs, 'closeSync');
    const observation = load();
    expect(observation).toMatchObject({
      profileName: 'default',
      config: {
        domain: 'docs.example.invalid/confluence', protocol: 'https', apiPath: '/rest/api',
        authType: 'basic', token: 'test-only-token', email: 'test-only-login', cookie: 'session=test-only-cookie',
        readOnly: false,
      },
      grants: { ENG: ['page.update'] },
      readOnly: false,
    });
    expect(Object.isFrozen(observation.grants.ENG)).toBe(true);
    expect(open.mock.calls.filter(([target]) => target === file)).toHaveLength(1);
    const descriptor = open.mock.results[0].value;
    expect(read.mock.calls.length).toBeGreaterThan(0);
    for (const [fd, buffer, offset, length] of read.mock.calls) {
      expect(fd).toBe(descriptor);
      expect(buffer.length).toBeLessThanOrEqual(maxBytes + 1);
      expect(offset + length).toBeLessThanOrEqual(maxBytes + 1);
    }
    expect(close.mock.calls).toEqual([[descriptor]]);
  });

  test('selects the exact environment profile over the active profile and defaults when neither is set', () => {
    const data = envelope();
    data.profiles.second = { ...fixture, domain: 'other.example.invalid', piPermissions: { OPS: ['bulk.trash'] } };
    data.profiles.unselected = { ...fixture, piPermissions: null };
    save(data);
    process.env.CONFLUENCE_PROFILE = 'second';
    expect(load()).toMatchObject({ profileName: 'second', config: { domain: 'other.example.invalid' }, grants: { OPS: ['bulk.trash'] } });
    process.env.CONFLUENCE_PROFILE = 'SECOND';
    expectLoadError('PROFILE_REQUIRED');
    process.env.CONFLUENCE_PROFILE = ' second ';
    expectLoadError('PROFILE_REQUIRED');
    data.profiles[' second '] = data.profiles.second;
    save(data);
    expect(load().profileName).toBe(' second ');
    delete process.env.CONFLUENCE_PROFILE;
    delete data.activeProfile;
    save(data);
    expect(load()).toMatchObject({ profileName: 'default', grants: { ENG: ['page.update'] } });
  });

  test('an explicitly empty profile selector fails closed in Pi but still falls back in standalone', () => {
    save({ activeProfile: 'active', profiles: { active: fixture } });
    process.env.CONFLUENCE_PROFILE = '';
    expectLoadError('PROFILE_REQUIRED');
    const onResolvedProfile = jest.fn();
    configApi.getConfig(undefined, { throwOnError: true, onResolvedProfile });
    expect(onResolvedProfile).toHaveBeenCalledWith({ source: 'profile', profileName: 'active' });
  });

  test.each(['missing', 'constructor', '__proto__'])('does not fall back for a missing own profile: %s', label => {
    save(envelope());
    process.env.CONFLUENCE_PROFILE = label;
    expectLoadError('PROFILE_REQUIRED');
  });

  test('does not mistake a legacy flat config for a grant-bearing profile', () => {
    save(fixture);
    expectLoadError('PROFILE_REQUIRED');
    expect(configApi.getConfig(undefined, { throwOnError: true }).domain).toBe('docs.example.invalid/confluence');
  });

  test('an absent saved policy grants nothing, including with legacy write flags enabled', () => {
    save(envelope({ ...fixture, piPermissions: undefined }));
    process.env.CONFLUENCE_PI_WRITES = 'true';
    process.env.CONFLUENCE_PI_WRITE_SPACES = 'ENG';
    expect(load().grants).toEqual({});
  });

  test.each([null, { ENG: ['page.update'], OPS: ['test-only-unknown-action'] }, { ENG: 'page.update' }])(
    'rejects an invalid selected policy atomically (%j)', policy => {
      save(envelope({ ...fixture, piPermissions: policy }));
      expectLoadError('INVALID_POLICY');
    },
  );

  test('a complete environment-only connection cannot borrow saved grants', () => {
    process.env.CONFLUENCE_DOMAIN = 'other.example.invalid';
    process.env.CONFLUENCE_API_TOKEN = 'test-only-env-token';
    expectLoadError('PROFILE_REQUIRED');
    save();
    expectLoadError('PROFILE_REQUIRED');
    expect(configApi.getConfig().domain).toBe('other.example.invalid');
  });

  test.each([
    'CONFLUENCE_DOMAIN', 'CONFLUENCE_HOST', 'CONFLUENCE_PASSWORD', 'CONFLUENCE_USERNAME', 'CONFLUENCE_PROTOCOL',
    'CONFLUENCE_AUTH_TYPE', 'CONFLUENCE_COOKIE', 'CONFLUENCE_TLS_CA_CERT', 'CONFLUENCE_API_PATH', 'CONFLUENCE_PAGE_API',
    'CONFLUENCE_FORCE_CLOUD', 'CONFLUENCE_ALLOW_INSECURE_HTTP', 'CONFLUENCE_SITE_URL', 'HTTPS_PROXY',
    'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA',
  ])('does not silently retarget grants with an unsupported %s override', key => {
    save();
    process.env[key] = 'test-only-override';
    expectLoadError('INVALID_CONFIG');
  });

  test('does not fall back to an external token store for protected loads', () => {
    save(envelope({ ...fixture, token: undefined }));
    fs.writeFileSync(process.env.NETRC, 'machine docs.example.invalid login test-only-login password test-only-netrc-token\n');
    expectLoadError('INVALID_CONFIG');
    expect(configApi.getConfig().token).toBe('test-only-netrc-token');
  });

  test.each([
    [true, 'false', true], [false, '  YES  ', true], [false, '1', true],
    [false, 'on', true], [false, 'true', true], [false, 'false', false],
  ])('combines saved %s and environment %j read-only independently', (saved, env, wanted) => {
    save(envelope({ ...fixture, readOnly: saved }));
    process.env.CONFLUENCE_READ_ONLY = env;
    expect(load()).toMatchObject({ readOnly: wanted, config: { readOnly: wanted } });
  });

  test('missing and nonregular observations fail without disclosing the path', () => {
    expectLoadError('CONFIG_UNAVAILABLE');
    fs.mkdirSync(file);
    expectLoadError('INVALID_CONFIG');
  });

  test.each([
    '{"token":"test-only-truncated', 'null', '[]', '{"profiles":[]}', '{"profiles":{},"activeProfile":1}',
    '{"profiles":{"default":null}}',
  ])('rejects malformed JSON or envelope shape (%s)', contents => {
    save(contents);
    expectLoadError('INVALID_CONFIG');
  });

  test.each([
    ['envelope', () => `{"profiles":{},"profiles":{"default":${JSON.stringify(fixture)}}}`],
    ['selected grant', () => JSON.stringify(envelope()).replace('"ENG":["page.update"]', '"ENG":[],"\\u0045NG":["page.update"]')],
    ['unselected array element', () => `{"profiles":{"default":${JSON.stringify(fixture)},"unselected":[{"__proto__":1,"\\u005f_proto__":2}]}}`],
  ])('rejects a duplicate decoded JSON key in the %s', (_, contents) => {
    save(contents());
    expectLoadError('INVALID_CONFIG');
  });

  test.each([
    ['unknown key', { other: 'test-only-extra-path' }],
    ['prototype-named key', { ['__proto__']: 'test-only-extra-path' }],
    ['blank CA cert', { caCert: '  ' }],
    ['blank client cert', { clientCert: '' }],
    ['blank client key', { clientKey: '\t' }],
    ['non-string path', { clientKey: true }],
  ])('rejects malformed saved TLS with bearer auth: %s', (_, mtls) => {
    save(envelope({ ...fixture, authType: 'bearer', mtls }));
    expectLoadError('INVALID_CONFIG');
  });

  test('preserves privately normalized saved TLS and deployment selections', () => {
    const caCert = path.join(dir, 'test-only-ca.pem');
    const clientCert = path.join(dir, 'test-only-client.pem');
    const clientKey = path.join(dir, 'test-only-client.key');
    save(envelope({ ...fixture, authType: 'bearer', mtls: { caCert: ` ${caCert} `, clientCert, clientKey }, forceCloud: true,
      batchTrashDataCenter: { apiBaseUrl: 'https://docs.example.invalid/confluence/rest/api', version: '7.13.8' } }));
    const { config } = load();
    expect(config).toMatchObject({ mtls: { caCert, clientCert, clientKey }, forceCloud: true,
      batchTrashDataCenter: { apiBaseUrl: 'https://docs.example.invalid/confluence/rest/api', version: '7.13.8' } });
    expect(Object.isFrozen(config.mtls)).toBe(true);
    expect(Object.isFrozen(config.batchTrashDataCenter)).toBe(true);
  });

  test('connection-only observation returns the same private resolver state but no grants', () => {
    save();
    const { grants, ...wanted } = load();
    expect(grants).toEqual({ ENG: ['page.update'] });
    save(envelope({ ...fixture, piPermissions: { ENG: ['not-an-action'] } }));
    const open = jest.spyOn(fs, 'openSync');
    expect(configApi.loadPiPermissionConnection).toEqual(expect.any(Function));
    expect(configApi.loadPiPermissionConnection()).toEqual(wanted);
    expect(open.mock.calls.filter(([target]) => target === file)).toHaveLength(1);
    expectLoadError('INVALID_POLICY');
  });

  test('accepts valid escaped keys and ignores JSON-like text inside strings', () => {
    const contents = JSON.stringify({ ...envelope(), ignored: '{"ENG":1,"ENG":2} ] \\"' })
      .replace('"ENG":["page.update"]', '"\\u0045NG":["page.update"]');
    save(contents);
    expect(load().grants).toEqual({ ENG: ['page.update'] });
  });

  test('rejects invalid UTF-8 even where replacement decoding would yield syntactically valid JSON', () => {
    save(Buffer.concat([Buffer.from('{"ignored":"'), Buffer.from([0xc0, 0xaf]), Buffer.from(`",${JSON.stringify(envelope()).slice(1)}`)]));
    expectLoadError('INVALID_CONFIG');
  });

  test('accepts exactly 256 KiB and refuses larger files without reading beyond the sentinel byte', () => {
    const json = JSON.stringify(envelope());
    save(json.padEnd(maxBytes));
    expect(load().grants).toEqual({ ENG: ['page.update'] });
    save(json.padEnd(maxBytes + 1024));
    const read = jest.spyOn(fs, 'readSync');
    expectLoadError('INVALID_CONFIG');
    expect(read.mock.results.reduce((total, { value }) => total + value, 0)).toBe(maxBytes + 1);
  });

  test('rejects deep nesting in an unrelated field before it can affect the checked load', () => {
    save(`{"ignored":${'['.repeat(1000)}0${']'.repeat(1000)},${JSON.stringify(envelope()).slice(1)}`);
    expectLoadError('INVALID_CONFIG');
  });

  test.each([
    { domain: 'fixture:secret@docs.example.invalid' }, { domain: 'docs.example.invalid?test-only-secret' },
    { apiPath: '/rest/api#test-only-secret' }, { apiPath: '/another-instance/%2e%2e/rest/api' },
    { domain: 'docs.example.invalid/confluence/../other' }, { authType: 'test-only-invalid-auth' },
    { readOnly: 'false' }, { protocol: 'http' }, { linkStyle: 'test-only-invalid-style' },
    { plantumlFormat: 'test-only-invalid-format' }, { authType: 'none' },
  ])('refuses unsafe selected connection inputs (%j) without emitting resolver diagnostics', override => {
    save(envelope({ ...fixture, ...override }));
    const warn = jest.spyOn(console, 'error').mockImplementation(() => {});
    expectLoadError('INVALID_CONFIG');
    expect(warn).not.toHaveBeenCalled();
  });
});

function runtime(options) {
  expect(() => require.resolve('../lib/pi/permission-runtime')).not.toThrow();
  const { createPiPermissionRuntime } = require('../lib/pi/permission-runtime');
  return createPiPermissionRuntime(options);
}

describe('Pi permission runtime generations', () => {
  test('loads once at startup, lists from memory and only changes permissions on reload', () => {
    save();
    const open = jest.spyOn(fs, 'openSync');
    const session = runtime();
    const opens = () => open.mock.calls.filter(([target]) => target === file).length;
    const initial = session.list();
    expect(opens()).toBe(1);
    expect(session.list()).toBe(initial);
    expect(initial).toEqual({ generation: expect.any(Number), status: 'loaded', profileName: 'default', grants: { ENG: ['page.update'] } });
    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.isFrozen(initial)).toBe(true);
    expect(Object.isFrozen(initial.grants)).toBe(true);
    expect(Object.isFrozen(initial.grants.ENG)).toBe(true);
    expect(session.allows(initial.generation, 'page.update', ['ENG'])).toBe(true);
    expect(session.allows(initial.generation, 'page.update', ['eng'])).toBe(false);
    expect(session.allows(initial.generation, 'unknown.action', ['ENG'])).toBe(false);
    expect(session.allows(initial.generation + 1, 'page.update', ['ENG'])).toBe(false);
    expect(session.allows(String(initial.generation), 'page.update', ['ENG'])).toBe(false);

    save(envelope({ ...fixture, piPermissions: { ENG: ['bulk.copy_tree'], OPS: ['bulk.copy_tree'] } }));
    const beforeReload = opens();
    expect(session.list()).toBe(initial);
    expect(session.allows(initial.generation, 'page.update', ['ENG'])).toBe(true);
    expect(opens()).toBe(beforeReload);
    const updated = session.reload();
    expect(opens()).toBe(beforeReload + 1);
    expect(updated.generation).toBe(initial.generation + 1);
    expect(session.list()).toBe(updated);
    expect(session.allows(initial.generation, 'page.update', ['ENG'])).toBe(false);
    expect(session.allows(updated.generation, 'page.update', ['ENG'])).toBe(false);
    expect(session.allows(updated.generation, 'bulk.copy_tree', ['ENG', 'OPS'])).toBe(true);
    expect(session.allows(updated.generation, 'bulk.copy_tree', ['ENG', 'OTHER'])).toBe(false);
  });

  test('publishes a denied generation when the loader throws and never revives an old ticket', () => {
    save();
    const loadProfile = jest.fn(load);
    const session = runtime({ loadProfile });
    const first = session.list();
    expect(loadProfile).toHaveBeenCalledTimes(1);
    expect(session.allows(first.generation, 'page.update', ['ENG'])).toBe(true);
    loadProfile.mockImplementationOnce(() => {
      throw Object.assign(new Error('test-only-private-message'), { code: 'test-only-private-code' });
    });
    const failed = session.reload();
    expect(failed).toEqual({ generation: first.generation + 1, status: 'denied', grants: {}, code: 'CONFIG_UNAVAILABLE' });
    expect(Object.isFrozen(failed.grants)).toBe(true);
    expect(session.list()).toBe(failed);
    expect(session.allows(first.generation, 'page.update', ['ENG'])).toBe(false);
    expect(session.allows(failed.generation, 'page.update', ['ENG'])).toBe(false);
    const recovered = session.reload();
    expect(loadProfile).toHaveBeenCalledTimes(3);
    expect(recovered).toEqual({ ...first, generation: first.generation + 2 });
    expect(session.allows(first.generation, 'page.update', ['ENG'])).toBe(false);
    expect(session.allows(recovered.generation, 'page.update', ['ENG'])).toBe(true);
    expect(session.reload().generation).toBe(recovered.generation + 1);
    expect(session.allows(recovered.generation, 'page.update', ['ENG'])).toBe(false);
  });

  test('propagates only a fixed code for an actual invalid policy reload', () => {
    save();
    const session = runtime();
    const first = session.list();
    save(envelope({ ...fixture, piPermissions: { ENG: ['page.update'], OPS: ['test-only-invalid-action'] } }));
    expect(session.reload()).toEqual({ generation: first.generation + 1, status: 'denied', grants: {}, code: 'INVALID_POLICY' });
    expect(session.allows(first.generation, 'page.update', ['ENG'])).toBe(false);
  });

  test('startup fail-closes when no saved file is available', () => {
    const session = runtime();
    const denied = session.list();
    expect(denied).toEqual({ generation: expect.any(Number), status: 'denied', code: 'CONFIG_UNAVAILABLE', grants: {} });
    expect(session.allows(denied.generation, 'page.update', ['ENG'])).toBe(false);
  });

  test('read-only denies all grants even when the environment explicitly sets false', () => {
    save(envelope({ ...fixture, readOnly: true }));
    process.env.CONFLUENCE_READ_ONLY = 'false';
    const session = runtime();
    const safe = session.list();
    expect(safe).toEqual({ generation: expect.any(Number), status: 'denied', profileName: 'default', code: 'READ_ONLY', grants: {} });
    expect(session.allows(safe.generation, 'page.update', ['ENG'])).toBe(false);
  });

  test.each(['control\n', 'a'.repeat(65)])('omits an unsafe profile label %j without changing exact selection', label => {
    save({ activeProfile: label, profiles: { [label]: fixture } });
    const session = runtime();
    const safe = session.list();
    expect(safe).toEqual({ generation: expect.any(Number), status: 'loaded', grants: { ENG: ['page.update'] } });
    expect(session.allows(safe.generation, 'page.update', ['ENG'])).toBe(true);
  });

  test('publishes detached grants even when an injected load returns mutable data', () => {
    save();
    const result = { ...load(), grants: { ENG: ['page.update'] } };
    const session = runtime({ loadProfile: () => result });
    result.grants.ENG.push('bulk.trash');
    expect(session.allows(session.list().generation, 'bulk.trash', ['ENG'])).toBe(false);
    expect(session.allows(session.list().generation, 'page.update', ['ENG'])).toBe(true);
  });
});
