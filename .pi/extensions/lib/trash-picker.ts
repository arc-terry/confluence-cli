import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';

export interface TrashRow { id: string; title: string; spaceKey: string; parentId: string | null; dataCenterVersion?: string }
type Review = { rows: TrashRow[]; phrase: string };
type Choice = { selectedIds: string[]; typedPhrase: string };

const plain = (text: string) => text.replace(/\p{Cc}|\p{Bidi_Control}/gu, ' ');

export function showTrashPicker(ctx: ExtensionContext, candidates: TrashRow[], { signal, describePlan }: {
  signal?: AbortSignal;
  describePlan: (ids: string[]) => Review;
}) {
  if (signal?.aborted) return Promise.resolve(undefined);
  const rows = candidates.map(row => ({ ...row, title: plain(row.title) }));
  return ctx.ui.custom<Choice | undefined>((tui, _theme, _kb, done) => {
    const query = new Input();
    const phrase = new Input();
    const selected = new Set<string>();
    const candidateIds = new Set(rows.map(row => row.id));
    let selectionError = '';
    let searching = false;
    let cursor = 0;
    let scroll = 0;
    let maxScroll = 0;
    let review: (Review & { selectedIds: string[] }) | undefined;
    let mismatch = false;
    const filtered = () => {
      const needle = query.getValue().toLowerCase();
      return rows.filter(row => `${row.id} ${row.title}`.toLowerCase().includes(needle));
    };
    const cancel = () => done(undefined);
    signal?.addEventListener('abort', cancel, { once: true });

    return {
      focused: false,
      dispose() { signal?.removeEventListener('abort', cancel); },
      invalidate() {},
      handleInput(data: string) {
        const key = (name: Parameters<typeof matchesKey>[1]) => matchesKey(data, name);
        const enter = key('enter') || data === '\n';
        if (key('escape') || key('ctrl+c')) { cancel(); return; }
        if (review) {
          if (key('ctrl+b')) {
            review = undefined;
            phrase.setValue('');
            mismatch = false;
          } else if (key('up') || key('pageUp')) {
            scroll = Math.max(0, scroll - (key('up') ? 1 : 5));
          } else if (key('down') || key('pageDown')) {
            scroll = Math.min(maxScroll, scroll + (key('down') ? 1 : 5));
          } else if (enter) {
            const typedPhrase = phrase.getValue();
            if (typedPhrase === review.phrase) {
              done({ selectedIds: review.selectedIds, typedPhrase });
              return;
            }
            mismatch = true;
          } else {
            phrase.handleInput(data);
            mismatch = false;
          }
        } else if (key('tab')) {
          searching = !searching;
        } else if (searching && !enter) {
          query.handleInput(data);
          cursor = 0;
        } else if (searching) {
          searching = false;
        } else {
          const visible = filtered();
          if (key('up')) cursor = Math.max(0, cursor - 1);
          if (key('down')) cursor = Math.min(Math.max(0, visible.length - 1), cursor + 1);
          if (key('space') && visible[cursor]) {
            const { id } = visible[cursor];
            if (!selected.delete(id)) selected.add(id);
            selectionError = '';
          }
          if (enter && selected.size > 0) {
            const selectedIds = rows.filter(row => selected.has(row.id)).map(row => row.id);
            try {
              const plan = describePlan(selectedIds);
              review = { ...plan, selectedIds, rows: plan.rows.map(row => ({ ...row, title: plain(row.title) })) };
              selectionError = '';
              scroll = 0;
            } catch (error) {
              selectionError = error && typeof error === 'object' && 'code' in error && error.code === 'TRASH_DEPENDENCY_MISSING'
                && 'message' in error && typeof error.message === 'string' ? error.message : 'Cannot review this selection.';
            }
          }
        }
        tui.requestRender();
      },
      render(width: number): string[] {
        const wrap = (text: string) => wrapTextWithAnsi(text, width);
        const window = Math.max(1, Math.min(8, (tui.terminal.rows || 20) - 10));
        if (review) {
          const lines = review.rows.flatMap(row => wrap(`${row.id} · ${row.title} · ${row.spaceKey} · parent ${row.parentId ?? '(root)'}`));
          maxScroll = Math.max(0, lines.length - window);
          scroll = Math.min(scroll, maxScroll);
          phrase.focused = this.focused;
          return [
            ...wrap(`Review ${review.rows.length} pages · children first · lines ${scroll + 1}–${Math.min(lines.length, scroll + window)}/${lines.length}`),
            ...lines.slice(scroll, scroll + window),
            ...wrap(`Type exactly: ${review.phrase}`),
            ...(width > 2 ? phrase.render(width) : []),
            ...wrap(mismatch ? 'Phrase did not match. Try again or cancel.' : '↑↓ Scroll · Ctrl+B Back · Esc Cancel'),
          ];
        }
        const visible = filtered();
        const start = Math.max(0, cursor - window + 1);
        const hidden = selected.size - visible.filter(row => selected.has(row.id)).length;
        query.focused = this.focused && searching;
        return [
          ...wrap(`Select pages to trash · ${selected.size} selected · ${hidden} hidden`),
          ...(rows[0]?.dataCenterVersion ? wrap(`Data Center ${rows[0].dataCenterVersion} · profile pin`) : []),
          ...(width > 2 ? query.render(width) : []),
          ...visible.slice(start, start + window).map((row, i) => truncateToWidth(
            `${start + i === cursor ? '>' : ' '} [${selected.has(row.id) ? 'x' : ' '}] ${row.id}${row.parentId && candidateIds.has(row.parentId) ? ` (under ${row.parentId})` : ''} ${row.title}`, width,
          )),
          ...(selectionError ? wrap(selectionError) : []),
          ...wrap(searching ? 'Search title or ID · Tab/Enter: return to list · Esc Cancel' : '↑↓ Move · Space Toggle · Tab Search · Enter Review · Esc Cancel'),
        ];
      },
    };
  }, { blocked: { kind: 'permission', message: 'Review Confluence batch trash' } });
}
