use crate::{conversations, messages, search, Context};
use serde_json::json;
use std::{fs, path::Path};

fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for file in fs::read_dir(from).unwrap() {
        let file = file.unwrap();
        let target = to.join(file.file_name());
        if file.file_type().unwrap().is_dir() {
            copy_tree(&file.path(), &target);
        } else {
            fs::copy(file.path(), target).unwrap();
        }
    }
}

fn seed(ctx: &Context, wid: &str, marker: &str) -> String {
    let chat = conversations::create(ctx, wid, &json!({"title":marker})).unwrap();
    let cid = chat["id"].as_str().unwrap();
    let message = serde_json::from_value(json!({
        "conversationId":cid, "id":format!("message-{cid}"), "role":"user", "title":"You",
        "body":marker, "createdAt":"2026-12-11T22:00:00.000Z"
    }))
    .unwrap();
    messages::append(ctx, wid, cid, &[message], messages::AppendAuthority::Client).unwrap();
    assert_eq!(
        search::search(ctx, wid, marker, 20, None).unwrap()["totalMatches"],
        1
    );
    cid.to_owned()
}

#[test]
fn restored_workspace_cannot_resurrect_a_deleted_conversation() {
    let (dir, ctx, wid) = conversations::test_fixture();
    let marker = format!("ERASE{}", uuid::Uuid::new_v4().simple());
    let gone = seed(&ctx, &wid, &marker);
    let live = seed(&ctx, &wid, "survivingconversation");
    let creator = ctx.creator_root(&wid, "workspace.read").unwrap();
    let backup = dir.path().join("old-snapshot");
    copy_tree(&creator, &backup);
    let summary = fs::read(backup.join("conversations.json")).unwrap();
    let index = fs::read(backup.join("conversation-search-v1.sqlite")).unwrap();
    super::erase::erase(&ctx, &wid, &gone).unwrap();
    assert_eq!(messages::list(&ctx, &wid, &gone).unwrap_err().status, 410);
    let projects = ctx.projects.clone();
    drop(ctx);
    fs::rename(&creator, dir.path().join("after-delete")).unwrap();
    copy_tree(&backup, &creator);
    for _ in 0..2 {
        let fresh = Context::new(projects.clone());
        assert_eq!(
            search::search(&fresh, &wid, &marker, 20, None).unwrap()["totalMatches"],
            0
        );
        assert!(!conversations::raw_list(&fresh, &wid, "include")
            .unwrap()
            .contains(&marker));
        assert_eq!(
            conversations::get_import(&fresh, &wid, &gone)
                .unwrap_err()
                .status,
            410
        );
        assert_eq!(messages::list(&fresh, &wid, &gone).unwrap_err().status, 410);
        assert_eq!(messages::list(&fresh, &wid, &live).unwrap().len(), 1);
        assert_eq!(
            search::search(&fresh, &wid, "survivingconversation", 20, None).unwrap()
                ["totalMatches"],
            1
        );
        assert!(super::deletion::deleted_by_project(&fresh)[&wid].contains(&gone));
        // Visibility is distinct from retention. The restored summary and
        // original backup still contain the synthetic text. The active search
        // database no longer contains any message row for the deleted chat.
        assert_eq!(
            fs::read(backup.join("conversations.json")).unwrap(),
            summary
        );
        assert_eq!(
            fs::read(backup.join("conversation-search-v1.sqlite")).unwrap(),
            index
        );
        assert!(fs::read_to_string(creator.join("conversations.json"))
            .unwrap()
            .contains(&marker));
        let db = rusqlite::Connection::open_with_flags(
            creator.join("conversation-search-v1.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let count = |id: &str| {
            db.query_row(
                "SELECT count(*) FROM messages WHERE conversation=?1",
                [id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        assert_eq!((count(&gone), count(&live)), (0, 1));
        assert!(fs::read_to_string(backup.join("conversations.json"))
            .unwrap()
            .contains(&marker));
    }
}

#[test]
fn locked_index_never_returns_deleted_hits_or_counts() {
    let (_dir, ctx, wid) = conversations::test_fixture();
    let marker = format!("ERASE{}", uuid::Uuid::new_v4().simple());
    let gone = seed(&ctx, &wid, &marker);
    let live = seed(&ctx, &wid, "survivingconversation");
    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
        &ctx.projects,
        &root,
        ".creator/conversation-search-v1.sqlite.lock",
        "conversation_search_lock_held",
    )
    .unwrap();
    super::erase::erase(&ctx, &wid, &gone).unwrap();
    let fresh = Context::new(ctx.projects.clone());
    let hidden = search::search(&fresh, &wid, &marker, 20, None).unwrap();
    assert_eq!(hidden["totalMatches"], 0);
    assert!(!hidden.to_string().contains(&marker));
    let kept = search::search(&fresh, &wid, "survivingconversation", 20, None).unwrap();
    assert_eq!(kept["totalMatches"], 1);
    assert!(kept.to_string().contains(&live));
    lease.finish().unwrap();
    assert_eq!(
        search::search(&fresh, &wid, &marker, 20, None).unwrap()["totalMatches"],
        0
    );
}

#[test]
fn deferred_cleanup_rechecks_shared_attachments_and_ignores_unrelated_paths() {
    let (dir, ctx, wid) = conversations::test_fixture();
    let gone = seed(&ctx, &wid, "deletedattachment");
    super::erase::erase(&ctx, &wid, &gone).unwrap();
    let creator = ctx.creator_root(&wid, "workspace.read").unwrap();
    let file = creator.join("chat-attachments/a/shared.png");
    let outside = dir
        .path()
        .join("unrelated/.creator/chat-attachments/a/other.png");
    for path in [&file, &outside] {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"preserve").unwrap();
    }
    super::erase::queue_pending(
        &ctx,
        &[
            file.canonicalize().unwrap(),
            outside.canonicalize().unwrap(),
        ],
    )
    .unwrap();
    assert!(ctx
        .projects
        .profile_dir
        .join("pending-conversation-erase.json")
        .exists());
    let other = creator.join("conversation-messages-v2/default/fork");
    fs::create_dir_all(&other).unwrap();
    fs::write(
        other.join("0001.json"),
        r#"{"attachments":[{"path":".creator/chat-attachments/a/shared.png"}]}"#,
    )
    .unwrap();
    let fresh = Context::new(ctx.projects.clone());
    super::erase::retry_pending(&fresh).unwrap();
    assert!(file.is_file() && outside.is_file());
}

#[test]
fn text_mention_is_not_an_attachment_or_a_directory_grant() {
    let (_dir, ctx, wid) = conversations::test_fixture();
    let cid = seed(&ctx, &wid, ".creator/chat-attachments/a");
    let file = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("chat-attachments/a/other.png");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"keep").unwrap();
    super::erase::erase(&ctx, &wid, &cid).unwrap();
    assert!(file.is_file());
}

#[cfg(windows)]
#[test]
fn provider_home_junction_cannot_redirect_cleanup_outside_the_profile() {
    use std::os::windows::process::CommandExt;
    let (dir, ctx, wid) = conversations::test_fixture();
    let gone = "test-chat";
    let outside = dir.path().join("another-app/claude-local-sessions");
    let other = outside.join("a".repeat(64));
    fs::create_dir_all(&other).unwrap();
    fs::create_dir_all(&ctx.projects.profile_dir).unwrap();
    let owner = json!({"identity":[wid,gone,"model","endpoint"]});
    fs::write(
        other.join("codevalanche-local-session.json"),
        owner.to_string(),
    )
    .unwrap();
    let link = ctx.projects.profile_dir.join("claude-local-sessions");
    let created = std::process::Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .current_dir(dir.path())
        .arg(r"profile\claude-local-sessions")
        .arg(r"another-app\claude-local-sessions")
        .creation_flags(0x08000000)
        .output()
        .unwrap();
    assert!(created.status.success(), "{created:?}");
    let candidates = super::elsewhere::homes_of(&ctx, &wid, gone);
    fs::remove_dir(&link).unwrap();
    assert!(
        candidates.is_empty(),
        "a redirected parent cannot grant cleanup"
    );
    assert!(other.is_dir());
}

#[test]
fn restored_or_late_draft_never_revives_a_permanently_deleted_chat() {
    use codevalanche_projects::studio::ui;
    let (_dir, ctx, wid) = conversations::test_fixture();
    let deleted = seed(&ctx, &wid, "deletedDraftChat");
    let live = seed(&ctx, &wid, "keptDraftChat");
    let m = ctx.projects.manifest(&wid).unwrap();
    let marker = format!("ERASE{}", uuid::Uuid::new_v4().simple());
    let save = |cid: &str, body: &str, at: &str| {
        ui::handle(
            &ctx.projects,
            &m,
            "PATCH",
            &json!({
                "conversationId":cid, "composerDraft":{"body":body,"updatedAt":at}
            }),
        )
        .unwrap()
    };
    save(&live, "keep-draft", "2026-10-10T00:00:00.000Z");
    save(&deleted, &marker, "2026-10-11T00:00:00.000Z");
    let creator = ctx.creator_root(&wid, "workspace.read").unwrap();
    let file = creator.join("studio-ui-state.json");
    let original = fs::read(&file).unwrap();
    super::erase::erase(&ctx, &wid, &deleted).unwrap();
    fs::write(&file, original).unwrap();
    fs::write(creator.join("studio-ui-choices.json"), "{}").unwrap();
    let restored = ui::read(&ctx.projects, &m).unwrap();
    assert!(
        !restored.to_string().contains(&marker),
        "do not wait for startup cleanup"
    );
    assert_eq!(restored["composerDrafts"][&live]["body"], "keep-draft");
    assert_eq!(super::elsewhere::sweep(&ctx).drafts, 1);
    let response = save(&deleted, &marker, "2026-12-12T10:00:00.000Z");
    assert!(response["composerDrafts"].get(&deleted).is_none());
    assert!(!fs::read_to_string(&file).unwrap().contains(&marker));
    assert!(fs::read_to_string(file).unwrap().contains("keep-draft"));
}

#[test]
fn managed_attachments_follow_ids_and_keep_shared_or_queued_assets() {
    use crate::attachments;
    let (_dir, ctx, wid) = conversations::test_fixture();
    let gone = seed(&ctx, &wid, "goneattachment");
    let kept = seed(&ctx, &wid, "keptattachment");
    let upload = |name| {
        attachments::upload(&ctx, &wid, &json!({
        "batchId":"sample", "fileName":name, "mimeType":"text/plain", "contentBase64":"c2FtcGxl"
    })).unwrap()
    };
    let private = upload("private.txt");
    let shared = upload("shared.txt");
    let queued = upload("queued.txt");
    let unrelated = upload("unrelated.txt");
    let attach = |cid: &str, files: serde_json::Value| {
        let msg = serde_json::from_value(json!({
            "conversationId":cid, "id":format!("files-{cid}"), "role":"user", "title":"You",
            "body":"Uploads", "createdAt":"2026-12-11T22:00:01.000Z", "attachments":files
        }))
        .unwrap();
        messages::append(&ctx, &wid, cid, &[msg], messages::AppendAuthority::Client).unwrap();
    };
    attach(&gone, json!([private, shared, queued]));
    attach(&kept, json!([shared]));
    let creator = ctx.creator_root(&wid, "workspace.read").unwrap();
    attachments::disk::write_json(
        &creator,
        "prompt-queues/keep.json",
        &json!({"rows":[{"payload":{"attachments":[queued]}}]}),
    )
    .unwrap();
    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let index = || {
        attachments::disk::read_json(&creator, "chat-attachments/index.json")
            .unwrap()
            .unwrap()
    };
    let original = index();
    let file = root.join(
        original["attachments"][0]["assetRelativePath"]
            .as_str()
            .unwrap(),
    );
    assert!(file.is_file());
    let erased = super::erase::erase(&ctx, &wid, &gone).unwrap();
    for row in [shared, queued, unrelated] {
        let asset = attachments::read(&ctx, &wid, row["id"].as_str().unwrap(), None).unwrap();
        assert_eq!(asset.bytes, b"sample");
    }
    assert_eq!(erased.attachments, 1);
    assert!(!file.exists());
    assert_eq!(
        index()["attachments"],
        json!(&original["attachments"].as_array().unwrap()[1..])
    );
}

/// 25 Dec 2026: with the disk busy, another save of the same project kept the list for more than two seconds and a
/// new conversation was refused (500, `conversation_index_lock_held`).
#[test]
fn a_new_conversation_waits_for_a_slow_save_of_the_list() {
    let (_dir, ctx, wid) = conversations::test_fixture();
    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let slow = codevalanche_projects::files::lease::DirectoryLease::acquire(
        &ctx.projects, &root, ".creator/conversations.json.lock", "held",
    )
    .unwrap();
    std::thread::scope(|scope| {
        let (answer, answered) = std::sync::mpsc::channel();
        let (ctx, wid) = (&ctx, &wid);
        scope.spawn(move || answer.send(conversations::create(ctx, wid, &json!({"title":"Second"}))));
        let early = answered.recv_timeout(std::time::Duration::from_secs(3));
        assert!(early.is_err(), "it still waits after three seconds: {early:?}");
        slow.finish().unwrap();
        answered.recv().unwrap().unwrap();
    });
    assert_eq!(conversations::list(&ctx, &wid, "include").unwrap().len(), 1);
}
