//! L3b: the native outcome of the turn snapshot limit equals Node's. These run
//! on every platform: they drive the real authority, custody store and turn
//! store up to the spawn request, which is where the turn is decided.
use super::super::*;
use super::*;
use std::process::Command;

fn limit_exceeded() -> AgentResult<()> {
    Err(unavailable(LIMIT_EXCEEDED))
}

#[test]
fn limit_exceeded_runs_without_a_turn_and_skips_the_folder_for_a_day() {
    let roots = TooLargeRoots::default();
    let (root, other) = (Path::new("/w/large"), Path::new("/w/small"));
    let start = SystemTime::now();
    assert_eq!(
        begin_unless_too_large(&roots, root, start, None, limit_exceeded).unwrap(),
        Snapshot::Unavailable
    );
    // Within the day nothing is captured: the begin is never called.
    let later = start + TOO_LARGE_RETRY - Duration::from_secs(1);
    let skipped = begin_unless_too_large(&roots, root, later, None, || panic!("captured a marked folder"));
    assert_eq!(skipped.unwrap(), Snapshot::Unavailable);
    // Another folder is not affected.
    assert_eq!(begin_unless_too_large(&roots, other, later, None, || Ok(())).unwrap(), Snapshot::Taken);
}

/// Maintainer, 23 Dec 2026: the first message of the day in a large project waited
/// 15 s to learn that it is still too large.
#[test]
fn the_day_over_no_message_waits_and_the_folder_is_measured_beside_it() {
    let roots: &'static TooLargeRoots = Box::leak(Box::default());
    let profile = tempfile::tempdir().unwrap();
    let store = profile.path().join(TOO_LARGE_FILE);
    let root = Path::new("/w/large");
    let start = SystemTime::now();
    begin_unless_too_large(roots, root, start, Some(&store), limit_exceeded).unwrap();
    assert!(roots.recheck_when_due(root, start, &store, |_| panic!("measured within the day")).is_none());
    let next_day = start + TOO_LARGE_RETRY;
    let first = begin_unless_too_large(roots, root, next_day, Some(&store), || panic!("the message waited"));
    assert_eq!(first.unwrap(), Snapshot::Unavailable);
    // Still too large: skipped for another day, measured once.
    roots.recheck_when_due(root, next_day, &store, |_| false).unwrap().join().unwrap();
    assert!(roots.recheck_when_due(root, next_day, &store, |_| panic!("measured twice")).is_none());
    assert!(roots.skips(root));
    // Small again: the next message has its Undo, after a restart too.
    let day_after = next_day + TOO_LARGE_RETRY;
    roots.recheck_when_due(root, day_after, &store, |_| true).unwrap().join().unwrap();
    assert_eq!(begin_unless_too_large(roots, root, day_after, Some(&store), || Ok(())).unwrap(), Snapshot::Taken);
    let restarted = TooLargeRoots::default();
    restarted.remember(&store, day_after);
    assert!(!restarted.skips(root));
}

#[test]
fn measuring_a_folder_with_a_kept_turn_leaves_nothing_behind() {
    let base = tempfile::tempdir().unwrap();
    let (folder, profile) = (base.path().join("project"), base.path().join("profile"));
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(folder.join("a.txt"), b"a").unwrap();
    let turns = codevalanche_fs_journal::turn::TurnStore::open(&folder, &profile).unwrap();
    turns.begin("run", 1).unwrap();
    turns.finish("run", 2).unwrap();
    let kept = files_below(&profile);
    std::fs::write(folder.join("b.txt"), b"b").unwrap();
    assert!(snapshot_fits(&folder, &profile));
    assert!(!snapshot_fits(&base.path().join("gone"), &profile));
    assert_eq!(files_below(&profile), kept);
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 2);
}
fn files_below(folder: &Path) -> std::collections::BTreeSet<PathBuf> {
    std::fs::read_dir(folder).unwrap().flatten().flat_map(|entry| {
        let path = entry.path();
        if path.is_dir() { files_below(&path) } else { [path].into() }
    }).collect()
}

/// A busy disk: from zero the project would fail again and wait a day. Its copies are made
/// first and stay, so the next message finds them. They have the preparation's limits.
#[test]
fn measuring_an_ordinary_project_leaves_its_copies_for_the_next_turn() {
    let base = tempfile::tempdir().unwrap();
    let (folder, profile) = (base.path().join("project"), base.path().join("profile"));
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(folder.join("a.txt"), b"a").unwrap();
    assert!(snapshot_fits(&folder, &profile));
    let left = files_below(&profile);
    assert!(left.iter().any(|path| path.ends_with("prepared")), "{left:?}");
    assert!(left.iter().any(|path| path.components().any(|part| part.as_os_str() == "blobs")), "{left:?}");
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
}

/// Maintainer, 29 Dec 2026: a project of 771 MB said after every message that its changes could
/// not be undone, and its copies began again from nothing.
#[test]
fn the_first_copies_go_on_and_the_person_is_told_once() {
    let roots = TooLargeRoots::default();
    let base = tempfile::tempdir().unwrap();
    let (root, store) = (base.path().join("large"), base.path().join(TOO_LARGE_FILE));
    std::fs::create_dir_all(&root).unwrap();
    let start = SystemTime::now();
    assert_eq!(roots.late_reason("held", &root, &store, || panic!("not late")), FOLDER_HELD);
    begin_unless_too_large(&roots, &root, start, Some(&store), limit_exceeded).unwrap();
    // The first message only asked a question: its answer said nothing, so the next one does.
    assert_eq!(roots.late_reason("question", &root, &store, || true), COPIES_BEGUN);
    assert_eq!(roots.late_reason("change", &root, &store, || true), COPIES_BEGUN);
    roots.told("change");
    assert_eq!(roots.late_reason("next", &root, &store, || true), COPIES_GOING_ON);
    // The app starts again: the person was told.
    let restarted = TooLargeRoots::default();
    restarted.remember(&store, start);
    assert_eq!(restarted.late_reason("restarted", &root, &store, || true), COPIES_GOING_ON);
    // The copies are gone, with the project or after a day without use: they begin again, told again.
    assert_eq!(restarted.late_reason("gone", &root, &store, || false), COPIES_BEGUN);
    assert_eq!(restarted.late_reason("again", &root, &store, || true), COPIES_BEGUN);
    restarted.told("again");
    // The copies are made and the snapshot fits: the next message has its Undo.
    let resolved = std::fs::canonicalize(&root).unwrap();
    restarted.copies_settled(&resolved, &store, true, |folder| folder == root);
    assert_eq!(begin_unless_too_large(&restarted, &root, start, Some(&store), || Ok(())).unwrap(), Snapshot::Taken);
    let after = TooLargeRoots::default();
    after.remember(&store, start);
    assert!(!after.skips(&root));
    // A folder that is not marked is not measured.
    after.copies_settled(&resolved, &store, true, |_| panic!("measured"));
}

/// The copies were made and the snapshot still takes too long, or none were kept: each turn says so.
#[test]
fn copies_that_do_not_help_are_not_promised_again() {
    let roots = TooLargeRoots::default();
    let base = tempfile::tempdir().unwrap();
    let store = base.path().join(TOO_LARGE_FILE);
    let (slow, none) = (base.path().join("slow"), base.path().join("none"));
    let start = SystemTime::now();
    for root in [&slow, &none] {
        begin_unless_too_large(&roots, root, start, Some(&store), limit_exceeded).unwrap();
    }
    assert_eq!(roots.late_reason("none", &none, &store, || false), FOLDER_TOO_LARGE);
    assert_eq!(roots.late_reason("first", &slow, &store, || true), COPIES_BEGUN);
    // The disk is short and the copies are gone: said each time, never left without a word.
    roots.copies_settled(&slow, &store, false, |_| panic!("measured on a short disk"));
    // That turn ends only now: the copies it speaks of are gone.
    roots.told("first");
    assert_eq!(roots.late_reason("short", &slow, &store, || false), FOLDER_TOO_LARGE);
    assert_eq!(roots.late_reason("second", &slow, &store, || true), COPIES_BEGUN);
    roots.told("second");
    roots.copies_settled(&slow, &store, true, |_| false);
    assert!(roots.skips(&slow));
    assert_eq!(roots.late_reason("vain", &slow, &store, || panic!("asked again")), FOLDER_TOO_LARGE);
    // Asked to prepare again, as at each opening of the project: it is not measured again.
    roots.copies_settled(&slow, &store, true, |_| panic!("measured again"));
    let restarted = TooLargeRoots::default();
    restarted.remember(&store, start);
    assert_eq!(restarted.late_reason("vain-too", &slow, &store, || panic!("asked again")), FOLDER_TOO_LARGE);
}

#[test]
fn the_retry_is_a_day_not_half_an_hour() {
    assert_eq!(TOO_LARGE_RETRY, Duration::from_secs(24 * 60 * 60));
}

#[test]
fn any_other_begin_failure_still_refuses_and_marks_nothing() {
    let roots = TooLargeRoots::default();
    let root = Path::new("/w/busy");
    let now = SystemTime::now();
    let error = begin_unless_too_large(&roots, root, now, None, || Err(unavailable("stale_baseline"))).unwrap_err();
    assert_eq!(error.code, "stale_baseline");
    assert!(!roots.skips(root));
}

#[test]
fn a_folder_another_agent_holds_runs_without_undo_and_marks_nothing() {
    let roots = TooLargeRoots::default();
    let root = Path::new("/w/shared");
    let now = SystemTime::now();
    let busy = begin_unless_too_large(&roots, root, now, None, || Err(unavailable("lock_busy"))).unwrap();
    assert_eq!(busy, Snapshot::Unavailable, "the run goes on instead of ending with no answer");
    assert!(!roots.skips(root), "the next run in that folder takes its undo again");
    assert_eq!(begin_unless_too_large(&roots, root, now, None, || Ok(())).unwrap(), Snapshot::Taken);
}

