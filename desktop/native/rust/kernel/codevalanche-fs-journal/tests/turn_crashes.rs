//! Process-death tests for the same turn journal used by the desktop bridge.
//! The child exits without running destructors; the next process must recover.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use codevalanche_fs_journal::turn::{TurnObserver, TurnPolicy, TurnStatus, TurnStore};
use codevalanche_fs_journal::{meta::hash_file, FsLimits};

const EXTERNAL_POINTS: usize = 180;
// These campaigns walk a long history; the shipped default keeps only 20 turns.
const LONG_HISTORY: TurnPolicy =
    TurnPolicy { max_turns: 100, max_age_ms: 30 * 24 * 60 * 60 * 1000, max_bytes: 8 << 30 };

struct Fixture {
    base: PathBuf,
    root: PathBuf,
    state: PathBuf,
}
impl Fixture {
    fn new(label: &str) -> Self {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let base =
            std::env::temp_dir().join(format!("cv-turn-{label}-{}-{stamp}", std::process::id()));
        let root = base.join("folder fără git");
        let state = base.join("state");
        fs::create_dir_all(&root).unwrap();
        Self { base, root, state }
    }
    fn store(&self) -> TurnStore {
        let mut store = TurnStore::open(&self.root, &self.state).unwrap();
        store.set_policy(LONG_HISTORY);
        store
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum EntryKind {
    File(Vec<u8>),
    Directory,
    Symlink(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TreeEntry {
    kind: EntryKind,
    read_only: bool,
    unix_mode: Option<u32>,
}

fn bytes_tree(root: &Path) -> BTreeMap<PathBuf, TreeEntry> {
    fn walk(root: &Path, at: &Path, out: &mut BTreeMap<PathBuf, TreeEntry>) {
        let mut entries = fs::read_dir(at).unwrap().map(Result::unwrap).collect::<Vec<_>>();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).unwrap();
            let kind = if meta.is_symlink() {
                EntryKind::Symlink(fs::read_link(&path).unwrap())
            } else if meta.is_dir() {
                EntryKind::Directory
            } else {
                EntryKind::File(fs::read(&path).unwrap())
            };
            #[cfg(unix)]
            let unix_mode = {
                use std::os::unix::fs::PermissionsExt;
                Some(meta.permissions().mode() & 0o7777)
            };
            #[cfg(not(unix))]
            let unix_mode = None;
            out.insert(
                path.strip_prefix(root).unwrap().into(),
                TreeEntry { kind, read_only: meta.permissions().readonly(), unix_mode },
            );
            if meta.is_dir() && !meta.is_symlink() {
                walk(root, &path, out);
            }
        }
    }
    let mut result = BTreeMap::new();
    walk(root, root, &mut result);
    result
}

#[test]
fn interrupted_undo_preserves_existing_stage_lookalikes_and_removes_only_new_staging() {
    let fixture = Fixture::new("undo-stage-collision");
    let prefix = &codevalanche_fs_journal::meta::hash_bytes(b"turn")[..32];
    let name = |suffix: &str| fixture.root.join(format!(".creator-turn-{prefix}-{suffix}"));
    let path = fixture.root.join("report.txt");
    fs::write(&path, b"before").unwrap();
    fs::write(name("11-22"), b"existing").unwrap();
    let mut store = fixture.store();
    store.begin("turn", 1).unwrap();
    fs::write(&path, b"after").unwrap();
    store.finish("turn", 2).unwrap();
    // Neither of these names was captured by the completed turn.
    fs::write(name("33-44"), b"added later").unwrap();
    fs::create_dir(name("55-66")).unwrap();
    store.set_observer(Some(TurnObserver::new(|point| {
        if point == "restore:intent-durable" {
            panic!("simulated interruption");
        }
    })));
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        store.undo("turn", 3).unwrap();
    })).is_err());
    drop(store);
    fs::write(name("77-88"), b"unfinished stage").unwrap();
    let store = fixture.store();
    assert_eq!(store.recover(4).unwrap().completed, ["turn"]);
    assert!(!name("77-88").exists());
    assert_eq!(fs::read(&path).unwrap(), b"before");
    assert_eq!(fs::read(name("11-22")).unwrap(), b"existing");
    assert_eq!(fs::read(name("33-44")).unwrap(), b"added later");
    assert!(name("55-66").is_dir());
    assert!(store.recover(5).unwrap().completed.is_empty());
    store.redo("turn", 6).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"after");
    assert_eq!(fs::read(name("33-44")).unwrap(), b"added later");
}

