use codevalanche_conversation_import::{sink::CreateConversation, JsString};
use codevalanche_conversations::{conversations, Context, ProjectsContext};
use codevalanche_projects::registry;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};
fn setup() -> (tempfile::TempDir, Context, String) {
    let base = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT is required"));
    assert!(
        std::env::var_os("CARGO_TARGET_DIR").is_some(),
        "CARGO_TARGET_DIR is required"
    );
    assert!(
        std::env::var_os("FN4_NODE_EXECUTABLE").is_some(),
        "FN4_NODE_EXECUTABLE is required"
    );
    let base = base
        .canonicalize()
        .expect("FN4_TEST_ROOT must already exist");
    let tools = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
        .join(".fn4-tools")
        .canonicalize()
        .unwrap();
    assert!(
        base.starts_with(tools),
        "FN4_TEST_ROOT must be inside this worktree's .fn4-tools"
    );
    let t = tempfile::tempdir_in(base).unwrap();
    let c = Context::new(ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let w = registry::handle(
        &c.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Generated summary tests"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    (t, c, w)
}
#[test]
fn no_general_creation_and_read_receipt_does_not_edit_order() {
    let (_t, c, w) = setup();
    assert!(conversations::list(&c, &w, "include").unwrap().is_empty());
    assert!(conversations::get(&c, &w, "").unwrap().is_none());
    assert!(conversations::get(&c, &w, "missing").unwrap().is_none());
    let row=conversations::create(&c,&w,&json!({"title":" Task ","modelId":" m ","reasoningEffort":"high","permissionMode":" full "})).unwrap();
    let id = row["id"].as_str().unwrap();
    assert_eq!(row["title"], "Task");
    assert_eq!(row["modelId"], "m");
    let next = conversations::update(
        &c.with_now("2026-10-29T01:00:00.000Z"),
        &w,
        id,
        &json!({"readAt":"2026-10-29T01:00:00.000Z"}),
    )
    .unwrap();
    assert_eq!(next["updatedAt"], row["updatedAt"]);
    let archived =
        conversations::update(&c, &w, id, &json!({"pinned":true,"archived":true})).unwrap();
    assert_eq!(archived["pinned"], false);
    assert_eq!(archived["archiveRecord"]["reason"], "manual");
    assert!(conversations::list(&c, &w, "exclude").unwrap().is_empty());
    assert_eq!(conversations::list(&c, &w, "only").unwrap().len(), 1);
    let restored = conversations::update(&c, &w, id, &json!({"archived":false})).unwrap();
    assert!(restored["archiveRecord"].is_null());
}
#[test]
fn typed_import_title_and_key_remain_utf16_after_reopen() {
    let (_t, c, w) = setup();
    let request = CreateConversation {
        workspace_id: w.clone(),
        title: JsString::from_units(vec![65, 0xd800, 66]),
        idempotency_key: JsString::from_units(vec![0xdfff]),
        forked_from_conversation_id: None,
        forked_at: None,
    };
    let created = conversations::create_import(&c, &request).unwrap();
    let repeated = conversations::create_import(&c, &request).unwrap();
    assert_eq!(created.id, repeated.id);
    assert_eq!(
        conversations::get_import(&c, &w, &created.id)
            .unwrap()
            .unwrap()
            .title
            .units(),
        &[65, 0xd800, 66]
    );
    let root = c.metadata_root(&w, "workspace.read").unwrap();
    assert!(
        std::fs::read_to_string(root.join(".creator/conversations.json"))
            .unwrap()
            .contains("A\\ud800B")
    );
}
#[test]
fn summary_keyset_paging_and_optimistic_archive_conflict() {
    let (_t, c, w) = setup();
    for i in 0..7 {
        conversations::create(
            &c,
            &w,
            &json!({"title":format!("Task {i}"),"idempotencyKey":format!("k{i}")}),
        )
        .unwrap();
    }
    let first = conversations::page(&c, &w, "include", 3, None).unwrap();
    let cursor = first["nextCursor"].as_str().unwrap();
    let second = conversations::page(&c, &w, "include", 3, Some(cursor)).unwrap();
    let first_ids = first["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(second["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| !first_ids.contains(&r["id"].as_str().unwrap())));
    let id = first_ids[0];
    let e = conversations::update(
        &c,
        &w,
        id,
        &json!({"archived":true,"expectedUpdatedAt":"2025-01-01T00:00:00.000Z"}),
    )
    .unwrap_err();
    assert_eq!(e.status, 409);
    assert!(conversations::page(&c, &w, "include", 3, Some("bad!")).is_err());
}
#[test]
fn summary_defaults_match_actual_typescript_schema() {
    let (_t, c, w) = setup();
    let created = conversations::create(&c, &w, &json!({})).unwrap();
    // What the Node schema filled in for a row with only its required fields.
    let expected = json!({
        "id":created["id"],"workspaceId":w,"title":"New conversation","pinned":false,"archived":false,
        "createdAt":c.projects.now,"updatedAt":c.projects.now,
        "lastRunId":null,"lastActivityId":null,"lastActivityOrder":null,"lastRunFailed":false,"readAt":null,
        "modelId":null,"reasoningEffort":null,"permissionMode":null,"automationProvenance":null,
        "internalVoiceParentConversationId":null,"archiveRecord":null,"projectlessTaskBinding":null,
        "deletedAt":null,"forkedFromConversationId":null,"forkedFromRunId":null,"forkedFromMessageId":null,
        "forkedAt":null,"titleSource":"default",
    });
    assert_eq!(created, expected);
}

#[test]
fn titles_respect_user_choice_and_internal_voice_rows_stay_hidden() {
    let (_t, c, w) = setup();
    let row = conversations::create(&c, &w, &json!({"reasoningEffort":"provider_future_effort"}))
        .unwrap();
    let id = row["id"].as_str().unwrap();
    assert_eq!(row["reasoningEffort"], "provider_future_effort");
    assert_eq!(
        conversations::title_from_prompt("\n# `Build` a clearer menu!\nignore"),
        Some("Build a clearer menu".into())
    );
    let prompt = conversations::auto_title(&c, &w, id, "Build a clearer menu!")
        .unwrap()
        .unwrap();
    let prompt: Value = serde_json::from_str(&prompt).unwrap();
    assert_eq!(prompt["titleSource"], "prompt");
    let generated =
        conversations::apply_generated_title(&c, &w, id, &JsString::from("Menu improvement"))
            .unwrap()
            .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&generated).unwrap()["titleSource"],
        "generated"
    );
    conversations::update(&c, &w, id, &json!({"title":"My title"})).unwrap();
    assert!(
        conversations::apply_generated_title(&c, &w, id, &JsString::from("Late title"))
            .unwrap()
            .is_none()
    );
    let voice = "cwv_00000000-0000-4000-8000-000000000001";
    conversations::create_internal_voice(&c, &w, voice, id, "voice-model").unwrap();
    assert_eq!(conversations::list(&c, &w, "include").unwrap().len(), 1);
    assert!(conversations::get(&c, &w, voice).unwrap().is_some());
}

