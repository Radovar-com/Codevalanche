use super::*;
use std::sync::mpsc;

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let name = format!("cv-prepare-{}-{}-{}", std::process::id(), clock_ms(), NEXT.fetch_add(1, Ordering::Relaxed));
        let path = std::env::temp_dir().join(name);
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn path(&self) -> &Path { &self.0 }
}
impl Drop for Scratch {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

struct Fixture {
    base: Scratch,
    root: PathBuf,
}
impl Fixture {
    fn new(files: usize) -> Self {
        let base = Scratch::new();
        let root = base.path().join("project");
        fs::create_dir_all(root.join("src")).unwrap();
        for n in 0..files {
            fs::write(root.join("src").join(format!("f{n}.txt")), format!("content {n}")).unwrap();
        }
        Self { root, base }
    }
    fn profile(&self) -> PathBuf {
        self.base.path().join("profile")
    }
    fn store(&self) -> TurnStore {
        TurnStore::open(&self.root, &self.profile()).unwrap()
    }
    /// A turn that changes a file is undone to what the file held.
    fn turn_is_undone(&self, id: &str) {
        let file = self.root.join("src/f1.txt");
        let before = fs::read(&file).unwrap();
        self.store().begin(id, 1).unwrap();
        fs::write(&file, "changed by the turn").unwrap();
        assert_eq!(self.store().finish(id, 2).unwrap().changes.len(), 1);
        self.store().undo(id, 3).unwrap();
        assert_eq!(fs::read(&file).unwrap(), before);
    }
}
fn prepared(store: &TurnStore) -> UndoPreparation {
    store.prepare(&|| true, &|| {}).unwrap()
}
fn blobs(store: &TurnStore) -> Vec<PathBuf> {
    let mut all = Vec::new();
    for shard in fs::read_dir(store.state.join("blobs")).unwrap().flatten().filter(|e| e.path().is_dir()) {
        all.extend(fs::read_dir(shard.path()).unwrap().flatten().map(|entry| entry.path()));
    }
    all
}
/// How many files are put in the store while `f` runs.
fn stored(f: impl FnOnce()) -> usize {
    struct Renames(std::sync::atomic::AtomicUsize);
    impl crate::io_scope::Observer for Renames {
        fn transfer(&self, _: &str, _: &Path, _: u64, _: bool, requested: usize,
            operation: &mut dyn FnMut(usize) -> std::io::Result<usize>) -> std::io::Result<usize> { operation(requested) }
        fn replaced(&self, path: &Path) {
            if path.components().any(|part| part.as_os_str() == "blobs") { self.0.fetch_add(1, Ordering::Relaxed); }
        }
        fn operation(&self, _: &str, _: &'static str) {}
    }
    let seen = Arc::new(Renames(Default::default()));
    crate::io_scope::Scope::run(Some(crate::io_scope::Scope::new(seen.clone(), "turn")), f);
    seen.0.load(Ordering::Relaxed)
}

#[test]
fn the_first_turn_copies_only_what_changed_since_it_was_prepared() {
    let f = Fixture::new(40);
    assert_eq!(prepared(&f.store()), UndoPreparation::Whole);
    assert_eq!(blobs(&f.store()).len(), 40);
    fs::write(f.root.join("src/f7.txt"), "written after the preparation").unwrap();
    assert_eq!(stored(|| { f.store().begin("run", 1).unwrap(); }), 1);
    fs::write(f.root.join("src/f7.txt"), "by the turn").unwrap();
    f.store().finish("run", 2).unwrap();
    f.store().undo("run", 3).unwrap();
    assert_eq!(fs::read_to_string(f.root.join("src/f7.txt")).unwrap(), "written after the preparation");
    // A folder with a turn is never prepared again.
    assert_eq!(prepared(&f.store()), UndoPreparation::NotNeeded);
}

#[test]
fn a_turn_stops_the_preparation_and_uses_its_copies() {
    let f = Fixture::new(400);
    let (copied, seen) = mpsc::channel();
    let mut store = f.store();
    let (state, copies) = (store.state.clone(), std::sync::atomic::AtomicUsize::new(0));
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point == "prepare:copied" {
            let _ = copied.send(());
            // The turn comes in the middle: after 20 copies nothing goes on until it stops them.
            let told = || uses().get(&state).and_then(|entry| entry.preparing.clone()).is_none_or(|stop| stop.load(Ordering::Acquire));
            let limit = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while copies.fetch_add(1, Ordering::Relaxed) >= 19 && !told() && std::time::Instant::now() < limit {
                std::thread::park_timeout(std::time::Duration::from_millis(1));
            }
        }
    })));
    std::thread::scope(|threads| {
        let preparing = threads.spawn(move || prepared(&store));
        for _ in 0..20 { seen.recv().unwrap(); }
        // The second window asks for the same: one preparation is enough.
        assert_eq!(prepared(&f.store()), UndoPreparation::NotNeeded);
        assert!(stored(|| f.turn_is_undone("run")) <= 400 - 20 + 1);
        assert_eq!(preparing.join().unwrap(), UndoPreparation::Stopped);
    });
    assert!(seen.try_iter().count() < 300, "the preparation went on beside the turn");
    f.turn_is_undone("next");
}

