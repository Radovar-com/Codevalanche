//! Update rollback, boot side: `install_rollback_recovery.rs` is the unit
//! under test. The journal texts below are exactly what installer-rollback.nsh
//! appends (CRLF, details before their event).

use std::path::Path;

use super::*;

fn journal(lines: &[&str]) -> Journal {
    parse_journal(&lines.iter().map(|line| format!("{line}\r\n")).collect::<String>())
}

const ARMED: &[&str] = &[
    "from=0.2.9179",
    "to=0.2.9180",
    "mutex=Local\\Codevalanche.Installer.4242.123456",
    "armed",
    "provider=snapshot",
    "revoked",
    "moving=Codevalanche.exe",
    "moved=Codevalanche.exe",
];

#[test]
fn rollback_journal_details_belong_to_the_event_after_them() {
    let parsed = journal(ARMED);
    assert_eq!(parsed.state, JournalState::Armed);
    assert_eq!(parsed.from, "0.2.9179");
    assert_eq!(parsed.to, "0.2.9180");
    assert_eq!(parsed.mutex, "Local\\Codevalanche.Installer.4242.123456");
    assert_eq!(parsed.provider, "snapshot");
    assert_eq!(parsed.last, "moved=Codevalanche.exe");
}

#[test]
fn rollback_journal_without_armed_moved_nothing() {
    // A crash between the detail lines and "armed": nothing was moved yet.
    let parsed = journal(&["from=0.2.9179", "to=0.2.9180", "mutex=Local\\Codevalanche.Installer.1.2"]);
    assert_eq!(parsed.state, JournalState::NotArmed);
    assert_eq!(boot_decision(parsed.state, false, true), BootDecision::Continue);
    assert_eq!(last_install(&parsed), None);
}

#[test]
fn rollback_journal_terminal_states_and_their_notice() {
    let mut lines = ARMED.to_vec();
    lines.extend(["writing", "reason=postinstall-verify", "failed", "rb=begin", "rb=resources", "rb=provider"]);
    lines.extend(["rb=registry", "rb=exe", "reason=postinstall-verify", "provider=restored", "residue=", "rolled-back"]);
    let parsed = journal(&lines);
    assert_eq!(parsed.state, JournalState::RolledBack);
    assert_eq!(parsed.provider, "restored");
    assert_eq!(parsed.residue, "");
    assert_eq!(
        last_install(&parsed),
        Some(LastInstall {
            outcome: "rolled_back",
            target_version: "0.2.9180".into(),
            restored_version: "0.2.9179".into(),
            reason: "postinstall-verify".into(),
        })
    );
    let notice = serde_json::to_value(last_install(&parsed).unwrap()).unwrap();
    assert_eq!(
        notice,
        serde_json::json!({
            "outcome": "rolled_back",
            "targetVersion": "0.2.9180",
            "restoredVersion": "0.2.9179",
            "reason": "postinstall-verify",
        })
    );

    let mut incomplete = ARMED.to_vec();
    incomplete.extend(["reason=interrupted:moved=resources;restore:Codevalanche.exe", "rb-incomplete"]);
    let parsed = journal(&incomplete);
    assert_eq!(parsed.state, JournalState::Incomplete);
    assert_eq!(last_install(&parsed).unwrap().outcome, "incomplete");

    let mut committed = ARMED.to_vec();
    committed.extend(["writing", "committed"]);
    let parsed = journal(&committed);
    assert_eq!(parsed.state, JournalState::Committed);
    assert_eq!(last_install(&parsed), None);
}

#[test]
fn rollback_journal_a_resumed_rollback_after_incomplete_ends_terminal() {
    let mut lines = ARMED.to_vec();
    lines.extend(["reason=x", "rb-incomplete", "rb=begin", "rb=exe", "reason=x", "provider=restored", "residue=", "rolled-back"]);
    assert_eq!(journal(&lines).state, JournalState::RolledBack);
}

#[test]
fn rollback_journal_ignores_unknown_and_blank_lines() {
    let parsed = parse_journal("\r\n\r\nnotice=dialog-suppressed\r\nsomething\r\nfrom=1\r\narmed\r\n\r\n");
    assert_eq!(parsed.state, JournalState::Armed);
    assert_eq!(parsed.from, "1");
    assert_eq!(parsed.last, "armed");
}

