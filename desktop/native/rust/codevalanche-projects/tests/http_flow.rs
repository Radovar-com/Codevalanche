use codevalanche_projects::{
    http::*, recovery::RecoveryHost, ProjectsContext, ProjectsError, ProjectsResult,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
#[path = "support/project_git_isolation.rs"]
mod project_git_isolation;

include!("support/projects_host.rs");
fn setup() -> (tempfile::TempDir, ProjectsContext) {
    let parent =
        Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools").join("test-profiles");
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
            json!({"resumeToken":"fixture","runId":"run"}),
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

/// The answers the window reads, whole: `tests/chat/ui1145-new-project-arrival-mounted.test.mts` shows them to the real loader.
#[test]
fn a_project_whose_folder_was_moved_or_replaced_says_so_when_it_is_opened() {
    let expected: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/project-folder-refusals.json"
    ))
    .unwrap();
    let (dir, c) = setup();
    let h = Host { deny: false };
    let folder = dir.path().join("site");
    std::fs::create_dir(&folder).unwrap();
    let made = call(
        &c,
        &h,
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"Site","fidelityMode":"close","rootDir":folder}),
    );
    assert_eq!(made.status, 201, "{}", made.body);
    let path = format!(
        "/api/codevalanche/workspaces/{}",
        made.body["workspace"]["id"].as_str().unwrap()
    );
    assert_eq!(call(&c, &h, "GET", &path, &[], Value::Null).status, 200);
    let moved = dir.path().join("moved");
    std::fs::rename(&folder, &moved).unwrap();
    let gone = call(&c, &h, "GET", &path, &[], Value::Null);
    assert_eq!(json!({"status":gone.status,"body":gone.body}), expected["folder_unavailable"]);
    std::fs::create_dir(&folder).unwrap();
    let other = call(&c, &h, "GET", &path, &[], Value::Null);
    assert_eq!(json!({"status":other.status,"body":other.body}), expected["folder_replaced"]);
}

/// Audit 2 of 23 Dec 2026, items 1 and 2: an agent's copy and the project
/// folder hold a file of the same name. Every Files answer says which of the
/// two it read, and text shown from the copy never reaches the project folder,
/// not even after the copy is removed.
#[test]
fn files_answers_name_the_agent_copy_and_its_text_never_reaches_the_project() {
    let (_dir, ctx) = setup();
    let host = Host { deny: false };
    let (id, _) = activity_inbox_workspace(&ctx, &host);
    let manifest = ctx.manifest(&id).unwrap();
    let root = ctx.root(&manifest).unwrap();
    std::fs::write(root.join("demo.txt"), "same\n").unwrap();
    let git = |args: &[&str]| codevalanche_projects::git::run(&root, args).unwrap();
    git(&["init", "--initial-branch", "main"]);
    git(&["config", "user.name", "Fixture"]);
    git(&["config", "user.email", "fixture@example.test"]);
    git(&["add", "demo.txt"]);
    git(&["commit", "-m", "fixture"]);
    codevalanche_projects::git::handle_owned_worktree_in(&ctx, &manifest, &root, "agent",
        &json!({"action":"worktree-create","branch":"projects/agent","createBranch":true,"startPoint":"HEAD"})).unwrap();
    let copy = codevalanche_projects::git::owned_worktree_path(&ctx, &manifest, "agent");
    std::fs::write(copy.join("demo.txt"), "agent\n").unwrap();

    let files = format!("/api/codevalanche/workspaces/{id}/files");
    let status = format!("{files}/status");
    let studio = format!("/api/codevalanche/workspaces/{id}/studio-files");
    let get = |path: &str, conversation: &str| {
        let answer = call(&ctx, &host, "GET", path, &[("path", "demo.txt"), ("agentConversationId", conversation)], Value::Null);
        assert_eq!(answer.status, 200, "{}", answer.body);
        answer.body
    };
    for (conversation, named, text) in [("agent", json!("agent"), "agent\n"), ("ordinary", Value::Null, "same\n")] {
        let read = get(&files, conversation);
        assert_eq!((&read["agentCopy"], &read["content"]), (&named, &json!(text)));
        let read = get(&studio, conversation);
        assert_eq!((&read["details"]["agentCopy"], &read["details"]["selectedFileContent"]), (&named, &json!(text)));
        assert_eq!(get(&status, conversation)["agentCopy"], named);
    }
    assert_ne!(get(&status, "agent")["probe"]["sha256"], get(&status, "ordinary")["probe"]["sha256"]);
    std::fs::remove_file(copy.join("demo.txt")).unwrap();
    assert_eq!(get(&status, "agent")["probe"]["state"], "absent");
    assert_eq!(get(&status, "ordinary")["probe"]["state"], "present");

    let hash = get(&status, "ordinary")["probe"]["sha256"].clone();
    let save = |query: &[(&str, &str)], content: &str| {
        call(&ctx, &host, "PUT", &files, query, json!({"path":"demo.txt","content":content,"expectedPreviousContentSha256":hash}))
    };
    let refused = save(&[("agentConversationId", "agent"), ("agentCopyShown", "1")], "draft\n");
    assert_eq!((refused.status, &refused.body["error"]), (409, &json!("Files in the agent's copy are read-only here.")));
    std::fs::remove_dir_all(&copy).unwrap();
    assert_eq!(get(&status, "agent")["agentCopy"], Value::Null, "the copy is gone: the project folder answers");
    let refused = save(&[("agentConversationId", "agent"), ("agentCopyShown", "1")], "draft\n");
    assert_eq!((refused.status, &refused.body["error"]), (409, &json!("Files in the agent's copy are read-only here.")));
    assert_eq!(std::fs::read_to_string(root.join("demo.txt")).unwrap(), "same\n");
    let saved = save(&[("agentConversationId", "ordinary")], "by the owner\n");
    assert_eq!(saved.status, 200, "{}", saved.body);
    assert_eq!(std::fs::read_to_string(root.join("demo.txt")).unwrap(), "by the owner\n");
}

