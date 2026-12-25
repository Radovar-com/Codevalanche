//! After a crash the system gives the owner's process number to another program.
use codevalanche_fs_journal::turn::{TurnStatus, TurnStore};
use std::{fs, path::{Path, PathBuf}, time::{SystemTime, UNIX_EPOCH}};

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

/// A turn this running process began, cut off with one changed file.
fn cut_off(name: &str, at_ms: i64) -> (PathBuf, PathBuf) {
    let base = std::env::temp_dir().join(format!("turn-owner-{name}-{}", std::process::id()));
    let (root, state) = (base.join("root"), base.join("state"));
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("a"), b"old").unwrap();
    TurnStore::open(&root, &state).unwrap().begin("first", at_ms).unwrap();
    fs::write(root.join("a"), b"agent").unwrap();
    (root, state)
}

fn manifest(dir: &Path) -> Option<PathBuf> {
    fs::read_dir(dir).unwrap().flatten().map(|entry| entry.path()).find_map(|path| {
        if path.is_dir() { manifest(&path) } else { path.ends_with("turns/first.json").then_some(path) }
    })
}

fn with_owner_start(state: &Path, start: Option<&str>) {
    let path = manifest(state).unwrap();
    let mut value: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let fields = value.as_object_mut().unwrap();
    fields.remove("ownerStart");
    if let Some(start) = start {
        fields.insert("ownerStart".into(), start.into());
    }
    fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
}

fn recovered(root: &Path, state: &Path, stays_active: bool) {
    let store = TurnStore::open(root, state).unwrap();
    let report = store.recover(now_ms()).unwrap();
    assert_eq!((report.active.len(), report.interrupted.len()), if stays_active { (1, 0) } else { (0, 1) });
    assert_eq!(fs::read(root.join("a")).unwrap(), if stays_active { &b"agent"[..] } else { b"old" });
    assert_eq!(store.list().unwrap()[0].status, if stays_active { TurnStatus::Active } else { TurnStatus::Interrupted });
    drop(store); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

#[test]
#[cfg(any(windows, target_os = "linux"))]
fn a_program_with_the_dead_owner_s_number_does_not_keep_the_turn_active() {
    let (root, state) = cut_off("stranger", now_ms());
    with_owner_start(&state, Some(&"0".repeat(64)));
    recovered(&root, &state, false);
}

#[test]
#[cfg(any(windows, target_os = "linux"))]
fn a_turn_of_an_older_version_is_judged_by_its_time() {
    let (root, state) = cut_off("older-stranger", now_ms() - 3_600_000 * 24);
    with_owner_start(&state, None);
    recovered(&root, &state, false);
    let (root, state) = cut_off("older-owner", now_ms());
    with_owner_start(&state, None);
    recovered(&root, &state, true);
}

#[test]
fn a_running_owner_keeps_its_turn_whatever_the_clock_says() {
    let (root, state) = cut_off("owner", 1);
    recovered(&root, &state, true);
}

/// The app came back under the number it had and took its own turn up again.
#[test]
#[cfg(any(windows, target_os = "linux"))]
fn a_turn_taken_up_again_under_the_same_number_stays_its_owner_s() {
    let (root, state) = cut_off("same-number", now_ms());
    with_owner_start(&state, Some(&"0".repeat(64)));
    TurnStore::open(&root, &state).unwrap().begin("first", now_ms()).unwrap();
    recovered(&root, &state, true);
}
