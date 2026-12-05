# Verify Each Protected Trash Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans and test-driven development. Work on the existing feature branch with HTTP/TUI mocks only.

**Goal:** Base trash success on an exact read-back of page state, and verify each page before submitting another write.

**Architecture:** The hidden trash CLI reports dispatch rather than success. A separate hidden read-only CLI command reads one exact page under the approved instance and space. The existing sequential batch driver schedules bounded checks and renders their progress; no public arbitrary API tool or extra write path is added.

**Spec:** [Verify each protected trash](../specs/2026-12-02-batch-trash-verify-each-design.md).

## Global constraints

- Keep the current guarded DELETE and its 30-second CLI deadline, exact interactive approval, final leaf and instance checks, no purge/redirect/delete retry. No live Confluence calls or project settings changes while developing.
- Read the same exact page on the approved instance, with `status=any&expand=space`. No more than ten status reads in a 30-second verification window per page. An unexpected response can only leave it unverified, never count as trash.

## Tasks

1. **CLI wire contract** (`lib/pi/trash-target.js`, `bin/commands/trash-pages.js`, `bin/confluence.js`, `lib/pi/operation-policy.js`). Mock tests for DELETE acknowledgments, safe transport outcomes and exact leaf refusal, then for the hidden `trash-page-status <id> --instance <fingerprint> --base <fingerprint> --space <key>` wire. `executeTrashTarget` returns `{id,dispatch:'sent'|'unknown'|'not_sent',reason?,httpStatus?}`, never a confirmed trash state. `readTrashStatus` returns `{id,state:'trashed'|'current'|'unverified',reason?,httpStatus?}` only on the approved instance, with no redirects or implicit retries and a short HTTP timeout. Reject an API-base change before any verification HTTP request. Wrong ID/type/space, malformed content, 404 and permission errors must not pass. Cover the real Commander command and mocks.
2. **Sequential verification** (`lib/pi/batch-trash.js`, `.pi/extensions/confluence-cli.ts`). Fake-clock tests for 200 and 204 requiring read-back, 404 followed by verified trash, exhausted current and 404, permission abort, cancellation, and the deadline. Schedule a read immediately, then at most once per three-second slot; cap runner time to the remaining window. Stop after missing evidence. Keep status, elapsed time, safe diagnostics, and progress in the ledger; only a valid verification can increase the confirmed count. Never write a sibling or parent while the current state is uncertain. Keep old adapter/runner reasons as diagnostics, not confirmation.
3. **Verification and handoff**. Run targeted red/green tests, then the entire Jest suite, lint, package registration and a narrow Pi result-render smoke. Document the 10-read policy. Commit and review the final scope and relay to `t22`; no live preview/deletion from this implementation session.
