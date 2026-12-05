# Confluence Batch Trash Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a human choose and confirm exact Confluence page targets in one Pi dialog, then see a per-ID outcome.

**Architecture:** Repair the shared confirmation boundary first. Put a narrow Data Center trash adapter behind the existing CLI runner. Add a read-only candidate preview and a TUI checklist/review flow whose approved subset is revalidated before sequential execution.

**Tech Stack:** Node.js/CommonJS, Pi TypeScript extension and host TUI, Commander, Jest, mocked HTTP.

**Spec:** [Confluence batch trash design](../specs/2026-12-01-confluence-batch-trash-design.md).

## Global Constraints

- Work in `confluence-cli`, not `SD2-AI`; use mocks/tests only. No live calls, writes, or retries against Confluence.
- 1–20 unique canonical numeric page IDs; single allowed space; current leaves only; candidates start unchecked; no Select All; every selected target is visible in review.
- Five-minute, one-use preview handle; exact human-entered phrase; interactive TUI only; no bypass, permanent deletion, implicit descendants, or retry after ambiguous dispatch.
- No new runtime dependencies. Keep ordinary CLI delete and existing copy/purge plans unchanged apart from the shared confirmation fix.

## Review Focus

- Pi RPC reports `hasUI: true`: deny before any write prompt (Task 1).
- Narrow terminals and filtered-out selections: visibly report hidden selection count and show all chosen targets in review (Task 3).
- Empty, malformed, or paginated child lookups must not be mistaken for a verified leaf (Task 2).
- Changed host, space, parent, title, version, or children while the modal is open must not dispatch a stale plan (Task 4).
- A timeout or malformed response after dispatch is not a confirmed failure; report uncertainty and never dispatch the rest of the batch (Task 4).

---

### Task 1: Make protected confirmations visible and non-overlapping

**Files:** `lib/pi/write-authorization.js`, `.pi/extensions/confluence-cli.ts`, `tests/pi-write-authorization.test.js`, `tests/pi-extension-tools.test.js`.

**Interface:** Export `withConfirmation(ctx, action)` from `write-authorization.js`; `confirmWrite({ctx, signal, title, message, phrase})` uses it. Share a lock for the Pi UI across Confluence dialogs, fail fast with `CONFIRMATION_BUSY`, and release it on all exits. Reject `ctx.mode !== 'tui'` or missing UI as `NO_UI`.

- [ ] Add tests: typed phrase is on the visible title line (mock does not read placeholder); concurrent ordinary and destructive prompts only open one dialog; rejection/cancellation releases the lock; `mode: 'rpc', hasUI: true` produces zero mutations. Retain exact-match and canonical-target tests and use `mode: 'tui'` in existing mock contexts.
- [ ] Run `npm test -- --runInBand tests/pi-write-authorization.test.js tests/pi-extension-tools.test.js`; verify the new tests fail for the missing behavior.
- [ ] Implement the guard and visible text (`Type exactly: <phrase>` above an empty input). Treat `CONFIRMATION_BUSY` as a no-mutation result, not as approval. Do not alter existing argv or preflight rules.
- [ ] Re-run the targeted tests and the local Pi-render characterization at narrow width; commit the isolated fix if working on an implementation branch.

### Task 2: Add a narrow Data Center adapter for verified trash

**Files:** new `bin/commands/trash-pages.js` and `lib/pi/trash-target.js`; wire `bin/confluence.js` and `lib/pi/operation-policy.js`; add `tests/pi-trash-target.test.js` and update CLI/policy fixtures.

**Interface:** Hidden JSON commands `trash-page-inspect <id>` and `trash-page-execute <id> --expected <64-hex-fingerprint>`; no public generic API surface. `inspectTrashTarget(client, id)` returns `{id,title,spaceKey,parentId,version,instance}` for a current leaf only. `parentId: null` denotes an explicit root. `instance` is a credential-free identifier derived from the effective API base URL. Compare `stableFingerprint(target)` immediately before dispatching the mutation.

