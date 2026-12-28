//! The saved session and the report about its run, as the screen receives them.
//! The reports are the ones the screen tests read
//! (`tests/_helpers/sessionRecordAsTheEngineKeepsIt.mts`).
use codevalanche_projects::{
    recovery::{self, RecoveryStore},
    ProjectsContext,
};
use serde_json::{json, Value};

fn profile() -> (tempfile::TempDir, ProjectsContext) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("Projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-dev".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    };
    (dir, ctx)
}
fn session(revision: u64, writer: &str) -> Value {
    json!({"schemaVersion":1,"revision":revision,"savedAt":"2026-08-24T10:00:00.000Z","writerId":writer,
        "tenantId":null,"project":{"workspaceId":"ws_1","workspaceRoot":"/tmp/project","label":"Project"},
        "conversationId":"conv_1","run":null,
        "draft":{"draftId":"ccd_1","body":format!("words at {revision}"),"updatedAt":"2026-08-24T10:00:00.000Z",
            "modelId":"m","mode":"chat","attachmentIds":[],"references":[]}})
}
/// Revision 1 is the generation before, revision 2 the newest.
fn two_saves() -> (tempfile::TempDir, RecoveryStore) {
    let (dir, ctx) = profile();
    let store = RecoveryStore::new(&ctx);
    assert_eq!(store.save(&session(1, "window-a"))["state"], "saved");
    assert_eq!(store.save(&session(2, "window-a"))["state"], "saved");
    (dir, store)
}

#[test]
fn a_cut_or_empty_newest_record_gives_back_the_words_before_it() {
    for half in [true, false] {
        let (_dir, store) = two_saves();
        let current = store.directory().join("current.json");
        let whole = std::fs::read(&current).unwrap();
        std::fs::write(&current, if half { &whole[..whole.len() / 2] } else { &[] }).unwrap();
        let loaded = store.load();
        assert_eq!((&loaded["state"], &loaded["source"]), (&json!("recovered"), &json!("previous")));
        assert_eq!(loaded["reason"], "current_unreadable");
        assert_eq!(loaded["snapshot"]["draft"]["body"], "words at 1");
    }
}

#[test]
fn two_unreadable_records_name_both_reasons() {
    let (_dir, store) = two_saves();
    for file in ["current.json", "previous.json"] {
        std::fs::write(store.directory().join(file), "{ not json").unwrap();
    }
    assert_eq!(
        store.load(),
        json!({"state":"corrupt","reason":"current_unreadable","previousReason":"previous_unreadable"})
    );
}

#[test]
fn a_file_an_interrupted_save_left_behind_is_not_a_session() {
    let (_dir, store) = two_saves();
    std::fs::write(store.directory().join("current.json.tmp.999.deadbeef"), "{}").unwrap();
    let loaded = store.load();
    assert_eq!((&loaded["state"], &loaded["snapshot"]["revision"]), (&json!("loaded"), &json!(2)));
    assert_eq!(loaded["snapshot"]["draft"]["body"], "words at 2");
}

#[test]
fn a_late_save_and_a_claim_that_is_not_ahead_change_nothing() {
    let (_dir, store) = two_saves();
    let late = store.save(&session(1, "window-a"));
    assert_eq!((&late["state"], &late["stored"]["revision"]), (&json!("stale"), &json!(2)));
    let shown = json!({"writerId":"window-a","revision":2});
    let level = store.save_claiming(&session(2, "window-b"), &shown);
    assert_eq!((&level["state"], &level["stored"]["writerId"]), (&json!("conflict"), &json!("window-a")));
    assert_eq!(store.load()["snapshot"]["writerId"], "window-a");
    assert_eq!(store.save_claiming(&session(3, "window-b"), &shown)["state"], "saved");
}

/// Two generations hold two profiles; a record from before profiles is the Guest's.
#[test]
fn each_profile_finds_only_its_own_session() {
    let (_dir, guest) = profile();
    let under = |tenant: &str| {
        let mut ctx = guest.clone();
        ctx.tenant_id = tenant.into();
        RecoveryStore::new(&ctx)
    };
    let (a, b, guest) = (under("acct-a"), under("acct-b"), RecoveryStore::new(&guest));
    assert_eq!(a.save(&session(1, "window-a"))["state"], "saved");
    assert_eq!(a.load()["snapshot"]["tenantId"], "acct-a");
    assert_eq!((b.load(), guest.load()), (json!({"state":"empty"}), json!({"state":"empty"})));
    // Another profile's record is not a conflict, whatever its revision says.
    assert_eq!(b.save(&session(1, "window-b"))["state"], "saved");
    assert_eq!(b.load()["snapshot"]["writerId"], "window-b");
    let kept = a.load();
    assert_eq!((&kept["state"], &kept["reason"]), (&json!("recovered"), &json!("current_missing")));
    assert_eq!(kept["snapshot"]["writerId"], "window-a");
    let mut old = session(7, "window-legacy");
    old.as_object_mut().unwrap().remove("tenantId");
    let file = json!({"v":1,"checksum":checksum(&old),"snapshot":old});
    std::fs::write(guest.directory().join("current.json"), file.to_string()).unwrap();
    let read = guest.load();
    assert_eq!((&read["state"], &read["snapshot"]["tenantId"]), (&json!("loaded"), &Value::Null));
    // The next save puts that record in the older place, where A's was.
    assert_eq!(b.save(&session(1, "window-b"))["state"], "saved");
    assert_eq!(guest.load()["state"], "recovered");
    assert_eq!(a.load(), json!({"state":"empty"}));
}
fn checksum(snapshot: &Value) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(recovery::canonical_json(snapshot).as_bytes()))
}

#[test]
fn every_recorded_run_is_reported_as_the_screen_expects_it() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/contracts/interrupted-run-reports.json"
    ))
    .unwrap();
    assert_eq!(cases.len(), 10);
    for case in cases {
        let state = Some(&case["state"]).filter(|state| !state.is_null());
        let report = recovery::build_report(state, case["liveness"].as_str().unwrap(), &case["changedFiles"]);
        assert_eq!(report, case["report"], "{}", case["name"]);
    }
}
