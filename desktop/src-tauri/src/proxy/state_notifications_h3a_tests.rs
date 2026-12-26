//! n10 H3-a (STARE-97 #98): on the real profile, with no agent running, the
//! `state-notifications` thread held 34.7% of a core: it re-walked every
//! watched tree once a second (13,950 entries, p50 587 ms per walk) although
//! nothing had changed. These tests count work, not time: whole-tree walks
//! while idle on a ~14,000-file fixture. The tree semantics the retired
//! astra132 harness covered (it no longer compiles against this module) are
//! kept here too, so the cheaper watcher is held to the same notifications.
use super::*;
use std::time::Instant;

/// Like the real journal and workspaces: `files` JSON files in 50 folders.
fn tree(root: &Path, files: usize) {
    for index in 0..files {
        let folder = root.join(format!("cws_{:02}", index % 50)).join(".creator");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join(format!("c{index:06}.json")), b"{}").unwrap();
    }
}

fn await_change(broker: &StateNotifications, source: usize, previous: u64) -> Duration {
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(3) {
        if broker.versions().is_some_and(|v| v[source] > previous) {
            return started.elapsed();
        }
        thread::sleep(Duration::from_millis(5));
    }
    panic!("source {source} did not change within 3 s");
}

fn version(broker: &StateNotifications, source: usize) -> u64 {
    broker.versions().expect("coverage")[source]
}

#[test]
fn n10_h3a_an_idle_watcher_does_not_rewalk_unchanged_trees() {
    let fixture = tempfile::tempdir().unwrap();
    let workspaces = fixture.path().join("workspaces");
    let journal = fixture.path().join("agent");
    tree(&workspaces, 7_000);
    tree(&journal, 7_000);
    let broker = StateNotifications::start(vec![
        WatchSpec::file(fixture.path().join("settings.json"), vec![0]),
        WatchSpec::tree(workspaces.clone(), vec![2, 3, 4]),
        WatchSpec::tree(journal.clone(), vec![2, 3, 4]),
    ])
    .unwrap();
    // Settle: what the watcher does once after it starts is not idle work.
    thread::sleep(Duration::from_millis(2500));
    let walks = broker.tree_walks();
    thread::sleep(Duration::from_secs(5));
    let idle = broker.tree_walks() - walks;
    println!("PERF h3a_idle_tree_walks_in_5s={idle} entries_read_in_5s~{}", idle * 14_102);
    assert_eq!(idle, 0, "nothing changed, yet the whole trees were re-walked {idle} times in 5 s");

    // A real change deep in either tree is still announced.
    for (root, folder) in [(&journal, "cws_17"), (&workspaces, "cws_33")] {
        let before = version(&broker, 2);
        fs::write(root.join(folder).join(".creator").join("c000017.json"), b"{\"changed\":true}").unwrap();
        println!("PERF h3a_change_seen_after_ms={}", await_change(&broker, 2, before).as_millis());
    }
    // A new folder with a new file, then its removal.
    let before = version(&broker, 3);
    fs::create_dir_all(journal.join("run_new")).unwrap();
    fs::write(journal.join("run_new").join("events.jsonl"), b"{}\n").unwrap();
    await_change(&broker, 3, before);
    let before = version(&broker, 3);
    fs::remove_dir_all(journal.join("run_new")).unwrap();
    await_change(&broker, 3, before);
}

#[test]
fn n10_h3a_reads_locks_and_private_temporaries_do_not_notify() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().to_owned();
    fs::create_dir(root.join(".creator")).unwrap();
    let file = root.join(".creator/conversations.json");
    fs::write(&file, b"[]").unwrap();
    let broker = StateNotifications::start(vec![WatchSpec::tree(root.clone(), vec![2])]).unwrap();
    thread::sleep(Duration::from_millis(300));
    let before = broker.versions().unwrap();
    fs::read(&file).unwrap();
    fs::write(root.join(".creator/conversations.json.write.lock"), b"lock").unwrap();
    // A lock directory with its owner record (`processGenerationLock`): JSON
    // the census would hash if it walked into names holding `.lock`.
    fs::create_dir(root.join(".creator/conversations.json.lock")).unwrap();
    fs::write(root.join(".creator/conversations.json.lock/owner.json"), b"{}").unwrap();
    fs::create_dir(root.join(".tmp-private")).unwrap();
    fs::write(root.join(".tmp-private/transient.json"), b"pending").unwrap();
    fs::create_dir(root.join("worker-leases")).unwrap();
    for beat in 0..4 {
        fs::write(root.join("worker-leases/run_a.worker.json"), format!("{{\"beat\":{beat}}}")).unwrap();
        thread::sleep(Duration::from_millis(150));
    }
    thread::sleep(Duration::from_millis(1200));
    assert_eq!(broker.versions().unwrap(), before);
    fs::write(root.join("events.jsonl"), b"{}\n").unwrap();
    await_change(&broker, 2, before[2]);
}

