//! W6 item 3: `update_boot_health.rs` is the unit under test, with the
//! journal it shares with install_rollback_recovery.rs and the installer.

use super::*;
use crate::commands::authorities::install_rollback_recovery::{
    boot_decision, journal_last_install, last_install, parse_journal, BootDecision,
};

fn journal(lines: &[&str]) -> Journal {
    parse_journal(&lines.iter().map(|line| format!("{line}\r\n")).collect::<String>())
}

/// A committed update from 0.2.9426 to 0.2.9500, exactly as the installer journals it.
const COMMITTED: &[&str] = &[
    "from=0.2.9426",
    "to=0.2.9500",
    "mutex=Local\\Codevalanche.Installer.4242.777",
    "armed",
    "provider=snapshot",
    "revoked",
    "moving=Codevalanche.exe",
    "moved=Codevalanche.exe",
    "moving=resources",
    "moved=resources",
    "writing",
    "committed",
];

const NOW: u64 = 1_792_000_000_000;

fn start(previous: Option<&BootHealth>) -> BootHealthDecision {
    decide(&journal(COMMITTED), "0.2.9500", true, false, previous, NOW)
}

fn watched(decision: BootHealthDecision) -> BootHealth {
    match decision {
        BootHealthDecision::Watch(marker) => marker,
        other => panic!("expected Watch, got {other:?}"),
    }
}

#[test]
fn boot_health_counts_each_start_of_a_fresh_update_and_rolls_back_after_two_failures() {
    let first = watched(start(None));
    assert_eq!(first.unhealthy_starts, 1);
    assert_eq!(first.version, "0.2.9500");
    assert_eq!(first.attempt, "Local\\Codevalanche.Installer.4242.777");
    assert_eq!(first.restored_version, "0.2.9426");
    assert_eq!(first.stage, "starting");
    assert!(!first.healthy);

    // The first start crashed after its first paint: the second is counted too.
    let mut crashed = first.clone();
    crashed.stage = "first-paint".into();
    let second = watched(start(Some(&crashed)));
    assert_eq!(second.unhealthy_starts, 2, "one failed start does not restore anything");

    // The second ended on the fatal document: the third launch restores.
    let mut fatal = second.clone();
    fatal.stage = "fatal".into();
    fatal.error = "sidecar_start_failed".into();
    match start(Some(&fatal)) {
        BootHealthDecision::RollBack(failure) => {
            assert_eq!(
                failure,
                BootFailure {
                    schema: "codevalanche.update-boot-failure@1",
                    version: "0.2.9500".into(),
                    restored_version: "0.2.9426".into(),
                    stage: "fatal".into(),
                    error: "sidecar_start_failed".into(),
                    failed_starts: 2,
                    recorded_at_ms: NOW,
                }
            );
            assert_eq!(failure.journal_detail(), "fatal:sidecar_start_failed");
        }
        other => panic!("expected RollBack, got {other:?}"),
    }

    // A start that never said why is recorded as such.
    let mut silent = second;
    silent.error.clear();
    let BootHealthDecision::RollBack(failure) = start(Some(&silent)) else {
        panic!("two unhealthy starts must restore");
    };
    assert_eq!(failure.error, NO_HEALTHY_START);
}

#[test]
fn boot_health_stops_watching_a_build_that_started_well_once() {
    let mut healthy = watched(start(None));
    healthy.healthy = true;
    healthy.unhealthy_starts = 0;
    assert_eq!(start(Some(&healthy)), BootHealthDecision::Idle);
    // Even a stale count with healthy set never restores.
    healthy.unhealthy_starts = 5;
    assert_eq!(start(Some(&healthy)), BootHealthDecision::Idle);
}

