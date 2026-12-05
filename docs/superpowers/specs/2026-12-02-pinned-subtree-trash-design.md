# Pinned Data Center profile and explicit subtree trash

## Decisions

- SD2AI returned HTTP 200 with valid page metadata and complete empty-child pagination from the two target APIs. `/server-information` returned HTTP 403 before either target check. The [Confluence 7.13.8 REST contract](https://docs.atlassian.com/ConfluenceServer/rest/7.13.8/) documents trashing current trashable content without requesting purge.
- **Use an explicit instance/version pin.** Requiring `/server-information` on every instance blocks this deployment; falling back automatically after 403 or trusting only the hostname weakens verification. An operator-verified pin for the exact HTTPS API base and documented version makes the exception explicit. Leave existing behavior unchanged for unpinned profiles.
- **Allow a parent only with every descendant explicitly listed and selected.** A parent-only operation could alter children the human never approved; automatic subtree expansion could remove unexpected pages. The chosen checklist requires explicit IDs and human selection, shows missing children inline, and reviews the full leaf-first order before one typed approval.

## Profile compatibility

A saved CLI auth profile may contain `batchTrashDataCenter: { "apiBaseUrl": "https://wiki.example.test/rest/api", "version": "7.13.8" }`. This is an operator attestation, not a server-supplied capability. Check the exact effective HTTPS API base, supported version, and Data Center v1 mode before using it. Include that evidence in the instance fingerprint. A present but invalid or mismatched pin fails closed; no fallback request. A valid pin never calls `/server-information`, in either preview or execution. No SD2-AI profile edit is part of this implementation.

## Picker and execution

- Keep the existing limit of 20 unique explicit IDs from one allowed space and one instance. Do not discover and add new candidate IDs. The inspector records both exact page metadata and a complete direct-child ID list for each candidate. Incomplete, ambiguous, inconsistent, or oversized child evidence fails closed. Initial selection remains empty.
- For review, every direct child of a selected page must be a selected, verified candidate. Apply this recursively to every selected page. Unknown, unselected, or inconsistent child IDs block review with an inline explanation. Filtering never changes selection. Show candidate relationships and the exact execution order in review. Back clears the typed input; the next review regenerates the plan.
- The single-use preview expires after five minutes. Bind the typed phrase to the sorted execution order, canonical metadata, complete direct-child IDs, and instance evidence. Recheck the whole selected plan after confirmation. Execute leaves first; immediately before each write, recheck exact page metadata and confirm the live page is now a leaf. Do not proceed to a parent unless all planned children succeeded. A newly added child, stale page, cancellation, failure, or uncertain write stops the batch. Report every selected ID and never retry an uncertain write automatically.
- Preserve the interactive-only gate, exact human confirmation, current-page-only trash endpoint, no purge or generic delete fallback, and existing behavior for unrelated commands. Child visibility still depends on account permissions, and the last leaf check is not atomic with the server write.

## Verification

Use local Pi TUI fixtures and mocked HTTP only. Do not reload SD2-AI, change its profile, execute a live preview, or attempt a deletion as part of development.