#[test]
fn n10_h3a_a_missing_tree_is_seen_when_created_removed_and_created_again() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().join("later");
    let broker = StateNotifications::start(vec![WatchSpec::tree(root.clone(), vec![2, 4])]).unwrap();
    fs::create_dir(&root).unwrap();
    fs::write(root.join("conversations.json"), b"[]").unwrap();
    await_change(&broker, 2, 0);
    let before = version(&broker, 2);
    fs::remove_dir_all(&root).unwrap();
    await_change(&broker, 2, before);
    let before = version(&broker, 2);
    fs::create_dir(&root).unwrap();
    fs::write(root.join("conversations.json"), b"[1]").unwrap();
    await_change(&broker, 2, before);
    // And the tree created again is followed for changes, too.
    let before = version(&broker, 2);
    fs::write(root.join("conversations.json"), b"[1,2]").unwrap();
    await_change(&broker, 2, before);
}

#[test]
fn n10_h3a_an_external_project_folder_is_followed_without_reading_its_content() {
    let fixture = tempfile::tempdir().unwrap();
    let registry = fixture.path().join("registry");
    fs::create_dir_all(registry.join("cws_a/.creator")).unwrap();
    let external = fixture.path().join("external");
    fs::create_dir(&external).unwrap();
    fs::write(registry.join("cws_a/.creator/workspace-root.json"), serde_json::json!({"schemaVersion":2,"rootDir":external}).to_string()).unwrap();
    let broker = StateNotifications::start(vec![WatchSpec::tree(registry, vec![2, 3, 4])]).unwrap();
    thread::sleep(Duration::from_millis(300));
    let before = version(&broker, 2);
    fs::remove_dir(&external).unwrap();
    await_change(&broker, 2, before);
    let before = version(&broker, 2);
    fs::create_dir(&external).unwrap();
    await_change(&broker, 2, before);
    // The recreated folder is watched again within a tree period, and arming says `files` once.
    thread::sleep(Duration::from_millis(1300));
    let before = broker.versions().unwrap();
    fs::write(external.join("project.json"), b"opaque project data").unwrap();
    // 27 Nov 2026: the write is announced on `files`, by the system's word alone. The project's
    // content is still never read, so the app's own sources (unread, running, ...) do not move.
    await_change(&broker, FILES, before[FILES]);
    thread::sleep(Duration::from_millis(1500));
    assert_eq!(broker.versions().unwrap()[..FILES], before[..FILES]);
}

/// The once-a-minute walk of a watched tree (a change the system reported
/// late is still announced) and the walk a changed outside folder asks for.
#[test]
fn n10_h3a_a_watched_tree_is_still_walked_once_a_minute_and_when_an_outside_folder_changes() {
    let fixture = tempfile::tempdir().unwrap();
    let registry = fixture.path().join("registry");
    fs::create_dir_all(registry.join("cws_a/.creator")).unwrap();
    let external = fixture.path().join("external");
    fs::create_dir(&external).unwrap();
    fs::write(registry.join("cws_a/.creator/workspace-root.json"), serde_json::json!({"schemaVersion":2,"rootDir":external}).to_string()).unwrap();
    let spec = WatchSpec::tree(registry.clone(), vec![2]);
    let mut watch = TreeWatch::new(registry);
    assert!(watch.needs_walk(), "the first period after arming walks once");
    census(&spec, Some(&mut watch)).unwrap();
    assert!(watch.watcher.is_some(), "the system watches the tree");
    assert_eq!(watch.outside, BTreeMap::from([(external.clone(), identity(&external))]));
    thread::sleep(Duration::from_millis(300));
    let _ = watch.changed.swap(false, std::sync::atomic::Ordering::AcqRel);
    for period in 1..WATCHED_TREE_WALK_PERIODS {
        assert!(!watch.needs_walk(), "walked again at idle period {period}");
    }
    assert!(watch.needs_walk(), "a watched tree is walked again after a minute");
    census(&spec, Some(&mut watch)).unwrap();
    assert!(!watch.needs_walk());
    fs::remove_dir(&external).unwrap();
    assert!(watch.needs_walk(), "the project folder outside the tree changed");
}