#[test]
fn boot_health_rolls_back_a_numbered_update_within_its_release_after_two_failed_starts() {
    let running = "1.1.77-stable-c91e485acf54+12";
    for previous in ["from=1.1.77+11", "from=1.1.77"] {
        let committed = journal(&[
            previous,
            "to=1.1.77+12",
            "mutex=Local\\Codevalanche.Installer.4242.777",
            "armed",
            "committed",
        ]);
        let first = watched(decide(&committed, running, true, false, None, NOW));
        let second = watched(decide(&committed, running, true, false, Some(&first), NOW));
        assert_eq!(second.unhealthy_starts, 2);
        assert!(matches!(decide(&committed, running, true, false, Some(&second), NOW), BootHealthDecision::RollBack(_)));
        assert_eq!(decide(&committed, "1.1.77-stable-b44d1d36622e+11", true, false, Some(&second), NOW), BootHealthDecision::Idle);
    }
}

#[test]
fn boot_health_watches_only_a_committed_update_of_this_build_with_its_previous_version_kept() {
    let committed = journal(COMMITTED);
    let decide_with = |journal: &Journal, current: &str, executor: bool, disabled: bool| {
        decide(journal, current, executor, disabled, None, NOW)
    };
    assert!(matches!(decide_with(&committed, "0.2.9500", true, false), BootHealthDecision::Watch(_)));
    // The artifact version of the same release is the same build.
    assert!(matches!(decide_with(&committed, "0.2.9500-dev-c6c26d44dd50", true, false), BootHealthDecision::Watch(_)));
    // The previous build (restored), another build, no kept executor, the remote switch.
    assert_eq!(decide_with(&committed, "0.2.9426", true, false), BootHealthDecision::Idle);
    assert_eq!(decide_with(&committed, "0.2.9501", true, false), BootHealthDecision::Idle);
    assert_eq!(decide_with(&committed, "0.2.9500", false, false), BootHealthDecision::Idle);
    assert_eq!(decide_with(&committed, "0.2.9500", true, true), BootHealthDecision::Idle);
    // A reinstall of the same version has nothing older to return to.
    let mut reinstall = COMMITTED.to_vec();
    reinstall[0] = "from=0.2.9500";
    assert_eq!(decide_with(&journal(&reinstall), "0.2.9500", true, false), BootHealthDecision::Idle);
    // A first install records no previous version.
    let mut fresh = COMMITTED.to_vec();
    fresh[0] = "from=";
    assert_eq!(decide_with(&journal(&fresh), "0.2.9500", true, false), BootHealthDecision::Idle);
    // Not committed: install_rollback_recovery.rs owns those states.
    for unfinished in [&COMMITTED[..4], &COMMITTED[..11]] {
        assert_eq!(decide_with(&journal(unfinished), "0.2.9500", true, false), BootHealthDecision::Idle);
    }
    let mut rolled_back = COMMITTED.to_vec();
    rolled_back.extend(["boot-failure=fatal:x", "boot-failed", "rb=begin", "rb=exe", "rolled-back"]);
    assert_eq!(decide_with(&journal(&rolled_back), "0.2.9500", true, false), BootHealthDecision::Idle);
}

#[test]
fn boot_health_restarts_the_count_for_another_attempt_or_build() {
    let mut other_attempt = watched(start(None));
    other_attempt.unhealthy_starts = 2;
    other_attempt.attempt = "Local\\Codevalanche.Installer.1.2".into();
    assert_eq!(watched(start(Some(&other_attempt))).unhealthy_starts, 1);
    let mut other_build = watched(start(None));
    other_build.unhealthy_starts = 2;
    other_build.version = "0.2.9499".into();
    assert_eq!(watched(start(Some(&other_build))).unhealthy_starts, 1);
    let mut other_schema = watched(start(None));
    other_schema.unhealthy_starts = 2;
    other_schema.schema = "something-else".into();
    assert_eq!(watched(start(Some(&other_schema))).unhealthy_starts, 1);
}