#[test]
fn rollback_boot_decision_table() {
    use BootDecision::*;
    use JournalState::*;
    for state in [NotArmed, Committed, RolledBack] {
        for alive in [false, true] {
            for executor in [false, true] {
                assert_eq!(boot_decision(state, alive, executor), Continue, "{state:?} {alive} {executor}");
            }
        }
    }
    for state in [Armed, Incomplete] {
        // The installer or a recovery still works on it: never race it.
        assert_eq!(boot_decision(state, true, true), Defer, "{state:?}");
        assert_eq!(boot_decision(state, true, false), Defer, "{state:?}");
        // Interrupted and nobody finishing it: the executor does.
        assert_eq!(boot_decision(state, false, true), Recover, "{state:?}");
        // No executor: nothing can finish it from here.
        assert_eq!(boot_decision(state, false, false), Continue, "{state:?}");
    }
}

#[test]
fn rollback_recovery_mutex_is_derived_from_the_installer_mutex_only() {
    assert_eq!(
        recovery_mutex_name("Local\\Codevalanche.Installer.4242.123456").as_deref(),
        Some("Local\\Codevalanche.Recovery.4242.123456")
    );
    assert_eq!(recovery_mutex_name("Local\\Codevalanche.Installer."), None);
    assert_eq!(recovery_mutex_name("Global\\Something.Else"), None);
    assert_eq!(recovery_mutex_name(""), None);
    // No journaled mutex => not alive (and no OS call is made for a foreign name).
    assert!(!installer_alive(""));
    assert!(!installer_alive("Global\\Something.Else"));
}

#[test]
fn rollback_recovery_launch_is_the_executor_beside_the_old_payload_without_app_env() {
    let launch = recovery_launch(
        Path::new(r"C:\Users\p\AppData\Local\Programs\Codevalanche"),
        Path::new(r"C:\Users\p\AppData\Local\Temp"),
        [
            "PATH".to_owned(),
            "CODEVALANCHE_INSTALL_ON_QUIT_EVENT".to_owned(),
            "Codevalanche_Desktop_Profile".to_owned(),
            "CODEVALANCHE_INSTALL_ON_QUIT_EVENT".to_owned(),
            "APPDATA".to_owned(),
        ],
    );
    assert_eq!(
        launch.program,
        Path::new(r"C:\Users\p\AppData\Local\Programs\Codevalanche")
            .join(".cvprev").join("setup.exe")
    );
    assert_eq!(launch.args, ["/S", "/ROLLBACK", "/R"]);
    assert!(!launch.args.iter().any(|arg| arg.starts_with("/D=")), "the executor derives its install dir");
    assert_eq!(launch.current_dir, Path::new(r"C:\Users\p\AppData\Local\Temp"));
    assert_eq!(
        launch.removed_env,
        ["CODEVALANCHE_INSTALL_ON_QUIT_EVENT", "Codevalanche_Desktop_Profile"]
    );
}

#[test]
fn rollback_journal_names_match_the_installer() {
    let nsh = [
        include_str!("../../../installer-rollback.nsh"),
        include_str!("../../../installer-rollback-restore.nsh"),
    ]
    .concat();
    assert!(nsh.contains(&format!("!define CODEVALANCHE_DESKTOP_UPDATE_JOURNAL \"{JOURNAL_FILE}\"")));
    assert!(nsh.contains("!define CODEVALANCHE_DESKTOP_UPDATE_MUTEX_PREFIX \"Local\\Codevalanche.Installer.\""));
    assert!(nsh.contains("!define CODEVALANCHE_DESKTOP_UPDATE_RECOVERY_PREFIX \"Local\\Codevalanche.Recovery.\""));
    assert!(nsh.contains("\"$INSTDIR\\.cvprev\\setup.exe\" /S /ROLLBACK /R"));
    for event in ["\"armed\"", "\"committed\"", "\"rolled-back\"", "\"rb-incomplete\"", "\"writing\""] {
        assert!(nsh.contains(&format!("codevalancheDesktopJournal {event}")), "{event}");
    }
    for key in ["from=", "to=", "mutex=", "reason=", "provider=", "residue="] {
        assert!(nsh.contains(&format!("codevalancheDesktopJournal \"{key}")), "{key}");
    }
}

