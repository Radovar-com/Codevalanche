use codevalanche_conversations::{activity_context, conversations, messages, Context};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
fn fixture() -> (tempfile::TempDir, Context, String, String) {
    let parent = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").expect("set FN4_TEST_ROOT"));
    fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let seq = AtomicU64::new(1);
    let ctx = Context {
        projects: ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "account-a".into(),
            now: "2026-10-29T01:00:00.000Z".into(),
            authorization: None,
        },
        ids: Arc::new(move || {
            format!(
                "00000000-0000-4000-8000-{:012}",
                seq.fetch_add(1, Ordering::SeqCst)
            )
        }),
    };
    let wid = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"FN4 context fixture"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let cid = conversations::create(&ctx, &wid, &json!({"title":"Activity"})).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (temp, ctx, wid, cid)
}
#[test]
fn activity_cas_reopens_and_utf16_marker_keeps_split_surrogate() {
    let (_temp, ctx, wid, cid) = fixture();
    let row:messages::Message=serde_json::from_str(&format!(r#"{{"id":"message-1","conversationId":{},"role":"assistant","title":"A title","body":"a\ud83d\ude00z","createdAt":"2026-10-29T01:00:00.000Z"}}"#,serde_json::to_string(&cid).unwrap())).unwrap();
    messages::append(&ctx, &wid, &cid, &[row], messages::AppendAuthority::Client).unwrap();
    let initial = activity_context::read(&ctx, &wid, &cid).unwrap();
    assert_eq!(initial.revision, 0);
    let changed=activity_context::mutate_raw(&ctx,&wid,&cid,r#"{"expectedRevision":0,"mutation":{"kind":"create_marker","markerId":"marker-1","messageId":"message-1","startOffset":1,"endOffset":2,"style":"highlight","color":"yellow"}}"#).unwrap();
    assert_eq!(changed.markers[0].marker.excerpt.units(), &[0xd83d]);
    assert!(changed.markers[0].available);
    let bytes = serde_json::to_string(&changed).unwrap();
    assert!(bytes.contains("\\ud83d"));
    let reopen = activity_context::read(&ctx.clone(), &wid, &cid).unwrap();
    assert_eq!(serde_json::to_string(&reopen).unwrap(), bytes);
    let conflict = activity_context::mutate_raw(
        &ctx,
        &wid,
        &cid,
        r#"{"expectedRevision":0,"mutation":{"kind":"set_notes","text":"stale"}}"#,
    )
    .unwrap_err();
    assert_eq!(conflict.status, 409);
    assert_eq!(conflict.details.unwrap()["currentRevision"], 1);
}
#[test]
fn activity_request_account_is_trusted_and_shape_is_strict() {
    let (_temp, ctx, wid, cid) = fixture();
    let result = activity_context::mutate_raw(
        &ctx,
        &wid,
        &cid,
        r#"{"expectedRevision":0,"mutation":{"kind":"set_notes","text":"private"}}"#,
    )
    .unwrap();
    assert_eq!(result.account_id, "account-a");
    assert!(activity_context::mutate_raw(&ctx,&wid,&cid,r#"{"accountId":"other","expectedRevision":1,"mutation":{"kind":"set_notes","text":"injected"}}"#).is_err());
    assert!(activity_context::mutate_raw(&ctx,&wid,&cid,r#"{"expectedRevision":1,"mutation":{"kind":"create_marker","messageId":"missing","startOffset":0,"endOffset":1,"style":"highlight","color":"yellow"}}"#).is_err());
    assert_eq!(
        activity_context::read(&ctx, &wid, &cid).unwrap().revision,
        1
    );
    assert_eq!(
        activity_context::mutate_raw(
            &ctx,
            &wid,
            &cid,
            r#"{"expectedRevision":0,"mutation":{"kind":"unknown"}}"#
        )
        .unwrap_err()
        .status,
        400
    );
    assert_eq!(
        activity_context::mutate_raw(
            &ctx,
            &wid,
            &cid,
            r#"{"expectedRevision":1,"mutation":{"kind":"update_pin","pinId":"pin","label":null}}"#
        )
        .unwrap_err()
        .status,
        400
    );
}

#[test]
fn activity_notes_pins_and_recap_keep_account_and_message_boundaries() {
    struct FixtureReader(String);
    impl codevalanche_projects::WorkspaceAuthorization for FixtureReader {
        fn authorize(
            &self,
            ctx: &ProjectsContext,
            manifest: &serde_json::Value,
            action: &str,
        ) -> codevalanche_projects::ProjectsResult<()> {
            assert_eq!(ctx.owner_id, "account-b");
            assert_eq!(manifest["id"].as_str(), Some(self.0.as_str()));
            assert_eq!(action, "workspace.read");
            Ok(())
        }
    }

    let (_temp, ctx, wid, cid) = fixture();
    let mutate = |revision, mutation| {
        let request = json!({"expectedRevision": revision, "mutation": mutation});
        activity_context::mutate_raw(&ctx, &wid, &cid, &request.to_string())
    };
    let instructions = mutate(0, json!({"kind":"set_project_instructions","text":"Prefer accessible controls."})).unwrap();
    let notes = mutate(instructions.revision, json!({"kind":"set_notes","text":"Follow up on keyboard navigation."})).unwrap();
    assert_eq!(notes.revision, 2);
    assert_eq!(serde_json::to_value(&notes.project_instructions).unwrap(), "Prefer accessible controls.");
    assert_eq!(serde_json::to_value(&notes.notes).unwrap(), "Follow up on keyboard navigation.");

    let path = ctx.creator_root(&wid, "workspace.read").unwrap().join("activity-context.json");
    let original = fs::read(&path).unwrap();
    let stored: serde_json::Value = serde_json::from_slice(&original).unwrap();
    assert_eq!(stored["schemaVersion"], 1);
    assert_eq!(stored["revision"], 2);
    assert_eq!(stored["accounts"].as_array().unwrap().len(), 1);
    let mut other = ctx.clone();
    other.projects.owner_id = "account-b".into();
    other.projects.authorization = Some(Arc::new(FixtureReader(wid.clone())));
    let other_notes = activity_context::read(&other, &wid, &cid).unwrap();
    assert_eq!(other_notes.account_id, "account-b");
    assert!(other_notes.project_instructions.is_empty());
    assert!(other_notes.notes.is_empty());
    let oversized = mutate(notes.revision, json!({"kind":"set_notes","text":"x".repeat(12_001)})).unwrap_err();
    assert_eq!(oversized.status, 400);
    assert_eq!(fs::read(&path).unwrap(), original);

    let body = "Keyboard navigation now works.";
    let row: messages::Message = serde_json::from_value(json!({
        "id":"message-1","conversationId":cid.as_str(),"role":"assistant",
        "title":"Implementation result","body":body,"createdAt":"2026-10-29T01:00:00.000Z",
        "runId":"activity-context-source-run"
    }))
    .unwrap();
    messages::append(&ctx, &wid, &cid, &[row], messages::AppendAuthority::Client).unwrap();
    let pinned = mutate(notes.revision, json!({"kind":"pin_message","messageId":"message-1"})).unwrap();
    let marked = mutate(pinned.revision, json!({
        "kind":"create_marker","markerId":"marker-1","messageId":"message-1",
        "startOffset":0,"endOffset":8,"style":"highlight","color":"yellow"
    })).unwrap();
    assert_eq!(pinned.pinned_messages[0].pin.message_id, "message-1");
    assert_eq!(serde_json::to_value(&pinned.pinned_messages[0].pin.label).unwrap(), "Implementation result");
    assert!(pinned.pinned_messages[0].available);
    assert_eq!(marked.markers[0].marker.id, "marker-1");
    assert_eq!(serde_json::to_value(&marked.markers[0].marker.excerpt).unwrap(), "Keyboard");
    assert!(marked.markers[0].available);

    let recap = mutate(marked.revision, json!({"kind":"refresh_recap"})).unwrap();
    assert_eq!(serde_json::to_value(&recap.recap).unwrap(), json!({
        "status":"ready","text":body,"sourceMessageId":"message-1","updatedAt":recap.updated_at
    }));
    messages::remove_runs(&ctx, &wid, &cid, &["activity-context-source-run".into()]).unwrap();
    let unavailable = activity_context::read(&ctx, &wid, &cid).unwrap();
    assert!(!unavailable.pinned_messages[0].available);
    assert!(!unavailable.markers[0].available);
    assert_eq!(mutate(recap.revision, json!({"kind":"pin_message","messageId":"missing"})).unwrap_err().status, 404);
    assert_eq!(activity_context::read(&ctx, &wid, &cid).unwrap().revision, recap.revision);
}