#[test]
fn boot_failed_reopens_the_attempt_so_the_same_rollback_restores_and_says_why() {
    let BootHealthDecision::RollBack(failure) = start(Some(&BootHealth {
        unhealthy_starts: 2,
        stage: "fatal".into(),
        error: "sidecar_start_failed".into(),
        ..watched(start(None))
    })) else {
        panic!("expected RollBack");
    };
    let lines = journal_lines(&failure);
    assert_eq!(lines, "boot-failure=fatal:sidecar_start_failed\r\nboot-failed\r\narmed\r\n");

    let mut text: String = COMMITTED.iter().map(|line| format!("{line}\r\n")).collect();
    text.push_str(&lines);
    let reopened = parse_journal(&text);
    assert_eq!(reopened.state, JournalState::Armed, "boot-failed reopens the attempt like armed");
    assert_eq!(reopened.boot_failure, "fatal:sidecar_start_failed");
    // A crash before the executor finished: the next start of the new build finishes it.
    assert_eq!(boot_decision(reopened.state, false, true), BootDecision::Recover);
    assert_eq!(decide(&reopened, "0.2.9500", true, false, None, NOW), BootHealthDecision::Idle);

    // The executor's rollback lines (installer-rollback-restore.nsh) close it.
    text.push_str("rb=begin\r\nrb=resources\r\nrb=provider\r\nrb=registry\r\nrb=exe\r\n");
    text.push_str("reason=interrupted:boot-failed\r\nprovider=restored\r\nresidue=\r\nrolled-back\r\n");
    let restored = parse_journal(&text);
    assert_eq!(restored.state, JournalState::RolledBack);
    assert_eq!(last_install(&restored).unwrap().reason, "boot-failed:fatal:sidecar_start_failed");
    assert_eq!(
        journal_last_install(&restored, "0.2.9426"),
        Some(serde_json::json!({
            "outcome": "rolled_back",
            "targetVersion": "0.2.9500",
            "restoredVersion": "0.2.9426",
            "reason": "boot-failed:fatal:sidecar_start_failed",
            "attemptId": "journal-4242.777",
        }))
    );
    // A spawn that failed closes the attempt again: back to committed.
    let mut closed = text.clone();
    closed.truncate(closed.find("rb=begin").unwrap());
    closed.push_str("committed\r\n");
    assert_eq!(parse_journal(&closed).state, JournalState::Committed);
}

/// The journal reader of a build released before W6 item 3 (0.2.9426,
/// install_rollback_recovery.rs at f2e052360): it knows only these four
/// events and ignores every other bare line, `boot-failed` included.
fn state_read_by_a_build_before_w6(text: &str) -> JournalState {
    let mut state = JournalState::NotArmed;
    for line in text.lines().map(|line| line.trim_end_matches(['\r', '\n'])) {
        match line {
            "armed" => state = JournalState::Armed,
            "committed" => state = JournalState::Committed,
            "rolled-back" => state = JournalState::RolledBack,
            "rb-incomplete" => state = JournalState::Incomplete,
            _ => {}
        }
    }
    state
}

#[test]
fn a_rollback_interrupted_after_the_previous_exe_is_back_is_finished_by_that_previous_build() {
    // The first rollback lands on a build released before this code (0.2.9426).
    // If the executor dies after it put that build's executable back but before
    // "rolled-back", the build that starts next is the OLD one: its reader must
    // see the attempt as unfinished too, or it starts as if nothing happened and
    // only the sign-in RunOnce would finish the restore.
    let BootHealthDecision::RollBack(failure) = start(Some(&BootHealth {
        unhealthy_starts: 2,
        stage: "first-paint".into(),
        error: "no_healthy_start".into(),
        ..watched(start(None))
    })) else {
        panic!("expected RollBack");
    };
    let mut text: String = COMMITTED.iter().map(|line| format!("{line}\r\n")).collect();
    assert_eq!(state_read_by_a_build_before_w6(&text), JournalState::Committed);
    text.push_str(&journal_lines(&failure));
    text.push_str("rb=begin\r\nrb=resources\r\nrb=provider\r\nrb=registry\r\nrb=exe\r\n");
    let old_reader = state_read_by_a_build_before_w6(&text);
    assert_eq!(old_reader, JournalState::Armed, "a pre-W6 build must see the reopened attempt as armed");
    // ...so its existing boot check starts the same executor (still under .cvprev),
    // and waits while that executor runs.
    assert_eq!(boot_decision(old_reader, false, true), BootDecision::Recover);
    assert_eq!(boot_decision(old_reader, true, true), BootDecision::Defer);
    // This build reads it the same way, and still knows why.
    let reopened = parse_journal(&text);
    assert_eq!(reopened.state, JournalState::Armed);
    assert_eq!(reopened.boot_failure, "first-paint:no_healthy_start");
    // Once the executor finishes, both readers see the end.
    text.push_str("reason=interrupted:boot-failed\r\nprovider=restored\r\nresidue=\r\nrolled-back\r\n");
    assert_eq!(state_read_by_a_build_before_w6(&text), JournalState::RolledBack);
    let restored = parse_journal(&text);
    assert_eq!(restored.state, JournalState::RolledBack);
    assert_eq!(last_install(&restored).unwrap().reason, "boot-failed:first-paint:no_healthy_start");
}

