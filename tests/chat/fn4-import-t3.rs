use super::{call, fixture, BTreeMap, Value};
use codevalanche_conversations::{conversations, messages};
use rusqlite::Connection;
use serde_json::json;

const SOURCES: &str = "/api/codevalanche-desktop/import/sources";
const RUN: &str = "/api/codevalanche-desktop/import/run";
const NOW: &str = "2026-10-29T12:00:00.000Z";

fn message(db: &Connection, thread: &str, ordinal: i64, role: &str) {
    let id = format!("{thread}-{ordinal}");
    let (actor, source) = if role == "user" {
        ("user", "web")
    } else {
        ("agent", "provider")
    };
    let m = json!({"id":id,"threadId":thread,"runId":thread,"role":role,"text":format!("body {id}"),
        "createdBy":actor,"creationSource":source,"streaming":false});
    db.execute(
        "INSERT INTO orchestration_v2_projection_messages VALUES
        (?1,?2,?2,?3,0,?4,?5)",
        [id.as_str(), thread, role, NOW, &m.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES
        (?1,?2,?2,?2,?3,?4,'completed',json_object('messageId',?1))",
        rusqlite::params![id, thread, ordinal, format!("{role}_message")],
    )
    .unwrap();
}

// Required columns of the v2 projection, including the provider-instance migration.
fn populate(db: &Connection) {
    db.execute_batch("
        PRAGMA journal_mode=WAL;
        PRAGMA wal_autocheckpoint=0;
        CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY,title TEXT,
            provider_instance_id TEXT,active_provider_thread_id TEXT,archived_at TEXT,deleted_at TEXT,
            created_at TEXT,updated_at TEXT,payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_provider_threads(provider_thread_id TEXT PRIMARY KEY,
            thread_id TEXT,provider_instance_id TEXT,driver TEXT,owner_node_id TEXT,status TEXT,payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY,thread_id TEXT,status TEXT,
            provider_thread_id TEXT,provider_instance_id TEXT,payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_run_attempts(attempt_id TEXT PRIMARY KEY,thread_id TEXT,run_id TEXT,
            status TEXT,provider_thread_id TEXT,provider_instance_id TEXT);
        CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY,thread_id TEXT,
            run_id TEXT,provider_thread_id TEXT,ordinal INTEGER,type TEXT,status TEXT,payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_messages(message_id TEXT PRIMARY KEY,thread_id TEXT,
            run_id TEXT,role TEXT,streaming INTEGER,created_at TEXT,payload_json TEXT);
    ").unwrap();
    for (id, driver) in [
        ("a", "pi"),
        ("b", "grok"),
        ("c", "codex"),
        ("d", "claudeAgent"),
        ("e", "unknown"),
        ("f", "pi"),
        ("g", "pi"),
        ("h", "pi"),
        ("i", "pi"),
        ("j", "pi"),
        ("k", "pi"),
        ("l", "pi"),
        ("m", "pi"),
        ("n", "pi"),
        ("o", "pi"),
    ] {
        let t = json!({"id":id,"createdBy":"user","creationSource":"web","forkedFrom":null,
            "lineage":{"rootThreadId":id,"parentThreadId":null,"relationshipToParent":null}});
        let p = json!({"id":id,"driver":driver,"appThreadId":id,"forkedFrom":null,"handoffIds":[],
            "nativeThreadRef":{"driver":driver,"nativeId":id}});
        db.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES
            (?1,'Same title','instance',?1,NULL,NULL,?2,?2,?3)",
            [id, NOW, &t.to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO orchestration_v2_projection_provider_threads VALUES
            (?1,?1,'instance',?2,NULL,'idle',?3)",
            [id, driver, &p.to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
            (?1,?1,'completed',?1,'instance','{\"contextHandoffId\":null}')",
            [id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO orchestration_v2_projection_run_attempts VALUES
            (?1,?1,?1,'completed',?1,'instance')",
            [id],
        )
        .unwrap();
        message(db, id, 2, "assistant");
        message(db, id, 1, "user");
    }
    for ordinal in 3..=7 {
        message(db, "a", ordinal, "assistant");
    }
    db.execute_batch(
        "
        UPDATE orchestration_v2_projection_threads SET archived_at='now' WHERE thread_id='f';
        UPDATE orchestration_v2_projection_threads SET deleted_at='now' WHERE thread_id='g';
        UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,
            '$.historyOrigin','v1_import') WHERE thread_id='h';
        UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,
            '$.lineage.parentThreadId','c') WHERE thread_id='i';
        UPDATE orchestration_v2_projection_runs SET status='rolled_back' WHERE thread_id='j';
        UPDATE orchestration_v2_projection_run_attempts SET status='superseded' WHERE thread_id='k';
        UPDATE orchestration_v2_projection_provider_threads SET payload_json=json_set(payload_json,
            '$.nativeThreadRef.driver','codex') WHERE thread_id='l';
        INSERT INTO orchestration_v2_projection_provider_threads VALUES
            ('extra','m','instance','codex',NULL,'idle','{}');
        UPDATE orchestration_v2_projection_runs SET provider_thread_id='c' WHERE thread_id='n';
        UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,
            '$.contextHandoffId','transfer') WHERE thread_id='o';
        UPDATE orchestration_v2_projection_messages SET streaming=1 WHERE message_id='a-3';
        UPDATE orchestration_v2_projection_turn_items SET type='reasoning' WHERE turn_item_id='a-4';
        UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,
            '$.workflowScript',1) WHERE message_id='a-5';
        UPDATE orchestration_v2_projection_turn_items SET status='running' WHERE turn_item_id='a-6';
        UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,
            '$.nativeItemRef.driver','codex') WHERE turn_item_id='a-7';
    ",
    )
    .unwrap();
}

