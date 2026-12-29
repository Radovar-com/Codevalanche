use super::*;
use codevalanche_conversations::{conversations, messages, Context};
use codevalanche_projects::pages;

fn host(fixture: &Fixture) -> ProjectsContext {
    ProjectsContext {
        tenant_id: "local-dev".into(), owner_id: "local-user".into(),
        authorization: Some(Arc::new(Admin)), ..fixture.base.clone()
    }
}

fn get(handler: &Artifacts, id: &str, query: &str) -> (u16, Value) {
    let path = format!("/api/codevalanche/workspaces/{id}/artifacts?expectedWorkspaceId={id}&{query}");
    let (status, _, bytes) = serve(handler, Method::GET, &path, b"", "local-dev");
    (status, serde_json::from_slice(&bytes).unwrap())
}

fn read(handler: &Artifacts, id: &str, query: &str) -> Value {
    let (status, value) = get(handler, id, query);
    assert_eq!(status, 200, "{value}");
    assert_eq!(value["workspaceId"], id);
    value
}

fn conditional(value: &Value) -> String {
    format!("recordedMedia=1&ifMediaRevision={}", value["mediaRevision"].as_str().expect("verified media revision"))
}

fn publish(ctx: &ProjectsContext, id: &str, root: &Path) {
    std::fs::write(root.join("report.html"), "<h1>Project results</h1>").unwrap();
    let args = json!({"title":"Project results","path":"report.html"});
    pages::publish(ctx, id, "chat", "codex", "run-01", "call-01", root, args.as_object().unwrap()).unwrap();
}

fn write_messages(ctx: &ProjectsContext, id: &str, chat: Option<&str>, start: usize, count: usize) -> String {
    let context = Context::new(ctx.clone());
    let chat = chat.map(str::to_owned).unwrap_or_else(|| {
        conversations::create(&context, id, &json!({"title":"Writer"})).unwrap()["id"].as_str().unwrap().to_owned()
    });
    let rows = (start..start + count).map(|i| json!({
        "id":format!("answer-{i}"), "conversationId":chat, "role":"assistant",
        "title":"Writer","body":"Synthetic report. ".repeat(64), "runId":format!("run-{i}"),
        "createdAt":format!("2026-11-04T09:00:{i:02}.000Z")
    })).collect::<Vec<_>>();
    messages::append_raw(&context, id, &chat, &json!(rows).to_string(), messages::AppendAuthority::Runtime).unwrap();
    chat
}

fn left(ctx: &ProjectsContext, id: &str, root: &Path, chat: &str, at: u64, change: &str) {
    pages::record_file_scopes(ctx, id, chat, "run-0", root, &json!({
        "status":"complete","updatedAtMs":at,"changes":[{"kind":change,"path":"map.pdf"}]
    })).unwrap();
}

#[test]
fn broken_history_leaves_pages_readable_and_is_retried() {
    let f = fixture();
    publish(&host(&f), &f.workspace, &f.root);
    let handler = Artifacts::new(f.base.clone());
    let id = &f.workspace;
    let valid = read(&handler, id, "recordedMedia=1");
    let history = f.metadata.join(".creator/assistant-history.json");
    std::fs::write(&history, "{").unwrap();
    media::take_reads();
    let only = read(&handler, id, "includePages=only");
    assert_eq!(only["pages"][0]["title"], "Project results");
    assert_eq!(only["documents"], json!([]));
    assert_eq!(media::take_reads(), (0, 0));
    assert_eq!(get(&handler, id, "includePages=1").0, 400);
    assert_eq!(get(&handler, id, &conditional(&valid)).0, 400);
    std::fs::remove_file(history).unwrap();
    let recovered = read(&handler, id, "recordedMedia=1");
    assert_eq!(recovered["documents"], json!([]));
    assert_eq!(read(&handler, id, &conditional(&recovered))["unchanged"], true);
    std::fs::write(f.metadata.join(".creator/conversation-messages.json"), "{").unwrap();
    assert_eq!(get(&handler, id, &conditional(&recovered)).0, 400);
    assert_eq!(read(&handler, id, "includePages=only")["pages"], only["pages"]);
}