#[test]
fn a_restart_remembers_the_folder_and_does_not_wait_again() {
    let profile = tempfile::tempdir().unwrap();
    let store = profile.path().join(TOO_LARGE_FILE);
    let root = Path::new("/w/large");
    let now = SystemTime::now();
    let before = TooLargeRoots::default();
    assert_eq!(
        begin_unless_too_large(&before, root, now, Some(&store), limit_exceeded).unwrap(),
        Snapshot::Unavailable
    );
    assert!(store.is_file(), "the mark is written to the profile");
    // A new process: an empty in-memory map, the same profile.
    let after = TooLargeRoots::default();
    let later = now + Duration::from_secs(60 * 60);
    let skipped = begin_unless_too_large(&after, root, later, Some(&store), || panic!("waited again after a restart"));
    assert_eq!(skipped.unwrap(), Snapshot::Unavailable);
    // Nor days later: the folder is measured beside the run then.
    let fresh = TooLargeRoots::default();
    let days = now + TOO_LARGE_RETRY * 3;
    let skipped = begin_unless_too_large(&fresh, root, days, Some(&store), || panic!("waited again days later"));
    assert_eq!(skipped.unwrap(), Snapshot::Unavailable);
}

#[test]
fn a_missing_foreign_or_broken_profile_file_remembers_nothing() {
    let profile = tempfile::tempdir().unwrap();
    let root = Path::new("/w/large");
    let now = SystemTime::now();
    let missing = profile.path().join("absent").join(TOO_LARGE_FILE);
    let roots = TooLargeRoots::default();
    roots.remember(&missing, now);
    assert!(!roots.skips(root));
    for body in [
        "not json".to_string(),
        serde_json::json!({"schema": "something-else", "roots": [{"root": "/w/large", "untilMs": u64::MAX / 2}]}).to_string(),
        serde_json::json!({"schema": TOO_LARGE_SCHEMA, "roots": [{"root": "", "untilMs": 1}]}).to_string(),
    ] {
        let file = profile.path().join(format!("{}.json", body.len()));
        std::fs::write(&file, body).unwrap();
        let roots = TooLargeRoots::default();
        roots.remember(&file, now);
        assert!(!roots.skips(root));
    }
}

#[test]
fn a_profile_mark_beyond_the_retry_window_is_not_trusted() {
    // A clock moved back, or a hand-edited file: a mark further away than one
    // retry window would hide undo for longer than promised, so it is dropped.
    let profile = tempfile::tempdir().unwrap();
    let file = profile.path().join(TOO_LARGE_FILE);
    let now = SystemTime::now();
    let far = now + TOO_LARGE_RETRY + Duration::from_secs(3600);
    let until_ms = far.duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    std::fs::write(
        &file,
        serde_json::json!({"schema": TOO_LARGE_SCHEMA, "roots": [{"root": "/w/large", "untilMs": until_ms}]}).to_string(),
    )
    .unwrap();
    let roots = TooLargeRoots::default();
    roots.remember(&file, now);
    assert!(!roots.skips(Path::new("/w/large")));
}

/// 23 Dec 2026: a project of 2,522 files timed out once and had no Undo for a day.
#[test]
fn one_slow_moment_does_not_cost_a_folder_its_undo_for_a_day() {
    let roots: &'static TooLargeRoots = Box::leak(Box::default());
    let profile = tempfile::tempdir().unwrap();
    let store = profile.path().join(TOO_LARGE_FILE);
    let (root, start) = (Path::new("/w/ordinary"), SystemTime::now());
    begin_unless_too_large(roots, root, start, Some(&store), limit_exceeded).unwrap();
    let soon = start + Duration::from_secs(10 * 60);
    roots.recheck_when_due(root, soon, &store, |_| true).expect("measured again soon").join().unwrap();
    assert_eq!(begin_unless_too_large(roots, root, soon, Some(&store), || Ok(())).unwrap(), Snapshot::Taken);
}

#[test]
fn a_mark_of_the_slower_snapshot_is_not_read() {
    let profile = tempfile::tempdir().unwrap();
    let file = profile.path().join(TOO_LARGE_FILE);
    let now = SystemTime::now();
    let until = unix_ms(now + Duration::from_secs(3600)).unwrap();
    let marks = serde_json::json!({"schema": "codevalanche.fn3-too-large-roots@1", "roots": [{"root": "/w/ordinary", "untilMs": until}]});
    std::fs::write(&file, marks.to_string()).unwrap();
    let roots = TooLargeRoots::default();
    roots.remember(&file, now);
    assert!(!roots.skips(Path::new("/w/ordinary")));
}

#[test]
fn a_mark_past_its_day_is_kept_for_the_next_start() {
    let profile = tempfile::tempdir().unwrap();
    let file = profile.path().join(TOO_LARGE_FILE);
    let now = SystemTime::now();
    let roots = TooLargeRoots::default();
    roots.mark(Path::new("/w/old"), now);
    roots.mark(Path::new("/w/new"), now + TOO_LARGE_RETRY);
    roots.persist(&file);
    let restarted = TooLargeRoots::default();
    restarted.remember(&file, now + TOO_LARGE_RETRY + Duration::from_secs(1));
    assert!(restarted.skips(Path::new("/w/old")) && restarted.skips(Path::new("/w/new")));
}

struct Fixture {
    root: tempfile::TempDir,
    authority: Arc<UpdateAuthorityImpl>,
}
impl Fixture {
    /// None (the test is skipped) without the built supervisor on POSIX.
    fn new() -> Option<Self> {
        install_guardian()?;
        let root = match std::env::var_os("FN3_TEST_ROOT") {
            Some(owned) => tempfile::tempdir_in(owned).unwrap(),
            None => tempfile::tempdir().unwrap(),
        };
        let authority = Arc::new(UpdateAuthorityImpl::new(super::super::super::UpdateConfig {
            proxy_origin: String::new(),
            user_data_path: root.path().join("profile"),
            current_version: "fn3-fixture".into(),
            handoff: None,
        }));
        for dir in ["profile", "large", "small"] {
            std::fs::create_dir_all(root.path().join(dir)).unwrap();
        }
        std::fs::write(root.path().join("small/a.txt"), "a").unwrap();
        authority.set_activity(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
        assert_eq!(authority.register_backend_generation("fn3-limit-generation")["ok"], true);
        Some(Self { root, authority })
    }
    fn folder(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }
    /// An executing reservation in `folder`, as the run host issues one.
    fn reservation(&self, name: &str, folder: &str) -> Arc<DesktopRunReservation> {
        self.reservation_with_evidence(name, folder, Arc::new(Evidence))
    }
    fn reservation_with_evidence(&self, name: &str, folder: &str, evidence: Arc<dyn NativeRunEvidence>) -> Arc<DesktopRunReservation> {
        self.reservation_as(name, folder, evidence, false)
    }
    /// A Missions wake in the coordinator conversation, as the run host issues one.
    fn wake(&self, name: &str, folder: &str) -> Arc<DesktopRunReservation> {
        self.wake_with_evidence(name, folder, Arc::new(Evidence))
    }
    fn wake_with_evidence(&self, name: &str, folder: &str, evidence: Arc<dyn NativeRunEvidence>) -> Arc<DesktopRunReservation> {
        self.reservation_as(name, folder, evidence, true)
    }
    fn reservation_as(&self, name: &str, folder: &str, evidence: Arc<dyn NativeRunEvidence>, wake: bool) -> Arc<DesktopRunReservation> {
        use super::super::super::super::update_backend_operations::{
            OperationCommand, OperationOrigin, OperationPhase, OperationRequest, OperationScope,
        };
        let scope = OperationScope {
            tenant_id: "fixture".into(),
            user_id: "fixture".into(),
            workspace_id: "fixture".into(),
            conversation_id: "fixture".into(),
            origin: OperationOrigin::Studio,
            admission_request_id: format!("{name}-admission"),
            request_sha256: "a".repeat(64),
        };
        let request = OperationRequest {
            protocol_version: 1,
            generation: "fn3-limit-generation".into(),
            operation_id: format!("fn3-{name}-operation"),
            sequence: 0,
            command: OperationCommand::ReserveRun {
                scope: scope.clone(),
                run_id: format!("fn3-{name}-run"),
                journal_log_id: "fn3-fixture-journal".into(),
            },
        };
        let reply = self.authority.apply_backend_operation(&request);
        assert_eq!(reply["ok"], true, "{reply}");
        let nonce = reply["permitNonce"].as_str().unwrap().to_owned();
        let executing = self.authority.apply_backend_operation(&OperationRequest {
            sequence: 1,
            command: OperationCommand::Phase { permit_nonce: nonce.clone(), phase: OperationPhase::Executing },
            ..request.clone()
        });
        assert_eq!(executing["ok"], true, "{executing}");
        let canonical_root = dunce::canonicalize(self.folder(folder)).unwrap();
        Arc::new(DesktopRunReservation {
            inner: Arc::new(Reservation {
                authority: self.authority.clone(),
                binding: CustodyBinding {
                    generation: request.generation,
                    operation_id: request.operation_id,
                    run_id: format!("fn3-{name}-run"),
                    request_sha256: "a".repeat(64),
                },
                nonce,
                root: self.folder(folder),
                snapshot_root: canonical_root.clone(),
                execution_folder: std::sync::OnceLock::new(),
                project_root_identity: project_folder_identity(&canonical_root).unwrap(),
                canonical_root,
                turn_id: format!("fn3-{name}-turn"),
                custody: Mutex::new(None),
                process: Mutex::new(None),
                grant: Arc::new(Grant::default()),
                phase_sequence: Mutex::new(1),
                public_binding: Value::Null,
                scope,
                journal_log_id: "fn3-fixture-journal".into(),
                evidence,
                foreground_stopped: AtomicBool::new(false),
                settlement: Mutex::new(None),
                activity_held: AtomicUsize::new(0),
                captured_process: AtomicBool::new(false),
                closure_confirmed: AtomicBool::new(false),
                never_started: AtomicBool::new(false),
                writers: Mutex::new(Vec::new()),
                turnless: AtomicBool::new(wake),
                wake,
            }),
        })
    }
    fn turns(&self, folder: &str) -> Vec<codevalanche_fs_journal::turn::TurnRecord> {
        codevalanche_fs_journal::turn::TurnStore::open(&self.folder(folder), &self.folder("profile"))
            .unwrap()
            .list()
            .unwrap()
    }
    fn custody_phase(&self, reservation: &DesktopRunReservation) -> String {
        let reference = reservation.inner.custody.lock().unwrap().clone().unwrap();
        CustodyStore::open(&self.folder("profile"), &reservation.inner.root)
            .and_then(|s| s.read(&reference.turn_id))
            .unwrap()
            .phase
    }
}
/// On POSIX custody is the turn guardian's, and its closure proof asks the
/// supervisor built beside the agent helper (as `agents_e2e_tests.rs` does).
fn install_guardian() -> Option<()> {
    if cfg!(windows) {
        return Some(());
    }
    let Some(helper) = std::env::var_os("FN3_AGENT_HELPER") else {
        eprintln!("skipped: set FN3_AGENT_HELPER (the supervisor is built beside it)");
        return None;
    };
    let supervisor = PathBuf::from(helper).with_file_name("codevalanche-process-supervisor");
    assert!(supervisor.is_file(), "build codevalanche-process-supervisor beside the helper");
    let _ = super::super::super::agent_turn_custody_control::TEST_TURN_GUARDIAN.set(supervisor);
    Some(())
}
fn launch(folder: PathBuf) -> Command {
    let mut command = Command::new("official-cli");
    command.current_dir(folder).env_clear();
    command
}
// Match SessionRunGrant: Stop withdraws setup rights, revoke ends identity.
#[derive(Default)]
struct Grant {
    stopped: AtomicBool,
    revoked: AtomicBool,
}
impl NativeRunGrant for Grant {
    fn initial_policy(&self) -> AgentResult<Value> {
        Ok(json!({}))
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.revoked.load(Ordering::Acquire) { return Err(unavailable("fn3_grant_revoked")); }
        Ok(())
    }
    fn reserve_setup(&self) -> AgentResult<Box<dyn SetupGuard>> {
        self.assert_current()?;
        if self.stopped.load(Ordering::Acquire) { return Err(unavailable("fn3_foreground_stopped")); }
        Ok(Box::new(()))
    }
    fn authorize_effect(&self, _: &str, _: &Value) -> AgentResult<()> {
        Err(unavailable("fixture_effect_forbidden"))
    }
    fn stop(&self, _: bool) -> AgentResult<()> {
        self.stopped.store(true, Ordering::Release);
        Ok(())
    }
    fn revoke(&self) -> AgentResult<()> {
        self.revoked.store(true, Ordering::Release);
        Ok(())
    }
    fn reserve_mutation(
        &self,
        _: &codevalanche_projects::ProjectsContext,
        _: &codevalanche_projects::files::AgentMutationScope,
    ) -> codevalanche_projects::ProjectsResult<Box<dyn codevalanche_agent_runtime::runtime::lifecycle::NativeMutationGuard>>
    {
        Err(codevalanche_projects::ProjectsError::new(409, "fixture_mutation_forbidden", "fixture_mutation_forbidden"))
    }
}
struct Evidence;
impl NativeRunEvidence for Evidence {
    fn verified_log_id(&self) -> AgentResult<String> {
        Ok("fn3-fixture-journal".into())
    }
    fn settlement(&self, _: &Value) -> AgentResult<NativeSettlementEvidence> {
        Err(unavailable("fixture_settlement_not_requested"))
    }
}

#[test]
fn a_run_in_a_folder_too_large_to_snapshot_spawns_under_custody_without_a_turn() {
    let Some(fixture) = Fixture::new() else { return };
    // The kernel stops the capture after 15 s (`limit_exceeded`): the run goes on.
    let first = fixture.reservation("first", "large");
    first.prepare_custody().unwrap();
    first.begin_snapshot_with(limit_exceeded).unwrap();
    assert!(first.inner.turnless.load(Ordering::Acquire), "the run has no undo");
    assert!(fixture.turns("large").is_empty(), "no turn is recorded");

    // The next run in that folder within 30 minutes: the spawn request carries
    // its custody, no capture is tried, still no turn.
    let second = fixture.reservation("second", "large");
    let request = second.request(&launch(fixture.folder("large"))).expect("the spawn goes ahead");
    let custody = request.agent_turn_custody.expect("launched under custody");
    assert_eq!(custody.binding, second.inner.binding);
    assert!(second.inner.turnless.load(Ordering::Acquire));
    assert!(fixture.turns("large").is_empty());
    assert_eq!(fixture.custody_phase(&second), "prepared");

    // Closing proves the custody closed and answers "no turn"; Stop's
    // closure (`stop_and_prove_closure`: the proof, then this close) repeats
    // it and gets the same answer.
    for run in [&first, &second] {
        assert_eq!(run.close_turn().unwrap(), Value::Null);
        assert_eq!(fixture.custody_phase(run), "closed");
        assert!(run.prove_closed().is_ok());
        assert_eq!(run.close_turn().unwrap(), Value::Null);
    }
    assert!(fixture.turns("large").is_empty());

    // A folder that fits still gets its undo.
    let small = fixture.reservation("small", "small");
    small.request(&launch(fixture.folder("small"))).unwrap();
    assert!(!small.inner.turnless.load(Ordering::Acquire));
    let turns = fixture.turns("small");
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].status, codevalanche_fs_journal::turn::TurnStatus::Active);
    let closed = small.close_turn().unwrap();
    assert_eq!(closed["id"], "fn3-small-turn");
    assert_eq!(fixture.turns("small")[0].status, codevalanche_fs_journal::turn::TurnStatus::Complete);
}