#[test]
fn interrupted_empty_directory_replay_removes_its_unpublished_stage() {
    let fixture = Fixture::new("empty-directory-stage");
    fs::create_dir(fixture.root.join("empty")).unwrap();
    let before = bytes_tree(&fixture.root);
    let mut store = fixture.store();
    store.begin("turn", 1).unwrap();
    fs::remove_dir(fixture.root.join("empty")).unwrap();
    store.finish("turn", 2).unwrap();
    store.set_observer(Some(TurnObserver::new(|point| {
        if point == "restore:intent-durable" {
            panic!("interrupt undo with a durable restore intent");
        }
    })));
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        store.undo("turn", 3).unwrap();
    }))
    .is_err());
    drop(store);
    // Materialize the disk state left by death after replay's staging mkdir
    // succeeds and before the directory is renamed to its target name.
    let prefix = &codevalanche_fs_journal::meta::hash_bytes(b"turn")[..32];
    fs::create_dir(fixture.root.join(format!(".creator-turn-{prefix}-11111-0"))).unwrap();
    let store = fixture.store();
    assert_eq!(store.recover(4).unwrap().completed, ["turn"]);
    let names = fs::read_dir(&fixture.root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    assert_eq!(names, ["empty"], "recovery must remove its unpublished directory stage");
    assert_eq!(bytes_tree(&fixture.root), before);
    assert_eq!(store.list().unwrap()[0].status, TurnStatus::Undone);
    assert!(store.recover(5).unwrap().completed.is_empty());
}

#[cfg(unix)]
#[test]
fn crash_oracle_distinguishes_empty_directories_permissions_and_link_types() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let fixture = Fixture::new("oracle-fidelity");
    fs::write(fixture.root.join("file"), b"same bytes").unwrap();
    fs::create_dir(fixture.root.join("empty")).unwrap();
    let before = bytes_tree(&fixture.root);
    fs::remove_dir(fixture.root.join("empty")).unwrap();
    assert_ne!(bytes_tree(&fixture.root), before, "empty directories are part of the oracle");
    fs::create_dir(fixture.root.join("empty")).unwrap();
    fs::set_permissions(fixture.root.join("file"), fs::Permissions::from_mode(0o600)).unwrap();
    let private = bytes_tree(&fixture.root);
    fs::set_permissions(fixture.root.join("file"), fs::Permissions::from_mode(0o640)).unwrap();
    assert_ne!(bytes_tree(&fixture.root), private, "permissions are part of the oracle");
    fs::set_permissions(fixture.root.join("empty"), fs::Permissions::from_mode(0o700)).unwrap();
    let directory_mode = bytes_tree(&fixture.root);
    fs::set_permissions(fixture.root.join("empty"), fs::Permissions::from_mode(0o750)).unwrap();
    assert_ne!(bytes_tree(&fixture.root), directory_mode, "directory modes are part of the oracle");
    fs::write(fixture.root.join("link-shaped"), b"link:target").unwrap();
    let regular = bytes_tree(&fixture.root);
    fs::remove_file(fixture.root.join("link-shaped")).unwrap();
    symlink("target", fixture.root.join("link-shaped")).unwrap();
    assert_ne!(bytes_tree(&fixture.root), regular, "file bytes cannot impersonate a link");
}

