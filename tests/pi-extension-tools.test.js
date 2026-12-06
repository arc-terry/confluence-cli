const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const READS = [
  'confluence_read', 'confluence_search', 'confluence_info', 'confluence_spaces', 'confluence_children',
  'confluence_export', 'confluence_convert', 'confluence_find', 'confluence_versions', 'confluence_comments',
  'confluence_attachments', 'confluence_property_list', 'confluence_property_get',
];
const inline = { pageId: '123', content: '<p>Replacement</p>' };
const update = { tool: 'confluence_update', input: inline };
const create = { tool: 'confluence_create', input: { spaceKey: 'ENG', title: 'New page', content: inline.content } };
const createChild = { tool: 'confluence_create_child', input: { parentId: '123', title: 'New page', content: inline.content } };
const footer = { tool: 'confluence_comment_create', input: { pageId: '123', content: '<p>Footer — 漢</p>' } };
const footerGrant = { ENG: ['comment.create'] };
const property = { tool: 'confluence_property_set', input: { pageId: '123', key: 'review.state_1', value: { state: 'synthetic-new-state', score: 2, flags: [true, 'false', null] } } };
const propertyGrant = { ENG: ['property.set'] };
const stockDir = process.env.PI_PERMISSION_PI_DIR;
const updateGrant = { ENG: ['page.update'] };
const legacy = { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG' };
const list = { command: 'list' };

// Load the manifest entrypoint exactly as an extension. The native HTTPS
// request function is replaced before import and never opens a socket.
const child = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createJiti } from 'jiti';

const scenario = JSON.parse(process.env.PI_EXTENSION_SCENARIO);
const config = path.join(process.env.CONFLUENCE_CONFIG_DIR, 'config.json');
const token = 'synthetic-registration-token';
let step;
let controller;
let propertyReads;
// Only hold the final POST above the production adapter. Abort on the next
// turn before allowing the shared RequestGate to hand it off.
const { RequestGate } = createRequire(import.meta.url)('./lib/request-gate');
const acquire = RequestGate.prototype.acquire;
RequestGate.prototype.acquire = async function (options) {
  if (options.method === 'post' && step?.stop === 'before-post') {
    queueMicrotask(() => controller.abort());
    await Promise.resolve();
  }
  return acquire.call(this, options);
};
const events = [];
const cli = [];
const wire = [];
function save(grants, overrides = {}, selected = 'primary') {
  const record = { domain: 'docs.example.invalid/confluence', token, authType: 'bearer', piPermissions: grants, ...overrides };
  fs.writeFileSync(config, JSON.stringify({ activeProfile: selected, profiles: { primary: record, secondary: record, [selected]: record } }));
}
if (scenario.rawConfig !== undefined) fs.writeFileSync(config, scenario.rawConfig);
else if (!scenario.noProfile) save(scenario.grants, scenario.profile, scenario.selected);
const page = { id: '123', title: 'Release Notes', space: { key: 'ENG', id: 8 }, version: { number: 7 }, type: 'page', status: 'current' };
https.request = (options, receive) => {
  const req = new EventEmitter();
  req.destroy = () => {};
  req.end = bytes => {
    events.push(options.method);
    wire.push({ method: options.method, path: options.path, body: bytes && JSON.parse(bytes.toString('utf8')) });
    if (options.method === 'POST' && step.stop === 'after-post') controller.abort();
    if (options.hostname !== 'docs.example.invalid' || options.headers.Authorization !== 'Bearer ' + token) throw Error('wrong terminal authority');
    let data = { ...page, ...step.metadata };
    if (options.path.includes('/rest/api/space/')) data = { id: 8, key: 'ENG', type: 'global', ...step.space };
    if (options.method === 'GET' && events.at(-2) === 'confirm') data = { ...data, ...step.recheck };
    let status = options.method === 'POST' ? 201 : 200;
    if (step.tool === 'confluence_property_set' && options.path.includes('/rest/api/content/123/property/')) {
      const propertyRecord = { id: '852', key: step.input.key, version: { number: 4 }, value: { state: 'synthetic-old-state' },
        content: { id: page.id, type: page.type, status: page.status, space: page.space, version: page.version, title: page.title } };
      if (options.method === 'GET' && ++propertyReads === step.missingProperty) status = 404;
      data = options.method === 'PUT' ? { ...propertyRecord, value: step.input.value, version: { number: 5 }, ...step.propertyProof } : propertyRecord;
    } else if (options.method === 'PUT') data = { ...data, version: { number: 8 }, body: { storage: { representation: 'storage', value: '<p>Replacement</p>' } } };
    if (options.method === 'POST' && step.tool === 'confluence_comment_create') data = {
      id: '789', type: 'comment', status: 'current', version: { number: 1 }, ancestors: [],
      container: { id: page.id, type: 'page', status: 'current', space: page.space }, extensions: { location: 'footer' },
      body: { storage: { representation: 'storage', value: '<p>Footer — 漢</p>' } }, ...step.postProof,
    };
    else if (options.method === 'POST') data = { ...page, id: '456', title: 'New page', version: { number: 1 },
      ancestors: step.tool === 'confluence_create_child' ? [{ id: '123', type: 'page' }] : [],
      body: { storage: { representation: 'storage', value: '<p>Replacement</p>' } }, ...step.postProof };
    if (options.method !== 'GET' && step.proof) data = step.proof;
    queueMicrotask(() => {
      const res = Object.assign(new EventEmitter(), { statusCode: status, rawHeaders: ['Content-Type', 'application/json'],
        rawTrailers: [], complete: true, destroy() {} });
      receive(res);
      res.emit('data', Buffer.from(JSON.stringify(data)));
      res.emit('end');
    });
  };
  return req;
};

