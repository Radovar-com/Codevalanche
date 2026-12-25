use codevalanche_fs_journal::{
    turn::{TurnObserver, TurnStatus, TurnStore},
    FsErrorCode,
};
use std::{
    fs,
    path::PathBuf,
    process::Command,
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
struct Fixture {
    base: PathBuf,
    root: PathBuf,
    state: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!(
            "cv-handoff-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let root = base.join("workspace");
        let state = base.join("profile");
        fs::create_dir_all(&root).unwrap();
        Self { base, root, state }
    }
    fn store(&self) -> TurnStore {
        TurnStore::open(&self.root, &self.state).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

#[test]
fn handoff_uses_one_exact_boundary_for_two_turns_and_preserves_background_tail() {
    let f = Fixture::new();
    fs::write(f.root.join("document"), b"original").unwrap();
    let store = f.store();
    store.begin("first", 1).unwrap();
    fs::write(f.root.join("document"), b"first answer").unwrap();
    fs::write(f.root.join("background.bin"), [0, 255, 7]).unwrap();
    let next = store.handoff("first", "second", 2, std::process::id()).unwrap();
    assert_eq!(next.status, TurnStatus::Active);
    let rows = store.list().unwrap();
    assert_eq!(rows.iter().find(|r| r.id == "first").unwrap().status, TurnStatus::Complete);
    fs::write(f.root.join("document"), b"second answer").unwrap();
    fs::remove_file(f.root.join("background.bin")).unwrap();
    store.finish("second", 3).unwrap();
    store.undo("second", 4).unwrap();
    assert_eq!(fs::read(f.root.join("document")).unwrap(), b"first answer");
    assert_eq!(fs::read(f.root.join("background.bin")).unwrap(), [0, 255, 7]);
    store.undo("first", 5).unwrap();
    assert_eq!(fs::read(f.root.join("document")).unwrap(), b"original");
    assert!(!f.root.join("background.bin").exists());
    store.redo("first", 6).unwrap();
    store.redo("second", 7).unwrap();
    assert_eq!(fs::read(f.root.join("document")).unwrap(), b"second answer");
}
#[test]
fn the_first_interval_waits_while_the_handed_off_turn_is_active() {
    let f = Fixture::new();
    let store = f.store();
    store.begin("first", 1).unwrap();
    store.handoff("first", "second", 2, std::process::id()).unwrap();
    assert_eq!(store.undo("first", 3).unwrap_err().code, FsErrorCode::LockBusy);
}
#[test]
fn same_run_handoff_preserves_earliest_before_state() {
    let f = Fixture::new();
    fs::write(f.root.join("document"), b"original").unwrap();
    let store = f.store();
    store.begin("same", 1).unwrap();
    fs::write(f.root.join("document"), b"continuation").unwrap();
    store.handoff("same", "same", 2, std::process::id()).unwrap();
    store.finish("same", 3).unwrap();
    store.undo("same", 4).unwrap();
    assert_eq!(fs::read(f.root.join("document")).unwrap(), b"original");
}
/// The child half of the handoff crash campaign: the campaign test re-runs
/// itself in a new process with `CV_HANDOFF_ROOT` set, and that copy runs this.
fn handoff_crash_worker() {
    let root = PathBuf::from(std::env::var_os("CV_HANDOFF_ROOT").unwrap());
    let state = PathBuf::from(std::env::var_os("CV_HANDOFF_STATE").unwrap());
    let stop = std::env::var("CV_HANDOFF_STOP").unwrap().parse::<usize>().unwrap();
    let mut store = TurnStore::open(&root, &state).unwrap();
    let counter = std::sync::Arc::new(AtomicU64::new(0));
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point.starts_with("handoff:")
            && counter.fetch_add(1, Ordering::SeqCst) as usize + 1 == stop
        {
            std::process::exit(91)
        }
    })));
    store.handoff("first", "second", 2, std::process::id()).unwrap();
}
#[test]
fn crash_at_each_handoff_publication_recovers_both_manifests_from_one_boundary() {
    if std::env::var_os("CV_HANDOFF_ROOT").is_some() {
        return handoff_crash_worker();
    }
    for stop in 1..=4 {
        let f = Fixture::new();
        fs::write(f.root.join("document"), b"original").unwrap();
        let store = f.store();
        store.begin("first", 1).unwrap();
        fs::write(f.root.join("document"), b"boundary").unwrap();
        #[cfg(target_os = "linux")]
        let exe = PathBuf::from("/proc/self/exe");
        #[cfg(not(target_os = "linux"))]
        let exe = std::env::current_exe().unwrap();
        let result = Command::new(exe)
            .args(["--exact", "crash_at_each_handoff_publication_recovers_both_manifests_from_one_boundary", "--nocapture"])
            .env("CV_HANDOFF_ROOT", &f.root)
            .env("CV_HANDOFF_STATE", &f.state)
            .env("CV_HANDOFF_STOP", stop.to_string())
            .status()
            .unwrap();
        assert_eq!(result.code(), Some(91));
        let recovered = f.store();
        let rows = recovered.list().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().find(|r| r.id == "first").unwrap().status, TurnStatus::Complete);
        assert_eq!(fs::read(f.root.join("document")).unwrap(), b"boundary");
        recovered.recover(3).unwrap();
        assert_eq!(fs::read(f.root.join("document")).unwrap(), b"boundary");
    }
}

