# Confluence batch trash: human picks, then confirms

## Goal

Replace parallel per-page confirmation dialogs with an interactive Pi checklist and one confirmation of an exact batch. An agent proposes candidates; a human decides which pages are included. No live Confluence calls or writes are needed for development or acceptance tests.

## Approaches

- Agent-selected list with one confirmation (Pi Seatbelt pattern): smallest, but an overbroad proposal must be cancelled and recreated to remove a target.
- **Human-selected checklist (chosen; pi-delete-session pattern):** the human can narrow the batch in Pi without a new agent turn. Slightly more UI, with no browser handoff.
- Browser review with annotations (Plannotator pattern): useful for discussing disputed pages, excessive for a small cleanup.

## UX and contract

1. Fix existing single and bulk confirmations first: render the exact phrase in the prompt text, reject overlapping protected Confluence dialogs without queueing, and refuse writes outside the interactive Pi TUI. Keep existing exact-match, target, allowlist, and one-use approval behavior.
2. A read-only candidate preview accepts 1–20 unique canonical page IDs. The candidate panel starts unchecked. Search filters by title or ID without discarding selections; show the total and hidden selected count. No Select All. Enter opens a separate review; an empty selection cannot proceed.
3. Review lists every selected page, in execution order, with title, canonical ID, space, and parent. Scroll to see all targets; the exact phrase stays visible next to a blank input. Back returns to the checklist; any subsequent review is created from the current selection. Escape/abort cancels without sending a write. Only a human typing the exact phrase in Pi can approve execution.
4. The preview handle is opaque, expires after five minutes, and is single-use; it is not authorization to write. Approval is bound to the exact selected IDs, their metadata and order, and the Confluence instance. Recheck the entire selection after confirmation and each page immediately before its write. Reject duplicates, unexpected targets, stale snapshots, non-leaves, and sets spanning more than one allowed space. Do not infer targets from searches, a hierarchy, or page titles.
5. Run sequentially, with `n/N` and current ID as progress. Stop at the first conflict, cancellation, failure, or uncertain outcome. Include a result for every selected ID: `trashed`, `failed`, `unknown`, or `not attempted`. An ambiguous dispatched write is `unknown`; recheck that page independently before a fresh preview. Never automatically retry the batch or an ambiguous page write.

## Constraints and non-goals

- Page-only, current leaves, documented move-to-trash endpoint only. Never fall back to the general delete command, permanent deletion, or recursive deletion. Start with Server/Data Center v1 for this project; fail closed on unsupported APIs or missing evidence. Server child-list visibility and the non-atomic read/delete window limit what client-side rechecks can guarantee; disclose those limits.
- No browser, new runtime dependency, SD2-AI edits, or change to existing CLI delete semantics. Render remote titles and parent labels as plain untrusted text, not terminal control sequences.
- Tests use mocked Confluence traffic, including timeouts and partial completion. Existing copy-tree and version-purge behavior stays unchanged apart from the shared confirmation fix.