/// RV2 F1: Windows drops a burst that overflows its buffer without any event
/// (notify 8 ignores the zero-byte read). So after a walk an announcement
/// asked for, the tree is walked again once the announcements stop (3 periods
/// later) and once more later (10 periods), then not again until the next
/// announcement or the once-a-minute walk. Counts walks, period by period.
#[test]
fn n10_h3a_after_announced_changes_the_tree_is_walked_again_once_they_stop() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().join("journal");
    fs::create_dir(&root).unwrap();
    let spec = WatchSpec::tree(root.clone(), vec![2]);
    let mut watch = TreeWatch::new(root.clone());
    assert!(watch.needs_walk(), "the walk after arming");
    census(&spec, Some(&mut watch)).unwrap();
    thread::sleep(Duration::from_millis(300));
    let _ = watch.changed.swap(false, std::sync::atomic::Ordering::AcqRel);
    watch.quiet = None;
    for period in 1..20 {
        assert!(!watch.needs_walk(), "idle period {period} walked");
    }
    fs::write(root.join("events.jsonl"), b"{}\n").unwrap();
    thread::sleep(Duration::from_millis(300));
    let mut walked = Vec::new();
    let mut hashes = Vec::new();
    for period in 0..30 {
        if period == 1 {
            // The burst's last change, whose announcement Windows dropped.
            fs::write(root.join("events.jsonl"), b"{}\n{\"last\":true}\n").unwrap();
            thread::sleep(Duration::from_millis(300));
            let _ = watch.changed.swap(false, std::sync::atomic::Ordering::AcqRel);
        }
        if watch.needs_walk() {
            walked.push(period);
            hashes.push(census(&spec, Some(&mut watch)).unwrap());
        }
    }
    assert_eq!(walked, vec![0, 3, 10], "the announced walk, then two settling walks, then nothing");
    assert_ne!(hashes[0], hashes[1], "the settling walk finds the change nobody announced");
}

// RV2: the two astra132 tests that go through the changed loop, moved here
// unchanged in what they check.

#[test]
fn n10_h3a_failed_or_expired_producer_health_revokes_coverage_and_recovery_resynchronizes() {
    use crate::sidecar_supervisor::{demand::{DemandConfig, NodeDemand}, SidecarPhase, SidecarReason, SidecarStatus};
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let signals = root.join(".state-notifications");
    fs::create_dir(&signals).unwrap();
    let health = signals.join("producer-health.json");
    fs::write(&health, serde_json::json!({"pid":std::process::id(),"failed":false}).to_string()).unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), root.to_string_lossy().into_owned()),
        ("CODEVALANCHE_WORKSPACE_ROOT".into(), root.join("workspaces").to_string_lossy().into_owned()),
        ("CODEVALANCHE_AGENT_EVENT_LOG_ROOT".into(), root.join("agent").to_string_lossy().into_owned()),
    ]);
    let broker = StateNotifications::for_profile(&env, &root.join("settings.json")).unwrap();
    fs::write(&health, serde_json::json!({"pid":std::process::id(),"failed":true}).to_string()).unwrap();
    thread::sleep(Duration::from_millis(250));
    assert!(broker.versions().is_none(), "failed publisher must resume legacy polling");
    fs::write(&health, serde_json::json!({"pid":std::process::id(),"failed":false}).to_string()).unwrap();
    thread::sleep(Duration::from_millis(250));
    assert!(broker.versions().is_some());
    let file = fs::OpenOptions::new().write(true).open(&health).unwrap();
    file.set_times(fs::FileTimes::new().set_modified(std::time::SystemTime::now() - Duration::from_secs(5))).unwrap();
    thread::sleep(Duration::from_millis(250));
    assert!(broker.versions().is_none(), "silent producer stalls must resume polling");
    let demand = NodeDemand::new(DemandConfig::from_values(Some("1"), None), false, Arc::new(|| Ok(())), Arc::new(|| Ok(())));
    broker.bind_sidecar_status(Some(Arc::new(SidecarStatus::pinned(SidecarPhase::Stopped, SidecarReason::Shutdown))), Some(demand.clone()));
    thread::sleep(Duration::from_millis(250));
    assert!(broker.versions().is_some(), "intentional Node sleep does not invalidate a kept observation");
    demand.stop();
    thread::sleep(Duration::from_millis(250));
    assert!(broker.versions().is_none(), "a stopped backend cannot masquerade as intentional sleep");
    let entered = Arc::new(std::sync::Barrier::new(2));
    let release = Arc::new(std::sync::Barrier::new(2));
    let (signal, wait) = (entered.clone(), release.clone());
    let mut config = DemandConfig::from_values(Some("1"), None);
    config.idle_timeout = Duration::ZERO;
    let sleeping = NodeDemand::new(config, true, Arc::new(|| Ok(())), Arc::new(move || { signal.wait(); wait.wait(); Ok(()) }));
    sleeping.set_observer(Arc::new(|| crate::sidecar_supervisor::demand::IdleObservation::Idle));
    broker.bind_sidecar_status(Some(Arc::new(SidecarStatus::pinned(SidecarPhase::Stopped, SidecarReason::Shutdown))), Some(sleeping.clone()));
    let worker = thread::spawn(move || sleeping.try_sleep(Instant::now()).unwrap());
    entered.wait();
    thread::sleep(Duration::from_millis(250));
    let retained = broker.versions().is_some();
    release.wait();
    assert!(worker.join().unwrap());
    assert!(retained, "a committed sleep with PID0 must not make UI fallback wake Node again");
}

