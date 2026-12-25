//! L3: the opening snapshot's time limit on every begin path. The native agent
//! runtime begins its turns through `begin_with_owner` (FN-3
//! `update_fn3.rs::begin_snapshot`); Node's lifecycle through `begin`. A path
//! that captured without the deadline would hold the turn lock for as long as
//! a huge work folder takes to copy (`agentTurnJournalLifecycle.ts`: 15 s,
//! then the turn runs without undo).
use super::*;
use crate::turn_tree::{turn_begin_capture_limit, BEGIN_CAPTURE_LIMIT_OVERRIDE, TURN_BEGIN_CAPTURE_LIMIT};
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex};
use std::time::Duration;

static NEXT: AtomicU64 = AtomicU64::new(0);
struct Fixture {
    base: PathBuf,
    root: PathBuf,
    state: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!(
            "cv-turn-begin-limit-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let root = base.join("workspace");
        let state = base.join("profile");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), b"a").unwrap();
        fs::create_dir_all(root.join("dir")).unwrap();
        fs::write(root.join("dir/b.txt"), b"b").unwrap();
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
/// The limit has already passed when the capture starts, on this thread only.
struct Late;
impl Late {
    fn new() -> Self {
        BEGIN_CAPTURE_LIMIT_OVERRIDE.with(|cell| cell.set(Some(Duration::ZERO)));
        Self
    }
}
impl Drop for Late {
    fn drop(&mut self) {
        BEGIN_CAPTURE_LIMIT_OVERRIDE.with(|cell| cell.set(None));
    }
}
#[test]
fn the_limit_is_nodes_fifteen_seconds() {
    assert_eq!(TURN_BEGIN_CAPTURE_LIMIT, Duration::from_secs(15));
    assert_eq!(turn_begin_capture_limit(), TURN_BEGIN_CAPTURE_LIMIT);
}

#[test]
fn the_native_runtimes_begin_stops_at_the_limit_and_leaves_nothing_behind() {
    let f = Fixture::new();
    let store = f.store();
    // An earlier finished turn whose undo must survive the reclaim.
    store.begin("earlier", 1).unwrap();
    store.finish("earlier", 2).unwrap();
    let kept = blob_refs(&store.snapshots().unwrap());
    assert!(!kept.is_empty());
    // What an unfinished capture leaves: a blob no manifest names.
    let orphan = store.blobs.put_bytes(b"blob of an unfinished capture", &store.limits).unwrap();

    let error = {
        let _late = Late::new();
        store.begin_with_owner("run-late", 3, std::process::id()).unwrap_err()
    };
    assert_eq!(error.code, FsErrorCode::LimitExceeded, "{error:?}");
    assert_eq!(store.list().unwrap().iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), vec!["earlier"]);
    assert!(!store.blobs.has(&orphan), "the unfinished capture's blobs are reclaimed");
    assert!(kept.iter().all(|digest| store.blobs.has(digest)), "earlier undo history is kept");
    assert_eq!(fs::read(f.root.join("dir/b.txt")).unwrap(), b"b");

    // The same turn still begins once the capture has time.
    let turn = store.begin_with_owner("run-late", 4, std::process::id()).unwrap();
    assert_eq!(turn.status, TurnStatus::Active);
}

#[test]
fn nodes_unguarded_begin_carries_the_same_limit() {
    let f = Fixture::new();
    let store = f.store();
    let error = {
        let _late = Late::new();
        store.begin("plain", 1).unwrap_err()
    };
    assert_eq!(error.code, FsErrorCode::LimitExceeded, "{error:?}");
    assert!(store.list().unwrap().is_empty());
    assert_eq!(store.begin("plain", 2).unwrap().status, TurnStatus::Active);
}

/// 23 Dec 2026 (Windows, a busy PC): 2,522 small files took more than the 15 seconds one
/// after another, so the turn waited and then had no Undo. The wait for the disk is what
/// several copies share. Here the first copies wait for each other instead of a clock, so
/// the speed of the computer decides nothing: one after another, they never meet.
#[test]
fn a_slow_disk_does_not_cost_an_ordinary_folder_its_undo() {
    const TOGETHER: usize = 4;
    #[derive(Default)]
    struct SlowDisk { waiting: Mutex<usize>, met: std::sync::Condvar }
    impl crate::io_scope::Observer for SlowDisk {
        fn transfer(&self, _: &str, _: &Path, _: u64, _: bool, requested: usize,
            operation: &mut dyn FnMut(usize) -> std::io::Result<usize>) -> std::io::Result<usize> { operation(requested) }
        fn replaced(&self, _: &Path) {}
        fn operation(&self, _: &str, name: &'static str) {
            if name != "rename" { return; }
            let mut waiting = self.waiting.lock().unwrap();
            if *waiting >= TOGETHER { return; }
            *waiting += 1;
            self.met.notify_all();
            // Only copies that are not made together ever wait this long.
            let (mut waiting, _) = self.met.wait_timeout_while(waiting, Duration::from_secs(10), |waiting| *waiting < TOGETHER).unwrap();
            if *waiting < TOGETHER { *waiting -= 1; }
        }
    }
    let f = Fixture::new();
    for n in 0..128 {
        fs::write(f.root.join(format!("f{n}.txt")), format!("content {n}")).unwrap();
    }
    let disk = std::sync::Arc::new(SlowDisk::default());
    let begun = crate::io_scope::Scope::run(Some(crate::io_scope::Scope::new(disk.clone(), "turn")), || f.store().begin("run", 1));
    assert_eq!(*disk.waiting.lock().unwrap(), TOGETHER, "too few files are copied at the same time");
    begun.expect("the snapshot fits");
    fs::write(f.root.join("f7.txt"), "changed by a command").unwrap();
    assert_eq!(f.store().finish("run", 2).unwrap().changes.len(), 1);
    f.store().undo("run", 3).unwrap();
    assert_eq!(fs::read_to_string(f.root.join("f7.txt")).unwrap(), "content 7");
}
