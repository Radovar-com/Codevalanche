//! Direct production custody discovery; only crash_custody_* tests are run here.
#[allow(dead_code)]
#[path = "../../../../src-tauri/src/commands/authorities/agent_turn_custody.rs"]
mod custody;
use custody::{CustodyBinding, CustodyOwner, CustodyStore};
fn fixture() -> (
    tempfile::TempDir,
    CustodyStore,
    CustodyBinding,
    CustodyOwner,
    std::path::PathBuf,
) {
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = temp.path().join("workspace");
    let profile = temp.path().join("profile");
    std::fs::create_dir(&root).unwrap();
    let store = CustodyStore::open(&profile, &root).unwrap();
    let binding = CustodyBinding {
        generation: "generation".into(),
        operation_id: "operation".into(),
        run_id: "old-run".into(),
        request_sha256: "a".repeat(64),
    };
    let owner = CustodyOwner {
        pid: 0,
        birth: "proven-absent-synthetic-owner".into(),
    };
    let dir = std::fs::read_dir(profile.join("agent-turns"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("custody");
    (temp, store, binding, owner, dir)
}
#[test]
fn crash_custody_dangling_current_reference_refuses_the_surviving_subset() {
    let (_temp, store, binding, owner, dir) = fixture();
    let old = store.acquire("old-run", &binding, owner.clone()).unwrap();
    store.prove(&old.turn_id, &binding, |_, _| Ok(())).unwrap();
    let mut current = store.acquire("old-run", &binding, owner).unwrap();
    current.turn_id = "missing-native-instance".into();
    let index = dir.join(format!(
        "current-{}.json",
        custody::instance_id("old-run", &binding, "")
    ));
    std::fs::write(&index, serde_json::to_vec(&current).unwrap()).unwrap();
    assert!(
        store.for_logical_turn("old-run", 0).is_err(),
        "a surviving older proof is not an exhaustive proof set"
    );
}
#[test]
fn crash_custody_retry_cannot_overwrite_a_dangling_current_reference() {
    let (_temp, store, binding, owner, dir) = fixture();
    let mut current = store.acquire("old-run", &binding, owner.clone()).unwrap();
    current.turn_id = "missing-native-instance".into();
    let index = dir.join(format!(
        "current-{}.json",
        custody::instance_id("old-run", &binding, "")
    ));
    let original = serde_json::to_vec(&current).unwrap();
    std::fs::write(&index, &original).unwrap();
    assert!(store.acquire("old-run", &binding, owner).is_err());
    assert_eq!(
        std::fs::read(&index).unwrap(),
        original,
        "missing writer authority remains durably visible"
    );
}
#[test]
fn crash_custody_exact_logical_binding_and_nonempty_owner_set_are_required() {
    let (_temp, store, mut binding, owner, _dir) = fixture();
    assert!(store.for_logical_turn("old-run", 0).is_err());
    binding.run_id = "another-run".into();
    store.acquire("old-run", &binding, owner).unwrap();
    assert!(
        store.for_logical_turn("old-run", 0).is_err(),
        "native binding must identify the exact logical file interval"
    );
}

#[test]
fn crash_custody_owner_birth_is_live_or_unknown_until_the_os_proves_another_incarnation() {
    let own = CustodyOwner::observe(std::process::id()).unwrap();
    assert!(own.is_current().unwrap());
    let unknown = CustodyOwner {
        pid: own.pid,
        birth: String::new(),
    };
    assert!(unknown.is_current().is_err());
    let different = CustodyOwner {
        pid: own.pid,
        birth: format!("{}-different", own.birth),
    };
    assert!(!different.is_current().unwrap());
}
