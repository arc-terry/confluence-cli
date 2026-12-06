const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createJiti } = require('jiti');
const { spawnSync } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');

let registerPermissionCommand;
beforeAll(async () => {
  const module = await createJiti(__filename, { fsCache: false }).import('../.pi/extensions/lib/permission-command.ts');
  expect(module.registerPermissionCommand).toEqual(expect.any(Function));
  registerPermissionCommand = module.registerPermissionCommand;
});

function setup(view = { generation: 1, status: 'loaded', profileName: 'sandbox', grants: { ENG: ['page.update', 'bulk.purge_versions'] } }) {
  let command;
  const runtime = { list: jest.fn(() => view), reload: jest.fn(() => view) };
  // Any registration other than the command, model messaging or tool calls fails here.
  const pi = { registerCommand: (name, options) => { expect(name).toBe('confluence-permissions'); command = options; } };
  registerPermissionCommand(pi, runtime);
  const notify = jest.fn();
  const ctx = { mode: 'tui', hasUI: true, ui: { notify } };
  return { runtime, command, ctx, notify, text: () => notify.mock.calls.at(-1)?.[0] };
}

test('registers without reading runtime and list renders only effective safe facts without IO', async () => {
  const h = setup();
  expect(h.command.description).toContain('list');
  expect(h.command.description).toContain('reload');
  expect(h.runtime.list).not.toHaveBeenCalled();
  expect(h.runtime.reload).not.toHaveBeenCalled();
  const read = jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw new Error('IO forbidden'); });
  try { await h.command.handler('list', h.ctx); } finally { read.mockRestore(); }
  expect(h.runtime.list).toHaveBeenCalledTimes(1);
  expect(h.runtime.reload).not.toHaveBeenCalled();
  expect(h.text()).toContain('Generation: 1');
  expect(h.text()).toContain('Profile: sandbox');
  expect(h.text().split('\n').find(line => line.startsWith('ENG:'))).toBe('ENG: page.update');
  expect(h.text()).toContain('top-level footer comments with inline storage');
  expect(h.text()).toContain('replacement of existing page properties');
  expect(h.text()).toContain('Bulk and other ordinary writes are unavailable');
  expect(h.text()).toContain('bulk.purge_versions: unsupported');
  expect(h.text()).toContain('Saved changes require reload');
  expect(h.text()).toContain('Stop, then reload');
  expect(h.text()).toContain('already dispatched');
});

test.each(['', 'LIST', 'Reload', 'list extra', 'reload extra', 'reload list', 'grant', 'reload\nlist', 'reload\u0000', ' reload', 'reload '])('rejects exact invalid args %j without touching runtime', async args => {
  const h = setup();
  await h.command.handler(args, h.ctx);
  expect(h.runtime.list).not.toHaveBeenCalled();
  expect(h.runtime.reload).not.toHaveBeenCalled();
  expect(h.text()).toContain('Usage: /confluence-permissions list|reload');
});

test.each([['rpc', true], ['print', false], ['json', false], ['tui', false], [undefined, true]])('blocks %s / hasUI=%s before runtime or UI access', async (mode, hasUI) => {
  const h = setup();
  for (const args of ['list', 'reload', 'bad']) await h.command.handler(args, { mode, hasUI });
  expect(h.runtime.list).not.toHaveBeenCalled();
  expect(h.runtime.reload).not.toHaveBeenCalled();
});

test('reload publishes denied generation without retaining displayed grants or reflecting raw errors', async () => {
  const h = setup();
  await h.command.handler('list', h.ctx);
  h.runtime.reload.mockReturnValue(Object.freeze({ generation: 2, status: 'denied', grants: Object.freeze({}), code: 'INVALID_POLICY' }));
  await h.command.handler('reload', h.ctx);
  expect(h.runtime.reload).toHaveBeenCalledTimes(1);
  expect(h.runtime.list).toHaveBeenCalledTimes(1);
  expect(h.text()).toContain('Generation: 2');
  expect(h.text()).toContain('denied');
  expect(h.text()).toContain('INVALID_POLICY');
  expect(h.text()).toContain('Previous generations are retired');
  expect(h.text()).not.toContain('ENG');
  expect(h.text()).not.toContain('page.update');
});