#[test]
fn a_wake_takes_no_turn_so_a_conversation_in_the_same_folder_still_gets_its_undo() {
    let Some(fixture) = Fixture::new() else { return };
    let wake = fixture.wake("wake", "small");
    let request = wake.request(&launch(fixture.folder("small"))).expect("the wake spawns");
    assert!(request.agent_turn_custody.is_some(), "still launched under custody");
    assert!(wake.inner.turnless.load(Ordering::Acquire));
    assert!(fixture.turns("small").is_empty(), "the wake records no turn");

    // While the wake runs, the owner's conversation in the same folder starts with its own undo.
    let direct = fixture.reservation("direct", "small");
    direct.request(&launch(fixture.folder("small"))).expect("not held behind the wake");
    let turns = fixture.turns("small");
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].id, "fn3-direct-turn");
    assert_eq!(wake.close_turn().unwrap(), Value::Null);
}

#[test]
fn only_a_missions_run_in_the_coordinator_conversation_is_a_wake() {
    use crate::native_composition::missions::{coordinator_conversation, is_wake_run, run_id_for};
    let coordinator = coordinator_conversation("ws1");
    let wake = run_id_for("missions-wake:ws1:7");
    assert!(is_wake_run(&wake, "ws1", &coordinator));
    assert!(!is_wake_run("run_owner_turn", "ws1", &coordinator), "the owner's own turn keeps its undo");
    assert!(!is_wake_run(&wake, "ws1", "cwc_agent"), "an agent's run keeps its undo");
    assert!(!is_wake_run(&wake, "ws2", &coordinator), "another project's coordinator");
}

#[test]
fn another_begin_failure_still_refuses_the_spawn() {
    let Some(fixture) = Fixture::new() else { return };
    let run = fixture.reservation("refused", "small");
    run.prepare_custody().unwrap();
    let error = run.begin_snapshot_with(|| Err(unavailable("stale_baseline"))).unwrap_err();
    assert_eq!(error.code, "stale_baseline");
    assert!(!run.inner.turnless.load(Ordering::Acquire));
    // The folder is not marked: the next run snapshots it.
    let next = fixture.reservation("next", "small");
    next.request(&launch(fixture.folder("small"))).unwrap();
    assert_eq!(fixture.turns("small").len(), 1);
}

#[test]
fn a_prompt_that_adopts_a_writer_without_a_turn_runs_without_one_and_closes_after_it() {
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    let Some(fixture) = Fixture::new() else { return };
    let Some(helper) = std::env::var_os("FN3_AGENT_HELPER") else { return };
    let first = fixture.reservation("kept", "large");
    TooLargeRoots::shared().mark(&first.inner.snapshot_root, SystemTime::now());
    // A real writer, launched under custody without a turn, still running.
    let mut process = codevalanche_agent_process::AgentProcess::spawn_with_helper_runner(
        codevalanche_agent_process::Launch {
            helper: PathBuf::from(helper),
            // timeout.exe needs an interactive console; the captured helper has
            // pipes. Use the same explicitly supplied fixture host as T039.
            executable: if cfg!(windows) {
                PathBuf::from(std::env::var_os("FN3_TEST_NODE").expect("explicit fixture Node required"))
            } else { PathBuf::from("/bin/sleep") },
            args: if cfg!(windows) { vec!["-e".into(), "setInterval(() => {}, 1000)".into()] } else { vec!["30".into()] },
            cwd: fixture.folder("large"),
            env: crate::contained_process::test_child_environment(),
        },
        first.clone(),
        Box::new({
            let r = first.clone();
            move || r.setup_guard()
        }),
    )
    .expect("the writer launches without a turn");
    assert!(first.inner.turnless.load(Ordering::Acquire));
    // The next prompt adopts it: same custody chain, no snapshot to hand over.
    let next = fixture.reservation("adopting", "large");
    drop(host::DesktopHandoff { previous: first.clone(), next: next.clone() }.transfer().expect("handoff"));
    assert!(next.inner.turnless.load(Ordering::Acquire), "the adopting prompt has no undo either");
    assert_eq!(next.physical_writer().unwrap().inner.binding, first.inner.binding);
    assert!(fixture.turns("large").is_empty());
    assert!(next.close_turn().is_err(), "a live inherited writer must prevent the close");
    process.stop_and_drain().expect("physical closure");
    assert_eq!(next.close_turn().unwrap(), Value::Null);
    assert_eq!(first.close_turn().unwrap(), Value::Null);
    assert!(fixture.turns("large").is_empty());
}