fn copy_dir(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap().map(Result::unwrap) {
        let target = destination.join(entry.file_name());
        let kind = entry.file_type().unwrap();
        if kind.is_symlink() {
            let contents = fs::read_link(entry.path()).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(contents, target).unwrap();
            #[cfg(windows)]
            {
                use std::os::windows::fs::FileTypeExt;
                if kind.is_symlink_dir() {
                    std::os::windows::fs::symlink_dir(contents, target).unwrap();
                } else {
                    std::os::windows::fs::symlink_file(contents, target).unwrap();
                }
            }
            #[cfg(not(any(unix, windows)))]
            panic!("this fixture requires symbolic link support");
        } else if kind.is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
    fs::set_permissions(destination, fs::metadata(source).unwrap().permissions()).unwrap();
}

#[cfg(unix)]
#[test]
fn fixture_copy_preserves_permissions_empty_directories_and_links() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let fixture = Fixture::new("copy-fidelity");
    fs::create_dir(fixture.root.join("empty")).unwrap();
    fs::set_permissions(fixture.root.join("empty"), fs::Permissions::from_mode(0o750)).unwrap();
    fs::write(fixture.root.join("file"), b"copied bytes").unwrap();
    fs::set_permissions(fixture.root.join("file"), fs::Permissions::from_mode(0o640)).unwrap();
    symlink("missing target", fixture.root.join("dangling link")).unwrap();
    fs::set_permissions(&fixture.root, fs::Permissions::from_mode(0o750)).unwrap();
    let copied = fixture.base.join("copied");
    copy_dir(&fixture.root, &copied);
    assert_eq!(bytes_tree(&copied), bytes_tree(&fixture.root));
    assert_eq!(fs::metadata(&copied).unwrap().permissions().mode() & 0o7777, 0o750);
}

fn backup_fixture(fixture: &Fixture) {
    copy_dir(&fixture.root, &fixture.base.join("baseline-root"));
    copy_dir(&fixture.state, &fixture.base.join("baseline-state"));
}

/// The folder itself stays: turns belong to it, and a new folder at its place would have none.
fn reset_fixture(fixture: &Fixture) {
    for entry in fs::read_dir(&fixture.root).unwrap().map(Result::unwrap) {
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            fs::remove_dir_all(path).unwrap();
        } else if fs::remove_file(&path).is_err() {
            // A link to a folder, on Windows.
            fs::remove_dir(path).unwrap();
        }
    }
    fs::remove_dir_all(&fixture.state).unwrap();
    copy_dir(&fixture.base.join("baseline-root"), &fixture.root);
    copy_dir(&fixture.base.join("baseline-state"), &fixture.state);
    let _ = fs::remove_file(fixture.base.join("events"));
}

fn seed(root: &Path, count: usize) {
    for index in 0..count {
        fs::write(root.join(format!("fișier {index:03}.bin")), [0, 255, (index % 256) as u8, 17])
            .unwrap();
    }
}

fn edit(root: &Path, count: usize) {
    for index in 0..count {
        let path = root.join(format!("fișier {index:03}.bin"));
        match index % 3 {
            0 => fs::write(path, [255, 0, (index % 256) as u8, 42]).unwrap(),
            1 => fs::remove_file(path).unwrap(),
            _ => fs::rename(path, root.join(format!("redenumit {index:03}.bin"))).unwrap(),
        }
        fs::write(root.join(format!("nou {index:03}.bin")), [11, (index % 256) as u8]).unwrap();
    }
}

fn worker_executable() -> PathBuf {
    // A parallel Cargo build may replace the named test executable while this
    // campaign is running. Linux retains this executable through its process
    // handle, even after the original filename has been removed.
    #[cfg(target_os = "linux")]
    {
        PathBuf::from("/proc/self/exe")
    }
    #[cfg(not(target_os = "linux"))]
    {
        std::env::current_exe().unwrap()
    }
}

fn run_child(
    fixture: &Fixture,
    operation: &str,
    point: usize,
    log: &Path,
) -> std::process::ExitStatus {
    Command::new(worker_executable())
        .args(["--exact", &current_test(), "--nocapture"])
        .env("CV_TURN_CHILD_ROOT", &fixture.root)
        .env("CV_TURN_CHILD_STATE", &fixture.state)
        .env("CV_TURN_CHILD_OP", operation)
        .env("CV_TURN_CHILD_POINT", point.to_string())
        .env("CV_TURN_CHILD_LOG", log)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap()
}

