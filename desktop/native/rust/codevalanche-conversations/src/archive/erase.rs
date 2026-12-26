//! Permanent delete (Maintainer, 13 Nov 2026): deleting a conversation erases
//! Codevalanche's own data for it — its row, its message store, the chat
//! attachments its messages carry, its search entries, the words typed in
//! it and never sent, its reactions and the Claude Code or Codex home the app kept for it in
//! its own profile (`elsewhere`). Only a tombstone
//! (its id, the time and its last run id; no content) stays, so other records
//! (Missions, peer messages, projections, search) resolve the id to "deleted"
//! instead of failing. This module works only under the workspace's `.creator`
//! and the app's profile. External provider histories stay with their owners.
use super::deletion::Tombstone;
use super::erase_attachments::{collect_attachments, erase_unshared, References};
use crate::imports::sources;
#[cfg(test)]
use super::deletion::tombstones;
use crate::{messages, Context, Result};
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Erased {
    /// Message store directories removed (one per store generation).
    pub message_stores: usize,
    /// Chat attachment files removed.
    pub attachments: usize,
    /// The row left the conversation index.
    pub row: bool,
    /// Words typed in it and never sent left the project's file.
    pub draft: bool,
    /// Claude Code and Codex homes the app kept for it in its own profile, removed.
    pub local_sessions: usize,
    /// Items Windows kept locked: left, logged and queued for a later erase.
    pub left_for_later: usize,
}

/// Writes the tombstone first (so every reader already sees "deleted"), then
/// erases the content. Running work must be stopped before (the route does).
pub fn erase(ctx: &Context, wid: &str, cid: &str) -> Result<Erased> {
    let cid = messages::normalize_id(cid);
    let root = ctx.metadata_root(wid, "workspace.read")?;
    // Raw read: a row whose title keeps a lone UTF-16 half answered 500 through `get`.
    let last_run = crate::conversations::live_last_run(ctx, wid, &cid)?
        .ok_or_else(|| crate::Error::new(404, "conversation_not_found", "Conversation not found."))?;
    tombstone(ctx, &root, wid, &cid, last_run)?;
    // From here the delete has happened: it never answers 500 (13 Nov 2026).
    Ok(erase_content(ctx, wid, &cid).unwrap_or_else(|e| {
        eprintln!("[codevalanche] permanent delete of {cid}: content left after the tombstone: {}", e.message);
        Erased::default()
    }))
}

/// The content only, for an id whose tombstone is already written (Settings › Archive › Delete).
///
/// After the tombstone the delete has happened: nothing here fails it. A
/// folder or file Windows keeps locked (an antivirus scan, an open preview) is
/// retried briefly, then left, logged and queued; [`retry_pending`] erases it
/// later (before the next delete, or on the archive beat).
pub fn erase_content(ctx: &Context, wid: &str, cid: &str) -> Result<Erased> {
    erase_content_with(ctx, wid, cid, &mut |path: &Path| remove_path(path), &mut std::thread::sleep)
}

pub(crate) fn erase_content_with(
    ctx: &Context,
    wid: &str,
    cid: &str,
    remove: &mut dyn FnMut(&Path) -> std::io::Result<()>,
    sleep: &mut dyn FnMut(std::time::Duration),
) -> Result<Erased> {
    let _ = retry_pending(ctx);
    if let Err(error)=codevalanche_projects::pages::detach_deleted_conversation(&ctx.projects,wid,cid) {
        eprintln!("[codevalanche] page author cleanup after a conversation deletion: {}",error.message);
    }
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let mut erased = Erased::default();
    let mut leftovers = Vec::new();
    let stores = messages::path(&root, ".creator/conversation-messages-v2", false)?;
    let key = messages::journal::key(cid);
    let mut attachments = References::default();
    if let Ok(entries) = std::fs::read_dir(&stores) {
        for entry in entries.flatten() {
            let dir = entry.path().join(&key);
            if !sources::source_kind(&entry.path(), true) || !sources::source_kind(&dir, true) {
                continue;
            }
            collect_attachments(&dir, &mut attachments);
            match remove_retrying(&dir, remove, sleep) {
                Ok(()) => erased.message_stores += 1,
                Err(_) => leftovers.push(dir),
            }
        }
    }
    erase_unshared(ctx, wid, &root, &std::collections::BTreeSet::from([key]), attachments, |file| {
        if remove_retrying(file, remove, sleep).is_ok() {
            erased.attachments += 1;
            return true;
        }
        leftovers.push(file.to_owned());
        false
    });
    for home in super::elsewhere::homes_of(ctx, wid, cid) {
        match remove_retrying(&home, remove, sleep) {
            Ok(()) => erased.local_sessions += 1,
            Err(_) => leftovers.push(home),
        }
    }
    if let Ok(file) = crate::reactions::file(&root, cid) {
        // Most chats have none: nothing to try, nothing to leave for later.
        if file.exists() && remove_retrying(&file, remove, sleep).is_err() {
            leftovers.push(file);
        }
    }
    if !leftovers.is_empty() {
        eprintln!(
            "[codevalanche] permanent delete of {cid}: {} locked item(s) left for a later erase",
            leftovers.len()
        );
        erased.left_for_later = leftovers.len();
        let _ = queue_pending(ctx, &leftovers);
    }
    // Best effort: an index that cannot be opened is rebuilt without the tombstoned id anyway.
    let _ = crate::search::forget(ctx, wid, cid);
    erased.draft = super::elsewhere::draft(ctx, wid, cid);
    erased.row = crate::conversations::remove_row(ctx, wid, cid).is_ok();
    Ok(erased)
}