#[test]
fn the_owner_s_prompt_that_adopts_a_wake_s_kept_writer_gets_its_own_undo() {
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    let Some(fixture) = Fixture::new() else { return };
    let Some(helper) = std::env::var_os("FN3_AGENT_HELPER") else { return };
    let wake = fixture.wake("kept-wake", "small");
    // The wake's writer, launched under custody without a turn, still running.
    let mut process = codevalanche_agent_process::AgentProcess::spawn_with_helper_runner(
        codevalanche_agent_process::Launch {
            helper: PathBuf::from(helper),
            executable: if cfg!(windows) {
                PathBuf::from(std::env::var_os("FN3_TEST_NODE").expect("explicit fixture Node required"))
            } else { PathBuf::from("/bin/sleep") },
            args: if cfg!(windows) { vec!["-e".into(), "setInterval(() => {}, 1000)".into()] } else { vec!["30".into()] },
            cwd: fixture.folder("small"),
            env: crate::contained_process::test_child_environment(),
        },
        wake.clone(),
        Box::new({
            let r = wake.clone();
            move || r.setup_guard()
        }),
    )
    .expect("the wake's writer launches without a turn");
    assert!(fixture.turns("small").is_empty());

    // The owner's next prompt adopts that writer and begins its own turn.
    let owner = fixture.reservation("owner-after-wake", "small");
    drop(host::DesktopHandoff { previous: wake.clone(), next: owner.clone() }.transfer().expect("handoff"));
    assert!(!owner.inner.turnless.load(Ordering::Acquire), "the owner's prompt keeps Undo");
    let turns = fixture.turns("small");
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].id, "fn3-owner-after-wake-turn");
    assert_eq!(turns[0].status, codevalanche_fs_journal::turn::TurnStatus::Active);
    assert_eq!(owner.physical_writer().unwrap().inner.binding, wake.inner.binding);

    // A wake that adopts the owner's settled writer starts no turn of its own.
    let second_wake = fixture.wake("second-wake", "small");
    process.stop_and_drain().expect("physical closure");
    drop(owner.close_turn());
    assert!(second_wake.inner.turnless.load(Ordering::Acquire));
}

/// Shared T039 setup: the desktop captured runner, a real Active snapshot and
/// a parked process. Only its local JSONL Codex protocol child is scripted.
fn parked_codex_fixture() -> (Fixture, Arc<DesktopRunReservation>, codevalanche_codex_adapter::Session, Value) {
    parked_codex_fixture_with_evidence(Arc::new(Evidence))
}

fn parked_codex_fixture_with_evidence(evidence: Arc<dyn NativeRunEvidence>) -> (Fixture, Arc<DesktopRunReservation>, codevalanche_codex_adapter::Session, Value) {
    use super::super::super::super::update_backend_operations::{ContainedSettlementRequest, OperationCommand, OperationPhase, OperationRequest};
    let fixture = Fixture::new().expect("the native supervisor fixture is required");
    let helper = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("built process helper required"));
    let node = PathBuf::from(std::env::var_os("FN3_TEST_NODE").expect("explicit local Node required"));
    let script = fixture.folder("small").join("codex-protocol.cjs");
    std::fs::write(&script, r#"
const readline = require('node:readline');
let turns = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === 'turn/start') turns++;
  process.stdout.write(JSON.stringify({ id: request.id, result: {
    userAgent: 'fixture', thread: { id: 'fixture-thread' },
    turn: { id: 'fixture-turn-' + turns }, pid: process.pid, turns
  } }) + '\n');
});
"#).unwrap();
    let first = fixture.reservation_with_evidence("t039-first", "small", evidence);
    let env = crate::contained_process::test_child_environment();
    let mut session = codevalanche_codex_adapter::Session::spawn_with_helper_runner_retaining_children(
        codevalanche_agent_process::Launch {
            helper, executable: node, args: vec![script.to_string_lossy().into_owned()],
            cwd: fixture.folder("small"), env,
        }, true, first.clone(), Box::new({ let first = first.clone(); move || first.setup_guard() }),
    ).expect("first captured process starts");
    let deadline = Some(Duration::from_secs(3));
    session.request("initialize", json!({}), deadline).expect("initialize");
    session.request("thread/start", json!({}), deadline).expect("thread/start");
    let response1 = session.request("turn/start", json!({"threadId":"fixture-thread"}), deadline)
        .expect("first turn");
    assert_eq!(response1["turns"], 1);
    let custody1 = first.inner.custody.lock().unwrap().clone().unwrap();
    let store = CustodyStore::open(&fixture.folder("profile"), &fixture.folder("small")).unwrap();
    assert_eq!(store.read(&custody1.turn_id).unwrap().attempts.len(), 1);

    // The same real authority parks run1; run2 has a distinct executing permit.
    // Settlement evidence is synthetic here, exactly as the existing desktop
    // process-boundary fixture; no model, personal credential or network exists.
    let binding = &first.inner.binding;
    for (sequence, phase) in [(2, OperationPhase::Persisting), (3, OperationPhase::Releasing)] {
        assert_eq!(fixture.authority.apply_backend_operation(&OperationRequest {
            protocol_version: 1, generation: binding.generation.clone(),
            operation_id: binding.operation_id.clone(), sequence,
            command: OperationCommand::Phase { permit_nonce: first.inner.nonce.clone(), phase },
        })["ok"], true);
    }
    *first.inner.phase_sequence.lock().unwrap() = 3;
    let parked = fixture.authority.settle_current_backend_operation(&ContainedSettlementRequest {
        generation: binding.generation.clone(), target_generation: binding.generation.clone(),
        operation_id: binding.operation_id.clone(), run_id: binding.run_id.clone(),
        journal_log_id: first.inner.journal_log_id.clone(), scope: first.inner.scope.clone(),
        terminal_sequence: 2, committed_event_count: 2, terminal_event_sha256: "a".repeat(64),
        committed_head_mac: "b".repeat(64), projection_message_sha256: "c".repeat(64),
        cleanup_readback_sha256: "d".repeat(64),
    });
    assert_eq!(parked["ok"], true);
    assert_eq!(parked["phase"], "parked");
    ActorAuthority::assert_current(first.as_ref()).expect("parked physical producer remains current");
    (fixture, first, session, response1)
}

#[test]
fn t039_captured_codex_transport_survives_two_run_custody_contexts() {
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    let (fixture, first, mut session, response1) = parked_codex_fixture();
    let deadline = Some(Duration::from_secs(3));
    let identity = first.inner.process.lock().unwrap().expect("captured process identity");
    let custody1 = first.inner.custody.lock().unwrap().clone().unwrap();
    let next = fixture.reservation("t039-second", "small");
    let primary = host::DesktopHandoff { previous: first.clone(), next: next.clone() }
        .transfer().map(drop).err().map(|error| error.code);
    // Observe the primary transfer result before dispose can replace it with
    // process_failed. Cleanup is always performed, even when transfer fails.
    let response2 = if primary.is_none() {
        Some(session.request("turn/start", json!({"threadId":"fixture-thread"}), deadline))
    } else { None };
    let cleanup = session.dispose().err().map(|error| error.code);
    let closed = session.closure_confirmed();
    assert!(primary.is_none(), "primary transfer={primary:?}; cleanup={cleanup:?}; closed={closed}");
    let response2 = response2.unwrap().unwrap_or_else(|error|
        panic!("primary request={}; cleanup={cleanup:?}; closed={closed}", error.code));
    assert_eq!(response2["turns"], 2);
    assert_eq!(response2["pid"], response1["pid"], "run2 uses the same physical protocol process");
    assert!(cleanup.is_none(), "cleanup={cleanup:?}; closed={closed}");
    assert!(closed, "the real captured supervisor must confirm closure");
    assert!(next.inner.process.lock().unwrap().is_none(), "adoption never captures another process");
    assert_eq!(next.physical_writer().unwrap().inner.binding, first.inner.binding);
    let custody2 = next.inner.custody.lock().unwrap().clone().unwrap();
    assert_ne!(custody1.turn_id, custody2.turn_id);
    let key = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(
        std::fs::canonicalize(fixture.folder("small")).unwrap().to_string_lossy().as_bytes()));
    let lease: Value = serde_json::from_slice(&std::fs::read(fixture.folder("profile")
        .join("agent-turns").join(key).join("custody/jobs").join(format!("{identity}.json"))).unwrap()).unwrap();
    assert_eq!(lease["binding"]["runId"], next.inner.binding.run_id);
    assert_eq!(lease["writer"]["binding"]["runId"], first.inner.binding.run_id);
}

#[test]
fn t039_a_new_codex_run_beside_a_busy_snapshot_starts_without_undo() {
    // 1.1.68 published: a Coordinator's worker in the same folder never started,
    // because the Coordinator's open turn held the folder's one snapshot. The
    // folder still refuses a second snapshot, but the new run goes on turnless.
    let (fixture, first, mut session, _) = parked_codex_fixture();
    let next = fixture.reservation("t039-new-spawn", "small");
    let primary = next.begin_turn().err().map(|error| error.code);
    let request = next.request(&launch(fixture.folder("small")));
    let retained_still_current = ActorAuthority::assert_current(first.as_ref()).is_ok();
    let cleanup = session.dispose().err().map(|error| error.code);
    assert_eq!(primary.as_deref(), Some("lock_busy"), "the folder keeps one snapshot");
    assert!(request.is_ok(), "the new run is not refused");
    assert!(next.inner.turnless.load(Ordering::Acquire), "it runs without its own undo");
    assert!(retained_still_current, "the existing owner is untouched");
    assert!(cleanup.is_none() && session.closure_confirmed(), "original physical job closes strictly");
    assert_eq!(fixture.turns("small").len(), 1, "no second turn was recorded");
    assert_eq!(fixture.turns("small")[0].status, codevalanche_fs_journal::turn::TurnStatus::Active);
}

struct TerminalEvidence;
impl NativeRunEvidence for TerminalEvidence {
    fn verified_log_id(&self) -> AgentResult<String> { Ok("fn3-fixture-journal".into()) }
    fn settlement(&self, _: &Value) -> AgentResult<NativeSettlementEvidence> {
        Ok(NativeSettlementEvidence {
            terminal_sequence: 2, committed_event_count: 2,
            terminal_event_sha256: "a".repeat(64), committed_head_mac: "b".repeat(64),
            projection_message_sha256: "c".repeat(64), cleanup_readback_sha256: "d".repeat(64),
        })
    }
}

