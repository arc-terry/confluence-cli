const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const packageJson = require('../package.json');
const packageRoot = path.resolve(__dirname, '..');

test('declares the bundled Confluence skill and Pi extension', () => {
  expect(packageJson.pi).toEqual({
    skills: ['./plugins/confluence/skills'],
    extensions: ['./.pi/extensions/confluence-cli.ts'],
  });
});

test('publishes the Pi extension and declares its host-provided runtime peers', () => {
  expect(packageJson.files).toContain('.pi/');
  expect(packageJson.peerDependencies['@earendil-works/pi-coding-agent']).toBeUndefined();
  expect(packageJson.peerDependencies.typebox).toBe('*');
  expect(packageJson.peerDependenciesMeta.typebox).toEqual({ optional: true });
  expect(packageJson.peerDependencies['@earendil-works/pi-tui']).toBe('*');
  expect(packageJson.peerDependenciesMeta['@earendil-works/pi-tui']).toEqual({ optional: true });
  expect(fs.existsSync(path.join(__dirname, '../.pi/extensions/confluence-cli.ts'))).toBe(true);
});

test('README describes migration to saved permissions and does not advertise unavailable bulk', () => {
  const readme = fs.readFileSync(path.join(packageRoot, 'README.md'), 'utf8');
  const section = readme.split('### Pi Coding Agent:')[1].split('## Claude Code Integration')[0];
  expect(section).toContain('`CONFLUENCE_PI_WRITES` and `CONFLUENCE_PI_WRITE_SPACES` no longer grant access');
  expect(section).toContain('/confluence-permissions reload');
  expect(section).toContain('**Stop, then reload**');
  expect(section).toContain('All legacy bulk tools are unavailable in Pi');
  expect(section).toContain('not registered publicly');
  expect(section).toContain('`pending` means reload has not completed');
  expect(section).toContain('/absolute/example/confluence-cli/config.json');
  expect(section).toContain('five guarded writes');
  expect(section).toContain('| `confluence_comment_create` | `comment.create` | Numeric current-page ID');
  expect(section).toContain('| `confluence_property_set` | `property.set` | Numeric current-page ID');
  expect(section).toContain('These seven prior routes remain unavailable');
  expect(section).not.toContain('| `confluence_property_set` | `property.set` |\n');
  expect(section).not.toContain('| `confluence_comment_create` | `comment.create` |\n');
  for (const [route, action] of [
    ['confluence_move', 'page.move'], ['confluence_delete', 'page.delete'],
    ['confluence_comment_delete', 'comment.delete'],
    ['confluence_property_delete', 'property.delete'],
    ['confluence_attachment_upload', 'attachment.upload'], ['confluence_attachment_delete', 'attachment.delete'],
    ['confluence_version_delete', 'version.delete'],
  ]) expect(section).toContain(`| \`${route}\` | \`${action}\` |`);
  expect(section).not.toContain('export CONFLUENCE_PI_WRITES=');
});

test('the shipped skill advertises only the interim Pi routes and saved-grant migration', () => {
  const skill = fs.readFileSync(path.join(packageRoot, 'plugins/confluence/skills/confluence/SKILL.md'), 'utf8');
  for (const name of ['confluence_update', 'confluence_create', 'confluence_create_child', 'confluence_comment_create', 'confluence_property_set']) expect(skill).toContain('`' + name + '`');
  expect(skill).toContain('Seven prior ordinary routes are still missing:');
  expect(skill).toContain('replace an existing property');
  expect(skill).toContain('top-level footer comments only');
  expect(skill).toContain('/confluence-permissions reload');
  expect(skill).toContain('**Stop, then reload**');
  expect(skill).toContain('`CONFLUENCE_PI_WRITES` and `CONFLUENCE_PI_WRITE_SPACES` no longer grant access');
  expect(skill).not.toMatch(/export CONFLUENCE_PI_WRITES|`confluence_copy_tree_preview`|`confluence_versions_purge`/);
});

test('shipped agent tips do not route Pi to missing bulk previews or CLI Markdown writes', () => {
  const skill = fs.readFileSync(path.join(packageRoot, 'plugins/confluence/skills/confluence/SKILL.md'), 'utf8');
  const tips = skill.split('## Agent Tips\n')[1].split('\n## ')[0].split('\n');
  const piTip = tips.find(line => line.startsWith('- **Pi protected writes:**'));
  expect(piTip).toContain('typed Pi tools');
  expect(piTip).not.toMatch(/copy[- ]tree|purge|--format markdown/i);
  const markdown = tips.filter(line => line.includes('`--format markdown`'));
  expect(markdown).toHaveLength(1);
  expect(markdown[0]).toMatch(/^- \*\*Standalone CLI Markdown writes:\*\*/);
});

test('mock package discovery loads the checked command and exact guarded inventory without installing', () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'pi-install-registration-smoke.js')], { cwd: packageRoot, encoding: 'utf8' });
  expect(JSON.parse(out)).toEqual({ mockInstallation: true, readTools: 13, guardedWrites: 5, legacyBulk: false });
});

test('includes Pi resources in the npm package tarball', () => {
  const packed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: packageRoot,
    encoding: 'utf8',
  }));
  const names = packed[0].files.map((file) => file.path);
  expect(names).toEqual(expect.arrayContaining([
    '.pi/extensions/confluence-cli.ts',
    '.pi/extensions/lib/permission-command.ts',
    'lib/pi/ordinary-write.js',
    'lib/pi/ordinary-property.js',
    'lib/pi/ordinary-transport.js',
    'lib/pi/wire-json.js',
    'lib/pi/permission-runtime.js',
    'lib/pi/permission-policy.js',
    'lib/pi/permission-config-file.js',
    'lib/pi/bulk/permission.js',
    'lib/pi/bulk/plan-worker.js',
    'lib/pi/bulk/apply-worker.js',
    'lib/pi/bulk/worker-loop.js',
    '.pi/extensions/lib/trash-picker.ts',
    'plugins/confluence/skills/confluence/SKILL.md',
    'bin/commands/trash-pages.js',
    'lib/pi/batch-trash.js',
    'lib/pi/trash-target.js',
    'bin/index.js',
    'lib/pi/command-runner.js',
    'lib/pi/operation-policy.js',
    'lib/pi/write-authorization.js',
    'lib/pi/preflight.js',
    'lib/pi/preflight-store.js',
  ]));
  expect(names).not.toContain('lib/pi/read-only-runner.js');
  expect(names).not.toContain('lib/pi/tool-policy.js');
  expect(names.some(name => name.startsWith('tests/fixtures/'))).toBe(false);
});