fn install_crash_observer(store: &mut TurnStore, stop_at: usize, log: PathBuf) {
    let reached = Arc::new(Mutex::new(0usize));
    store.set_observer(Some(TurnObserver::new(move |name: &str| {
        let mut reached = reached.lock().unwrap();
        *reached += 1;
        let mut file = fs::OpenOptions::new().create(true).append(true).open(&log).unwrap();
        writeln!(file, "{name}").unwrap();
        file.sync_all().unwrap();
        if *reached == stop_at {
            std::process::exit(91);
        }
    })));
}

/// A crash campaign re-runs the test that started it in a new process with
/// `CV_TURN_CHILD_ROOT` set; that copy plays only the child's part.
fn crash_child_requested() -> bool {
    if std::env::var_os("CV_TURN_CHILD_ROOT").is_none() {
        return false;
    }
    turn_crash_child();
    true
}

/// The points this run crashes at: all of them, or with `CV_TURN_PART=k/n` the
/// k-th and every n-th after it, so n runs side by side cover each point once.
fn campaign_points(count: usize) -> impl Iterator<Item = usize> {
    let part = std::env::var("CV_TURN_PART").ok();
    let (first, step) = part.as_deref().map_or((1, 1), |part| {
        let (first, step) = part.split_once('/').expect("CV_TURN_PART is k/n");
        (first.parse::<usize>().unwrap(), step.parse::<usize>().unwrap())
    });
    assert!((1..=step.min(count)).contains(&first), "part {first} of {step} has points");
    let points = (first..=count).step_by(step);
    eprintln!("ASTRA117 part {first} of {step}: {} of {count} points", points.clone().count());
    points
}

/// The libtest name of the running test, so its child copy runs only it.
fn current_test() -> String {
    std::thread::current().name().expect("libtest names each test thread").to_owned()
}

fn turn_crash_child() {
    let root = PathBuf::from(std::env::var_os("CV_TURN_CHILD_ROOT").unwrap());
    let state = PathBuf::from(std::env::var_os("CV_TURN_CHILD_STATE").unwrap());
    let operation = std::env::var("CV_TURN_CHILD_OP").unwrap();
    let point = std::env::var("CV_TURN_CHILD_POINT").unwrap().parse::<usize>().unwrap();
    let log = PathBuf::from(std::env::var_os("CV_TURN_CHILD_LOG").unwrap());
    let mut store = TurnStore::open(&root, &state).unwrap();
    store.set_policy(LONG_HISTORY);
    if operation == "external" {
        store.begin("external", 1).unwrap();
        for step in 0..EXTERNAL_POINTS {
            let index = step / 3;
            let path = root.join(format!("fișier {index:03}.bin"));
            match step % 3 {
                0 => fs::write(path, [255, 8, index as u8]).unwrap(),
                1 => fs::rename(path, root.join(format!("redenumit {index:03}.bin"))).unwrap(),
                _ => fs::write(root.join(format!("nou {index:03}.bin")), [0, 255, index as u8])
                    .unwrap(),
            }
            if step + 1 == point {
                std::process::exit(91);
            }
        }
        store.finish("external", 2).unwrap();
    } else {
        install_crash_observer(&mut store, point, log);
        match operation.as_str() {
            "undo" => {
                store.undo("turn", 3).unwrap();
            }
            "redo" => {
                store.redo("turn", 4).unwrap();
            }
            "sweep" => {
                store.sweep(i64::MAX / 2).unwrap();
            }
            other => panic!("unknown operation {other}"),
        }
    }
}

