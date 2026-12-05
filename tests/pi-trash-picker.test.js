const path = require('node:path');
const { createJiti } = require('jiti');
const { describeTrashPlan } = require('../lib/pi/batch-trash');

const jiti = createJiti(__filename, { alias: { '@earendil-works/pi-tui': path.join(__dirname, 'fixtures/pi-tui.cjs') } });
const rows = [
  { id: '123', title: 'Alpha draft', spaceKey: 'ENG', parentId: '400' },
  { id: '456', title: 'Beta smoke log', spaceKey: 'ENG', parentId: '500' },
  { id: '789', title: '\x1b[31mGamma', spaceKey: 'ENG', parentId: null },
];

async function picker(signal, candidates = rows, describePlan = (ids) => ({
  rows: candidates.filter(row => ids.includes(row.id)), phrase: `TRASH ${ids.join(' ')} IN ENG`,
})) {
  const { showTrashPicker } = await jiti.import('../.pi/extensions/lib/trash-picker.ts');
  let component;
  const ctx = { ui: { custom(factory) {
    return new Promise(resolve => { component = factory({ terminal: { rows: 20 }, requestRender() {} }, null, null, resolve); });
  } } };
  const result = showTrashPicker(ctx, candidates, { signal, describePlan });
  return { result, press: (...keys) => keys.forEach(key => component.handleInput(key)), text: (width = 45) => component.render(width).join('\n') };
}

test('filtering does not select rows, discard selected rows, or hide them from final review', async () => {
  const { result, press, text } = await picker();
  expect(text()).toContain('0 selected');
  expect(text()).not.toContain('\x1b');
  press('enter');
  expect(text()).not.toContain('Type exactly:');
  press('space', 'tab', 'Beta', 'tab');
  expect(text()).toContain('1 hidden');
  press('space', 'enter');
  expect(text()).toContain('123');
  expect(text()).toContain('456');
  expect(text()).toContain('parent 400');
  expect(text()).toContain('parent 500');
  expect(text()).toContain('Type exactly: TRASH 123 456 IN ENG');
  expect(text(20).split('\n').every(line => line.length <= 20)).toBe(true);
  press('TRASH 123 456 IN ENG', 'enter');
  await expect(result).resolves.toEqual({ selectedIds: ['123', '456'], typedPhrase: 'TRASH 123 456 IN ENG' });
});

test('back discards the old phrase and only the rebuilt selection can be approved', async () => {
  const { result, press, text } = await picker();
  press('space', 'enter', 'TRASH 123 IN ENG', 'ctrl+b', 'down', 'space', 'enter');
  expect(text()).toContain('Type exactly: TRASH 123 456 IN ENG');
  press('TRASH 123 IN ENG', 'enter');
  expect(text()).toContain('did not match');
  press('escape');
  await expect(result).resolves.toBeUndefined();
});

test('a parent does not select children and the picker explains why review is blocked', async () => {
  const candidates = [
    { id: '123', title: 'Parent', spaceKey: 'ENG', parentId: null, childIds: ['456'] },
    { id: '456', title: 'Child', spaceKey: 'ENG', parentId: '123', childIds: [] },
  ];
  const { result, press, text } = await picker(undefined, candidates, ids => describeTrashPlan(candidates, ids));
  press('space', 'enter');
  expect(text()).toContain('1 selected');
  expect(text()).toMatch(/parent 123[\s\S]*456/i);
  expect(text()).not.toContain('Type exactly:');
  press('down', 'space', 'enter');
  const rendered = text(80);
  expect(rendered.indexOf('456 · Child')).toBeLessThan(rendered.indexOf('123 · Parent'));
  const phrase = rendered.match(/Type exactly: (.*)/)[1];
  press(phrase, 'enter');
  await expect(result).resolves.toEqual({ selectedIds: ['123', '456'], typedPhrase: phrase });
});

test('an abort closes the picker without an approval', async () => {
  const controller = new AbortController();
  const { result, press } = await picker(controller.signal);
  press('space', 'enter');
  controller.abort();
  await expect(result).resolves.toBeUndefined();
});
