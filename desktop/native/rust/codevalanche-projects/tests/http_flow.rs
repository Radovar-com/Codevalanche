use codevalanche_projects::{
    http::*, recovery::RecoveryHost, ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
#[path = "support/project_git_isolation.rs"]
mod project_git_isolation;

struct Host {
    deny: bool,
}
thread_local! {static INGRESS_ADMISSIONS:std::cell::RefCell<Vec<ProjectsRequest>>=const{std::cell::RefCell::new(Vec::new())};}
thread_local! {static ROOT_DENIAL:std::cell::RefCell<Option<PathBuf>>=const{std::cell::RefCell::new(None)};static ROOT_CHECKS:std::cell::RefCell<Vec<(PathBuf,Option<String>)>>=const{std::cell::RefCell::new(Vec::new())};}
thread_local! {static RECOVERY_FIXTURE:std::cell::RefCell<Option<Value>>=const{std::cell::RefCell::new(None)};}
thread_local! {
    static WORKSPACE_DENIED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static REVOKE_AT_ROOT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static AUTHORIZED_MANIFESTS: std::cell::RefCell<Vec<Value>> = const { std::cell::RefCell::new(Vec::new()) };
    static NOTIFICATION_READS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}
impl codevalanche_projects::notifications::NotificationSources for Host {
    fn conversations(
        &self,
        ctx: &ProjectsContext,
        m: &Value,
    ) -> ProjectsResult<Vec<codevalanche_projects::notifications::Conversation>> {
        NOTIFICATION_READS.with(|v| {
            v.borrow_mut()
                .push(format!("conversations:{}", m["id"].as_str().unwrap()))
        });
        codevalanche_projects::notifications::NotificationSources::conversations(
            &codevalanche_projects::notifications::PersistedSources,
            ctx,
            m,
        )
    }
    fn terminal_runs(
        &self,
        ctx: &ProjectsContext,
        m: &Value,
    ) -> ProjectsResult<Vec<codevalanche_projects::notifications::TerminalRun>> {
        NOTIFICATION_READS.with(|v| {
            v.borrow_mut()
                .push(format!("terminal:{}", m["id"].as_str().unwrap()))
        });
        codevalanche_projects::notifications::NotificationSources::terminal_runs(
            &codevalanche_projects::notifications::PersistedSources,
            ctx,
            m,
        )
    }
    fn paused_runs(
        &self,
        ctx: &ProjectsContext,
        m: &Value,
    ) -> ProjectsResult<Vec<codevalanche_projects::notifications::PausedRun>> {
        NOTIFICATION_READS.with(|v| {
            v.borrow_mut()
                .push(format!("paused:{}", m["id"].as_str().unwrap()))
        });
        codevalanche_projects::notifications::NotificationSources::paused_runs(
            &codevalanche_projects::notifications::PersistedSources,
            ctx,
            m,
        )
    }
}
impl RecoveryHost for Host {
    fn replay_run(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<Option<Value>> {
        Ok(RECOVERY_FIXTURE.with(|f|f.borrow().as_ref().map(|v|json!({"runId":id,"status":if v["terminal"]==true{"completed"}else{"interrupted"},"toolCalls":[]}))))
    }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
        Ok(RECOVERY_FIXTURE
            .with(|f| {
                if f.borrow().is_some() {
                    "worker_dead"
                } else {
                    "unknown"
                }
            })
            .into())
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> {
        Ok(RECOVERY_FIXTURE.with(|f| {
            if f.borrow().is_some() {
                json!({"state":"available","files":[]})
            } else {
                json!({"state":"unavailable","reason":"workspace_root_unknown"})
            }
        }))
    }
    fn continue_run(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<Value> {
        if RECOVERY_FIXTURE.with(|f| f.borrow().is_some()) {
            return Err(ProjectsError::new(
                502,
                "private_run_owner_failure",
                "resume_refused",
            ));
        }
        panic!("no known run")
    }
    fn stop_inventory(
        &self,
        _: &ProjectsContext,
        _: Option<&str>,
    ) -> codevalanche_projects::recovery::StopInventory {
        use codevalanche_projects::recovery::*;
        RECOVERY_FIXTURE.with(|f| {
            let f = f.borrow();
            let f = f.as_ref().expect("no known run");
            StopInventory {
                scope: match f["scope"].as_str() {
                    Some("worker_and_descendants") => Some(InventoryScope::WorkerAndDescendants),
                    Some("worker_lease_only") => Some(InventoryScope::WorkerLeaseOnly),
                    Some("none") => Some(InventoryScope::None),
                    _ => None,
                },
                unavailable_reason: f["reason"].as_str().map(str::to_owned),
            }
        })
    }
    fn stop_run(
        &self,
        ctx: &ProjectsContext,
        _: &str,
    ) -> ProjectsResult<codevalanche_projects::recovery::RecoveryStopReceipt> {
        use codevalanche_projects::recovery::*;
        let fixture = RECOVERY_FIXTURE.with(|f| f.borrow().as_ref().expect("no known run").clone());
        assert_ne!(
            fixture["terminal"], true,
            "terminal action must not call stop"
        );
        if fixture["error"].is_string() {
            return Err(ProjectsError::new(
                502,
                "private_run_owner_failure",
                fixture["error"].as_str().unwrap(),
            ));
        }
        Ok(RecoveryStopReceipt {
            outcome: if fixture["failed"] == true {
                RunStopOutcome::StopFailed {
                    reason: "still_running_after_kill".into(),
                    survivors: vec![],
                }
            } else {
                RunStopOutcome::Stopped {
                    escalated_to_kill: false,
                }
            },
            inventory: self.stop_inventory(ctx, None),
        })
    }
}
impl NativeProjectsHost for Host {
    fn workspace_authorization(
        &self,
    ) -> std::sync::Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        struct FixtureAuthority;
        impl codevalanche_projects::WorkspaceAuthorization for FixtureAuthority {
            fn authorize(
                &self,
                _: &ProjectsContext,
                manifest: &Value,
                _: &str,
            ) -> ProjectsResult<()> {
                AUTHORIZED_MANIFESTS.with(|v| v.borrow_mut().push(manifest.clone()));
                if WORKSPACE_DENIED.with(|v| v.get()) {
                    Err(ProjectsError::new(
                        403,
                        "",
                        "Workspace access denied for current user.",
                    ))
                } else {
                    Ok(())
                }
            }
        }
        std::sync::Arc::new(FixtureAuthority)
    }
    fn admit(
        &self,
        _: &ProjectsContext,
        request: &ProjectsRequest,
        _: &RouteMatch<'_>,
    ) -> ProjectsResult<TrustedRequestFacts> {
        if self.deny {
            return Err(ProjectsError::new(403, "forbidden", "Forbidden"));
        }
        INGRESS_ADMISSIONS.with(|v| v.borrow_mut().push(request.clone()));
        Ok(TrustedRequestFacts {
            request_id: "trusted-request".into(),
            auth_provider: "desktop-cookie".into(),
            entitlement_source: "local-owner".into(),
        })
    }
    fn check_project_root(
        &self,
        c: &ProjectsContext,
        p: &Path,
        id: Option<&str>,
    ) -> ProjectsResult<()> {
        if REVOKE_AT_ROOT.with(|v| v.get()) {
            WORKSPACE_DENIED.with(|v| v.set(true));
        }
        ROOT_CHECKS.with(|checks| {
            checks
                .borrow_mut()
                .push((p.to_path_buf(), id.map(str::to_owned)))
        });
        if ROOT_DENIAL.with(|denied| {
            denied.borrow().as_ref().is_some_and(|root| {
                p.canonicalize()
                    .ok()
                    .zip(root.canonicalize().ok())
                    .is_some_and(|(p, root)| p.starts_with(root))
            })
        }) {
            return Err(ProjectsError::new(
                403,
                "forbidden",
                "Browser access to app-private workspace roots is refused.",
            ));
        }
        if p.canonicalize()?
            .starts_with(c.storage_root.parent().unwrap().canonicalize()?)
        {
            Ok(())
        } else {
            Err(ProjectsError::new(403, "forbidden", "Forbidden"))
        }
    }
    fn readiness_facts(&self) -> ReadinessFacts {
        ReadinessFacts {
            development: true,
            identity_adapter: "local-dev".into(),
            allow_local_dev: true,
            enterprise_required: false,
            enterprise_secret_present: false,
            durable_audit_sink: false,
        }
    }
    fn onboarding_model(&self, c: &ProjectsContext) -> ProjectsResult<(PathBuf, Value)> {
        Ok((
            c.home_dir.clone(),
            json!({"starterModelLabel":"fixture","starterModelSizeBytes":1024,"starterModelMemoryBytes":2048,"starterModelMemoryKind":"minimum"}),
        ))
    }
    fn recovery(&self) -> &dyn RecoveryHost {
        self
    }
    fn notifications(&self) -> &dyn codevalanche_projects::notifications::NotificationSources {
        self
    }
    fn settings(&self) -> &dyn codevalanche_projects::preferences::ProjectsSettingsService {
        &codevalanche_projects::preferences::ExistingProjectsSettings
    }
    fn automations(&self) -> &dyn codevalanche_projects::registry::ProjectAutomationService {
        &codevalanche_projects::registry::NoScheduledProjectAuthorities
    }
    fn lifecycle(&self) -> &dyn codevalanche_projects::registry::ProjectLifecycleService {
        if SLOW_OWNER.with(std::cell::Cell::get) {
            return &SlowOwner;
        }
        if RUNNING_OWNER.with(std::cell::Cell::get) {
            return &RunningOwner;
        }
        &codevalanche_projects::registry::NoProjectAgentState
    }
    fn deletes_projects_later(&self) -> bool {
        DELETE_LATER.with(std::cell::Cell::get)
    }
    fn delete_project_later(&self, _: &ProjectsContext, id: &str) {
        LATER.with(|later| later.borrow_mut().push(id.to_owned()));
    }
    fn resume_project_deletions(&self, c: &ProjectsContext) {
        LATER.with(|later| later.borrow_mut().extend(codevalanche_projects::registry::requested_deletions(c)));
    }
    fn prepare_projects(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<()> {
        Ok(())
    }
    fn checkpoint_runtime_sources(
        &self,
        _: &ProjectsContext,
        _: &Value,
    ) -> ProjectsResult<codevalanche_projects::snapshots::CheckpointRuntimeSources> {
        Err(ProjectsError::new(
            503,
            "fixture_source_missing",
            "Fixture has no Agent run.",
        ))
    }
    fn preview_session(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Value> {
        Ok(Value::Null)
    }
    fn git_external_operation(
        &self,
        _: &ProjectsContext,
        _: &Value,
        _: &str,
        _: &std::collections::BTreeMap<String, String>,
        _: &Value,
    ) -> ProjectsResult<NativeResponse> {
        Err(ProjectsError::new(
            503,
            "fixture_source_missing",
            "Fixture has no GitHub owner.",
        ))
    }
}
thread_local! {
    static SLOW_OWNER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static DELETE_LATER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static LATER: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}
/// The runtime and preview owners as Maintainer's PC measured them on 5 Dec 2026
/// (quiesce_project 4-13 s), shortened: they take their time, then let the project go.
struct SlowOwner;
struct Quiet;
impl codevalanche_projects::registry::ProjectQuiescence for Quiet {
    fn check_current(&self) -> ProjectsResult<()> {
        Ok(())
    }
}
const SLOW_OWNER_MS: u64 = 1500;
thread_local! {
    static RUNNING_OWNER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static RUN_STOPPED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
/// A project with a conversation still running: it refuses to be quiesced until its runs stop.
struct RunningOwner;
impl codevalanche_projects::registry::ProjectLifecycleService for RunningOwner {
    fn stop_project_runs(&self, _: &ProjectsContext, _: &str) {
        RUN_STOPPED.with(|stopped| stopped.set(true));
    }
    fn quiesce_project(
        &self,
        _: &ProjectsContext,
        _: &codevalanche_projects::registry::ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn codevalanche_projects::registry::ProjectQuiescence>> {
        if !RUN_STOPPED.with(std::cell::Cell::get) {
            return Err(ProjectsError::new(409, "project_delete_running", "project_delete_running"));
        }
        Ok(Box::new(Quiet))
    }
}
impl codevalanche_projects::registry::ProjectLifecycleService for SlowOwner {
    fn quiesce_project(
        &self,
        _: &ProjectsContext,
        _: &codevalanche_projects::registry::ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn codevalanche_projects::registry::ProjectQuiescence>> {
        // A slow owner: it answers only after SLOW_OWNER_MS.
        let until = std::time::Instant::now() + std::time::Duration::from_millis(SLOW_OWNER_MS);
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            std::thread::park_timeout(left);
        }
        Ok(Box::new(Quiet))
    }
}
fn setup() -> (tempfile::TempDir, ProjectsContext) {
    let parent =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("Projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    (dir, ctx)
}
fn call(
    c: &ProjectsContext,
    h: &Host,
    method: &str,
    path: &str,
    query: &[(&str, &str)],
    body: Value,
) -> NativeResponse {
    dispatch(
        c,
        &ProjectsRequest {
            method: method.into(),
            path: path.into(),
            headers: Default::default(),
            query: query
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            body,
        },
        h,
    )
    .expect(path)
}
fn activity_inbox_workspace(ctx: &ProjectsContext, host: &Host) -> (String, PathBuf) {
    let response = call(
        ctx,
        host,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name": "Synthetic Activity inbox"}),
    );
    assert_eq!(response.status, 201, "{}", response.body);
    let workspace = &response.body["workspace"];
    let workspace_id = workspace["id"].as_str().unwrap().to_owned();
    let metadata = ctx.metadata_root(workspace).unwrap().join(".creator");
    (workspace_id, metadata)
}

fn get_activity_inbox(ctx: &ProjectsContext, host: &Host, query: &[(&str, &str)]) -> Value {
    let response = call(
        ctx,
        host,
        "GET",
        "/api/codevalanche/activity-inbox",
        query,
        Value::Null,
    );
    assert_eq!(response.status, 200, "{}", response.body);
    response.body
}

#[test]
fn activity_inbox_reaches_older_waiting_questions_and_measures_route_cost() {
    const QUESTION_ID: &str = "older-question";
    const CREATED: &str = "2026-10-28T08:00:00.000Z";
    const RECENT: &str = "2026-10-28T09:00:00.000Z";
    let mut observed = Vec::new();
    for (count, dense) in [(81, false), (512, false), (512, true)] {
        let (_fixture, ctx) = setup();
        let host = Host { deny: false };
        let (id, metadata) = activity_inbox_workspace(&ctx, &host);
        let mut conversations: Vec<Value> = (0..count - 1)
            .map(|index| {
                let name = format!("recent-{index:04}");
                json!({
                    "id": name, "workspaceId": id, "title": name,
                    "createdAt": RECENT, "updatedAt": RECENT, "readAt": RECENT,
                    "lastRunId": if dense && index != 0 { format!("paused-{name}") } else { name.clone() },
                    "lastActivityId": name, "lastActivityOrder": format!("{RECENT}|1|{name}")
                })
            })
            .collect();
        conversations.push(json!({
            "id": QUESTION_ID, "workspaceId": id, "title": "Older open question",
            "createdAt": CREATED, "updatedAt": CREATED, "lastRunId": "paused-older"
        }));
        codevalanche_projects::fs::write_json(
            &metadata.join("conversations.json"),
            &json!({"workspaceId": id, "conversations": conversations}),
        )
        .unwrap();
        let mut paused = vec![json!({
                "id": "paused-older", "workspaceId": id, "createdAt": CREATED,
                "request": {"workspaceId": id}, "originalInput": {"conversationId": QUESTION_ID}
        })];
        if dense {
            paused.extend(conversations[1..count - 1].iter().map(|conversation| {
                json!({
                    "id": conversation["lastRunId"], "workspaceId": id, "createdAt": CREATED,
                    "request": {"workspaceId": id},
                    "originalInput": {"conversationId": conversation["id"]}
                })
            }));
        }
        codevalanche_projects::fs::write_json(
            &metadata.join("paused-agent-runs.json"),
            &json!({"workspaceId": id, "pausedRuns": paused}),
        )
        .unwrap();

        let implicit = [
            ("currentWorkspaceId", id.as_str()),
            ("currentConversationId", "recent-0000"),
            ("limit", "1"),
        ];
        let other = [implicit[0], implicit[1], implicit[2], ("scope", "other-conversations")];
        let measure = |query: &[(&str, &str)]| {
            let mut timings = Vec::new();
            let mut report = Value::Null;
            for attempt in 0..23 {
                let start = std::time::Instant::now();
                report = get_activity_inbox(&ctx, &host, query);
                if attempt >= 2 {
                    timings.push(start.elapsed().as_secs_f64() * 1000.0);
                }
            }
            timings.sort_by(f64::total_cmp);
            (timings[timings.len() / 2], report)
        };
        let (implicit_ms, selected) = measure(&implicit);
        let (other_ms, others) = measure(&other);
        eprintln!(
            "activity-inbox count={count} dense={dense} samples=21 limit=1 implicit_median_ms={implicit_ms:.3} other_median_ms={other_ms:.3}"
        );
        assert_eq!(selected["items"][0]["conversationId"], "recent-0000");
        assert_eq!(selected["items"][0]["status"], "done");
        let legacy_old = get_activity_inbox(
            &ctx,
            &host,
            &[implicit[0], ("currentConversationId", QUESTION_ID), implicit[2]],
        );
        assert_eq!(legacy_old["items"], json!([]), "selected scope retains its legacy input window");
        if dense {
            let at_cap = get_activity_inbox(
                &ctx, &host, &[other[0], other[1], ("limit", "50"), other[3]],
            );
            let cap_rows = at_cap["items"].as_array().unwrap();
            assert_eq!(cap_rows.len(), 50);
            assert_eq!(cap_rows[0]["conversationId"], QUESTION_ID);
            assert_eq!(cap_rows[49]["conversationId"], "recent-0049");
            assert!(cap_rows.iter().all(|row| row["waitingFor"] == "input"));
            assert_eq!(at_cap["truncated"], true);
            // Unique paused rows, each on an in-scope conversation. The selected
            // conversation has only its summary, and no other run sources are seeded.
            assert_eq!(paused.len(), count - 1);
            eprintln!(
                "activity-inbox dense candidates_implicit=1 candidates_other={} implicit_rows_limit_1={} other_rows_limit_1={} other_rows_limit_50={}",
                paused.len(), selected["items"].as_array().unwrap().len(),
                others["items"].as_array().unwrap().len(), cap_rows.len()
            );
        }
        observed.push((count, others));
    }
    for (count, report) in observed {
        let rows = report["items"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "requested limit on {count} conversations");
        assert_eq!(rows[0]["conversationId"], QUESTION_ID, "priority on {count} conversations");
        assert_eq!(rows[0]["waitingFor"], "input");
    }
}

#[test]
fn activity_inbox_projects_latest_failed_summary_alongside_older_terminal_history() {
    let (_fixture, ctx) = setup();
    let host = Host { deny: false };
    let (id, metadata) = activity_inbox_workspace(&ctx, &host);
    let newer = "2026-10-28T10:00:00.000Z";
    let older = "2026-10-28T09:00:00.000Z";
    codevalanche_projects::fs::write_json(
        &metadata.join("conversations.json"),
        &json!({"workspaceId": id, "conversations": [{
            "id": "task", "workspaceId": id, "title": "Task with terminal history",
            "createdAt": older, "updatedAt": newer, "lastActivityId": "activity-new",
            "lastActivityOrder": format!("{newer}|1|activity-new"), "lastRunId": "run-new",
            "lastRunFailed": true, "readAt": null
        }]}),
    )
    .unwrap();
    codevalanche_projects::fs::write_json(
        &metadata.join("agent-loops.json"),
        &json!({"workspaceId": id, "runs": [{
            "id": "run-old", "conversationId": "task", "status": "failed",
            "summary": "Older failure", "startedAt": older, "completedAt": older
        }]}),
    )
    .unwrap();

    let implicit = get_activity_inbox(
        &ctx, &host, &[("currentWorkspaceId", &id), ("currentConversationId", "task")],
    );
    assert_eq!(implicit["items"].as_array().unwrap().len(), 1);
    assert_eq!(implicit["items"][0]["runId"], "run-old");
    assert_eq!(implicit["items"][0]["unread"], false);

    let query = [
        ("currentWorkspaceId", id.as_str()),
        ("currentConversationId", "current"),
        ("scope", "other-conversations"),
        ("limit", "1"),
    ];
    let write_paused = |lifecycle: Value| {
        codevalanche_projects::fs::write_json(
            &metadata.join("paused-agent-runs.json"),
            &json!({"workspaceId": id, "pausedRuns": [{
                "id": "run-resume", "workspaceId": id, "createdAt": older,
                "request": {"workspaceId": id}, "originalInput": {"conversationId": "task"},
                "resumeLifecycle": lifecycle
            }]}),
        )
        .unwrap();
    };
    let assert_latest = |scenario| {
        let report = get_activity_inbox(&ctx, &host, &query);
        let rows = report["items"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        let latest = &rows[0];
        assert_eq!(latest["conversationId"], "task");
        assert_eq!(latest["runId"], "run-new", "{scenario}");
        assert_eq!(latest["status"], "error");
        assert_eq!(latest["unread"], true);
        assert_eq!(latest["occurredAt"], newer);
    };
    assert_latest("terminal history only");

    write_paused(json!({
        "state": "claimed", "attemptId": "resume:historic", "claimedAt": older,
        "leaseExpiresAt": "2026-10-28T09:00:30.000Z"
    }));
    let implicit_with_claim = get_activity_inbox(
        &ctx, &host, &[("currentWorkspaceId", &id), ("currentConversationId", "task"), ("limit", "1")],
    );
    assert_eq!(implicit_with_claim["items"][0]["runId"], "run-resume");
    assert_eq!(implicit_with_claim["items"][0]["title"], "Task is resuming");
    assert!(implicit_with_claim["items"][0].get("waitingFor").is_none());
    assert_latest("terminal history and an older claimed resume");

    write_paused(Value::Null);
    let waiting = get_activity_inbox(&ctx, &host, &query);
    assert_eq!(waiting["items"].as_array().unwrap().len(), 1);
    assert_eq!(waiting["items"][0]["runId"], "run-resume");
    assert_eq!(waiting["items"][0]["waitingFor"], "input");
}

#[test]
fn final_review_notification_root_grants_precede_every_source() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    let mut made = vec![];
    for name in ["public notification", "secret notification"] {
        let root = c.home_dir.join(name);
        std::fs::create_dir_all(&root).unwrap();
        let response = call(
            &c,
            &h,
            "POST",
            "/api/codevalanche/workspaces",
            &[],
            json!({"name":name,"rootDir":root}),
        );
        assert_eq!(response.status, 201);
        let m = response.body["workspace"].clone();
        let id = m["id"].as_str().unwrap();
        codevalanche_projects::fs::write_json(&c.metadata_root(&m).unwrap().join(".creator/conversations.json"),
            &json!({"workspaceId":id,"conversations":[{"id":"conversation1","workspaceId":id,"title":name,"createdAt":c.now,"updatedAt":c.now,"lastRunId":"run1","lastActivityId":"event1","lastActivityOrder":"2026|1|event1"}]})).unwrap();
        made.push(m);
    }
    let id = made[1]["id"].as_str().unwrap();
    ROOT_DENIAL
        .with(|v| *v.borrow_mut() = Some(PathBuf::from(made[1]["rootDir"].as_str().unwrap())));
    NOTIFICATION_READS.with(|v| v.borrow_mut().clear());
    ROOT_CHECKS.with(|v| v.borrow_mut().clear());
    let denied = call(
        &c,
        &h,
        "GET",
        "/api/codevalanche/activity-inbox",
        &[
            ("currentWorkspaceId", id),
            ("currentConversationId", "conversation1"),
        ],
        Value::Null,
    );
    assert_eq!(denied.status, 500, "{}", denied.body);
    assert_eq!(
        denied.body,
        json!({"ok":false,"error":"Failed to load Activity inbox."})
    );
    NOTIFICATION_READS.with(|v| assert!(v.borrow().is_empty(), "{:?}", v.borrow()));
    ROOT_CHECKS.with(|v| {
        assert!(v
            .borrow()
            .iter()
            .any(|(_, checked)| checked.as_deref() == Some(id)))
    });
    let unread = call(
        &c,
        &h,
        "GET",
        "/api/codevalanche/unread-notifications",
        &[],
        Value::Null,
    );
    assert_eq!(unread.status, 200, "{}", unread.body);
    assert_eq!(unread.body["unreadCount"], 1);
    assert_eq!(unread.body["items"][0]["workspaceId"], made[0]["id"]);
    assert!(!unread.body.to_string().contains("secret notification"));
    NOTIFICATION_READS.with(|v| assert!(v.borrow().iter().all(|s| !s.ends_with(id))));
    ROOT_DENIAL.with(|v| *v.borrow_mut() = None);
    let allowed = call(
        &c,
        &h,
        "GET",
        "/api/codevalanche/activity-inbox",
        &[
            ("currentWorkspaceId", id),
            ("currentConversationId", "conversation1"),
        ],
        Value::Null,
    );
    assert_eq!(allowed.status, 200, "{}", allowed.body);
    assert_eq!(
        allowed.body["items"][0]["conversationTitle"],
        "secret notification"
    );
    NOTIFICATION_READS.with(|v| {
        for source in ["conversations", "paused", "terminal"] {
            assert!(v.borrow().contains(&format!("{source}:{id}")));
        }
    });
}
fn disk_bytes(root: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
    fn visit(base: &Path, dir: &Path, out: &mut std::collections::BTreeMap<PathBuf, Vec<u8>>) {
        if !dir.exists() {
            return;
        }
        for entry in std::fs::read_dir(dir).unwrap() {
            let p = entry.unwrap().path();
            if p.is_dir() {
                visit(base, &p, out);
            } else {
                out.insert(
                    p.strip_prefix(base).unwrap().to_path_buf(),
                    std::fs::read(&p).unwrap(),
                );
            }
        }
    }
    let mut out = std::collections::BTreeMap::new();
    visit(root, root, &mut out);
    out
}
#[test]
fn final_review_existing_start_requires_live_workspace_authority_before_any_side_effect() {
    for pending in [false, true] {
        for revoke_at_root in [false, true] {
            let (dir, c) = setup();
            let h = Host { deny: false };
            let root = c.home_dir.join("existing");
            std::fs::create_dir_all(&root).unwrap();
            let made = call(
                &c,
                &h,
                "POST",
                "/api/codevalanche/workspaces",
                &[],
                json!({"name":"existing","rootDir":root,"startRequestId":"csr_review001"}),
            );
            assert_eq!(made.status, 201);
            let mut m = made.body["workspace"].clone();
            if pending {
                m["lifecycle"] = json!("creating");
            }
            codevalanche_projects::fs::write_json(
                &c.metadata_root(&m).unwrap().join(".creator/workspace.json"),
                &m,
            )
            .unwrap();
            let before = disk_bytes(dir.path());
            let mut actor = c.clone();
            actor.owner_id = "second-user-same-tenant".into();
            WORKSPACE_DENIED.with(|v| v.set(!revoke_at_root));
            REVOKE_AT_ROOT.with(|v| v.set(revoke_at_root));
            AUTHORIZED_MANIFESTS.with(|v| v.borrow_mut().clear());
            NOTIFICATION_READS.with(|v| v.borrow_mut().clear());
            let denied = call(
                &actor,
                &h,
                "POST",
                "/api/codevalanche/workspaces",
                &[],
                json!({"name":"retry","startRequestId":"csr_review001","startScreenshot":{"fileName":"screen.png","mimeType":"image/png","contentBase64":"iVBORw0KGgoA"}}),
            );
            assert_eq!(
                denied.status, 403,
                "pending={pending}, revoke={revoke_at_root}: {}",
                denied.body
            );
            assert_eq!(
                denied.body,
                json!({"ok":false,"error":"Workspace access denied for current user."})
            );
            AUTHORIZED_MANIFESTS.with(|v| {
                assert!(!v.borrow().is_empty());
                assert!(v.borrow().iter().all(|seen| seen == &m));
            });
            assert_eq!(disk_bytes(dir.path()), before);
            NOTIFICATION_READS.with(|v| assert!(v.borrow().is_empty()));
            REVOKE_AT_ROOT.with(|v| v.set(false));
            let lookup = call(
                &actor,
                &h,
                "GET",
                "/api/codevalanche/workspaces",
                &[("startRequestId", "csr_review001")],
                Value::Null,
            );
            assert_eq!(lookup.status, 403, "{}", lookup.body);
            assert_eq!(disk_bytes(dir.path()), before);
            WORKSPACE_DENIED.with(|v| v.set(false));
        }
    }
}
#[test]
fn final_review_start_retry_status_is_out_of_band_and_serialized() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    let root = c.home_dir.join("retry");
    std::fs::create_dir_all(&root).unwrap();
    let body = json!({"name":"retry","rootDir":root,"startRequestId":"csr_review001"});
    let first = call(
        &c,
        &h,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        body.clone(),
    );
    let second = call(
        &c,
        &h,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        body.clone(),
    );
    assert_eq!([first.status, second.status], [201, 200]);
    assert_eq!(first.body, second.body);
    assert!(second.body.get("existing").is_none());
    let mut m = first.body["workspace"].clone();
    m["lifecycle"] = json!("creating");
    codevalanche_projects::fs::write_json(
        &c.metadata_root(&m).unwrap().join(".creator/workspace.json"),
        &m,
    )
    .unwrap();
    let resumed = call(&c, &h, "POST", "/api/codevalanche/workspaces", &[], body);
    assert_eq!(resumed.status, 201);
    assert_eq!(resumed.body["workspace"]["lifecycle"], "ready");
    assert!(resumed.body.get("existing").is_none());
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let threads = (0..2)
        .map(|_| {
            let c = c.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                call(
                    &c,
                    &Host { deny: false },
                    "POST",
                    "/api/codevalanche/workspaces",
                    &[],
                    json!({"name":"racing","startRequestId":"csr_concurrent001"}),
                )
            })
        })
        .collect::<Vec<_>>();
    let mut responses = threads
        .into_iter()
        .map(|t| t.join().unwrap())
        .collect::<Vec<_>>();
    responses.sort_by_key(|r| r.status);
    assert_eq!([responses[0].status, responses[1].status], [200, 201]);
    assert_eq!(responses[0].body, responses[1].body);
}
#[test]
fn authenticated_native_dispatch_runs_real_project_and_file_operations() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    let made = call(
        &c,
        &h,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"Native fixture","brief":"","fidelityMode":"exact"}),
    );
    assert_eq!(made.status, 201, "{}", made.body);
    let id = made.body["workspace"]["id"].as_str().unwrap();
    let base = format!("/api/codevalanche/workspaces/{id}");
    assert_eq!(call(&c, &h, "GET", &base, &[], Value::Null).status, 200);
    let wrote = call(
        &c,
        &h,
        "PUT",
        &format!("{base}/files"),
        &[],
        json!({"path":"hello.txt","content":"Hello\n","expectedPreviousContentSha256":"absent","requestId":"forged"}),
    );
    assert_eq!(wrote.status, 200, "{}", wrote.body);
    let read = call(
        &c,
        &h,
        "GET",
        &format!("{base}/files"),
        &[("path", "hello.txt")],
        Value::Null,
    );
    assert_eq!(
        read.body,
        json!({"ok":true,"path":"hello.txt","content":"Hello\n"})
    );
    let m = c.manifest(id).unwrap();
    let activity = codevalanche_projects::fs::read_json(
        &c.metadata_root(&m).unwrap().join(".creator/activity.json"),
    )
    .unwrap();
    assert_eq!(
        activity["entries"].as_array().unwrap().last().unwrap()["requestId"],
        "trusted-request"
    );
}
#[test]
fn notification_onboarding_and_recovery_adapters_call_their_real_native_owners() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    for path in [
        "/api/codevalanche/unread-notifications",
        "/api/codevalanche/activity-inbox",
        "/api/codevalanche-desktop/folders",
        "/api/codevalanche-desktop/onboarding",
        "/api/codevalanche-desktop/session-recovery",
    ] {
        let response = call(&c, &h, "GET", path, &[], Value::Null);
        assert_eq!(response.status, 200, "{path}: {}", response.body);
        assert_eq!(response.body["ok"], true, "{path}: {}", response.body);
    }
    let sample = call(
        &c,
        &h,
        "POST",
        "/api/codevalanche-desktop/onboarding",
        &[],
        json!({"action":"create_sample_project"}),
    );
    assert_eq!(sample.status, 200);
    assert!(sample.body["created"].as_bool().unwrap());
}
#[test]
fn native_authority_refusal_precedes_any_projects_file_creation() {
    let (_dir, c) = setup();
    let response = call(
        &c,
        &Host { deny: true },
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"should not exist"}),
    );
    assert_eq!(response.status, 403);
    assert!(!c.storage_root.exists());
    assert!(!c.profile_dir.exists());
}

