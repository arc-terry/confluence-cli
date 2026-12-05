import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Input, ScrollView, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { Component, KeybindingsManager, TUI } from '@earendil-works/pi-tui';
import { deriveApproval as contractApproval, phraseFor } from '../../../lib/pi/bulk/contract.js';
import { safeBulkText } from './bulk-render.ts';

type Plan = Parameters<typeof contractApproval>[0];
type Approval = ReturnType<typeof contractApproval>;
type Choice = { selectedIds?: string[]; typedPhrase: string };
type ReviewOptions = { signal?: AbortSignal; clock?: { wallMs(): number }; deriveApproval?: typeof contractApproval };
type Model = ReviewOptions & { plan: Plan };

/** One interaction only. Store consumption, lock and independent validation belong to the controller. */
export async function showBulkReview(ctx: ExtensionContext, plan: Plan, options: ReviewOptions = {}): Promise<Choice | undefined> {
  if (ctx.mode !== 'tui' || !ctx.hasUI || options.signal?.aborted) return undefined;
  return ctx.ui.custom<Choice | undefined>((tui, _theme, keybindings, done) =>
    createBulkReviewComponent({ ...options, plan }, tui, keybindings, done), {
    overlay: true, blocked: { kind: 'permission', message: 'Review Confluence bulk permission' },
    overlayOptions: { anchor: 'center', margin: 1, maxHeight: '100%' },
  });
}