- [ ] Add mocked HTTP tests: exact ID, `type: 'page'`, current status, canonical space, version and parent; a non-empty, missing, malformed, or paginated child result refuses the target. Refuse a moved/stale page or unsupported API. Verify exactly one DELETE with `status=current`, no purge or API fallback, and no retry or redirect for the mutation. Test a server rejection and an ambiguous transport error as distinct outcomes.
- [ ] Run `npm test -- --runInBand tests/pi-trash-target.test.js tests/pi-operation-policy.test.js tests/pi-cli-argv-compat.test.js`; verify new cases fail.
- [ ] Implement using the documented Data Center [content](https://developer.atlassian.com/server/confluence/rest/v920/api-group-content-resource/) API: explicit `GET /content/{id}?status=current&expand=space,version,ancestors`; verify `GET /content/{id}/child/page?limit=1` is positively empty with no next page; only then permit `DELETE /content/{id}?status=current`. Use the configured instance and existing write-auth/profile pipeline. Refuse Cloud/v2, unknown or incomplete target semantics; never substitute the current generic delete path. Scope any retry/redirect opt-out to this DELETE only. Return structured `{id,status:'trashed'|'failed'|'unknown'}`; only a documented success or clearly non-applied rejection is definitive. Do not require the server child check to be atomic; document this limit.
- [ ] Re-run the targeted tests; commit the independently tested adapter if working on an implementation branch.

### Task 3: Build the human picker and review

**Files:** new `.pi/extensions/lib/trash-picker.ts` and `tests/pi-trash-picker.test.js`.

**Interface:** `showTrashPicker(ctx, candidates, {signal, describePlan})` resolves to `{selectedIds, typedPhrase}` or `undefined` on cancel. `describePlan(selectedIds)` returns the selected rows in execution order and their exact phrase. Only the real keyboard-driven TUI component can provide a non-cancelled response in production.

- [ ] Write tests for keyboard navigation and rendering: no preselection or Select All; filter by title/ID, preserve selections and count hidden rows; Enter on an empty selection does not proceed; review shows every selected ID and current plan phrase; Back clears the input and rebuilds the review from changed picks; mismatched phrases/cancellation do not return approval; narrow rendering remains usable.
- [ ] Run `npm test -- --runInBand tests/pi-trash-picker.test.js`; verify red first.
- [ ] Implement one `ctx.ui.custom()` checklist/review component with Pi’s host-provided input and layout primitives. Keep filter and confirmation inputs separate. Search mode accepts text; selection mode uses Space to toggle; review keeps the phrase visible while scrolling. Escape/abort cancels and disposes the component. Escape terminal controls in remote text. Keep selection and reviewed IDs bound to original candidate order, not filter order.
- [ ] Re-run the picker suite and a local render/keyboard smoke with mocked rows only; commit if working on an implementation branch.

### Task 4: Connect preview and execute, report partial completion

**Files:** `.pi/extensions/confluence-cli.ts`, new `lib/pi/batch-trash.js`, `lib/pi/operation-policy.js`, `README.md`, `tests/pi-extension-tools.test.js` and affected registration/smoke fixtures.

**Interfaces:** `confluence_trash_pages_preview({pageIds})` returns `{previewId,candidates,expiresInMs}` but never writes. `confluence_trash_pages({previewId})` accepts only the ID. Reuse the one-use preview store, with an explicit expiry copied into the record for the post-dialog check. A successful review binds `TRASH <count> PAGES IN <space> <short-code>` to the SHA-256 fingerprint of the full ordered, canonical selected snapshot; check exact text and selected subset at the write boundary. Final details include `results: [{id,status}]` in execution order for all selected IDs.

- [ ] Add extension tests: preview is read-only and rejects duplicate/out-of-scope candidates; `previewId` cannot authorize execution without real confirmation; a candidate not selected is never written; attempts to supply IDs to execute are rejected; changed target/server or expired preview while open prevents dispatch; concurrent protected UI refuses the batch or the other write. A mocked success followed by an ambiguous timeout and remaining ID yields `trashed/unknown/not attempted` and exactly two attempted mutations, with no retry. Add definitive failure, abort-before-dispatch, and malformed success-response cases.
- [ ] Run `npm test -- --runInBand tests/pi-extension-tools.test.js tests/pi-operation-policy.test.js tests/pi-package-manifest.test.js`; verify red first.
- [ ] Register under the existing write opt-in; use Task 1’s shared confirmation guard before opening Task 3’s picker. After exact approval, refresh the complete selected snapshot and recheck time and policy before initial dispatch. For each item, use Task 2’s guarded command immediately before DELETE. Await each call; publish progress and stop at the first failure/ambiguity/cancellation. Fail closed on unknown results, keep the remaining rows visible, and do not expose raw server output or secrets. Document commands, scope, and recovery guidance.
- [ ] Run `npm test -- --runInBand`, `npm run lint`, and `git diff --check`; do a local UI smoke with fake responses only. Review the authorization boundary and the result ledger independently before offering integration.