#[test]
fn a_paused_preparation_goes_on_later_and_a_whole_one_is_not_repeated() {
    let f = Fixture::new(60);
    let left = std::sync::atomic::AtomicUsize::new(20);
    let some = || left.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_ok();
    let threads = std::sync::atomic::AtomicUsize::new(0);
    let count = || { threads.fetch_add(1, Ordering::SeqCst); };
    assert_eq!(f.store().prepare(&some, &count).unwrap(), UndoPreparation::Paused);
    assert_eq!(blobs(&f.store()).len(), 20);
    assert_eq!(threads.load(Ordering::SeqCst), 2, "each copying thread lowers itself");
    assert_eq!(prepared(&f.store()), UndoPreparation::Whole);
    assert_eq!(blobs(&f.store()).len(), 60);
    assert_eq!(prepared(&f.store()), UndoPreparation::NotNeeded);
    f.turn_is_undone("run");
}

#[test]
fn a_damaged_copy_costs_time_never_the_turn_or_its_undo() {
    let f = Fixture::new(20);
    prepared(&f.store());
    for blob in blobs(&f.store()) { fs::write(blob, "half").unwrap(); }
    f.turn_is_undone("run");
}

#[test]
fn a_folder_too_large_or_a_full_store_is_not_prepared() {
    let f = Fixture::new(3);
    let store = f.store();
    let stop = Arc::new(AtomicBool::new(false));
    let files = |most, bytes| turn_tree::files_to_prepare(&store.filesystem, &store.blobs, &store.limits, &stop, most, bytes).unwrap();
    assert_eq!(files(3, 1000).unwrap().len(), 3);
    assert!(files(2, 1000).is_none());
    assert!(files(3, 20).is_none());
    assert!(blobs(&store).is_empty());
}

#[test]
fn copies_no_turn_used_are_deleted_after_a_day() {
    let f = Fixture::new(5);
    prepared(&f.store());
    assert_eq!(discard_unused_preparations(&f.profile()).unwrap(), 0);
    let store = f.store();
    fs::write(store.mark(), (clock_ms() - UNUSED_FOR - 1).to_string()).unwrap();
    assert_eq!(discard_unused_preparations(&f.profile()).unwrap(), 1);
    assert!(blobs(&store).is_empty() && !store.mark().exists());
    f.turn_is_undone("run");
    // A kept turn's copies are not a preparation's to delete.
    prepared(&store);
    fs::write(store.mark(), "0").unwrap();
    let kept = blobs(&store).len();
    assert_eq!(discard_unused_preparations(&f.profile()).unwrap(), 1);
    assert_eq!(blobs(&store).len(), kept);
}