#[cfg(windows)]
#[test]
fn rollback_installer_alive_reads_a_live_mutex_and_its_recovery_twin() {
    use windows_sys::Win32::Foundation::{CloseHandle, TRUE};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let suffix = format!(
        "test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default()
    );
    let installer = format!("Local\\Codevalanche.Installer.{suffix}");
    let recovery = format!("Local\\Codevalanche.Recovery.{suffix}");
    assert!(!installer_alive(&installer));
    for held in [&installer, &recovery] {
        let name = wide(held);
        // SAFETY: `name` is NUL-terminated and outlives the call.
        let handle = unsafe { CreateMutexW(std::ptr::null(), TRUE, name.as_ptr()) };
        assert!(!handle.is_null());
        assert!(installer_alive(&installer), "{held}");
        // SAFETY: the handle was just returned and is closed once.
        unsafe { CloseHandle(handle) };
        assert!(!installer_alive(&installer), "{held} released");
    }
}

#[test]
fn rollback_recovery_stops_retrying_at_launch_after_three_incomplete_rollbacks() {
    let twice = journal(&["armed", "rb-incomplete", "rb-incomplete"]);
    assert_eq!(twice.incomplete_attempts, 2);
    assert!(!recovery_exhausted(&twice));
    let thrice = journal(&["armed", "rb-incomplete", "rb-incomplete", "rb-incomplete"]);
    assert!(recovery_exhausted(&thrice));
    assert_eq!(boot_decision(thrice.state, false, !recovery_exhausted(&thrice)), BootDecision::Continue);
    let finished = journal(&["armed", "rb-incomplete", "rb-incomplete", "rb-incomplete", "rolled-back"]);
    assert!(!recovery_exhausted(&finished));
}

// ----- rollback phase 2: `lastInstall` in updates.getState -------------------

fn rolled_back_journal(mutex: &str) -> Journal {
    let mut lines: Vec<&str> = ARMED.iter().copied().filter(|line| !line.starts_with("mutex=")).collect();
    lines.insert(2, mutex);
    lines.extend(["writing", "reason=postinstall-verify", "failed", "rb=begin", "rb=exe"]);
    lines.extend(["reason=postinstall-verify", "provider=restored", "residue=", "rolled-back"]);
    journal(&lines)
}

#[test]
fn rollback_same_release_matches_the_artifact_version_to_the_installer_version() {
    assert!(same_release("0.2.9245", "0.2.9245"));
    assert!(same_release("0.2.9245-dev-c6c26d44dd50", "0.2.9245"));
    assert!(same_release("0.2.9245+build.1", "0.2.9245"));
    assert!(!same_release("0.2.92451", "0.2.9245"), "a longer number is another release");
    assert!(!same_release("0.2.9180", "0.2.9179"));
    assert!(!same_release("0.2.9179", ""), "an unknown recorded version matches nothing");
}

#[test]
fn rollback_matches_a_numbered_build_without_matching_another_build_of_its_release() {
    let running = "1.1.77-stable-c91e485acf54+12";
    assert!(same_release(running, "1.1.77+12"));
    assert!(same_release(running, "1.1.77.12"));
    assert!(same_release("1.1.77+12", "1.1.77.12"));
    assert!(!same_release(running, "1.1.77+11"));
    assert!(!same_release(running, "1.1.77"));
    assert!(!same_release("1.1.77-stable-19a17aa59fbb", "1.1.77+12"));
    assert!(!same_release(running, "1.1.76+12"));
}