test('pending reload is announced without success and list does not wait for retirement', async () => {
  const pending = Object.freeze({ generation: 2, status: 'pending', grants: Object.freeze({}) });
  const h = setup(pending);
  let finish;
  h.runtime.reload.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const running = h.command.handler('reload', h.ctx);
  expect(h.notify).not.toHaveBeenCalled();
  await h.command.handler('list', h.ctx);
  expect(h.text()).toContain('pending');
  expect(h.text()).toContain('Effective grants: none.');
  finish(pending);
  await running;
  expect(h.text()).toContain('Reload has not completed');
  expect(h.text()).not.toContain('Previous generations are retired.');
  expect(h.notify.mock.lastCall[1]).toBe('warning');
});

test('bounded rendering omits unsafe labels, codes, config and control sequences', async () => {
  const grants = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`SPACE_${i}`, ['page.update', 'attachment.upload', 'bulk.copy_tree', 'bulk.purge_versions']]));
  const h = setup({ generation: 7, status: 'loaded', profileName: '\u001b]52;secret\u0007', config: { token: 'SECRET_TOKEN' }, grants });
  await h.command.handler('list', h.ctx);
  expect(h.text().length).toBeLessThanOrEqual(8192);
  expect(h.text()).toContain('omitted');
  expect(h.text()).not.toMatch(/secret|SECRET_TOKEN/);
  expect(h.text()).not.toContain(String.fromCharCode(27));
  expect(h.text()).not.toContain(String.fromCharCode(7));
  const denied = setup({ generation: 8, status: 'denied', grants: { ENG: ['page.update'] }, code: 'SECRET_TOKEN\u001b' });
  await denied.command.handler('list', denied.ctx);
  expect(denied.text()).not.toMatch(/SECRET_TOKEN|ENG|page.update/);
  expect(denied.text()).not.toContain(String.fromCharCode(27));
});

test('display rejects trailing newline in otherwise safe labels, spaces and actions', async () => {
  const h = setup({ generation: 1, status: 'loaded', profileName: 'sandbox\n', grants: { 'ENG\n': ['page.update'], OK: ['page.update\n'] } });
  await h.command.handler('list', h.ctx);
  expect(h.text()).not.toContain('Profile:');
  expect(h.text()).not.toContain('ENG');
  expect(h.text()).not.toContain('page.update');
});

