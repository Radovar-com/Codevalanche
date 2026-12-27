use codevalanche_projects::{recovery, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
struct Host {
    resumes: AtomicUsize,
}
impl recovery::RecoveryHost for Host {
    fn replay_run(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
        Ok(Some(
            json!({"runId":id,"status":"interrupted","toolCalls":[]}),
        ))
    }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
        Ok("worker_dead".into())
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
        Ok(json!({"state":"available","files":[]}))
    }
    fn continue_run(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
        self.resumes.fetch_add(1, Ordering::SeqCst);
        Ok(json!({"ok":true,"runId":id}))
    }
    fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> recovery::StopInventory {
        recovery::StopInventory {
            scope: Some(recovery::InventoryScope::WorkerAndDescendants),
            unavailable_reason: None,
        }
    }
    fn stop_run(
        &self,
        ctx: &ProjectsContext,
        _: &str,
    ) -> ProjectsResult<recovery::RecoveryStopReceipt> {
        Ok(recovery::RecoveryStopReceipt {
            outcome: recovery::RunStopOutcome::Stopped {
                escalated_to_kill: false,
            },
            inventory: self.stop_inventory(ctx, None),
        })
    }
}
fn setup() -> (tempfile::TempDir, ProjectsContext) {
    let parent = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let c = ProjectsContext {
        storage_root: dir.path().join("Projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-dev".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    };
    (dir, c)
}
fn snapshot() -> Value {
    json!({"schemaVersion":1,"revision":1,"savedAt":"2026-10-28T10:34:56.000Z","writerId":"window_one","tenantId":"other-untrusted","project":null,"conversationId":null,"draft":null,"run":{"runId":"run_1","workspaceRoot":"fixture","observedStatus":"completed"}})
}
#[test]
fn native_recovery_snapshot_route_validates_and_stamps_the_trusted_profile() {
    let (_d, c) = setup();
    assert_eq!(
        recovery::save_snapshot(&c, &Value::Null),
        json!({"ok":false,"error":"invalid_snapshot:not_an_object"})
    );
    assert_eq!(recovery::save_snapshot(&c, &snapshot())["state"], "saved");
    assert_eq!(
        recovery::RecoveryStore::new(&c).load()["snapshot"]["tenantId"],
        "local-dev"
    );
}
#[test]
fn native_continue_rereads_the_report_and_executes_the_owning_native_agent_once() {
    let (_d, c) = setup();
    let host = Host {
        resumes: AtomicUsize::new(0),
    };
    recovery::save_snapshot(&c, &snapshot());
    let read = recovery::read_plan(&c, &host);
    assert_eq!(read["plan"]["run"]["disposition"], "interrupted");
    assert_eq!(
        recovery::continue_session(&c, "once", "run_1", &host).unwrap()["state"],
        "performed"
    );
    assert_eq!(
        recovery::continue_session(&c, "once", "run_1", &host).unwrap()["state"],
        "already_performed"
    );
    assert_eq!(host.resumes.load(Ordering::SeqCst), 1);
    assert_eq!(
        recovery::end_session(&c, &host).unwrap(),
        serde_json::from_str::<Value>(include_str!(
            "../../../../../tests/git/fn1-adapter-oracle.json"
        ))
        .unwrap()["end-full"]["body"]
    );
}
/// Whatever revision a window has counted up to, delayed and repeated saves
/// included, another window's record changes hands only on a claim that names it.
#[test]
fn a_record_changes_windows_only_on_a_claim_that_names_it() {
    let (_d, c) = setup();
    recovery::save_snapshot(&c, &snapshot());
    let stored = || recovery::RecoveryStore::new(&c).load()["snapshot"].clone();
    let held = stored();
    let mut other = snapshot();
    other["writerId"] = json!("window_two");
    for revision in [1, 2, 40] {
        other["revision"] = json!(revision);
        for claim in [
            Value::Null,
            json!(true),
            json!({"writerId":"window_one"}),
            json!({"writerId":"window_one","revision":2}),
            json!({"writerId":"window_two","revision":1}),
        ] {
            other["takeOver"] = claim;
            let refused = recovery::save_snapshot(&c, &other);
            assert_eq!((&refused["state"], &refused["stored"]), (&json!("conflict"), &held), "{other}");
            assert_eq!(stored(), held);
        }
    }
    other["takeOver"] = json!({"writerId":"window_one","revision":1});
    assert_eq!(recovery::save_snapshot(&c, &other)["state"], "saved");
    assert_eq!(stored()["writerId"], "window_two");
    assert!(stored().get("takeOver").is_none());
    // The window that lost it is refused in turn, and the holder saves on.
    let mut first = snapshot();
    first["revision"] = json!(41);
    assert_eq!(recovery::save_snapshot(&c, &first)["state"], "conflict");
    other["revision"] = json!(41);
    other.as_object_mut().unwrap().remove("takeOver");
    assert_eq!(recovery::save_snapshot(&c, &other)["state"], "saved");
}
/// The windows of an earlier run closed with it. Once a window of this run has
/// saved, a refused save says nothing of the kind.
#[test]
fn a_refused_save_tells_a_record_of_an_earlier_run() {
    let (_d, c) = setup();
    assert_eq!(recovery::save_snapshot(&c, &snapshot())["state"], "saved");
    // The same file under a profile this process has not saved to, as after a restart.
    let (_other, restarted) = setup();
    let folder = |c: &ProjectsContext| recovery::RecoveryStore::new(c).directory().to_owned();
    std::fs::create_dir_all(folder(&restarted)).unwrap();
    std::fs::copy(folder(&c).join("current.json"), folder(&restarted).join("current.json")).unwrap();
    let mut other = snapshot();
    other["writerId"] = json!("window_two");
    assert_eq!(recovery::save_snapshot(&c, &other)["earlierRun"], false);
    // Asking again, or reading, does not make the record this run's.
    recovery::RecoveryStore::new(&restarted).load();
    for _ in 0..2 {
        let refused = recovery::save_snapshot(&restarted, &other);
        assert_eq!((&refused["state"], &refused["earlierRun"]), (&json!("conflict"), &json!(true)));
    }
    other["revision"] = json!(2);
    other["takeOver"] = json!({"writerId":"window_one","revision":1});
    assert_eq!(recovery::save_snapshot(&restarted, &other)["state"], "saved");
    let mut third = snapshot();
    third["writerId"] = json!("window_three");
    assert_eq!(recovery::save_snapshot(&restarted, &third)["earlierRun"], false);
}
/// A disk that refuses the first save of this run changes nothing about who wrote the record: no
/// window of this run did, so the only window open is not asked to take over from itself.
#[test]
fn a_failed_first_save_leaves_the_record_an_earlier_runs() {
    let (_d, c) = setup();
    assert_eq!(recovery::save_snapshot(&c, &snapshot())["state"], "saved");
    let (_other, restarted) = setup();
    let current = |c: &ProjectsContext| recovery::RecoveryStore::new(c).directory().join("current.json");
    // A folder under the record's name refuses the write; then the record is back as it was.
    std::fs::create_dir_all(current(&restarted)).unwrap();
    let mut only = snapshot();
    only["writerId"] = json!("window_two");
    assert_eq!(recovery::save_snapshot(&restarted, &only)["ok"], false);
    std::fs::remove_dir(current(&restarted)).unwrap();
    std::fs::copy(current(&c), current(&restarted)).unwrap();
    let refused = recovery::save_snapshot(&restarted, &only);
    assert_eq!((&refused["state"], &refused["earlierRun"]), (&json!("conflict"), &json!(true)));
    // A write that reported an error and still landed is this run's: its window may be open.
    let mut landed = snapshot();
    landed["writerId"] = json!("window_two");
    let (_third, elsewhere) = setup();
    assert_eq!(recovery::save_snapshot(&elsewhere, &landed)["state"], "saved");
    std::fs::copy(current(&elsewhere), current(&restarted)).unwrap();
    let mut other = snapshot();
    other["writerId"] = json!("window_three");
    assert_eq!(recovery::save_snapshot(&restarted, &other)["earlierRun"], false);
}
/// Two conversations of one project each hold a cut run. The notice shows run_1;
/// opening the other conversation autosaves run_2 before the click lands.
#[test]
fn continue_never_resumes_a_run_other_than_the_one_shown() {
    let (_d, c) = setup();
    recovery::save_snapshot(&c, &snapshot());
    assert_eq!(recovery::read_plan(&c, &scripted("interrupted"))["plan"]["run"]["runId"], "run_1");
    let mut moved = snapshot();
    moved["revision"] = json!(2);
    moved["run"]["runId"] = json!("run_2");
    assert_eq!(recovery::save_snapshot(&c, &moved)["state"], "saved");

    let host = Host { resumes: AtomicUsize::new(0) };
    // The click, a double click and a retry after a lost answer: none starts run_2.
    for _ in 0..3 {
        let refused = recovery::continue_session(&c, "once", "run_1", &host).unwrap_err();
        assert_eq!((refused.status, refused.message.as_str()), (409, "recovery_run_changed"));
    }
    let unnamed = recovery::continue_session(&c, "once", " ", &host).unwrap_err();
    assert_eq!((unnamed.status, unnamed.message.as_str()), (400, "resume_run_required"));
    assert_eq!(host.resumes.load(Ordering::SeqCst), 0);
    // Once the notice shows run_2, the same window's token continues it, once.
    let continued = recovery::continue_session(&c, "once", "run_2", &host).unwrap();
    assert_eq!(continued["result"]["runId"], "run_2");
    assert_eq!(recovery::continue_session(&c, "once", "run_2", &host).unwrap()["state"], "already_performed");
    assert_eq!(host.resumes.load(Ordering::SeqCst), 1);
}
#[test]
fn a_run_the_store_does_not_know_offers_nothing_and_cannot_continue() {
    struct Missing;
    impl recovery::RecoveryHost for Missing {
        fn replay_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<Option<Value>> {
            Ok(None)
        }
        fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
            Ok("unknown".into())
        }
        fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
            Ok(json!({"state":"unavailable","reason":"workspace_root_unknown"}))
        }
        fn continue_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<Value> {
            panic!("uncertain run must not start")
        }
        fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> recovery::StopInventory {
            panic!("not called")
        }
        fn stop_run(
            &self,
            _: &ProjectsContext,
            _: &str,
        ) -> ProjectsResult<recovery::RecoveryStopReceipt> {
            panic!("not called")
        }
    }
    let (_d, c) = setup();
    recovery::save_snapshot(&c, &snapshot());
    let read = recovery::read_plan(&c, &Missing);
    assert_eq!(read["plan"]["run"]["runId"], "run_1");
    // ui-1141 (9 Nov 2026): no run in the store means nothing was cut.
    assert_eq!(read["plan"]["run"]["disposition"], "clean");
    assert_eq!(read["plan"]["run"]["availableActions"], json!([]));
    assert!(recovery::continue_session(&c, "once", "run_1", &Missing).is_err());
}

