const { spawnSync } = require('node:child_process');
const { program } = require('../bin/confluence');
const { buildArgs, buildPiReadArgs } = require('../lib/pi/operation-policy');

const INPUTS = Object.freeze({
  confluence_read: { pageId: '123', format: 'markdown' },
  confluence_search: { query: 'release', limit: 10, start: 0, cql: true },
  confluence_info: { pageId: '123' },
  confluence_spaces: { limit: 500 },
  confluence_children: { pageId: '123', recursive: true, maxDepth: 2, type: 'all', format: 'tree', showUrl: true, showId: true },
  confluence_export: { pageId: '123', destination: 'exports', format: 'markdown', file: 'page.md', recursive: true, maxDepth: 2, dryRun: true, referencedOnly: true },
  confluence_convert: { inputFile: 'input.md', outputFile: 'output.xml', inputFormat: 'markdown', outputFormat: 'storage' },
  confluence_find: { title: 'Release Notes', space: 'ENG' },
  confluence_versions: { pageId: '123' },
  confluence_comments: { pageId: '123', limit: 25, start: 0, location: 'footer', depth: 'all', all: true },
  confluence_attachments: { pageId: '123', limit: 5, pattern: '*.png', download: true, destination: 'downloads' },
  confluence_property_list: { pageId: '123', start: 0, limit: 25, all: true },
  confluence_property_get: { pageId: '123', key: 'meta' },
  confluence_create: { title: 'Folder', spaceKey: 'ENG', type: 'folder', format: 'storage' },
  confluence_create_child: { title: 'Child Folder', parentId: '123', type: 'folder', format: 'storage' },
  confluence_update: { pageId: '123', title: 'Updated' },
  confluence_move: { pageId: '123', newParentId: '456', title: 'Moved' },
  confluence_delete: { pageId: '123' },
  confluence_copy_tree_preview: { sourcePageId: '123', targetParentId: '456', title: 'Copy', maxDepth: 2, exclude: 'Draft*', delayMs: 0, copySuffix: ' (Copy)' },
  confluence_copy_tree: { sourcePageId: '123', targetParentId: '456', title: 'Copy', maxDepth: 2, exclude: 'Draft*', delayMs: 0, copySuffix: ' (Copy)' },
  confluence_comment_create: { pageId: '123', content: 'Comment', format: 'storage', parent: '88', location: 'inline' },
  confluence_comment_delete: { commentId: '88' },
  confluence_property_set: { pageId: '123', key: 'meta', value: { ready: true } },
  confluence_property_delete: { pageId: '123', key: 'meta' },
  confluence_attachment_upload: { pageId: '123', files: ['a.txt', 'b.txt'], comment: 'upload', replace: true, minorEdit: true },
  confluence_attachment_delete: { pageId: '123', attachmentId: '99' },
  confluence_version_delete: { pageId: '123', versionNumber: 2 },
  confluence_versions_purge_preview: { pageId: '123' },
  confluence_versions_purge: { pageId: '123', throttle: 0.25 },
  confluence_trash_page_inspect: { pageId: '123' },
  confluence_trash_page_execute: { pageId: '123', expected: 'a'.repeat(64) },
  confluence_trash_page_status: { pageId: '123', instance: 'a'.repeat(64), apiBase: 'b'.repeat(64), spaceKey: 'ENG' },
});

function parseWithRealCommand(argv) {
  const args = [...argv];
  if (args[0] === '--json') args.shift();
  const commandName = args.shift();
  const command = program.commands.find((candidate) => candidate.name() === commandName);
  if (!command) throw new Error(`Real CLI command not found: ${commandName}`);
  return { commandName, parsed: command.parseOptions(args) };
}

test.each(Object.entries(INPUTS))('%s generated argv is accepted by the real Commander definition', (toolName, input) => {
  const argv = buildArgs(toolName, input);
  const { parsed } = parseWithRealCommand(argv);

  expect(parsed.unknown).toEqual([]);
});

test('typed read data cannot become global or subcommand option authority', () => {
  // Parser only: replace callbacks before invoking the actual Commander root.
  const r = spawnSync(process.execPath, ['-e', `
    const { program } = require('./bin/confluence');
    const { buildPiReadArgs } = require('./lib/pi/operation-policy');
    const command = program.commands.find(cmd => cmd.name() === 'find');
    command.action((title, options) => process.stdout.write(JSON.stringify({ title, space: options.space,
      profile: program.opts().profile ?? null })));
    program.parse(buildPiReadArgs('confluence_find', { title: '--json', space: '--profile=synthetic', profile: 'ignored' }), { from: 'user' });
  `], { cwd: require('node:path').resolve(__dirname, '..'), env: process.env, encoding: 'utf8' });
  expect(r.stderr).toEqual('');
  expect(r.status).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({ title: '--json', space: '--profile=synthetic', profile: null });
  expect(() => buildPiReadArgs('confluence_trash_page_status', {})).toThrow();
});

