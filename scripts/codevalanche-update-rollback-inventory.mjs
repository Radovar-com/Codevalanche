// P31 T3 (execuție 36): every declared update / return-to-the-previous-version combination, and the
// checks that verify it keeps the person's data. Read by tests/updates/codevalanche-update-rollback-inventory.test.mts,
// which refuses a combination without a check, a check whose file or test name is gone, and a
// combination with no check that runs in the mandatory gate.
//
// kind:  "gate"     runs in CI and `npm run ci:local` (Node or Rust unit/contract test)
//        "windows"  real installers / real app on Windows, run by hand with its receipt
// match: a string that must appear in the file (the test or scenario name).

const BOOT = "desktop/src-tauri/src/commands/authorities/update_boot_health_tests.rs"
const RECOVERY = "desktop/src-tauri/src/commands/authorities/install_rollback_recovery_tests.rs"
const BOOT_NODE = "tests/updates/codevalanche-desktop-update-boot-failure-rollback.test.mts"
const PHASE2 = "tests/updates/codevalanche-desktop-installer-rollback-phase2.test.mts"
const PROBE = "scripts/codevalanche-update-rollback-windows-scenario.mjs"
const PROBE_TEST = "tests/updates/codevalanche-update-rollback-windows-scenario.test.mts"
const REHEARSAL = "scripts/codevalanche-tauri-install-rollback-scenarios.mjs"
const DATA = "desktop/native/rust/codevalanche-conversations/tests/profile_rollback.rs"
const KILL = "desktop/native/rust/codevalanche-conversations/tests/interrupted_product_writes.rs"