#[test]
fn native_delete_can_remove_registry_metadata_after_an_adopted_code_root_disappeared() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    let external = c.home_dir.join("adopted");
    std::fs::create_dir_all(&external).unwrap();
    let made = call(
        &c,
        &h,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"Gone folder","rootDir":external}),
    );
    assert_eq!(made.status, 201, "{}", made.body);
    let id = made.body["workspace"]["id"].as_str().unwrap();
    std::fs::remove_dir_all(&external).unwrap();
    let deleted = call(
        &c,
        &h,
        "DELETE",
        &format!("/api/codevalanche/workspaces/{id}"),
        &[],
        Value::Null,
    );
    assert_eq!(deleted.status, 200, "{}", deleted.body);
    assert_eq!(deleted.body["result"]["ok"], true);
    assert!(!external.exists());
}

/// 28 Nov 2026: a deletion held the app 54 s and main.log named only the
/// total. Its answer now carries each step's time for the shell's slow line,
/// in fixed words: never the project's id, name or folder.
#[test]
fn a_project_deletion_answer_names_how_long_each_step_took() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    let made = call(&c, &h, "POST", "/api/codevalanche/workspaces", &[], json!({"name":"Timed delete"}));
    assert_eq!(made.status, 201, "{}", made.body);
    let id = made.body["workspace"]["id"].as_str().unwrap().to_owned();
    let deleted = call(&c, &h, "DELETE", &format!("/api/codevalanche/workspaces/{id}"), &[], Value::Null);
    assert_eq!(deleted.status, 200, "{}", deleted.body);
    let steps = deleted.headers.get(codevalanche_projects::answer_steps::STEPS_HEADER).expect("the step times");
    let names: Vec<&str> = steps.split(',').map(|step| step.split(':').next().unwrap()).collect();
    assert_eq!(names, [
        "registry_lock", "settle_runs", "files_lock", "read_project", "prepare_automations", "check_folders",
        "quiesce_project", "move_aside", "remove_files", "clean_profile", "retire_automations", "announce_deleted",
    ], "{steps}");
    assert!(steps.split(',').all(|step| step.split(':').nth(1).is_some_and(|ms| ms.parse::<u64>().is_ok())), "{steps}");
    assert!(!steps.contains(&id) && !steps.contains("Timed"), "{steps}");
    let listed = call(&c, &h, "GET", "/api/codevalanche/workspaces", &[], Value::Null);
    assert!(listed.headers.get(codevalanche_projects::answer_steps::STEPS_HEADER).is_none(), "a read that times nothing adds nothing");
}