/// 23 Dec 2026, on Windows: with the app closed, a project's folder was renamed. The project left the
/// list without a word, and choosing the folder at its new place made a second, empty project.
#[test]
fn a_project_whose_folder_was_renamed_stays_listed_and_is_found_again_at_its_new_place() {
    let (dir, c) = setup();
    let h = Host { deny: false };
    let collection = "/api/codevalanche/workspaces";
    let folder = dir.path().join("site");
    std::fs::create_dir(&folder).unwrap();
    let git = |root: &Path, args: &[&str]| codevalanche_projects::git::run(root, args);
    git(&folder, &["init", "--initial-branch", "main"]).unwrap();
    git(&folder, &["config", "user.name", "Fixture"]).unwrap();
    git(&folder, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(folder.join("a.txt"), "a\n").unwrap();
    git(&folder, &["add", "a.txt"]).unwrap();
    git(&folder, &["commit", "-m", "fixture"]).unwrap();
    let post = |extra: Value| {
        let mut body = json!({"name":"Site","fidelityMode":"close","primarySource":"src_prompt","brief":""});
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        call(&c, &h, "POST", collection, &[], body)
    };
    let made = post(json!({"rootDir":folder,"startRequestId":"csr_11111111-first"}));
    assert_eq!(made.status, 201, "{}", made.body);
    let id = made.body["workspace"]["id"].as_str().unwrap().to_owned();
    let manifest = c.manifest(&id).unwrap();
    codevalanche_projects::git::handle_owned_worktree_in(&c, &manifest, &folder, "agent",
        &json!({"action":"worktree-create","branch":"projects/agent","createBranch":true,"startPoint":"HEAD"})).unwrap();
    let copy = codevalanche_projects::git::owned_worktree_path(&c, &manifest, "agent");
    let count = || std::fs::read_dir(c.workspace_dir(&id).unwrap().parent().unwrap()).unwrap().count();
    let projects = count();

    let moved = dir.path().join("renamed");
    std::fs::rename(&folder, &moved).unwrap();
    let listed = call(&c, &h, "GET", collection, &[], Value::Null).body;
    assert_eq!(listed["workspaces"], json!([]), "nothing that works in a project's folder is given one that is not there");
    let gone = &listed["unavailableWorkspaces"][0];
    assert_eq!((&gone["id"], &gone["name"], &gone["rootDir"], &gone["folderProblem"]),
        (&json!(id), &json!("Site"), &json!(folder), &json!("folder_unavailable")), "{listed}");

    // A folder of the same name with other files in it is not this project.
    let other = dir.path().join("elsewhere/site");
    std::fs::create_dir_all(&other).unwrap();
    let refused = post(json!({"rootDir":other,"restoreWorkspaceId":id}));
    assert_eq!((refused.status, &refused.body["code"]), (409, &json!("folder_replaced")), "{}", refused.body);
    assert_eq!(count(), projects, "a refused folder makes no project");

    // An empty project already made at the new place (what 1.1.90.5 did) does not stand in the way.
    let twin = post(json!({"rootDir":moved,"startRequestId":"csr_33333333-twin"}));
    assert_ne!(twin.body["workspace"]["id"], json!(id));
    let found = post(json!({"rootDir":moved,"restoreWorkspaceId":id}));
    assert_eq!(found.body["workspace"]["id"], json!(id), "{}", found.body);
    let twin = format!("{collection}/{}", twin.body["workspace"]["id"].as_str().unwrap());
    assert_eq!(call(&c, &h, "DELETE", &twin, &[], json!({})).status, 200);
    std::fs::rename(&moved, &folder).unwrap();
    std::fs::rename(&folder, &moved).unwrap();

    // The project's own card names the project; "Open folder" sends only the folder and a start id.
    for (at, extra) in [(&moved, json!({"restoreWorkspaceId":id})), (&folder, json!({"startRequestId":"csr_22222222-second","reopen":true}))] {
        if at == &folder {
            std::fs::rename(&moved, &folder).unwrap();
        }
        let mut body = json!({"rootDir":at});
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let found = post(body);
        assert_eq!((&found.body["workspace"]["id"], &found.body["existing"]), (&json!(id), &json!(true)), "{}", found.body);
        assert_eq!(count(), projects);
        let listed = call(&c, &h, "GET", collection, &[], Value::Null).body;
        assert_eq!((&listed["workspaces"][0]["id"], &listed["workspaces"][0]["rootDir"]), (&json!(id), &json!(at)));
        assert!(listed.get("unavailableWorkspaces").is_none(), "{listed}");
        assert_eq!(git(&copy, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap().trim(), "projects/agent", "the agent's copy belongs to the project again");
    }
}

/// A project made by copying another one's folder keeps Git's record of the first one's agent copies.
/// Finding the copied project at a new place must leave the first project's agents where they are.
#[test]
fn a_moved_copy_of_a_project_never_takes_the_agent_copies_of_the_first_one() {
    let (dir, c) = setup();
    let h = Host { deny: false };
    let git = |root: &Path, args: &[&str]| codevalanche_projects::git::run(root, args);
    let post = |extra: Value| {
        let mut body = json!({"name":"Site","fidelityMode":"close","primarySource":"src_prompt","brief":""});
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        call(&c, &h, "POST", "/api/codevalanche/workspaces", &[], body)
    };
    let agent = |id: &str, root: &Path, name: &str| {
        let manifest = c.manifest(id).unwrap();
        codevalanche_projects::git::handle_owned_worktree_in(&c, &manifest, root, name,
            &json!({"action":"worktree-create","branch":format!("projects/{name}"),"createBranch":true,"startPoint":"HEAD"})).unwrap();
        codevalanche_projects::git::owned_worktree_path(&c, &manifest, name)
    };
    let first = dir.path().join("first");
    std::fs::create_dir(&first).unwrap();
    git(&first, &["init", "--initial-branch", "main"]).unwrap();
    git(&first, &["config", "user.name", "Fixture"]).unwrap();
    git(&first, &["config", "user.email", "fixture@example.test"]).unwrap();
    std::fs::write(first.join("a.txt"), "a\n").unwrap();
    git(&first, &["add", "a.txt"]).unwrap();
    git(&first, &["commit", "-m", "fixture"]).unwrap();
    let made = post(json!({"rootDir":first,"startRequestId":"csr_11111111-first"}));
    let first_copy = agent(made.body["workspace"]["id"].as_str().unwrap(), &first, "one");
    let before = std::fs::read_to_string(first_copy.join(".git")).unwrap();

    fn copy_folder(from: &Path, to: &Path) {
        std::fs::create_dir(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap().flatten() {
            let target = to.join(entry.file_name());
            if entry.path().is_dir() { copy_folder(&entry.path(), &target) } else { std::fs::copy(entry.path(), target).unwrap(); }
        }
    }
    let second = dir.path().join("second");
    copy_folder(&first, &second);
    let made = post(json!({"rootDir":second,"startRequestId":"csr_22222222-second"}));
    let id = made.body["workspace"]["id"].as_str().unwrap().to_owned();
    agent(&id, &second, "two");
    let moved = dir.path().join("second-renamed");
    std::fs::rename(&second, &moved).unwrap();
    let found = post(json!({"rootDir":moved,"restoreWorkspaceId":id}));
    assert_eq!((found.status, &found.body["workspace"]["id"]), (200, &json!(id)), "{}", found.body);
    assert_eq!(std::fs::read_to_string(first_copy.join(".git")).unwrap(), before, "the first project's agent still works in its own project");
}

struct Linked { dir: tempfile::TempDir, c: ProjectsContext }
impl Linked {
    fn new() -> Self { let (dir, c) = setup(); Self { dir, c } }
    fn post(&self, extra: Value) -> codevalanche_projects::http::NativeResponse {
        let mut body = json!({"name":"Site","fidelityMode":"close","primarySource":"src_prompt","brief":""});
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        call(&self.c, &Host { deny: false }, "POST", "/api/codevalanche/workspaces", &[], body)
    }
    fn folder(&self, name: &str, text: &str) -> std::path::PathBuf {
        // Joined piece by piece: the app answers with the path as this system writes it.
        let folder = name.split('/').fold(self.dir.path().to_owned(), |path, piece| path.join(piece));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("a.txt"), text).unwrap();
        folder
    }
    fn project(&self, folder: &Path, start: &str) -> String {
        self.post(json!({"rootDir":folder,"startRequestId":format!("csr_{start}")})).body["workspace"]["id"].as_str().unwrap().to_owned()
    }
    fn listed(&self) -> Value { call(&self.c, &Host { deny: false }, "GET", "/api/codevalanche/workspaces", &[], Value::Null).body }
    /// The question asked for this folder: its token, after checking what the person is shown.
    fn asked(&self, id: &str, folder: &Path, body: Value) -> String {
        let mut request = json!({"rootDir":folder,"restoreWorkspaceId":id});
        request.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
        let refused = self.post(request);
        assert_eq!((refused.status, &refused.body["code"], &refused.body["folder"]), (409, &json!("folder_replaced"), &json!(folder)), "{}", refused.body);
        assert_eq!(self.listed()["workspaces"].as_array().unwrap().iter().filter(|w| w["id"] == id).count(), 0, "nothing is linked before the yes");
        refused.body["confirmFolder"].as_str().unwrap_or_else(|| panic!("the refusal asks nothing: {}", refused.body)).to_owned()
    }
}

/// N114: a backup put back where the project was is another folder for the disk. The person's yes links it.
#[test]
fn a_backup_put_back_in_its_place_is_linked_after_one_yes() {
    let p = Linked::new();
    let folder = p.folder("site", "work");
    let id = p.project(&folder, "11111111-first");
    std::fs::rename(&folder, p.dir.path().join("lost")).unwrap();
    let folder = p.folder("site", "backup");
    // Adding the folder again never links it on its own, and never says the project has to go.
    let added = p.post(json!({"rootDir":folder,"startRequestId":"csr_22222222-again","reopen":true}));
    assert_eq!((added.status, &added.body["code"]), (409, &json!("folder_replaced")));
    assert!(!added.body["error"].as_str().unwrap().contains("remove"), "{}", added.body);
    assert_eq!(added.body.get("confirmFolder"), None);

    let yes = p.asked(&id, &folder, json!({}));
    let linked = p.post(json!({"rootDir":folder,"restoreWorkspaceId":id,"confirmFolder":yes}));
    assert_eq!((linked.status, &linked.body["workspace"]["id"]), (200, &json!(id)), "{}", linked.body);
    let listed = p.listed();
    assert_eq!((&listed["workspaces"][0]["id"], &listed["workspaces"][0]["rootDir"]), (&json!(id), &json!(folder)));
    assert!(listed.get("unavailableWorkspaces").is_none(), "{listed}");
    assert_eq!(std::fs::read_to_string(folder.join("a.txt")).unwrap(), "backup");
}

#[test]
fn a_yes_counts_only_for_the_folder_that_was_shown() {
    let p = Linked::new();
    let folder = p.folder("site", "work");
    let id = p.project(&folder, "11111111-first");
    std::fs::rename(&folder, p.dir.path().join("lost")).unwrap();
    let copy = p.folder("other-disk/site", "copy");
    let yes = p.asked(&id, &copy, json!({}));
    // Another folder at the same place, or the yes for one folder used for another.
    std::fs::rename(&copy, p.dir.path().join("other-disk/before")).unwrap();
    p.folder("other-disk/site", "swapped");
    let again = p.asked(&id, &copy, json!({"confirmFolder":yes}));
    assert_ne!(again, yes);
    let elsewhere = p.folder("elsewhere/site", "elsewhere");
    p.asked(&id, &elsewhere, json!({"confirmFolder":again}));
    assert_eq!(p.post(json!({"rootDir":copy,"restoreWorkspaceId":id,"confirmFolder":again})).status, 200);
}

#[test]
fn a_folder_of_another_project_and_a_project_whose_folder_is_there_are_refused() {
    let p = Linked::new();
    let folder = p.folder("site", "work");
    let id = p.project(&folder, "11111111-first");
    let copy = p.folder("copy", "copy");
    let refused = p.post(json!({"rootDir":copy,"restoreWorkspaceId":id}));
    assert_eq!((refused.status, &refused.body["code"], refused.body.get("confirmFolder")), (409, &json!("folder_in_place"), None), "{}", refused.body);
    std::fs::rename(&folder, p.dir.path().join("lost")).unwrap();
    // Asked while the folder was missing, answered after it came back.
    let yes = p.asked(&id, &copy, json!({}));
    std::fs::rename(p.dir.path().join("lost"), &folder).unwrap();
    assert_eq!(p.post(json!({"rootDir":copy,"restoreWorkspaceId":id,"confirmFolder":yes})).body["code"], "folder_in_place");
    std::fs::rename(&folder, p.dir.path().join("lost")).unwrap();
    // Asked while the folder was free, answered after another project took it.
    p.project(&copy, "22222222-second");
    for body in [json!({"rootDir":copy,"restoreWorkspaceId":id}), json!({"rootDir":copy,"restoreWorkspaceId":id,"confirmFolder":yes})] {
        let refused = p.post(body);
        assert_eq!((refused.status, &refused.body["code"], refused.body.get("confirmFolder")), (409, &json!("folder_of_other_project"), None), "{}", refused.body);
    }
}

/// Undo states of the folder before are not finished over the one linked in its place.
#[test]
fn a_linked_folder_never_receives_the_states_of_the_one_before() {
    use codevalanche_fs_journal::turn::TurnStore;
    let p = Linked::new();
    let folder = p.folder("site", "work");
    let id = p.project(&folder, "11111111-first");
    let mut gone = std::process::Command::new(std::env::current_exe().unwrap()).arg("--list")
        .stdout(std::process::Stdio::null()).spawn().unwrap();
    gone.wait().unwrap();
    TurnStore::open(&folder, &p.c.profile_dir).unwrap().begin_with_owner("cut", 1, gone.id()).unwrap();
    std::fs::rename(&folder, p.dir.path().join("lost")).unwrap();
    let folder = p.folder("site", "backup");
    let yes = p.asked(&id, &folder, json!({}));
    assert_eq!(p.post(json!({"rootDir":folder,"restoreWorkspaceId":id,"confirmFolder":yes})).status, 200);
    let turns = TurnStore::open(&folder, &p.c.profile_dir).unwrap();
    turns.recover(5).unwrap();
    assert_eq!(std::fs::read_to_string(folder.join("a.txt")).unwrap(), "backup");
    assert!(turns.list().unwrap().is_empty());
}

/// A8: the Undo of `b` was cut off by a crash; then `b` went elsewhere and the folder of `a` took its
/// name. `older` is a state written before turn states named their folder.
fn undo_cut_off_then_another_project_moves_in(in_a: &str, older: bool) -> (Linked, std::path::PathBuf) {
    use codevalanche_fs_journal::turn::{TurnObserver, TurnStore};
    let p = Linked::new();
    let (a, b) = (p.folder("a", "a"), p.folder("b", "b"));
    std::fs::write(a.join("example.txt"), in_a).unwrap();
    let id = p.project(&a, "11111111-first");
    p.project(&b, "22222222-second");
    let mut turns = TurnStore::open(&b, &p.c.profile_dir).unwrap();
    turns.begin("turn", 1).unwrap();
    std::fs::write(b.join("example.txt"), "made by the agent").unwrap();
    turns.finish("turn", 2).unwrap();
    turns.set_observer(Some(TurnObserver::new(|point| assert!(!point.starts_with("restore:intent-durable"), "simulated crash"))));
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| turns.undo("turn", 3))).is_err());
    drop(turns);
    if older {
        for state in std::fs::read_dir(p.c.profile_dir.join("agent-turns")).unwrap() {
            let _ = std::fs::remove_file(state.unwrap().path().join("folder.txt"));
        }
    }
    std::fs::rename(&b, p.dir.path().join("b-elsewhere")).unwrap();
    std::fs::rename(&a, &b).unwrap();
    let found = p.post(json!({"rootDir":b,"restoreWorkspaceId":id}));
    assert_eq!((found.status, &found.body["workspace"]["id"]), (200, &json!(id)), "{}", found.body);
    (p, b)
}

