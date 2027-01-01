use codevalanche_projects::{recovery, ProjectsContext};
use serde_json::{json, Value};
use std::path::Path;

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1-projects/recovery-node.json"
    ))
    .unwrap()
}
fn setup() -> (tempfile::TempDir, ProjectsContext) {
    let parent =
        Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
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

#[test]
fn snapshots_are_scoped_to_the_active_tenant() {
    let (_dir, ctx) = setup();
    let store = recovery::RecoveryStore::new(&ctx);
    let sample = fixture()["normalize"][6]["input"].clone();
    assert_eq!(store.save(&sample)["state"], "saved");
    let mut other = ctx.clone();
    other.tenant_id = "other".into();
    let second = recovery::RecoveryStore::new(&other);
    assert_eq!(second.load(), json!({"state":"empty"}));
    assert_eq!(second.save(&sample)["state"], "saved");
    assert_eq!(store.load()["state"], "recovered");
}
#[test]
fn a_damaged_session_opens_the_one_before_it_and_two_damaged_ones_are_never_called_empty() {
    let (_dir, ctx) = setup();
    let store = recovery::RecoveryStore::new(&ctx);
    let first = fixture()["normalize"][6]["input"].clone();
    let mut second = first.clone();
    second["revision"] = json!(first["revision"].as_u64().unwrap() + 1);
    assert_eq!(store.save(&first)["state"], "saved");
    assert_eq!(store.save(&second)["state"], "saved");
    assert_eq!(store.load()["source"], "current");
    let current = store.directory().join("current.json");
    let mut changed: serde_json::Value = serde_json::from_slice(&std::fs::read(&current).unwrap()).unwrap();
    changed["snapshot"]["revision"] = json!(99);
    std::fs::write(&current, changed.to_string()).unwrap();
    let loaded = store.load();
    assert_eq!(loaded["state"], "recovered");
    assert_eq!(loaded["reason"], "current_checksum_mismatch");
    assert_eq!(loaded["snapshot"]["revision"], first["revision"]);
    std::fs::write(store.directory().join("previous.json"), "{").unwrap();
    assert_eq!(store.load()["state"], "corrupt");
    std::fs::remove_dir_all(store.directory()).unwrap();
    assert_eq!(store.load(), json!({"state":"empty"}));
}
/// The newest record is lost, so the person was shown the one before it: a late save older
/// than that one, or one from another window that never saw it, does not replace it.
#[test]
fn an_older_save_does_not_replace_the_session_that_was_recovered() {
    for lost in ["damaged", "missing"] {
        let (_dir, ctx) = setup();
        let store = recovery::RecoveryStore::new(&ctx);
        let at = |revision: u64| {
            let mut one = fixture()["normalize"][6]["input"].clone();
            one["revision"] = json!(revision);
            one
        };
        assert_eq!(store.save(&at(9))["state"], "saved");
        assert_eq!(store.save(&at(10))["state"], "saved");
        let current = store.directory().join("current.json");
        if lost == "damaged" {
            std::fs::write(&current, "{").unwrap();
        } else {
            std::fs::remove_file(&current).unwrap();
        }
        assert_eq!(store.load()["snapshot"]["revision"], 9, "{lost}");
        let late = store.save(&at(8));
        assert_eq!(late["state"], "stale", "{lost}: {late}");
        assert_eq!(late["stored"]["revision"], 9);
        let mut other = at(20);
        other["writerId"] = json!("another-window");
        assert_eq!(store.save(&other)["state"], "conflict", "{lost}");
        assert_eq!(store.load()["snapshot"]["revision"], 9, "{lost}");
        assert_eq!(store.save(&at(11))["state"], "saved", "{lost}");
        assert_eq!(store.load()["snapshot"]["revision"], 11, "{lost}");
    }
}
#[test]
fn recovery_checksums_use_sorted_keys_with_utf8_payloads() {
    assert_eq!(
        recovery::canonical_json(&json!({"z":1,"a":{"z":2,"a":"Ș"}})),
        fixture()["canonical"]
    );
}

fn old_file(path: &std::path::Path, content: &str) {
    use std::time::{Duration, SystemTime};
    std::fs::write(path, content).unwrap();
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_times(
            std::fs::FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(60)),
        )
        .unwrap();
}
#[test]
fn recovery_lock_recovers_a_crashed_empty_owner_after_the_existing_stale_grace() {
    let (_dir, c) = setup();
    let store = recovery::RecoveryStore::new(&c);
    std::fs::create_dir_all(store.directory()).unwrap();
    old_file(&store.directory().join(".session.lock"), "");
    assert_eq!(
        store.save(&fixture()["normalize"][6]["input"])["state"],
        "saved"
    );
}
/// A process killed right after it created the lock leaves it empty. The next start saves at
/// once; a lock whose owner still holds the file open is waited for.
#[cfg(windows)]
#[test]
fn recovery_lock_left_empty_by_a_killed_owner_does_not_hold_up_the_next_save() {
    let (_dir, c) = setup();
    let store = recovery::RecoveryStore::new(&c);
    std::fs::create_dir_all(store.directory()).unwrap();
    let lock = store.directory().join(".session.lock");
    let input = &fixture()["normalize"][6]["input"];
    // Another process created it this moment and has not written its name yet: it is the owner.
    let mut held = std::fs::File::create_new(&lock).unwrap();
    let refused = store.save(input);
    assert_eq!(refused["state"], "failed", "{refused}");
    // Its name lands in the lock it created, not in one that was taken from under it.
    let name = format!("{}:1:owner:", std::process::id());
    std::io::Write::write_all(&mut held, name.as_bytes()).unwrap();
    drop(held);
    assert_eq!(std::fs::read_to_string(&lock).unwrap(), name);
    let refused = store.save(input);
    assert_eq!(refused["state"], "failed", "{refused}");
    // The same lock, left empty by an owner that ended before it wrote.
    std::fs::write(&lock, "").unwrap();
    let saved = store.save(input);
    assert_eq!(saved["state"], "saved", "{saved}");
    assert!(!lock.exists());
}
#[test]
fn recovery_lock_respects_the_same_live_abandoned_claim_as_node() {
    use sha2::{Digest, Sha256};
    let (_dir, c) = setup();
    let store = recovery::RecoveryStore::new(&c);
    std::fs::create_dir_all(store.directory()).unwrap();
    let token = "4294967294:1:dead-owner:";
    std::fs::write(
        store.directory().join(".session.lock"),
        format!("{token}\n"),
    )
    .unwrap();
    let digest = format!("{:x}", Sha256::digest(token.as_bytes()));
    let claim = store
        .directory()
        .join(format!(".session.lock.abandoned-{}", &digest[..16]));
    let start = recovery::process_started_at_ms().unwrap();
    std::fs::write(
        &claim,
        format!("{}:1:live-remover:s{start}\n", std::process::id()),
    )
    .unwrap();
    assert_eq!(
        store.save(&fixture()["normalize"][6]["input"])["state"],
        "failed"
    );
    assert!(!store.directory().join("current.json").exists());
    assert_eq!(
        std::fs::read_to_string(store.directory().join(".session.lock")).unwrap(),
        format!("{token}\n")
    );
}
#[test]
fn recovery_lock_recovers_a_reused_pid_and_a_crashed_abandoned_claim() {
    use sha2::{Digest, Sha256};
    let (_dir, c) = setup();
    let store = recovery::RecoveryStore::new(&c);
    std::fs::create_dir_all(store.directory()).unwrap();
    let token = format!("{}:1:old-generation:s1", std::process::id());
    std::fs::write(
        store.directory().join(".session.lock"),
        format!("{token}\n"),
    )
    .unwrap();
    let digest = format!("{:x}", Sha256::digest(token.as_bytes()));
    let claim = store
        .directory()
        .join(format!(".session.lock.abandoned-{}", &digest[..16]));
    old_file(&claim, "");
    assert_eq!(
        store.save(&fixture()["normalize"][6]["input"])["state"],
        "saved"
    );
    assert!(!claim.exists());
}
#[test]
fn retries_never_repeat_completed_or_uncertain_side_effects() {
    let (_dir, ctx) = setup();
    let mut calls = 0;
    let first = recovery::resume_once(&ctx, "run/../opaque", "token/opaque", || {
        calls += 1;
        Ok(json!({"ok":true,"value":9}))
    })
    .unwrap();
    assert_eq!(first["state"], "performed");
    let second = recovery::resume_once(&ctx, "run/../opaque", "token/opaque", || {
        calls += 1;
        Ok(Value::Null)
    })
    .unwrap();
    assert_eq!(second["state"], "already_performed");
    assert_eq!(calls, 1);
    assert!(recovery::resume_once(&ctx, "failed", "token", || Err(
        codevalanche_projects::ProjectsError::new(500, "test", "lost response")
    ))
    .is_err());
    assert_eq!(
        recovery::resume_once(&ctx, "failed", "token", || panic!(
            "uncertain claim must never replay"
        ))
        .unwrap()["state"],
        "uncertain"
    );
}
#[cfg(windows)]
#[test]
fn windows_generation_fingerprint_is_stable_and_does_not_accept_a_reused_identity() {
    let pid = std::process::id();
    let identity = recovery::process_fingerprint(pid).expect("live Windows process identity");
    assert_eq!(identity.len(), 64);
    assert_eq!(
        recovery::process_fingerprint(pid).as_deref(),
        Some(identity.as_str())
    );
    assert!(recovery::process_matches(pid, &identity));
    assert!(!recovery::process_matches(pid, &"0".repeat(64)));
    assert!(!recovery::process_matches(0, &identity));
}