#[test]
fn native_delete_reaches_durable_internal_recovery_without_a_live_manifest() {
    use sha2::{Digest, Sha256};
    let (_dir, c) = setup();
    let h = Host { deny: false };
    let made = call(
        &c,
        &h,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"Crash fixture"}),
    );
    assert_eq!(made.status, 201);
    let id = made.body["workspace"]["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    let raw = std::fs::read(root.join(".creator/workspace.json")).unwrap();
    let before = std::fs::read(root.join("README.md")).unwrap();
    let stage = root.join(".creator.deleting-deadbeef");
    let intent = json!({"v":1,"tenantId":c.tenant_id,"workspaceId":id,"kind":"in_app_data","createdAt":c.now,"requestedBy":c.owner_id,"registryDir":root,"metadataDir":root.join(".creator"),"stagedPath":stage,"codeFolders":[root],"manifestSha256":format!("{:x}",Sha256::digest(raw)),"name":"Crash fixture","resource":{"tenantId":c.tenant_id,"ownerId":c.owner_id,"id":id,"projectContextId":null}});
    std::fs::write(
        root.join("registry-deletion-intent.json"),
        serde_json::to_vec(&intent).unwrap(),
    )
    .unwrap();
    std::fs::rename(root.join(".creator"), &stage).unwrap();
    let deleted = call(
        &c,
        &h,
        "DELETE",
        &format!("/api/codevalanche/workspaces/{id}"),
        &[],
        Value::Null,
    );
    assert_eq!(deleted.status, 200, "{}", deleted.body);
    assert!(!stage.exists());
    assert_eq!(std::fs::read(root.join("README.md")).unwrap(), before);
}