#[test]
fn crashes_during_external_turn_restore_whole_before_tree_at_180_distinct_mutations() {
    if crash_child_requested() {
        return;
    }
    for point in campaign_points(EXTERNAL_POINTS) {
        let fixture = Fixture::new("external");
        seed(&fixture.root, EXTERNAL_POINTS / 3);
        let before = bytes_tree(&fixture.root);
        let status = run_child(&fixture, "external", point, &fixture.base.join("events"));
        assert_eq!(status.code(), Some(91), "point {point} was reached");
        fixture.store().recover(10).unwrap();
        assert_eq!(
            bytes_tree(&fixture.root),
            before,
            "external mutation point {point} left a mixed tree"
        );
        fixture.store().recover(11).unwrap();
        assert_eq!(bytes_tree(&fixture.root), before, "recovery must be idempotent");
    }
    eprintln!("ASTRA117 external turn crash mutations: {EXTERNAL_POINTS}");
}

#[test]
fn crashes_at_every_undo_boundary_recover_to_exactly_before_or_after() {
    if crash_child_requested() {
        return;
    }
    let probe = Fixture::new("undo-probe");
    seed(&probe.root, 120);
    let before = bytes_tree(&probe.root);
    // Capture once; every child starts from a byte-identical copy of that
    // durable state at the same canonical workspace path.
    let store = probe.store();
    store.begin("turn", 1).unwrap();
    edit(&probe.root, 120);
    store.finish("turn", 2).unwrap();
    let after = bytes_tree(&probe.root);
    // The reset below replaces the root itself. Release its retained directory
    // capability first; Windows correctly refuses deletion while it is open.
    drop(store);
    backup_fixture(&probe);
    let log = probe.base.join("events");
    assert!(run_child(&probe, "undo", usize::MAX, &log).success());
    let labels = fs::read_to_string(log).unwrap().lines().map(str::to_owned).collect::<Vec<_>>();
    assert!(labels.len() >= 220, "need at least 220 real undo boundaries, got {}", labels.len());
    assert_eq!(
        labels.iter().collect::<BTreeSet<_>>().len(),
        labels.len(),
        "undo boundary names identify distinct mutations"
    );
    for point in campaign_points(labels.len()) {
        reset_fixture(&probe);
        let status = run_child(&probe, "undo", point, &probe.base.join("events"));
        assert_eq!(status.code(), Some(91), "undo boundary {point}: {}", labels[point - 1]);
        probe.store().recover(10).unwrap();
        let actual = bytes_tree(&probe.root);
        assert!(
            actual == before || actual == after,
            "undo boundary {point}: {} left a mixed tree",
            labels[point - 1]
        );
    }
    eprintln!("ASTRA117 undo crash boundaries: {}", labels.len());
}

fn prepare_sweep(fixture: &Fixture) {
    let store = fixture.store();
    for turn in 0i64..120 {
        let id = format!("turn-{turn:03}");
        store.begin(&id, turn * 2).unwrap();
        fs::write(fixture.root.join("counter"), turn.to_le_bytes()).unwrap();
        store.finish(&id, turn * 2 + 1).unwrap();
    }
}

#[test]
fn crashes_at_every_sweep_boundary_preserve_workspace_and_remaining_undo_images() {
    if crash_child_requested() {
        return;
    }
    let probe = Fixture::new("sweep-probe");
    prepare_sweep(&probe);
    let expected = bytes_tree(&probe.root);
    backup_fixture(&probe);
    let log = probe.base.join("events");
    assert!(run_child(&probe, "sweep", usize::MAX, &log).success());
    let labels = fs::read_to_string(log).unwrap().lines().map(str::to_owned).collect::<Vec<_>>();
    assert!(labels.len() >= 100, "need at least 100 sweep boundaries, got {}", labels.len());
    assert_eq!(
        labels.iter().collect::<BTreeSet<_>>().len(),
        labels.len(),
        "sweep boundary names identify distinct retired records"
    );
    for point in campaign_points(labels.len()) {
        reset_fixture(&probe);
        let status = run_child(&probe, "sweep", point, &probe.base.join("events"));
        assert_eq!(status.code(), Some(91), "sweep boundary {point}: {}", labels[point - 1]);
        let store = probe.store();
        store.recover(i64::MAX / 2 + 10).unwrap();
        assert_eq!(bytes_tree(&probe.root), expected, "sweep boundary {point} modified workspace");
        if let Some(latest) = store.list().unwrap().last() {
            assert_eq!(latest.status, TurnStatus::Complete);
            // The newest retained turn still has both images, even if the
            // collector died after retiring some older manifest names.
            store.undo(&latest.id, 10).unwrap();
            assert_eq!(fs::read(probe.root.join("counter")).unwrap(), 118i64.to_le_bytes());
            store.redo(&latest.id, 11).unwrap();
            assert_eq!(bytes_tree(&probe.root), expected);
        }
        // A repeated collection must be safe after any interrupted deletion.
        store.sweep(i64::MAX / 2).unwrap();
        assert_eq!(bytes_tree(&probe.root), expected);
    }
    eprintln!("ASTRA117 sweep crash boundaries: {}", labels.len());
}