export function createBulkReviewComponent(model: Model, tui: TUI, keybindings: KeybindingsManager,
  done: (choice: Choice | undefined) => void): Component & { focused: boolean; dispose(): void } {
  const { plan, signal } = model;
  const derive = model.deriveApproval ?? contractApproval;
  const clock = model.clock ?? { wallMs: () => Date.now() };
  const operation = plan.normalized.operation;
  const rows = plan.draft.rows;
  const selected = new Set<string>();
  let mode: 'pick' | 'review' = operation === 'trash' ? 'pick' : 'review';
  let approved: Approval | undefined;
  let phrase = '';
  let input = new Input();
  const filter = new Input({ prompt: 'Filter > ' });
  let filtering = false;
  let cursor = 0;
  let feedback = '';
  let closed = false;
  let focused = false;
  let ledger: string[] = [];
  const scroll = new ScrollView({ render: () => ledger, invalidate() {} }, { scrollbar: 'hidden', follow: 'none' });
  let frame: { cols: number; rows: number; width: number; typed: string; phrase: string;
    listFocused: boolean; filter: string; candidateId?: string } | undefined;
  let previousSize = '';
  let paste: string | undefined;
  let lastWall = clock.wallMs();
  let clockInvalid = false;
  let revealCandidate = mode === 'pick';
  const clean = safeBulkText;
  const filtered = () => {
    const needle = filter.getValue().toLowerCase();
    return rows.filter(row => `${row.id} ${clean(row.title)}`.toLowerCase().includes(needle));
  };
  function clearInput() { input = new Input(); paste = undefined; frame = undefined; }
  function finish(value: Choice | undefined) {
    if (closed) return;
    closed = true; frame = undefined; input.focused = false; filter.focused = false;
    signal?.removeEventListener('abort', cancel);
    done(value); // Mark closed before Pi re-enters dispose from its done/removeOverlay path.
  }
  function dispose() { finish(undefined); }
  function cancel() { finish(undefined); }
  function buildReview() {
    clearInput();
    approved = derive(plan, operation === 'trash' ? rows.filter(row => selected.has(row.id)).map(row => row.id) : undefined);
    phrase = phraseFor(plan, approved);
    mode = 'review'; feedback = ''; scroll.scrollToStart();
  }
  if (mode === 'review') buildReview();
  signal?.addEventListener('abort', cancel, { once: true });
  // Covers abort between the caller's gate and listener installation without completing before mount.
  if (signal?.aborted) queueMicrotask(cancel);
  function currentGeometry() {
    return frame && frame.cols === tui.terminal.columns && frame.rows === tui.terminal.rows;
  }
  const hint = (id: Parameters<KeybindingsManager['getKeys']>[0]) => clean(keybindings.getKeys(id).join('/'));
  function detailText(): string[] {
    const scope = plan.draft.scope;
    const lines = [
      mode === 'pick' ? 'UNTRUSTED labels; candidates are not approved.' : 'UNTRUSTED labels; only reviewed rows are requested.',
      `Instance: ${clean(scope.instanceLabel)}`,
      `Spaces: ${scope.spaces.map(s => clean(s.key)).join(', ')}`,
      `Plan: ${clean(plan.planId)} | expiresAt: ${plan.expiresAt}`,
      ...Object.entries(plan.normalized).filter(([key]) => key !== 'operation' && !(key === 'pageIds' && mode === 'review'))
        .map(([key, value]) => `${key}: ${clean(Array.isArray(value) ? value.join(', ') : value)}`),
      `Keys: ${hint('tui.select.up')}/${hint('tui.select.down')} scroll; ${hint('tui.select.pageUp')}/${hint('tui.select.pageDown')} page`,
      `Keys: ${hint('tui.select.confirm')} ${mode === 'pick' ? 'review' : 'approve'}; ${hint('tui.select.cancel')} cancel; Ctrl+C cancel`,
      ...(mode === 'pick' ? [`Keys: ${hint('tui.input.tab')} switch LIST/FILTER; Space toggles one explicit candidate; no auto-add.`] : []),
    ];
    if (operation === 'trash') lines.push('Trash only, never purge; children first. Verify before next write. No auto-add.');
    if (operation === 'copy_tree') lines.push(`Fixed scope: ${plan.normalized.sourcePageId} -> child of ${plan.normalized.targetParentId}.`,
      'Pages only; no attachments, links, permissions or history. No rollback or automatic retry.');
    if (operation === 'purge_versions') lines.push('IRREVERSIBLE: history permanently lost. Version labels may move; not page trash.',
      `KEEP current v${plan.draft.keeper.number} | page ${plan.draft.keeper.page.id} ${clean(plan.draft.keeper.page.title)}`,
      'Fixed entire historical set; no version picker. No rollback or automatic retry.');
    if (feedback) lines.push(`Diagnostic: ${feedback}`);
    return lines;
  }
  function acceptInput(data: string, field: Input) {
    // Input normally normalizes multiline paste. Intercept it before that can form a valid phrase.
    if (paste !== undefined || data.includes('\x1b[200~')) {
      paste = (paste ?? '') + data;
      if (paste.includes('\x1b[201~')) {
        const value = paste.replace('\x1b[200~', '').split('\x1b[201~')[0];
        paste = undefined;
        if (/[\r\n\u2028\u2029\p{Cc}\p{Bidi_Control}]/u.test(value)) {
          clearInput(); feedback = 'Multiline/control paste rejected. Type one exact line.';
        } else field.handleInput(value);
      }
      return;
    }
    if ((data.length > 1 && /[\r\n\u2028\u2029]/u.test(data)) || /\p{Bidi_Control}/u.test(data)) {
      clearInput(); feedback = 'Multiline/control input rejected. Type one exact line.'; return;
    }
    field.handleInput(data);
    if (/[\r\n\u2028\u2029]/u.test(field.getValue())) clearInput();
  }
  const component = {
    get focused() { return focused; },
    set focused(value: boolean) { focused = value; input.focused = value && mode === 'review'; filter.focused = value && filtering; },
    dispose,
    invalidate() { frame = undefined; },
    handleInput(data: string) {
      if (closed) return;
      const key = (id: Parameters<KeybindingsManager['matches']>[1]) => keybindings.matches(data, id);
      if (key('tui.select.cancel') || matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) { cancel(); return; }
      if (!currentGeometry()) { clearInput(); tui.requestRender(); return; }
      if (paste !== undefined || data.includes('\x1b[200~')) {
        if (mode === 'review' || filtering) acceptInput(data, mode === 'review' ? input : filter);
        if (filtering) { cursor = 0; revealCandidate = true; }
        tui.requestRender(); return;
      }
      if (mode === 'review' && operation === 'trash' && matchesKey(data, 'ctrl+b')) {
        clearInput(); approved = undefined; phrase = ''; mode = 'pick'; feedback = ''; revealCandidate = true;
      } else if (mode === 'pick' && key('tui.input.tab')) {
        filtering = !filtering;
      } else if (mode === 'pick' && filtering) {
        if (key('tui.select.confirm')) filtering = false;
        else { acceptInput(data, filter); cursor = 0; revealCandidate = true; }
      } else if (key('tui.select.pageUp') || key('tui.select.pageDown')) {
        scroll.scrollBy((key('tui.select.pageUp') ? -1 : 1) * Math.max(2, scroll.viewportHeight));
      } else if (key('tui.select.up') || key('tui.select.down')) {
        const direction = key('tui.select.up') ? -1 : 1;
        if (mode === 'review') scroll.scrollBy(direction);
        else { cursor = Math.max(0, Math.min(filtered().length - 1, cursor + direction)); revealCandidate = true; }
      } else if (mode === 'pick') {
        if (matchesKey(data, 'space')) {
          const row = filtered()[cursor];
          if (row) {
            if (frame?.listFocused && frame.candidateId === row.id && frame.filter === filter.getValue()) {
              if (!selected.delete(row.id)) selected.add(row.id);
              clearInput(); feedback = '';
            }
            revealCandidate = true;
          }
        } else if (key('tui.select.confirm')) {
          try { buildReview(); }
          catch (error) { feedback = clean(error instanceof Error ? error.message : 'Cannot review this selection.'); scroll.scrollToStart(); }
        }
      } else if (key('tui.select.confirm')) {
        const now = clock.wallMs();
        if (now < lastWall || now >= plan.expiresAt) clockInvalid = true;
        if (clockInvalid) { feedback = 'Plan expired or clock rolled back. Cancel and plan again.'; clearInput(); }
        else if (paste !== undefined || !frame || frame.typed !== input.getValue() || frame.phrase !== phrase || input.getValue() !== phrase) {
          feedback = 'Phrase does not match exactly.';
        } else {
          finish({ ...(operation === 'trash' ? { selectedIds: [...approved!.selectedIds] } : {}), typedPhrase: input.getValue() }); return;
        }
        lastWall = now;
      } else { feedback = ''; acceptInput(data, input); }
      tui.requestRender();
    },
    render(width: number): string[] {
      const height = Math.max(0, tui.terminal.rows - 2);
      const size = `${tui.terminal.columns}:${tui.terminal.rows}:${width}`;
      if (previousSize && size !== previousSize) clearInput();
      previousSize = size;
      const compact = (s: string) => truncateToWidth(clean(s), width);
      const wrap = (s: string) => wrapTextWithAnsi(clean(s), Math.max(1, width));
      const now = clock.wallMs();
      if (now < lastWall || now >= plan.expiresAt) clockInvalid = true;
      lastWall = now;
      if (clockInvalid) { clearInput(); feedback = 'Plan expired or clock rolled back. Cancel and plan again.'; }
      const remaining = Math.max(0, Math.ceil((plan.expiresAt - now) / 1000));
      const headings = [compact(`${operation.toUpperCase()} ${mode.toUpperCase()} | expires ${remaining}s`),
        compact(mode === 'pick' ? `${selected.size} selected | ${selected.size - filtered().filter(row => selected.has(row.id)).length} hidden | ${filtering ? 'FILTER' : 'LIST'}`
          : `${approved!.rows.length} fixed rows | ${operation === 'trash' ? 'children first' : operation === 'purge_versions' ? 'IRREVERSIBLE; keep current' : 'No rollback'}`)];
      const help = mode === 'pick'
        ? [`${hint('tui.select.up')}/${hint('tui.select.down')} Move | Space Toggle`, `${hint('tui.input.tab')} Filter | ${hint('tui.select.confirm')} Review | Esc Cancel`]
        : [`${hint('tui.select.up')}/${hint('tui.select.down')} Scroll${operation === 'trash' ? ' | Ctrl+B Back' : ''}`, `${hint('tui.select.confirm')} Approve | ${hint('tui.select.cancel')} Cancel`];
      const helps = help.map(s => visibleWidth(s) <= width ? s : compact('Keys in details | Esc Cancel'));
      input.focused = focused && mode === 'review'; filter.focused = focused && mode === 'pick' && filtering;
      const field = width >= 4 ? [...(mode === 'review' ? input : filter).render(width)] : [];
      const phraseLines = mode === 'review' ? ['Type exactly:', ...wrapTextWithAnsi(phrase, Math.max(1, width))] : [];
      const chrome = headings.length + 1 + phraseLines.length + field.length + helps.length;
      const capacity = height - chrome;
      if (closed) return [];
      if (width < 30 || field.length !== 1 || capacity < 2 || phraseLines.length > 4) {
        clearInput();
        return ['Resize terminal to review safely.', 'Approval disabled; Esc cancels.'].flatMap(wrap).slice(0, height);
      }
      const items = mode === 'review' ? approved!.rows : filtered();
      const itemLines = items.map((row, i) => wrap(operation === 'purge_versions'
        ? `DELETE page ${row.pageId} v${row.number}`
        : `${mode === 'pick' ? `${i === cursor ? '>' : ' '} [${selected.has(row.id) ? 'x' : ' '}] ` : `${i + 1}. `}${row.id} ${clean(row.title)} | parent ${row.parentId ?? '(root)'}${row.newTitle === undefined ? '' : ` | newTitle ${clean(row.newTitle)}`}`));
      ledger = [...detailText().flatMap(wrap), ...itemLines.flat()];
      scroll.updateLayout(ledger.length, capacity, () => tui.requestRender());
      const candidateStart = ledger.length - itemLines.flat().length + itemLines.slice(0, cursor).flat().length;
      if (revealCandidate && mode === 'pick') {
        scroll.scrollTo(candidateStart); revealCandidate = false;
      }
      const highlightVisible = mode === 'pick' && !!items[cursor] && candidateStart >= scroll.scrollTop && candidateStart < scroll.scrollTop + capacity;
      const viewport = ledger.slice(scroll.scrollTop, scroll.scrollTop + capacity);
      while (viewport.length < capacity) viewport.push('');
      frame = { cols: tui.terminal.columns, rows: tui.terminal.rows, width, typed: input.getValue(), phrase,
        listFocused: focused && mode === 'pick' && !filtering, filter: filter.getValue(),
        candidateId: highlightVisible ? items[cursor].id : undefined };
      return [...headings, ...viewport,
        compact(feedback || `Details ${scroll.scrollTop + 1}-${Math.min(ledger.length, scroll.scrollTop + capacity)}/${ledger.length} (untrusted labels)`),
        ...phraseLines, ...field, ...helps];
    },
  };
  return component;
}