#[test]
fn implicit_head_and_options_preserve_next_route_behavior() {
    let (_dir, c) = setup();
    let head = call(
        &c,
        &Host { deny: false },
        "HEAD",
        "/api/codevalanche/unread-notifications",
        &[],
        Value::Null,
    );
    assert_eq!(head.status, 200, "{}", head.body);
    let options = call(
        &c,
        &Host { deny: true },
        "OPTIONS",
        "/api/codevalanche/workspaces/fixture/files",
        &[],
        Value::Null,
    );
    assert_eq!(options.status, 204);
    assert_eq!(
        options.headers.get("allow").map(String::as_str),
        Some("GET, HEAD, OPTIONS, POST, PUT")
    );
    let refused = call(
        &c,
        &Host { deny: false },
        "DELETE",
        "/api/codevalanche/workspaces/fixture/files",
        &[],
        Value::Null,
    );
    assert_eq!(refused.status, 405);
    assert!(refused.body.is_null());
}
fn oracle() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/git/fn1-adapter-oracle.json"
    ))
    .unwrap()
}
fn matches_node(response: NativeResponse, name: &str) {
    let expected = &oracle()[name];
    assert_eq!(
        response.status,
        expected["status"].as_u64().unwrap() as u16,
        "{name}: {}",
        response.body
    );
    assert_eq!(response.body, expected["body"], "{name}");
    assert_eq!(
        response.headers.get("cache-control").map(String::as_str),
        expected["cacheControl"].as_str(),
        "{name}"
    );
}
fn project(c: &ProjectsContext) -> String {
    let made = call(
        c,
        &Host { deny: false },
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"adapter fixture"}),
    );
    assert_eq!(made.status, 201, "{}", made.body);
    format!(
        "/api/codevalanche/workspaces/{}",
        made.body["workspace"]["id"].as_str().unwrap()
    )
}