#[test]
fn only_a_few_folders_keep_unused_copies() {
    let base = Scratch::new();
    let profile = base.path().join("profile");
    for n in 0..MOST_UNUSED + 2 {
        let root = base.path().join(format!("p{n}"));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), format!("{n}")).unwrap();
        let store = TurnStore::open(&root, &profile).unwrap();
        prepared(&store);
        fs::write(store.mark(), (clock_ms() - 1000 + n as i64).to_string()).unwrap();
    }
    assert_eq!(discard_unused_preparations(&profile).unwrap(), 2);
    let oldest = TurnStore::open(&base.path().join("p0"), &profile).unwrap();
    let newest = TurnStore::open(&base.path().join(format!("p{}", MOST_UNUSED + 1)), &profile).unwrap();
    assert_eq!((blobs(&oldest).len(), blobs(&newest).len()), (0, 1));
}

/// 29 Dec 2026: a Linux clock was put back by two seconds, and whole copies were made again.
#[test]
fn a_clock_put_back_does_not_throw_the_copies_away() {
    let f = Fixture::new(6);
    assert_eq!(prepared(&f.store()), UndoPreparation::Whole);
    let made_at = |at: i64| fs::write(f.store().mark(), format!("{at}{WHOLE}")).unwrap();
    made_at(clock_ms() + 60_000);
    assert_eq!(prepared(&f.store()), UndoPreparation::NotNeeded);
    assert_eq!(discard_unused_preparations(&f.profile()).unwrap(), 0);
    assert_eq!(stored(|| { f.store().begin("run", 1).unwrap(); }), 0);
    // A mark from a clock that was days ahead says nothing.
    let g = Fixture::new(2);
    prepared(&g.store());
    fs::write(g.store().mark(), format!("{}{WHOLE}", clock_ms() + 2 * UNUSED_FOR)).unwrap();
    assert_eq!(g.store().copies_ahead(), None);
    assert_eq!(discard_unused_preparations(&g.profile()).unwrap(), 1);
}

/// Half of the copies: the turn copies the rest, and undoes to what each file held when it
/// began, also for one changed after its copy was made.
#[test]
fn copies_begun_are_no_undo_and_the_turn_checks_each_file_again() {
    let f = Fixture::new(30);
    let left = std::sync::atomic::AtomicUsize::new(15);
    let some = || left.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_ok();
    assert_eq!(f.store().prepare(&some, &|| {}).unwrap(), UndoPreparation::Paused);
    assert_eq!(f.store().copies_ahead(), Some(false));
    assert!(f.store().list().unwrap().is_empty(), "copies are not a saved turn");
    assert!(f.store().undo("run", 1).is_err());
    for n in 0..30 {
        let file = f.root.join(format!("src/f{n}.txt"));
        let time = fs::metadata(&file).unwrap().modified().unwrap();
        fs::write(&file, format!("CONTENT {n}")).unwrap();
        fs::File::options().write(true).open(&file).unwrap().set_modified(time).unwrap();
    }
    f.store().begin("run", 1).unwrap();
    for n in 0..30 { fs::write(f.root.join(format!("src/f{n}.txt")), "by the turn").unwrap(); }
    f.store().finish("run", 2).unwrap();
    f.store().undo("run", 3).unwrap();
    for n in 0..30 {
        assert_eq!(fs::read_to_string(f.root.join(format!("src/f{n}.txt"))).unwrap(), format!("CONTENT {n}"));
    }
}

#[test]
fn an_agents_checkout_keeps_fewer_copies_than_the_project() {
    let f = Fixture::new(1);
    assert_eq!(f.store().most_ahead(), TurnStore::limits().max_blob_store_bytes);
    fs::write(f.root.join(".git"), "gitdir: elsewhere").unwrap();
    assert_eq!(f.store().most_ahead(), MOST_BYTES_OF_A_CHECKOUT);
}

