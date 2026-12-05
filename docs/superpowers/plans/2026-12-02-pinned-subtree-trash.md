# Pinned Data Center and Explicit Subtree Trash Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Support protected trash on the verified SD2AI API without `/server-information`, and permit human-selected parent/descendant batches without implicit targets.

**Architecture:** Add a profile-scoped Data Center attestation while leaving the unpinned inspector path alone. Separate canonical target metadata from its child-list snapshot, then build the ordered approved plan from the explicit IDs the human selects.

**Tech Stack:** Node.js/CommonJS, Pi TypeScript and TUI, Commander, Jest, mocked HTTP.

**Spec:** [Pinned Data Center and explicit subtree trash design](../specs/2026-12-02-pinned-subtree-trash-design.md).

## Global Constraints

- Change only `confluence-cli`; no SD2-AI profile edits, reloads, live previews, or live mutations. Use mocked HTTP and local TUI tests.
- Keep 20 explicit IDs maximum, exact instance and one allowed space, five-minute one-use preview, typed interactive human confirmation, current-page trash only, no purge/fallback, and stop on any failure or uncertainty.
- Unpinned profiles retain server-information validation. A valid pin never uses it; an invalid pin does not trigger fallback. Prospective parents still must be leaves immediately before their individual DELETE.

## Review Focus

- Pin/profile settings point to a different host, HTTP, v2, or an unverified version: refuse without fallback (Task 1).
- Partial/paginated child response, duplicate IDs, conflicting parent metadata, or a cycle: no review or mutation (Task 2).
- Selected parent with an omitted or unchecked descendant: clearly name the blocking child; do not select it (Task 2).
- A new child or metadata change after confirmation: stop before writing that target (Task 2).
- Child timeout: report `unknown`, mark ancestors `not attempted`, do not retry (Task 2).

### Task 1: Skip server information for a verified profile

**Files:** `lib/config.js`, `bin/commands/trash-pages.js`, `lib/pi/trash-target.js`, `README.md`, `tests/config.test.js`, `tests/pi-trash-target.test.js`, `tests/pi-cli-argv-compat.test.js`.

**Interfaces:** File-backed `getConfig` passes `batchTrashDataCenter` from the selected profile only. Hidden inspect/execute commands pass it to `inspectTrashTarget(client, id, pin?)` and `executeTrashTarget(client, id, expected, pin?)`. Initial pin version is `7.13.8`; the exact effective HTTPS API base must match the pin. Include the pin in the instance fingerprint.

- [ ] Add mocked tests: matching pin reaches page/child inspection and never requests `/server-information`; wrong origin/path, HTTP, forced Cloud/v2, and invalid version fail before server requests; no pin still uses existing server information. Test that only the selected saved profile supplies the pin and that the real hidden CLI route passes it through.
- [ ] Run `./node_modules/.bin/jest --runInBand tests/config.test.js tests/pi-trash-target.test.js tests/pi-cli-argv-compat.test.js`; watch the new tests fail.
- [ ] Implement profile plumbing and strict pin validation; keep the existing dynamic branch unchanged. Update README with an example pin, attestation requirements, and the need to start a fresh Pi process after updating the helper.
- [ ] Re-run the focused suite; commit the verified compatibility change on the feature branch.

### Task 2: Require complete selection and trash leaves first

**Files:** `lib/pi/trash-target.js`, `lib/pi/batch-trash.js`, `.pi/extensions/confluence-cli.ts`, `.pi/extensions/lib/trash-picker.ts`, `README.md`, `tests/pi-cli-argv-compat.test.js`, `tests/pi-trash-target.test.js`, `tests/pi-extension-tools.test.js`, `tests/pi-trash-picker.test.js`; add `tests/pi-batch-trash.test.js` if needed for the graph cases.

**Interfaces:** Hidden inspect returns canonical target metadata, a sorted `childIds: string[]` snapshot, and `expected` as the fingerprint of *metadata only*. `describeTrashPlan(candidates, ids)` returns `{ rows, fingerprint, phrase }` in deterministic children-first order; an incomplete selection returns a typed failure with parent/child IDs for inline display. The picker returns the human's selected IDs, not the derived review order. Hidden execute accepts the same existing ID and `expected`, re-inspects, verifies metadata, and requires `childIds.length === 0` immediately before the one guarded DELETE.

- [ ] Add mocked tests: positive complete child listing; missing/invalid pagination, duplicate/cyclic/contradictory hierarchy; omitted or unselected child blocks review; multi-level selection executes descendants before ancestors on every branch; newly attached child or modified parent refuses its DELETE; child timeout leaves parents `not attempted`; unrelated candidates never dispatch. Keep existing leaf-only selections working. Verify the actual narrow picker renders the blocker and resets approval input when going back.
- [ ] Run `./node_modules/.bin/jest --runInBand tests/pi-{trash-target,batch-trash,trash-picker,extension-tools,cli-argv-compat}.test.js` (omit a standalone batch test path if graph tests live in the extension suite); watch the new tests fail.
- [ ] Inspect a bounded `/child/page` collection of at most 20 items and reject any indicated continuation rather than accepting a partial list. Validate relationships in the selected graph and use postorder traversal to generate the plan; preserve input order for unrelated siblings. Hash ordered metadata plus the child snapshot for human approval; compare the entire selected plan again before dispatching the first write. Do not bind per-write metadata to the planned child snapshot, because approved children are supposed to disappear first. Keep the per-write empty-child check, one-request mutation, and current result/uncertainty behavior.
- [ ] Re-run targeted tests; run `./node_modules/.bin/jest --runInBand`, `./node_modules/.bin/eslint .`, `git diff --check`, and the local narrow-terminal TUI smoke. Get a fresh read-only review of the approval, tree, and trash boundaries before offering integration.