#[test]
fn rollback_last_install_reports_a_rollback_to_the_restored_build_only() {
    let parsed = rolled_back_journal(r"mutex=Local\Codevalanche.Installer.4242.123456");
    assert_eq!(
        journal_last_install(&parsed, "0.2.9179-dev-c6c26d44dd50"),
        Some(serde_json::json!({
            "outcome": "rolled_back",
            "targetVersion": "0.2.9180",
            "restoredVersion": "0.2.9179",
            "reason": "postinstall-verify",
            "attemptId": "journal-4242.123456",
        }))
    );
    // The build the update tried to install (or any other) does not claim it.
    assert_eq!(journal_last_install(&parsed, "0.2.9180"), None);
    assert_eq!(journal_last_install(&parsed, "0.2.9178"), None);

    // An incomplete rollback is reported by whichever build opened.
    let mut incomplete = ARMED.to_vec();
    incomplete.extend(["reason=interrupted", "rb-incomplete"]);
    let incomplete = journal_last_install(&journal(&incomplete), "0.2.9180").expect("incomplete is reported");
    assert_eq!(incomplete["outcome"], "incomplete");
    assert_eq!(incomplete["restoredVersion"], "0.2.9179");

    // A commit the installer could not clean up yet: the new build's success.
    let mut committed = ARMED.to_vec();
    committed.extend(["writing", "committed"]);
    let committed = journal(&committed);
    let succeeded = journal_last_install(&committed, "0.2.9180-dev-1").expect("success is reported");
    assert_eq!(succeeded["outcome"], "succeeded");
    assert_eq!(succeeded["targetVersion"], "0.2.9180");
    assert_eq!(succeeded["restoredVersion"], "");
    assert_eq!(journal_last_install(&committed, "0.2.9179"), None);

    // Still running, or nothing moved: no outcome yet.
    assert_eq!(journal_last_install(&journal(ARMED), "0.2.9179"), None);
    assert_eq!(journal_last_install(&journal(&["from=0.2.9179", "to=0.2.9180"]), "0.2.9179"), None);
}

#[test]
fn rollback_last_install_names_each_attempt_and_reports_nothing_it_cannot_bound() {
    let first = journal_last_install(&rolled_back_journal(r"mutex=Local\Codevalanche.Installer.1.2"), "0.2.9179").unwrap();
    let second = journal_last_install(&rolled_back_journal(r"mutex=Local\Codevalanche.Installer.3.4"), "0.2.9179").unwrap();
    assert_ne!(first["attemptId"], second["attemptId"], "a second failure of the same update shows again");
    for mutex in ["mutex=", r"mutex=Global\Other.1.2", r"mutex=Local\Codevalanche.Installer.a b"] {
        let reported = journal_last_install(&rolled_back_journal(mutex), "0.2.9179").unwrap();
        assert_eq!(reported["attemptId"], "journal", "{mutex}");
    }
    // A version outside the contract's alphabet is not reported at all.
    let mut odd = ARMED.to_vec();
    odd[0] = "from=0.2 9179";
    odd.push("rolled-back");
    assert_eq!(journal_last_install(&journal(&odd), "0.2 9179"), None);
    // The reason is bounded and carries no control characters.
    let long = format!("reason={}\u{7}", "x".repeat(400));
    let mut noisy = ARMED.to_vec();
    noisy.extend([long.as_str(), "rolled-back"]);
    let reported = journal_last_install(&journal(&noisy), "0.2.9179").unwrap();
    assert_eq!(reported["reason"].as_str().unwrap().len(), 256);
}

#[test]
fn rollback_last_install_success_comes_from_the_reconciled_audit() {
    let audited = AuditedOutcome {
        sequence: 7,
        to_version: "0.2.9245-dev-c6c26d44dd50".into(),
        reason: "install_succeeded:running_0.2.9245-dev-c6c26d44dd50".into(),
    };
    assert_eq!(
        audited_last_install(&audited, "0.2.9245-dev-c6c26d44dd50"),
        Some(serde_json::json!({
            "outcome": "succeeded",
            "targetVersion": "0.2.9245-dev-c6c26d44dd50",
            "restoredVersion": "",
            "reason": "install_succeeded:running_0.2.9245-dev-c6c26d44dd50",
            "attemptId": "audit-7",
        }))
    );
    assert_eq!(audited_last_install(&audited, "0.2.9246"), None, "another build's success");
    let mismatch = AuditedOutcome { reason: "install_version_mismatch:running_0.2.9179".into(), ..audited };
    assert_eq!(audited_last_install(&mismatch, "0.2.9245-dev-c6c26d44dd50"), None);
}

#[test]
fn rollback_last_install_state_without_a_journal_or_an_audit_is_null() {
    let directory = tempfile::tempdir().expect("tempdir");
    assert_eq!(last_install_state(directory.path(), "0.2.0"), serde_json::Value::Null);
}

/// #173: a second launch used to log `main.start` and could start a restore
/// under the instance running from this install, before the single-instance
/// plugin handed it over.
#[test]
fn rollback_second_launch_never_starts_a_restore_under_the_running_instance() {
    assert_eq!(launch_decision(BootDecision::Recover, true), BootDecision::Continue);
    assert_eq!(launch_decision(BootDecision::Recover, false), BootDecision::Recover);
    // A live installer still sends every launch away; that only ever exits.
    assert_eq!(launch_decision(BootDecision::Defer, true), BootDecision::Defer);
    assert_eq!(launch_decision(BootDecision::Continue, true), BootDecision::Continue);
}