#[test]
fn the_copies_of_a_removed_project_go_and_those_of_a_kept_turn_stay() {
    let (removed, other, kept) = (Fixture::new(4), Fixture::new(4), Fixture::new(4));
    for f in [&removed, &other] { prepared(&f.store()); }
    kept.turn_is_undone("run");
    let state = removed.store();
    let root = fs::canonicalize(&removed.root).unwrap();
    // The project's folder is gone by then.
    fs::remove_dir_all(&removed.root).unwrap_or_default();
    discard_copies_of(&root, &removed.profile()).unwrap();
    assert!(blobs(&state).is_empty() && !state.mark().exists());
    discard_copies_of(&root, &other.profile()).unwrap();
    assert_eq!(blobs(&other.store()).len(), 4, "another project's copies stay");
    let before = blobs(&kept.store()).len();
    discard_copies_of(&fs::canonicalize(&kept.root).unwrap(), &kept.profile()).unwrap();
    assert_eq!(blobs(&kept.store()).len(), before);
    // While they are being made, only the one who makes them may delete them.
    let store = other.store();
    let _making = Preparing::of(&store.state).unwrap();
    assert!(!other.store().discard_copies_ahead());
    assert_eq!(blobs(&store).len(), 4);
}

/// Neither the size nor the time of a file says that its copy is still good.
#[test]
fn a_file_rewritten_with_the_same_size_and_time_is_copied_again() {
    let f = Fixture::new(2);
    let file = f.root.join("src/f1.txt");
    let time = fs::metadata(&file).unwrap().modified().unwrap();
    assert_eq!(prepared(&f.store()), UndoPreparation::Whole);
    fs::write(&file, "CONTENT 1").unwrap();
    fs::File::options().write(true).open(&file).unwrap().set_modified(time).unwrap();
    f.turn_is_undone("run");
    assert_eq!(fs::read_to_string(&file).unwrap(), "CONTENT 1");
}

/// What the person does between the preparation and the turn, and in the instant it begins, stays.
#[test]
fn a_folder_changed_while_the_turn_begins_keeps_the_person_s_files() {
    let f = Fixture::new(4);
    let at = |name: &str| f.root.join("src").join(name);
    assert_eq!(prepared(&f.store()), UndoPreparation::Whole);
    fs::remove_file(at("f0.txt")).unwrap();
    fs::write(at("new.txt"), "new").unwrap();
    let mut store = f.store();
    let edited = at("f1.txt");
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point == "capture:first-pass" { fs::write(&edited, "by the person").unwrap(); }
    })));
    store.begin("run", 1).unwrap();
    for name in ["new.txt", "f2.txt"] { fs::write(at(name), "by the turn").unwrap(); }
    f.store().finish("run", 2).unwrap();
    f.store().undo("run", 3).unwrap();
    let text = |name: &str| fs::read_to_string(at(name)).ok();
    assert_eq!(text("f0.txt"), None);
    assert_eq!(text("f1.txt").as_deref(), Some("by the person"));
    assert_eq!(text("f2.txt").as_deref(), Some("content 2"));
    assert_eq!(text("new.txt").as_deref(), Some("new"));
}

#[test]
fn old_copies_do_not_take_the_room_the_turn_needs() {
    let f = Fixture::new(0);
    let file = f.root.join("src/large.bin");
    fs::write(&file, vec![1; 600]).unwrap();
    let mut store = f.store();
    store.set_policy(TurnPolicy { max_bytes: 1000, ..TurnPolicy::default() });
    assert_eq!(prepared(&store), UndoPreparation::Whole);
    fs::write(&file, vec![2; 700]).unwrap();
    store.begin("run", 1).unwrap();
}

/// On Windows another program may hold the mark open. A folder in its place refuses the same way.
#[test]
fn a_mark_that_cannot_be_deleted_does_not_refuse_the_turn() {
    let f = Fixture::new(3);
    prepared(&f.store());
    let mark = f.store().mark();
    fs::remove_file(&mark).unwrap();
    fs::create_dir(&mark).unwrap();
    f.turn_is_undone("run");
}

