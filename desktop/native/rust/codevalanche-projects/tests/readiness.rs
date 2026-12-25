use codevalanche_projects::{readiness, ProjectsContext};
use serde_json::{json, Value};
fn setup() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let root = dir.path().join("Projects/local-dev/cws_one");
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("Projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-dev".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    };
    let m = json!({"id":"cws_one","rootDir":root,"tenantId":"local-dev"});
    (dir, ctx, m)
}
#[test]
fn project_readiness_creates_only_the_requested_projects_root() {
    let (_dir, mut ctx, _) = setup();
    ctx.storage_root = ctx.profile_dir.join("new-projects");
    assert!(!ctx.storage_root.exists());
    assert_eq!(
        readiness::workspace_storage_probe(&ctx),
        json!({"name":"workspace_storage","status":"pass"})
    );
    assert!(ctx.storage_root.is_dir());
    assert_eq!(std::fs::read_dir(&ctx.storage_root).unwrap().count(), 0);
}
#[test]
fn native_marker_ownership_tracks_live_runs_and_retires_terminal_journals() {
    let (_dir, ctx, m) = setup();
    let metadata = json!({"v":2,"driverRunId":"cwad_one","ownerId":"test","conversationId":"c1","concurrency":"native_full","processId":std::process::id(),"processStartFingerprint":readiness::own_fingerprint(),"startedAt":ctx.now,"heartbeatAt":ctx.now,"expiresAt":"2099-01-01T00:00:00.000Z","wallClockExpiresAt":null,"lifecycle":"running"});
    readiness::write_active_metadata(&ctx, &m, &metadata).unwrap();
    assert!(readiness::has_active_runs(&ctx, &m).unwrap());
    assert_eq!(
        readiness::list_active_runs(&ctx, &m).unwrap(),
        json!([{"driverRunId":"cwad_one","conversationId":"c1","startedAt":ctx.now,"heartbeatAt":ctx.now}])
    );
    let stream = std::path::PathBuf::from(m["rootDir"].as_str().unwrap())
        .join(".creator/agent-loop-drivers/cwad_one/stream.jsonl");
    std::fs::write(
        &stream,
        format!(
            "{}\n",
            json!({"v":1,"seq":1,"recordedAt":ctx.now,"event":{"type":"final_result","data":{}}})
        ),
    )
    .unwrap();
    assert!(!readiness::has_active_runs(&ctx, &m).unwrap());
    assert!(!stream
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("active-runs/cwad_one")
        .exists());
}
#[test]
fn a_gap_hides_the_run_but_only_a_contiguous_terminal_record_retires_its_marker() {
    let (_dir, ctx, m) = setup();
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1-projects/driver-journal.json"
    )).unwrap();
    let metadata = &fixture["metadata"];
    readiness::write_active_metadata(&ctx, &m, metadata).unwrap();
    let drivers = std::path::PathBuf::from(m["rootDir"].as_str().unwrap())
        .join(".creator/agent-loop-drivers");
    let id = metadata["driverRunId"].as_str().unwrap();
    let marker = drivers.join("active-runs").join(id);
    let journal = drivers.join(id).join("stream.jsonl");
    let active = readiness::list_active_runs(&ctx, &m).unwrap();
    assert_eq!(active.as_array().unwrap().len(), 1);
    assert_eq!(active[0]["driverRunId"], id);

    let lines = |last: &Value| format!("{}\n{}\n", fixture["progress"], last);
    let mut gap = fixture["terminal"].clone();
    gap["seq"] = json!(3);
    std::fs::write(&journal, lines(&gap)).unwrap();
    assert_eq!(readiness::list_active_runs(&ctx, &m).unwrap(), json!([]));
    assert!(marker.is_file());

    let complete = lines(&fixture["terminal"]);
    std::fs::write(&journal, &complete).unwrap();
    assert_eq!(readiness::list_active_runs(&ctx, &m).unwrap(), json!([]));
    assert!(!marker.exists());
    assert_eq!(std::fs::read_to_string(journal).unwrap(), complete);
}

#[test]
fn forged_or_invalid_marker_ids_do_not_select_arbitrary_metadata() {
    let (_dir, ctx, m) = setup();
    let value = json!({"driverRunId":"../../outside"});
    assert!(readiness::write_active_metadata(&ctx, &m, &value).is_err());
    assert!(readiness::list_active_runs(&ctx, &m)
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
}
