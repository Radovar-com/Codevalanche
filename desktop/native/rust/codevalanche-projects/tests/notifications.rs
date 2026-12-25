use codevalanche_projects::{notifications, registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::Path};

#[test]
fn malformed_existing_notification_index_fails_and_stopped_marker_is_removed() {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tmp");
    fs::create_dir_all(&base).unwrap();
    let t = tempfile::tempdir_in(base).unwrap();
    let c = ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: None,
    };
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Notification markers"}),
    )
    .unwrap();
    let m = &a["workspace"];
    let id = m["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    fs::write(
        root.join(".creator/conversations.json"),
        b"{\"workspaceId\":\"x\",\"conversations\":[{}]}",
    )
    .unwrap();
    assert!(notifications::handle(
        &c,
        "GET",
        "unread-notifications",
        &BTreeMap::new(),
        &Value::Null
    )
    .is_err());
    let q = BTreeMap::from([
        ("currentWorkspaceId".into(), id.into()),
        ("currentConversationId".into(), "one".into()),
    ]);
    let e = notifications::handle(&c, "GET", "activity-inbox", &q, &Value::Null).unwrap_err();
    assert_eq!(e.message, "Failed to load Activity inbox.");
    let conv = json!({"id":"one","workspaceId":id,"title":"One","createdAt":c.now,"updatedAt":c.now,"lastRunId":"run-one","lastActivityId":"activity-one","lastActivityOrder":format!("{}|1|one",c.now),"readAt":null});
    fs::write(
        root.join(".creator/conversations.json"),
        serde_json::to_vec(&json!({"workspaceId":id,"conversations":[conv]})).unwrap(),
    )
    .unwrap();
    let driver = json!({"v":1,"driverRunId":"cwad_notify","ownerId":c.owner_id,"conversationId":"one","concurrency":"workspace_writer","processId":std::process::id(),"startedAt":c.now,"heartbeatAt":c.now,"expiresAt":"2026-10-29T12:00:00.000Z","lifecycle":"running"});
    codevalanche_projects::readiness::write_active_metadata(&c, m, &driver).unwrap();
    fs::write(
        root.join(".creator/agent-loop-drivers/cwad_notify/stream.jsonl"),
        format!(
            "{}\n",
            json!({"v":1,"seq":1,"recordedAt":c.now,"event":{"type":"final_result","data":{}}})
        ),
    )
    .unwrap();
    let r = notifications::handle(&c, "GET", "activity-inbox", &q, &Value::Null).unwrap();
    assert_eq!(r["items"][0]["status"], "done");
    assert!(!root
        .join(".creator/agent-loop-drivers/active-runs/cwad_notify")
        .exists());
    fs::write(root.join(".creator/archive-deletions.json"),serde_json::to_vec(&json!([{"conversationId":"one","projectId":id,"deletedAt":c.now,"runIds":["run-one"]}])).unwrap()).unwrap();
    assert_eq!(
        notifications::handle(
            &c,
            "GET",
            "unread-notifications",
            &BTreeMap::new(),
            &Value::Null
        )
        .unwrap()["unreadCount"],
        0
    );
}

fn inbox_priority_fixture() -> (tempfile::TempDir, ProjectsContext, String) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tmp");
    fs::create_dir_all(&base).unwrap();
    let t = tempfile::tempdir_in(base).unwrap();
    let ctx = ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: None,
    };
    let response = registry::handle(
        &ctx,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Activity inbox priority"}),
    )
    .unwrap();
    let workspace = &response["workspace"];
    let id = workspace["id"].as_str().unwrap();
    let metadata = ctx.metadata_root(workspace).unwrap().join(".creator");
    let later = "2026-10-28T13:00:00.000Z";
    let conversations = [
        "current", "waiting", "resuming", "failed", "native-failed", "working",
        // Equal-priority failures arrive in the opposite order from the ID tiebreak.
        "a-boundary", "Z-boundary",
    ]
        .map(|name| {
            let at = match name {
                "native-failed" => "2026-10-28T14:00:00.000Z",
                "a-boundary" | "Z-boundary" => "2026-10-28T12:15:00.000Z",
                _ => later,
            };
            json!({
                "id": name, "workspaceId": id, "title": name, "createdAt": ctx.now, "updatedAt": at,
                "lastRunId": format!("run-{name}"), "lastActivityId": format!("event-{name}"),
                "lastActivityOrder": format!("{at}|{}|event-{name}", if name == "working" { 0 } else { 1 }),
                "lastRunFailed": matches!(name, "native-failed" | "working" | "a-boundary" | "Z-boundary"),
            })
        });
    let write_ledger = |file: &str, data: Value| {
        fs::write(metadata.join(file), serde_json::to_vec(&data).unwrap()).unwrap();
    };
    write_ledger(
        "conversations.json",
        json!({"workspaceId": id, "conversations": conversations}),
    );
    write_ledger(
        "paused-agent-runs.json",
        json!({"workspaceId": id, "pausedRuns": [
            {"id":"run-waiting","workspaceId":id,"createdAt":ctx.now,"request":{"workspaceId":id},"originalInput":{"conversationId":"waiting"}},
            {"id":"run-resuming","workspaceId":id,"createdAt":later,"request":{"workspaceId":id},"originalInput":{"conversationId":"resuming"},"resumeLifecycle":{"state":"claimed"}}
        ]}),
    );
    write_ledger(
        "agent-loops.json",
        json!({"workspaceId": id, "runs": [
            {"id":"run-failed","conversationId":"failed","status":"failed","summary":"Synthetic failure","startedAt":ctx.now,"completedAt":later}
        ]}),
    );

    (t, ctx, id.to_owned())
}

