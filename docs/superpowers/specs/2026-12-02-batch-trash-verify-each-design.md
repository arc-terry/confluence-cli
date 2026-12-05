# Verify each page before continuing a protected trash batch

## Decision

Keep Pi's exact candidate checklist and one plan-specific typed approval. Send at most one guarded trash request for each selected page, in the approved child-first order. Verify that page before issuing the next request. HTTP results from DELETE, including 200 and 204, remain diagnostics rather than evidence of the page's final state.

We considered sending a group of independent leaves before verification. That improves throughput but leaves writes in flight if one outcome is unknown. The chosen sequential flow has only one page awaiting verification and cannot touch a parent before its descendants are verified.

## Operator flow

1. Pi revalidates the confirmed IDs, instance, allowed space, and tree as today. Immediately before writing each page, confirm that it is still the exact approved current page and is a leaf. Use only `DELETE status=current`, once; never send a purge or retry a DELETE. If a final check prevents dispatch, stop without claiming a write was sent.
2. Once a request was issued or might have reached the server, check the same exact ID with an authorized, same-instance, read-only `GET /rest/api/content/{id}?status=any&expand=space`. Reuse the approved profile/instance evidence; no redirects, alternate credentials, generic fallbacks, or implicit retries. Check immediately, then about every three seconds, at most 10 reads within one 30-second verification window per page. Keep the existing 30-second trash-command cap separate; no read may extend the verification window. A permission refusal can end verification early.
3. Only an HTTP 200 JSON record with the exact canonical ID, `type: page`, the approved space key, and explicit `status: trashed` counts as confirmed Trash. A matching `current` result is **still current** if it is the last check at the deadline. A 404, inaccessible record, malformed response, or mismatch is **unverified**, never confirmed trash. Stop the batch on a page that cannot be confirmed; leave later IDs not attempted. An ordinary 404 is not evidence of either trash or purge.
4. Progress shows the current ID, confirmed count, verification attempt and elapsed time. The final ledger shows per-ID outcome and a safe reason, retaining the DELETE HTTP status only as a diagnostic when available. For an unverified result, ask the operator or space admin to check the exact page in Space Trash before creating a new preview. No automatic DELETE retries.

Implementation and tests use mocks only. Do not edit the SD2-AI profile, run live previews, or attempt live deletion. As before, child checks depend on the account's visibility and are not atomic with a write.
