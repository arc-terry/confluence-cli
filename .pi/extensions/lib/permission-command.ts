import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type PermissionView = Readonly<{
  generation: number;
  status: 'loaded' | 'denied' | 'pending';
  profileName?: string;
  grants: Readonly<Record<string, readonly string[]>>;
  code?: string;
}>;

type PermissionRuntime = Readonly<{
  list(): PermissionView;
  reload(): PermissionView | Promise<PermissionView>;
}>;

const USAGE = 'Usage: /confluence-permissions list|reload';
const CODES = new Set(['CONFIG_UNAVAILABLE', 'INVALID_CONFIG', 'INVALID_POLICY', 'PROFILE_REQUIRED', 'READ_ONLY']);
const GUIDANCE = [
  'Available here: inline page creation and storage updates, top-level footer comments with inline storage, and replacement of existing page properties. Bulk and other ordinary writes are unavailable.',
  'bulk.purge_versions: unsupported in production, even if saved.',
  'Saved changes require reload. Stop, then reload.',
  'Reload retires prior approvals; it cannot undo work already dispatched.',
  'Eligibility only: tool availability, human approval and Confluence ACLs still apply.',
].join('\n');

function render(view: PermissionView, reloaded: boolean): string {
  const generation = Number.isSafeInteger(view.generation) && view.generation > 0 ? view.generation : 'unavailable';
  const loaded = view.status === 'loaded';
  const pending = view.status === 'pending';
  const lines = [`Generation: ${generation}`, `Status: ${loaded ? 'loaded' : `${pending ? 'pending' : 'denied'} (protected work blocked)`}`];
  if (typeof view.profileName === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(view.profileName)) {
    lines.push(`Profile: ${view.profileName}`);
  }
  if (reloaded && !pending) lines.push('Previous generations are retired.');
  if (pending) {
    lines.push('Reload has not completed; waiting for old workers to exit.', 'Effective grants: none.');
  } else if (!loaded) {
    lines.push(`Reason: ${CODES.has(view.code ?? '') ? view.code : 'CONFIG_UNAVAILABLE'}`, 'Effective grants: none.');
  } else {
    // Task 1 supplies safe frozen views. Bound/sanitize presentation without
    // importing the resolver/runtime or duplicating policy authorization logic.
    lines.push('Effective grants (unsupported purge excluded):');
    const entries = Object.entries(view.grants).slice(0, 256);
    if (entries.length === 0) lines.push('None.');
    let size = lines.join('\n').length;
    for (let i = 0; i < entries.length; i++) {
      const [space, actions] = entries[i];
      if (!/^[A-Za-z0-9_~.@-]{1,64}$/.test(space)) continue;
      const effective = actions.slice(0, 15).filter(action =>
        typeof action === 'string' && action.length <= 32 && /^[a-z_]+\.[a-z_]+$/.test(action)
        && action !== 'bulk.purge_versions');
      const line = `${space}: ${effective.join(', ') || 'none'}`;
      // Reserve room for an explicit omission count and all safety guidance.
      if (size + line.length + 1 > 7000) {
        lines.push(`... ${entries.length - i} spaces omitted (display limit).`);
        break;
      }
      lines.push(line);
      size += line.length + 1;
    }
  }
  return [...lines, GUIDANCE].join('\n');
}

// The ordinary gate and this command share the caller-owned session runtime.
// The command itself does not resolve configuration or call a model.
export function registerPermissionCommand(pi: ExtensionAPI, runtime: PermissionRuntime): void {
  pi.registerCommand('confluence-permissions', {
    description: `${USAGE} — inspect loaded permissions or explicitly reload saved policy (TUI only)`,
    handler: async (args, ctx) => {
      // RPC has hasUI=true too; both checks are required before touching runtime.
      if (ctx.mode !== 'tui' || ctx.hasUI !== true) return;
      if (args !== 'list' && args !== 'reload') {
        ctx.ui.notify(USAGE, 'warning');
        return;
      }
      const view = args === 'list' ? runtime.list() : await runtime.reload();
      ctx.ui.notify(render(view, args === 'reload'), view.status === 'loaded' ? 'info' : 'warning');
    },
  });
}