#[test]
fn only_a_published_change_reloads_media_including_scopes_later_than_messages() {
    let f = fixture();
    let ctx = host(&f);
    let id = &f.workspace;
    let chat = write_messages(&ctx, id, None, 0, 2);
    std::fs::write(f.root.join("map.pdf"), b"map").unwrap();
    let handler = Artifacts::new(f.base.clone());
    let first = read(&handler, id, "recordedMedia=1");
    assert_eq!(first["documents"], json!([]), "a file on disk alone isn't a record");
    media::take_reads();
    assert_eq!(read(&handler, id, &conditional(&first))["unchanged"], true);
    assert_eq!(media::take_reads(), (0, 0));
    left(&ctx, id, &f.root, &chat, 100, "created");
    let second = read(&handler, id, &conditional(&first));
    assert_eq!(second["documents"][0]["path"], "map.pdf");
    assert_eq!(media::take_reads(), (1, 2));
    write_messages(&ctx, id, Some(&chat), 2, 1);
    let third = read(&handler, id, &conditional(&second));
    assert_ne!(third["mediaRevision"], second["mediaRevision"]);
    assert_eq!(media::take_reads(), (1, 3));
    let other = write_messages(&ctx, id, None, 0, 1);
    assert_ne!(chat, other);
    let fourth = read(&handler, id, &conditional(&third));
    assert_eq!(media::take_reads(), (1, 4));
    left(&ctx, id, &f.root, &chat, 101, "deleted");
    assert_eq!(read(&handler, id, &conditional(&fourth))["documents"], json!([]));
}

#[test]
fn media_revalidates_current_copy_file_and_admission_before_reuse() {
    let f = fixture();
    let ctx = host(&f);
    let id = &f.workspace;
    let history = f.metadata.join(".creator/assistant-history.json");
    let set = |path: &str| pfs::write_json(&history, &json!({"workspaceId":id,
        "turns":[turn(path,"2026-11-04T09:00:00.000Z")]})).unwrap();
    set("map.png");
    std::fs::write(f.root.join("map.png"), b"project").unwrap();
    let handler = Artifacts::new(f.base.clone());
    let first = read(&handler, id, "recordedMedia=1");
    assert_eq!(first["documents"][0]["size"], 7);
    let copy = codevalanche_projects::git::owned_worktree_path(&ctx, &registry::read_manifest_raw(&ctx, id).unwrap(), "conv-a");
    std::fs::create_dir_all(&copy).unwrap();
    std::fs::write(copy.join(".git"), "gitdir: fixture").unwrap();
    std::fs::write(copy.join("map.png"), b"copy").unwrap();
    let second = read(&handler, id, &conditional(&first));
    assert_eq!(second["documents"][0]["fromAgentCopy"], true);
    assert_eq!(second["documents"][0]["size"], 4);
    std::fs::remove_file(copy.join("map.png")).unwrap();
    let gone = read(&handler, id, &conditional(&second));
    assert_eq!(gone["documents"][0]["missing"], true);
    let modified = std::fs::metadata(&history).unwrap().modified().unwrap();
    set("new.pdf");
    std::fs::OpenOptions::new().write(true).open(&history).unwrap().set_modified(modified).unwrap();
    std::fs::write(copy.join("new.pdf"), b"report").unwrap();
    let changed = read(&handler, id, &conditional(&gone));
    assert_eq!(changed["documents"][0]["path"], "new.pdf", "replacement at the old timestamp");
    let query = conditional(&changed);
    let route = format!("/api/codevalanche/workspaces/{id}/artifacts?expectedWorkspaceId={id}&{query}");
    assert_ne!(serve(&handler, Method::GET, &route, b"", "acct-0000000000000000").0, 200);
    let other = Artifacts::new(f.base.clone());
    assert_eq!(read(&other, id, &query)["documents"], changed["documents"]);
    assert_eq!(get(&handler, id, &format!("{query}&path=map.png")).0, 400);
}

