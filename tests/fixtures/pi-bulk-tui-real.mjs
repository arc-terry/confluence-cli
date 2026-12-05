/* global process, console, structuredClone, AbortController */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { createRequire } from 'node:module';
import { getEventListeners } from 'node:events';
import { createJiti } from 'jiti';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = process.env.PI_TUI_PACKAGE_DIR;
assert(dir && path.isAbsolute(dir), 'PI_TUI_PACKAGE_DIR must identify the installed real renderer; no skips');
assert.equal(JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '1.7.0');
const T = await import(pathToFileURL(path.join(dir, 'dist/index.js')).href);
const { TuiMainScreen, TuiAltScreen, Input, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, sliceByColumn } = T;
assert(TuiMainScreen && TuiAltScreen && Input);
console.log('REAL_PI_TUI=1.7.0');
const require = createRequire(import.meta.url);
const { sealPlan, normalizePlanInput, deriveApproval, phraseFor } = require('../../lib/pi/bulk/contract.js');
const { createLedger } = require('../../lib/pi/bulk/ledger.js');
const jiti = createJiti(import.meta.url, { fsCache: false, alias: { '@earendil-works/pi-tui': path.join(dir, 'dist/index.js') } });
const review = await jiti.import(path.join(root, '.pi/extensions/lib/bulk-review.ts'));
const display = await jiti.import(path.join(root, '.pi/extensions/lib/bulk-render.ts'));
assert.equal(typeof review.createBulkReviewComponent, 'function');
assert.equal(typeof review.showBulkReview, 'function');
const clean = s => stripVTControlCharacters(s.replaceAll('\x1b_pi:c\x07', '')
  .replaceAll('\x1b_pi:fc\x07', '').replaceAll('\x1b_pi:/fc\x07', ''));
const text = lines => lines.map(clean).join('\n');
const bigId = '12345678901234567890123456789012';
const destId = '98765432109876543210987654321098';
const space = 'S'.repeat(64);
const title = '漢字 e\u0301 👨‍👩‍👧‍👦 🚀 '.repeat(10);
const page = (id, parentId = null, childIds = []) => ({ itemKey: id, id, type: 'page', status: 'current', title,
  spaceKey: space, parentId, version: 1, childIds });
function plan(operation = 'trash', count = 20) {
  const policy = { spaces: [space], limits: { maxBodyBytes: 1048576, maxPropertyBytes: 262144,
    maxAttachmentFiles: 10, maxAttachmentFileBytes: 26214400, maxAttachmentTotalBytes: 104857600 } };
  const scope = { instanceLabel: '漢字'.repeat(30), apiBase: 'https://synthetic.invalid/wiki/rest/api', family: 'v1',
    deploymentKey: 'fixture-only', authBinding: 'a'.repeat(64), spaces: [{ key: space }] };
  const ids = [bigId, ...Array.from({ length: count - 1 }, (_, i) => String(i + 2))];
  let args;
  let draft;
  if (operation === 'trash') {
    args = { operation, pageIds: ids };
    draft = { scope, rows: ids.map((id, i) => ({ ...page(id, i === 1 ? bigId : null, i === 0 ? ['2'] : []), title: i === 1 ? `Child ${title}` : title })) };
  } else if (operation === 'copy_tree') {
    args = { operation, sourcePageId: bigId, targetParentId: destId, title: 'Root 漢字',
      exclude: 'long-untrusted-option-'.repeat(20), maxDepth: 100, delayMs: 10000 };
    const facts = { ...page(destId) }; delete facts.itemKey; delete facts.childIds;
    draft = { scope, destination: { ...facts, ancestorIds: [] }, rows: ids.map((id, i) => ({
      ...page(id, i ? bigId : null, i ? [] : ids.slice(1)), ancestorIds: i ? [bigId] : [], depth: i ? 1 : 0,
      storageSha256: 'b'.repeat(64), newTitle: i ? title : args.title,
    })) };
  } else {
    args = { operation, pageId: bigId, throttleSeconds: 5 };
    const facts = { ...page(bigId) }; delete facts.itemKey; delete facts.childIds;
    draft = { scope, rows: Array.from({ length: count }, (_, i) => ({ itemKey: `private-snapshot-${count - i}`, pageId: bigId, number: count - i })),
      keeper: { itemKey: 'private-keeper', number: count + 1, page: { ...facts, version: count + 1 } } };
  }
  return sealPlan({ planId: `synthetic-${operation}`, issuedAt: 1000, normalized: normalizePlanInput(args), draft, policy });
}