#[test]
fn an_undo_cut_off_in_one_project_is_never_finished_in_the_project_moved_to_its_place() {
    use codevalanche_fs_journal::turn::TurnStore;
    for (in_a, older) in [("made by the agent", false), ("made by the agent", true), ("something else", false)] {
        let (p, place) = undo_cut_off_then_another_project_moves_in(in_a, older);
        let file = place.join("example.txt");
        let turns = TurnStore::open(&place, &p.c.profile_dir).unwrap();
        turns.recover(4).unwrap();
        turns.begin("next", 5).unwrap();
        assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), Some(in_a), "older state: {older}");
        std::fs::write(&file, "changed").unwrap();
        turns.finish("next", 6).unwrap();
        turns.undo("next", 7).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), in_a);
        assert_eq!(turns.list().unwrap().len(), 1, "the turns of the other project are not offered here");
    }
}

/// The first project comes back to its place: its own Undo still goes to its end there.
#[test]
fn an_undo_cut_off_waits_for_its_own_folder_to_come_back() {
    use codevalanche_fs_journal::turn::{TurnStatus, TurnStore};
    let (p, place) = undo_cut_off_then_another_project_moves_in("made by the agent", false);
    TurnStore::open(&place, &p.c.profile_dir).unwrap().begin("next", 5).unwrap();
    std::fs::rename(&place, p.dir.path().join("a")).unwrap();
    std::fs::rename(p.dir.path().join("b-elsewhere"), &place).unwrap();
    let turns = TurnStore::open(&place, &p.c.profile_dir).unwrap();
    assert!(turns.restore_pending("turn").unwrap());
    turns.recover(8).unwrap();
    assert!(!place.join("example.txt").exists());
    assert_eq!(turns.record("turn").unwrap().unwrap().status, TurnStatus::Undone);
    assert!(p.dir.path().join("a/example.txt").exists());
}

