//! Owner, 10 Oct 2026: the quit gate ARMS the install; the exit LAUNCHES it,
//! once, and never over a run the person did not choose to stop.
//! `update_install_on_quit.rs` is the unit under test.

use serde_json::{json, Value};
use tempfile::tempdir;

use super::super::update_handoff::UpdateHandoffAuthority;
use super::*;

#[test]
fn r2_real_native_control_stop_preserves_only_the_armed_idle_quit_cut() {
    let root=tempdir().unwrap();let authority=std::sync::Arc::new(quit_install_authority(root.path()));
    let control=super::super::backend_lifecycle_control::BackendLifecycleControl::new(authority.clone());
    control.rotate_generation("http://127.0.0.1:4567").unwrap();authority.set_activity(idle());
    assert_eq!(authority.arm_install_on_quit_at(&json!({"version":"0.2.0"}),1000,|_,_|Ok(()))["armed"],true);
    control.stop();
    assert_eq!(authority.launch_install_on_quit_at(2000,|_,_|json!({"ok":true,"processId":4242}))["launched"],true);
}

#[cfg(windows)]
#[test]
fn r2_genuine_owned_job_containment_continues_only_the_same_zero_work_quit_seal() {
    use std::time::Duration;
    let node=std::env::var_os("CODEVALANCHE_R2_TEST_NODE").map(std::path::PathBuf::from)
        .or_else(||std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|p|p.join("node.exe")).find(|p|p.is_file())).expect("existing Node runtime");
    let root=tempdir().unwrap();let environment=crate::contained_process::test_child_environment();
    let mut child=crate::contained_process::spawn_contained(&node,&["-e".into(),"setInterval(()=>{},1000)".into()],root.path(),&environment).unwrap();
    let authority=std::sync::Arc::new(quit_install_authority(root.path()));let control=super::super::backend_lifecycle_control::BackendLifecycleControl::new(authority.clone());
    assert!(control.observe_native_process_event(crate::sidecar_supervisor::NativeSidecarLifecycleEvent {sequence:1,ready:true,process_identity:Some(child.identity()),containment:None}));
    let generation=control.rotate_generation("http://127.0.0.1:4567").unwrap()["sidecarGeneration"].as_str().unwrap().to_owned();authority.set_activity(idle());
    assert_eq!(authority.arm_install_on_quit_at(&json!({"version":"0.2.0"}),1000,|_,_|Ok(()))["armed"],true);
    control.stop();let receipt=child.terminate_and_confirm_empty(Duration::from_secs(2)).unwrap();
    assert!(!control.observe_native_process_event(crate::sidecar_supervisor::NativeSidecarLifecycleEvent{sequence:2,ready:false,process_identity:Some(receipt.identity()),containment:Some(receipt)}));
    assert!(authority.activity.lock().unwrap().backend.generation.is_none());
    assert_eq!(authority.register_backend_generation(&generation)["ok"],false,"old generation cannot revive");
    authority.set_global_idle_observer(std::sync::Arc::new(||panic!("Node intentionally ended")));
    assert_eq!(authority.launch_install_on_quit_at(2000,|_,_|json!({"ok":true,"processId":4242}))["launched"],true);
}

#[test]
fn r2_unverified_retirement_or_changed_epoch_never_continues_quit_seal() {
    for changed_epoch in [false,true] {
        let root=tempdir().unwrap();let authority=quit_install_authority(root.path());authority.register_backend_generation("generation-a");authority.set_activity(idle());
        assert_eq!(authority.arm_install_on_quit_at(&json!({"version":"0.2.0"}),1000,|_,_|Ok(()))["armed"],true);
        if changed_epoch {authority.set_activity(idle());authority.stop_backend_generation("generation-a");}else {authority.retire_backend_generation("generation-a");}
        assert_eq!(authority.launch_install_on_quit_at(2000,never_launch)["launched"],false);
    }
}

#[test]
fn r2_held_idle_quit_seal_survives_intentional_node_teardown_without_recapture() {
    let root=tempdir().unwrap();let authority=quit_install_authority(root.path());authority.set_activity(idle());
    assert_eq!(authority.arm_install_on_quit_at(&json!({"version":"0.2.0"}),1000,|_,_|Ok(()))["armed"],true);
    authority.set_global_idle_observer(std::sync::Arc::new(||panic!("Node intentionally gone after teardown")));
    assert_eq!(authority.launch_install_on_quit_at(2000,|_,version|json!({"ok":true,"version":version,"processId":4242})),json!({"launched":true,"version":"0.2.0","processId":4242}));
}