#[cfg(windows)]
#[test]
fn rollback_second_launch_is_seen_only_while_an_instance_holds_the_lock_and_its_window() {
    use windows_sys::Win32::Foundation::{CloseHandle, TRUE};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, WNDCLASSW,
    };
    let identifier = format!(
        "com.codevalanche.test-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default()
    );
    let [mutex, class, window] = single_instance_names(&identifier);
    assert!(!instance_holds_single_instance_lock(&identifier), "nothing runs");

    let mutex = wide(&mutex);
    // SAFETY: `mutex` is NUL-terminated and outlives the call.
    let held = unsafe { CreateMutexW(std::ptr::null(), TRUE, mutex.as_ptr()) };
    assert!(!held.is_null());
    assert!(
        !instance_holds_single_instance_lock(&identifier),
        "the lock alone: nothing to hand a launch to yet, so the boot goes on as before"
    );

    let (class, window) = (wide(&class), wide(&window));
    let registered = WNDCLASSW {
        style: 0,
        lpfnWndProc: Some(DefWindowProcW),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: std::ptr::null_mut(),
        hIcon: std::ptr::null_mut(),
        hCursor: std::ptr::null_mut(),
        hbrBackground: std::ptr::null_mut(),
        lpszMenuName: std::ptr::null(),
        lpszClassName: class.as_ptr(),
    };
    // SAFETY: a fully initialized class whose name outlives the call.
    assert_ne!(unsafe { RegisterClassW(&registered) }, 0);
    // SAFETY: NUL-terminated names that outlive the call; a hidden, unowned window.
    let target = unsafe {
        CreateWindowExW(
            0,
            class.as_ptr(),
            window.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null(),
        )
    };
    assert!(!target.is_null(), "{}", std::io::Error::last_os_error());
    assert!(instance_holds_single_instance_lock(&identifier), "lock and window: this launch is handed over");

    // SAFETY: the window and the handle were created above and are released once.
    unsafe { DestroyWindow(target) };
    assert!(!instance_holds_single_instance_lock(&identifier), "an instance on its way out takes nothing over");
    unsafe { CloseHandle(held) };
    assert!(!instance_holds_single_instance_lock(&identifier));
}