const jiti = createJiti(import.meta.url, { fsCache: false });
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const entry = await jiti.import(path.resolve(manifest.pi.extensions[0]));
const tools = new Map();
const commands = new Map();
entry.createConfluenceExtension({
  async runCommand(options) {
    cli.push({ args: options.args, mutation: options.mutation, expectJson: options.expectJson, maxOutputBytes: options.maxOutputBytes });
    if (options.mutation) throw Error('Write routed to CLI');
    return { stdout: 'untrusted synthetic read', stderr: '', truncated: false };
  },
})({ registerTool: tool => tools.set(tool.name, tool), registerCommand: (name, def) => commands.set(name, def) });
const results = [];
const notices = [];
for (step of scenario.steps ?? []) {
  controller = new AbortController();
  propertyReads = 0;
  const ctx = { cwd: scenario.cwd ?? process.cwd(), mode: step.mode ?? 'tui', hasUI: step.hasUI ?? true,
    ui: { notify: text => notices.push(text), async confirm(_title, message) {
      events.push('confirm');
      notices.push(message);
      if (step.bodyLimitAfterPrompt !== undefined) process.env.CONFLUENCE_PI_MAX_BODY_BYTES = String(step.bodyLimitAfterPrompt);
      if (step.onConfirm === 'invalid-reload') {
        save(null);
        await commands.get('confluence-permissions').handler('reload', ctx);
        save(step.recoverGrants ?? scenario.grants);
        await commands.get('confluence-permissions').handler('reload', ctx);
      } else if (step.onConfirm === 'other-write') {
        const nested = await tools.get('confluence_create_child').execute('nested-call',
          { parentId: '123', title: 'Concurrent child', content: '<p>Synthetic</p>' }, undefined, undefined, ctx);
        results.push(nested);
      } else if (step.onConfirm === 'connection-drift') save(scenario.grants, { token: 'synthetic-replacement-token' });
      else if (step.onConfirm === 'profile-drift') save(scenario.grants, {}, 'secondary');
      return step.answer ?? true;
    } } };
  if (Object.hasOwn(step, 'save')) save(step.save);
  if (step.command) {
    const command = commands.get('confluence-permissions');
    if (command) await command.handler(step.command, ctx);
  } else if (step.tool) {
    const tool = tools.get(step.tool);
    let args = step.repeat ? { ...step.input, content: step.repeat[0].repeat(step.repeat[1]) } : step.input;
    if (step.rawValue) {
      const rawValues = { date: new Date(0), sparse: Array(2), undefinedMember: { state: undefined }, infinite: Infinity,
        overflow: '漢'.repeat(90_000), lateGetter: Object.defineProperty({}, 'state', { enumerable: true, get() { throw new Error('fixture getter invoked'); } }) };
      args = { ...args, value: rawValues[step.rawValue] };
    }
    try {
      if (!tool) results.push(null);
      else if (step.viaPi) {
        const { runToolCall } = await import(pathToFileURL(path.resolve(process.env.PI_PERMISSION_PI_DIR, '../pi-agent-core/dist/agent-loop.js')).href);
        let prepared = false; let validated = false;
        const def = { ...tool, execute: (id, input, signal, update) => tool.execute(id, input, signal, update, ctx),
          ...(tool.prepareArguments && { prepareArguments(raw) { prepared = true; return tool.prepareArguments(raw); } }) };
        const toolCall = { type: 'toolCall', id: 'synthetic-call', name: tool.name, arguments: args };
        const outcome = await runToolCall(toolCall, { tools: [def], assistantMessage: { role: 'assistant', content: [toolCall] },
          context: { messages: [], tools: [def] }, signal: controller.signal, beforeToolCall() { validated = true; } });
        results.push({ ...outcome.result, isError: outcome.isError, prepared, validated });
      } else results.push(await tool.execute('synthetic-call', args, controller.signal, undefined, ctx));
    } catch (error) { results.push({ error: error.code, message: error.message }); }
  }
}
process.stdout.write(JSON.stringify({ registered: [...tools.keys()], commands: [...commands.keys()],
  schemas: Object.fromEntries([...tools].filter(([k]) => ['confluence_update', 'confluence_create', 'confluence_create_child', 'confluence_comment_create', 'confluence_property_set'].includes(k))
    .map(([k, tool]) => [k, tool.parameters])), results, events, wire, notices, cli }));