#[test]
fn r2_quit_seal_refuses_late_publication_and_new_queue_reservation() {
    use super::super::update_backend_operations::*;
    let root=tempdir().unwrap();let authority=quit_install_authority(root.path());authority.set_activity(idle());authority.register_backend_generation("generation-a");
    assert_eq!(authority.arm_install_on_quit_at(&json!({"version":"0.2.0"}),1000,|_,_|Ok(()))["armed"],true);
    let publication=json!({"claims":[{"ownerId":"renderer:studio","kind":"agent_run","workId":"late-run"}]});
    assert_eq!(authority.publish_activity(&publication,||panic!("late publication effect"))["error"],"update_restart_quiescing");
    let reserve=OperationRequest {protocol_version:1,generation:"generation-a".into(),operation_id:"queue-after-seal".into(),sequence:0,command:OperationCommand::Reserve{scope:OperationScope{tenant_id:"tenant-a".into(),user_id:"user-a".into(),workspace_id:"workspace-a".into(),conversation_id:"conversation-a".into(),origin:OperationOrigin::Queue,admission_request_id:"admission-a".into(),request_sha256:"a".repeat(64)}}};
    assert_eq!(authority.apply_backend_operation(&reserve)["error"],"update_restart_quiescing");
    assert_eq!(authority.launch_install_on_quit_at(2000,|_,_|json!({"ok":true,"processId":4242}))["launched"],true);
}

#[test]
fn r2_expired_or_failed_quit_arm_releases_own_cut_for_normal_use() {
    for expire in [false,true] {
        let root=tempdir().unwrap();let authority=quit_install_authority(root.path());authority.set_activity(idle());
        let armed=authority.arm_install_on_quit_at(&json!({"version":"0.2.0"}),1000,|_,_|if expire {Ok(())} else {Err(failure("fixture_admission_refused"))});
        if expire {assert_eq!(armed["armed"],true);assert_eq!(authority.launch_install_on_quit_at(61001,never_launch)["reason"],"arm_expired");} else {assert_eq!(armed["ok"],false);}
        assert!(!authority.activity.lock().unwrap().quiescing);
        assert_eq!(authority.publish_activity(&json!({"claims":[]}),||json!({"ok":true}))["ok"],true);
    }
}

#[test]
fn r2_replaced_native_generation_invalidates_the_held_quit_seal() {
    let root=tempdir().unwrap();let authority=quit_install_authority(root.path());authority.set_activity(idle());authority.register_backend_generation("generation-a");
    assert_eq!(authority.arm_install_on_quit_at(&json!({"version":"0.2.0"}),1000,|_,_|Ok(()))["armed"],true);
    let old_cut=authority.activity.lock().unwrap().backend_freeze.as_ref().unwrap().id.clone();
    assert_eq!(authority.thaw_backend_freeze(&old_cut,super::super::update_handoff::InstallDisposition::RuntimeIntact)["ok"],true);
    authority.register_backend_generation("generation-b");
    let epoch=authority.activity.lock().unwrap().epoch;
    let new_cut=authority.begin_backend_freeze(epoch).unwrap();
    assert_eq!(authority.launch_install_on_quit_at(2000,never_launch)["reason"],"update_backend_freeze_stale");
    assert_eq!(authority.activity.lock().unwrap().backend_freeze.as_ref().unwrap().id,new_cut);
}

fn quit_install_authority(root: &std::path::Path) -> UpdateAuthorityImpl {
    use crate::commands::authorities::update_handoff::fixtures::{as_invoker_installer, stage, INSTALLER_NAME};
    use crate::commands::authorities::update_handoff::{HandoffInvocation, ProcessOutput, UpdateHandoffConfig};
    stage(root, "0.2.0", INSTALLER_NAME, &as_invoker_installer());
    let handoff = std::sync::Arc::new(UpdateHandoffAuthority::new(UpdateHandoffConfig {
        user_data_path: root.to_path_buf(),
        packaged_native_dir: None,
        current_version: "0.1.39".to_owned(),
        trusted_signer_pins: None,
        verifier_sha256: None,
        runner: std::sync::Arc::new(|_: &HandoffInvocation| -> ProcessOutput {
            panic!("the install at quit never drives the signed satellite")
        }),
        audit: std::sync::Arc::new(|_, _| Ok(())),
        quiesce: std::sync::Arc::new(|| panic!("the install at quit never quiesces")),
        exit: std::sync::Arc::new(|| panic!("the install at quit never exits the app")),
        clock: std::sync::Arc::new(|| "2026-10-10T10:00:00.000Z".to_owned()),
    }));
    let authority = UpdateAuthorityImpl::new(UpdateConfig {
        proxy_origin: "http://127.0.0.1:9".into(),
        user_data_path: root.to_path_buf(),
        current_version: "0.1.39".into(),
        handoff: Some(handoff),
    });
    authority.set_global_idle_observer(std::sync::Arc::new(|| Ok(json!({"schema":"codevalanche.update-idle@1","status":"idle","liveWorkers":0,"unknownWorkers":0,"runnableQueues":0,"pausedQueues":0,"unknownSources":0}))));
    authority
}