#[test]
fn boot_failure_fields_are_journal_safe_and_bounded() {
    assert_eq!(clean_field("sidecar_start_failed"), "sidecar_start_failed");
    assert_eq!(clean_field("a b\r\nc=d:e\\f"), "a_b__c_d_e_f");
    assert_eq!(clean_field("ț").len(), 1, "non-ASCII never reaches the ANSI journal");
    assert_eq!(clean_field(&"x".repeat(500)).len(), 80);
}

#[test]
fn boot_health_reads_the_remote_switch_and_keeps_the_feature_on_when_unsure() {
    let off = r#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":1,"features":{"autoRollback":{"disabled":true,"issuedAtMs":1}}}"#;
    assert!(remotely_disabled(off));
    let on = r#"{"features":{"autoRollback":{"disabled":false,"issuedAtMs":1}}}"#;
    assert!(!remotely_disabled(on));
    for unsure in ["", "not json", "{}", r#"{"computerUseDisabled":true}"#, r#"{"features":{"autoRollback":"disabled"}}"#] {
        assert!(!remotely_disabled(unsure), "{unsure}");
    }
}

#[test]
fn boot_failure_record_is_capped_by_count_and_size() {
    let mut text = String::new();
    for index in 0..(FAILURE_RECORDS_MAX + 7) {
        text = append_capped(&text, &format!("{{\"n\":{index}}}"));
    }
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), FAILURE_RECORDS_MAX);
    assert_eq!(lines.first(), Some(&"{\"n\":7}"), "the oldest go first");
    assert_eq!(lines.last().copied(), Some(format!("{{\"n\":{}}}", FAILURE_RECORDS_MAX + 6).as_str()));

    let big = "y".repeat(FAILURE_RECORDS_MAX_BYTES / 3);
    let mut text = String::new();
    for _ in 0..5 {
        text = append_capped(&text, &big);
    }
    assert!(text.len() <= FAILURE_RECORDS_MAX_BYTES, "{}", text.len());
    assert_eq!(text.lines().count(), 2);
}