export const CODEVALANCHE_UPDATE_ROLLBACK_INVENTORY = Object.freeze([
  {
    id: "update-success",
    what: "N -> N+1: the update installs, the new version starts, the previous one is kept until the next update",
    data: "the profile is not moved; only the application payload is",
    checks: [
      { kind: "gate", file: BOOT_NODE, match: "a committed update keeps the previous version and its executor until the next update" },
      { kind: "gate", file: BOOT, match: "fn boot_health_watches_only_a_committed_update_of_this_build_with_its_previous_version_kept" },
      { kind: "windows", file: PROBE, match: "async function scenarioNormal" },
      { kind: "windows", file: REHEARSAL, match: "S1: { kind: \"success\"" },
    ],
  },
  {
    id: "new-fails-to-start",
    what: "N+1 fails to start twice -> the third launch restores N, N starts and rereads the profile",
    data: "N reads what N+1 wrote (readableBy) and the synthetic profile's project, task, draft and model",
    checks: [
      { kind: "gate", file: BOOT, match: "fn boot_health_counts_each_start_of_a_fresh_update_and_rolls_back_after_two_failures" },
      { kind: "gate", file: BOOT, match: "fn boot_failed_reopens_the_attempt_so_the_same_rollback_restores_and_says_why" },
      { kind: "gate", file: BOOT_NODE, match: "boot-failed reopens a committed attempt exactly like armed" },
      { kind: "gate", file: DATA, match: "fn the_previous_reader_reads_project_task_draft_and_model_after_a_newer_build_migrated_them" },
      { kind: "gate", file: PROBE_TEST, match: "the synthetic profile counts as kept only when every value the person must see is still on disk" },
      { kind: "windows", file: PROBE, match: "async function scenarioFailure" },
      { kind: "windows", file: REHEARSAL, match: "B1: { kind: \"boot-failure\"" },
    ],
  },
  {
    id: "rollback-interrupted",
    what: "the return to N is interrupted after N's executable is back -> N's own start finishes it",
    data: "payload only; the profile is never touched by the rollback",
    checks: [
      { kind: "gate", file: BOOT, match: "fn a_rollback_interrupted_after_the_previous_exe_is_back_is_finished_by_that_previous_build" },
      { kind: "gate", file: BOOT_NODE, match: "B2 interrupts the boot-failure rollback after the previous exe is back" },
      { kind: "windows", file: REHEARSAL, match: "B2: { kind: \"boot-failure-interrupted\"" },
    ],
  },
  {
    id: "update-interrupted",
    what: "the update fails or the machine stops mid-update -> N is restored (by the installer, the executor at sign-in, the next start or the next installer)",
    data: "payload only; product saves interrupted by a kill stay whole",
    checks: [
      { kind: "gate", file: RECOVERY, match: "fn rollback_boot_decision_table" },
      { kind: "gate", file: RECOVERY, match: "fn rollback_journal_terminal_states_and_their_notice" },
      { kind: "gate", file: RECOVERY, match: "fn successful_recovery_spawn_still_defers_normal_boot" },
      { kind: "gate", file: PHASE2, match: "the restore MessageBox shows only for a restored build without the sentinel" },
      { kind: "gate", file: KILL, match: "fn a_save_killed_mid_write_leaves_the_old_or_the_new_whole_version" },
      { kind: "windows", file: REHEARSAL, match: "F3: { kind: \"rolled-back\", fault: \"mid-payload\"" },
      { kind: "windows", file: REHEARSAL, match: "C1: { kind: \"crash-executor\"" },
    ],
  },
  {
    id: "update-refused",
    what: "the update is refused before anything changes (no disk space, another update running)",
    data: "nothing moves",
    checks: [
      { kind: "gate", file: RECOVERY, match: "fn rollback_installer_alive_reads_a_live_mutex_and_its_recovery_twin" },
      { kind: "gate", file: BOOT_NODE, match: "the kept version's size counts as free space for the next update" },
      { kind: "windows", file: REHEARSAL, match: "F6: { kind: \"refused\"" },
    ],
  },
  {
    id: "double-update",
    what: "N -> N+1 -> N+2: the next update removes N before it arms, so exactly one previous version is kept",
    data: "payload only",
    checks: [
      { kind: "gate", file: BOOT_NODE, match: "The next installer run clears a finished attempt's aside before it arms" },
      { kind: "gate", file: RECOVERY, match: "fn a_new_update_attempt_gets_its_own_recovery_count" },
      { kind: "gate", file: BOOT, match: "fn boot_health_restarts_the_count_for_another_attempt_or_build" },
      { kind: "windows", file: REHEARSAL, match: "C3: { kind: \"crash-next-install\"" },
    ],
  },
  {
    id: "healthy-once",
    what: "N+1 started well once, crashes later -> not rolled back (the crash is not the update's)",
    data: "untouched",
    checks: [
      { kind: "gate", file: BOOT, match: "fn boot_health_stops_watching_a_build_that_started_well_once" },
      { kind: "gate", file: BOOT, match: "fn boot_health_does_not_count_a_start_that_waited_on_the_welcome" },
    ],
  },
  {
    id: "guest-after-update",
    what: "Guest mode (no account) on N+1 and after the return to N",
    data: "the Guest profile (tenant local-dev) is what the synthetic profile and the probe use",
    checks: [
      { kind: "gate", file: DATA, match: "fn a_newer_file_this_build_may_not_read_is_left_as_it_was" },
      { kind: "windows", file: "teste/sabotaj/sabotaj-4-pornire-dupa-actualizare.spec.ts", match: "enterGuest(app)" },
    ],
  },
  {
    id: "account-after-update",
    what: "a signed-in account on N+1 and back on N: conversation, messages and setting intact, a new request works",
    data: "account profile (tenant acct-…)",
    checks: [
      { kind: "gate", file: DATA, match: "fn the_previous_reader_reads_project_task_draft_and_model_after_a_newer_build_migrated_them" },
      { kind: "windows", file: "teste/sabotaj/sabotaj-3-actualizare-si-intoarcere.spec.ts", match: "Sabotaj 3" },
    ],
  },
  {
    id: "remote-off",
    what: "the remote switch turns the automatic return off; when unsure it stays on",
    data: "untouched",
    checks: [{ kind: "gate", file: BOOT, match: "fn boot_health_reads_the_remote_switch_and_keeps_the_feature_on_when_unsure" }],
  },
])