#[test]
fn fifty_turns_undo_then_redo_exactly_without_changing_unrelated_human_file() {
    let fixture = Fixture::new("fifty");
    fs::write(fixture.root.join("document cu diacritice șț.bin"), [0, 255, 12]).unwrap();
    let mut states = vec![bytes_tree(&fixture.root)];
    let store = fixture.store();
    for turn in 0i64..50 {
        let id = format!("turn-{turn:03}");
        store.begin(&id, turn * 2).unwrap();
        fs::write(fixture.root.join("document cu diacritice șț.bin"), turn.to_le_bytes()).unwrap();
        fs::write(fixture.root.join(format!("created {turn:03}")), [turn as u8, 0, 255]).unwrap();
        if turn > 0 {
            fs::rename(
                fixture.root.join(format!("created {:03}", turn - 1)),
                fixture.root.join(format!("renamed {:03}", turn - 1)),
            )
            .unwrap();
        }
        store.finish(&id, turn * 2 + 1).unwrap();
        states.push(bytes_tree(&fixture.root));
    }
    fs::write(fixture.root.join("human unrelated"), b"preserve me").unwrap();
    let human = bytes_tree(&fixture.root)[Path::new("human unrelated")].clone();
    for turn in (0i64..50).rev() {
        store.undo(&format!("turn-{turn:03}"), 1000 + turn).unwrap();
        let mut expected = states[turn as usize].clone();
        expected.insert("human unrelated".into(), human.clone());
        assert_eq!(bytes_tree(&fixture.root), expected, "undo {turn}");
    }
    for turn in 0i64..50 {
        store.redo(&format!("turn-{turn:03}"), 2000 + turn).unwrap();
        let mut expected = states[turn as usize + 1].clone();
        expected.insert("human unrelated".into(), human.clone());
        assert_eq!(bytes_tree(&fixture.root), expected, "redo {turn}");
    }
}

#[test]
fn two_parallel_worktrees_using_one_state_base_keep_independent_turns() {
    let fixture = Fixture::new("worktrees");
    let repo = fixture.base.join("repository");
    fs::create_dir(&repo).unwrap();
    for args in [
        vec!["init", "-q"],
        vec![
            "-c",
            "user.name=Turn Test",
            "-c",
            "user.email=turn@example.invalid",
            "commit",
            "--allow-empty",
            "-qm",
            "initial",
        ],
    ] {
        assert!(Command::new("git").args(args).current_dir(&repo).status().unwrap().success());
    }
    let roots = [fixture.base.join("worktree one"), fixture.base.join("worktree două")];
    for (index, root) in roots.iter().enumerate() {
        assert!(Command::new("git")
            .args(["worktree", "add", "-qb", &format!("branch-{index}")])
            .arg(root)
            .current_dir(&repo)
            .status()
            .unwrap()
            .success());
    }
    let handles = roots
        .iter()
        .enumerate()
        .map(|(index, root)| {
            let root = root.clone();
            let state = fixture.state.clone();
            std::thread::spawn(move || {
                fs::write(root.join("file"), format!("before {index}")).unwrap();
                let store = TurnStore::open(&root, &state).unwrap();
                store.begin("same-turn-id", 1).unwrap();
                fs::write(root.join("file"), format!("after {index}")).unwrap();
                store.finish("same-turn-id", 2).unwrap();
                store.undo("same-turn-id", 3).unwrap();
                assert_eq!(
                    fs::read_to_string(root.join("file")).unwrap(),
                    format!("before {index}")
                );
                store.redo("same-turn-id", 4).unwrap();
                assert_eq!(
                    fs::read_to_string(root.join("file")).unwrap(),
                    format!("after {index}")
                );
            })
        })
        .collect::<Vec<_>>();
    for handle in handles {
        handle.join().unwrap();
    }
}

