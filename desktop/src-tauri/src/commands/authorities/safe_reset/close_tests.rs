//! A completed Safe Reset closes the app, after its report could be read.
use super::super::{safe_reset, tests::headless_config, *};
use super::tests::{apply_request, plan_id, roots};
use super::*;
use tempfile::tempdir;

/// A stand-in host that answers after `seconds` with a report of the plan it
/// was given. It deletes nothing.
fn slow_host(directory: &tempfile::TempDir, seconds: &str, completed: bool) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let host = directory.path().join(executable_name());
    let report = json!({ "ok": true, "report": { "schemaVersion": 1, "planId": plan_id(),
        "completed": completed, "removed": [], "preserved": [], "refused": [] } });
    std::fs::write(&host, format!("#!/bin/sh\nPATH=/bin:/usr/bin\ncat > /dev/null\nsleep {seconds}\necho '{report}'\n")).unwrap();
    std::fs::set_permissions(&host, std::fs::Permissions::from_mode(0o755)).unwrap();
    dunce::canonicalize(host).unwrap()
}

#[test]
fn a_reset_that_deletes_longer_than_a_preview_may_take_is_not_cut_short() {
    let directory = tempdir().expect("tempdir");
    let authority = |apply_timeout| {
        SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(slow_host(&directory, "0.5", true)),
            timeout: Duration::from_millis(50),
            apply_timeout,
            ..SafeResetConfig::unavailable(roots())
        })
        .invoke("safeReset.apply", &apply_request())
    };
    assert_eq!(authority(Duration::from_secs(30))["ok"], json!(true));
    // One that hangs is still stopped.
    assert_eq!(authority(Duration::from_millis(50))["error"], json!(HOST_TIMEOUT));
}

#[test]
fn only_a_completed_reset_closes_the_app_and_its_report_comes_first() {
    let directory = tempdir().expect("tempdir");
    for completed in [false, true] {
        let (closed, closing) = std::sync::mpsc::channel();
        let closed = Mutex::new(closed);
        let answer = SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(slow_host(&directory, "0", completed)),
            on_applied: close_after_report(Arc::new(move || closed.lock().unwrap().send(()).unwrap()), Duration::from_millis(300), Duration::from_millis(300)),
            ..SafeResetConfig::unavailable(roots())
        })
        .invoke("safeReset.apply", &apply_request());
        assert_eq!(answer["report"]["completed"], json!(completed));
        assert!(closing.try_recv().is_err(), "the app closed before the report was answered");
        assert_eq!(closing.recv_timeout(Duration::from_secs(if completed { 30 } else { 1 })).is_ok(), completed);
    }
}