#[test]
fn qa027_terminal_retained_turn_seals_its_snapshot_without_claiming_process_closure() {
    use codevalanche_agent_runtime::runtime::RunReservation;
    use codevalanche_fs_journal::turn::TurnStatus;
    let (fixture, first, mut session, _) = parked_codex_fixture_with_evidence(Arc::new(TerminalEvidence));
    std::fs::write(fixture.folder("small").join("a.txt"), "changed").unwrap();
    RunReservation::settle(first.as_ref(), false, true).unwrap();
    let turns = fixture.turns("small");
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].status, TurnStatus::Complete);
    assert_eq!(turns[0].changes.len(), 1);
    assert!(!first.inner.closure_confirmed.load(Ordering::Acquire));
    assert!(!session.closure_confirmed());
    ActorAuthority::assert_current(first.as_ref()).unwrap();
    let store = codevalanche_fs_journal::turn::TurnStore::open(&fixture.folder("small"), &fixture.folder("profile")).unwrap();
    store.undo(&first.inner.turn_id, now_ms().unwrap()).unwrap();
    assert_eq!(std::fs::read(fixture.folder("small").join("a.txt")).unwrap(), b"a");
    assert!(!session.closure_confirmed(), "Undo must not stop retained services");
    store.redo(&first.inner.turn_id, now_ms().unwrap()).unwrap();
    assert_eq!(std::fs::read(fixture.folder("small").join("a.txt")).unwrap(), b"changed");
    let next = fixture.reservation("new-harness", "small");
    assert!(next.request(&launch(fixture.folder("small"))).is_ok(), "a new harness must have its own captured interval");
    assert_eq!(fixture.turns("small").iter().filter(|turn| turn.status == TurnStatus::Active).count(), 1);
    session.request("fixture/ping", json!({}), Some(Duration::from_secs(3))).unwrap();
    session.dispose().unwrap();
}

#[test]
fn retained_stop_seals_undo_without_restoring_setup_or_closing_the_writer() {
    use codevalanche_agent_runtime::{actors::parked::RetainedHandoffAuthority, runtime::RunReservation};
    use codevalanche_fs_journal::turn::TurnStatus;
    let (fixture, first, mut session, _) = parked_codex_fixture_with_evidence(Arc::new(TerminalEvidence));
    assert_eq!(fixture.turns("small")[0].status, TurnStatus::Active);
    RunReservation::request_stop(first.as_ref(), false).unwrap();
    assert_eq!(first.inner.grant.reserve_setup().err().unwrap().code, "fn3_foreground_stopped");
    RunReservation::settle(first.as_ref(), false, true).expect("Stop seals the verified terminal interval");
    RunReservation::settle(first.as_ref(), false, true).expect("settlement replay");
    assert_eq!(fixture.turns("small")[0].status, TurnStatus::Complete);
    assert_eq!(first.inner.grant.reserve_setup().err().unwrap().code, "fn3_foreground_stopped");
    assert!(!session.closure_confirmed());
    let next = fixture.reservation("next-after-stop", "small");
    drop(host::DesktopHandoff { previous: first.clone(), next: next.clone() }.transfer().unwrap());
    assert_eq!(next.physical_writer().unwrap().inner.binding, first.inner.binding);
    session.request("fixture/ping", json!({}), Some(Duration::from_secs(3))).unwrap();
    session.dispose().unwrap();
}

#[test]
fn retained_stop_never_seals_a_revoked_turn() {
    use codevalanche_agent_runtime::runtime::RunReservation;
    use codevalanche_fs_journal::turn::TurnStatus;
    let (fixture, first, mut session, _) = parked_codex_fixture_with_evidence(Arc::new(TerminalEvidence));
    RunReservation::request_stop(first.as_ref(), false).unwrap();
    first.inner.grant.revoke().unwrap();
    assert_eq!(RunReservation::settle(first.as_ref(), false, true).unwrap_err().code, "fn3_grant_revoked");
    assert_eq!(fixture.turns("small")[0].status, TurnStatus::Active);
    session.dispose().unwrap();
}

#[test]
fn qa027_checkpointed_retained_process_can_start_its_next_logical_interval() {
    use codevalanche_agent_runtime::{runtime::RunReservation, actors::parked::RetainedHandoffAuthority};
    use codevalanche_fs_journal::turn::TurnStatus;
    let (fixture, first, mut session, _) = parked_codex_fixture_with_evidence(Arc::new(TerminalEvidence));
    RunReservation::settle(first.as_ref(), false, true).unwrap();
    assert_eq!(fixture.turns("small")[0].status, TurnStatus::Complete);
    let next = fixture.reservation("next-kept-turn", "small");
    drop(host::DesktopHandoff { previous: first.clone(), next: next.clone() }.transfer().unwrap());
    let turns = fixture.turns("small");
    assert_eq!(turns.iter().filter(|turn| turn.status == TurnStatus::Complete).count(), 1);
    assert_eq!(turns.iter().filter(|turn| turn.status == TurnStatus::Active).count(), 1);
    assert!(!session.closure_confirmed());
    assert_eq!(next.physical_writer().unwrap().inner.binding, first.inner.binding);
    session.dispose().unwrap();
}

fn persist_large_folder_mark(fixture: &Fixture, root: &Path) {
    let marks = TooLargeRoots::default();
    let file = fixture.folder("profile").join(TOO_LARGE_FILE);
    assert_eq!(begin_unless_too_large(&marks, root, SystemTime::now(), Some(&file), limit_exceeded).unwrap(), Snapshot::Unavailable);
    assert!(file.is_file(), "the next interval must read the durable mark");
}

fn retained_wake_fixture() -> (Fixture, Arc<DesktopRunReservation>, codevalanche_agent_process::AgentProcess) {
    retained_wake_fixture_with_evidence(Arc::new(Evidence))
}

fn retained_wake_fixture_with_evidence(evidence: Arc<dyn NativeRunEvidence>) -> (Fixture, Arc<DesktopRunReservation>, codevalanche_agent_process::AgentProcess) {
    let fixture = Fixture::new().expect("native fixture authority");
    let wake = fixture.wake_with_evidence("retained-limit-wake", "small", evidence);
    let process = codevalanche_agent_process::AgentProcess::spawn_with_helper_runner(
        codevalanche_agent_process::Launch {
            helper: PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("explicit fixture helper required")),
            executable: if cfg!(windows) {
                PathBuf::from(std::env::var_os("FN3_TEST_NODE").expect("explicit fixture Node required"))
            } else { PathBuf::from("/bin/sleep") },
            args: if cfg!(windows) { vec!["-e".into(), "setInterval(() => {}, 1000)".into()] } else { vec!["30".into()] },
            cwd: fixture.folder("small"),
            env: crate::contained_process::test_child_environment(),
        },
        wake.clone(),
        Box::new({ let wake = wake.clone(); move || wake.setup_guard() }),
    ).expect("the retained wake has a real captured writer");
    (fixture, wake, process)
}

#[test]
fn an_already_started_retained_turn_cannot_restore_from_a_late_git_baseline() {
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    use crate::native_composition::agents_owners_write_safety as safety;

    let (fixture, wake, mut process) = retained_wake_fixture();
    let root = fixture.folder("small");
    prepare_retained_baseline_repo(&root);

    // The writer is already alive and the adopting actor sends no new input.
    let next = fixture.reservation("adopt-already-running-baseline", "small");
    drop(host::DesktopHandoff { previous: wake, next: next.clone() }.transfer_started_turn().unwrap());
    assert!(!safety::capture_for_run(&next.inner.binding.run_id, &root), "a later helper cannot replace the decision");
    std::fs::write(root.join("zero.txt"), "").unwrap();
    process.stop_and_drain().unwrap();
    next.close_turn().unwrap();

    let report = safety::finish_for_run(&next.inner.binding.run_id);
    assert_eq!(
        (
            report["baselineCaptured"].clone(),
            std::fs::read_to_string(root.join("zero.txt")).unwrap(),
            std::fs::read_to_string(root.join("a.txt")).unwrap(),
        ),
        (json!(false), String::new(), "work already in progress".to_owned()),
        "the adopted turn's late baseline cannot authorize filesystem restoration",
    );
}

#[test]
fn a_new_retained_prompt_keeps_the_pre_write_git_baseline() {
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    use crate::native_composition::agents_owners_write_safety as safety;

    let (fixture, wake, mut process) = retained_wake_fixture();
    let root = fixture.folder("small");
    prepare_retained_baseline_repo(&root);
    let next = fixture.reservation("adopt-next-prompt-baseline", "small");
    drop(host::DesktopHandoff { previous: wake, next: next.clone() }.transfer().unwrap());
    std::fs::write(root.join("zero.txt"), "").unwrap();
    process.stop_and_drain().unwrap();
    next.close_turn().unwrap();

    let report = safety::finish_for_run(&next.inner.binding.run_id);
    assert_eq!(report["baselineCaptured"], true);
    assert_eq!(std::fs::read_to_string(root.join("zero.txt")).unwrap(), "committed bytes");
    assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "work already in progress");
}

#[test]
fn retained_prompt_stop_during_git_capture_leaves_custody_and_snapshot_untouched() {
    use codevalanche_agent_runtime::{actors::parked::RetainedHandoffAuthority, runtime::RunReservation};
    use crate::native_composition::agents_owners_write_safety as safety;

    let (fixture, wake, mut process) = retained_wake_fixture();
    let next = fixture.reservation("stop-retained-pending-baseline", "small");
    let (release_capture, wait_for_release) = std::sync::mpsc::channel();
    safety::hold_for_test(&next.inner.binding.run_id, wait_for_release);
    RunReservation::request_stop(next.as_ref(), false).unwrap();

    let result = host::DesktopHandoff { previous: wake.clone(), next: next.clone() }.transfer();
    let error = result.err().map(|error| error.code);
    let custody_prepared = next.inner.custody.lock().unwrap().is_some();
    let writer_attached = !next.inner.writers.lock().unwrap().is_empty();
    let snapshots = fixture.turns("small").len();

    let _ = release_capture.send(());
    let _ = safety::finish_for_run(&next.inner.binding.run_id);
    process.stop_and_drain().unwrap();
    wake.close_turn().unwrap();

    assert_eq!(
        (error.as_deref(), custody_prepared, writer_attached, snapshots),
        (Some("fn3_foreground_stopped"), false, false, 0),
        "a cancelled next prompt must not claim the retained CLI or change Undo",
    );
}

fn prepare_retained_baseline_repo(root: &Path) {
    let git = |args: &[&str]| {
        codevalanche_projects::git::run_with_timeout(root, args, Duration::from_secs(15)).unwrap()
    };
    git(&["init", "-q"]);
    std::fs::write(root.join("zero.txt"), "committed bytes").unwrap();
    git(&["add", "--", "a.txt", "zero.txt"]);
    git(&[
        "-c", "user.name=Codevalanche fixture",
        "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false",
        "commit", "-qm", "base",
    ]);
    std::fs::write(root.join("a.txt"), "work already in progress").unwrap();
}

