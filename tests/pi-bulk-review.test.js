const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Every case loads the installed runtime, never the old width-only pi-tui shim.
const scenarios = [
  'actual_pi_overlay_can_approve_at_48x16_not_when_clipped',
  'filtered_hidden_pick_and_back_require_fresh_phrase',
  'fixed_copy_and_100_version_purge_are_fully_scrollable',
  'configurable_keys_and_multiline_paste_never_auto_approve',
  'abort_cleanup_restores_focus_and_consumes_review',
  'expanded_details_survive_custom_render_failure',
  'pick_starts_on_exact_candidate_and_all_candidates_are_accessible',
  'chunked_cr_paste_and_observed_clock_rollback_cannot_approve',
  'progress_only_updates_do_not_invent_ledger_evidence',
  'remapped_help_never_overflows_intermediate_geometry',
  'space_cannot_toggle_a_highlight_scrolled_out_of_view',
  'round1_space_uses_only_the_painted_candidate',
  'round1_dispose_first_settles_once_and_removes_abort_listener',
  'round1_confirmation_rollback_is_latched',
  'round1_render_time_callbacks_fall_back_in_real_tool_rows',
  'round1_collapsed_purge_ack_and_pregrant_stop_are_actionable',
  'round1_trash_review_does_not_claim_unselected_candidate_scope',
];

test.each(scenarios)('%s', scenario => {
  expect(process.env.PI_TUI_PACKAGE_DIR).toBeTruthy();
  const run = spawnSync(process.execPath, [path.join(__dirname, 'fixtures/pi-bulk-tui-real.mjs'), scenario], {
    env: process.env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
  });
  expect(`${run.stdout}\n${run.stderr}`).toContain('REAL_PI_TUI=1.7.0');
  if (run.error || run.status !== 0) throw new Error(`${scenario}: ${run.error || ''}\n${run.stdout}\n${run.stderr}`);
  expect(run.stdout).toContain(`PASS ${scenario}`);
}, 35000);