#[test]
#[cfg(unix)]
fn relative_symlink_round_trip_never_writes_through_link() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new("symlinks");
    fs::create_dir(fixture.root.join("sub folder")).unwrap();
    fs::write(fixture.root.join("sub folder/țintă.bin"), [0, 255, 44]).unwrap();
    fs::write(fixture.root.join("altă țintă.bin"), [22, 0, 255]).unwrap();
    let link = fixture.root.join("legătură cu spații");
    symlink("sub folder/țintă.bin", &link).unwrap();
    let before = bytes_tree(&fixture.root);
    let store = fixture.store();
    store.begin("links", 1).unwrap();
    fs::remove_file(&link).unwrap();
    symlink("altă țintă.bin", &link).unwrap();
    let after = bytes_tree(&fixture.root);
    store.finish("links", 2).unwrap();
    store.undo("links", 3).unwrap();
    assert_eq!(bytes_tree(&fixture.root), before);
    assert_eq!(fs::read_link(&link).unwrap(), PathBuf::from("sub folder/țintă.bin"));
    store.redo("links", 4).unwrap();
    assert_eq!(bytes_tree(&fixture.root), after);
    assert_eq!(fs::read_link(&link).unwrap(), PathBuf::from("altă țintă.bin"));
}

#[test]
#[ignore = "writes and hashes a real 1 GiB file; run explicitly in release mode"]
fn one_gib_file_round_trip_is_streamed_and_byte_exact() {
    let fixture = Fixture::new("one-gib");
    let path = fixture.root.join("mare 1 GB șț.bin");
    let mut file = fs::File::create(&path).unwrap();
    file.set_len(1024 * 1024 * 1024).unwrap();
    file.seek(SeekFrom::Start(0)).unwrap();
    file.write_all(b"start-before").unwrap();
    file.seek(SeekFrom::End(-12)).unwrap();
    file.write_all(b"end---before").unwrap();
    file.sync_all().unwrap();
    drop(file);
    let limits = FsLimits { max_file_bytes: 2 * 1024 * 1024 * 1024, ..FsLimits::DEFAULT };
    let before_digest = hash_file(&path, &limits).unwrap();
    let store = fixture.store();
    store.begin("large", 1).unwrap();
    let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::Start(0)).unwrap();
    file.write_all(b"start--after").unwrap();
    file.seek(SeekFrom::End(-12)).unwrap();
    file.write_all(b"end----after").unwrap();
    file.sync_all().unwrap();
    drop(file);
    let after_digest = hash_file(&path, &limits).unwrap();
    store.finish("large", 2).unwrap();
    store.undo("large", 3).unwrap();
    assert_eq!(hash_file(&path, &limits).unwrap(), before_digest);
    let mut first = [0; 12];
    let mut last = [0; 12];
    let mut file = fs::File::open(&path).unwrap();
    file.read_exact(&mut first).unwrap();
    file.seek(SeekFrom::End(-12)).unwrap();
    file.read_exact(&mut last).unwrap();
    assert_eq!(&first, b"start-before");
    assert_eq!(&last, b"end---before");
    store.redo("large", 4).unwrap();
    assert_eq!(hash_file(&path, &limits).unwrap(), after_digest);
    let mut file = fs::File::open(&path).unwrap();
    file.read_exact(&mut first).unwrap();
    file.seek(SeekFrom::End(-12)).unwrap();
    file.read_exact(&mut last).unwrap();
    assert_eq!(&first, b"start--after");
    assert_eq!(&last, b"end----after");
    assert_eq!(fs::metadata(path).unwrap().len(), 1024 * 1024 * 1024);
}