function runMockedTrash(operation, failure) {
  return spawnSync(process.execPath, ['-e', `
    const axios = require('axios');
    const MockAdapter = require('axios-mock-adapter');
    const create = axios.create;
    const failure = process.argv[2];
    if (failure === 'profile-pin') {
      const fs = require('node:fs');
      const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'pi-trash-profile-'));
      process.env.CONFLUENCE_CONFIG_DIR = dir;
      delete process.env.CONFLUENCE_DOMAIN;
      delete process.env.CONFLUENCE_AUTH_TYPE;
      fs.writeFileSync(dir + '/config.json', JSON.stringify({ profiles: { default: {
        domain: 'wiki.example.test', authType: 'none',
        batchTrashDataCenter: { version: '7.13.8', apiBaseUrl: 'https://wiki.example.test/rest/api' },
      } } }));
      process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    }
    axios.create = (config) => {
      const instance = create(config);
      const http = new MockAdapter(instance, { onNoMatch: 'throwException' });
      http.onGet('/server-information').reply(failure === 'server-404' || failure === 'profile-pin' ? 404 : 200, { version: '9.2.0', buildNumber: 9000, baseUrl: 'https://wiki.example.test', body: 'private response marker' });
      http.onGet('/content/123', { params: { status: 'current', expand: 'space,version,ancestors' } }).reply(200, { id: '123', type: 'page', status: 'current', title: 'Draft', version: { number: 4 }, space: { key: 'ENG' }, ancestors: failure === 'page-metadata' ? undefined : [] });
      http.onGet('/content/123', { params: { status: 'any', expand: 'space' } }).reply(200, { id: '123', type: 'page', status: 'trashed', space: { key: 'ENG' } }, { 'Content-Type': 'application/json' });
      http.onGet('/content/123/child/page').reply(200, { results: [], size: 0, start: 0, limit: failure === 'children-limit' ? undefined : 1, _links: failure === 'children-paginated' ? { next: '/next' } : {} });
      if (!failure) http.onDelete('/content/123', { params: { status: 'current' } }).reply(200);
      return instance;
    };
    const { stableFingerprint } = require('./lib/pi/preflight');
    const { buildArgs } = require('./lib/pi/operation-policy');
    const apiBase = stableFingerprint('https://wiki.example.test/rest/api');
    const instance = stableFingerprint(['https://wiki.example.test/rest/api', 'https://wiki.example.test']);
    const expected = stableFingerprint({ id: '123', title: 'Draft', version: 4, spaceKey: 'ENG', parentId: null, instance });
    process.argv.splice(1, process.argv.length, require.resolve('./bin/index'), ...buildArgs(process.argv[1], { pageId: '123', expected, instance, apiBase, spaceKey: 'ENG' }));
    require('./bin/index');
  `, operation, failure ?? ''], {
    encoding: 'utf8',
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CONFLUENCE_'))),
      CONFLUENCE_DOMAIN: 'wiki.example.test', CONFLUENCE_AUTH_TYPE: 'none' },
  });
}

test.each(['confluence_trash_page_inspect', 'confluence_trash_page_execute'])('%s passes the real --json pre-action hook and runs with mocked HTTP', (operation) => {
  const result = runMockedTrash(operation);
  if (result.status !== 0) throw new Error(result.stderr);
  expect(JSON.parse(result.stdout)).toMatchObject(operation.endsWith('inspect')
    ? { id: '123', title: 'Draft', childIds: [], expected: expect.stringMatching(/^[a-f0-9]{64}$/) }
    : { id: '123', dispatch: 'sent', httpStatus: 200 });
});

test('the real hidden status command requires the approved instance and uses exact read-back', () => {
  const result = runMockedTrash('confluence_trash_page_status');
  if (result.status !== 0) throw new Error(result.stderr);
  expect(JSON.parse(result.stdout)).toEqual({ id: '123', state: 'trashed' });
});

test('real inspector obtains the pin from the saved profile even if server-information is unavailable', () => {
  const result = runMockedTrash('confluence_trash_page_inspect', 'profile-pin');
  if (result.status !== 0) throw new Error(result.stderr);
  expect(JSON.parse(result.stdout)).toMatchObject({ id: '123' });
});

test.each([
  ['server-404', 'SERVER_INFO_HTTP', 404],
  ['page-metadata', 'PAGE_METADATA_INVALID', null],
  ['children-limit', 'CHILD_PAGINATION_INVALID', null],
  ['children-paginated', 'CHILD_PAGINATION_INVALID', null],
])('real inspector identifies %s without emitting its raw response', (failure, code, status) => {
  const result = runMockedTrash('confluence_trash_page_inspect', failure);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(JSON.parse(result.stderr)).toMatchObject({ code, status, details: null });
  expect(result.stderr).not.toContain('private response marker');
  expect(result.stderr).not.toContain('wiki.example.test');
});

test('bulk copy execution enables real CLI partial-failure signaling', () => {
  const argv = buildArgs('confluence_copy_tree', INPUTS.confluence_copy_tree);
  expect(argv).toContain('--fail-on-error');
  expect(parseWithRealCommand(argv).parsed.unknown).toEqual([]);
});