#[test]
fn studio_ui_headers_preserve_node_cache_policy() {
    let (_d, c) = setup();
    let base = project(&c);
    let expected = oracle();
    let response = call(
        &c,
        &Host { deny: false },
        "GET",
        &format!("{base}/studio-ui-state"),
        &[],
        Value::Null,
    );
    assert_eq!(response.status, 200);
    assert_eq!(
        response.headers.get("cache-control").map(String::as_str),
        expected["studio-get"]["cacheControl"].as_str()
    );
    let head = call(
        &c,
        &Host { deny: false },
        "HEAD",
        &format!("{base}/studio-ui-state"),
        &[],
        Value::Null,
    );
    assert!(head.suppress_body);
    assert_eq!(
        head.headers.get("cache-control").map(String::as_str),
        Some("no-store, max-age=0")
    );
    matches_node(
        call(
            &c,
            &Host { deny: false },
            "PATCH",
            &format!("{base}/studio-ui-state"),
            &[],
            json!({}),
        ),
        "studio-patch-invalid",
    );
}

#[test]
fn collection_filters_denied_roots_and_checks_start_attempt_before_publication() {
    let (_d, c) = setup();
    let host = Host { deny: false };
    let public = c.home_dir.join("public");
    let private = c.home_dir.join("private");
    std::fs::create_dir_all(&public).unwrap();
    std::fs::create_dir_all(&private).unwrap();
    let allowed = call(
        &c,
        &host,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"public project","rootDir":public}),
    );
    assert_eq!(allowed.status, 201, "{}", allowed.body);
    let denied = call(
        &c,
        &host,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"secret project","rootDir":private,"startRequestId":"csr_attemptprivate"}),
    );
    assert_eq!(denied.status, 201, "{}", denied.body);
    let denied_id = denied.body["workspace"]["id"].as_str().unwrap();
    ROOT_DENIAL.with(|d| *d.borrow_mut() = Some(private.clone()));
    ROOT_CHECKS.with(|d| d.borrow_mut().clear());
    let listed = call(
        &c,
        &host,
        "GET",
        "/api/codevalanche/workspaces",
        &[],
        Value::Null,
    );
    assert_eq!(listed.status, 200);
    let entries = listed.body["workspaces"].as_array().unwrap();
    assert_eq!(entries.len(), 1, "{}", listed.body);
    assert_eq!(entries[0]["id"], allowed.body["workspace"]["id"]);
    assert!(!listed.body.to_string().contains("secret project"));
    assert!(!listed.body.to_string().contains("private"));
    ROOT_CHECKS.with(|checks| {
        assert!(checks
            .borrow()
            .iter()
            .any(|(_, id)| id.as_deref() == Some(denied_id)))
    });
    let lookup = call(
        &c,
        &host,
        "GET",
        "/api/codevalanche/workspaces",
        &[("startRequestId", "csr_attemptprivate")],
        Value::Null,
    );
    assert_eq!(lookup.status, 403, "{}", lookup.body);
    assert!(lookup.body.get("workspace").is_none());
    let mut manifest = c.manifest(denied_id).unwrap();
    manifest["lifecycle"] = json!("creating");
    codevalanche_projects::fs::write_json(
        &c.metadata_root(&manifest)
            .unwrap()
            .join(".creator/workspace.json"),
        &manifest,
    )
    .unwrap();
    let pending = call(
        &c,
        &host,
        "GET",
        "/api/codevalanche/workspaces",
        &[("startRequestId", "csr_attemptprivate")],
        Value::Null,
    );
    assert_eq!(pending.status, 403, "{}", pending.body);
    let retried = call(
        &c,
        &host,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"no new grant","startRequestId":"csr_attemptprivate"}),
    );
    assert_eq!(retried.status, 403, "{}", retried.body);
    assert_eq!(c.manifest(denied_id).unwrap()["lifecycle"], "creating");
    ROOT_DENIAL.with(|d| *d.borrow_mut() = None);
}