fn idle() -> Value {
    json!({ "activeTaskCount": 0, "kinds": [], "owners": [], "claims": [] })
}

fn one_run() -> Value {
    json!({
        "activeTaskCount": 1, "kinds": ["agent_run"], "owners": ["renderer:studio"],
        "claims": [{ "ownerId": "renderer:studio", "kind": "agent_run", "workId": "run-1" }],
    })
}

fn never_launch(_: &UpdateHandoffAuthority, version: &str) -> Value {
    panic!("{version} was launched when nothing may be")
}

#[test]
fn owner_20261010_an_idle_quit_arms_the_install_and_the_exit_launches_it_exactly_once() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    let authority = quit_install_authority(root.path());
    authority.set_activity(idle());
    let admit = |handoff: &UpdateHandoffAuthority, version: &str| {
        handoff.admit_install_on_quit_in(version, Some(install.path()))
    };
    assert_eq!(
        authority.arm_install_on_quit_at(&json!({ "version": "0.2.0" }), 1_000, admit),
        json!({ "ok": true, "version": "0.2.0", "armed": true })
    );
    let launches = std::sync::Mutex::new(Vec::<String>::new());
    let launch = |handoff: &UpdateHandoffAuthority, version: &str| {
        handoff.install_on_quit_with(version, Some(install.path()), |launch, _verified| {
            launches.lock().expect("launches").push(launch.arguments_line());
            Ok(4242)
        })
    };
    assert_eq!(
        authority.launch_install_on_quit_at(2_000, launch),
        json!({ "launched": true, "version": "0.2.0", "processId": 4242 })
    );
    assert_eq!(
        authority.launch_install_on_quit_at(3_000, launch),
        json!({ "launched": false, "reason": "not_armed" }),
        "one arm, one launch"
    );
    let launches = launches.into_inner().expect("launches");
    assert_eq!(launches.len(), 1);
    assert!(launches[0].contains(" /S /D=") && !launches[0].contains("/R"), "{}", launches[0]);
}

#[test]
fn owner_20261010_install_on_quit_never_fires_over_a_running_task() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    let authority = quit_install_authority(root.path());
    let admit = |handoff: &UpdateHandoffAuthority, version: &str| {
        handoff.admit_install_on_quit_in(version, Some(install.path()))
    };

    // Through the command route itself, before anything is admitted.
    assert_eq!(
        authority.invoke("updates.installOnQuit", &json!({ "version": "0.2.0" })),
        failure("update_activity_unavailable"),
        "an unknown activity is not nothing running"
    );
    authority.set_activity(one_run());
    assert_eq!(
        authority.invoke("updates.installOnQuit", &json!({ "version": "0.2.0" })),
        failure("update_install_on_quit_activity_running")
    );
    assert_eq!(
        authority.launch_install_on_quit_at(2_000, never_launch),
        json!({ "launched": false, "reason": "not_armed" })
    );

    // Armed while idle, then a task started before the window went away.
    authority.set_activity(idle());
    assert_eq!(
        authority.arm_install_on_quit_at(&json!({ "version": "0.2.0" }), 1_000, admit),
        json!({ "ok": true, "version": "0.2.0", "armed": true })
    );
    authority.set_activity(one_run());
    assert_eq!(
        authority.launch_install_on_quit_at(2_000, never_launch),
        json!({ "launched": false, "reason": "update_backend_freeze_stale" })
    );
}