fn owner_after_wake_respects_snapshot_limit(marked: bool) {
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    let (fixture, wake, mut process) = retained_wake_fixture();
    // Real TurnStore capture refuses this rule file immediately, without a
    // slow filesystem or an injected capture error.
    std::fs::write(fixture.folder("small").join(".gitignore"), vec![b'#'; 1024 * 1024 + 1]).unwrap();
    if marked { persist_large_folder_mark(&fixture, &wake.inner.snapshot_root); }
    let owner = fixture.reservation("retained-limit-owner", "small");
    let adopted = host::DesktopHandoff { previous: wake.clone(), next: owner.clone() }.transfer();
    // Capture the verdict before cleanup: a failed assertion must not leave
    // the fixture's process running.
    let code = adopted.as_ref().err().map(|error| error.code.clone());
    drop(adopted);
    let inherited = owner.physical_writer().ok().map(|writer| writer.inner.binding.clone());
    process.stop_and_drain().unwrap();
    assert!(code.is_none(), "snapshot size must not refuse a retained owner: {code:?}");
    assert!(owner.inner.turnless.load(Ordering::Acquire));
    assert_eq!(inherited, Some(wake.inner.binding.clone()), "custody stays with the captured writer");
    assert!(fixture.turns("small").is_empty());
    assert_eq!(owner.close_turn().unwrap(), Value::Null);
    assert!(TooLargeRoots::shared().skips(&owner.inner.snapshot_root));
    assert!(fixture.folder("profile").join(TOO_LARGE_FILE).is_file());
}

#[test]
fn the_next_prompt_to_a_kept_writer_gets_undo_when_the_first_copies_are_ready() {
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    let (fixture, wake, mut process) = retained_wake_fixture();
    let root = &wake.inner.snapshot_root;
    let file = fixture.folder("profile").join(TOO_LARGE_FILE);
    persist_large_folder_mark(&fixture, root);
    let first = fixture.reservation("first-without-copies", "small");
    drop(host::DesktopHandoff { previous: wake.clone(), next: first.clone() }.transfer().unwrap());
    assert!(first.inner.turnless.load(Ordering::Acquire));

    let path = root.join("a.txt");
    std::fs::write(&path, "first answer").unwrap();
    let turns = codevalanche_fs_journal::turn::TurnStore::open(root, &fixture.folder("profile")).unwrap();
    TooLargeRoots::shared().copies_settled(root, &file, true, |_| turns.fits_with_copies(&|| {}).unwrap());
    assert!(!TooLargeRoots::shared().skips(root));

    let next = fixture.reservation("next-after-copies", "small");
    drop(host::DesktopHandoff { previous: first, next: next.clone() }.transfer().unwrap());
    std::fs::write(&path, "second answer").unwrap();
    process.stop_and_drain().unwrap();
    assert!(!next.inner.turnless.load(Ordering::Acquire), "the first interval's limit must not follow the writer");
    next.close_turn().unwrap();
    turns.undo(&next.inner.turn_id, now_ms().unwrap()).unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), "first answer");
}

#[test]
fn retained_owner_after_wake_skips_a_durably_marked_large_folder() {
    owner_after_wake_respects_snapshot_limit(true);
}

#[test]
fn retained_owner_after_wake_records_a_new_real_capture_limit_and_continues() {
    owner_after_wake_respects_snapshot_limit(false);
}

fn owner_after_settled_interval_respects_snapshot_limit(marked: bool) {
    use codevalanche_agent_runtime::{runtime::RunReservation, actors::parked::RetainedHandoffAuthority};
    use codevalanche_fs_journal::turn::TurnStatus;
    let (fixture, first, mut session, _) = parked_codex_fixture_with_evidence(Arc::new(TerminalEvidence));
    RunReservation::settle(first.as_ref(), false, true).unwrap();
    std::fs::write(fixture.folder("small").join(".gitignore"), vec![b'#'; 1024 * 1024 + 1]).unwrap();
    if marked { persist_large_folder_mark(&fixture, &first.inner.snapshot_root); }
    let next = fixture.reservation("retained-settled-limit-owner", "small");
    let adopted = host::DesktopHandoff { previous: first.clone(), next: next.clone() }.transfer();
    let code = adopted.as_ref().err().map(|error| error.code.clone());
    drop(adopted);
    let inherited = next.physical_writer().ok().map(|writer| writer.inner.binding.clone());
    session.dispose().unwrap();
    assert!(code.is_none(), "the next retained interval must keep the snapshot fallback: {code:?}");
    assert!(next.inner.turnless.load(Ordering::Acquire));
    assert_eq!(inherited, Some(first.inner.binding.clone()));
    let turns = fixture.turns("small");
    assert_eq!(turns.len(), 1, "the completed interval remains readable");
    assert_eq!(turns[0].status, TurnStatus::Complete);
    assert_eq!(next.close_turn().unwrap(), Value::Null);
    assert!(fixture.folder("profile").join(TOO_LARGE_FILE).is_file());
}

#[test]
fn retained_owner_after_settlement_skips_a_durably_marked_large_folder() {
    owner_after_settled_interval_respects_snapshot_limit(true);
}

#[test]
fn retained_owner_after_settlement_records_a_new_real_capture_limit_and_continues() {
    owner_after_settled_interval_respects_snapshot_limit(false);
}

#[test]
fn retained_owner_after_wake_runs_without_undo_beside_an_unrelated_active_snapshot() {
    // 1.1.67 real-app proof: the wake after a background command was refused
    // ("no answer") while another agent's turn held the folder. It now goes
    // on without its own undo and leaves the other agent's snapshot alone.
    use codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority;
    let (fixture, wake, mut process) = retained_wake_fixture();
    let other = fixture.reservation("other-active-snapshot", "small");
    other.request(&launch(fixture.folder("small"))).unwrap();
    let owner = fixture.reservation("owner-after-busy-wake", "small");
    let adopted = host::DesktopHandoff { previous: wake, next: owner.clone() }.transfer();
    let code = adopted.as_ref().err().map(|error| error.code.clone());
    drop(adopted);
    process.stop_and_drain().unwrap();
    assert_eq!(code, None, "the woken agent is not refused");
    assert!(owner.inner.turnless.load(Ordering::Acquire), "it runs without its own undo");
    assert!(!TooLargeRoots::shared().skips(&owner.inner.snapshot_root));
    assert_eq!(fixture.turns("small").len(), 1, "the active snapshot is not replaced");
}

#[test]
fn qa027_unverified_terminal_evidence_cannot_seal_an_active_snapshot() {
    use codevalanche_agent_runtime::runtime::RunReservation;
    let (fixture, first, mut session, _) = parked_codex_fixture();
    assert_eq!(RunReservation::settle(first.as_ref(), false, true).unwrap_err().code, "fixture_settlement_not_requested");
    assert_eq!(fixture.turns("small")[0].status, codevalanche_fs_journal::turn::TurnStatus::Active);
    assert!(!first.inner.closure_confirmed.load(Ordering::Acquire));
    assert!(!session.closure_confirmed());
    session.dispose().unwrap();
}

#[test]
fn the_spawn_request_leaves_out_the_hidden_drive_records_of_an_app_opened_from_explorer() {
    // An app opened from the Start menu inherits `=::`; a shell adds `=C:`.
    // Rust lists both as variables, and the process authority refuses a name
    // holding `=`, so no agent could start (9 Nov 2026, 1.1.45).
    let mut command = Command::new("official-cli");
    command.env_clear().env("=::", "::/").env("=C:", "C:/work").env("PATH", "C:/bin");
    let env = spawn_environment(&command).unwrap();
    assert_eq!(env.into_iter().collect::<Vec<_>>(), [("PATH".to_owned(), "C:/bin".to_owned())]);
    assert!(crate::bootstrap::inherited_environment().keys().all(|name| !name.starts_with('=')));
}

#[test]
fn a_start_the_authority_refuses_leaves_nothing_open_and_the_folder_free() {
    use codevalanche_agent_runtime::runtime::RunReservation;
    use codevalanche_fs_journal::turn::TurnStatus;
    let Some(fixture) = Fixture::new() else { return };
    let run = fixture.reservation_with_evidence("refused-start", "small", Arc::new(TerminalEvidence));
    // `official-cli` is no absolute path: the authority refuses the launch with
    // the code an environment name holding `=` got (backend_process_launch_invalid),
    // after the turn's snapshot has begun.
    let request = run.request(&launch(fixture.folder("small"))).unwrap();
    assert_eq!(fixture.turns("small")[0].status, TurnStatus::Active);
    let (started, acknowledged) = mpsc::sync_channel(1);
    let refused = run.run_request(request, Duration::from_secs(5), 1024, &AtomicBool::new(false), started);
    assert!(refused.is_err() && acknowledged.recv().unwrap().is_err());
    assert!(run.inner.process.lock().unwrap().is_none(), "no process was created");
    assert!(RunReservation::never_started(run.as_ref()), "a failed start, not an unconfirmed closure");
    // What the runtime does for any failed turn: close the turn, settle the run.
    assert_eq!(run.close_turn().unwrap()["id"], "fn3-refused-start-turn");
    assert_eq!(fixture.turns("small")[0].status, TurnStatus::Complete);
    assert_eq!(fixture.custody_phase(&run), "closed");
    RunReservation::settle(run.as_ref(), true, false).expect("the run's host reservation is released");
    // The next run in that folder was refused `lock_busy` until the app restarted.
    let next = fixture.reservation("after-refusal", "small");
    next.request(&launch(fixture.folder("small"))).expect("the folder is free");
    assert_eq!(fixture.turns("small").iter().filter(|turn| turn.status == TurnStatus::Active).count(), 1);
}

