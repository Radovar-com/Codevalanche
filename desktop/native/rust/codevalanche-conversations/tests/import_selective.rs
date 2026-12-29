use codevalanche_conversations::{
    http::{Request, Response},
    imports::{http, ImportService, SourceRoots},
    Context, ProjectsContext,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, sync::Arc};

#[test]
fn import_only_the_previewed_conversation_without_advancing_bulk_sync() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let ctx = Context::new(ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        now: "2026-10-29T12:00:00.000Z".into(),
        authorization: None,
    });
    let roots = SourceRoots {
        claude: root.join("claude"),
        codex: root.join("codex"),
        cursor_user: root.join("cursor"),
        temporary: root.join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    fs::create_dir_all(&roots.claude).unwrap();
    let selected = roots.claude.join("map-id.jsonl");
    let write = |path: &std::path::Path, text: &str| fs::write(path, format!(
        "{{\"type\":\"summary\",\"summary\":\"Offline map\"}}\n{{\"type\":\"user\",\"message\":{{\"content\":\"{text}\"}}}}\n"
    )).unwrap();
    write(&selected, "hidden body");
    write(&roots.claude.join("other.jsonl"), "other private body");
    fs::write(roots.claude.join("big.jsonl"), vec![b'x'; 1025]).unwrap();
    let service = Arc::new(ImportService::new(ctx.clone(), roots));
    let call = |method, path, body: &str, query: BTreeMap<String, String>| -> Response {
        http::handle(&ctx, &service, &Request {
            method, path, query: &query, headers: &BTreeMap::new(), body: body.as_bytes(),
        }).unwrap()
    };
    let preview = || {
        let response = call("GET", "/api/codevalanche-desktop/import/sources", "",
            BTreeMap::from([("apps".into(), "conversations".into())]));
        assert_eq!(response.status, 200);
        assert!(!String::from_utf8_lossy(&response.body).contains("body"));
        let data: Value = serde_json::from_slice(&response.body).unwrap();
        let rows = data["conversations"].as_array().expect("searchable conversations");
        assert_eq!(rows.len(), 2);
        let row = rows.iter().find(|row| row["externalId"] == "map-id").unwrap();
        assert_eq!(row["title"], "Offline map");
        assert!(row["sourcePath"].as_str().unwrap().ends_with("map-id.jsonl"));
        assert_eq!(row["sourceId"], "claude-code");
        json!({"sourceId":"single","selection":{"sourceId":row["sourceId"],"preview":row["preview"]}}).to_string()
    };
    let post = |body: &str| call("POST", "/api/codevalanche-desktop/import/run", body,
        BTreeMap::from([("single".into(),"1".into())]));
    let original = preview();
    assert!(!service.store.path.exists());
    write(&selected, "replacement");
    assert_eq!(post(&original).status, 409);
    for malformed in ["{", "{}", r#"{"sourceId":"claude-code"}"#, r#"{"sourceId":"single","selection":{}}"#] {
        assert_eq!(post(malformed).status, 400);
    }
    assert!(service.store.load().conversations.is_empty());
    let current = preview();
    let result = post(&current);
    assert_eq!(result.status, 200);
    assert_eq!(serde_json::from_slice::<Value>(&result.body).unwrap()["runs"][0]["messagesImported"], 1);
    assert_eq!(post(&current).status, 200);
    let state = service.store.load();
    assert_eq!(state.conversations.len(), 1);
    assert!(state.sources.is_empty());
    let entry = state.conversations.values().next().unwrap();
    assert_eq!(entry.external_id, "map-id");
    let messages = codevalanche_conversations::messages::list(&ctx, &entry.workspace_id, &entry.conversation_id).unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].body, "replacement");
}