// Only the terminal transport is inert. Both layout/composition and input routing are stock Pi.
class MemoryTerminal {
  columns; rows; writes = []; kittyProtocolActive = false; cursorVisible = false;
  constructor(columns, rows) { this.columns = columns; this.rows = rows; }
  start(input, resize) { this.input = input; this.onResize = resize; }
  stop() { this.input = undefined; this.onResize = undefined; }
  write(data) {
    this.writes.push(data);
    for (const mode of data.split('\x1b[?25').slice(1)) {
      if (mode.startsWith('h') || mode.startsWith('l')) this.cursorVisible = mode.startsWith('h');
    }
  }
  moveBy(n) { this.write(`\x1b[${Math.abs(n)}${n < 0 ? 'A' : 'B'}`); }
  hideCursor() { this.write('\x1b[?25l'); }
  showCursor() { this.write('\x1b[?25h'); }
  clearLine() { this.write('\x1b[2K'); }
  clearFromCursor() { this.write('\x1b[J'); }
  clearScreen() { this.write('\x1b[2J'); }
  setTitle() {} setProgress() {} setProgramStatus() {}
  async drainInput() {}
  resize(w, h) { this.columns = w; this.rows = h; this.onResize?.(); }
}
const keys = () => new KeybindingsManager(TUI_KEYBINDINGS);
function host(Screen, width = 48, height = 16) {
  const terminal = new MemoryTerminal(width, height);
  const tui = new Screen(terminal, true);
  const editor = new Input({ prompt: 'HOST EDITOR > ' });
  const chrome = { render(w) { return ['SYNTHETIC HEADER', ...Array.from({ length: Math.max(0, terminal.rows - 5) }, (_, i) => `TRANSCRIPT ${i}`),
    'STATUS idle', ...editor.render(w), 'FOOTER host']; }, invalidate() {} };
  tui.addChild(chrome);
  tui.setFocus(editor);
  tui.start();
  tui.renderNow(true);
  return { terminal, tui, editor, stop() { tui.stop(); } };
}
function mount(Screen, p, width = 48, height = 16, kb = keys(), modelOptions = {}) {
  const h = host(Screen, width, height);
  let value, calls = 0, component, panel, panelWidth;
  const done = v => { value = v; calls++; handle.hide(); component.dispose?.(); };
  component = review.createBulkReviewComponent({ plan: p, clock: { wallMs: () => 2000 }, deriveApproval, ...modelOptions }, h.tui, kb, done);
  const original = component.render.bind(component);
  component.render = w => { panelWidth = w; panel = [...original(w)]; return panel; };
  const handle = h.tui.showOverlay(component, { anchor: 'center', margin: 1, maxHeight: '100%' });
  const frame = () => {
    h.tui.renderNow(true);
    const bounds = handle.getBounds();
    const screen = Screen === TuiAltScreen ? h.tui.getScreenLines() : h.tui.captureRenderState().previousLines.slice(-h.terminal.rows);
    assert(bounds, 'overlay has real compositor bounds');
    assert.equal(panelWidth, h.terminal.columns - 2);
    assert(panel.length <= h.terminal.rows - 2, 'component must not rely on compositor height clipping');
    assert.equal(bounds.height, panel.length, 'no overlay clipping');
    assert.equal(bounds.width, panelWidth);
    assert(bounds.row >= 1 && bounds.row + bounds.height <= h.terminal.rows - 1);
    panel.forEach((line, i) => {
      assert(visibleWidth(line) <= panelWidth, `width overflow ${visibleWidth(line)}/${panelWidth}`);
      assert.equal(clean(sliceByColumn(screen[bounds.row + i], bounds.col, bounds.col + bounds.width)).trimEnd(), clean(line).trimEnd(), `composited row ${i} is intact`);
    });
    const phraseIndex = panel.findIndex(line => line === 'Type exactly:');
    if (phraseIndex !== -1) assert(phraseIndex - 3 >= 2, 'at least two unobscured viewport rows');
    assert(h.terminal.writes.length > 0);
    return text(panel);
  };
  const press = (...data) => { for (const d of data) {
    if (kb.matches(d, 'tui.select.confirm') && panel.includes('Type exactly:')) {
      const markerRow = panel.findIndex(line => line.includes(T.CURSOR_MARKER));
      assert(markerRow > panel.indexOf('Type exactly:'), 'real Input cursor remains visible at submit');
      assert(h.terminal.cursorVisible, 'compositor currently shows the hardware cursor at submit');
    }
    h.terminal.input(d); if (!calls) frame();
  } };
  frame();
  return { ...h, frame, press, component, get value() { return value; }, get calls() { return calls; },
    get panel() { return panel; }, get width() { return panelWidth; }, close() { if (!calls) press('\x1b'); h.stop(); } };
}
function reachAll(m, key = '\x1b[B', n = 1400) {
  const seen = [m.frame()];
  for (let i = 0; i < n; i++) { m.press(key); seen.push(m.frame()); }
  return seen.join('\n');
}
function exactPhrase(p, selectedIds) { return phraseFor(p, deriveApproval(p, selectedIds)); }
function assertExactPaintedPhrase(m, phrase) {
  const label = m.panel.indexOf('Type exactly:');
  assert(label >= 0);
  const wrapped = T.wrapTextWithAnsi(phrase, m.width);
  assert.deepEqual(m.panel.slice(label + 1, label + 1 + wrapped.length).map(clean), wrapped,
    'exact phrase spacing and every wrapped line must be painted unchanged');
  assert(m.panel[label + 1 + wrapped.length].includes(T.CURSOR_MARKER), 'Input immediately follows exact phrase');
}
function assertWrappedRows(lines, expected, width) {
  const actual = lines.split('\n');
  for (const row of expected) for (const segment of T.wrapTextWithAnsi(row, width)) {
    assert(actual.includes(segment), `exact wrapped row segment missing: ${JSON.stringify(segment)}`);
  }
}
async function realToolRows() {
  const agentDir = path.resolve(dir, '../pi-coding-agent');
  const { initTheme } = await import(pathToFileURL(path.join(agentDir, 'dist/modes/interactive/theme/theme.js')).href);
  initTheme('dark', false); // Bundled theme only, no settings or watcher.
  return (await import(pathToFileURL(path.join(agentDir, 'dist/modes/interactive/components/tool-execution.js')).href)).ToolExecutionComponent;
}