/// N50: a Stop pressed while the agent's process was being created left "Run interrupted", with a
/// question for the owner, although the process was proven gone.
#[cfg(unix)]
#[test]
fn a_stop_while_the_process_is_created_leaves_a_proven_closure() {
    let Some(fixture) = Fixture::new() else { return };
    let supervisor = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("FN3_AGENT_HELPER required"))
        .with_file_name("codevalanche-process-supervisor");
    let _ = crate::commands::authorities::update::agent_turn_custody_control::TEST_TURN_GUARDIAN.set(supervisor);
    let run = fixture.reservation_with_evidence("stopped-start", "small", Arc::new(TerminalEvidence));
    let mut cli = Command::new("/bin/sleep");
    cli.arg("30").current_dir(fixture.folder("small")).env_clear();
    let request = run.request(&cli).unwrap();
    run.inner.foreground_stopped.store(true, Ordering::Release);
    let (started, acknowledged) = mpsc::sync_channel(1);
    let stopped = run.run_request(request, Duration::from_secs(20), 1024, &AtomicBool::new(false), started);
    assert!(acknowledged.recv().unwrap().is_err(), "it never ran");
    assert!(run.inner.process.lock().unwrap().is_some(), "control: a process had been created");
    assert!(run.inner.closure_confirmed.load(Ordering::Acquire));
    assert!(matches!(stopped, Err(ProbeError::Spawn)), "a closure proven is not told as unknown: {stopped:?}");
}

#[test]
fn a_second_run_in_a_folder_another_run_holds_starts_without_undo() {
    use codevalanche_fs_journal::turn::TurnStatus;
    let Some(fixture) = Fixture::new() else { return };
    let holder = fixture.reservation("holder", "small");
    holder.request(&launch(fixture.folder("small"))).unwrap();
    // The folder's one turn is taken by a run of this same app (the Coordinator).
    let late = fixture.reservation("late", "small");
    late.request(&launch(fixture.folder("small"))).expect("the worker is not refused");
    assert!(late.inner.turnless.load(Ordering::Acquire), "it runs without its own undo");
    assert!(!holder.inner.turnless.load(Ordering::Acquire), "the holder keeps its undo");
    let turns = fixture.turns("small");
    assert_eq!(turns.iter().filter(|turn| turn.status == TurnStatus::Active).count(), 1);
}

#[test]
fn a_run_that_owns_a_process_is_never_a_failed_start() {
    use codevalanche_agent_runtime::runtime::RunReservation;
    let (_fixture, first, mut session, _) = parked_codex_fixture();
    first.note_never_started();
    assert!(!RunReservation::never_started(first.as_ref()), "its process is alive: closure still has to be proved");
    session.dispose().unwrap();
}

#[test]
fn a_turn_a_run_without_undo_wrote_beside_offers_no_undo_of_that_run_s_files() {
    // 1.1.69: the Coordinator's task agent runs beside its open turn without a
    // turn of its own. Undoing the Coordinator's turn then reverted the agent's
    // files too. Now that turn finishes with nothing to undo, in both orders.
    let Some(fixture) = Fixture::new() else { return };
    let coordinator = fixture.reservation("coordinator", "small");
    coordinator.begin_snapshot().expect("the Coordinator's turn");
    let agent = fixture.reservation("task-agent", "small");
    agent.begin_snapshot().expect("the agent starts beside it");
    assert!(agent.inner.turnless.load(Ordering::Acquire));
    std::fs::write(fixture.folder("small").join("agent.txt"), "the agent's").unwrap();
    let closed = coordinator.close_turn().expect("the turn closes");
    assert_eq!(closed["status"], "complete");
    assert_eq!(closed["changes"], json!([]), "nothing offered for undo");

    // The agent still runs: the Coordinator's next turn gets no undo either.
    let next = fixture.reservation("coordinator-next", "small");
    next.begin_snapshot().expect("the next turn");
    assert!(!next.inner.turnless.load(Ordering::Acquire));
    std::fs::write(fixture.folder("small").join("agent-2.txt"), "the agent's").unwrap();
    assert_eq!(next.close_turn().unwrap()["changes"], json!([]));

    // Once the agent's run is gone, a turn alone in the folder keeps its undo.
    drop(agent);
    let alone = fixture.reservation("alone", "small");
    alone.begin_snapshot().expect("a turn alone");
    std::fs::write(fixture.folder("small").join("mine.txt"), "mine").unwrap();
    assert_ne!(alone.close_turn().unwrap()["changes"], json!([]), "its own change can be undone");
}

#[test]
fn a_wake_beside_the_owner_s_turn_takes_that_turn_s_undo_away() {
    let Some(fixture) = Fixture::new() else { return };
    let owner = fixture.reservation("owner-turn", "small");
    owner.begin_snapshot().expect("the owner's turn");
    let wake = fixture.wake("wake-beside", "small");
    wake.begin_snapshot().expect("a wake starts without a turn");
    std::fs::write(fixture.folder("small").join("wake.txt"), "the wake's").unwrap();
    assert_eq!(owner.close_turn().unwrap()["changes"], json!([]));
    drop(wake);
}

/// The journal has the end of this turn's run.
struct EndedTurn(String);
impl NativeRunEvidence for EndedTurn {
    fn verified_log_id(&self) -> AgentResult<String> { Ok("fn3-fixture-journal".into()) }
    fn settlement(&self, _: &Value) -> AgentResult<NativeSettlementEvidence> {
        Err(unavailable("fixture_settlement_not_requested"))
    }
    fn turn_ended(&self, turn_id: &str) -> bool { self.0 == turn_id }
}

/// 23 Dec 2026, on Linux with 1.1.90.4: in a project outside Git the wake that followed an agent's
/// answer began 30 ms before the agent's turn closed, and an agent that worked alone had no Undo.
#[test]
fn a_wake_lets_the_turn_of_an_agent_that_has_answered_close_with_its_undo() {
    let Some(fixture) = Fixture::new() else { return };
    let agent = fixture.reservation("agent-alone", "small");
    agent.begin_snapshot().expect("the agent's turn");
    std::fs::write(fixture.folder("small").join("agent.txt"), "the agent's").unwrap();
    let wake = fixture.wake_with_evidence("wake-after", "small", Arc::new(EndedTurn(agent.inner.turn_id.clone())));
    let closed = std::thread::scope(|scope| {
        let closing = scope.spawn(|| {
            std::thread::park_timeout(std::time::Duration::from_millis(150));
            agent.close_turn().unwrap()
        });
        wake.begin_snapshot().expect("the wake starts");
        closing.join().unwrap()
    });
    assert_ne!(closed["changes"], json!([]), "its Undo is lost though nobody wrote beside it");
    assert!(wake.inner.turnless.load(Ordering::Acquire));
}

/// Whether a chat's own turn in `small`, writing one file, can be undone.
fn a_chat_turn_can_be_undone(fixture: &Fixture, name: &str) -> bool {
    let chat = fixture.reservation(name, "small");
    chat.begin_snapshot().expect("the chat's turn");
    std::fs::write(fixture.folder("small").join(format!("{name}.txt")), name).unwrap();
    chat.close_turn().unwrap()["changes"] != json!([])
}

/// 23 Dec 2026: the Coordinator's CLI is kept after a wake. Idle, it writes
/// nothing, yet every other chat in the project went on losing its Undo.
#[test]
fn a_kept_wake_whose_turn_settled_leaves_other_chats_their_undo() {
    use codevalanche_agent_runtime::{actors::parked::RetainedHandoffAuthority, runtime::RunReservation};
    let (fixture, wake, mut process) = retained_wake_fixture_with_evidence(Arc::new(TerminalEvidence));
    let beside = a_chat_turn_can_be_undone(&fixture, "beside-the-wake");
    wake.keeps_process(Arc::new(|| false));
    RunReservation::settle(wake.as_ref(), false, true).expect("the wake's turn ends, its CLI stays");
    let after = a_chat_turn_can_be_undone(&fixture, "after-the-wake");
    // The next wake adopts the idle CLI and writes again.
    let next = fixture.wake_with_evidence("next-wake", "small", Arc::new(TerminalEvidence));
    drop(host::DesktopHandoff { previous: wake.clone(), next: next.clone() }.transfer().expect("handoff"));
    let beside_next = a_chat_turn_can_be_undone(&fixture, "beside-the-next");
    next.keeps_process(Arc::new(|| false));
    RunReservation::settle(next.as_ref(), false, true).expect("the next wake's turn ends");
    let after_next = a_chat_turn_can_be_undone(&fixture, "after-the-next");
    process.stop_and_drain().unwrap();
    assert_eq!((beside, after, beside_next, after_next), (false, true, false, true));
}

/// 23 Dec 2026: a command a wake left in the background went on writing after
/// the wake's turn ended, and another chat's Undo took its files away.
#[test]
fn what_a_wake_left_running_is_not_reverted_by_another_chat_s_undo() {
    use codevalanche_agent_runtime::runtime::RunReservation;
    let (fixture, wake, mut process) = retained_wake_fixture_with_evidence(Arc::new(TerminalEvidence));
    let small = fixture.folder("small");
    std::fs::write(small.join("a.txt"), "the person's text").unwrap();
    let running = Arc::new(AtomicBool::new(true));
    wake.keeps_process(Arc::new({
        let running = running.clone();
        move || running.load(Ordering::Acquire)
    }));
    RunReservation::settle(wake.as_ref(), false, true).expect("the wake's turn ends, its command goes on");

    let chat = fixture.reservation("beside-the-command", "small");
    chat.begin_snapshot().expect("the chat's turn");
    std::fs::write(small.join("chat.txt"), "chat").unwrap();
    std::fs::write(small.join("a.txt"), "the command's text").unwrap();
    std::fs::write(small.join("report.txt"), "the command's report").unwrap();
    let closed = chat.close_turn().unwrap();
    let _refused = codevalanche_fs_journal::turn::TurnStore::open(&small, &fixture.folder("profile")).unwrap()
        .undo(&chat.inner.turn_id, now_ms().unwrap() + 1);
    let kept = std::fs::read_to_string(small.join("a.txt")).unwrap();
    let report = small.join("report.txt").exists();
    // Nothing starts the agent again: the command's end alone gives Undo back.
    running.store(false, Ordering::Release);
    let after = a_chat_turn_can_be_undone(&fixture, "after-the-command");
    process.stop_and_drain().unwrap();
    assert_eq!((kept.as_str(), report), ("the command's text", true), "the chat's Undo took the command's files away");
    assert_eq!(closed["changes"], json!([]));
    assert!(after, "Undo is back once nothing the wake left can write");
}