#[test]
fn recovery_continue_execution_error_keeps_original_public_409() {
    let (_d, c) = setup();
    RECOVERY_FIXTURE.with(|f| *f.borrow_mut() = Some(json!({})));
    codevalanche_projects::recovery::save_snapshot(
        &c,
        &json!({"schemaVersion":1,"revision":1,"savedAt":c.now,"writerId":"adapter_window","tenantId":c.tenant_id,"project":null,"conversationId":null,"draft":null,"run":{"runId":"run","workspaceRoot":c.home_dir,"observedStatus":"interrupted"}}),
    );
    matches_node(
        call(
            &c,
            &Host { deny: false },
            "POST",
            "/api/codevalanche-desktop/session-recovery/continue",
            &[],
            json!({"resumeToken":"fixture"}),
        ),
        "continue-execution-refusal",
    );
    RECOVERY_FIXTURE.with(|f| *f.borrow_mut() = None);
}

/// Speed audit item 6 (2026-11-08): `?scope=selection` is the Studio boot's
/// read (saved project only); without it the recovery card gets the full plan.
#[test]
fn session_recovery_answers_the_boot_selection_only_when_asked_for_it() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    let path = "/api/codevalanche-desktop/session-recovery";
    let selection = call(&c, &h, "GET", path, &[("scope", "selection")], Value::Null);
    assert_eq!(selection.status, 200, "{}", selection.body);
    assert_eq!(selection.body["ok"], true);
    assert_eq!(selection.body["scope"], "selection");
    assert!(selection.body["plan"]["run"].is_null());
    let full = call(&c, &h, "GET", path, &[], Value::Null);
    assert_eq!(full.status, 200, "{}", full.body);
    assert!(full.body["scope"].is_null());
    assert!(full.body["plan"]["run"].is_object(), "{}", full.body);
    let other = call(&c, &h, "GET", path, &[("scope", "everything")], Value::Null);
    assert!(
        other.body["plan"]["run"].is_object(),
        "an unknown scope is the full read"
    );
}