#[test]
fn n10_h3a_a_failing_census_is_not_rewalked_every_scan() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().join("workspaces");
    tree(&root, 300);
    let broker = StateNotifications::start(vec![WatchSpec::tree(root.clone(), vec![2, 3, 4])]).unwrap();
    let last = root.join("zz_last").join(".creator");
    fs::create_dir_all(&last).unwrap();
    fs::write(last.join("workspace-root.json"), br#"{"schemaVersion":0}"#).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while broker.versions().is_some() {
        assert!(Instant::now() < deadline, "an invalid census must withdraw coverage");
        thread::sleep(Duration::from_millis(10));
    }
    let walks = broker.tree_walks();
    thread::sleep(Duration::from_millis(3000));
    let during = broker.tree_walks() - walks;
    assert!(during <= 4, "the failed census was re-walked {during} times in 3 s");
    fs::write(last.join("workspace-root.json"), serde_json::json!({"schemaVersion":2,"rootDir":fixture.path().join("external")}).to_string()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while broker.versions().is_none() {
        assert!(Instant::now() < deadline, "once repaired, coverage must come back");
        thread::sleep(Duration::from_millis(20));
    }
}

thread_local! {
    pub(super) static IDENTITY_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn idle_project_identity_reads_are_shared_and_replacement_still_rearms() {
    let fixture = tempfile::tempdir().unwrap();
    let registry = fixture.path().join("registry");
    let mut folders = Vec::new();
    for index in 0..4 {
        let project = fixture.path().join(format!("external-{index}"));
        let record = registry.join(index.to_string());
        fs::create_dir(&project).unwrap();
        fs::create_dir_all(&record).unwrap();
        let pointer = serde_json::json!({"schemaVersion":2, "rootDir":project});
        fs::write(record.join("workspace-root.json"), pointer.to_string()).unwrap();
        folders.push(project);
    }
    let spec = WatchSpec::tree(registry.clone(), vec![2]);
    let mut trees = [Some(TreeWatch::new(registry))];
    let mut projects = ProjectWatches::new();
    let tree = trees[0].as_mut().unwrap();
    assert!(tree.needs_walk());
    let initial = census(&spec, Some(tree)).unwrap();
    assert!(projects.take_from(&trees));
    assert_eq!(projects.watchers.len(), folders.len());

    const PERIODS: usize = 60;
    IDENTITY_READS.set(0);
    for _ in 0..PERIODS {
        // Drive a silent registry, even if Windows delivered a late setup event.
        let tree = trees[0].as_mut().unwrap();
        tree.changed.store(false, std::sync::atomic::Ordering::Release);
        assert!(!tree.needs_walk());
        assert!(!projects.take_from(&trees), "no files event on a quiet period");
    }
    let reads = IDENTITY_READS.get();
    let useful = PERIODS * (1 + folders.len()); // one registry plus every external folder
    println!("periods={PERIODS} reads={reads} useful={useful} extra={}", reads.saturating_sub(useful));
    assert_eq!(reads, useful, "do not re-read folder identities to retain a watch");

    // The registry has not changed. Its pointer now names a missing directory,
    // then a new one. Both transitions must still be noticed on the next pass.
    let folder = &folders[0];
    fs::rename(folder, fixture.path().join("moved")).unwrap();
    let tree = trees[0].as_mut().unwrap();
    assert!(tree.needs_walk());
    let absent = census(&spec, Some(tree)).unwrap();
    assert_ne!(absent, initial);
    projects.take_from(&trees);
    assert!(!projects.watchers.contains_key(folder));
    fs::create_dir(folder).unwrap();
    let tree = trees[0].as_mut().unwrap();
    assert!(tree.needs_walk());
    assert_ne!(census(&spec, Some(tree)).unwrap(), absent);
    assert!(projects.take_from(&trees), "rearming publishes a files event");
    assert_eq!(projects.watchers.len(), folders.len());
}

#[test]
fn incomplete_scan_preserves_last_good_readings_until_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("settings.json");
    let tree = dir.path().join("workspaces");
    fs::create_dir(&tree).unwrap();
    let mut watches = [
        WatchEntry::new(WatchSpec::file(file.clone(), vec![0])).unwrap(),
        WatchEntry::new(WatchSpec::tree(tree.clone(), vec![2, 3])).unwrap(),
    ];
    let walks = std::sync::atomic::AtomicU64::new(0);
    let mut versions = [0; SOURCE_COUNT];
    let initial = watches[0].previous;
    fs::write(file, "{}").unwrap();
    let pointer = tree.join("workspace-root.json");
    fs::write(&pointer, "{}").unwrap();
    assert_eq!(refresh(&mut watches, true, false, &walks, &mut versions), Err(()));
    assert_eq!(versions, [0; SOURCE_COUNT]);
    assert_eq!(watches[0].previous, initial);
    let valid = serde_json::json!({"schemaVersion": 2, "rootDir": dir.path().join("project")});
    fs::write(pointer, valid.to_string()).unwrap();
    assert_eq!(refresh(&mut watches, false, true, &walks, &mut versions), Ok(true));
    assert_eq!(refresh(&mut watches, false, false, &walks, &mut versions), Ok(false));
    assert_eq!(versions[..4], [1, 0, 1, 1]);
    assert_eq!(walks.load(std::sync::atomic::Ordering::Relaxed), 2);
    assert_ne!(watches[0].previous, initial);
}

