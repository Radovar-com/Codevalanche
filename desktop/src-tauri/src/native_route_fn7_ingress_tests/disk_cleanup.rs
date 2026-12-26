//! FN-7's cleanup owner: the schedule Node's `instrumentation.ts` armed, the
//! switch that disarms it, and the manual route, with Node's answers.
use crate::{
    fn7_host::cleanup,
    native_route_extensions::{self, disk_cleanup::DiskCleanupRoute},
};
use codevalanche_desktop_host_domain::cleanup::{CleanupSchedule, ScheduleDecision};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};

fn environment(profile: &std::path::Path) -> Vec<(String, String)> {
    vec![
        ("CODEVALANCHE_DESKTOP_FN7_NATIVE".into(), "1".into()),
        (cleanup::FLAG.into(), "1".into()),
        (
            "CODEVALANCHE_DESKTOP_CURRENT_VERSION".into(),
            "1.2.3".into(),
        ),
        (
            "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(),
            "fn7-cleanup".into(),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            profile.to_string_lossy().into_owned(),
        ),
    ]
}
fn refs(values: &[(String, String)]) -> HashMap<&str, &str> {
    values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect()
}
fn install(values: &[(String, String)]) -> Result<(), &'static str> {
    cleanup::install(&refs(values), Arc::new(|| true), Arc::new(|| 0)).map(|_| ())
}
fn row_handler(
    values: &[(String, String)],
) -> Option<Arc<dyn crate::proxy::http_ingress::extensions::ExtensionHandler>> {
    let row = native_route_extensions::REGISTERED
        .iter()
        .find(|row| row.name == "fn7_disk_cleanup")
        .unwrap();
    assert_eq!(row.flag, cleanup::FLAG);
    (row.build)(&refs(values))
}
fn body(response: &crate::proxy::http_ingress::extensions::ExtensionResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}
fn old_log(profile: &std::path::Path) -> std::path::PathBuf {
    let logs = profile.join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    let file = logs.join("main.log.1");
    codevalanche_fs_journal::atomic::write_scratch_file(&file, b"old").unwrap();
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(90 * 86_400);
    codevalanche_fs_journal::atomic::open_existing_for_write(&file)
        .unwrap()
        .set_modified(old)
        .unwrap();
    file
}