test('real runtime list is memory-only, invalid reload retires grants, recovery does not revive old generation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-permission-command-'));
  const env = process.env;
  process.env = { HOME: dir, CONFLUENCE_CONFIG_DIR: dir, CONFLUENCE_KEYCHAIN: 'off' };
  try {
    const { createPiPermissionRuntime } = require('../lib/pi/permission-runtime');
    let observation = { profileName: 'sandbox', config: {}, readOnly: false, grants: { ENG: ['page.update'] } };
    let loads = 0;
    const runtime = createPiPermissionRuntime({ loadProfile: () => { loads++; if (observation instanceof Error) throw observation; return observation; } });
    let command;
    registerPermissionCommand({ registerCommand: (_name, options) => { command = options; } }, runtime);
    const notify = jest.fn();
    const ctx = { mode: 'tui', hasUI: true, ui: { notify } };
    const initial = runtime.list().generation;
    const good = observation;
    observation = Object.assign(new Error('PRIVATE_PATH'), { code: 'INVALID_CONFIG' });
    await command.handler('list', ctx);
    expect(loads).toBe(1);
    expect(notify.mock.calls.at(-1)[0]).toContain('ENG: page.update');
    await command.handler('reload', ctx);
    expect(loads).toBe(2);
    expect(notify.mock.calls.at(-1)[0]).not.toMatch(/ENG|PRIVATE_PATH/);
    expect(runtime.allows(initial, 'page.update', ['ENG'])).toBe(false);
    observation = good;
    await command.handler('reload', ctx);
    expect(loads).toBe(3);
    expect(runtime.allows(initial, 'page.update', ['ENG'])).toBe(false);
    expect(notify.mock.calls.at(-1)[0]).toContain('Generation: 3');
  } finally {
    process.env = env;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const stockDir = process.env.PI_PERMISSION_PI_DIR;
(stockDir ? test : test.skip)('stock Pi 1.7.0 offline TUI delivers exact commands without a model call', () => {
  expect(JSON.parse(fs.readFileSync(path.join(stockDir, 'package.json'), 'utf8')).version).toBe('1.7.0');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-permission-command-tui-'));
  try {
    const audit = path.join(dir, 'audit.jsonl');
    const networkAudit = path.join(dir, 'network.log');
    const extension = path.join(dir, 'fixture.ts');
    const helper = path.resolve(__dirname, '../.pi/extensions/lib/permission-command.ts');
    fs.writeFileSync(extension, `
import { appendFileSync } from 'node:fs';
import { registerPermissionCommand } from ${JSON.stringify(helper)};
export default function(pi) {
  const audit = value => appendFileSync(${JSON.stringify(audit)}, JSON.stringify(value) + '\\n');
  let generation = 1;
  const view = () => ({ generation, status: generation === 2 ? 'denied' : 'loaded',
    grants: generation === 2 ? {} : { ENG: ['page.update', 'bulk.purge_versions'] },
    ...(generation === 2 ? { code: 'INVALID_POLICY' } : { profileName: 'sandbox' }) });
  const runtime = {
    list() { audit({ call: 'list', generation }); return view(); },
    reload() { generation++; audit({ call: 'reload', generation }); return view(); }
  };
  registerPermissionCommand({ registerCommand(name, command) {
    pi.registerCommand(name, { ...command, handler: async (args, ctx) => {
      audit({ args, mode: ctx.mode, hasUI: ctx.hasUI });
      await command.handler(args, ctx);
    }});
  }}, runtime);
  pi.on('session_start', (_event, ctx) => ctx.ui.notify('PERMISSION_SMOKE_READY', 'info'));
  pi.on('before_provider_request', () => { audit({ model: true }); throw new Error('MODEL_FORBIDDEN'); });
}
`);
    const python = `
import os, pty, subprocess, select, time, fcntl, termios, struct, sys
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 60, 180, 0, 0))
p = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, cwd=os.environ['HOME'])
os.close(slave)
output = bytearray()
def drain(seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if select.select([master], [], [], 0.05)[0]:
            try: output.extend(os.read(master, 65536))
            except OSError: break
try:
    for _ in range(150):
        drain(0.1)
        if b'PERMISSION_SMOKE_READY' in output: break
        if p.poll() is not None: break
    for command in ['list', 'reload extra', 'reload', 'list', 'reload']:
        os.write(master, ('/confluence-permissions ' + command + '\\r').encode())
        drain(0.7)
    os.write(master, b'\\x1b')
    drain(0.2)
finally:
    p.terminate()
    try: p.wait(timeout=5)
    except subprocess.TimeoutExpired: p.kill(); p.wait()
    os.close(master)
sys.stdout.buffer.write(output)
`;
    const run = spawnSync('python3', ['-c', python, process.execPath, path.join(stockDir, 'dist/cli.js'),
      '--offline', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-tools', '-e', extension], {
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, PI_CODING_AGENT_DIR: path.join(dir, 'agent'),
        CONFLUENCE_CONFIG_DIR: dir, CONFLUENCE_KEYCHAIN: 'off', TERM: 'xterm-256color', PI_OFFLINE: '1',
        NODE_OPTIONS: `--require=${path.join(__dirname, 'fixtures/pi-permission-command-network.cjs')}`,
        PI_PERMISSION_NETWORK_AUDIT: networkAudit },
      encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    const output = stripVTControlCharacters(run.stdout);
    expect(output).toContain('PERMISSION_SMOKE_READY');
    expect(output).toContain('ENG: page.update');
    expect(output).toContain('Generation: 2');
    expect(output).toContain('INVALID_POLICY');
    expect(output).toContain('Generation: 3');
    expect(output).toContain('Stop, then reload');
    const events = fs.readFileSync(audit, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(events).toEqual([
      { args: 'list', mode: 'tui', hasUI: true }, { call: 'list', generation: 1 },
      { args: 'reload extra', mode: 'tui', hasUI: true },
      { args: 'reload', mode: 'tui', hasUI: true }, { call: 'reload', generation: 2 },
      { args: 'list', mode: 'tui', hasUI: true }, { call: 'list', generation: 2 },
      { args: 'reload', mode: 'tui', hasUI: true }, { call: 'reload', generation: 3 },
    ]);
    expect(fs.existsSync(networkAudit)).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 40000);

(stockDir ? test.each : test.skip.each)(['tool', 'review'])('stock Pi 1.7.0 observes reload delivery during a held %s, then applies a fresh reload', scenario => {
  expect(JSON.parse(fs.readFileSync(path.join(stockDir, 'package.json'), 'utf8')).version).toBe('1.7.0');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-permission-busy-'));
  try {
    const fixtures = path.join(__dirname, 'fixtures');
    const networkAudit = path.join(dir, 'network.log');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ activeProfile: 'sandbox', profiles: { sandbox: {
      domain: 'docs.example.invalid', authType: 'bearer', token: 'inert-fixture-only', piPermissions: { ENG: ['page.update'] },
    } } }));
    const run = spawnSync('python3', [path.join(fixtures, 'pi-permission-busy-pty.py'), process.execPath, path.join(stockDir, 'dist/cli.js'),
      '--offline', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-builtin-tools',
      '--provider', 'permission-fixture', '--model', 'scripted', '-e', path.join(fixtures, 'pi-permission-busy.ts')], {
      env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, PI_CODING_AGENT_DIR: path.join(dir, 'agent'),
        CONFLUENCE_CONFIG_DIR: dir, CONFLUENCE_PROFILE: 'sandbox', CONFLUENCE_KEYCHAIN: 'off', NETRC: path.join(dir, 'no-netrc'),
        TERM: 'xterm-256color', PI_OFFLINE: '1', PI_PERMISSION_PI_DIR: stockDir, PI_PERMISSION_BUSY_CASE: scenario,
        PI_PERMISSION_BUSY_AUDIT: path.join(dir, 'busy.jsonl'), PI_PERMISSION_NETWORK_AUDIT: networkAudit,
        NODE_OPTIONS: `--require=${path.join(fixtures, 'pi-permission-command-network.cjs')}` },
      encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    });
    if (run.status !== 0) throw new Error(`${run.error ?? ''}\n${run.stderr}`);
    const { beforeStop, events, terminal } = JSON.parse(run.stdout);
    const output = stripVTControlCharacters(terminal);
    const commands = events.filter(event => event.event === 'command');
    if (scenario === 'tool') {
      expect(beforeStop.map(event => event.event)).toEqual(['held', 'command', 'command-done']);
      expect(events.map(event => event.event)).toEqual(['held', 'command', 'command-done', 'tool-aborted', 'settled', 'command', 'command-done']);
      expect(events.find(event => event.event === 'settled')).toEqual({ event: 'settled', idle: true, aborted: true });
      expect(output).toContain('Generation: 3');
    } else {
      expect(events.slice(0, 3)).toEqual([{ event: 'held', idle: false }, { event: 'review-closed', accepted: false },
        { event: 'settled', idle: true, aborted: false }]);
      expect(events.map(event => event.event)).toEqual(['held', 'review-closed', 'settled',
        'command', 'command-done', 'command', 'command-done', 'command', 'command-done']);
      const acknowledgments = events.filter(event => event.event === 'command-done');
      expect(acknowledgments.map(event => event.args)).toEqual(['list', 'reload', 'list']);
      expect(acknowledgments[0].notice).toContain('Generation: 1\n');
      expect(acknowledgments[0].notice).toContain('ENG: page.update');
      expect(acknowledgments[0].notice).not.toContain('OPS:');
      for (const { notice } of acknowledgments.slice(1)) {
        expect(notice).toContain('Generation: 2\n');
        expect(notice).toContain('OPS: page.create');
        expect(notice).not.toContain('ENG:');
      }
      expect(output).toContain('SYNTHETIC_APPROVAL_HELD');
      expect(output).toContain('Generation: 2');
    }
    expect(commands.map(({ args, idle }) => [args, idle])).toEqual(scenario === 'tool'
      ? [['reload', false], ['reload', true]] : [['list', true], ['reload', true], ['list', true]]);
    expect(output).toContain('OPS: page.create');
    expect(output).toContain('Stop, then reload');
    expect(fs.existsSync(networkAudit)).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 40000);