/// The hold on new agents is the whole process's: one registered reset at a time,
/// and none left behind for other tests.
struct OneRegisteredReset(#[allow(dead_code)] std::sync::MutexGuard<'static, ()>);
fn one_registered_reset() -> OneRegisteredReset {
    static ONE: Mutex<()> = Mutex::new(());
    OneRegisteredReset(ONE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}
impl Drop for OneRegisteredReset {
    fn drop(&mut self) {
        crate::native_composition::agents_owners_host::hold_new_runs(false);
    }
}

/// "Codevalanche will close after a completed reset": the shell's own exit is
/// what the registered reset calls.
#[test]
fn a_completed_safe_reset_closes_the_app() {
    let _alone = one_registered_reset();
    use std::os::unix::fs::PermissionsExt;
    let directory = tempdir().expect("tempdir");
    let root = directory.path().canonicalize().unwrap();
    let plan = "a".repeat(64);
    let report = json!({ "ok": true, "report": { "schemaVersion": 1, "planId": plan, "completed": true,
        "removed": [], "preserved": [], "refused": [] } });
    let host = root.join("runtime/safe-reset").join(safe_reset::executable_name());
    std::fs::create_dir_all(host.parent().unwrap()).unwrap();
    std::fs::write(&host, format!("#!/bin/sh\nPATH=/bin:/usr/bin\ncat > /dev/null\necho '{report}'\n")).unwrap();
    std::fs::set_permissions(&host, std::fs::Permissions::from_mode(0o755)).unwrap();
    let (closed, closing) = std::sync::mpsc::channel();
    let closed = Mutex::new(closed);
    let mut config = headless_config(root.join("profile"));
    config.packaged_runtime_dir = Some(root.join("runtime"));
    config.update_exit = Arc::new(move || { let _ = closed.lock().unwrap().send(()); });
    let authorities = HostAuthorities::default();
    let _registered = register_all(&authorities, config);
    let security = authorities.get(HostGroup::SecurityState).expect("security");
    let answer = security("safeReset.apply", &json!({ "selectedProjectPaths": [], "confirmedPlanId": plan }));
    assert_eq!(answer["ok"], json!(true), "{answer}");
    assert!(crate::native_composition::agents_owners_host::new_runs_held(), "an agent could start in an app that closes");
    assert!(closing.recv_timeout(Duration::from_secs(30)).is_ok(), "the app stayed open");
}

/// A host that deletes the journal and answers with `answer`, or never.
fn deleting_host(directory: &tempfile::TempDir, removes: &std::path::Path, answer: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let host = directory.path().join(executable_name());
    std::fs::write(&host, format!("#!/bin/sh\nPATH=/bin:/usr/bin\ncat > /dev/null\nrm -rf '{}'\n{answer}\n", removes.display())).unwrap();
    std::fs::set_permissions(&host, std::fs::Permissions::from_mode(0o755)).unwrap();
    dunce::canonicalize(host).unwrap()
}

/// Seen in the built app: a reset that stopped after the journal was deleted
/// left the app open, where no agent worked and Quit did nothing.
#[test]
fn a_reset_that_stopped_midway_closes_the_app_and_one_that_deleted_nothing_does_not() {
    let report = |removed: Value| format!("echo '{}'", json!({ "ok": true, "report": { "schemaVersion": 1, "planId": plan_id(),
        "completed": false, "removed": removed, "preserved": [], "refused": [{ "path": "/p", "reason": "delete_failed:32" }] } }));
    let nothing = "keep";
    for (journal, answer, closes) in [
        ("agent-events-v2", report(json!([{ "path": "/p", "reason": "removed" }])), true),
        // The journal moved away, and its files could not all be deleted.
        ("agent-events-v2", report(json!([])), true),
        // The host is cut short: nobody can tell what it deleted.
        ("agent-events-v2", "exec sleep 30".to_owned(), true),
        (nothing, "exec sleep 30".to_owned(), true),
        (nothing, report(json!([])), false),
        (nothing, r#"echo '{"ok":false,"code":"plan_confirmation_mismatch"}'; exit 2"#.to_owned(), false),
    ] {
        let directory = tempdir().expect("tempdir");
        let state = directory.path().canonicalize().unwrap().join("state");
        std::fs::create_dir_all(state.join("agent-events-v2")).unwrap();
        let (told, heard) = std::sync::mpsc::channel();
        let (closed, refused) = (Mutex::new(told.clone()), Mutex::new(told));
        SafeResetAuthorityImpl::new(SafeResetConfig {
            exe_path: Some(deleting_host(&directory, &state.join(journal), &answer)),
            apply_timeout: Duration::from_millis(800),
            on_applied: close_after_report(Arc::new(move || closed.lock().unwrap().send("closed").unwrap()), Duration::ZERO, Duration::ZERO),
            on_refused: Arc::new(move || refused.lock().unwrap().send("agents may start").unwrap()),
            ..SafeResetConfig::unavailable(SafeResetRoots { state_root: state, ..roots() })
        })
        .invoke("safeReset.apply", &apply_request());
        let expected = if closes { "closed" } else { "agents may start" };
        assert_eq!(heard.recv_timeout(Duration::from_secs(30)), Ok(expected), "{journal}: {answer}");
        assert!(heard.recv_timeout(Duration::from_millis(50)).is_err());
    }
}

/// The close saves the last writes first and stays open when it cannot. After
/// a reset there is nothing left to save them into.
#[test]
fn a_close_waits_for_its_last_writes_unless_a_reset_deleted_their_place() {
    let failed = || Err("runtime_truth_unknown".to_owned());
    assert_eq!(hooks::saved_or_reset(failed(), false), failed());
    assert_eq!(hooks::saved_or_reset(Ok(()), false), Ok(()));
    assert_eq!(hooks::saved_or_reset(failed(), true), Ok(()));
}

#[test]
fn the_window_clears_its_storage_only_after_a_reset() {
    let profile = tempfile::tempdir().unwrap();
    assert_eq!(hooks::window_script(profile.path()), "");
    std::fs::write(profile.path().join(".safe-reset-window"), "42").unwrap();
    let script = hooks::window_script(profile.path());
    assert!(script.ends_with("})(\"42\", []);\n\n;"), "{script}");
    std::fs::write(profile.path().join(".safe-reset-window"), "42\nsettings.json\na \"b\"").unwrap();
    let script = hooks::window_script(profile.path());
    assert!(script.ends_with("})(\"42\", [\"settings.json\",\"a \\\"b\\\"\"]);\n\n;"), "{script}");
}

/// The registered reset, not only the class: it asks the agents to stop before
/// its host runs, and lets them start again when nothing was deleted.
#[test]
fn a_registered_reset_holds_new_agents_while_it_runs() {
    let _alone = one_registered_reset();
    let directory = tempdir().expect("tempdir");
    let root = directory.path().canonicalize().unwrap();
    let host = root.join("runtime/safe-reset").join(safe_reset::executable_name());
    std::fs::create_dir_all(host.parent().unwrap()).unwrap();
    // Two pipes: the host says that it runs, and waits to be let go.
    let (runs, go) = (root.join("runs"), root.join("go"));
    assert!(std::process::Command::new("mkfifo").arg(&runs).arg(&go).status().unwrap().success());
    std::fs::write(&host, format!("#!/bin/sh\nPATH=/bin:/usr/bin\ncat > /dev/null\necho now > '{}'\ncat '{}' > /dev/null\necho '{{\"ok\":false,\"code\":\"plan_confirmation_mismatch\"}}'\nexit 2\n", runs.display(), go.display())).unwrap();
    { use std::os::unix::fs::PermissionsExt; std::fs::set_permissions(&host, std::fs::Permissions::from_mode(0o755)).unwrap(); }
    let mut config = headless_config(root.join("profile"));
    config.packaged_runtime_dir = Some(root.join("runtime"));
    let authorities = HostAuthorities::default();
    let _registered = register_all(&authorities, config);
    let security = authorities.get(HostGroup::SecurityState).expect("security");
    let held = crate::native_composition::agents_owners_host::new_runs_held;
    let asked = std::thread::spawn(move || security("safeReset.apply", &json!({ "selectedProjectPaths": [], "confirmedPlanId": "a".repeat(64) })));
    assert_eq!(std::fs::read_to_string(&runs).unwrap(), "now\n");
    assert!(held(), "an agent could start while the reset deletes");
    std::fs::write(&go, "").unwrap();
    assert_eq!(asked.join().unwrap()["error"], json!("plan_confirmation_mismatch"));
    assert!(!held(), "agents stayed held after a reset that deleted nothing");
}

/// The confirmation carries the folders of the list it answers, and only that.
#[test]
fn a_confirmation_carries_the_folders_that_were_shown() {
    use std::os::unix::fs::PermissionsExt;
    let directory = tempdir().expect("tempdir");
    let asked = directory.path().join("asked");
    let host = directory.path().join(executable_name());
    let folder = json!({ "path": "/p/generated-images", "fingerprint": "f1" });
    let mut shown = folder.clone();
    shown["kind"] = json!("directory");
    let plan = json!({ "ok": true, "plan": { "schemaVersion": 1, "planId": plan_id(), "preserved": [], "refused": [],
        "targets": [shown, { "path": "/p/settings.json", "kind": "file", "fingerprint": "f2" }] } });
    std::fs::write(&host, format!("#!/bin/sh\nPATH=/bin:/usr/bin\ncat > '{}'\necho '{plan}'\n", asked.display())).unwrap();
    std::fs::set_permissions(&host, std::fs::Permissions::from_mode(0o755)).unwrap();
    let authority = SafeResetAuthorityImpl::new(SafeResetConfig {
        exe_path: Some(dunce::canonicalize(&host).unwrap()),
        ..SafeResetConfig::unavailable(roots())
    });
    let sent = || serde_json::from_slice::<Value>(&std::fs::read(&asked).unwrap()).unwrap();
    assert_eq!(authority.invoke("safeReset.preview", &json!({ "selectedProjectPaths": [] }))["ok"], json!(true));
    assert!(sent().get("shownFolders").is_none());
    authority.invoke("safeReset.apply", &apply_request());
    assert_eq!(sent()["shownFolders"], json!([folder]));
    authority.invoke("safeReset.apply", &json!({ "selectedProjectPaths": [], "confirmedPlanId": "c".repeat(64) }));
    assert!(sent().get("shownFolders").is_none());
}