#[test]
fn v2_requires_matching_preview_and_only_imports_independent_timeline_items() {
    let (_root, ctx, service) = fixture();
    let path = ctx.projects.home_dir.join(".t3/userdata");
    std::fs::create_dir_all(&path).unwrap();
    let db = Connection::open(path.join("statev2.sqlite")).unwrap();
    populate(&db);
    let get = |view: &str| {
        let response = call(
            &ctx,
            &service,
            SOURCES,
            "GET",
            "",
            &BTreeMap::from([("apps".into(), view.into())]),
        );
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };
    let post = |body: Value| {
        call(
            &ctx,
            &service,
            RUN,
            "POST",
            &body.to_string(),
            &BTreeMap::new(),
        )
    };
    assert_eq!(get("settings")["manualT3"], true);
    assert!(!service.roots.temporary.exists());
    let preview = get("t3-code");
    assert_eq!(preview["sources"][0]["conversationCount"], 2, "{preview}");
    assert!(!preview.to_string().contains("body "));
    assert!(!preview.to_string().contains("Same title"));
    let request = json!({"sourceId":"t3-code","t3Preview":preview["t3Preview"]});
    assert_eq!(post(json!({"sourceId":"t3-code"})).status, 400);
    assert_eq!(
        post(json!({"sourceId":"codex","t3Preview":preview["t3Preview"]})).status,
        400
    );
    message(&db, "b", 3, "assistant");
    assert_eq!(post(request).status, 409);
    assert!(!service.store.path.exists());
    assert!(service.run(Some("t3-code"), "autosync").unwrap().is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&post(json!({})).body).unwrap()["runs"],
        json!([])
    );
    let preview = get("t3-code");
    let request = json!({"sourceId":"t3-code","t3Preview":preview["t3Preview"]});
    let snapshot =
        || ["statev2.sqlite", "statev2.sqlite-wal"].map(|p| std::fs::read(path.join(p)).unwrap());
    let before = snapshot();
    let response = post(request.clone());
    assert_eq!(response.status, 200);
    let result: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(result["runs"][0]["conversationsImported"], 2, "{result}");
    assert_eq!(result["runs"][0]["messagesImported"], 5);
    let (state, unreadable) = service.store.load_checked();
    assert!(!unreadable);
    assert_eq!(state.history[0].source_id, "t3-code");
    assert_eq!(state.conversations.len(), 2);
    for record in state.conversations.values() {
        let wid = &record.workspace_id;
        let cid = &record.conversation_id;
        assert_eq!(record.source_id, "t3-code");
        let bodies: Vec<_> = messages::list(&ctx, wid, cid)
            .unwrap()
            .into_iter()
            .map(|m| m.body)
            .collect();
        let expected = if record.external_id == "a" {
            vec!["body a-1", "body a-2"]
        } else {
            vec!["body b-1", "body b-2", "body b-3"]
        };
        assert_eq!(bodies, expected);
        conversations::update(&ctx, wid, cid, &json!({"archived":true})).unwrap();
    }
    let again: Value = serde_json::from_slice(&post(request).body).unwrap();
    assert_eq!(again["runs"][0]["messagesImported"], 0, "{again}");
    assert_eq!(again["runs"][0]["conversationsImported"], 0);
    assert_eq!(service.store.load().conversations.len(), 2);
    assert!(!service
        .store
        .path
        .with_file_name("conversation-imports.json.corrupt")
        .exists());
    for record in state.conversations.values() {
        let raw = conversations::raw_get(&ctx, &record.workspace_id, &record.conversation_id)
            .unwrap()
            .unwrap();
        let current: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(current["archived"], true);
    }
    assert_eq!(snapshot(), before);
    db.execute_batch(
        "ALTER TABLE orchestration_v2_projection_messages RENAME COLUMN streaming TO unknown",
    )
    .unwrap();
    assert_eq!(get("t3-code")["sources"][0]["available"], false);
    assert_eq!(post(json!({"t3Preview":preview["t3Preview"]})).status, 409);
}

#[test]
fn v2_limits_follow_the_shared_manual_window_and_repeat_identity() {
    let (_root, ctx, service) = fixture();
    let path = ctx.projects.home_dir.join(".t3/userdata");
    std::fs::create_dir_all(&path).unwrap();
    let db = Connection::open(path.join("statev2.sqlite")).unwrap();
    populate(&db);
    for ordinal in 3..=101 {
        message(&db, "b", ordinal, "assistant");
    }
    let get = || {
        let response = call(
            &ctx,
            &service,
            SOURCES,
            "GET",
            "",
            &BTreeMap::from([("apps".into(), "t3-code".into())]),
        );
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };
    let import = || {
        let body = json!({"t3Preview":get()["t3Preview"]}).to_string();
        let response = call(&ctx, &service, RUN, "POST", &body, &BTreeMap::new());
        serde_json::from_slice::<Value>(&response.body).unwrap()["runs"][0].clone()
    };
    assert_eq!(import()["messagesImported"], 102);
    let state = service.store.load();
    let b = state
        .conversations
        .values()
        .find(|r| r.external_id == "b")
        .unwrap();
    let rows = messages::list(&ctx, &b.workspace_id, &b.conversation_id).unwrap();
    assert_eq!(rows.len(), 100);
    assert_eq!(rows[0].body, "body b-2");
    assert_eq!(rows[99].body, "body b-101");
    assert_eq!(import()["messagesImported"], 0);
    message(&db, "b", 102, "assistant");
    assert_eq!(import()["messagesImported"], 1);
    db.execute_batch("UPDATE orchestration_v2_projection_threads SET title=hex(zeroblob(2300))")
        .unwrap();
    let refused = get();
    assert_eq!(refused["sources"][0]["available"], false);
    assert!(refused["t3Preview"].is_null());
}