/// Process-wide I/O counters also count every other test running in the same
/// process. A measuring test calls this first: in a normal run it re-runs only
/// itself in a fresh process, checks that copy passed and returns true; in that
/// copy it returns false and the test measures alone.
#[cfg(windows)]
pub(super) fn passed_in_a_process_of_its_own() -> bool {
    const ALONE: &str = "CODEVALANCHE_TEST_MEASURE_ALONE";
    if std::env::var_os(ALONE).is_some() {
        return false;
    }
    let test = std::thread::current().name().expect("libtest names each test thread").to_owned();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &test, "--nocapture", "--test-threads=1"])
        .env(ALONE, "1")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{test} alone:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    true
}

#[cfg(windows)]
pub(super) fn other_operations() -> u64 {
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessIoCounters, IO_COUNTERS};
    let mut counters = IO_COUNTERS::default();
    // SAFETY: the current process pseudo-handle and writable local counters.
    assert_ne!(unsafe { GetProcessIoCounters(GetCurrentProcess(), &mut counters) }, 0);
    counters.OtherOperationCount
}

#[test]
fn retired_folder_callbacks_never_wake_other_projects_or_a_reopened_folder() {
    use std::sync::atomic::Ordering::Release;
    let fixture = tempfile::tempdir().unwrap();
    let a = fixture.path().join("a");
    let b = fixture.path().join("b");
    fs::create_dir(&a).unwrap();
    fs::create_dir(&b).unwrap();
    let both = BTreeMap::from([(a.as_path(), identity(&a)), (b.as_path(), identity(&b))]);
    let only_b = BTreeMap::from([(b.as_path(), identity(&b))]);
    let mut projects = ProjectWatches::new();
    assert!(projects.take(&both));
    let retired = projects.watchers[&a].changed.clone();
    retired.store(true, Release);
    assert!(!projects.take(&only_b));
    retired.store(true, Release);
    assert!(!projects.take(&only_b));
    assert!(projects.take(&both));
    retired.store(true, Release);
    assert!(!projects.take(&both));
    for path in [&a, &b] {
        projects.watchers[path].changed.store(true, Release);
    }
    assert!(projects.take(&both));
    assert!(!projects.take(&both));
    projects.watchers[&b].changed.store(true, Release);
    assert!(projects.take(&only_b));
}