/// Speed audit item 6 (2026-11-08): the Studio's boot asks only which project
/// to open, and that answer must not wait for a run replay or a `git status`.
#[test]
fn the_boot_selection_comes_from_the_snapshot_alone_without_touching_the_run_or_git() {
    let (_d, c) = setup();
    let mut saved = snapshot();
    saved["project"] = json!({"workspaceId":"ws_saved","workspaceRoot":"fixture"});
    saved["conversationId"] = json!("conv_saved");
    assert_eq!(recovery::save_snapshot(&c, &saved)["state"], "saved");
    let read = recovery::read_selection(&c);
    assert_eq!(read["ok"], true);
    assert_eq!(read["configured"], true);
    assert_eq!(read["scope"], "selection");
    assert_eq!(
        read["plan"]["session"]["project"]["workspaceId"],
        "ws_saved"
    );
    assert_eq!(read["plan"]["session"]["conversationId"], "conv_saved");
    assert!(
        read["plan"]["run"].is_null(),
        "the run report belongs to the full read"
    );
    // The same session the full read would give, field for field.
    let full = recovery::read_plan(
        &c,
        &Host {
            resumes: AtomicUsize::new(0),
        },
    );
    assert_eq!(read["plan"]["session"], full["plan"]["session"]);
}

#[test]
fn the_boot_selection_with_nothing_saved_names_no_project() {
    let (_d, c) = setup();
    let read = recovery::read_selection(&c);
    assert_eq!(read["ok"], true);
    assert_eq!(read["configured"], true);
    assert!(read["plan"]["session"]["project"].is_null());
    let mut unconfigured = c.clone();
    unconfigured.profile_dir = std::path::PathBuf::from("relative");
    assert_eq!(recovery::read_selection(&unconfigured)["configured"], false);
}