/// One test: the owner is process-wide, exactly as in the shell.
#[test]
fn the_native_owner_disarms_node_and_answers_the_manual_route_as_node_does() {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let values = environment(&profile);

    // Without the owner the row is absent and Node keeps the route and timer.
    cleanup::release();
    assert!(row_handler(&values).is_none());
    assert!(cleanup::sidecar_environment().is_empty());
    // Its own flag and FN-7's are both required.
    let mut off = values.clone();
    off.retain(|(k, _)| k != cleanup::FLAG);
    assert_eq!(install(&off), Err("disk_cleanup_native_disabled"));
    let mut fn7_off = values.clone();
    fn7_off.retain(|(k, _)| k != "CODEVALANCHE_DESKTOP_FN7_NATIVE");
    assert!(install(&fn7_off).is_err());
    assert!(cleanup::sidecar_environment().is_empty());

    install(&values).unwrap();
    assert_eq!(
        install(&values),
        Err("disk_cleanup_owner_already_installed"),
        "one owner per process"
    );
    assert_eq!(
        cleanup::sidecar_environment()
            .get(cleanup::NODE_OWNER_ENV)
            .map(String::as_str),
        Some("rust"),
        "the Node timer stands down only while the owner holds"
    );
    assert!(row_handler(&off).is_none(), "the row keeps its own flag");
    let handler = row_handler(&values).expect("row builds with the owner");
    assert!(handler.matches("/api/codevalanche-desktop/disk-cleanup"));
    assert!(!handler.matches("/api/codevalanche-desktop/disk-cleanup/x"));
    assert_eq!(
        handler.methods(),
        &[
            ("GET", "desktop.settings_read"),
            ("POST", "desktop.settings_write")
        ]
    );

    let route = DiskCleanupRoute {
        service: cleanup::service().unwrap(),
    };
    let file = old_log(&profile);
    let now = 8_000_000_000_000;
    // GET: usage is a dry run, nothing removed, no last run yet.
    let state = route.get(now);
    assert_eq!(state.status, 200);
    let state = body(&route.get(now));
    assert_eq!(state["ok"], true);
    assert_eq!(state["enabled"], true);
    assert_eq!(state["usage"]["dryRun"], true);
    assert_eq!(state["last"], Value::Null);
    let keys: Vec<_> = state.as_object().unwrap().keys().cloned().collect();
    assert_eq!(keys, ["ok", "enabled", "usage", "last"], "Node's key order");
    assert!(file.exists());
    // POST validation, exactly Node's.
    for invalid in [
        &b"not json"[..],
        b"{}",
        br#"{"action":"clean"}"#,
        br#""run""#,
        b"[]",
    ] {
        let answer = route.post(invalid, now);
        assert_eq!(answer.status, 400);
        assert_eq!(
            body(&answer),
            json!({"ok":false,"error":"unsupported_action"})
        );
    }
    let run = route.post(br#"{"action":"run","extra":1}"#, now);
    assert_eq!(run.status, 200);
    let run = body(&run);
    assert_eq!(run["ok"], true);
    assert_eq!(run["report"]["dryRun"], false);
    assert!(!file.exists(), "the run removed what is over the age");
    // The manual run and the report share one owner.
    assert_eq!(body(&route.get(now))["last"], run["report"]);

    // The persisted remote kill switch gates both, read without a live
    // update service of its own.
    std::fs::write(
        profile.join("remote-kill-switch.json"),
        serde_json::to_vec(&json!({
            "schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":1,
            "features":{"diskCleanup":{"disabled":true,"issuedAtMs":1}}
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(body(&route.get(now)), json!({"ok":true,"enabled":false}));
    let refused = route.post(br#"{"action":"run"}"#, now);
    assert_eq!(refused.status, 409);
    assert_eq!(body(&refused), json!({"ok":false,"error":"unavailable"}));
    std::fs::remove_file(profile.join("remote-kill-switch.json")).unwrap();

    // The machine switch: a disabled owner still holds (Node stays disarmed)
    // and keeps the manual route gated.
    cleanup::release();
    assert!(cleanup::sidecar_environment().is_empty());
    let mut local_off = values.clone();
    local_off.push(("CODEVALANCHE_DESKTOP_DISK_CLEANUP".into(), " 0 ".into()));
    install(&local_off).unwrap();
    assert_eq!(
        cleanup::sidecar_environment()
            .get(cleanup::NODE_OWNER_ENV)
            .map(String::as_str),
        Some("rust")
    );
    let route = DiskCleanupRoute {
        service: cleanup::service().unwrap(),
    };
    assert_eq!(body(&route.get(now)), json!({"ok":true,"enabled":false}));
    assert_eq!(route.post(br#"{"action":"run"}"#, now).status, 409);
    cleanup::release();
}

/// Node's cadence, as its sources had it when Node left the product: armed
/// 5 s after boot, first run 45 s later once the Studio is interactive
/// (ceiling 120 s), then every six hours, postponed 5 min while requests are in
/// flight.
#[test]
fn the_native_schedule_keeps_nodes_cadence() {
    let (hook, first, ceiling, interval, busy): (u64, u64, u64, u64, u64) =
        (5_000, 45_000, 120_000, 21_600_000, 300_000);
    let mut schedule = CleanupSchedule::after_boot(0);
    assert_eq!(
        schedule.poll(hook + first - 1, true, 0),
        ScheduleDecision::WaitUntil(hook + first)
    );
    assert_eq!(
        schedule.poll(hook + first, false, 0),
        ScheduleDecision::WaitUntil(hook + ceiling)
    );
    assert_eq!(
        schedule.poll(hook + ceiling, false, 2),
        ScheduleDecision::WaitUntil(hook + ceiling + busy)
    );
    assert_eq!(
        schedule.poll(hook + ceiling + busy, false, 0),
        ScheduleDecision::Run
    );
    schedule.finished(hook + ceiling + busy);
    assert_eq!(
        schedule.poll(hook + ceiling + busy, true, 0),
        ScheduleDecision::WaitUntil(hook + ceiling + busy + interval)
    );
}
