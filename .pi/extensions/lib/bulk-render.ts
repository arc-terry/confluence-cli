import { stripVTControlCharacters } from 'node:util';
import { truncateToWidth, wrapTextWithAnsi, type Component } from '@earendil-works/pi-tui';

/** Remote labels are plain, untrusted text, never terminal instructions. */
export const safeBulkText = (value: unknown): string => stripVTControlCharacters(String(value ?? ''))
  .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');

type Row = { pageId: string; number?: number; status: string; [key: string]: unknown };
type Result = { operation: string; rows: Row[]; complete: boolean; noWriteStarted?: boolean;
  stopCode?: string; recovery?: string; [key: string]: unknown };
const positive = new Set(['TRASHED', 'CREATED', 'DELETED']);
const counts = (result: Result) => [...new Set(result.rows.map(row => row.status))]
  .map(status => `${result.rows.filter(row => row.status === status).length} ${safeBulkText(status)}`).join(' | ');
const rowLabel = (row: Row) => `${safeBulkText(row.pageId)}${row.number === undefined ? '' : ` v${row.number}`}`;
const evidence = (row: Row) => Object.entries(row).filter(([key]) => !['pageId', 'number', 'status'].includes(key))
  .map(([key, value]) => `${key}=${safeBulkText(typeof value === 'object' ? JSON.stringify(value) : value)}`).join(' | ');

/** Complete model/history fallback is constructed before, and independently of, custom rendering. */
export function bulkToolResult(result: Result) {
  const lines = [
    `${safeBulkText(result.operation)} ${result.complete ? 'COMPLETE' : 'STOPPED'} | ${safeBulkText(result.stopCode)}`,
    counts(result),
    'UNTRUSTED labels; exact IDs and evidence govern recovery.',
    result.noWriteStarted ? 'No write started.' : 'Writes may have reached the server. No rollback or blind replay.',
    ...Object.entries(result).filter(([key]) => !['rows', 'progress'].includes(key))
      .map(([key, value]) => `${key}: ${safeBulkText(typeof value === 'object' ? JSON.stringify(value) : value)}`),
    ...result.rows.flatMap(row => [`${rowLabel(row)} ${safeBulkText(row.status)}`, evidence(row)]),
    safeBulkText(result.recovery),
  ];
  return { content: [{ type: 'text' as const, text: lines.join('\n') }], details: result, isError: !result.complete };
}

export type BulkProgressDetails = {
  operation: string;
  currentItemId?: string; // Controller-owned approved row ID, never a worker-supplied label.
  progress: { phase: string; index?: number; count: number; total: number; attempt?: number; elapsedMs: number; final?: boolean };
};
type RenderContext = { keyText?: (id: string) => string; keyHint?: (id: string, description: string) => string };
/** Uses Pi's default tool Box/outputPad. No frame, padding, focus or transcript key handler. */
export function renderBulkResult(toolResult: { details?: Result | BulkProgressDetails; content?: { type: string; text?: string }[] },
  options: { expanded?: boolean; isPartial?: boolean }, _theme: unknown, context: RenderContext = {}): Component {
  const paint = {
    render(width: number): string[] {
      const details = toolResult.details;
      const fallback = () => plainFallback(width);
      if (options.isPartial) {
        const partial = details as BulkProgressDetails | undefined;
        const p = partial?.progress;
        if (!p || typeof p.phase !== 'string' || !Number.isSafeInteger(p.count) || !Number.isSafeInteger(p.total)) return fallback();
        const stop = context.keyText?.('app.interrupt');
        return [
          `${safeBulkText(partial!.operation)} RUNNING (progress only)`,
          'UNTRUSTED labels; progress is not evidence.',
          `${safeBulkText(p.phase)} | position ${p.count}/${p.total}`,
          ...(partial!.currentItemId ? [`Item ${safeBulkText(partial!.currentItemId)}`] : []),
          `check ${p.attempt ?? '-'} | ${p.elapsedMs}ms`,
          stop ? `${safeBulkText(stop)} Stop (not undo)` : 'Use Pi Stop to cancel (not undo)',
        ].flatMap(line => wrapTextWithAnsi(line, width)).slice(0, 9);
      }
      const result = details as Result | undefined;
      if (!result?.rows) return fallback();
      if (options.expanded) return bulkToolResult(result).content[0].text.split('\n').flatMap(line => wrapTextWithAnsi(line, width));
      const problem = result.rows.find(row => !positive.has(row.status)
        || (row.status === 'DELETED' && row.verification !== 'verified_absent'));
      const unverifiedAck = problem?.status === 'DELETED' && problem.verification !== 'verified_absent';
      const lines = [
        `${safeBulkText(result.operation)} ${result.complete ? 'COMPLETE' : 'STOPPED'}`,
        counts(result),
        ...(problem ? [`${rowLabel(problem)} ${safeBulkText(problem.status)}`,
          `${unverifiedAck ? 'acknowledged; absence unverified | ' : ''}${safeBulkText(problem.reason || result.stopCode)}`] : []),
        'UNTRUSTED labels.',
      ];
      lines.push(result.noWriteStarted ? 'No write started.' : 'No blind replay; reconcile exact IDs.');
      lines.push(safeBulkText(context.keyHint?.('app.tools.expand', 'Full ledger') || 'Expand tool output for full ledger'));
      // Counts never merge UNKNOWN with NOT ATTEMPTED. Keep wrapping bounded too.
      return lines.flatMap(line => wrapTextWithAnsi(line, width)).slice(0, 9)
        .map(line => truncateToWidth(line, width));
    },
  };
  function plainFallback(width: number): string[] {
    return ['UNTRUSTED labels.', ...(toolResult.content ?? []).flatMap(part => (part.text ?? '').split(/\r?\n/))]
      .flatMap(line => wrapTextWithAnsi(safeBulkText(line), width));
  }
  return {
    invalidate() {},
    render(width: number): string[] {
      // Pi catches slot-factory exceptions, but lazy Component.render runs outside that guard.
      try { return paint.render(width); }
      catch { return plainFallback(width); }
    },
  };
}