#[test]
fn autonomous_snapshot_can_be_rekeyed_without_widening_its_before_or_after() {
    let f = Fixture::new();
    let s = f.store();
    fs::write(f.root.join("file"), b"before autonomous").unwrap();
    s.begin("internal-hook", 1).unwrap();
    fs::write(f.root.join("file"), b"after autonomous").unwrap();
    s.finish("internal-hook", 2).unwrap();
    let row = s.rekey("internal-hook", "surfaced-run", 3).unwrap();
    assert_eq!(row.id, "surfaced-run");
    assert_eq!(s.list().unwrap().len(), 1);
    s.undo("surfaced-run", 4).unwrap();
    assert_eq!(fs::read(f.root.join("file")).unwrap(), b"before autonomous");
    s.redo("surfaced-run", 5).unwrap();
    assert_eq!(fs::read(f.root.join("file")).unwrap(), b"after autonomous");
}
/// The child half of the rekey crash campaign, run the same way.
fn rekey_crash_worker() {
    let root = PathBuf::from(std::env::var_os("CV_HANDOFF_ROOT").unwrap());
    let state = PathBuf::from(std::env::var_os("CV_HANDOFF_STATE").unwrap());
    let stop = std::env::var("CV_HANDOFF_STOP").unwrap().parse::<usize>().unwrap();
    let mut store = TurnStore::open(&root, &state).unwrap();
    let counter = std::sync::Arc::new(AtomicU64::new(0));
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point.starts_with("rekey:")
            && counter.fetch_add(1, Ordering::SeqCst) as usize + 1 == stop
        {
            std::process::exit(91)
        }
    })));
    store.rekey("internal-hook", "surfaced-run", 2).unwrap();
}
#[test]
fn rekey_crash_recovery_preserves_one_active_snapshot_under_real_run_identity() {
    if std::env::var_os("CV_HANDOFF_ROOT").is_some() {
        return rekey_crash_worker();
    }
    for stop in 1..=4 {
        let f = Fixture::new();
        fs::write(f.root.join("file"), b"before").unwrap();
        let s = f.store();
        s.begin("internal-hook", 1).unwrap();
        fs::write(f.root.join("file"), b"partial").unwrap();
        #[cfg(target_os = "linux")]
        let exe = PathBuf::from("/proc/self/exe");
        #[cfg(not(target_os = "linux"))]
        let exe = std::env::current_exe().unwrap();
        let result = Command::new(exe)
            .args(["--exact", "rekey_crash_recovery_preserves_one_active_snapshot_under_real_run_identity", "--nocapture"])
            .env("CV_HANDOFF_ROOT", &f.root)
            .env("CV_HANDOFF_STATE", &f.state)
            .env("CV_HANDOFF_STOP", stop.to_string())
            .status()
            .unwrap();
        assert_eq!(result.code(), Some(91));
        let recovered = f.store();
        let rows = recovered.list().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "surfaced-run");
        recovered.recover_with_dead_owners(3, &[std::process::id()]).unwrap();
        assert_eq!(fs::read(f.root.join("file")).unwrap(), b"before");
    }
}