/// The person links a copy of the project's folder. Its own agent goes on in the copy; the checkouts
/// that Git's copied record names elsewhere stay with the folder they came from.
#[test]
fn a_linked_copy_takes_its_own_agent_copies_and_no_others() {
    fn copy_folder(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap().flatten() {
            let target = to.join(entry.file_name());
            if entry.path().is_dir() { copy_folder(&entry.path(), &target) } else { std::fs::copy(entry.path(), target).unwrap(); }
        }
    }
    let git = |root: &Path, args: &[&str]| codevalanche_projects::git::run(root, args).unwrap();
    let p = Linked::new();
    let folder = p.folder("site", "work");
    git(&folder, &["init", "--initial-branch", "main"]);
    git(&folder, &["config", "user.name", "Fixture"]);
    git(&folder, &["config", "user.email", "fixture@example.test"]);
    git(&folder, &["add", "a.txt"]);
    git(&folder, &["commit", "-m", "fixture"]);
    let id = p.project(&folder, "11111111-first");
    let manifest = p.c.manifest(&id).unwrap();
    codevalanche_projects::git::handle_owned_worktree_in(&p.c, &manifest, &folder, "agent",
        &json!({"action":"worktree-create","branch":"projects/agent","createBranch":true,"startPoint":"HEAD"})).unwrap();
    let own = codevalanche_projects::git::owned_worktree_path(&p.c, &manifest, "agent");
    let foreign = p.dir.path().join("made-by-hand");
    git(&folder, &["worktree", "add", foreign.to_str().unwrap(), "-b", "by-hand"]);
    let before = std::fs::read_to_string(foreign.join(".git")).unwrap();
    let copy = p.dir.path().join("other-disk").join("site");
    copy_folder(&folder, &copy);
    std::fs::rename(&folder, p.dir.path().join("lost")).unwrap();
    let yes = p.asked(&id, &copy, json!({}));
    assert_eq!(p.post(json!({"rootDir":copy,"restoreWorkspaceId":id,"confirmFolder":yes})).status, 200);
    assert_eq!(git(&own, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "projects/agent");
    assert!(std::fs::read_to_string(own.join(".git")).unwrap().contains("other-disk"));
    assert_eq!(std::fs::read_to_string(foreign.join(".git")).unwrap(), before);
}