/// The app is killed at each step of the preparation; the next start works.
#[test]
fn killed_while_preparing_the_next_turn_has_its_undo() {
    const POINT: &str = "CV_PREPARE_KILL_AT";
    if let Ok(point) = std::env::var(POINT) {
        let (at, base) = point.split_once('|').unwrap();
        let mut store = TurnStore::open(&Path::new(base).join("project"), &Path::new(base).join("profile")).unwrap();
        let (at, seen) = (at.parse::<usize>().unwrap(), std::sync::atomic::AtomicUsize::new(0));
        store.set_observer(Some(TurnObserver::new(move |_| {
            if seen.fetch_add(1, Ordering::SeqCst) == at { std::process::abort(); }
        })));
        prepared(&store);
        return;
    }
    // The mark, each of the eight copies, and a run to its end.
    for at in 0..10 {
        let f = Fixture::new(8);
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "turn::prepare::tests::killed_while_preparing_the_next_turn_has_its_undo", "--test-threads=1"])
            .env(POINT, format!("{at}|{}", f.base.path().display()))
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .status().unwrap();
        assert_eq!(status.success(), at == 9, "point {at}");
        if at % 2 == 0 { assert_ne!(prepared(&f.store()), UndoPreparation::NotNeeded); }
        f.turn_is_undone("run");
        assert_eq!(f.store().list().unwrap().len(), 1);
    }
}