/// A queued message folder `<root>/.creator/conversation-messages-v2/<store>/<key>`:
/// its workspace root and key. Its files may have been unreadable while locked,
/// so the attachments they name are found and erased with the folder later.
pub(super) fn queued_store(path: &Path) -> Option<(std::path::PathBuf, String)> {
    let key = path.file_name()?.to_string_lossy().into_owned();
    let stores = path.parent()?.parent()?;
    let creator = stores.parent()?;
    (stores.file_name()? == "conversation-messages-v2" && creator.file_name()? == ".creator")
        .then(|| (creator.parent().map(Path::to_path_buf), key))
        .and_then(|(root, key)| root.map(|root| (root, key)))
}

pub(super) fn remove_path(path: &Path) -> std::io::Result<()> {
    let result = if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
    match result {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Windows refuses a delete while another program holds a file: access denied
/// (5), sharing violation (32), lock violation (33), or a folder that is not
/// empty yet (145). Those are worth a few short retries; other errors are not.
fn transient(e: &std::io::Error) -> bool {
    matches!(e.kind(), std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::DirectoryNotEmpty)
        || matches!(e.raw_os_error(), Some(5 | 32 | 33 | 145))
}

/// Five tries in all, about one second.
const RETRY_BACKOFF_MS: [u64; 4] = [100, 200, 300, 400];

fn remove_retrying(
    path: &Path,
    remove: &mut dyn FnMut(&Path) -> std::io::Result<()>,
    sleep: &mut dyn FnMut(std::time::Duration),
) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match remove(path) {
            Ok(()) => return Ok(()),
            Err(e) if transient(&e) && attempt < RETRY_BACKOFF_MS.len() => {
                sleep(std::time::Duration::from_millis(RETRY_BACKOFF_MS[attempt]));
                attempt += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

/// In the profile folder: absolute paths of what a delete had to leave.
const PENDING: &str = "pending-conversation-erase.json";

/// Only Codevalanche's own conversation data is ever queued, and so ever erased later.
fn erasable(path: &Path) -> bool {
    let parts: Vec<String> = path.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    path.is_absolute()
        && path.components().all(|c| !matches!(c, std::path::Component::ParentDir))
        && (parts.windows(2).any(|w| w[0] == ".creator" && (matches!(w[1].as_str(), "conversation-messages-v2" | "chat-attachments" | "message-reactions")))
            || super::elsewhere::is_home(path))
}

fn with_pending<T>(ctx: &Context, change: impl FnOnce(&mut Vec<std::path::PathBuf>) -> T) -> Result<T> {
    let profile = &ctx.projects.profile_dir;
    std::fs::create_dir_all(profile)?;
    let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
        &ctx.projects,
        profile,
        "pending-conversation-erase.json.lock",
        "pending_erase_lock_held",
    )?;
    let file = profile.join(PENDING);
    let mut list: Vec<std::path::PathBuf> = std::fs::read(&file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let before = list.clone();
    let out = change(&mut list);
    if list != before {
        if list.is_empty() {
            let _ = std::fs::remove_file(&file);
        } else {
            let mut bytes = serde_json::to_vec_pretty(&list)?;
            bytes.push(b'\n');
            codevalanche_projects::fs::write_atomic(&file, &bytes)?;
        }
    }
    lease.finish()?;
    Ok(out)
}

pub(super) fn queue_pending(ctx: &Context, paths: &[std::path::PathBuf]) -> Result<()> {
    with_pending(ctx, |list| {
        for path in paths.iter().filter(|path| erasable(path)) {
            if !list.contains(path) {
                list.push(path.clone());
            }
        }
    })
}

/// Erases what an earlier permanent delete had to leave (a locked folder or
/// file). Runs before each delete and on the archive beat. Returns how many
/// items are still waiting.
pub fn retry_pending(ctx: &Context) -> Result<usize> {
    retry_pending_with(ctx, &mut |path: &Path| remove_path(path))
}

pub(crate) fn retry_pending_with(ctx: &Context, remove: &mut dyn FnMut(&Path) -> std::io::Result<()>) -> Result<usize> {
    if !ctx.projects.profile_dir.join(PENDING).exists() {
        return Ok(0);
    }
    let mut scope = super::pending::Scope::current(ctx);
    with_pending(ctx, |list| {
        list.retain(|path| erasable(path) && scope.retry(path, remove));
        scope.retry_attachments(ctx, remove, list);
        list.len()
    })
}

fn tombstone(ctx: &Context, root: &Path, wid: &str, cid: &str, last_run: Option<String>) -> Result<()> {
    codevalanche_projects::registry::record_conversation_deletion(
        &ctx.projects, root, wid, Tombstone {
            conversation_id: cid.to_owned(),
            project_id: wid.to_owned(),
            deleted_at: ctx.now()?,
            run_ids: last_run.into_iter().collect(),
        }, || true,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Maintainer, 13 Nov 2026: Delete is permanent. Only the tombstone stays; the CLIs' session files are untouched.
    #[test]
    fn erase_removes_row_store_attachments_and_keeps_only_the_tombstone() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let (status, created) = crate::conversations::test_http(&ctx, &wid, "POST", r#"{"title":"Doomed"}"#);
        assert_eq!(status, 201, "{created}");
        let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
        let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
        let store = root
            .join(".creator/conversation-messages-v2/default")
            .join(messages::journal::key(&cid));
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(
            store.join("0001.json"),
            r#"{"text":"secret","attachments":[{"path":".creator/chat-attachments/a/pic.png"}]}"#,
        )
        .unwrap();
        let attachment = root.join(".creator/chat-attachments/a/pic.png");
        std::fs::create_dir_all(attachment.parent().unwrap()).unwrap();
        std::fs::write(&attachment, b"png").unwrap();
        let kept = root.join(".creator/chat-attachments/a/other.png");
        std::fs::write(&kept, b"png").unwrap();
        let claude = ctx.projects.home_dir.join(".claude/projects/x/session.jsonl");
        std::fs::create_dir_all(claude.parent().unwrap()).unwrap();
        std::fs::write(&claude, cid.as_bytes()).unwrap();

        assert!(std::fs::read_to_string(root.join(".creator/conversations.json")).unwrap().contains(&cid), "row indexed before");
        std::fs::write(root.join("page.html"),"<p>Report</p>").unwrap();
        let page=codevalanche_projects::pages::publish(&ctx.projects,&wid,&cid,"codex","run","call",&root,
            serde_json::json!({"title":"Project report","path":"page.html"}).as_object().unwrap()).unwrap();
        let page_id=page["page_id"].as_str().unwrap();
        let erased = erase(&ctx, &wid, &cid).unwrap();
        let page_manifest=ctx.projects.workspace_dir(&wid).unwrap().join(".creator/pagini").join(page_id).join("pagina.json");
        assert!(codevalanche_projects::fs::read_json(&page_manifest).unwrap()["createdBy"]["conversationId"].is_null());
        assert_eq!(codevalanche_projects::pages::read(&ctx.projects,&wid,page_id).unwrap(),"<p>Report</p>");
        assert_eq!(erased, Erased { message_stores: 1, attachments: 1, row: true, ..Default::default() });
        assert!(!store.exists(), "message store gone");
        assert!(!attachment.exists(), "its attachment gone");
        assert!(kept.exists(), "another conversation's attachment stays");
        assert!(claude.exists(), "CLI session files are never touched");
        assert_eq!(crate::conversations::get(&ctx, &wid, &cid).unwrap_err().status, 410, "the id reads as deleted");
        let index = std::fs::read_to_string(root.join(".creator/conversations.json")).unwrap_or_default();
        assert!(!index.contains(&cid), "row gone from the index");
        let stones = tombstones(&root.join(".creator")).unwrap();
        assert_eq!(stones.iter().filter(|row| row.conversation_id == cid).count(), 1, "one tombstone");
        let text = std::fs::read_to_string(root.join(".creator/archive-deletions.json")).unwrap();
        assert!(!text.contains("secret") && !text.contains("Doomed"), "the tombstone holds no content");
        let again = erase(&ctx, &wid, &cid).unwrap_err();
        assert_eq!(again.status, 410, "a second delete finds it already deleted");
    }

    // Maintainer, 24 Nov 2026: the agent journal forgets every deleted chat, also
    // those deleted before it could; their ids come from the tombstones.
    #[test]
    fn every_deleted_chat_is_listed_for_the_journal_and_a_live_one_is_not() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let mut made = Vec::new();
        for title in ["Gone", "Stays"] {
            let (status, created) = crate::conversations::test_http(&ctx, &wid, "POST", &format!(r#"{{"title":"{title}"}}"#));
            assert_eq!(status, 201, "{created}");
            made.push(created["conversation"]["id"].as_str().unwrap().to_owned());
        }
        assert!(super::super::deletion::deleted_by_project(&ctx).is_empty());
        erase(&ctx, &wid, &made[0]).unwrap();
        // Under its project: a chat id alone is not a chat (24 Nov 2026).
        let listed = super::super::deletion::deleted_by_project(&ctx);
        assert_eq!(listed, std::collections::BTreeMap::from([(wid.clone(), std::collections::BTreeSet::from([made[0].clone()]))]));
    }

    // A fork's messages name the same attachment files as its original: erasing
    // the original must not break the images the fork still shows.
    #[test]
    fn erase_keeps_an_attachment_another_conversation_still_names() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let (status, created) = crate::conversations::test_http(&ctx, &wid, "POST", r#"{"title":"Original"}"#);
        assert_eq!(status, 201, "{created}");
        let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
        let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
        let stores = root.join(".creator/conversation-messages-v2/default");
        let message = r#"{"attachments":[{"path":".creator/chat-attachments/a/shared.png"}]}"#;
        for key in [messages::journal::key(&cid), messages::journal::key("the-fork")] {
            std::fs::create_dir_all(stores.join(&key)).unwrap();
            std::fs::write(stores.join(&key).join("0001.json"), message).unwrap();
        }
        let shared = root.join(".creator/chat-attachments/a/shared.png");
        std::fs::create_dir_all(shared.parent().unwrap()).unwrap();
        std::fs::write(&shared, b"png").unwrap();

        let erased = erase(&ctx, &wid, &cid).unwrap();
        assert_eq!(erased.attachments, 0, "the fork still names it");
        assert!(shared.exists(), "the fork's image stays");
        assert!(!stores.join(messages::journal::key(&cid)).exists(), "the original's messages are gone");
    }

    fn locked(_: &Path) -> std::io::Result<()> {
        Err(std::io::Error::from_raw_os_error(32))
    }

    fn doomed_with_attachment(name: &str) -> (tempfile::TempDir, Context, String, String, std::path::PathBuf, std::path::PathBuf) {
        let (dir, ctx, wid) = crate::conversations::test_fixture();
        let (status, created) = crate::conversations::test_http(&ctx, &wid, "POST", r#"{"title":"Locked"}"#);
        assert_eq!(status, 201, "{created}");
        let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
        let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
        let store = root.join(".creator/conversation-messages-v2/default").join(messages::journal::key(&cid));
        std::fs::create_dir_all(&store).unwrap();
        let relative = format!(".creator/chat-attachments/a/{name}");
        std::fs::write(store.join("0001.json"), format!(r#"{{"attachments":[{{"path":"{relative}"}}]}}"#)).unwrap();
        let attachment = root.join(&relative);
        std::fs::create_dir_all(attachment.parent().unwrap()).unwrap();
        std::fs::write(&attachment, b"png").unwrap();
        (dir, ctx, wid, cid, store, attachment)
    }

    // 13 Nov 2026: a delete once answered 500 after its tombstone, from a folder Windows
    // kept locked. Locked items are retried briefly, then left and queued; the delete succeeds.
    #[test]
    fn a_locked_folder_is_retried_then_left_queued_and_the_delete_still_succeeds() {
        let (_dir, ctx, wid, cid, store, attachment) = doomed_with_attachment("locked.png");
        let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
        tombstone(&ctx, &root, &wid, &cid, None).unwrap();
        let mut tries = 0;
        let mut slept = Vec::new();
        let erased = erase_content_with(
            &ctx,
            &wid,
            &cid,
            &mut |path: &Path| {
                tries += 1;
                locked(path)
            },
            &mut |pause| slept.push(pause.as_millis() as u64),
        )
        .unwrap();
        assert_eq!(tries, 10, "five tries for the folder, five for the attachment");
        assert_eq!(slept, [100, 200, 300, 400, 100, 200, 300, 400]);
        assert_eq!(erased, Erased { row: true, left_for_later: 2, ..Default::default() });
        assert!(store.exists() && attachment.exists(), "left in place");
        let pending: Vec<std::path::PathBuf> =
            serde_json::from_slice(&std::fs::read(ctx.projects.profile_dir.join(PENDING)).unwrap()).unwrap();
        assert_eq!(pending.len(), 2, "{pending:?}");
        assert!(pending[0].ends_with(messages::journal::key(&cid)) && pending[1].ends_with("locked.png"), "{pending:?}");

        // Still locked on the next beat: it keeps waiting. Then the lock is gone.
        assert_eq!(retry_pending_with(&ctx, &mut locked).unwrap(), 2);
        assert_eq!(retry_pending(&ctx).unwrap(), 0);
        assert!(!store.exists() && !attachment.exists(), "erased on the next sweep");
        assert!(!ctx.projects.profile_dir.join(PENDING).exists(), "the list is gone once empty");
    }

    /// The project's own folder can be away (a drive unplugged) on the beat
    /// after a delete that met a lock: the leftovers wait for it to return.
    #[test]
    fn a_store_left_in_a_locked_state_is_still_erased_after_the_project_folder_was_away() {
        let (dir, ctx, _) = crate::conversations::test_fixture();
        let folder = dir.path().join("adopted");
        std::fs::create_dir_all(&folder).unwrap();
        let project = codevalanche_projects::registry::handle(
            &ctx.projects, "POST", None, &Default::default(),
            &serde_json::json!({"name":"On a drive","fidelityMode":"close","rootDir":folder}),
        )
        .unwrap();
        let wid = project["workspace"]["id"].as_str().unwrap().to_owned();
        let (status, created) = crate::conversations::test_http(&ctx, &wid, "POST", r#"{"title":"Doomed"}"#);
        assert_eq!(status, 201, "{created}");
        let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
        let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
        let store = root.join(".creator/conversation-messages-v2/default").join(messages::journal::key(&cid));
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(store.join("0001.json"), "{}").unwrap();
        tombstone(&ctx, &root, &wid, &cid, None).unwrap();
        let erased = erase_content_with(&ctx, &wid, &cid, &mut locked, &mut |_| {}).unwrap();
        assert_eq!(erased.left_for_later, 1);

        let away = dir.path().join("away");
        std::fs::rename(&folder, &away).unwrap();
        for _ in 0..2 {
            assert_eq!(retry_pending(&ctx).unwrap(), 1, "a project that is away is not one that is gone");
        }
        std::fs::rename(&away, &folder).unwrap();
        assert_eq!(retry_pending(&ctx).unwrap(), 0);
        assert!(!store.exists(), "the deleted chat's messages stayed on disk for good");
        assert!(!ctx.projects.profile_dir.join(PENDING).exists());
    }

    /// The queue names real paths and the profile may be reached by another
    /// name (a link; on Windows every real path carries `\\\\?\\`).
    #[cfg(unix)]
    #[test]
    fn leftovers_wait_for_a_project_that_is_away_when_the_profile_has_another_name() {
        let (dir, mut ctx, _) = crate::conversations::test_fixture();
        let folder = dir.path().join("adopted");
        std::fs::create_dir_all(&folder).unwrap();
        let project = codevalanche_projects::registry::handle(
            &ctx.projects, "POST", None, &Default::default(),
            &serde_json::json!({"name":"On a drive","fidelityMode":"close","rootDir":folder}),
        )
        .unwrap();
        let wid = project["workspace"]["id"].as_str().unwrap().to_owned();
        let (status, created) = crate::conversations::test_http(&ctx, &wid, "POST", r#"{"title":"Doomed"}"#);
        assert_eq!(status, 201, "{created}");
        let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
        std::fs::create_dir_all(dir.path().join("other")).unwrap();
        let name = ctx.projects.storage_root.strip_prefix(dir.path()).unwrap().to_owned();
        ctx.projects.storage_root = dir.path().join("other").join("..").join(name);
        let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
        let store = root.join(".creator/conversation-messages-v2/default").join(messages::journal::key(&cid));
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(store.join("0001.json"), "{}").unwrap();
        tombstone(&ctx, &root, &wid, &cid, None).unwrap();
        assert_eq!(erase_content_with(&ctx, &wid, &cid, &mut locked, &mut |_| {}).unwrap().left_for_later, 1);

        let away = dir.path().join("away");
        std::fs::rename(&folder, &away).unwrap();
        assert_eq!(retry_pending(&ctx).unwrap(), 1, "forgotten while its project was away");
        std::fs::rename(&away, &folder).unwrap();
        assert_eq!(retry_pending(&ctx).unwrap(), 0);
        assert!(!store.exists(), "the deleted chat's messages stayed on disk for good");
    }

    /// `poza..veche.png` is an ordinary name; its file goes with the conversation.
    #[test]
    fn an_attachment_with_two_dots_in_its_name_is_erased_with_its_conversation() {
        for name in ["plain.png", "poza..veche.png"] {
            let (_dir, ctx, wid, cid, store, attachment) = doomed_with_attachment(name);
            let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
            tombstone(&ctx, &root, &wid, &cid, None).unwrap();
            erase_content(&ctx, &wid, &cid).unwrap();
            assert!(!store.exists(), "{name}");
            assert!(!attachment.exists(), "{name} stayed on disk");
        }
        for path in ["../x", "a/..", "../..", "a/../x", "..\\x/y", "a/.. ", "a/..."] {
            assert!(!super::super::erase_attachments::attachment(&format!(".creator/chat-attachments/{path}")), "{path}");
        }
    }

    #[test]
    fn a_non_lock_error_is_not_retried_and_nothing_outside_conversation_data_is_queued() {
        let mut tries = 0;
        let result = remove_retrying(
            Path::new("C:/x"),
            &mut |_: &Path| {
                tries += 1;
                Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "bad"))
            },
            &mut |_| panic!("no wait for an error that is not a lock"),
        );
        assert!(result.is_err());
        assert_eq!(tries, 1);
        let base = std::env::temp_dir();
        assert!(erasable(&base.join("w/.creator/conversation-messages-v2/default/k")));
        assert!(erasable(&base.join("w/.creator/chat-attachments/a/p.png")));
        assert!(!erasable(&base.join("home/.claude/projects/x")));
        assert!(erasable(&base.join("profile/claude-local-sessions").join("a".repeat(64))), "a whole home of a deleted chat");
        assert!(!erasable(&base.join("profile/claude-local-sessions")), "never every chat's home");
        assert!(!erasable(&base.join("w/.creator/chat-attachments/../../secret")));
        assert!(!erasable(Path::new(".creator/chat-attachments/a/p.png")), "relative paths never");
    }

    /// The real Windows lock: a file opened without delete sharing.
    #[cfg(windows)]
    #[test]
    fn a_file_held_open_by_another_program_does_not_fail_the_delete() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_dir, ctx, wid, cid, store, attachment) = doomed_with_attachment("held.png");
        let held = std::fs::OpenOptions::new().read(true).share_mode(0).open(store.join("0001.json")).unwrap();
        let erased = erase(&ctx, &wid, &cid).unwrap();
        assert!(erased.left_for_later >= 1, "{erased:?}");
        assert!(erased.row);
        assert_eq!(crate::conversations::get(&ctx, &wid, &cid).unwrap_err().status, 410, "deleted for every reader");
        assert!(store.exists(), "the held folder stayed");
        assert!(attachment.exists(), "its message could not be read while held, so its attachment waits too");
        drop(held);
        assert_eq!(retry_pending(&ctx).unwrap(), 0);
        assert!(!store.exists(), "the folder is erased on the next sweep");
        assert!(!attachment.exists(), "and the attachment its messages named");
    }
}
