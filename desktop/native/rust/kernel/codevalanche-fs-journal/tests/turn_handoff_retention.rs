use codevalanche_fs_journal::{
    turn::{TurnObserver, TurnPolicy, TurnStatus, TurnStore},
    FsErrorCode,
};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn owner() -> u32 {
    std::env::var("CV_HANDOFF_RETENTION_OWNER")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or_else(std::process::id)
}
struct Fixture {
    base: PathBuf,
    root: PathBuf,
    profile: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!(
            "cv-handoff-retention-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let root = base.join("work");
        fs::create_dir_all(&root).unwrap();
        let profile = base.join("profile");
        Self { base, root, profile }
    }
    fn store(&self) -> TurnStore {
        TurnStore::open(&self.root, &self.profile).unwrap()
    }
    fn shard(&self) -> PathBuf {
        fs::read_dir(self.profile.join("agent-turns")).unwrap().next().unwrap().unwrap().path()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}
fn policy(history: usize, bytes: u64) -> TurnPolicy {
    TurnPolicy { max_turns: history, max_age_ms: i64::MAX, max_bytes: bytes }
}
fn blob_bytes(path: &Path) -> u64 {
    fs::read_dir(path)
        .unwrap()
        .map(|e| {
            let p = e.unwrap().path();
            if p.is_dir() {
                blob_bytes(&p)
            } else {
                fs::metadata(p).unwrap().len()
            }
        })
        .sum()
}
#[test]
fn one_writer_can_handoff_120_intervals_while_only_three_complete_snapshots_remain() {
    let f = Fixture::new();
    let mut s = f.store();
    s.set_policy(policy(3, 1024 * 1024));
    fs::write(f.root.join("document"), b"before zero").unwrap();
    s.begin_with_owner("turn-0", 1, owner()).unwrap();
    for n in 1..=120 {
        fs::write(f.root.join("document"), format!("boundary-{n}")).unwrap();
        s.handoff(&format!("turn-{}", n - 1), &format!("turn-{n}"), n + 1, owner()).unwrap();
    }
    let rows = s.list().unwrap();
    assert_eq!(
        rows.iter().filter(|r| r.status == TurnStatus::Complete).count(),
        3,
        "immutable completed intervals must expire even while their shared writer lives"
    );
    assert_eq!(rows.iter().filter(|r| r.status == TurnStatus::Active).count(), 1);
    assert_eq!(rows.len(), 4);
    let current = rows.iter().find(|r| r.status == TurnStatus::Active).unwrap();
    assert_eq!(current.id, "turn-120");
    assert_eq!(s.undo("turn-0", 122).unwrap_err().code, FsErrorCode::NotFound);
    fs::write(f.root.join("document"), b"unfinished current tail").unwrap();
    s.recover_with_dead_owners(125, &[owner()]).unwrap();
    assert_eq!(fs::read(f.root.join("document")).unwrap(), b"boundary-120");
    assert_eq!(
        s.list().unwrap().iter().find(|r| r.id == "turn-120").unwrap().status,
        TurnStatus::Interrupted
    );
}
#[test]
fn real_blob_budget_pressure_retires_only_old_history_to_capture_the_next_boundary() {
    let f = Fixture::new();
    let mut s = f.store();
    let quota = 4 * 512 - 1;
    s.set_policy(policy(100, quota));
    fs::write(f.root.join("document"), vec![0; 512]).unwrap();
    s.begin_with_owner("turn-0", 1, owner()).unwrap();
    for n in 1..=2 {
        fs::write(f.root.join("document"), vec![n as u8; 512]).unwrap();
        s.handoff(&format!("turn-{}", n - 1), &format!("turn-{n}"), n + 1, owner()).unwrap();
    }
    assert_eq!(blob_bytes(&f.shard().join("blobs")), 3 * 512);
    assert!(blob_bytes(&f.shard().join("blobs")) < quota);
    fs::write(f.root.join("document"), vec![3; 512]).unwrap();
    s.handoff("turn-2", "turn-3", 4, owner())
        .expect("old history may release its unique blob before a new boundary is captured");
    assert!(blob_bytes(&f.shard().join("blobs")) <= quota);
    assert_eq!(s.undo("turn-0", 5).unwrap_err().code, FsErrorCode::NotFound);
    fs::write(f.root.join("document"), vec![4; 512]).unwrap();
    s.finish("turn-3", 6)
        .expect("finish capture can reclaim old eligible history using the same budget signal");
    fs::write(f.root.join("document"), vec![5; 512]).unwrap();
    s.begin("fresh", 7).expect("the next before image can reclaim old completed history");
    assert!(blob_bytes(&f.shard().join("blobs")) <= quota);
    assert_eq!(s.list().unwrap().iter().filter(|r| r.status == TurnStatus::Active).count(), 1);
}
#[test]
fn an_oversized_file_refusal_keeps_existing_history_and_the_current_preimage() {
    let f = Fixture::new();
    let mut s = f.store();
    s.set_policy(policy(3, 1024 * 1024));
    fs::write(f.root.join("document"), b"zero").unwrap();
    s.begin_with_owner("turn-0", 1, owner()).unwrap();
    fs::write(f.root.join("document"), b"one").unwrap();
    s.handoff("turn-0", "turn-1", 2, owner()).unwrap();
    fs::File::create(f.root.join("too-large.bin"))
        .unwrap()
        .set_len(2 * 1024 * 1024 * 1024 + 1)
        .unwrap();
    let error = s.handoff("turn-1", "turn-2", 3, owner()).unwrap_err();
    assert_eq!(error.code, FsErrorCode::LimitExceeded);
    let rows = s.list().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(|r| r.id == "turn-0" && r.status == TurnStatus::Complete));
    assert!(rows.iter().any(|r| r.id == "turn-1" && r.status == TurnStatus::Active));
}
#[test]
fn cleanup_failure_after_a_committed_handoff_cannot_reject_the_next_turn() {
    let f = Fixture::new();
    let mut s = f.store();
    s.set_policy(policy(1, 1024 * 1024));
    s.begin_with_owner("turn-0", 1, owner()).unwrap();
    let corrupt = f.shard().join("turns/temporary-invalid.json");
    let injected = Arc::new(AtomicBool::new(false));
    let events = Arc::new(Mutex::new(Vec::new()));
    let observed = events.clone();
    let path = corrupt.clone();
    s.set_observer(Some(TurnObserver::new(move |point| {
        observed.lock().unwrap().push(point.to_owned());
        if point == "handoff:complete" && !injected.swap(true, Ordering::SeqCst) {
            fs::write(&path, b"invalid cleanup input").unwrap();
        }
    })));
    let row = s
        .handoff("turn-0", "turn-1", 2, owner())
        .expect("the new interval was already published before cleanup failed");
    assert_eq!(row.status, TurnStatus::Active);
    assert!(events.lock().unwrap().iter().any(|s| s.starts_with("handoff:cleanup-deferred:")));
    fs::remove_file(corrupt).unwrap();
    s.handoff("turn-1", "turn-2", 3, owner()).unwrap();
    assert_eq!(s.list().unwrap().len(), 2);
}
/// The child half of the retention crash campaign: the campaign test re-runs
/// itself in a new process with `CV_HANDOFF_RETENTION_ROOT` set, and that copy runs this.
fn handoff_retention_crash_worker() {
    let root = PathBuf::from(std::env::var_os("CV_HANDOFF_RETENTION_ROOT").unwrap());
    let state = PathBuf::from(std::env::var_os("CV_HANDOFF_RETENTION_STATE").unwrap());
    let stop = std::env::var("CV_HANDOFF_RETENTION_STOP").unwrap().parse::<usize>().unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.set_policy(policy(1, 1024 * 1024));
    let counter = Arc::new(AtomicU64::new(0));
    s.set_observer(Some(TurnObserver::new(move |point| {
        if (point.starts_with("handoff:")
            && counter.fetch_add(1, Ordering::SeqCst) as usize + 1 == stop)
            || (stop == 5 && point == "sweep:retire:turn-0")
        {
            std::process::exit(91)
        }
    })));
    s.handoff("turn-1", "turn-2", 3, owner()).unwrap();
}
#[test]
fn handoff_recovery_and_history_gc_preserve_the_current_boundary_at_all_five_kill_points() {
    if std::env::var_os("CV_HANDOFF_RETENTION_ROOT").is_some() {
        return handoff_retention_crash_worker();
    }
    for stop in 1..=5 {
        let f = Fixture::new();
        let mut s = f.store();
        s.set_policy(policy(1, 1024 * 1024));
        fs::write(f.root.join("document"), b"zero").unwrap();
            s.begin_with_owner("turn-0", 1, owner()).unwrap();
        fs::write(f.root.join("document"), b"one").unwrap();
        s.handoff("turn-0", "turn-1", 2, owner()).unwrap();
        fs::write(f.root.join("document"), b"two").unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "handoff_recovery_and_history_gc_preserve_the_current_boundary_at_all_five_kill_points", "--nocapture"])
            .env("CV_HANDOFF_RETENTION_ROOT", &f.root)
            .env("CV_HANDOFF_RETENTION_STATE", &f.profile)
            .env("CV_HANDOFF_RETENTION_STOP", stop.to_string())
            .env("CV_HANDOFF_RETENTION_OWNER", owner().to_string())
            .status()
            .unwrap();
        assert_eq!(result.code(), Some(91), "stop {stop}");
        let mut recovered = f.store();
        recovered.set_policy(policy(1, 1024 * 1024));
        recovered.sweep(4).unwrap();
        let rows = recovered.list().unwrap();
        assert_eq!(rows.iter().filter(|r| r.status == TurnStatus::Active).count(), 1);
        let current = rows.iter().find(|r| r.status == TurnStatus::Active).unwrap();
        assert_eq!(current.id, "turn-2");
        assert_eq!(fs::read(f.root.join("document")).unwrap(), b"two");
        fs::write(f.root.join("document"), b"partial tail").unwrap();
        recovered.recover_with_dead_owners(6, &[owner()]).unwrap();
        assert_eq!(fs::read(f.root.join("document")).unwrap(), b"two");
        assert!(
            recovered.list().unwrap().iter().filter(|r| r.status == TurnStatus::Complete).count()
                <= 1
        );
    }
}
