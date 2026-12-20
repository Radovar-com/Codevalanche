use super::*;
use codevalanche_agent_runtime::JournalConfig;
use codevalanche_conversations::messages::{self, AppendAuthority};
use codevalanche_missions::{Lifecycle, MissionsStore};
use codevalanche_store::{RecoveryCode, Store, StoreOptions};
use serde_json::json;
use std::sync::Arc;

const AT: &str = "2026-12-12T00:01:00.000Z";

fn event(ws: &str, chat: &str, id: &str) -> Value {
    json!({"actor":{"id":"local-user","kind":"local_user"},
        "workspace":{"id":ws,"conversationId":chat},
        "permissionSnapshot":[],
        "nativeRunBinding":{"runId":id,"workspaceId":ws,"tenantId":"local-dev","userId":"local-user","conversationId":chat}})
}

#[test]
fn scoped_journal_repairs_an_older_store_without_mutating_the_live_profile() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let path = root.join("codevalanche.db");
    let options = StoreOptions {
        backup_interval: None,
        ..Default::default()
    };
    let (db, _) = Store::open(&path, options.clone()).unwrap();
    db.backup_now().unwrap();
    drop(db);
    let ctx = Context::new(ProjectsContext {
        storage_root: root.join("workspaces"),
        profile_dir: root.to_path_buf(),
        home_dir: root.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: AT.into(),
        authorization: None,
    });
    let row = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Synthetic restore"}),
    )
    .unwrap();
    let ws = row["workspace"]["id"].as_str().unwrap();
    let coord = coordinator_conversation(ws);
    let coordinator =
        conversations::create(&ctx, ws, &json!({"title":"Coordinator","coordinator":true}))
            .unwrap();
    assert_eq!(coord, coordinator["id"]);
    let config = JournalConfig {
        root_dir: root.join("runs"),
        owner_id: "synthetic".into(),
        external_key: None,
        created_at: AT.into(),
    };
    let journal = RuntimeStore::open(config).unwrap();
    journal
        .append(
            "run_coord",
            "run.started",
            &event(ws, &coord, "run_coord"),
            AT,
        )
        .unwrap();
    let mut chats = Vec::new();
    for index in 1..=5 {
        let row=conversations::create(&ctx,ws,&json!({"title":format!("Part {index}"),"idempotencyKey":format!("missions-agent:agent_{index}")})).unwrap();
        let chat = row["id"].as_str().unwrap();
        let run = format!("{MISSIONS_RUN}{index:032x}");
        journal
            .append(&run, "run.started", &event(ws, chat, &run), AT)
            .unwrap();
        let rows = json!([{"id":format!("msg_{index}"),"conversationId":chat,"role":"user","title":"Input","body":format!("Saved {index}"),"createdAt":AT}]);
        messages::append_raw(&ctx, ws, chat, &rows.to_string(), AppendAuthority::Client).unwrap();
        chats.push((chat.to_owned(), messages::list_raw(&ctx, ws, chat).unwrap()));
    }
    let before = journal.last_committed_head().unwrap().document().clone();
    let file = ctx.projects.workspace_dir(ws).unwrap().join("newer.txt");
    std::fs::write(&file, b"newer owner edit").unwrap();
    std::fs::write(&path, b"lost sqlite").unwrap();
    for boot in 0..=3 {
        let (db, report) = Store::open(&path, options.clone()).unwrap();
        assert_eq!(
            report.recovery.as_ref().map(|r| r.code),
            (boot == 0).then_some(RecoveryCode::RestoredFromBackup)
        );
        let store = MissionsStore::after_open(Arc::new(db), &report).unwrap();
        store
            .reconcile_restore(|| {
                assert_eq!(boot, 0);
                collect(&ctx.projects, &journal, |_| Ok(None))
            })
            .unwrap();
        let project = store.project(ws).unwrap().unwrap();
        assert_eq!(project.lifecycle, Lifecycle::Stopped);
        assert_eq!(project.coordinator_conversation_id, coord);
        assert_eq!(store.agents(ws).unwrap().len(), 5);
        for (chat, history) in &chats {
            assert!(store.agent_by_conversation(ws, chat).unwrap().is_some());
            assert_eq!(&messages::list_raw(&ctx, ws, chat).unwrap(), history);
        }
        assert_eq!(std::fs::read(&file).unwrap(), b"newer owner edit");
        assert_eq!(
            journal.last_committed_head().unwrap().document().clone(),
            before
        );
    }
    // A newer independent archive or deletion wins even if a run remains.
    conversations::delete(&ctx, ws, &chats[0].0).unwrap();
    conversations::update(&ctx, ws, &chats[1].0, &json!({"archived":true})).unwrap();
    let remaining = collect(&ctx.projects, &journal, |_| Ok(None)).unwrap();
    assert_eq!(remaining.len(), 1);
    let linked = &remaining[0].agents;
    assert!(!linked.iter().any(|a| a.conversation == chats[0].0));
    assert!(!linked.iter().any(|a| a.conversation == chats[1].0));
    assert_eq!(linked.len(), 3);
    conversations::update(&ctx, ws, &coord, &json!({"archived":true})).unwrap();
    assert!(collect(&ctx.projects, &journal, |_| Ok(None))
        .unwrap()
        .is_empty());
}