#[test]
fn kill_during_streaming_undo_removes_its_partially_written_workspace_staging_file() {
    if crash_child_requested() {
        return;
    }
    let fixture = Fixture::new("streaming-undo");
    let path = fixture.root.join("large file.bin");
    for name in [".creator-tmp-unrelated", ".creator-turn-unrelated"] {
        fs::write(fixture.root.join(name), b"human-owned contents").unwrap();
    }
    let file = fs::File::create(&path).unwrap();
    // Unoptimised SHA-256 is deliberately exercised by `cargo test` too;
    // scale the payload, while retaining a real interrupted stream in both
    // profiles. Release qualification uses the full 256 MiB payload.
    const BYTES: u64 = if cfg!(debug_assertions) { 16 * 1024 * 1024 } else { 256 * 1024 * 1024 };
    file.set_len(BYTES).unwrap();
    drop(file);
    let limits = FsLimits { max_file_bytes: BYTES, ..FsLimits::DEFAULT };
    let before_digest = hash_file(&path, &limits).unwrap();
    let store = fixture.store();
    store.begin("turn", 1).unwrap();
    let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::Start(BYTES / 2)).unwrap();
    file.write_all(b"changed content").unwrap();
    file.sync_all().unwrap();
    drop(file);
    let completed = store.finish("turn", 2).unwrap();
    assert!(completed.changes.iter().any(|change| change.path == Path::new("large file.bin")),
        "the interrupted stream must actually be included in the turn's undo");

    let mut child = Command::new(worker_executable())
        .args(["--exact", &current_test(), "--nocapture"])
        .env("CV_TURN_CHILD_ROOT", &fixture.root)
        .env("CV_TURN_CHILD_STATE", &fixture.state)
        .env("CV_TURN_CHILD_OP", "undo")
        .env("CV_TURN_CHILD_POINT", usize::MAX.to_string())
        .env("CV_TURN_CHILD_LOG", fixture.base.join("events"))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    let killed_staging = loop {
        let mut growing = None;
        for entry in fs::read_dir(&fixture.root).unwrap().map(Result::unwrap) {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if (name.starts_with(".creator-tmp-") || name.starts_with(".creator-turn-"))
                && name.contains(&format!("-{}-", child.id()))
            {
                // Windows directory entries can keep the size from creation
                // until the writer closes. Query the live file, not scan data.
                let bytes = match fs::metadata(entry.path()) {
                    Ok(metadata) => metadata.len(),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => panic!("cannot inspect streaming workspace stage: {error}"),
                };
                if bytes > 0 && bytes < BYTES {
                    growing = Some(entry.path());
                    break;
                }
            }
        }
        if let Some(path) = growing {
            child.kill().unwrap();
            assert!(!child.wait().unwrap().success());
            break path;
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!(
                "undo child exited {status} before a partial workspace staging file was observed"
            );
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("did not observe streaming workspace staging within 60s");
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    };
    assert!(
        killed_staging.exists(),
        "the child really died while its sibling staging file existed"
    );
    store.recover(10).unwrap();
    let names = fs::read_dir(&fixture.root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        names,
        BTreeSet::from(
            ["large file.bin", ".creator-tmp-unrelated", ".creator-turn-unrelated"]
                .map(std::ffi::OsString::from)
        ),
        "recovery must leave exactly the pre-turn namespace, including no partial staging file"
    );
    assert_eq!(hash_file(&path, &limits).unwrap(), before_digest);
    for name in [".creator-tmp-unrelated", ".creator-turn-unrelated"] {
        assert_eq!(fs::read(fixture.root.join(name)).unwrap(), b"human-owned contents");
    }
    assert!(!killed_staging.exists(), "the aborted streaming copy must be removed at restart");
}