#[test]
fn first_visit_keeps_the_same_pages_and_recorded_files_across_chats() {
    let f = fixture();
    let ctx = host(&f);
    let id = &f.workspace;
    let handler = Artifacts::new(f.base.clone());
    assert_eq!(read(&handler, id, "includePages=only")["pages"], json!([]));
    let empty = read(&handler, id, "recordedMedia=1");
    assert_eq!(empty["documents"], json!([]));
    publish(&ctx, id, &f.root);
    let first = write_messages(&ctx, id, None, 0, 1);
    left(&ctx, id, &f.root, &first, 101, "created");
    let other = write_messages(&ctx, id, None, 1, 1);
    let attachment = |name: &str, origin: &str| json!({
        "id":name,"fileName":name,"kind":"image","mimeType":"image/png",
        "sizeBytes":5,"origin":origin,"sourcePath":name
    });
    let row = json!({
        "id":"result-attachment","conversationId":other,"role":"assistant",
        "title":"Editor","body":"A long note with a map. ".repeat(512),
        "runId":"run-with-map","createdAt":"2026-11-04T09:00:02.000Z",
        "attachments":[attachment("view.png","agent"),attachment("private.png","user")]
    });
    messages::append_raw(&Context::new(ctx), id, &other, &json!([row]).to_string(), messages::AppendAuthority::Runtime).unwrap();
    for path in ["map.pdf", "view.png", "private.png", "unrecorded.png"] {
        std::fs::write(f.root.join(path), b"local").unwrap();
    }
    let full = read(&handler, id, "includePages=1");
    let only = read(&handler, id, "includePages=only");
    for key in ["pages", "pagesAtLimit", "boards", "canOpenExternally"] {
        assert_eq!(only[key], full[key], "{key}");
    }
    let media = read(&handler, id, &conditional(&empty));
    assert_eq!(media["documents"], full["documents"]);
    let docs = media["documents"].as_array().unwrap();
    assert_eq!(docs.len(), 2);
    assert!(docs.iter().any(|d| d["path"] == "map.pdf" && d["conversationId"] == first && d["agent"] == "Writer"));
    assert!(docs.iter().any(|d| d["path"] == "view.png" && d["conversationId"] == other && d["agent"] == "Editor"));
    assert_eq!(read(&handler, id, &conditional(&media))["unchanged"], true);

    // Reopen after removal. Keep the published page, but never its deleted
    // author or the attachment from the deleted message history.
    assert_eq!(only["pages"][0]["createdBy"]["conversationId"], "chat");
    let deleted = |chat: &str| json!({"conversationId":chat,"projectId":id,
        "deletedAt":"2026-11-04T10:00:00.000Z","runIds":[]});
    pfs::write_json(&f.metadata.join(".creator/archive-deletions.json"), &json!([deleted("chat"), deleted(&other)])).unwrap();
    let remaining = read(&handler, id, "includePages=only");
    assert_eq!(remaining["pages"].as_array().unwrap().len(), 1);
    assert_eq!(remaining["pages"][0]["createdBy"]["conversationId"], Value::Null);
    let files = read(&handler, id, &conditional(&media));
    assert_eq!(files["documents"].as_array().unwrap().len(), 1);
    assert_eq!(files["documents"][0]["path"], "map.pdf");
    let route = format!("/api/codevalanche/workspaces/{id}/artifacts?expectedWorkspaceId={id}&includePages=only");
    assert_ne!(serve(&handler, Method::GET, &route, b"", "acct-0000000000000000").0, 200);
}

#[test]
fn media_projection_preserves_the_serializer_boundary_for_unicode() {
    for body in [r#""plain""#, r#""\ud83c\udf0d""#, r#""\ud800""#] {
        let row: messages::Message = serde_json::from_str(&format!(
            r#"{{"id":"m","conversationId":"c","role":"assistant","title":"A","body":{body},"createdAt":"time","runId":"r"}}"#
        )).unwrap();
        let without_body = |mut value: Value| {
            value.as_object_mut().unwrap().remove("body");
            value
        };
        let full = serde_json::to_value(&row).ok().map(without_body);
        assert_eq!(media::message_fields(row).map(without_body), full);
    }
}

#[cfg(feature = "native-route-test-hooks")]
#[path = "artifacts_media_measure.rs"]
mod measure;