#[test]
fn raw_patch_preserves_existing_utf16_title_and_accepts_a_raw_utf16_rename() {
    let (_t, c, w) = setup();
    let input = CreateConversation {
        workspace_id: w.clone(),
        title: JsString::from_units(vec![65, 0xd800, 66]),
        idempotency_key: "raw-patch".into(),
        forked_from_conversation_id: None,
        forked_at: None,
    };
    let created = conversations::create_import(&c, &input).unwrap();
    let read = conversations::update_raw(
        &c,
        &w,
        &created.id,
        r#"{"readAt":"2026-10-29T00:00:00.000Z"}"#,
    )
    .unwrap();
    assert!(read.contains(r#""title":"A\ud800B""#));
    assert_eq!(
        conversations::get_import(&c, &w, &created.id)
            .unwrap()
            .unwrap()
            .title,
        input.title
    );
    let renamed=conversations::update_raw(&c,&w,&created.id,r#"{"title":"New\udfff","modelId":"future:model","reasoningEffort":"provider_future_effort","permissionMode":"full"}"#).unwrap();
    assert!(renamed.contains(r#""title":"New\udfff""#));
    let title = conversations::get_import(&c, &w, &created.id)
        .unwrap()
        .unwrap()
        .title;
    assert_eq!(title.units(), &[78, 101, 119, 0xdfff]);
    let disk = std::fs::read_to_string(
        c.creator_root(&w, "workspace.read")
            .unwrap()
            .join("conversations.json"),
    )
    .unwrap();
    assert!(disk.contains(r#""title": "New\udfff""#));
}

/// Older versions took a project off the list and kept its chats on disk; an archived one cannot
/// come back into a project that is not there.
#[test]
fn an_archived_chat_stays_archived_once_its_project_left_the_list() {
    let (_t, c, w) = setup();
    let id = conversations::create(&c, &w, &json!({"title":"Preserved"})).unwrap()["id"].as_str().unwrap().to_owned();
    conversations::update(&c, &w, &id, &json!({"archived":true})).unwrap();
    let ledger = c.creator_root(&w, "workspace.read").unwrap().join("conversations.json");
    let before = std::fs::read(&ledger).unwrap();
    let marker = json!({"workspaceId":w,"tenantId":"local-dev","removedAt":"2026-08-28T10:00:00.000Z",
        "removedBy":"local-user","note":"Project files are preserved on disk."});
    std::fs::write(c.projects.workspace_dir(&w).unwrap().join("registry-removed.json"), marker.to_string()).unwrap();
    let refused = conversations::update(&c, &w, &id, &json!({"archived":false})).unwrap_err();
    assert_eq!((refused.status, refused.code.as_str()), (409, "archive_project_removed"));
    assert_eq!(std::fs::read(&ledger).unwrap(), before);
}