#[test]
fn r2_confirmed_quit_cannot_arm_over_active_work() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    let authority = quit_install_authority(root.path());
    authority.set_activity(one_run());
    let admit = |handoff: &UpdateHandoffAuthority, version: &str| {
        handoff.admit_install_on_quit_in(version, Some(install.path()))
    };
    assert_eq!(
        authority.arm_install_on_quit_at(&json!({ "version": "0.2.0", "quitConfirmed": true }), 1_000, admit),
        failure("update_install_on_quit_activity_running")
    );
    // The exit path launches only after its teardown stopped that work
    // (`lib.rs`, outcome Complete); the snapshot still shows the run.
    let launched = std::sync::atomic::AtomicUsize::new(0);
    let answer = authority.launch_install_on_quit_at(2_000, |handoff, version| {
        handoff.install_on_quit_with(version, Some(install.path()), |_, _| {
            launched.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(77)
        })
    });
    assert_eq!(answer, json!({ "launched": false, "reason": "not_armed" }));
    assert_eq!(launched.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[test]
fn owner_20261010_install_on_quit_needs_a_ready_update_a_packaged_shell_and_a_fresh_arm() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    let authority = quit_install_authority(root.path());
    authority.set_activity(idle());
    let admit = |handoff: &UpdateHandoffAuthority, version: &str| {
        handoff.admit_install_on_quit_in(version, Some(install.path()))
    };
    assert_eq!(
        authority.arm_install_on_quit_at(&json!({ "version": "0.3.0" }), 1_000, admit),
        failure("update_staged_metadata_missing"),
        "not ready: nothing staged for that version"
    );
    assert_eq!(
        authority.launch_install_on_quit_at(2_000, never_launch),
        json!({ "launched": false, "reason": "not_armed" })
    );
    assert_eq!(
        authority.invoke("updates.installOnQuit", &json!({ "version": "../0.2.0" })),
        failure("staged_installer_version_invalid")
    );
    let headless = super::tests::authority("http://127.0.0.1:9", root.path());
    headless.set_activity(idle());
    assert_eq!(
        headless.invoke("updates.installOnQuit", &json!({ "version": "0.2.0" })),
        failure(HANDOFF_NOT_PACKAGED)
    );
    // An arm the exit did not follow within the minute is not used later.
    assert_eq!(
        authority.arm_install_on_quit_at(&json!({ "version": "0.2.0" }), 1_000, admit),
        json!({ "ok": true, "version": "0.2.0", "armed": true })
    );
    assert_eq!(
        authority.launch_install_on_quit_at(1_000 + 60_001, never_launch),
        json!({ "launched": false, "reason": "arm_expired" })
    );
}

/// Live bug #38: a quit that armed nothing left no trace. The quit gate's own
/// reason reaches the shell, which writes it to main.log and arms nothing.
#[test]
fn live_bug_38_a_skipped_arm_is_reported_to_the_shell_and_arms_nothing() {
    let root = tempdir().expect("root");
    let authority = quit_install_authority(root.path());
    authority.set_activity(idle());
    assert_eq!(
        authority.arm_install_on_quit(&json!({ "skipped": "arm_timed_out" })),
        json!({ "ok": false, "error": "update_install_on_quit_not_armed" })
    );
    assert_eq!(
        authority.launch_install_on_quit_at(2_000, never_launch),
        json!({ "launched": false, "reason": "not_armed" })
    );
}

/// Residual of the 10 Oct lot: About and the sidebar promised "installs when
/// you quit" for an installer that needs elevation. The check answers without
/// arming, and a refusal keeps the one-click wording.
#[test]
fn owner_20261010_the_install_at_quit_check_answers_without_arming() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    let authority = quit_install_authority(root.path());
    authority.set_activity(idle());
    let check = |handoff: &UpdateHandoffAuthority, version: &str| {
        handoff.check_install_on_quit_in(version, Some(install.path()))
    };
    assert_eq!(
        authority.check_install_on_quit_at(&json!({ "version": "0.2.0", "check": true }), check),
        json!({ "ok": true, "version": "0.2.0", "available": true })
    );
    assert_eq!(
        authority.launch_install_on_quit_at(2_000, never_launch),
        json!({ "launched": false, "reason": "not_armed" }),
        "a check is not an arm"
    );
    let unwritable = root.path().join("no-such-install-dir");
    assert_eq!(
        authority.check_install_on_quit_at(&json!({ "version": "0.2.0", "check": true }), |handoff, version| {
            handoff.check_install_on_quit_in(version, Some(&unwritable))
        }),
        json!({ "ok": false, "error": "update_install_on_quit_elevation_required" })
    );
}
