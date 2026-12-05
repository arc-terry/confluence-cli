# Batch Trash Progress Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development. Work test-first with local mocks only.

**Goal:** Show the currently checked page, elapsed time, and exact confirmed-trash IDs; explain a stopped batch without guessing whether an uncertain write applied.

**Architecture:** Carry allowlisted reason/status metadata from the trash adapter and command runner through `executeTrashBatch` to the existing Pi progress and ledger. No extra Confluence requests or new UI component.

**Constraints:** As approved in the design conversation, keep sequential child-first execution, exact approval/rechecks, existing five-minute preview expiry and 30-second per-page CLI limit, and stop after an uncertain result. No automatic retry, fallback, live Confluence calls, or SD2-AI config edits. A 404 lookup or undocumented DELETE response never counts as success.

1. **Reason propagation.** Before implementation, pin reason codes in `tests/pi-trash-target.test.js` and `tests/pi-command-runner.test.js` for HTTP 204, transport timeout, unexpected body/status, subprocess deadline, abort, and truncated output. Add safe metadata in `lib/pi/trash-target.js` and `lib/pi/command-runner.js`; do not change result success rules or expose upstream messages.
2. **Progress and final ledger.** Extend `tests/pi-batch-trash.test.js` with fake-clock coverage for review expiry versus execution, elapsed heartbeats, completed IDs, and stopping after one uncertain result. Cover rendered progress/final guidance in `tests/pi-extension-tools.test.js`. Implement in `lib/pi/batch-trash.js` and `.pi/extensions/confluence-cli.ts`: only count confirmed trash, identify rechecks separately, use a two-second heartbeat while waiting (cleared on all exits), and include elapsed/reason/HTTP status in each attempted result. For unknown outcomes direct the user to the space Trash UI and warn that a 404 alone is not proof. Unknown diagnostic text is never relayed verbatim.
3. **Verification.** Run targeted tests red then green; run `./node_modules/.bin/jest --runInBand`, `./node_modules/.bin/eslint .`, `git diff --check`, and local Pi package registration smoke before committing. Inspect the timing, status and preflight diff before handoff.