/// ui-1141 (9 Nov 2026): the lifecycle host is composed late, and while it is
/// absent its liveness answers an error. That error failed the whole recovery
/// read, the Studio (which saves only after this read) saved nothing all
/// session, and every restart reopened an old view. Liveness is now "unknown".
#[test]
fn a_liveness_that_cannot_be_read_is_unknown_and_the_plan_still_answers() {
    struct Late;
    impl recovery::RecoveryHost for Late {
        fn replay_run(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
            Ok(Some(json!({"runId":id,"status":"running","toolCalls":[]})))
        }
        fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
            Err(codevalanche_projects::ProjectsError::new(503, "native_lifecycle_unavailable", "not composed yet"))
        }
        fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
            Ok(json!({"state":"unavailable","reason":"workspace_root_unknown"}))
        }
        fn continue_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<Value> {
            panic!("an uncertain run must not start")
        }
        fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> recovery::StopInventory {
            panic!("not called")
        }
        fn stop_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<recovery::RecoveryStopReceipt> {
            panic!("not called")
        }
    }
    let (_d, c) = setup();
    recovery::save_snapshot(&c, &snapshot());
    let read = recovery::read_plan(&c, &Late);
    assert_eq!(read["ok"], true, "the read answers: {read}");
    assert_eq!(read["load"]["snapshot"]["revision"], 1, "with the saved record, so the window can save again");
    // Not yet known is `pending`: the Studio asks again quietly, shows nothing.
    assert_eq!(read["plan"]["run"]["disposition"], "pending");
    assert_eq!(read["plan"]["run"]["availableActions"], json!([]));
}