// Ș3 (28 Nov 2026): the shape of every screen read this crate answers, pinned
// in `contracts/workspace_route_shapes/projects.json`. A renamed, removed or
// retyped field turns this red, so the screen that reads it is looked at in
// the same change. Regenerate after a deliberate change with
// `S3_ROUTE_SHAPES_OUT=<that file> cargo test -p codevalanche-projects --test http_flow screen_reads`.
fn route_shape(value: &Value) -> Value {
    match value {
        Value::Null => json!("null"),
        Value::Bool(_) => json!("boolean"),
        Value::Number(_) => json!("number"),
        Value::String(_) => json!("string"),
        Value::Array(items) => {
            // Every element folds into one shape: the fields any element has.
            let mut merged = serde_json::Map::new();
            let mut scalar: Option<Value> = None;
            for item in items {
                match route_shape(item) {
                    Value::Object(fields) => {
                        for (key, shape) in fields {
                            merged.entry(key).or_insert(shape);
                        }
                    }
                    other => scalar = Some(other),
                }
            }
            if merged.is_empty() {
                json!([scalar.unwrap_or(json!("empty"))])
            } else {
                json!([Value::Object(merged)])
            }
        }
        Value::Object(fields) => {
            let mut keys: Vec<_> = fields.keys().cloned().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| {
                let shape = route_shape(&fields[&key]);
                (key, shape)
            }).collect())
        }
    }
}

#[test]
fn screen_reads_keep_their_response_shape() {
    let (_dir, ctx) = setup();
    let host = Host { deny: false };
    let created = call(&ctx, &host, "POST", "/api/codevalanche/workspaces", &[], json!({"name": "Shape contract"}));
    assert_eq!(created.status, 201, "{}", created.body);
    let id = created.body["workspace"]["id"].as_str().unwrap().to_owned();
    let root = PathBuf::from(created.body["workspace"]["rootDir"].as_str().unwrap());
    std::fs::write(root.join("README.md"), "# Shape contract
").unwrap();
    let workspace = |tail: &str| format!("/api/codevalanche/workspaces/{id}{tail}");
    let reads: Vec<(&str, String, Vec<(&str, &str)>)> = vec![
        ("/api/codevalanche-desktop/folders", "/api/codevalanche-desktop/folders".into(), vec![]),
        ("/api/codevalanche-desktop/onboarding", "/api/codevalanche-desktop/onboarding".into(), vec![]),
        ("/api/codevalanche/unread-notifications", "/api/codevalanche/unread-notifications".into(), vec![]),
        ("/api/codevalanche/workspaces", "/api/codevalanche/workspaces".into(), vec![]),
        ("/api/codevalanche/workspaces/:param", workspace(""), vec![]),
        ("/api/codevalanche/workspaces/:param/files", workspace("/files"), vec![]),
        ("/api/codevalanche/workspaces/:param/files/status", workspace("/files/status"), vec![("path", "README.md")]),
        ("/api/codevalanche/workspaces/:param/snapshots", workspace("/snapshots"), vec![]),
        ("/api/codevalanche/workspaces/:param/studio-files", workspace("/studio-files"), vec![]),
        ("/api/codevalanche/workspaces/:param/studio-panels", workspace("/studio-panels"), vec![]),
        ("/api/codevalanche/workspaces/:param/studio-ui-state", workspace("/studio-ui-state"), vec![]),
    ];
    let mut document = serde_json::Map::new();
    for (route, path, query) in reads {
        let response = call(&ctx, &host, "GET", &path, &query, Value::Null);
        assert!((200..300).contains(&response.status), "GET {route} answered {}: {}", response.status, response.body);
        document.insert(format!("GET {route}"), json!({"status": response.status, "body": route_shape(&response.body)}));
    }
    let mut keys: Vec<_> = document.keys().cloned().collect();
    keys.sort();
    let sorted = Value::Object(keys.into_iter().map(|key| { let value = document[&key].clone(); (key, value) }).collect());
    let encoded = format!("{}\n", serde_json::to_string_pretty(&sorted).unwrap());
    if let Ok(out) = std::env::var("S3_ROUTE_SHAPES_OUT") {
        std::fs::write(out, encoded).unwrap();
        return;
    }
    let committed = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../contracts/workspace_route_shapes/projects.json"),
    )
    .expect("missing contracts/workspace_route_shapes/projects.json")
    .replace("\r\n", "\n");
    assert_eq!(encoded, committed, "a screen read changed shape: look at the screens that read it, then regenerate (see the comment above)");
}

