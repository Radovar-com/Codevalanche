use codevalanche_conversations::{
    http::{Request, Response},
    imports::{http, ImportService, SourceRoots},
    Context, ProjectsContext,
};
use serde_json::Value;
use std::{collections::BTreeMap, sync::Arc};
#[path = "fn4-import-t3.rs"]
mod t3;

fn fixture() -> (tempfile::TempDir, Context, Arc<ImportService>) {
    let root =
        tempfile::tempdir_in(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
            .unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: root.path().join("projects"),
        profile_dir: root.path().join("profile"),
        home_dir: root.path().join("home"),
        tenant_id: "tenant".into(),
        owner_id: "owner".into(),
        now: "2026-10-29T12:00:00.000Z".into(),
        authorization: None,
    });
    let roots = SourceRoots {
        claude: root.path().join("claude"),
        codex: root.path().join("codex"),
        cursor_user: root.path().join("cursor"),
        temporary: root.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    let service = Arc::new(ImportService::new(ctx.clone(), roots));
    (root, ctx, service)
}
fn call(
    ctx: &Context,
    service: &Arc<ImportService>,
    path: &str,
    method: &str,
    body: &str,
    query: &BTreeMap<String, String>,
) -> Response {
    http::handle(
        ctx,
        service,
        &Request {
            method,
            path,
            query,
            headers: &BTreeMap::new(),
            body: body.as_bytes(),
        },
    )
    .unwrap()
}
#[test]
fn import_body_limit_precedes_parsing_and_file_or_watch_effects() {
    let (_root, ctx, service) = fixture();
    let body = " ".repeat(1024 * 1024 + 1);
    let response = call(
        &ctx,
        &service,
        "/api/codevalanche-desktop/import/run",
        "POST",
        &body,
        &BTreeMap::new(),
    );
    assert_eq!(response.status, 413);
    assert!(!service.store.path.exists());
    assert!(!service.runtime().health().running);
}
#[test]
fn cached_live_service_refreshes_clock_for_state_engine_and_native_sink() {
    let (root, ctx, fixed) = fixture();
    let clock = Arc::new(std::sync::Mutex::new(
        "2031-01-01T00:00:00.000Z".to_string(),
    ));
    let supplied = clock.clone();
    let service = (*fixed)
        .clone()
        .with_clock(Arc::new(move || supplied.lock().unwrap().clone()));
    let changed: Value = serde_json::from_str(&service.set_autosync(false).unwrap()).unwrap();
    assert_eq!(changed["autosync"]["updatedAt"], "2031-01-01T00:00:00.000Z");
    *clock.lock().unwrap() = "2031-01-02T00:00:00.000Z".into();
    let file = root.path().join("conversations.json");
    std::fs::write(&file,br#"[{"id":"live-clock","title":"Live clock","mapping":{"u":{"parent":null,"message":{"id":"u","author":{"role":"user"},"create_time":1767225600,"content":{"content_type":"text","parts":["hello"]}}}},"current_node":"u"}]"#).unwrap();
    let run = service.import_file(&file).unwrap();
    assert!(run.error.is_none(), "{:?}", run.error);
    assert_eq!(run.started_at, "2031-01-02T00:00:00.000Z");
    let state = service.store.load();
    let record = state.conversations.values().next().unwrap();
    assert_eq!(record.updated_at, "2031-01-02T00:00:00.000Z");
    let registry = ctx.projects.workspace_dir(&record.workspace_id).unwrap();
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(registry.join(".creator/workspace.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["createdAt"], "2031-01-02T00:00:00.000Z");
    let summary: Value = serde_json::from_slice(
        &std::fs::read(registry.join(".creator/conversations.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        summary["conversations"][0]["updatedAt"],
        "2031-01-02T00:00:00.000Z"
    );
    *clock.lock().unwrap() = "2031-01-03T00:00:00.000Z".into();
    let changed: Value = serde_json::from_str(&service.set_autosync(false).unwrap()).unwrap();
    assert_eq!(changed["autosync"]["updatedAt"], "2031-01-03T00:00:00.000Z");
    let live = ImportService::new_live(
        ctx.with_now("2000-01-01T00:00:00.000Z"),
        service.roots.clone(),
    );
    let changed: Value = serde_json::from_str(&live.set_autosync(false).unwrap()).unwrap();
    assert!(changed["autosync"]["updatedAt"].as_str().unwrap() > "2001-01-01T00:00:00.000Z");
}

fn app_sources(ctx: &Context, service: &Arc<ImportService>, view: &str) -> Vec<Value> {
    let response = call(
        ctx,
        service,
        "/api/codevalanche-desktop/import/sources",
        "GET",
        "",
        &BTreeMap::from([("apps".into(), view.into())]),
    );
    assert_eq!(response.status, 200);
    serde_json::from_slice::<Value>(&response.body).unwrap()["sources"]
        .as_array()
        .unwrap()
        .clone()
}

#[test]
fn settings_only_checks_known_files_and_separates_profiles_from_installations() {
    let (_root, ctx, service) = fixture();
    let home = &ctx.projects.home_dir;
    for marker in [
        ".t3/userdata/state.sqlite",
        ".synara/userdata/state.sqlite",
        ".zcode/cli/db/db.sqlite",
        "random/Orca.exe",
    ] {
        let path = home.join(marker);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"not a database").unwrap();
    }
    #[cfg(windows)]
    for marker in [
        "T3Code/T3 Code (Nightly).exe",
        "synara-desktop/Synara.exe",
        "Orca/Orca.exe",
    ] {
        let path = home.join("AppData/Local/Programs").join(marker);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"").unwrap();
    }
    assert_eq!(app_sources(&ctx, &service, "").len(), 4);
    let list = app_sources(&ctx, &service, "settings");
    assert!(!service.roots.temporary.exists());
    for id in ["t3-code", "synara", "zcode"] {
        let item = list.iter().find(|row| row["sourceId"] == id).unwrap();
        assert_eq!(item["available"], false);
        assert!(item["storagePath"].is_null());
        #[cfg(windows)]
        if id != "zcode" {
            assert_eq!(item["installed"], true);
        }
    }
    #[cfg(windows)]
    assert!(list
        .iter()
        .any(|row| row["sourceId"] == "orca" && row["installed"] == true));
    let mut isolated = ctx.clone();
    isolated.projects.profile_dir = home.join("creator-desktop-test/live");
    assert_eq!(app_sources(&isolated, &service, "settings").len(), 4);
    assert_eq!(
        app_sources(&isolated, &service, "zcode")[0]["available"],
        false
    );
    assert!(!service.roots.temporary.exists());
    let preview = app_sources(&ctx, &service, "zcode");
    assert_eq!(preview[0]["available"], false);
    assert!(!service.store.path.exists());
    for id in ["t3-code", "synara", "orca"] {
        let body = format!(r#"{{"sourceId":"{id}"}}"#);
        assert_eq!(
            call(
                &ctx,
                &service,
                "/api/codevalanche-desktop/import/run",
                "POST",
                &body,
                &BTreeMap::new()
            )
            .status,
            400
        );
    }
}

#[test]
fn manual_zcode_wal_preview_and_import_filter_and_dedupe_without_writing_source() {
    let (_root, ctx, service) = fixture();
    let path = ctx.projects.home_dir.join(".zcode/cli/db/db.sqlite");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(r#"
      PRAGMA journal_mode=WAL;
      CREATE TABLE session(id TEXT PRIMARY KEY,title TEXT,time_created INTEGER,time_updated INTEGER,
         task_type TEXT,parent_id TEXT,time_deleted INTEGER,time_archived INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,sequence INTEGER,data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY,session_id TEXT,message_id TEXT,time_created INTEGER,sequence INTEGER,data TEXT);
      INSERT INTO session VALUES ('s','Synthetic',1000,2000,'interactive',NULL,NULL,NULL),
        ('deleted','Removed',1000,2000,'interactive',NULL,1000,NULL),
        ('child','Child',1000,2000,'interactive','s',NULL,NULL);
      INSERT INTO message VALUES ('m1','s',1000,1,'{"role":"user"}'),('m2','s',2000,2,'{"role":"assistant"}'),
        ('m3','s',2001,3,'{"role":"system"}'),('m4','deleted',1000,1,'{"role":"user"}'),('m5','child',1000,1,'{"role":"user"}');
      INSERT INTO part VALUES
        ('a','s','m1',1000,1,'{"type":"text","text":"Question"}'),
        ('b','s','m2',2000,2,'{"type":"text","text":"Second"}'),
        ('c','s','m2',2000,1,'{"type":"text","text":"First"}'),
        ('d','s','m2',2000,3,'{"type":"reasoning","text":"omit"}'),
        ('e','s','m2',2000,4,'{"type":"tool","text":"omit"}'),
        ('f','s','m2',2000,5,'{"type":"text","synthetic":true,"text":"omit"}'),
        ('g','s','m3',2001,1,'{"type":"text","text":"omit"}'),
        ('h','deleted','m4',1000,1,'{"type":"text","text":"omit"}'),
        ('i','child','m5',1000,1,'{"type":"text","text":"omit"}');
    "#).unwrap();
    let snapshot = || {
        (
            std::fs::read(&path).unwrap(),
            std::fs::read(path.with_file_name("db.sqlite-wal")).unwrap(),
        )
    };
    let original = snapshot();
    let preview = app_sources(&ctx, &service, "zcode");
    assert_eq!(preview[0]["conversationCount"], 1, "{preview:?}");
    assert!(!service.store.path.exists());
    assert!(service.run(None, "autosync").unwrap().is_empty());
    assert!(service.run(Some("zcode"), "autosync").unwrap().is_empty());
    let post = |body: &str| {
        let r = call(
            &ctx,
            &service,
            "/api/codevalanche-desktop/import/run",
            "POST",
            body,
            &BTreeMap::new(),
        );
        assert_eq!(r.status, 200);
        serde_json::from_slice::<Value>(&r.body).unwrap()["runs"].clone()
    };
    assert_eq!(
        call(
            &ctx,
            &service,
            "/api/codevalanche-desktop/import/run",
            "POST",
            r#"{"includeZcode":"true"}"#,
            &BTreeMap::new()
        )
        .status,
        400
    );
    assert_eq!(post("{}").as_array().unwrap().len(), 0);
    let runs = post(r#"{"sourceId":"zcode"}"#);
    assert_eq!(runs[0]["messagesImported"], 2, "{runs:?}");
    let state = service.store.load();
    assert_eq!(state.conversations.len(), 1);
    let record = state.conversations.values().next().unwrap();
    assert_eq!(record.source_id, "zcode");
    let messages = codevalanche_conversations::messages::list(
        &ctx,
        &record.workspace_id,
        &record.conversation_id,
    )
    .unwrap();
    assert_eq!(messages[0].body, "Question");
    assert_eq!(messages[1].body, "First\nSecond");
    assert_eq!(post(r#"{"includeZcode":true}"#)[0]["messagesImported"], 0);
    assert_eq!(snapshot(), original);
    db.execute_batch(r#"
        INSERT INTO message VALUES ('more','s',3000,6,'{"role":"user"}');
        INSERT INTO part VALUES ('more-text','s','more',3000,1,'{"type":"text","text":"Follow-up"}');
    "#).unwrap();
    let additional = post(r#"{"sourceId":"zcode"}"#);
    assert_eq!(additional[0]["messagesImported"], 1);
    assert_eq!(additional[0]["conversationsUpdated"], 1);
    assert_eq!(service.store.load().conversations.len(), 1);
    db.execute_batch("UPDATE session SET title=hex(zeroblob(2300))")
        .unwrap();
    assert_eq!(app_sources(&ctx, &service, "zcode")[0]["available"], false);
    assert_eq!(post(r#"{"sourceId":"zcode"}"#)[0]["messagesImported"], 0);
}

#[test]
fn settings_recognize_t3_v2_without_opening_it_or_claiming_shared_history() {
    let (_root, ctx, service) = fixture();
    let dir = ctx.projects.home_dir.join(".t3/userdata");
    std::fs::create_dir_all(&dir).unwrap();
    let marker = dir.join("statev2.sqlite");
    std::fs::write(&marker, b"private provider data").unwrap();
    let check = || {
        let sources = app_sources(&ctx, &service, "settings");
        let matches: Vec<_> = sources.iter().filter(|row| row["sourceId"] == "t3-code").collect();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["unavailableReason"], "shared-profile");
        assert_eq!(matches[0]["available"], false);
        assert_eq!(matches[0]["conversationCount"], 0);
        assert!(matches[0]["storagePath"].is_null());
        assert!(!service.roots.temporary.exists());
    };
    check();
    std::fs::write(dir.join("state.sqlite"), b"legacy").unwrap();
    check();
    assert_eq!(std::fs::read(marker).unwrap(), b"private provider data");
    assert_eq!(app_sources(&ctx, &service, "").len(), 4);
    let mut isolated = ctx.clone();
    isolated.projects.profile_dir = dir.join("creator-desktop-test-4/live");
    assert_eq!(app_sources(&isolated, &service, "settings").len(), 4);
    assert!(!service.store.path.exists());
}

#[test]
fn identical_titles_and_message_ids_keep_their_own_text_when_reimported_in_archive() {
    use codevalanche_conversations::{conversations, messages, projection::*};
    use serde_json::json;
    struct NoRuns;
    impl ProjectionOwner for NoRuns {
        fn sources(&self, _: &Context, _: &str, _: &str) -> codevalanche_conversations::Result<SourceSnapshot> {
            Ok(serde_json::from_value(json!({
                "activity":{"entries":[]}, "agentLoops":{"runs":[]},
                "assistantHistory":{"turns":[]}, "canonicalEvidence":{}
            })).unwrap())
        }
        fn handoff_run(&self, _: &HandoffScope<'_>) -> codevalanche_conversations::Result<HandoffRun> {
            unreachable!()
        }
    }
    let (root, ctx, service) = fixture();
    let file = root.path().join("conversations.json");
    let export = |id: &str, body: &str| json!({
        "id": id, "title": "Plan", "current_node": "m",
        "mapping": {"m": {"parent": null, "message": {
            "id": "m", "author": {"role":"user"}, "create_time": 1767225600,
            "content":{"content_type":"text","parts":[body]}
        }}}
    });
    let a = export("alpha", "Apples");
    let b = export("beta", "Pears");
    std::fs::write(&file, json!([a, b]).to_string()).unwrap();
    let first = serde_json::to_value(service.import_file(&file).unwrap()).unwrap();
    assert_eq!(first["conversationsImported"], 2, "{first}");
    let state = service.store.load();
    assert_eq!(state.conversations.len(), 2);
    let find = |id: &str| state.conversations.values().find(|r| r.external_id == id).unwrap();
    let (left, right) = (find("alpha"), find("beta"));
    assert_eq!(left.workspace_id, right.workspace_id);
    assert_ne!(left.conversation_id, right.conversation_id);
    let wid = &left.workspace_id;
    for row in [left, right] {
        conversations::update(&ctx, wid, &row.conversation_id, &json!({"archived":true})).unwrap();
    }
    std::fs::write(&file, json!([b, a]).to_string()).unwrap();
    let repeat = serde_json::to_value(service.import_file(&file).unwrap()).unwrap();
    assert!(repeat["error"].is_null(), "{repeat}");
    assert_eq!(repeat["messagesImported"], 0);
    assert_eq!(repeat["conversationsImported"], 0);
    assert_eq!(service.store.load().conversations.len(), 2);
    let verify = |restored: bool| {
        for (row, body, archived) in [(left, "Apples", !restored), (right, "Pears", true)] {
            let cid = &row.conversation_id;
            let raw = conversations::raw_get(&ctx, wid, cid).unwrap().unwrap();
            let summary: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(summary["title"], "Plan");
            assert_eq!(summary["archived"], archived);
            let text = messages::list(&ctx, wid, cid).unwrap();
            assert_eq!(text.len(), 1);
            assert_eq!(text[0].body, body);
            let page = PageRequest { limit: Some(2), ..Default::default() };
            let answer = slice(&ctx, wid, cid, &page, &NoRuns).unwrap().slice;
            assert_eq!(answer.selected_conversation_id, *cid);
            assert_eq!(answer.selected_conversation_archived, archived);
            let item = &answer.conversation_report.entries[0];
            assert_eq!(item.body, body);
            assert_eq!(item.origin.as_ref().unwrap().task_id, *cid);
            assert!(item.id.starts_with("message:imported-"));
        }
    };
    verify(false);
    conversations::update(&ctx, wid, &left.conversation_id, &json!({"archived":false})).unwrap();
    verify(true);
}