#[test]
fn rollback_second_launch_probe_reads_the_names_this_app_and_plugin_use() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../../tauri.conf.json")).expect("tauri.conf.json");
    assert_eq!(config["identifier"], serde_json::json!(SINGLE_INSTANCE_IDENTIFIER));
    assert_eq!(single_instance_names("app"), ["app-sim", "app-sic", "app-siw"]);
    // The locked 2.5 plugin's Windows setup still uses {id}-sim/-sic/-siw
    // (reviewed in tauri-plugin-single-instance 2.5.4). Re-read another minor.

    let lock = include_str!("../../../Cargo.lock");
    let entry = lock
        .find(r#"name = "tauri-plugin-single-instance""#)
        .map(|at| &lock[at..])
        .expect("the plugin is locked");
    assert!(
        entry.lines().nth(1).is_some_and(|line| line.starts_with(r#"version = "2.5."#)),
        "{}",
        entry.lines().nth(1).unwrap_or_default()
    );
}

#[test]
fn recovery_spawn_failure_does_not_consume_the_boot() {
    let install = tempfile::tempdir().expect("install");
    let executable = install.path().join(if cfg!(windows) { "boot-probe.exe" } else { "boot-probe" });
    std::fs::copy(std::env::current_exe().expect("test binary"), &executable).expect("copy boot probe");
    std::fs::create_dir(install.path().join(ASIDE_DIR)).expect("aside");
    // Present but not executable on either Windows or Unix.
    std::fs::write(install.path().join(ASIDE_DIR).join(EXECUTOR_FILE), b"truncated executor").expect("executor");
    std::fs::write(install.path().join(JOURNAL_FILE), ARMED.join("\r\n")).expect("journal");
    let continued = install.path().join("boot-continued");
    for _ in 0..2 {
        let output = std::process::Command::new(&executable)
            .args(["--exact", "commands::authorities::install_rollback_recovery::tests::recovery_boot_probe", "--nocapture"])
            .env("CREATOR_RECOVERY_PROBE", &continued)
            .output().expect("run boot probe");
        assert!(output.status.success(), "{output:?}");
        assert!(continued.is_file(), "failed spawn exited before normal boot: {output:?}");
        std::fs::remove_file(&continued).expect("reset probe");
    }
    assert_eq!(parse_journal(&std::fs::read_to_string(install.path().join(JOURNAL_FILE)).unwrap()).state, JournalState::Armed);
}

#[test]
fn recovery_boot_probe() {
    let Some(continued) = std::env::var_os("CREATOR_RECOVERY_PROBE") else { return };
    recover_interrupted_update_at_boot();
    std::fs::write(continued, b"continued").expect("normal boot reached");
}

#[cfg(windows)]
#[test]
fn a_sharing_violation_during_recovery_spawn_does_not_consume_the_boot() {
    use std::os::windows::fs::OpenOptionsExt as _;
    let install = tempfile::tempdir().unwrap();
    let executable = install.path().join("boot-probe.exe");
    std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
    std::fs::create_dir(install.path().join(ASIDE_DIR)).unwrap();
    let executor = install.path().join(ASIDE_DIR).join(EXECUTOR_FILE);
    std::fs::copy(&executable, &executor).unwrap();
    std::fs::write(install.path().join(JOURNAL_FILE), ARMED.join("\r\n")).unwrap();
    let locked = std::fs::OpenOptions::new().read(true).share_mode(0).open(&executor).unwrap();
    let continued = install.path().join("boot-continued");
    let output = std::process::Command::new(&executable)
        .args(["--exact", "commands::authorities::install_rollback_recovery::tests::recovery_boot_probe"])
        .env("CREATOR_RECOVERY_PROBE", &continued).output().unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(continued.is_file(), "locked executor swallowed boot: {output:?}");
    drop(locked);
}

#[test]
fn successful_recovery_spawn_still_defers_normal_boot() {
    let install = tempfile::tempdir().unwrap();
    let executable = install.path().join(if cfg!(windows) { "boot-probe.exe" } else { "boot-probe" });
    std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
    std::fs::create_dir(install.path().join(ASIDE_DIR)).unwrap();
    // A valid test executable proves spawn success without running an installer.
    // Its unsupported /S argument makes that child terminate immediately.
    std::fs::copy(&executable, install.path().join(ASIDE_DIR).join(EXECUTOR_FILE)).unwrap();
    std::fs::write(install.path().join(JOURNAL_FILE), ARMED.join("\r\n")).unwrap();
    let continued = install.path().join("boot-continued");
    // #173: while the app itself runs (it holds the single-instance lock, as on a
    // working PC), the launch is handed to it and no recovery starts under it. The
    // probe sees the same lock, so this case checks whichever rule applies now.
    let app_running = another_instance_takes_this_launch();
    let output = std::process::Command::new(&executable)
        .args(["--exact", "commands::authorities::install_rollback_recovery::tests::recovery_boot_probe", "--nocapture"])
        .env("CREATOR_RECOVERY_PROBE", &continued).output().unwrap();
    assert!(output.status.success(), "{output:?}");
    let started = String::from_utf8_lossy(&output.stderr).contains("\"outcome\":\"started\"");
    if app_running && another_instance_takes_this_launch() {
        assert!(continued.exists() && !started, "a running app takes the launch; no recovery starts under it: {output:?}");
        eprintln!("the app is running here: the started-recovery branch was not exercised");
    } else {
        assert!(!continued.exists(), "normal boot ran under a started recovery");
        assert!(started, "{output:?}");
    }
}

/// Update risk 1 (audit 8 Nov 2026): an executor that dies before writing any
/// journal line left `armed` behind, and EVERY later launch started it again
/// and exited without a window. Each attempt now gets at most
/// MAX_RECOVERY_LAUNCHES recovery launches; then the app starts.
#[test]
fn a_recovery_that_never_writes_is_started_at_most_three_times_per_attempt() {
    let dir = tempfile::tempdir().unwrap();
    let attempt = recovery_attempt_id(&journal(ARMED));
    let claims: Vec<bool> = (0..5).map(|_| claim_recovery_launch(dir.path(), &attempt)).collect();
    assert_eq!(claims, vec![true, true, true, false, false]);
    // The journal still says armed, so the boot decision alone would recover
    // again: the ledger is what ends the loop.
    assert_eq!(boot_decision(JournalState::Armed, false, true), BootDecision::Recover);
}

#[test]
fn a_new_update_attempt_gets_its_own_recovery_count() {
    let dir = tempfile::tempdir().unwrap();
    for _ in 0..MAX_RECOVERY_LAUNCHES {
        assert!(claim_recovery_launch(dir.path(), "Local\\Codevalanche.Installer.1.1"));
    }
    assert!(!claim_recovery_launch(dir.path(), "Local\\Codevalanche.Installer.1.1"));
    assert!(claim_recovery_launch(dir.path(), "Local\\Codevalanche.Installer.2.2"));
}

#[test]
fn a_damaged_ledger_of_this_attempt_does_not_restart_the_loop() {
    let attempt = "Local\\Codevalanche.Installer.9.9";
    assert_eq!(recovery_launches(Some(&format!("{attempt}\n\0\0\0")), attempt), MAX_RECOVERY_LAUNCHES);
    assert_eq!(recovery_launches(Some("other\n2\n"), attempt), 0);
    assert_eq!(recovery_launches(Some(""), attempt), 0);
    assert_eq!(recovery_launches(None, attempt), 0);
    assert_eq!(recovery_launches(Some(&recovery_ledger_text(attempt, 2)), attempt), 2);
}

#[test]
fn an_unwritable_ledger_starts_the_app_instead_of_an_uncounted_recovery() {
    // Audit 4 Dec 2026: an executor that makes no progress plus a counter that
    // cannot be written used to exit before the window on EVERY launch.
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("no-such-install-dir");
    for _ in 0..5 {
        assert!(!claim_recovery_launch(&missing, "Local\\Codevalanche.Installer.3.3"));
    }
}

#[test]
fn an_attempt_without_a_mutex_is_named_by_its_versions() {
    let parsed = journal(&["from=1.1.35", "to=1.1.36", "armed"]);
    assert_eq!(recovery_attempt_id(&parsed), "1.1.35>1.1.36");
}

#[test]
fn manual_recovery_notice_only_identifies_this_install_and_never_claims_restoration() {
    let current = journal(ARMED);
    let attempt = recovery_attempt_id(&current);
    let notice = manual_install_notice(&current, &current.to, &attempt, "recovery-budget").unwrap();
    assert_eq!(notice["outcome"], "incomplete");
    assert_eq!(notice["restoredVersion"], "");
    assert_eq!(notice["reason"], "manual-recovery:recovery-budget");
    assert!(manual_install_notice(&current, &current.to, "other", "recovery-budget").is_none());
}

/// Cor-U (D's diagnostics): the app logs what the executor it started did in
/// the time it still watches it - an early exit with its code, or still running.
#[cfg(windows)]
#[test]
fn recovery_executor_watch_reports_an_early_exit_code_and_a_running_executor() {
    let system = std::env::var_os("SystemRoot").expect("SystemRoot");
    let system32 = Path::new(&system).join("System32");
    let launch = |program: &str, args: &[&str]| RecoveryLaunch {
        program: system32.join(program),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        current_dir: std::env::temp_dir(),
        removed_env: Vec::new(),
    };
    let mut ended = spawn_recovery(&launch("cmd.exe", &["/d", "/c", "exit 6"])).expect("the executor starts");
    let watched = watch_recovery(&mut ended, EXECUTOR_WATCH);
    assert_eq!(watched["pid"], ended.pid);
    assert_eq!(watched["alive"], false);
    assert_eq!(watched["exitCode"], 6, "the executor's early exit code is reported: {watched}");

    // Ends by itself about two seconds later; the watch stops at its limit.
    let mut running = spawn_recovery(&launch("PING.EXE", &["-n", "3", "127.0.0.1"])).expect("the executor starts");
    let watched = watch_recovery(&mut running, std::time::Duration::from_millis(200));
    assert_eq!(watched["alive"], true, "{watched}");
    assert!(watched["exitCode"].is_null());
    assert!(watched["watchedMs"].as_u64().is_some_and(|ms| (200..2_000).contains(&ms)), "{watched}");
}