/// ui-1141 (9 Nov 2026), 1.1.41: every start opened "We could not tell whether
/// this run is still going" with End run over a run finished hours before. A
/// recovery is offered only on evidence that the run was cut.
struct Scripted {
    status: Option<&'static str>,
    replay_fails: bool,
    liveness: Result<&'static str, ()>,
    later_turn: bool,
}
impl recovery::RecoveryHost for Scripted {
    fn replay_run(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
        if self.replay_fails {
            return Err(codevalanche_projects::ProjectsError::new(503, "native_lifecycle_unavailable", "not composed yet"));
        }
        Ok(self.status.map(|status| json!({"runId":id,"status":status,"toolCalls":[]})))
    }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
        self.liveness
            .map(str::to_owned)
            .map_err(|_| codevalanche_projects::ProjectsError::new(503, "native_lifecycle_unavailable", "not composed yet"))
    }
    fn has_later_turn(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<bool> {
        Ok(self.later_turn)
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
        Ok(json!({"state":"available","files":[]}))
    }
    fn continue_run(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<Value> {
        Ok(json!({"ok":true,"runId":id}))
    }
    fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> recovery::StopInventory {
        recovery::StopInventory { scope: None, unavailable_reason: Some("fixture".into()) }
    }
    fn stop_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<recovery::RecoveryStopReceipt> {
        panic!("not called")
    }
}
fn plan_for(host: &Scripted) -> Value {
    let (_d, c) = setup();
    recovery::save_snapshot(&c, &snapshot());
    recovery::read_plan(&c, host)["plan"]["run"].clone()
}
fn scripted(status: &'static str) -> Scripted {
    Scripted { status: Some(status), replay_fails: false, liveness: Ok("worker_dead"), later_turn: false }
}

#[test]
fn a_run_the_log_ended_is_never_offered_whatever_its_liveness() {
    for status in ["finished", "completed", "failed", "cancelled"] {
        for liveness in [Ok("worker_dead"), Ok("unknown"), Err(())] {
            let run = plan_for(&Scripted { liveness, ..scripted(status) });
            assert_eq!(run["disposition"], "clean", "{status} {liveness:?}");
            assert_eq!(run["availableActions"], json!([]));
        }
    }
}

#[test]
fn a_run_whose_conversation_went_on_is_never_offered() {
    for status in ["interrupted", "running"] {
        let run = plan_for(&Scripted { later_turn: true, ..scripted(status) });
        assert_eq!(run["disposition"], "clean", "{status}");
        assert_eq!(run["availableActions"], json!([]));
    }
}

#[test]
fn a_run_with_no_live_worker_and_no_cut_is_treated_as_stopped() {
    let run = plan_for(&Scripted { liveness: Ok("unknown"), ..scripted("running") });
    assert_eq!(run["disposition"], "clean");
    assert_eq!(run["availableActions"], json!([]));
}

#[test]
fn an_unreadable_run_or_liveness_is_pending_and_offers_nothing() {
    let unreadable_run = plan_for(&Scripted { replay_fails: true, ..scripted("interrupted") });
    assert_eq!(unreadable_run["disposition"], "pending");
    assert_eq!(unreadable_run["availableActions"], json!([]));
    // Even a run cut by a restart waits: a live worker under it would make
    // Continue run the same work twice.
    let unreadable_liveness = plan_for(&Scripted { liveness: Err(()), ..scripted("interrupted") });
    assert_eq!(unreadable_liveness["disposition"], "pending");
    assert_eq!(unreadable_liveness["availableActions"], json!([]));
}

#[test]
fn a_run_really_cut_by_a_crash_is_still_offered_and_a_live_one_reads_as_running() {
    let cut = plan_for(&scripted("interrupted"));
    assert_eq!(cut["disposition"], "interrupted");
    assert_eq!(cut["availableActions"], json!(["continue_safely", "review_changes", "end_run"]));
    let dead = plan_for(&scripted("running"));
    assert_eq!(dead["disposition"], "interrupted", "a dead worker under a run the log never ended");
    let live = plan_for(&Scripted { liveness: Ok("worker_live"), ..scripted("running") });
    assert_eq!(live["disposition"], "still_running");
}
