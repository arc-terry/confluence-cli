#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createJiti } = require('jiti');
const { listToolNames } = require('../lib/pi/operation-policy');

const packageRoot = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'confluence-pi-package-'));
const initialEnv = process.env;
const expected = [...listToolNames(), 'confluence_update', 'confluence_create', 'confluence_create_child', 'confluence_comment_create', 'confluence_property_set'];

(async () => {
  try {
    // Simulate discovery of the package entrypoint; no Pi or npm install.
    const manifest = require('../package.json');
    assert.deepEqual(manifest.pi.extensions, ['./.pi/extensions/confluence-cli.ts']);
    process.env = { HOME: root, XDG_CONFIG_HOME: root, CONFLUENCE_CONFIG_DIR: root,
      NETRC: path.join(root, 'no-netrc'), CONFLUENCE_KEYCHAIN: 'off', PI_OFFLINE: '1' };
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ activeProfile: 'sandbox', profiles: {
      sandbox: { domain: 'docs.example.invalid', token: 'synthetic-package-token', authType: 'bearer', piPermissions: { ENG: ['page.update'] } },
    } }));
    const jiti = createJiti(__filename, { fsCache: false });
    const entry = await jiti.import(path.join(packageRoot, manifest.pi.extensions[0]));
    for (const env of [{}, { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG' }]) {
      Object.assign(process.env, env);
      const tools = [];
      const commands = [];
      entry.default({ registerTool: tool => tools.push(tool.name), registerCommand: (name) => commands.push(name) });
      assert.deepEqual(tools, expected);
      assert.deepEqual(commands, ['confluence-permissions']);
    }
    process.stdout.write(`${JSON.stringify({ mockInstallation: true, readTools: 13, guardedWrites: 5, legacyBulk: false })}\n`);
  } finally {
    process.env = initialEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
