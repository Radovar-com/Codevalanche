//! A deleted chat must not lend its old attachment ID to either byte reader
//! or to the native prompt selectors when an older workspace is restored.
use codevalanche_agent_runtime::http::metadata::attachments as native;
use codevalanche_conversations::{
    archive, attachments, conversations, messages, Context, ProjectsContext,
};
use serde_json::{json, Value};
use std::{fs, path::Path};

fn copy(from: &Path, to: &Path) {
    fs::create_dir(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn statuses(ctx: &Context, root: &Path, wid: &str, file: &Value) -> [u16; 6] {
    let id = file["id"].as_str().unwrap();
    let ids = [id.to_owned()];
    let body = json!({"attachmentIds":ids,"batchId":"sample","runId":"run_test","consume":false});
    let projects = &ctx.projects;
    let integrity = &native::NativeAttachmentIntegrity;
    // The phone reader can run before any Studio call reconciles the old ledger.
    [
        native::read_asset(projects, root, wid, id, integrity)
            .map(|(_, bytes)| {
                assert_eq!(bytes, b"sample");
                200
            })
            .unwrap_or_else(|e| e.status),
        native::read_material_summaries(projects, root, wid, "sample", "run_test", &ids)
            .map(|_| 200)
            .unwrap_or_else(|e| e.status),
        native::resolve_material(
            projects, root, wid, "sample", "run_test", &ids, None, None, integrity,
        )
        .map(|_| 200)
        .unwrap_or_else(|e| e.status),
        attachments::read(ctx, wid, id, None)
            .map(|asset| {
                assert_eq!(asset.bytes, b"sample");
                200
            })
            .unwrap_or_else(|e| e.status),
        attachments::summaries_for_run(ctx, wid, &body)
            .map(|_| 200)
            .unwrap_or_else(|e| e.status),
        attachments::resolve_for_run(ctx, wid, &body)
            .map(|_| 200)
            .unwrap_or_else(|e| e.status),
    ]
}

#[test]
fn old_workspace_cannot_serve_a_deleted_chats_private_upload() {
    let parent = std::env::var_os("FN3_TEST_ROOT").expect("owned FN3_TEST_ROOT");
    let tmp = tempfile::Builder::new()
        .prefix("restore-")
        .tempdir_in(parent)
        .unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: tmp.path().join("projects"),
        profile_dir: tmp.path().join("profile"),
        home_dir: tmp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-12-12T12:00:00.000Z".into(),
        authorization: None,
    });
    let project = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Synthetic restore"}),
    )
    .unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let root = ctx.metadata_root(wid, "workspace.read").unwrap();
    let creator = root.join(".creator");
    let upload = |name| {
        attachments::upload(&ctx, wid, &json!({
        "batchId":"sample", "fileName":name, "mimeType":"text/plain", "contentBase64":"c2FtcGxl"
    })).unwrap()
    };
    let private = upload("private.txt");
    let shared = upload("shared.txt");
    let queued = upload("queued.txt");
    let unrelated = upload("unrelated.txt");
    let chat = |title, files: Value| {
        let row = conversations::create(&ctx, wid, &json!({"title":title})).unwrap();
        let cid = row["id"].as_str().unwrap();
        let message = serde_json::from_value(json!({
            "conversationId":cid,"id":format!("files-{cid}"),"role":"user","title":"You",
            "body":unrelated["id"],"createdAt":ctx.projects.now,"attachments":files
        }))
        .unwrap();
        messages::append(
            &ctx,
            wid,
            cid,
            &[message],
            messages::AppendAuthority::Client,
        )
        .unwrap();
        cid.to_owned()
    };
    let gone = chat("Gone", json!([private, shared, queued]));
    let live = chat("Live", json!([shared]));
    fs::create_dir_all(creator.join("prompt-queues")).unwrap();
    fs::write(
        creator.join("prompt-queues/test.json"),
        json!({"rows":[{"payload":{"attachments":[queued]}}]}).to_string(),
    )
    .unwrap();
    let backup = tmp.path().join("backup");
    copy(&creator, &backup);
    let index = "chat-attachments/index.json";
    let before = fs::read(backup.join(index)).unwrap();
    assert_eq!(statuses(&ctx, &root, wid, &private), [200; 6]);
    assert_eq!(
        archive::erase::erase(&ctx, wid, &gone).unwrap().attachments,
        1
    );
    assert_eq!(statuses(&ctx, &root, wid, &private), [404; 6]);
    fs::rename(&creator, tmp.path().join("current")).unwrap();
    copy(&backup, &creator);
    for _ in 0..2 {
        let fresh = Context::new(ctx.projects.clone());
        assert_eq!(statuses(&fresh, &root, wid, &private), [404; 6]);
        for item in [&shared, &queued, &unrelated] {
            assert_eq!(statuses(&fresh, &root, wid, item), [200; 6]);
        }
        assert_eq!(messages::list(&fresh, wid, &gone).unwrap_err().status, 410);
        assert_eq!(messages::list(&fresh, wid, &live).unwrap().len(), 1);
        assert_eq!(fs::read(creator.join(index)).unwrap(), before);
        assert_eq!(fs::read(backup.join(index)).unwrap(), before);
    }
    // A reference in an actual live message must be checked afresh. Losing
    // the queue's only reference must not leave a cached access decision.
    fs::rename(
        creator.join("prompt-queues"),
        tmp.path().join("saved-queue"),
    )
    .unwrap();
    assert_eq!(statuses(&ctx, &root, wid, &queued), [404; 6]);
    assert_eq!(statuses(&ctx, &root, wid, &shared), [200; 6]);

    // Older backups may identify a file by path only. Its hold protects
    // storage, but cannot by itself authorize a new reader.
    fs::rename(
        creator.join("conversation-messages-v2"),
        tmp.path().join("v2"),
    )
    .unwrap();
    let mut doc: Value = serde_json::from_slice(&before).unwrap();
    let rows = doc["attachments"].as_array_mut().unwrap();
    let asset = rows.iter_mut().find(|r| r["id"] == private["id"]).unwrap();
    asset["acceptedSnapshotHold"] = json!({"runId":"old_run","digest":"a".repeat(64)});
    let path = asset["assetRelativePath"].clone();
    fs::write(creator.join(index), doc.to_string()).unwrap();
    let v1 = json!({"workspaceId":wid,"messages":[
        {"conversationId":gone,"attachments":[{"path":path},shared]},
        {"conversationId":live,"attachments":[shared]}
    ]});
    fs::write(creator.join("conversation-messages.json"), v1.to_string()).unwrap();
    assert_eq!(statuses(&ctx, &root, wid, &private), [404; 6]);
    assert_eq!(statuses(&ctx, &root, wid, &shared), [200; 6]);
    assert_eq!(fs::read(backup.join(index)).unwrap(), before);
}
