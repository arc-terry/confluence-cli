// Test-only stock Pi extension: the entire model stream is scripted in memory.
// The held read uses the real registered tool with an inert command runner.
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type } from 'typebox';
import { createConfluenceExtension } from '../../.pi/extensions/confluence-cli.ts';

export default async function (pi) {
  const scenario = process.env.PI_PERMISSION_BUSY_CASE;
  if (scenario !== 'tool' && scenario !== 'review') throw new Error('Invalid synthetic busy scenario');
  const audit = entry => appendFileSync(process.env.PI_PERMISSION_BUSY_AUDIT!, JSON.stringify(entry) + '\n');
  const { createAssistantMessageEventStream } = await import(pathToFileURL(
    resolve(process.env.PI_PERMISSION_PI_DIR!, '../pi-ai/dist/index.js'),
  ).href);
  let calls = 0;
  pi.registerProvider('permission-fixture', {
    api: 'permission-fixture-scripted', baseUrl: 'https://model.example.invalid', apiKey: 'inert-fixture-only',
    models: [{ id: 'scripted', name: 'Scripted fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16000, maxTokens: 1000 }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const runTool = calls++ === 0;
      const part = runTool ? { type: 'toolCall', id: 'fixture-tool-call',
        name: scenario === 'tool' ? 'confluence_read' : 'permission_fixture_review',
        arguments: scenario === 'tool' ? { pageId: '123' } : {} }
        : { type: 'text', text: 'Synthetic run finished.' };
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [], timestamp: Date.now(), stopReason: runTool ? 'toolUse' : 'stop',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: 'start', partial: { ...message } });
      const completed = { ...message, content: [part] };
      if (runTool) {
        stream.push({ type: 'toolcall_start', contentIndex: 0, partial: completed });
        stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: part, partial: completed });
      } else {
        stream.push({ type: 'text_start', contentIndex: 0, partial: completed });
        stream.push({ type: 'text_end', contentIndex: 0, content: part.text, partial: completed });
      }
      stream.push({ type: 'done', reason: completed.stopReason, message: completed });
      stream.end();
      return stream;
    },
  });
  createConfluenceExtension({
    async runCommand({ args, signal, mutation }) {
      if (scenario !== 'tool' || mutation || !signal || signal.aborted) throw new Error('Unexpected synthetic command');
      await new Promise<void>(done => {
        signal.addEventListener('abort', () => { audit({ event: 'tool-aborted' }); done(); }, { once: true });
        audit({ event: 'held', args });
      });
      return { stdout: 'inert read', stderr: '', truncated: false };
    },
  })({
    ...pi,
    registerCommand(name, definition) {
      pi.registerCommand(name, { ...definition, async handler(args, ctx) {
        audit({ event: 'command', args, idle: ctx.isIdle() });
        let notice;
        await definition.handler(args, { ...ctx, ui: { ...ctx.ui, notify(text, level) {
          notice = text;
          ctx.ui.notify(text, level);
        } } });
        audit({ event: 'command-done', args, notice });
      } });
    },
  });
  pi.registerTool({
    name: 'permission_fixture_review', label: 'Synthetic approval', description: 'Synthetic approval fixture only',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id, _params, signal, _update, ctx) {
      const review = ctx.ui.confirm('SYNTHETIC_APPROVAL_HELD', 'No external action. Escape to decline this fixture.', { signal });
      audit({ event: 'held', idle: ctx.isIdle() });
      audit({ event: 'review-closed', accepted: await review });
      return { content: [{ type: 'text', text: 'Synthetic review closed.' }] };
    },
  });
  pi.on('agent_settled', (event, ctx) => audit({ event: 'settled', idle: ctx.isIdle(), aborted: event.aborted }));
  pi.on('session_start', (_event, ctx) => {
    pi.setActiveTools([scenario === 'tool' ? 'confluence_read' : 'permission_fixture_review']);
    ctx.ui.notify('PERMISSION_BUSY_READY', 'info');
  });
}