/// Bug 10 (Maintainer, 5 Dec 2026, 1.1.78.2): "Delete project takes forever" (11-25 s in main.log).
/// A project with many conversations, owners that take their time: Remove project answers
/// before the deletion runs, the project is out of every list from that answer on, and the
/// deletion itself is finished after (or after a restart, from what is left on disk).
#[test]
fn remove_project_answers_at_once_and_its_deletion_finishes_after() {
    const CONVERSATIONS: usize = 1500;
    let (_dir, c) = setup();
    let h = Host { deny: false };
    SLOW_OWNER.with(|slow| slow.set(true));
    let heavy = |name: &str| {
        let made = call(&c, &h, "POST", "/api/codevalanche/workspaces", &[], json!({"name":name}));
        assert_eq!(made.status, 201, "{}", made.body);
        let id = made.body["workspace"]["id"].as_str().unwrap().to_owned();
        let creator = c.workspace_dir(&id).unwrap().join(".creator");
        let rows: Vec<Value> = (0..CONVERSATIONS).map(|i| json!({"id":format!("c{i}"),"title":format!("Chat {i}")})).collect();
        std::fs::write(creator.join("conversations.json"), json!({"conversations":rows}).to_string()).unwrap();
        std::fs::create_dir_all(creator.join("history")).unwrap();
        for i in 0..CONVERSATIONS {
            std::fs::write(creator.join("history").join(format!("c{i}.json")), "{\"messages\":[]}").unwrap();
        }
        id
    };
    let listed = |c: &ProjectsContext| -> Vec<String> {
        let list = call(c, &h, "GET", "/api/codevalanche/workspaces", &[], Value::Null);
        list.body["workspaces"].as_array().unwrap().iter().map(|w| w["id"].as_str().unwrap().to_owned()).collect()
    };

    // Before (the deletion inside the answer, as every host did until now).
    let inline = heavy("Answered after");
    let started = std::time::Instant::now();
    let deleted = call(&c, &h, "DELETE", &format!("/api/codevalanche/workspaces/{inline}"), &[], Value::Null);
    let inline_ms = started.elapsed().as_millis();
    assert_eq!(deleted.status, 200, "{}", deleted.body);
    assert!(inline_ms >= SLOW_OWNER_MS as u128, "the control waits for the owners: {inline_ms} ms");

    // After: the host deletes on its own thread.
    DELETE_LATER.with(|later| later.set(true));
    let id = heavy("Answered at once");
    let started = std::time::Instant::now();
    let answered = call(&c, &h, "DELETE", &format!("/api/codevalanche/workspaces/{id}"), &[], Value::Null);
    let answer_ms = started.elapsed().as_millis();
    eprintln!("bug10: {CONVERSATIONS} conversations, deletion in the answer {inline_ms} ms, answer before the deletion {answer_ms} ms");
    assert_eq!(answered.status, 200, "{}", answered.body);
    assert_eq!(answered.body["result"]["pending"], true, "{}", answered.body);
    assert!(answer_ms < 500, "Remove project must answer at once, not after the deletion: {answer_ms} ms");
    assert_eq!(LATER.with(|later| later.borrow().clone()), vec![id.clone()], "the host was given the deletion");
    assert!(!listed(&c).contains(&id), "out of the list from the answer on");
    let repeat = call(&c, &h, "DELETE", &format!("/api/codevalanche/workspaces/{id}"), &[], Value::Null);
    assert_eq!(repeat.status, 200, "asking twice is not an error: {}", repeat.body);

    // A restart before the host's thread ran: the next list read names it again.
    LATER.with(|later| later.borrow_mut().clear());
    let _ = listed(&c);
    assert_eq!(LATER.with(|later| later.borrow().clone()), vec![id.clone()], "resumed after a restart");
    let creator = c.workspace_dir(&id).unwrap().join(".creator");
    assert!(creator.join("history").is_dir(), "nothing deleted yet");
    let done = codevalanche_projects::registry::delete_removed_with_services(&c, &id, h.automations(), h.lifecycle()).unwrap();
    assert_eq!(done["result"]["ok"], true, "{done}");
    assert!(!creator.exists(), "its conversations and data are gone");
    assert!(codevalanche_projects::registry::requested_deletions(&c).is_empty(), "nothing left to resume");
    assert!(!listed(&c).contains(&id), "and it never comes back");
    SLOW_OWNER.with(|slow| slow.set(false));
    DELETE_LATER.with(|later| later.set(false));
}

/// Bug 10, the Coordinator's decision (5 Dec 2026): Remove project answers at once, so a
/// conversation still running in the project does not refuse it there. The deletion that runs
/// after stops that project's runs (as Close project does) instead of waiting for them forever.
/// A host that still deletes inside the answer keeps refusing, as before.
#[test]
fn a_requested_deletion_stops_the_projects_runs_instead_of_waiting_for_them() {
    let (_dir, c) = setup();
    let h = Host { deny: false };
    RUNNING_OWNER.with(|running| running.set(true));
    RUN_STOPPED.with(|stopped| stopped.set(false));
    let made = call(&c, &h, "POST", "/api/codevalanche/workspaces", &[], json!({"name":"Still running"}));
    assert_eq!(made.status, 201, "{}", made.body);
    let id = made.body["workspace"]["id"].as_str().unwrap().to_owned();
    let path = format!("/api/codevalanche/workspaces/{id}");

    let refused = dispatch(&c, &ProjectsRequest { method: "DELETE".into(), path: path.clone(), headers: Default::default(), query: Default::default(), body: Value::Null }, &h);
    assert_eq!(refused.map(|r| r.status), Some(409), "deleting inside the answer still refuses a running project");
    assert!(!RUN_STOPPED.with(std::cell::Cell::get), "and stops nothing");

    DELETE_LATER.with(|later| later.set(true));
    let answered = call(&c, &h, "DELETE", &path, &[], Value::Null);
    assert_eq!(answered.status, 200, "{}", answered.body);
    let done = codevalanche_projects::registry::delete_removed_with_services(&c, &id, h.automations(), h.lifecycle());
    assert!(done.is_ok(), "the deletion after the answer stops the runs and finishes: {done:?}");
    assert!(RUN_STOPPED.with(std::cell::Cell::get));
    assert!(!c.workspace_dir(&id).unwrap().join(".creator").exists());
    RUNNING_OWNER.with(|running| running.set(false));
    DELETE_LATER.with(|later| later.set(false));
    LATER.with(|later| later.borrow_mut().clear());
}
