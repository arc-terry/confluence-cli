# Pi Permission Policy Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add one testable rules module for assigning exact ordinary and bulk Pi actions to each space in a saved profile.

**Architecture:** Validate just the decoded `piPermissions` map and derive a canonical, immutable snapshot; evaluate exact action eligibility across all verified endpoint spaces. The module does not load files, interpret environment grants, or issue execution authority. Keep `lib/pi/` separate from `.pi/extensions/lib/`.

**Tech Stack:** Node ≥20, existing CommonJS and Jest; no new dependency.

**Spec:** [Saved-profile permissions for Confluence in Pi](../specs/2026-12-05-pi-profile-permissions-design.md), limited here to the exact per-space action map and the production purge denial. Runtime wiring is outside this foundation milestone.

## Global Constraints

- Base `feat/pi-bulk-action` at `f8e2d4b`; single writer in the existing feature checkout. No commits, publishing, config changes, live calls, or installs.
- Missing map grants nothing. A supplied malformed map invalidates the entire policy with a safe `INVALID_POLICY` code; never retain a partial grant. No wildcard, case folding, coercion, role or inheritance. Compare exact canonical space keys supplied later by verified routing.
- Closed action list: `page.create`, `folder.create`, `page.update`, `page.move`, `page.delete`, `comment.create`, `comment.delete`, `property.set`, `property.delete`, `attachment.upload`, `attachment.delete`, `version.delete`, `bulk.copy_tree`, `bulk.trash`, `bulk.purge_versions`. Purge is recognized for policy display but never eligible until a separately reviewed implementation changes that restriction; no override flag.
- Ordinary reads, standalone CLI, public tool registration and existing Tasks 1–8 behavior remain unchanged. No network or credential data in the module or tests.

## Review Focus

- Invalid entry next to a valid one must fail the full policy.
- Case-colliding configured keys must not create ambiguous grants; lookup remains case-sensitive.
- Detached immutable policy cannot expand after the input object or array changes.
- Copy with two endpoints must match both; no endpoints is not a grant.
- Config that lists purge must not make it eligible; ordinary deletes and bulk trash confer no rights on one another.

### Task 1: Implement pure profile assignment rules

**Create:** `lib/pi/permission-policy.js`, `tests/pi-permission-policy.test.js`.

**Interfaces:** `normalizePiPermissions(raw)` returns a detached recursively frozen plain object mapping exact space keys to sorted arrays of action strings (sort keys too). `isPiActionAllowed(policy, action, spaceKeys)` returns a boolean; it consumes the validated snapshot, a trusted action name, and a nonempty array of at most 256 verified endpoint keys. Check the limit before inspecting array entries. Use own-key lookup. Unknown action, unavailable purge, missing scope, or invalid endpoint key returns false. `bulk.copy_tree` requires a grant at every supplied endpoint; no cross-space copy feature is introduced by the evaluator.

- [x] Add tests before production code: `normalizePiPermissions(undefined)` and `{}` grant nothing; `{ENG:['page.update'],SANDBOX:['bulk.trash']}` keeps the two action/space pairs distinct; `eng`, `OPS`, empty endpoints and unknown actions deny. Both `ENG` and `SANDBOX` must grant a requested two-endpoint action. `bulk.purge_versions` normalizes but always denies. Assert canonical order and unchanged frozen snapshot after mutating caller data.
- [x] Add invalid-map table: `null`, wildcard/invalid space key, unknown action beside valid grants, duplicate action, case-colliding space keys, malformed or sparse action array, rejected accessor without evaluation, and size limit. Use keys matching `^[A-Za-z0-9_~.@-]{1,64}$`, no case-insensitive duplicates, at most 256 entries, plain/null-prototype records with enumerable data fields, plain dense arrays bounded by the action count (check length before inspecting entries). Empty grant lists are valid and grant nothing. Invalid input must throw only a fixed diagnostic/code that does not echo data. Duplicate keys in raw JSON must be caught by a later config reader; decoded objects cannot detect them.
- [x] Run `JITI_FS_CACHE=false ./node_modules/.bin/jest --runInBand --no-cache tests/pi-permission-policy.test.js`; observe missing module/behavior RED before creating production code.
- [x] Implement the smallest isolated CommonJS module with the above exports and no imports of config, environment, UI or API. Retain copied/frozen normalized output; do not change older environment-authorization helpers in this task.
- [x] Rerun focused tests plus `tests/pi-write-authorization.test.js` and `tests/pi-bulk-contract.test.js` with networking denied; run targeted ESLint and tracked/new-file whitespace checks. No staging or commit. Report exact RED/GREEN evidence for fresh review.

**Task 1 outcome:** implemented and independently re-reviewed. The evaluator rejects oversized action/endpoint arrays before enumerating entries; 256 endpoint keys are allowed, 257 are denied. Parent verification: 119 focused tests with network denied and targeted ESLint. No config or production tool wiring. The future loader owns raw JSON size limits and duplicate-key rejection.

## Follow-on gates (not delegated in Task 1)

1. Plan the coherent saved-profile loader, immutable runtime generation, and deny-only override. A supported reload retires old authorizations; invalid reload denies protected operations. Identity must be checked in the process holding the actual Confluence client; never add grants through env or model input.
2. Design and test the trusted `list`/`reload` integration and denial messages. List reflects the loaded policy. No watcher, hidden on-save activation, or command execution from model output.
3. Integrate the exact same action rules with ordinary confirmation/dispatch and then unified bulk preview/recheck/per-item permits. Check both copy endpoints before body/traversal. Keep approved rows, first-dispatch expiry, no retries and current production purge-off gate. Review old route disposition and Task 8 separately before any public switch.