/// Nobody said whether the kept CLI left something running: no Undo beside it.
#[test]
fn a_kept_wake_nobody_can_vouch_for_leaves_other_chats_no_undo() {
    use codevalanche_agent_runtime::runtime::RunReservation;
    let (fixture, wake, mut process) = retained_wake_fixture_with_evidence(Arc::new(TerminalEvidence));
    RunReservation::settle(wake.as_ref(), false, true).unwrap();
    let after = a_chat_turn_can_be_undone(&fixture, "after-the-unknown");
    process.stop_and_drain().unwrap();
    assert!(!after);
}

/// Two wakes in a row, then the owner writes: what the first wake left running
/// is the owner's own CLI's work by then, not a run beside the owner's turn.
#[test]
fn the_owner_s_prompt_keeps_its_undo_after_two_wakes_of_the_same_cli() {
    use codevalanche_agent_runtime::{actors::parked::RetainedHandoffAuthority, runtime::RunReservation};
    let (fixture, first, mut process) = retained_wake_fixture_with_evidence(Arc::new(TerminalEvidence));
    first.keeps_process(Arc::new(|| true));
    RunReservation::settle(first.as_ref(), false, true).unwrap();
    let second = fixture.wake_with_evidence("second-in-a-row", "small", Arc::new(TerminalEvidence));
    drop(host::DesktopHandoff { previous: first.clone(), next: second.clone() }.transfer().expect("handoff"));
    second.keeps_process(Arc::new(|| true));
    RunReservation::settle(second.as_ref(), false, true).unwrap();
    let owner = fixture.reservation("owner-after-two", "small");
    drop(host::DesktopHandoff { previous: second.clone(), next: owner.clone() }.transfer().expect("handoff"));
    std::fs::write(fixture.folder("small").join("mine.txt"), "mine").unwrap();
    process.stop_and_drain().unwrap();
    assert_ne!(owner.close_turn().unwrap()["changes"], json!([]));
}

/// The same CLI kept after the owner's own turn: a wake that adopts it writes
/// without a turn, so a chat's Undo beside it would revert the wake's files.
#[test]
fn a_wake_that_adopts_the_owner_s_kept_writer_is_seen_by_turns_beside_it() {
    use codevalanche_agent_runtime::{actors::parked::RetainedHandoffAuthority, runtime::RunReservation};
    let (fixture, owner, mut session, _) = parked_codex_fixture_with_evidence(Arc::new(TerminalEvidence));
    RunReservation::settle(owner.as_ref(), false, true).unwrap();
    let wake = fixture.wake_with_evidence("wake-after-owner", "small", Arc::new(TerminalEvidence));
    drop(host::DesktopHandoff { previous: owner.clone(), next: wake.clone() }.transfer().expect("handoff"));
    let beside = a_chat_turn_can_be_undone(&fixture, "beside-the-wake");
    wake.keeps_process(Arc::new(|| false));
    RunReservation::settle(wake.as_ref(), false, true).unwrap();
    let after = a_chat_turn_can_be_undone(&fixture, "after-the-wake");
    session.dispose().unwrap();
    assert_eq!((beside, after), (false, true));
}

/// n10 H3.4: a run without Undo is remembered with why, for the agent's card;
/// the newest runs only.
#[test]
fn n10_h3_07_a_run_without_undo_is_remembered_with_why() {
    note_no_undo("run_h3_large", FOLDER_TOO_LARGE);
    note_no_undo("run_h3_held", FOLDER_HELD);
    assert_eq!(no_undo_reason("run_h3_large"), Some(FOLDER_TOO_LARGE));
    assert_eq!(no_undo_reason("run_h3_held"), Some(FOLDER_HELD));
    assert_eq!(no_undo_reason("run_h3_with_undo"), None);
    for i in 0..NO_UNDO_KEPT {
        note_no_undo(&format!("run_h3_fill_{i}"), FOLDER_TOO_LARGE);
    }
    assert_eq!(no_undo_reason("run_h3_large"), None, "bounded: the oldest go");
}

/// n11696 (re-grade on 1.1.69.5, Creator folder marked too large until the
/// next day): an agent with a zone tries its zone alone and gets its Undo;
/// a run without a zone, or a zone that fails too, stays without Undo; a
/// taken turn is never begun twice.
#[test]
fn n11696_a_zoned_run_in_a_folder_marked_too_large_gets_its_zone_alone() {
    let roots = TooLargeRoots::default();
    let root = Path::new("C:/Users/dev/Desktop/SampleApp");
    let now = SystemTime::now();
    roots.mark(root, now);
    let skipped = begin_unless_too_large(&roots, root, now, None, || panic!("captured a marked folder")).unwrap();
    assert_eq!(skipped, Snapshot::Unavailable);
    assert_eq!(zone_alone_after(skipped, true, || Ok(())), Snapshot::Taken);
    assert_eq!(zone_alone_after(skipped, false, || panic!("no zone, no zone turn")), Snapshot::Unavailable);
    assert_eq!(zone_alone_after(skipped, true, || Err(unavailable("limit_exceeded"))), Snapshot::Unavailable);
    assert_eq!(zone_alone_after(skipped, true, || Err(unavailable("lock_busy"))), Snapshot::Unavailable);
    assert_eq!(zone_alone_after(Snapshot::Taken, true, || panic!("begun twice")), Snapshot::Taken);
    // The mark of the whole folder stays: a run without a zone still skips it.
    assert!(roots.skips(root));
}


#[cfg(windows)]
#[test]
fn desktop_cwd_m10_ordinary_project_replacement_before_spawn_is_refused() {
    let fixture = Fixture::new().unwrap();
    let root = fixture.folder("small");
    let replacement = fixture.folder("replacement");
    std::fs::create_dir(&replacement).unwrap();
    std::fs::write(replacement.join("a.txt"), "replacement").unwrap();
    let original_id = codevalanche_projects::registry::capture_folder_identity(&root).unwrap();
    let run = fixture.reservation("root-replaced", "small");
    let executable = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe");
    let mut cli = Command::new(executable);
    cli.args(["/d", "/c", "echo started>spawn-marker.txt"]).current_dir(&root).env_clear();
    let request = run.request(&cli).unwrap();
    // Git still reads the folder for Undo: a real start waits for that too.
    assert!(crate::native_composition::agents_owners_write_safety::wait_before_first_write("fn3-root-replaced-run", || false));
    std::fs::rename(&root, fixture.folder("displaced")).unwrap();
    std::fs::rename(replacement, &root).unwrap();
    assert_ne!(codevalanche_projects::registry::capture_folder_identity(&root).unwrap(), original_id);

    let (started, ack) = mpsc::sync_channel(1);
    let result = run.run_request(request, Duration::from_secs(5), 1024, &AtomicBool::new(false), started);
    let spawned = run.inner.process.lock().unwrap().is_some();
    let marker = root.join("spawn-marker.txt").exists();
    eprintln!("M10_BOUNDARY same_path=true changed_physical_identity=true process={spawned} child_marker={marker}");
    assert!(!spawned && !marker);
    assert!(result.is_err() && ack.recv().unwrap().is_err());
    assert!(run.inner.never_started.load(Ordering::Acquire));
    assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "replacement");
}

#[test]
fn a_new_copy_of_a_repository_whose_copy_was_too_large_does_not_wait_again() {
    // 1.1.73.4 (Maintainer's probe, 22 Nov 2026): every agent's new copy waited 15 s.
    let base = std::env::temp_dir().join(format!("cv-too-large-copies-{}", std::process::id()));
    let repo = base.join("repo");
    let copy = |name: &str| {
        let folder = base.join(name);
        std::fs::create_dir_all(repo.join(".git").join("worktrees").join(name)).unwrap();
        std::fs::create_dir_all(&folder).unwrap();
        let gitdir = repo.join(".git").join("worktrees").join(name);
        std::fs::write(folder.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
        folder
    };
    let (first, second) = (copy("agent-1"), copy("agent-2"));
    let elsewhere = base.join("plain");
    std::fs::create_dir_all(&elsewhere).unwrap();
    let roots = TooLargeRoots::default();
    let now = SystemTime::now();
    assert_eq!(begin_unless_too_large(&roots, &first, now, None, limit_exceeded).unwrap(), Snapshot::Unavailable);
    let skipped = begin_unless_too_large(&roots, &second, now, None, || panic!("captured a copy of a too-large repository"));
    assert_eq!(skipped.unwrap(), Snapshot::Unavailable);
    // The project folder itself and unrelated folders are not affected.
    assert_eq!(begin_unless_too_large(&roots, &repo, now, None, || Ok(())).unwrap(), Snapshot::Taken);
    assert_eq!(begin_unless_too_large(&roots, &elsewhere, now, None, || Ok(())).unwrap(), Snapshot::Taken);
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn the_first_copy_of_a_repository_in_a_marked_project_folder_does_not_wait() {
    // 1.1.73.6 (retest 23 Nov): undo_snapshot_skipped came after 15.3 s on the
    // first copy although the project folder (Creator, holding Creator\Creator)
    // was already marked too large.
    let base = std::env::temp_dir().join(format!("cv-too-large-project-{}", std::process::id()));
    let project = base.join("Creator");
    let repo = project.join("Creator");
    let copies = base.join("copies");
    let copy = |name: &str| {
        let gitdir = repo.join(".git").join("worktrees").join(name);
        std::fs::create_dir_all(&gitdir).unwrap();
        let folder = copies.join(name);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
        folder
    };
    let first = copy("agent-1");
    let roots = TooLargeRoots::default();
    let now = SystemTime::now();
    assert_eq!(begin_unless_too_large(&roots, &project, now, None, limit_exceeded).unwrap(), Snapshot::Unavailable);
    let skipped = begin_unless_too_large(&roots, &first, now, None, || panic!("waited on a copy of a marked project folder"));
    assert_eq!(skipped.unwrap(), Snapshot::Unavailable);
    // A copy of a repository outside every marked folder still gets its undo.
    let other = base.join("other");
    let gitdir = other.join(".git").join("worktrees").join("x");
    std::fs::create_dir_all(&gitdir).unwrap();
    let outside = copies.join("x");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
    assert_eq!(begin_unless_too_large(&roots, &outside, now, None, || Ok(())).unwrap(), Snapshot::Taken);
    let _ = std::fs::remove_dir_all(&base);
}