/// A disk so slow that the first snapshot has its time over after about `files` copies.
fn out_of_time(f: &Fixture, id: &str, files: usize) -> FsError {
    // Its time over is counted from that copy: a slow start cannot make the snapshot fit.
    struct SlowDisk(std::sync::atomic::AtomicUsize, usize, std::sync::OnceLock<std::time::Instant>);
    impl crate::io_scope::Observer for SlowDisk {
        fn transfer(&self, _: &str, _: &Path, _: u64, _: bool, requested: usize,
            operation: &mut dyn FnMut(usize) -> std::io::Result<usize>) -> std::io::Result<usize> { operation(requested) }
        fn replaced(&self, path: &Path) {
            let copies = path.components().any(|part| part.as_os_str() == "blobs");
            if copies && self.0.fetch_add(1, Ordering::SeqCst) + 1 >= self.1 {
                let after = *self.2.get_or_init(|| std::time::Instant::now() + std::time::Duration::from_millis(3_100));
                while std::time::Instant::now() < after { std::thread::park_timeout(std::time::Duration::from_millis(100)); }
            }
        }
        fn operation(&self, _: &str, _: &'static str) {}
    }
    let limit = |to| turn_tree::BEGIN_CAPTURE_LIMIT_OVERRIDE.with(|cell| cell.set(to));
    let disk = crate::io_scope::Scope::new(Arc::new(SlowDisk(Default::default(), files, Default::default())), "turn");
    limit(Some(std::time::Duration::from_secs(3)));
    let error = crate::io_scope::Scope::run(Some(disk), || f.store().begin(id, 1)).unwrap_err();
    limit(None);
    error
}

/// The copies are found by what a file holds now, so a file changed between the two attempts
/// is copied again, also when its size and time say nothing.
#[test]
fn a_snapshot_out_of_time_leaves_its_copies_and_never_an_old_content() {
    let f = Fixture::new(200);
    assert_eq!(out_of_time(&f, "late", 20).code, FsErrorCode::LimitExceeded);
    assert!(f.store().list().unwrap().is_empty());
    let kept = blobs(&f.store()).len();
    assert!(kept > 0 && kept < 200, "{kept}");
    // Whichever file was copied, all have another content now, of the same size and time.
    for n in 0..100 {
        let file = f.root.join(format!("src/f{n}.txt"));
        let time = fs::metadata(&file).unwrap().modified().unwrap();
        fs::write(&file, format!("CONTENT {n}")).unwrap();
        fs::File::options().write(true).open(&file).unwrap().set_modified(time).unwrap();
    }
    f.store().begin("run", 2).unwrap();
    for n in 0..200 { fs::write(f.root.join(format!("src/f{n}.txt")), "by a command").unwrap(); }
    f.store().finish("run", 3).unwrap();
    f.store().undo("run", 4).unwrap();
    for n in 0..200 {
        let word = if n < 100 { "CONTENT" } else { "content" };
        assert_eq!(fs::read_to_string(f.root.join(format!("src/f{n}.txt"))).unwrap(), format!("{word} {n}"));
    }
}

#[test]
fn the_next_snapshot_copies_only_what_the_late_one_did_not() {
    let f = Fixture::new(200);
    out_of_time(&f, "late", 20);
    let kept = blobs(&f.store()).len();
    assert!(kept > 0);
    assert_eq!(stored(|| { f.store().begin("run", 2).unwrap(); }), 200 - kept);
}

#[test]
fn copies_of_a_late_snapshot_have_a_limit_and_an_end() {
    let f = Fixture::new(200);
    out_of_time(&f, "late", 20);
    let store = f.store();
    let bytes = store.blobs.size_bytes().unwrap();
    assert!(store.keep_unfinished(bytes) && !store.keep_unfinished(bytes - 1));
    assert_eq!(discard_unused_preparations(&f.profile()).unwrap(), 0);
    fs::write(store.mark(), (clock_ms() - UNUSED_FOR).to_string()).unwrap();
    assert_eq!(discard_unused_preparations(&f.profile()).unwrap(), 1);
    assert!(blobs(&store).is_empty() && !store.mark().exists());
    // Beside a kept turn nothing is left, as before.
    store.begin("run", 1).unwrap();
    store.finish("run", 2).unwrap();
    assert!(!store.keep_unfinished(u64::MAX));
}

/// The folder that ran out of time is measured with its copies: it is not one that cannot fit.
#[test]
fn a_late_folder_is_measured_again_with_its_copies() {
    let f = Fixture::new(200);
    out_of_time(&f, "late", 20);
    assert!(blobs(&f.store()).len() < 200);
    assert_eq!(f.store().fits_with_copies(&|| {}), Some(true));
    assert_eq!(blobs(&f.store()).len(), 200);
    turn_tree::BEGIN_CAPTURE_LIMIT_OVERRIDE.with(|cell| cell.set(Some(std::time::Duration::ZERO)));
    let short = f.store().fits_with_copies(&|| {});
    turn_tree::BEGIN_CAPTURE_LIMIT_OVERRIDE.with(|cell| cell.set(None));
    assert_eq!(short, Some(false));
    f.turn_is_undone("run");
    assert_eq!(f.store().fits_with_copies(&|| {}), None, "a folder with a kept turn has its copies");
}

/// Measuring reads the folder again, and copies what came after its copies were made: that
/// has the same limit, and a folder beyond it is measured without leaving anything.
#[test]
fn measuring_a_folder_that_grew_never_passes_the_limit_of_its_copies() {
    let f = Fixture::new(20);
    assert_eq!(prepared(&f.store()), UndoPreparation::Whole);
    let most = f.store().blobs.size_bytes().unwrap() + 100;
    fs::write(f.root.join("src/later.txt"), [7; 90]).unwrap();
    assert_eq!(f.store().fits_within(most, &|| {}), Some(true));
    fs::write(f.root.join("src/built.bin"), [8; 1_000]).unwrap();
    assert_eq!(f.store().fits_within(most, &|| {}), None);
    assert!(f.store().blobs.size_bytes().unwrap() <= most);
    f.turn_is_undone("run");
}

/// Too few copies were ready for a large project: the turn goes on without Undo, the copies stay.
#[test]
fn a_turn_out_of_time_keeps_the_copies_made_ahead() {
    let f = Fixture::new(30);
    let left = std::sync::atomic::AtomicUsize::new(10);
    let some = || left.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1)).is_ok();
    assert_eq!(f.store().prepare(&some, &|| {}).unwrap(), UndoPreparation::Paused);
    turn_tree::BEGIN_CAPTURE_LIMIT_OVERRIDE.with(|cell| cell.set(Some(std::time::Duration::ZERO)));
    let error = f.store().begin("late", 1).unwrap_err();
    turn_tree::BEGIN_CAPTURE_LIMIT_OVERRIDE.with(|cell| cell.set(None));
    assert!(turn_tree::out_of_time(&error), "{error:?}");
    assert_eq!(blobs(&f.store()).len(), 10);
    assert_eq!(prepared(&f.store()), UndoPreparation::Whole);
    f.turn_is_undone("run");
}
