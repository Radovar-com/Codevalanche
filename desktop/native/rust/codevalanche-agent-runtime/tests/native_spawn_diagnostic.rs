//! The exact native diagnostic adapter and real synthetic snapshot refusal.
#[path = "../../../../src-tauri/src/commands/authorities/update_fn3_spawn_diagnostic.rs"]
mod diagnostic;
use diagnostic::{details, Phase};
use serde_json::json;
#[test]
fn an_active_native_snapshot_reports_its_bounded_source_refusal() {
    let parent = std::env::var_os("FN3_TEST_ROOT").expect("owned synthetic fixture root");
    let temporary = tempfile::tempdir_in(parent).unwrap();
    let root = temporary.path().join("workspace");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("fixed.txt"), b"fixed synthetic bytes").unwrap();
    let store =
        codevalanche_fs_journal::turn::TurnStore::open(&root, &temporary.path().join("profile"))
            .unwrap();
    store
        .begin_with_owner("old-run", 1, std::process::id())
        .unwrap();
    let source = store
        .begin_with_owner("new-run", 2, std::process::id())
        .unwrap_err();
    assert_eq!(source.code.as_str(), "lock_busy");
    assert_eq!(
        details("run_bound_fixture", Phase::Snapshot, source.code.as_str()),
        json!({
            "format":"codevalanche.native_spawn_refusal.v1", "runId":"run_bound_fixture", "phase":"snapshot", "reason":"lock_busy"
        })
    );
    assert_eq!(
        store.list().unwrap().len(),
        1,
        "diagnosing refusal never finishes or recovers the old turn"
    );
    assert_eq!(
        store.list().unwrap()[0].status,
        codevalanche_fs_journal::turn::TurnStatus::Active
    );
}
#[test]
fn every_stage_is_fixed_and_unrecognized_error_material_is_discarded() {
    for (phase, expected) in [
        (Phase::Grant, "grant"),
        (Phase::Permit, "permit"),
        (Phase::Scope, "scope"),
        (Phase::Custody, "custody"),
        (Phase::Snapshot, "snapshot"),
        (Phase::Spawn, "spawn"),
        (Phase::Capture, "capture"),
        (Phase::Setup, "setup"),
    ] {
        let row = details("run_bound_fixture", phase, "unknown-machine-code");
        assert_eq!(row["phase"], expected);
        assert_eq!(row["reason"], "other");
        assert_eq!(row.as_object().unwrap().len(), 4);
    }
    for private in [
        "C:\\private\\workspace",
        "https://fixture.invalid/?private=value",
        "AUTH=private-fixture",
        "provider text with spaces",
        "fn3_grant_revoked\nprivate",
    ] {
        let row = details(private, Phase::Spawn, private);
        assert_eq!(row["runId"], "invalid_run_id");
        assert_eq!(row["reason"], "other");
        assert!(!row.to_string().contains(private));
    }
    assert_eq!(
        details("run_bound_fixture", Phase::Grant, "fn3_grant_revoked")["reason"],
        "fn3_grant_revoked"
    );
    assert_eq!(
        details(
            "run_bound_fixture",
            Phase::Permit,
            "backend_execution_permit_not_live"
        )["reason"],
        "backend_execution_permit_not_live"
    );
    assert_eq!(
        details("run_bound_fixture", Phase::Capture, "capture_mismatch")["reason"],
        "capture_mismatch"
    );
}