`;

function run(scenario = {}, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-public-registration-'));
  try {
    const networkAudit = path.join(dir, 'network.log');
    const run = spawnSync(process.execPath, ['--input-type=module'], {
      cwd: root, input: child, encoding: 'utf8', timeout: 15000,
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, TMPDIR: dir,
        CONFLUENCE_CONFIG_DIR: dir, CONFLUENCE_KEYCHAIN: 'off', NETRC: path.join(dir, 'no-netrc'),
        PI_OFFLINE: '1', PI_EXTENSION_SCENARIO: JSON.stringify(scenario), ...env,
        NODE_OPTIONS: `--require=${path.join(__dirname, 'fixtures/pi-permission-command-network.cjs')}`,
        PI_PERMISSION_NETWORK_AUDIT: networkAudit },
    });
    if (run.status !== 0) throw new Error(`${run.error ?? ''}\n${run.stderr}`);
    expect(fs.existsSync(networkAudit)).toBe(false);
    return JSON.parse(run.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const details = output => output.results.map(result => result?.details);

test.each([{}, legacy])('the manifest entrypoint exposes one command, all thirteen reads, and only guarded writes with env %j', env => {
  const out = run({ steps: [list] }, env);
  expect(out.registered).toEqual([...READS, 'confluence_update', 'confluence_create', 'confluence_create_child', 'confluence_comment_create', 'confluence_property_set']);
  expect(out.commands).toEqual(['confluence-permissions']);
  expect(out.notices[0]).toMatch(/Generation: 1.*Effective grants.*None/is);
  expect(out.notices[0]).toContain('top-level footer comments with inline storage');
  expect(out.notices[0]).toContain('replacement of existing page properties');
  expect(out.notices[0]).toContain('Bulk and other ordinary writes are unavailable');
  expect(out.schemas.confluence_update).toMatchObject({ required: ['pageId', 'content'], additionalProperties: false });
  expect(out.schemas.confluence_comment_create).toMatchObject({ required: ['pageId', 'content'], additionalProperties: false,
    properties: { pageId: { type: 'string', pattern: '^[1-9][0-9]{0,31}$' }, content: { type: 'string', minLength: 1, maxLength: 1048576, pattern: '\\S' } } });
  expect(Object.keys(out.schemas.confluence_comment_create.properties)).toEqual(['pageId', 'content']);
  expect(out.schemas.confluence_property_set).toMatchObject({ required: ['pageId', 'key', 'value'], additionalProperties: false,
    properties: { pageId: { type: 'string', pattern: '^[1-9][0-9]{0,31}$' }, key: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' } } });
  expect(Object.keys(out.schemas.confluence_property_set.properties)).toEqual(['pageId', 'key', 'value']);
  expect(out.events).toEqual([]);
  expect(out.cli).toEqual([]);
});

test('public footer sends one approved exact POST and keeps the verified ID in structured details only', () => {
  const out = run({ grants: footerGrant, steps: [list, footer] });
  expect(out.events).toEqual(['GET', 'confirm', 'GET', 'POST']);
  expect(out.wire.map(({ path }) => path)).toEqual([
    '/confluence/rest/api/content/123?expand=space%2Cversion', '/confluence/rest/api/content/123?expand=space%2Cversion',
    '/confluence/rest/api/content?expand=ancestors%2Cbody.storage%2Ccontainer%2Cversion',
  ]);
  expect(out.wire.at(-1).body).toEqual({ type: 'comment', container: { id: '123', type: 'page' }, extensions: { location: 'footer' },
    body: { storage: { representation: 'storage', value: footer.input.content } } });
  expect(out.notices[0]).toContain('ENG: comment.create');
  expect(out.notices[1]).toContain('Untrusted owner title: "Release Notes"');
  expect(out.results).toEqual([{ content: [{ type: 'text', text: 'Confluence footer comment creation verified.' }],
    details: { status: 'created', commentId: '789' }, isError: false }]);
  expect(JSON.stringify([out.notices, out.results])).not.toMatch(/synthetic-registration-token|<p>/);
  expect(out.cli).toEqual([]);
});

test('public footer grant comes from the same list/reload runtime, not page.create or a stale approval', () => {
  const out = run({ grants: { ENG: ['page.create'] }, steps: [list, { save: footerGrant, command: 'list' }, footer,
    { command: 'reload' }, { ...footer, onConfirm: 'invalid-reload', recoverGrants: footerGrant }, footer] }, legacy);
  expect(out.notices[0]).toEqual(out.notices[1]);
  expect(out.notices[0]).toContain('ENG: page.create');
  expect(out.notices.some(text => text.includes('Generation: 2') && text.includes('ENG: comment.create'))).toBe(true);
  expect(out.notices.some(text => text.includes('Generation: 3') && text.includes('INVALID_POLICY'))).toBe(true);
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'NOT_ALLOWED' }, { status: 'not_dispatched', code: 'STALE_GENERATION' },
    { status: 'created', commentId: '789' }]);
  expect(out.events).toEqual(['GET', 'GET', 'confirm', 'GET', 'confirm', 'GET', 'POST']);
  expect(out.cli).toEqual([]);
});

test('public footer shares the ordinary write lock and never retries an unproved POST', () => {
  const out = run({ grants: { ENG: ['comment.create', 'page.create'] },
    steps: [{ ...footer, onConfirm: 'other-write', postProof: { version: null } }] });
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'WRITE_BUSY' }, { status: 'unknown', code: 'WRITE_UNVERIFIED' }]);
  expect(out.events).toEqual(['GET', 'confirm', 'GET', 'POST']);
  expect(out.results[1].isError).toBe(true);
  expect(out.results[1].content[0].text).toMatch(/unknown.*Do not retry/);
  expect(out.cli).toEqual([]);
});

const badFooterArgs = [
  { ...footer.input, pageId: 123 }, { ...footer.input, pageId: '0123' }, { ...footer.input, pageId: '123\n' },
  { ...footer.input, content: 42 }, { ...footer.input, content: ' \t' }, { ...footer.input, content: '\ud800' },
  { ...footer.input, parent: '456' }, { ...footer.input, parentId: '456' }, { ...footer.input, location: 'inline' },
  { ...footer.input, inlineSelection: 'selection' }, { ...footer.input, inlineProperties: {} },
  { ...footer.input, location: 'footer' }, { ...footer.input, format: 'storage' }, { ...footer.input, format: 'html' },
  { ...footer.input, contentFile: 'comment.xml' }, { ...footer.input, profile: 'other' },
];

test('public footer directly refuses reply/anchor/file/selector or noncanonical input before any read', () => {
  const out = run({ grants: footerGrant, steps: badFooterArgs.map(input => ({ ...footer, input })) });
  expect(details(out)).toEqual(badFooterArgs.map(() => ({ status: 'not_dispatched', code: 'INVALID_INPUT' })));
  expect(out.events).toEqual([]);
  expect(out.cli).toEqual([]);
});

(stockDir ? test : test.skip)('public footer uses stock Pi pre-coercion preparation to reject raw inputs and UTF-8 overflow', () => {
  const bad = badFooterArgs.map(input => ({ ...footer, input, viaPi: true }));
  const overflow = { ...footer, viaPi: true, repeat: ['é', 524289] };
  const out = run({ grants: footerGrant, steps: [...bad, overflow] }, { PI_PERMISSION_PI_DIR: stockDir });
  expect(out.results.map(({ isError, prepared, validated }) => [isError, prepared, validated])).toEqual(
    Array.from({ length: bad.length + 1 }, () => [true, true, false]));
  expect(out.events).toEqual([]);
  expect(out.cli).toEqual([]);
  const valid = run({ grants: footerGrant, steps: [{ ...footer, viaPi: true }] }, { PI_PERMISSION_PI_DIR: stockDir });
  expect(valid.results[0]).toMatchObject({ isError: false, prepared: true, validated: true, details: { status: 'created', commentId: '789' } });
  expect(valid.events).toEqual(['GET', 'confirm', 'GET', 'POST']);
});

const propertyTarget = '/confluence/rest/api/content/123/property/review.state_1?expand=content%2Cversion';
const ownerTarget = '/confluence/rest/api/content/123?expand=space%2Cversion';
const propertyTrace = ['GET', 'GET', 'confirm', 'GET', 'GET', 'PUT'];

test('public property replaces one existing version with an approved scoped PUT and fixed verified result', () => {
  const out = run({ grants: propertyGrant, steps: [list, property] });
  expect(out.events).toEqual(propertyTrace);
  expect(out.wire).toEqual([
    { method: 'GET', path: ownerTarget }, { method: 'GET', path: propertyTarget },
    { method: 'GET', path: ownerTarget }, { method: 'GET', path: propertyTarget },
    { method: 'PUT', path: propertyTarget, body: { key: property.input.key, value: property.input.value, version: { number: 5 } } },
  ]);
  expect(out.notices[0]).toContain('ENG: property.set');
  expect(out.notices[1]).toContain('property version 4 to 5');
  expect(JSON.stringify([out.notices, out.results])).not.toMatch(/synthetic-(?:old-state|new-state|registration-token)/);
  expect(out.results).toEqual([{ content: [{ type: 'text', text: 'Confluence property replacement verified.' }],
    details: { status: 'updated' }, isError: false }]);
  expect(out.cli).toEqual([]);
});

test.each([{ ENG: ['page.update', 'property.delete'] }, { eng: ['property.set'] }])('public property %j denies before the keyed read or prompt', grants => {
  const out = run({ grants, steps: [property] }, legacy);
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'NOT_ALLOWED' }]);
  expect(out.wire).toEqual([{ method: 'GET', path: ownerTarget }]);
  expect(out.events).toEqual(['GET']);
  expect(out.cli).toEqual([]);
});

test('public property uses the same list/reload runtime and cannot reuse a stale approval', () => {
  const out = run({ grants: { ENG: ['page.update'] }, steps: [list, { save: propertyGrant, command: 'list' }, property,
    { command: 'reload' }, { ...property, onConfirm: 'invalid-reload', recoverGrants: propertyGrant }, property] });
  expect(out.notices[0]).toEqual(out.notices[1]);
  expect(out.notices.some(text => text.includes('Generation: 2') && text.includes('ENG: property.set'))).toBe(true);
  expect(out.notices.some(text => text.includes('Generation: 3') && text.includes('INVALID_POLICY'))).toBe(true);
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'NOT_ALLOWED' }, { status: 'not_dispatched', code: 'STALE_GENERATION' },
    { status: 'updated' }]);
  expect(out.events).toEqual(['GET', 'GET', 'GET', 'confirm', ...propertyTrace]);
  expect(out.cli).toEqual([]);
});

test('public property refuses a missing key on either read and cannot create it', () => {
  const out = run({ grants: propertyGrant, steps: [1, 2].map(missingProperty => ({ ...property, missingProperty })) });
  expect(details(out)).toEqual(Array(2).fill({ status: 'not_dispatched', code: 'PREFLIGHT_FAILED' }));
  expect(out.events).toEqual(['GET', 'GET', 'GET', 'GET', 'confirm', 'GET', 'GET']);
  expect(out.cli).toEqual([]);
});

test('public property preserves the shared write lock and UNKNOWN after an unproved PUT', () => {
  const out = run({ grants: { ENG: ['property.set', 'page.create'] }, steps: [{ ...property, onConfirm: 'other-write', propertyProof: { version: { number: 4 } } }] });
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'WRITE_BUSY' }, { status: 'unknown', code: 'WRITE_UNVERIFIED' }]);
  expect(out.events).toEqual(propertyTrace);
  expect(out.results[1].content[0].text).toMatch(/unknown.*Do not retry/);
  expect(out.cli).toEqual([]);
});

const badPropertyArgs = [
  { ...property.input, pageId: 123 }, { ...property.input, pageId: '0123' }, { ...property.input, key: 42 },
  { ...property.input, key: 'a/b' }, { ...property.input, key: 'a%2fb' }, { ...property.input, key: '_not-literal' },
  { pageId: '123', key: 'review.state_1' }, { ...property.input, valueFile: 'fixture.json' }, { ...property.input, create: true },
  { ...property.input, version: 1 }, { ...property.input, args: [] },
];

test('public property direct calls reject wrong shape and non-native or over-budget values before reads', () => {
  const bad = badPropertyArgs.map(input => ({ ...property, input }));
  const nonNative = ['date', 'sparse', 'undefinedMember', 'infinite', 'lateGetter'].map(rawValue => ({ ...property, rawValue }));
  const out = run({ grants: propertyGrant, steps: [...bad, ...nonNative, { ...property, rawValue: 'overflow' }] });
  expect(details(out)).toEqual([...Array(bad.length + nonNative.length).fill({ status: 'not_dispatched', code: 'INVALID_INPUT' }),
    { status: 'not_dispatched', code: 'PAYLOAD_TOO_LARGE' }]);
  expect(out.events).toEqual([]);
  expect(out.cli).toEqual([]);
});

(stockDir ? test : test.skip)('public property stock preparation rejects before coercion and preserves exact native JSON on allowed calls', () => {
  const bad = badPropertyArgs.map(input => ({ ...property, input, viaPi: true }));
  const nonNative = ['date', 'sparse', 'undefinedMember', 'infinite', 'lateGetter', 'overflow'].map(rawValue => ({ ...property, rawValue, viaPi: true }));
  const out = run({ grants: propertyGrant, steps: [...bad, ...nonNative] }, { PI_PERMISSION_PI_DIR: stockDir });
  expect(out.results.map(({ isError, prepared, validated }) => [isError, prepared, validated])).toEqual(
    Array.from({ length: bad.length + nonNative.length }, () => [true, true, false]));
  expect(out.events).toEqual([]);
  expect(out.cli).toEqual([]);
  const values = ['{"synthetic":true}', 'false', '2', '', false, null, 2, [null, '12', false], property.input.value];
  const valid = run({ grants: propertyGrant, steps: values.map(value => ({ ...property, input: { ...property.input, value }, viaPi: true })) },
    { PI_PERMISSION_PI_DIR: stockDir });
  expect(valid.results).toEqual(values.map(() => ({ prepared: true, validated: true, isError: false,
    content: [{ type: 'text', text: 'Confluence property replacement verified.' }], details: { status: 'updated' } })));
  expect(valid.wire.filter(wire => wire.method === 'PUT').map(({ body }) => body.value)).toEqual(values);
  expect(valid.events).toEqual(values.flatMap(() => propertyTrace));
});

test('registered update performs actual guarded mutation after local confirmation without spawning CLI', () => {
  const out = run({ grants: updateGrant, steps: [list, update] });
  expect(out.events).toEqual(['GET', 'confirm', 'GET', 'PUT']);
  expect(out.cli).toEqual([]);
  expect(out.wire.at(-1)).toEqual({ method: 'PUT', path: '/confluence/rest/api/content/123?expand=body.storage%2Cspace%2Cversion', body: {
    id: '123', type: 'page', title: 'Release Notes', space: { key: 'ENG' },
    body: { storage: { value: inline.content, representation: 'storage' } }, version: { number: 8 },
  } });
  expect(details(out)).toEqual([{ status: 'updated' }]);
  expect(out.notices[0]).toContain('ENG: page.update');
  expect(JSON.stringify([out.notices, out.results])).not.toMatch(/synthetic-registration-token|<p>/);
});

test.each([
  [create, '/confluence/rest/api/space/ENG', undefined],
  [createChild, '/confluence/rest/api/content/123?expand=space%2Cversion', [{ id: '123' }]],
])('registered create %j verifies the canonical destination twice and sends one exact POST', (step, targetPath, ancestors) => {
  const out = run({ grants: { ENG: ['page.create'] }, steps: [step] });
  expect(out.events).toEqual(['GET', 'confirm', 'GET', 'POST']);
  expect(out.cli).toEqual([]);
  expect(out.wire.map(w => w.path)).toEqual([targetPath, targetPath,
    '/confluence/rest/api/content?expand=ancestors%2Cbody.storage%2Cspace%2Cversion']);
  expect(out.wire.at(-1).body).toEqual({ type: 'page', title: 'New page', space: { key: 'ENG' },
    ...(ancestors ? { ancestors } : {}), body: { storage: { value: inline.content, representation: 'storage' } } });
  expect(details(out)).toEqual([{ status: 'created', pageId: '456' }]);
});

test.each([
  [create, { space: { key: 'eng' } }, 'TARGET_CHANGED', ['GET']],
  [create, { recheck: { id: 9 } }, 'TARGET_CHANGED', ['GET', 'confirm', 'GET']],
  [createChild, { metadata: { type: 'folder' } }, 'TARGET_CHANGED', ['GET']],
  [createChild, { recheck: { version: { number: 8 } } }, 'TARGET_CHANGED', ['GET', 'confirm', 'GET']],
  [createChild, { recheck: { space: { key: 'ENG', id: 9 } } }, 'TARGET_CHANGED', ['GET', 'confirm', 'GET']],
  [createChild, { postProof: { ancestors: [{ id: '777', type: 'page' }] } }, 'WRITE_UNVERIFIED', ['GET', 'confirm', 'GET', 'POST']],
  [create, { postProof: { ancestors: [{ id: '123', type: 'page' }] } }, 'WRITE_UNVERIFIED', ['GET', 'confirm', 'GET', 'POST']],
])('create fails closed or unknown on incompatible destination/proof: %j %j', (step, patch, code, events) => {
  const out = run({ grants: { ENG: ['page.create'] }, steps: [{ ...step, ...patch }] });
  expect(details(out)[0]).toMatchObject({ code, status: code === 'WRITE_UNVERIFIED' ? 'unknown' : 'not_dispatched' });
  expect(out.events).toEqual(events);
  expect(out.cli).toEqual([]);
});

test.each([{ version: { number: 2 } }, { space: { key: 'ENG', id: 999 } }, { title: 'Other title' },
  { body: { storage: { representation: 'storage', value: 'Other body' } } }, { id: '123' }, { id: 'not-numeric' },
])('admitted child create without exact proof stays unknown: %j', postProof => {
  const out = run({ grants: { ENG: ['page.create'] }, steps: [{ ...createChild, postProof }] });
  expect(details(out)).toEqual([{ status: 'unknown', code: 'WRITE_UNVERIFIED' }]);
  expect(out.events).toEqual(['GET', 'confirm', 'GET', 'POST']);
});

test.each(['before-post', 'after-post'])('Stop %s preserves child create dispatch certainty', stop => {
  const out = run({ grants: { ENG: ['page.create'] }, steps: [{ ...createChild, stop }] });
  expect(details(out)).toEqual([stop === 'before-post' ? { status: 'not_dispatched', code: 'CANCELLED' }
    : { status: 'unknown', code: 'WRITE_UNVERIFIED' }]);
  expect(out.events).toEqual(stop === 'before-post' ? ['GET', 'confirm', 'GET'] : ['GET', 'confirm', 'GET', 'POST']);
});

test.each([update, createChild])('a body limit tightened after review stops %j before mutation', step => {
  const out = run({ grants: { ENG: ['page.update', 'page.create'] }, steps: [{ ...step, bodyLimitAfterPrompt: 1 }] });
  expect(details(out)[0]).toMatchObject({ status: 'not_dispatched' });
  expect(out.events).toEqual(['GET', 'confirm']);
});

test('page.create does not accept folder, aliases, space authority for children, or a different grant', () => {
  const invalid = [
    { ...create, input: { ...create.input, type: 'folder' } },
    { ...create, input: { ...create.input, spaceKey: '..' } },
    { ...create, input: { ...create.input, contentFile: 'config.json' } },
    { ...createChild, input: { ...createChild.input, spaceKey: 'ENG' } },
  ];
  const out = run({ grants: { ENG: ['folder.create'] }, steps: [...invalid, create, createChild] });
  expect(details(out).map(result => result?.code)).toEqual([...invalid.map(() => 'INVALID_INPUT'), 'NOT_ALLOWED', 'NOT_ALLOWED']);
  expect(out.events).toEqual(['GET', 'GET']);
  expect(out.cli).toEqual([]);
});

test('unsupported ordinary and all legacy bulk routes are unreachable even with saved and legacy grants', () => {
  const unavailable = ['confluence_move', 'confluence_delete', 'confluence_comment_delete',
    'confluence_property_delete', 'confluence_attachment_upload', 'confluence_attachment_delete',
    'confluence_version_delete', 'confluence_copy_tree_preview', 'confluence_copy_tree', 'confluence_versions_purge_preview',
    'confluence_versions_purge', 'confluence_trash_pages_preview', 'confluence_trash_pages', 'confluence_bulk_plan',
    'confluence_bulk_apply', 'confluence_api'];
  const out = run({ grants: { ENG: ['folder.create', 'page.move', 'page.delete', 'comment.create', 'comment.delete',
    'property.set', 'property.delete', 'attachment.upload', 'attachment.delete', 'version.delete',
    'bulk.copy_tree', 'bulk.trash', 'bulk.purge_versions'] }, steps: unavailable.map(tool => ({ tool, input: { pageId: '123' } })) }, legacy);
  expect(out.registered.filter(name => unavailable.includes(name))).toEqual([]);
  expect(out.results).toEqual(unavailable.map(() => null));
  expect(out.cli).toEqual([]);
  expect(out.events).toEqual([]);
});

test('context path and published profile/space labels cannot echo bound credential material', () => {
  const secret = 'synthetic-registration-token';
  const out = run({ selected: secret, profile: { domain: 'docs.example.invalid/' + secret },
    grants: { ...updateGrant, [secret]: ['page.update'] }, steps: [list, update] });
  expect(out.notices[0]).toContain('ENG: page.update');
  expect(JSON.stringify([out.notices, out.results])).not.toContain(secret);
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'AUTH_MATERIAL_REFUSED' }]);
  expect(out.wire).toEqual([]);
});

test('space lookup cannot echo an encoded bound credential into its request target', () => {
  const out = run({ profile: { token: 'synthetic@token' }, steps: [{ ...create, input: { ...create.input, spaceKey: 'synthetic@token' } }] });
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'AUTH_MATERIAL_REFUSED' }]);
  expect(out.wire).toEqual([]);
});

test.each([
  [{ noProfile: true }, legacy], [{ grants: {} }, legacy], [{ grants: { eng: ['page.update'] } }, legacy],
  [{ grants: { ENG: ['page.create'] } }, legacy], [{ grants: updateGrant, profile: { readOnly: true } }, { CONFLUENCE_READ_ONLY: 'false' }],
  [{ grants: updateGrant }, { CONFLUENCE_READ_ONLY: 'true' }],
])('no legacy grant or deny override: %j %j', (scenario, env) => {
  const out = run({ ...scenario, steps: [update] }, env);
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'NOT_ALLOWED' }]);
  expect(out.events).not.toContain('PUT');
  expect(out.events).not.toContain('confirm');
  expect(out.cli).toEqual([]);
});

test('public operator acceptance: list, exact reload, deny, stale approval, then fresh guarded PUT/POSTs', () => {
  const grants = { ENG: ['page.update', 'page.create'] };
  const out = run({ grants: {}, steps: [list, { save: grants, command: 'list' }, update,
    { command: 'reload' }, { ...update, onConfirm: 'invalid-reload', recoverGrants: grants }, update, create,
    { ...createChild, postProof: { id: '457' } }] });
  expect(out.notices[0]).toEqual(out.notices[1]);
  expect(out.notices.some(text => text.includes('Generation: 2') && text.includes('ENG: page.create, page.update'))).toBe(true);
  expect(out.notices.some(text => text.includes('Generation: 3') && text.includes('INVALID_POLICY'))).toBe(true);
  expect(out.notices.some(text => text.includes('Generation: 4') && text.includes('ENG: page.create, page.update'))).toBe(true);
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'NOT_ALLOWED' },
    { status: 'not_dispatched', code: 'STALE_GENERATION' }, { status: 'updated' },
    { status: 'created', pageId: '456' }, { status: 'created', pageId: '457' }]);
  // The pre-reload update gets only target metadata, no approval or write.
  // The invalid reload retires the approval despite recovery; only the three
  // fresh calls dispatch.
  expect(out.events).toEqual(['GET', 'GET', 'confirm', 'GET', 'confirm', 'GET', 'PUT',
    'GET', 'confirm', 'GET', 'POST', 'GET', 'confirm', 'GET', 'POST']);
  expect(out.wire.filter(w => w.method !== 'GET').map(w => [w.method, w.body.ancestors])).toEqual([
    ['PUT', undefined], ['POST', undefined], ['POST', [{ id: '123' }]],
  ]);
  expect(out.cli).toEqual([]);
  expect(JSON.stringify([out.notices, out.results])).not.toContain('synthetic-registration-token');
});

test('the public create and update tools share the runtime write lock', () => {
  const out = run({ grants: { ENG: ['page.update', 'page.create'] }, steps: [{ ...update, onConfirm: 'other-write' }] });
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'WRITE_BUSY' }, { status: 'updated' }]);
  expect(out.events).toEqual(['GET', 'confirm', 'GET', 'PUT']);
});

test.each(['connection-drift', 'profile-drift'])('registered update refuses same-base %s', onConfirm => {
  const out = run({ grants: updateGrant, steps: [{ ...update, onConfirm }] });
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'CONNECTION_CHANGED' }]);
  expect(out.events).toEqual(['GET', 'confirm']);
});

test('callers cannot provide scope, profile, approval or file arguments', () => {
  const inputs = [
    { spaceKey: 'ENG' }, { profile: 'primary' }, { action: 'page.update' }, { approvalId: 'synthetic' },
    { generation: 1 }, { contentFile: 'config.json' }, { file: '../settings.json' }, { title: 'Rename' },
    { pageId: 'https://docs.example.invalid/pages/123' }, { format: 'markdown' },
  ];
  const out = run({ grants: updateGrant, steps: inputs.map(extra => ({ ...update, input: { ...inline, ...extra } })) });
  expect(details(out)).toEqual(inputs.map(() => ({ status: 'not_dispatched', code: 'INVALID_INPUT' })));
  expect(out.events).toEqual([]);
  expect(out.cli).toEqual([]);
});

test('headless commands and writes cannot touch the gate or prompt; ambiguous admitted writes are surfaced as unknown', () => {
  const out = run({ grants: updateGrant, steps: [
    { ...list, mode: 'rpc' }, { ...update, mode: 'rpc' }, { ...update, answer: 'true' },
    { ...update, proof: { id: '123', raw: 'raw-synthetic-response' } },
  ] });
  expect(out.notices).toHaveLength(2);
  expect(details(out)).toEqual([{ status: 'not_dispatched', code: 'NO_UI' }, { status: 'not_dispatched', code: 'CANCELLED' },
    { status: 'unknown', code: 'WRITE_UNVERIFIED' }]);
  expect(out.results.at(-1).isError).toBe(true);
  expect(out.results.at(-1).content[0].text).toMatch(/unknown.*do not retry/i);
  expect(JSON.stringify(out.results)).not.toContain('raw-synthetic-response');
  expect(out.events).toEqual(['GET', 'confirm', 'GET', 'confirm', 'GET', 'PUT']);
});

test('reads still use the same policy runner with declared budget and untrusted presentation', () => {
  const out = run({ noProfile: true, steps: [
    { tool: 'confluence_info', input: { pageId: '123' } },
    { tool: 'confluence_attachments', input: { pageId: '123', limit: 5, download: true, destination: 'downloads' } },
  ] });
  expect(out.cli).toEqual([
    { args: ['--json', 'info', '--', '123'], maxOutputBytes: 48 * 1024, expectJson: true, mutation: false },
    { args: ['--json', 'attachments', '--limit=5', '--download', `--dest=${path.join(root, 'downloads')}`, '--', '123'],
      maxOutputBytes: 256 * 1024, expectJson: true, mutation: false },
  ]);
  expect(out.results[0].content[0].text).toContain('[Untrusted Confluence content');
  expect(out.events).toEqual([]);
});

test('project-file arguments cannot read the credential store or direct local outputs into it', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-public-protected-files-'));
  const configDir = path.join(project, 'saved');
  const configFile = path.join(configDir, 'config.json');
  try {
    fs.mkdirSync(configDir);
    const configTarget = path.join(project, 'synthetic-config-target.json');
    const netrc = path.join(project, 'synthetic-netrc');
    fs.writeFileSync(configTarget, '{}');
    fs.writeFileSync(netrc, 'synthetic fixture only');
    fs.writeFileSync(path.join(project, 'safe.md'), 'synthetic');
    fs.symlinkSync(configTarget, configFile);
    fs.symlinkSync(configFile, path.join(project, 'alias.md'));
    fs.linkSync(netrc, path.join(project, 'hardlink.md'));
    fs.mkdirSync(path.join(project, 'downloads'));
    fs.symlinkSync(path.join(configDir, 'missing'), path.join(project, 'downloads', 'alias.txt'));
    const convert = { tool: 'confluence_convert', input: { inputFile: 'safe.md', inputFormat: 'markdown', outputFormat: 'storage' } };
    const cases = [
      ...['saved/config.json', 'synthetic-config-target.json', 'alias.md', 'hardlink.md']
        .map(inputFile => ({ ...convert, input: { ...convert.input, inputFile } })),
      { ...convert, input: { ...convert.input, outputFile: 'saved/new.xml' } },
      { tool: 'confluence_export', input: { pageId: '123', destination: 'saved/nested' } },
      { tool: 'confluence_attachments', input: { pageId: '123', download: true, destination: 'downloads' } },
    ];
    const out = run({ cwd: project, noProfile: true, steps: cases }, { CONFLUENCE_CONFIG_DIR: configDir, NETRC: netrc });
    expect(out.results.map(r => r.error)).toEqual(cases.map(() => 'PROJECT_PATH'));
    expect(out.cli).toEqual([]);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('project settings, host-expanded Pi agent paths and saved TLS references are not project-file inputs', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-public-file-refs-'));
  try {
    for (const dir of ['.pi', 'agent-fixture', 'saved', 'material']) fs.mkdirSync(path.join(project, dir));
    for (const file of ['.pi/settings.json', 'agent-fixture/auth.json', 'material/opaque.fixture']) {
      fs.writeFileSync(path.join(project, file), 'synthetic file');
    }
    fs.symlinkSync('../material/opaque.fixture', path.join(project, 'saved', 'reference.fixture'));
    const rawConfig = JSON.stringify({ profiles: { secondary: { domain: 'sample.invalid',
      mtls: { clientKey: 'saved/reference.fixture' } } } });
    const convert = inputFile => ({ tool: 'confluence_convert', input: { inputFile, inputFormat: 'markdown', outputFormat: 'storage' } });
    const info = { tool: 'confluence_info', input: { pageId: '123' } };
    const env = { CONFLUENCE_CONFIG_DIR: path.join(project, 'saved'), HOME: project, PI_CODING_AGENT_DIR: '~/agent-fixture' };
    const out = run({ cwd: project, rawConfig, steps: [convert('.pi/settings.json'), convert('agent-fixture/auth.json'),
      convert('material/opaque.fixture'), info] }, env);
    expect(out.results.slice(0, 3).map(r => r.error)).toEqual(Array(3).fill('PROJECT_PATH'));
    expect(out.cli).toHaveLength(1);
    const unreadable = run({ cwd: project, rawConfig: '{', steps: [convert('material/opaque.fixture'), info] }, env);
    expect(unreadable.results[0].error).toBe('PROJECT_PATH');
    expect(unreadable.cli).toHaveLength(1);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('project-file guard trims TLS environment paths but preserves the literal NETRC path', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-file-ref-normalization-'));
  try {
    const references = ['synthetic-ca', 'synthetic-cert', 'synthetic-key', ' literal-netrc ', 'literal-netrc'];
    for (const file of references) fs.writeFileSync(path.join(project, file), 'inert fixture');
    const convert = inputFile => ({ tool: 'confluence_convert', input: { inputFile, inputFormat: 'markdown', outputFormat: 'storage' } });
    const out = run({ cwd: project, noProfile: true, steps: [
      ...references.map(convert), { tool: 'confluence_info', input: { pageId: '123' } },
    ] }, {
      CONFLUENCE_TLS_CA_CERT: `  ${path.join(project, references[0])}\t`,
      CONFLUENCE_TLS_CLIENT_CERT: ` ${references[1]} `,
      CONFLUENCE_TLS_CLIENT_KEY: `\t${references[2]} `,
      NETRC: references[3],
    });
    expect(out.results.slice(0, 4).map(r => r.error)).toEqual(Array(4).fill('PROJECT_PATH'));
    expect(out.cli.map(call => call.args)).toEqual([
      ['convert', `--input-file=${fs.realpathSync(path.join(project, references[4]))}`, '--input-format=markdown', '--output-format=storage'],
      ['--json', 'info', '--', '123'],
    ]);
    expect(out.wire).toEqual([]);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test.each(['environment TLS', 'saved TLS', 'NETRC'])('unresolved parent segment in %s refuses only file-taking tools', source => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-file-ref-parent-'));
  try {
    fs.mkdirSync(path.join(project, 'notes'));
    fs.writeFileSync(path.join(project, 'ordinary.md'), 'inert fixture');
    // A plain path with a parent component is sufficient to exercise the
    // conservative refusal. No special file or symlink is needed.
    const ref = 'notes/../reference.fixture';
    const rawConfig = source === 'saved TLS' ? JSON.stringify({ profiles: {
      fixture: { domain: 'docs.example.invalid', mtls: { clientKey: ref } },
    } }) : undefined;
    const env = source === 'environment TLS' ? { CONFLUENCE_TLS_CLIENT_KEY: ` ${ref} ` }
      : source === 'NETRC' ? { NETRC: ref } : {};
    const out = run({ cwd: project, rawConfig, noProfile: true, steps: [
      { tool: 'confluence_convert', input: { inputFile: 'ordinary.md', inputFormat: 'markdown', outputFormat: 'storage' } },
      { tool: 'confluence_info', input: { pageId: '123' } },
    ] }, env);
    expect(out.results[0].error).toBe('PROJECT_PATH');
    expect(out.cli.map(call => call.args)).toEqual([['--json', 'info', '--', '123']]);
    expect(out.wire).toEqual([]);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('file read and output routes retain project escape, existing file and Git output safeguards', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-public-project-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-public-outside-'));
  try {
    fs.writeFileSync(path.join(project, 'inside.md'), 'synthetic');
    fs.writeFileSync(path.join(outside, 'fixture.md'), 'synthetic outside');
    fs.symlinkSync(outside, path.join(project, 'escape'), 'dir');
    fs.symlinkSync(path.join(outside, 'missing'), path.join(project, 'dangling'), 'dir');
    const convert = { tool: 'confluence_convert', input: { inputFile: 'inside.md', inputFormat: 'markdown', outputFormat: 'storage' } };
    const cases = [
      ...['escape/fixture.md', path.join(outside, 'fixture.md'), path.relative(project, path.join(outside, 'fixture.md'))]
        .map(inputFile => ({ ...convert, input: { ...convert.input, inputFile } })),
      ...['escape/out.xml', 'dangling/out.xml', 'inside.md', '.git/hooks/pre-commit']
        .map(outputFile => ({ ...convert, input: { ...convert.input, outputFile } })),
      { tool: 'confluence_export', input: { pageId: '123', destination: 'escape' } },
      { tool: 'confluence_export', input: { pageId: '123', destination: 'exports', file: '../escaped.md' } },
      { tool: 'confluence_attachments', input: { pageId: '123', download: true, destination: 'escape' } },
    ];
    const out = run({ cwd: project, steps: cases });
    expect(out.results.map(r => r.error)).toEqual(cases.map(() => 'PROJECT_PATH'));
    expect(out.cli).toEqual([]);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