const cases = {
  actual_pi_overlay_can_approve_at_48x16_not_when_clipped() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) for (const [w, h] of [[48, 16], [80, 24]]) {
      const p = plan('trash'); const m = mount(Screen, p, w, h);
      try {
        assert.equal(m.width, w - 2);
        assert.match(m.frame(), /0 selected/);
        m.press('\r'); assert.equal(m.calls, 0);
        m.press('\x1b[B', ' ', '\r'); // select child only, never implicit parent
        const phrase = exactPhrase(p, ['2']);
        assertExactPaintedPhrase(m, phrase);
        assert(m.panel.some(line => line.includes(T.CURSOR_MARKER)), 'focused real Input cursor is visible');
        assert(m.panel.length <= h - 2);
        assert.match(reachAll(m, '\x1b[6~', 30), /2.*漢字/s);
        m.press(phrase);
        // Resize immediately before Enter without rendering: the old valid frame cannot authorize.
        m.terminal.resize(20, 12); m.terminal.input('\r');
        assert.equal(m.calls, 0);
        assert.match(m.frame(), /Resize/i);
        m.terminal.resize(w, h); m.frame(); m.press('\r');
        assert.equal(m.calls, 0, 'resize clears input');
        m.press(phrase, '\r');
        assert.deepEqual(m.value, { selectedIds: ['2'], typedPhrase: phrase });
        assert.equal(m.calls, 1);
        assert.equal(m.tui.getFocusedComponent(), m.editor);
      } finally { m.close(); }
    }
    console.log('geometry: regular+fullscreen 48x16=>46x14, 80x24=>78x22; resize denied');
  },
  filtered_hidden_pick_and_back_require_fresh_phrase() {
    const p = plan('trash', 3); const m = mount(TuiMainScreen, p);
    try {
      m.press(' ', '\r');
      assert.match(m.frame(), /1 selected/);
      const diagnostic = reachAll(m, '\x1b[6~', 100);
      assert(diagnostic.includes(bigId) && diagnostic.includes('2'), 'long dependency diagnostic and exact IDs accessible');
      assert(!diagnostic.includes('Type exactly'));
      m.press('\t', 'Child', ' ', '\r'); // filter Space types, not toggles
      assert.match(m.frame(), /1 selected.*1 hidden/);
      m.press('\t', '\x15', 'Child', '\r', ' ', '\r');
      const both = exactPhrase(p, [bigId, '2']);
      m.press(both, '\x02');
      assert.match(m.frame(), /LIST/);
      m.press(' ', '\r'); // uncheck child, parent blocks again
      assert.equal(m.calls, 0);
      m.press(' '); // dependency diagnostic scrolled highlight away: reveal it, do not toggle
      assert.match(m.frame(), /1 selected/);
      m.press(' ', '\r', '\x02', '\t', '\x15', '\r', ' ', '\r'); // remove parent, child-only
      const child = exactPhrase(p, ['2']);
      assert.notEqual(child, both);
      m.press('\r'); assert.equal(m.calls, 0, 'back clears phrase');
      m.press(child, '\r');
      assert.deepEqual(m.value, { selectedIds: ['2'], typedPhrase: child });
    } finally { m.close(); }
  },
  fixed_copy_and_100_version_purge_are_fully_scrollable() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) for (const [w, h] of [[48, 16], [80, 24]]) for (const op of ['copy_tree', 'purge_versions']) {
      const p = plan(op, op === 'purge_versions' ? 100 : 8); const m = mount(Screen, p, w, h);
      try {
        const all = reachAll(m, '\x1b[B', 700);
        assert(!all.includes('[ ]') && !all.includes('[x]'), 'fixed scope has no checkboxes');
        assert(!all.includes('private-snapshot') && !all.includes('private-keeper'));
        assert(all.includes(bigId));
        if (op === 'copy_tree') {
          for (const id of [destId, '8']) assert(all.includes(id));
          for (const value of ['maxDepth', '10000', 'Root 漢字', 'No rollback']) assert(all.includes(value), `material copy option ${value} accessible`);
          for (const line of T.wrapTextWithAnsi(`exclude: ${p.normalized.exclude}`, w - 2)) {
            assert(all.split('\n').includes(line), 'every exact wrapped option segment is accessible');
          }
        } else {
          assert.match(all, /KEEP.*v101/);
          assert.match(all, /IRREVERSIBLE/);
          assertWrappedRows(all, Array.from({ length: 100 }, (_, i) => `DELETE page ${bigId} v${i + 1}`), w - 2);
        }
        m.press(' '); m.press('\r'); assert.equal(m.calls, 0);
        m.press('\x15'); // Input editing remains stock
        const phrase = exactPhrase(p);
        // Exact phrase is always outside the scrolling viewport, never ellipsized.
        assertExactPaintedPhrase(m, phrase);
        m.press(phrase, '\r');
        assert.deepEqual(m.value, { typedPhrase: phrase });
      } finally { m.close(); }
    }
  },
  configurable_keys_and_multiline_paste_never_auto_approve() {
    const p = plan('copy_tree', 2);
    const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
      'tui.select.confirm': ['ctrl+alt+shift+enter'], 'tui.select.down': ['ctrl+alt+shift+down'],
      'tui.select.cancel': ['ctrl+alt+shift+x'],
    });
    const m = mount(TuiAltScreen, p, 48, 16, kb);
    try {
      const phrase = exactPhrase(p);
      for (const bad of [phrase.toLowerCase(), `${phrase} `, ` ${phrase}`, `${phrase}\n`, `${phrase}\r\n`]) {
        m.press('\x15', bad, '\x1b[13;8u');
        assert.equal(m.calls, 0);
      }
      m.press('\x15', '\x1b[200~', phrase, '\n', '\x1b[201~', '\x1b[13;8u');
      assert.equal(m.calls, 0, 'chunked multiline paste cannot become exact single-line approval');
      m.press('\x15', `\x1b[200~${phrase}\n\x1b[201~`, '\x1b[13;8u');
      assert.equal(m.calls, 0);
      m.press('\x15', phrase, '\r'); assert.equal(m.calls, 0, 'unbound Enter cannot approve');
      const before = m.frame(); m.press('\x1b[1;8B'); assert.notEqual(m.frame(), before, 'injected navigation works');
      m.press('\x1b[13;8u'); assert.equal(m.value.typedPhrase, phrase);
    } finally { m.close(); }
    const cancel = mount(TuiMainScreen, p, 48, 16, kb);
    cancel.press('\x1b[120;8u'); assert.equal(cancel.calls, 1); assert.equal(cancel.value, undefined); cancel.close();
    // Host/remote labels must never inject raw terminal controls or bidi.
    const unsafe = structuredClone(plan('trash', 2)); unsafe.draft.rows[0].title = '\x1b[31mREMOTE\x1b[0m\u202e';
    const dirty = mount(TuiMainScreen, unsafe);
    try {
      dirty.press(' '); // explicitly expose the highlighted untrusted candidate
      const raw = dirty.panel.join('\n');
      assert(raw.includes('REMOTE')); assert(!raw.includes('\x1b[31m')); assert(!raw.includes('\u202e'));
    } finally { dirty.close(); }
  },
  async abort_cleanup_restores_focus_and_consumes_review() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) {
      const h = host(Screen); const abort = new AbortController(); let component, handle, completions = 0, options;
      const ctx = { mode: 'tui', hasUI: true, ui: { custom(factory, opts) {
        options = opts;
        return new Promise(resolve => {
          component = factory(h.tui, {}, keys(), value => { completions++; handle?.hide(); component?.dispose?.(); resolve(value); });
          handle = h.tui.showOverlay(component, opts.overlayOptions);
        });
      } } };
      try {
        const result = review.showBulkReview(ctx, plan(), { signal: abort.signal, clock: { wallMs: () => 2000 }, deriveApproval });
        h.tui.renderNow(true);
        assert.equal(options.overlay, true); assert.equal(options.blocked.kind, 'permission');
        assert.deepEqual(options.overlayOptions, { anchor: 'center', margin: 1, maxHeight: '100%' });
        abort.abort(); assert.equal(await result, undefined);
        assert.equal(completions, 1); assert.equal(h.tui.getFocusedComponent(), h.editor);
        component.handleInput('\r'); component.dispose?.(); assert.equal(completions, 1);
        h.terminal.input('host still owns keys'); assert.equal(h.editor.getValue(), 'host still owns keys');
      } finally { h.stop(); }
    }
    let opened = false;
    for (const ctx of [{ mode: 'rpc', hasUI: true }, { mode: 'tui', hasUI: false }]) {
      assert.equal(await review.showBulkReview({ ...ctx, ui: { custom() { opened = true; } } }, plan(), { deriveApproval }), undefined);
    }
    assert.equal(opened, false);
  },
  pick_starts_on_exact_candidate_and_all_candidates_are_accessible() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) {
      const p = plan(); const m = mount(Screen, p);
      try {
        assert(m.frame().includes(bigId), 'initial highlighted candidate must be visible, not hidden below scope chrome');
        const seen = [];
        for (let i = 0; i < 20; i++) { seen.push(m.frame()); m.press('\x1b[B'); }
        for (const id of p.normalized.pageIds) assert(seen.some(s => s.includes(`] ${id} `)), `exact candidate ${id} reachable`);
        m.press(' '); assert.match(m.frame(), /1 selected/);
        m.press('\r'); const phrase = exactPhrase(p, ['20']);
        m.press(phrase, '\r'); assert.deepEqual(m.value, { selectedIds: ['20'], typedPhrase: phrase });
      } finally { m.close(); }
    }
  },
  chunked_cr_paste_and_observed_clock_rollback_cannot_approve() {
    const p = plan('copy_tree', 2); const phrase = exactPhrase(p);
    const m = mount(TuiMainScreen, p);
    try {
      m.press('\x1b[200~', phrase, '\r', '\x1b[201~', '\r');
      assert.equal(m.calls, 0, 'CR chunk in paste must not be routed as a submit and discarded');
      m.press('\x15');
      m.terminal.input(phrase); m.terminal.input('\r');
      assert.equal(m.calls, 0, 'input must have been rendered before it can authorize');
      m.frame(); m.press('\r'); assert.equal(m.value.typedPhrase, phrase);
    } finally { m.close(); }
    let wall = 3000;
    const c = mount(TuiAltScreen, p, 48, 16, keys(), { clock: { wallMs: () => wall } });
    try {
      c.press(phrase); wall = 2500; c.frame(); wall = 3500; c.frame(); c.press('\r');
      assert.equal(c.calls, 0, 'observed rollback invalidates review even if clock subsequently catches up');
    } finally { c.close(); }
    const e = mount(TuiMainScreen, p, 48, 16, keys(), { clock: { wallMs: () => wall } });
    try { e.press(phrase); wall = p.expiresAt; e.press('\r'); assert.equal(e.calls, 0, 'expiry equality rejects'); }
    finally { e.close(); }
  },
  space_cannot_toggle_a_highlight_scrolled_out_of_view() {
    const m = mount(TuiMainScreen, plan());
    try {
      for (let i = 0; i < 20; i++) m.press('\x1b[5~');
      assert(!m.frame().includes(`] ${bigId} `));
      m.press(' '); assert.match(m.frame(), /0 selected/);
      assert(m.frame().includes(`] ${bigId} `), 'Space reveals but does not toggle an offscreen candidate');
      m.press(' '); assert.match(m.frame(), /1 selected/);
      m.press('\t', 'Child', '\r');
      assert(m.frame().includes('] 2 Child'), 'filtered highlighted row must be visible before toggling');
    } finally { m.close(); }
  },
  remapped_help_never_overflows_intermediate_geometry() {
    const kb = new KeybindingsManager(TUI_KEYBINDINGS, { 'tui.select.confirm': ['ctrl+alt+shift+enter'],
      'tui.select.up': ['ctrl+alt+shift+up'], 'tui.select.down': ['ctrl+alt+shift+down'] });
    for (const Screen of [TuiMainScreen, TuiAltScreen]) for (const w of [32, 36, 42, 48, 80]) {
      const m = mount(Screen, plan('purge_versions', 100), w, 24, kb);
      try { m.frame(); } finally { m.close(); }
    }
  },
  progress_only_updates_do_not_invent_ledger_evidence() {
    const progress = { phase: 'revalidating', index: 0, count: 0, total: 100, elapsedMs: 150, final: false };
    const component = display.renderBulkResult({ content: [], details: { operation: 'purge_versions', progress } },
      { isPartial: true }, {}, {});
    const output = text(component.render(44));
    assert.match(output, /revalidating/); assert.match(output, /0\/100/); assert.match(output, /Use Pi Stop/);
    assert(!/DELETED|CREATED|TRASHED|No write started/i.test(output), 'lossy progress is not mutation evidence');
    assert(output.split('\n').length <= 9); assert.equal(typeof component.handleInput, 'undefined');
  },
  round1_space_uses_only_the_painted_candidate() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) {
      const p = plan('trash', 3); const m = mount(Screen, p);
      try {
        assert(m.frame().includes(`> [ ] ${bigId}`));
        m.terminal.input('\x1b[B'); m.terminal.input(' '); // no intervening render
        assert.match(m.frame(), /0 selected/, 'Down+Space cannot select an unpainted highlight');
        assert(m.frame().includes('> [ ] 2 Child'));
        m.press(' ', '\r');
        const phrase = exactPhrase(p, ['2']); assertExactPaintedPhrase(m, phrase);
        m.press(phrase, '\r'); assert.deepEqual(m.value, { selectedIds: ['2'], typedPhrase: phrase });
      } finally { m.close(); }
      const f = mount(Screen, p);
      try {
        f.terminal.input('\t'); f.terminal.input('Child'); f.terminal.input('\r'); f.terminal.input(' ');
        assert.match(f.frame(), /0 selected/, 'changed filter/list focus cannot reuse an old painted highlight');
        f.press(' '); assert.match(f.frame(), /1 selected/);
      } finally { f.close(); }
    }
  },
  async round1_dispose_first_settles_once_and_removes_abort_listener() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) for (const first of ['dispose', 'host-remove']) {
      const h = host(Screen); const abort = new AbortController();
      const overlays = new Map(); let component, handle, completions = 0, value = 'pending';
      const ctx = { mode: 'tui', hasUI: true, ui: { custom(factory, opts) {
        return new Promise(resolve => {
          // Pi 1.7.0 removes the map entry BEFORE hiding/disposal, including host reset.
          const remove = () => { if (!overlays.delete(handle)) return; handle.hide(); component.dispose(); };
          let closed = false;
          const done = result => { if (closed) return; closed = true; completions++; value = result; remove(); resolve(result); };
          component = factory(h.tui, {}, keys(), done);
          handle = h.tui.showOverlay(component, opts.overlayOptions); overlays.set(handle, remove);
        });
      } } };
      try {
        const pending = review.showBulkReview(ctx, plan(), { signal: abort.signal, clock: { wallMs: () => 2000 }, deriveApproval });
        h.tui.renderNow(true); assert.equal(getEventListeners(abort.signal, 'abort').length, 1);
        if (first === 'dispose') component.dispose(); else overlays.get(handle)();
        assert.equal(completions, 1, 'host-first disposal must settle the review immediately');
        assert.equal(value, undefined); assert.equal(await pending, undefined);
        assert.equal(overlays.size, 0); assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
        abort.abort(); component.dispose(); component.handleInput('\r');
        assert.equal(completions, 1); assert.equal(h.tui.getFocusedComponent(), h.editor);
      } finally { h.stop(); }
    }
  },
  round1_confirmation_rollback_is_latched() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) {
      let wall = 3000; const p = plan('copy_tree', 2);
      const m = mount(Screen, p, 48, 16, keys(), { clock: { wallMs: () => wall } });
      try {
        const phrase = exactPhrase(p); m.press(phrase); assertExactPaintedPhrase(m, phrase);
        wall = 2500; m.terminal.input('\r'); // rollback seen ONLY by confirmation
        assert.equal(m.calls, 0);
        wall = 3500; m.frame(); m.press(phrase, '\r');
        assert.equal(m.calls, 0, 'retyping after time catches up cannot revive an invalidated review');
      } finally { m.close(); }
    }
  },
  async round1_render_time_callbacks_fall_back_in_real_tool_rows() {
    const ToolRow = await realToolRows();
    const p = plan('purge_versions', 100); const approved = deriveApproval(p);
    const result = createLedger(p, approved).finish('ABORTED', 10);
    const full = display.bulkToolResult(result);
    for (const Screen of [TuiMainScreen, TuiAltScreen]) for (const slot of ['keyHint', 'keyText']) {
      const h = host(Screen); let calls = 0;
      try {
        const partial = { content: [{ type: 'text', text: `pacing\nExact item ${bigId}\nRemote title` }],
          details: { operation: 'purge_versions', currentItemId: bigId, progress: { phase: 'pacing', count: 0, total: 100, elapsedMs: 20 } }, isError: false };
        const message = slot === 'keyText' ? partial : full;
        const row = new ToolRow('synthetic_bulk', `throw-${slot}`, {}, { outputPad: 2 }, {
          renderResult(r, options, theme, context) {
            return display.renderBulkResult(r, options, theme, { ...context, [slot]() { calls++; throw new Error('inert paint failure'); } });
          },
        }, h.tui, root);
        row.updateResult(message, slot === 'keyText');
        assert.equal(calls, 0, 'failure is deferred until Component.render, not the slot factory');
        h.tui.addChild(row); h.tui.renderNow(true); // actual compositor must survive the callback failure
        const rendered = text(row.render(48));
        assert(calls > 0); assert(rendered.split('\n').every(line => visibleWidth(line) <= 48));
        if (slot === 'keyHint') {
          assertWrappedRows(rendered.split('\n').map(line => line.trim()).join('\n'),
            Array.from({ length: 100 }, (_, i) => `${bigId} v${i + 1} NOT ATTEMPTED`), 44);
          assert.strictEqual(message.details, result);
        } else { assert.match(rendered, /pacing/); assert(rendered.includes(bigId)); }
        assert.match(rendered, /UNTRUSTED labels/i);
      } finally { h.stop(); }
    }
  },
  async round1_collapsed_purge_ack_and_pregrant_stop_are_actionable() {
    const ToolRow = await realToolRows(); const p = plan('purge_versions', 100); const approved = deriveApproval(p);
    const acknowledged = createLedger(p, approved);
    const ref = { approvalDigest: approved.approvalDigest, index: 0, itemKey: approved.rows[0].itemKey };
    acknowledged.grant({ ...ref, binding: { pageId: bigId, itemKey: ref.itemKey, locator: 'stable_number', expectedNumber: 100 } });
    acknowledged.record({ ...ref, event: 'purge_ack', httpStatus: 204 });
    const ack = acknowledged.finish('ABORTED', 400);
    const pregrant = createLedger(p, approved).finish('ABORTED', 20);
    for (const Screen of [TuiMainScreen, TuiAltScreen]) for (const result of [ack, pregrant]) {
      const h = host(Screen);
      try {
        const row = new ToolRow('synthetic_bulk', 'problem', {}, { outputPad: 2 }, { renderResult: display.renderBulkResult }, h.tui, root);
        const tool = display.bulkToolResult(result); row.updateResult(tool, false);
        const compact = text(row.render(48));
        assert(compact.includes(`${bigId} v100`), 'first problematic/untouched exact row must be in collapsed view');
        assert.match(compact, /ABORTED/); assert.match(compact, /UNTRUSTED labels/i);
        if (result === ack) {
          assert.match(compact, /DELETED/); assert.match(compact, /acknowledged/); assert.match(compact, /unverified/i);
          assert.equal(tool.details.rows[0].verification, 'acknowledged'); assert.equal(tool.details.rows[0].status, 'DELETED');
        } else assert.match(compact, /No write started/);
        row.setExpanded(true);
        assertWrappedRows(text(row.render(48)).split('\n').map(line => line.trim()).join('\n'),
          [`${bigId} v1 NOT ATTEMPTED`], 44);
      } finally { h.stop(); }
    }
  },
  round1_trash_review_does_not_claim_unselected_candidate_scope() {
    for (const Screen of [TuiMainScreen, TuiAltScreen]) {
      const p = plan('trash', 3); const m = mount(Screen, p);
      try {
        m.press('\x1b[B', ' ', '\r'); assertExactPaintedPhrase(m, exactPhrase(p, ['2']));
        const all = reachAll(m, '\x1b[B', 150);
        assert(!all.includes('pageIds:'), 'candidate universe must not be presented as approved review scope');
        assert(!all.includes('1. 3 ') && !all.includes('2. 3 '));
        assert(all.includes('1. 2 Child'), 'only the approved row is numbered in review');
      } finally { m.close(); }
    }
  },
  async expanded_details_survive_custom_render_failure() {
    const agentDir = path.resolve(dir, '../pi-coding-agent');
    const { initTheme } = await import(pathToFileURL(path.join(agentDir, 'dist/modes/interactive/theme/theme.js')).href);
    // Built-in theme only: no settings/session/config discovery.
    initTheme('dark', false);
    const { ToolExecutionComponent } = await import(pathToFileURL(path.join(agentDir, 'dist/modes/interactive/components/tool-execution.js')).href);
    const p = plan('purge_versions', 100); const approved = deriveApproval(p);
    const ledger = createLedger(p, approved);
    const intent = { approvalDigest: approved.approvalDigest, index: 0, itemKey: approved.rows[0].itemKey,
      binding: { pageId: bigId, itemKey: approved.rows[0].itemKey, locator: 'stable_number', expectedNumber: 100 } };
    ledger.grant(intent);
    const result = ledger.finish('ABORTED', 400);
    const publicResult = display.bulkToolResult(result);
    assert.deepEqual(publicResult.details, result);
    const fallback = publicResult.content.map(c => c.text).join('\n');
    assert.match(fallback, /UNKNOWN/); assert.match(fallback, /NOT ATTEMPTED/); assert.match(fallback, /v1\b/);
    assert(!fallback.includes(approved.approvalDigest));
    for (const Screen of [TuiMainScreen, TuiAltScreen]) {
      const h = host(Screen);
      try {
        const row = new ToolExecutionComponent('synthetic_bulk', 'call', {}, { outputPad: 2 },
          { renderResult: display.renderBulkResult }, h.tui, root);
        row.updateResult(publicResult, false);
        const compact = row.render(48);
        assert(compact.length < 14);
        assert.match(text(compact), /UNKNOWN/); assert.match(text(compact), /NOT ATTEMPTED/);
        assert.equal(typeof row.handleInput, 'undefined', 'transcript row does not own keyboard input');
        row.setExpanded(true);
        const expanded = row.render(48);
        assert(expanded.every(l => visibleWidth(l) <= 48));
        assertWrappedRows(expanded.map(line => clean(line).trim()).join('\n'),
          Array.from({ length: 100 }, (_, i) => `${bigId} v${i + 1} ${i === 99 ? 'UNKNOWN' : 'NOT ATTEMPTED'}`), 44);
        const broken = new ToolExecutionComponent('synthetic_bulk', 'bad', {}, { outputPad: 2 },
          { renderResult() { throw new Error('inert display failure'); } }, h.tui, root);
        broken.updateResult(publicResult, false); broken.setExpanded(true);
        const plain = text(broken.render(48));
        assert.match(plain, /UNKNOWN/); assert.match(plain, /NOT ATTEMPTED/); assert.match(plain, /v1\b/);
        assert.deepEqual(publicResult.details.rows, result.rows);
        const running = display.renderBulkResult({ content: [], details: { operation: result.operation, currentItemId: bigId,
          progress: { phase: 'pacing', count: 0, total: 100, elapsedMs: 20 } } },
          { isPartial: true }, {}, { keyText: id => id === 'app.interrupt' ? 'ctrl+alt+shift+escape' : '' });
        assert.match(text(running.render(44)), /pacing/); assert.match(text(running.render(44)), /ctrl\+alt\+shift\+escape/);
      } finally { h.stop(); }
    }
  },
};
const name = process.argv[2];
assert(cases[name], `unknown scenario ${name}`);
await cases[name]();
console.log(`PASS ${name}`);