#[test]
fn missing_primary_with_recovery_evidence_still_vetoes_restart_if_open_fails() {
    for suffix in [
        "-backups",
        ".restore-tmp",
        ".restore-generation-pending",
        "-wal",
        "-shm",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("codevalanche.db");
        assert!(!store_seen(&db));
        let path = dir.path().join(format!("codevalanche.db{suffix}"));
        if suffix == "-backups" {
            std::fs::create_dir(&path).unwrap();
            std::fs::write(path.join("newer.db"), b"unavailable").unwrap();
        } else {
            std::fs::write(path, b"pending").unwrap();
        }
        assert!(store_seen(&db), "{suffix}");
    }
}

#[test]
fn restored_runs_keep_coordinator_and_agent_history_per_owner() {
    let ws = "cws_abcdefgh";
    let chat = format!("cwc_idem_{}", "a".repeat(48));
    let agent = format!("{MISSIONS_RUN}{}", "1".repeat(32));
    let mut groups = BTreeMap::new();
    for (owner, conversation, id) in [
        ("alice", coordinator_conversation(ws), "run_coord"),
        ("alice", chat.clone(), agent.as_str()),
        ("alice", chat.clone(), "run_followup"),
        ("bob", chat.clone(), agent.as_str()),
    ] {
        let mut payload = event(ws, &conversation, id);
        payload["nativeRunBinding"]["userId"] = json!(owner);
        payload["actor"]["id"] = json!(owner);
        let first = json!({"kind":"run.started", "runId":id, "payload":payload});
        record(&mut groups, id, &first);
    }
    assert_eq!(groups.len(), 2);
    let scope = |owner: &str| Scope {
        tenant: "local-dev".into(),
        owner: owner.into(),
        workspace: ws.into(),
    };
    let alice = &groups[&scope("alice")];
    assert_eq!(alice.coordinator.as_deref(), Some("run_coord"));
    assert_eq!(alice.agents[&chat], "run_followup");
    assert_eq!(alice.earlier[&chat], [agent.clone()]);
    let bob = &groups[&scope("bob")];
    assert_eq!(bob.agents[&chat], agent);
    assert!(bob.coordinator.is_none());
    assert!(bob.earlier.is_empty());
}

#[test]
fn ordinary_tasks_and_mismatched_bindings_are_not_mission_evidence() {
    let ws = "cws_abcdefgh";
    let chat = format!("cwc_idem_{}", "1".repeat(48));
    let run = format!("{MISSIONS_RUN}{}", "a".repeat(32));
    let mut groups = BTreeMap::new();
    let mut first = json!({"kind":"run.started","runId":run,"payload":event(ws,&chat,&run)});
    first["payload"]["nativeRunBinding"]["workspaceId"] = json!("other");
    record(&mut groups, &run, &first);
    let owner =
        json!({"kind":"run.started","runId":"run_owner","payload":event(ws,&chat,"run_owner")});
    record(&mut groups, "run_owner", &owner);
    assert!(groups.is_empty());
}

#[test]
fn same_conversation_follows_the_latest_owner_turn_in_journal_order() {
    let ws = "cws_abcdefgh";
    let chat = format!("cwc_idem_{}", "1".repeat(48));
    let agent = format!("{MISSIONS_RUN}{}", "a".repeat(32));
    let mut groups = BTreeMap::new();
    for (id, at) in [
        (agent.as_str(), AT),
        ("run_after", "2025-01-01T00:00:00.000Z"),
    ] {
        record(
            &mut groups,
            id,
            &json!({"kind":"run.started","runId":id,"ts":at,"payload":event(ws,&chat,id)}),
        );
    }
    let scope = groups.values().next().unwrap();
    assert_eq!(scope.agents.get(&chat).unwrap(), "run_after");
}