fn read_inbox(ctx: &ProjectsContext, query: &BTreeMap<String, String>) -> Vec<Value> {
    let report = notifications::handle(ctx, "GET", "activity-inbox", query, &Value::Null).unwrap();
    report["items"].as_array().unwrap().clone()
}

#[test]
fn selected_conversation_inbox_keeps_legacy_status_and_payload() {
    let (_fixture, ctx, id) = inbox_priority_fixture();
    let mut query = BTreeMap::from([("currentWorkspaceId".into(), id)]);
    for scope in [None, Some("selected-conversation")] {
        if let Some(scope) = scope {
            query.insert("scope".into(), scope.into());
        }
        query.insert("currentConversationId".into(), "native-failed".into());
        let terminal = read_inbox(&ctx, &query);
        assert_eq!(terminal.len(), 1);
        let row = &terminal[0];
        assert_eq!(row["conversationId"], "native-failed");
        assert_eq!(
            [&row["status"], &row["title"], &row["detail"]],
            [&json!("done"), &json!("New task activity"), &json!("Conversation updated")]
        );
        query.insert("currentConversationId".into(), "waiting".into());
        let waiting = read_inbox(&ctx, &query);
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0]["status"], "needs_attention");
        assert!(waiting[0].get("waitingFor").is_none());
    }
}

#[test]
fn other_conversations_inbox_breaks_ties_before_cutoff() {
    let (_fixture, ctx, id) = inbox_priority_fixture();
    let query = BTreeMap::from([
        ("currentWorkspaceId".into(), id),
        ("currentConversationId".into(), "current".into()),
        ("scope".into(), "other-conversations".into()),
        ("limit".into(), "4".into()),
    ]);
    let rows = read_inbox(&ctx, &query);
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[3]["conversationId"], "Z-boundary");
}

#[test]
fn other_conversations_inbox_prioritizes_action_before_the_limit() {
    let (_fixture, ctx, id) = inbox_priority_fixture();
    let mut query = BTreeMap::from([
        ("currentWorkspaceId".into(), id),
        ("currentConversationId".into(), "current".into()),
    ]);
    let selected =
        notifications::handle(&ctx, "GET", "activity-inbox", &query, &Value::Null).unwrap();
    assert_eq!(selected["items"][0]["conversationId"], "current");

    query.insert("scope".into(), "other-conversations".into());
    query.insert("limit".into(), "3".into());
    let inbox = notifications::handle(&ctx, "GET", "activity-inbox", &query, &Value::Null).unwrap();
    let rows = inbox["items"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["conversationId"], "waiting");
    assert_eq!(rows[0]["waitingFor"], "input");
    assert_eq!(rows[1]["conversationId"], "native-failed");
    assert_eq!(rows[1]["status"], "error");
    assert_eq!(rows[1]["unread"], true);
    assert_eq!(rows[2]["conversationId"], "failed");
    assert_eq!(rows[2]["status"], "error");

    query.remove("limit");
    let full = notifications::handle(&ctx, "GET", "activity-inbox", &query, &Value::Null).unwrap();
    let rows = full["items"].as_array().unwrap();
    assert!(rows.iter().all(|row| row["conversationId"] != "current"));
    let resuming = rows
        .iter()
        .find(|row| row["conversationId"] == "resuming")
        .unwrap();
    assert!(resuming.get("waitingFor").is_none());
    let working = rows
        .iter()
        .find(|row| row["conversationId"] == "working")
        .unwrap();
    assert_eq!(working["status"], "working");
}
