const { inspectTrashTarget, executeTrashTarget, readTrashStatus, trashInspectDiagnostic, trashTargetFingerprint } = require('../../lib/pi/trash-target');
const { emitJsonError } = require('../../lib/output');

module.exports = function registerTrashCommands(program, { withClient }) {
  program.command('trash-page-inspect <id>', { hidden: true })
    .action(withClient('trash_page_inspect', async ({ client, config, emitJson, wantsJson }, id) => {
      try {
        const target = await inspectTrashTarget(client, id, config.batchTrashDataCenter);
        emitJson({ ...target, expected: trashTargetFingerprint(target), dataCenterVersion: config.batchTrashDataCenter?.version });
      } catch (error) {
        const diagnostic = trashInspectDiagnostic(error?.code, error?.status)
          ?? { code: 'TRASH_INSPECT_FAILED', message: 'could not verify a current Data Center page' };
        if (!wantsJson()) throw new Error(diagnostic.message, { cause: error });
        emitJsonError(null, { ...diagnostic, details: null });
        process.exitCode = 1;
      }
    }));
  program.command('trash-page-execute <id>', { hidden: true })
    .requiredOption('--expected <fingerprint>')
    .action(withClient('trash_page_execute', async ({ client, config, wantsJson, emitJson }, id, { expected }) => {
      if (!wantsJson()) throw new Error('Use the protected Pi batch trash workflow.');
      emitJson(await executeTrashTarget(client, id, expected, config.batchTrashDataCenter));
    }, { writable: true }));
  program.command('trash-page-status <id>', { hidden: true })
    .requiredOption('--instance <fingerprint>')
    .requiredOption('--base <fingerprint>')
    .requiredOption('--space <key>')
    .action(withClient('trash_page_status', async ({ client, config, emitJson }, id, { instance, base, space }) => {
      emitJson(await readTrashStatus(client, { id, instance, apiBase: base, spaceKey: space }, config.batchTrashDataCenter));
    }));
};