fn scratch(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("cv-boot-health-{name}-{}-{}", std::process::id(), NOW));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn boot_failure_is_kept_locally_with_version_stage_error_and_time() {
    let dir = scratch("record");
    let failure = BootFailure {
        schema: "codevalanche.update-boot-failure@1",
        version: "0.2.9500".into(),
        restored_version: "0.2.9426".into(),
        stage: "first-paint".into(),
        error: NO_HEALTHY_START.into(),
        failed_starts: 2,
        recorded_at_ms: NOW,
    };
    record_failure(&dir, &failure).unwrap();
    record_failure(&dir, &failure).unwrap();
    let text = std::fs::read_to_string(dir.join(FAILURES_FILE)).unwrap();
    let lines: Vec<serde_json::Value> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(
        lines[0],
        serde_json::json!({
            "schema": "codevalanche.update-boot-failure@1",
            "version": "0.2.9500",
            "restoredVersion": "0.2.9426",
            "stage": "first-paint",
            "error": "no_healthy_start",
            "failedStarts": 2,
            "recordedAtMs": NOW,
        })
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn boot_health_hooks_write_only_while_a_start_is_watched_and_stop_once_healthy() {
    let dir = scratch("hooks");
    let path = dir.join(HEALTH_FILE);
    // Nothing watched: the hooks touch no file.
    record_boot_stage("first-paint");
    record_boot_fatal("x");
    mark_boot_healthy();
    assert!(!path.exists());

    let marker = watched(start(None));
    *WATCHING.lock().unwrap() = Some(Watching { path: path.clone(), marker });
    let read = || serde_json::from_str::<BootHealth>(&std::fs::read_to_string(&path).unwrap()).unwrap();
    record_boot_stage("first-paint");
    assert_eq!(read().stage, "first-paint");
    record_boot_fatal("sidecar start failed");
    let fatal = read();
    assert_eq!((fatal.stage.as_str(), fatal.error.as_str()), ("fatal", "sidecar_start_failed"));
    assert_eq!(fatal.unhealthy_starts, 1);
    mark_boot_healthy();
    let healthy = read();
    assert!(healthy.healthy);
    assert_eq!(healthy.unhealthy_starts, 0);
    assert!(WATCHING.lock().unwrap().is_none(), "a healthy start is not watched any more");
    // ...and the next start of this build is idle.
    assert_eq!(start(Some(&healthy)), BootHealthDecision::Idle);
    let _ = std::fs::remove_dir_all(&dir);

    // Audit 3 Dec 2026, Z8: a refused healthy write keeps the start watched
    // and unproven (in the same test: WATCHING is process-wide).
    let dir = scratch("healthy-unwritable");
    let path = dir.join(HEALTH_FILE);
    std::fs::create_dir_all(&path).unwrap(); // a directory: every write is refused
    *WATCHING.lock().unwrap() = Some(Watching { path: path.clone(), marker: watched(start(None)) });
    mark_boot_healthy();
    {
        let guard = WATCHING.lock().unwrap();
        let still = guard.as_ref().expect("an unwritten healthy start stays watched");
        assert!(!still.marker.healthy, "memory does not claim what the disk refused");
        assert_eq!(still.marker.unhealthy_starts, 1);
    }
    // Astra's review: the proof is not spent by the refusal. The next beat
    // tries again and, once the disk takes it, the next start is idle instead
    // of counting a good start as a failed one.
    std::fs::remove_dir(&path).unwrap();
    mark_boot_healthy();
    assert!(WATCHING.lock().unwrap().is_none(), "written at the retry: not watched any more");
    let retried = serde_json::from_str::<BootHealth>(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert!(retried.healthy);
    assert_eq!(start(Some(&retried)), BootHealthDecision::Idle);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn boot_health_tells_healthy_unconfirmed_and_recovery_unavailable_apart() {
    let first = watched(start(None));
    // Healthy: idle.
    let healthy = BootHealth { healthy: true, unhealthy_starts: 0, ..first.clone() };
    assert_eq!(start(Some(&healthy)), BootHealthDecision::Idle);
    // Unconfirmed: counted again.
    assert_eq!(watched(start(Some(&first))).unhealthy_starts, 2);
    // Recovery could not start once: NOT healthy, counting begins again,
    // and two more failed starts try the rollback once more.
    let failed = BootHealth { unhealthy_starts: 2, ..first.clone() };
    let once = recovery_unavailable_marker(failed, "rollback-failed");
    assert!(!once.healthy);
    assert_eq!((once.unhealthy_starts, once.recovery_unavailable, once.stage.as_str()), (0, 1, "rollback-failed"));
    let again = watched(start(Some(&once)));
    assert_eq!((again.unhealthy_starts, again.recovery_unavailable), (1, 1));
    let second_failure = BootHealth { unhealthy_starts: 2, ..again };
    assert!(matches!(start(Some(&second_failure)), BootHealthDecision::RollBack(_)));
    // At the bound: told apart, nothing more tried for this attempt.
    let twice = recovery_unavailable_marker(second_failure, "rollback-unavailable");
    assert_eq!(start(Some(&twice)), BootHealthDecision::RecoveryUnavailable { attempts: 2 });
    // A new install attempt is a new count: a controlled new try.
    let mut reinstall = COMMITTED.to_vec();
    reinstall[2] = "mutex=Local\\Codevalanche.Installer.5151.888";
    let fresh = watched(decide(&journal(&reinstall), "0.2.9500", true, false, Some(&twice), NOW));
    assert_eq!((fresh.unhealthy_starts, fresh.recovery_unavailable), (1, 0));
    // A marker written before this field reads as zero.
    let old = serde_json::to_value(&first).unwrap();
    let mut old = old.as_object().unwrap().clone();
    old.remove("recoveryUnavailable");
    let parsed: BootHealth = serde_json::from_value(serde_json::Value::Object(old)).unwrap();
    assert_eq!(parsed.recovery_unavailable, 0);
}

#[test]
fn boot_health_journal_event_matches_the_installer() {
    let nsh = include_str!("../../../installer-rollback.nsh").replace("\r\n", "\n");
    // ReadJournal reopens the attempt on the event this module appends.
    let branch_start = nsh
        .find(&format!("${{ElseIf}} $1 == \"{BOOT_FAILED_EVENT}\"\n"))
        .unwrap_or_else(|| panic!("installer-rollback.nsh must read {BOOT_FAILED_EVENT}"));
    let branch_body = &nsh[branch_start..];
    let branch_body = &branch_body[..branch_body[1..].find("${ElseIf}").map_or(branch_body.len(), |end| end + 1)];
    let statements: Vec<&str> = branch_body
        .lines()
        .skip(1)
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with(';'))
        .collect();
    assert_eq!(
        statements,
        ["StrCpy $CvJState \"armed\"", "StrCpy $CvJBootFailed 1"],
        "installer-rollback.nsh must read {BOOT_FAILED_EVENT} as armed"
    );
    // The "armed" this module appends after it (for readers released before
    // W6) must not forget what the committed attempt moved: only a first
    // "armed" resets.
    let armed_start = nsh.find("${If} $1 == \"armed\"\n").expect("ReadJournal reads armed");
    let armed_end = armed_start + nsh[armed_start..].find("${ElseIf} $1 == \"committed\"").unwrap();
    let armed_body = &nsh[armed_start..armed_end];
    let reopened = armed_body.find("${If} $CvJBootFailed == 1").expect("armed after boot-failed is told apart");
    let otherwise = armed_body.find("${Else}").expect("the reset is the other branch");
    let reset = armed_body.find("StrCpy $CvJMoving \"|\"").expect("a first armed still resets");
    assert!(reopened < otherwise && otherwise < reset, "{armed_body}");
    assert!(nsh.contains("StrCpy $CvJBootFailed 0"), "every read starts with no boot failure");
    // A committed update keeps the previous version (and its executor) for this module.
    let start = nsh.find("Function CodevalancheDesktopAfterSuccess").unwrap();
    let end = start + nsh[start..].find("FunctionEnd").unwrap();
    let after_success = &nsh[start..end];
    assert!(!after_success.contains("codevalancheDesktopRemoveUpdateAside"), "{after_success}");
    assert!(!after_success.contains("Delete"), "{after_success}");
}

/// Astra's review (plan U2): the person closes the app twice from the Welcome, before choosing
/// Guest or signing in. Those starts waited for a person, they did not fail: the next start is
/// not a rollback. A start that went past the choice and then failed still counts.
#[test]
fn boot_health_does_not_count_a_start_that_waited_on_the_welcome() {
    let on_welcome = |marker: BootHealth| BootHealth { stage: AWAITING_CHOICE.to_owned(), ..marker };
    let first = on_welcome(watched(start(None)));
    let second = on_welcome(watched(start(Some(&first))));
    assert_eq!(second.unhealthy_starts, 1, "the first Welcome start gave its count back");
    let third = watched(start(Some(&second)));
    assert_eq!(third.unhealthy_starts, 1, "no rollback after two closes from the Welcome");
    // Past the choice, the next document records its own stage: a failed start counts again.
    let failed = BootHealth { stage: "studio-document".to_owned(), ..third };
    let fourth = watched(start(Some(&failed)));
    assert_eq!(fourth.unhealthy_starts, 2);
    let failed_again = BootHealth { stage: "studio-document".to_owned(), ..fourth };
    assert!(matches!(start(Some(&failed_again)), BootHealthDecision::RollBack(_)), "two real failures still roll back");
}

/// Astra's reverification (4 Dec 2026): closing the window says nothing about whether Studio
/// worked. A loaded Studio document that stays black, closed twice with X, still asks for the
/// recovery at the next start; a working Studio proves itself by its ready word instead, and
/// a watch that is proven healthy is not counted at all.
#[test]
fn boot_health_counts_two_closes_of_a_black_studio_and_never_a_proven_one() {
    let on_studio = |marker: BootHealth| BootHealth { stage: "studio-document".to_owned(), ..marker };
    let first = on_studio(watched(start(None)));
    let second = on_studio(watched(start(Some(&first))));
    assert_eq!(second.unhealthy_starts, 2);
    assert!(matches!(start(Some(&second)), BootHealthDecision::RollBack(_)), "two black windows closed with X roll back");
    let proven = BootHealth { healthy: true, ..on_studio(watched(start(None))) };
    assert!(matches!(start(Some(&proven)), BootHealthDecision::Idle), "a proven start is never counted, however it was closed");
}

/// FROZEN: `BootHealth` as the installed `.27` reads it (source
/// af2531a1222443a97865e452f680d50942e0a80f). Never edit to follow the current code.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct BootHealth27 {
    schema: String,
    version: String,
    attempt: String,
    restored_version: String,
    unhealthy_starts: u32,
    stage: String,
    error: String,
    healthy: bool,
}

/// Plan .28 (3 Dec 2026): after a rollback to `.27`, `.27` must read every marker this build
/// writes, and never read one this build did not prove as "healthy".
#[test]
fn rollback_27_reads_every_marker_this_build_writes() {
    let watching = watched(start(None));
    let healthy = BootHealth { healthy: true, unhealthy_starts: 0, stage: "healthy".into(), ..watching.clone() };
    let unavailable = recovery_unavailable_marker(BootHealth { unhealthy_starts: 2, ..watching.clone() }, "rollback-failed");
    // Plan U2: a start that waited on the Welcome is written with its own stage.
    let on_welcome = BootHealth { stage: AWAITING_CHOICE.to_owned(), ..watching.clone() };
    for (name, marker) in [("watching", &watching), ("healthy", &healthy), ("recovery-unavailable", &unavailable), ("awaiting-choice", &on_welcome)] {
        let text = serde_json::to_string(marker).unwrap();
        let theirs: BootHealth27 = serde_json::from_str(&text).unwrap_or_else(|error| panic!(".27 cannot read the {name} marker: {error}"));
        assert_eq!(theirs.healthy, marker.healthy, "{name}: .27 reads the same verdict");
        assert_eq!(theirs.unhealthy_starts, marker.unhealthy_starts, "{name}");
        assert_eq!(theirs.schema, HEALTH_SCHEMA, "{name}: the schema .27 checks");
    }
}

#[test]
fn the_initial_boot_rollback_and_following_launches_share_a_durable_budget() {
    let dir = tempfile::tempdir().unwrap();
    let journal = journal(COMMITTED);
    let path = dir.path().join(JOURNAL_FILE);
    std::fs::write(&path, COMMITTED.join("\r\n") + "\r\n").unwrap();
    let two = BootHealth { unhealthy_starts: 2, ..watched(start(None)) };
    let BootHealthDecision::RollBack(failure) = start(Some(&two)) else { panic!("two failed starts must restore") };
    assert!(matches!(decide(&journal, "0.2.9500", false, false, Some(&two), NOW), BootHealthDecision::RecoveryUnavailable { .. }));
    let mut launches = 0;
    assert_eq!(launch_boot_recovery(dir.path(), &path, &journal, &failure, || { launches += 1; Ok(()) }), Ok(()));
    assert_eq!(launches, 1);
    assert_eq!(parse_journal(&std::fs::read_to_string(&path).unwrap()).state, JournalState::Armed);
    let attempt = recovery::recovery_attempt_id(&journal);
    assert!(recovery::claim_recovery_launch(dir.path(), &attempt));
    assert!(recovery::claim_recovery_launch(dir.path(), &attempt));
    assert_eq!(launch_boot_recovery(dir.path(), &path, &journal, &failure, || panic!("fourth process")), Err("recovery-budget"));
    assert_eq!(launch_boot_recovery(&dir.path().join("missing"), &path, &journal, &failure, || panic!("uncounted launch")), Err("recovery-budget"));
}
