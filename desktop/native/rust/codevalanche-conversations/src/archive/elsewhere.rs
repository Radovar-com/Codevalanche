//! What a deleted chat left outside its message store (Maintainer, 24 Nov 2026).
//! Two places, both Codevalanche's own files:
//! - the words typed in it and never sent, kept in the project's
//!   `.creator/studio-ui-state.json`; a chat that is gone has no composer to
//!   give them back to;
//! - the Claude Code home the app keeps in its own profile for a chat that
//!   ran on a local model or through another vendor's gateway
//!   (`<profile>/claude-local-sessions/<digest>`), with Claude's full
//!   transcript of that chat. The home is made for one chat and names it in
//!   `codevalanche-local-session.json`;
//! - the Codex home of the same kind (`<profile>/codex-local-homes/<digest>`),
//!   with Codex's session file of that chat. It is made for one chat too, but
//!   nothing in it says which: `codex-threads.json` keeps the chat's thread
//!   id, and Codex names the session file after the thread.
//! The CLIs' own folders (~/.claude, ~/.codex) are not touched here, nor the
//! Codex home shared by every chat of one API key (`codex-api-key-homes`).
use super::deletion::deleted_by_project;
use crate::{messages, Context};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

const HOMES: &str = "claude-local-sessions";
const MARKER: &str = "codevalanche-local-session.json";
const CODEX_HOMES: &str = "codex-local-homes";
const CODEX_THREADS: &str = "codex-threads.json";

/// `<…>/claude-local-sessions/<sha256 hex>` or `<…>/codex-local-homes/<sha256
/// hex>`: a whole home, never something inside one or above them.
pub(super) fn is_home(path: &Path) -> bool {
    let digest = |name: &str| name.len() == 64 && name.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    path.file_name().and_then(|name| name.to_str()).is_some_and(digest)
        && path.parent().and_then(Path::file_name).is_some_and(|name| name == HOMES || name == CODEX_HOMES)
}

/// The real folders directly under one of the profile's two home folders. A
/// link to another folder and anything not named like a home are not homes.
fn real_homes(profile: &Path, kind: &str) -> Vec<PathBuf> {
    // The real path, as the erase queue keeps it (no `..`, no link on the way).
    let folder = profile.join(kind);
    // Canonicalizing a junction first could turn another application directory
    // into an apparent private home. Validate the original path before use.
    if codevalanche_projects::fs::assert_physical_directory(&folder).is_err() {
        return Vec::new();
    }
    let Ok(base) = folder.canonicalize() else { return Vec::new() };
    let Ok(entries) = std::fs::read_dir(base) else { return Vec::new() };
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|home| is_home(home) && crate::imports::sources::source_kind(home, true))
        .collect();
    found.sort();
    found
}

/// A first, partial deletion can remove the marker and leave a locked
/// private folder. Retry that exact queued path only under the verified
/// private root. A replacement with a different marker is not a leftover.
pub(super) fn unmarked_leftovers(profile: &Path) -> Vec<PathBuf> {
    real_homes(profile, HOMES).into_iter().filter(|home| {
        std::fs::symlink_metadata(home.join(MARKER))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    }).collect()
}

/// The project and the chat a home was made for, as `claude_home::create_home`
/// wrote them (`identity`: project, chat, model, endpoint; never a secret).
fn owner(home: &Path) -> Option<(String, String)> {
    let marker = home.join(MARKER);
    if !crate::imports::sources::source_kind(&marker, false)
        || codevalanche_contained_fs::hard_link::link_count(&marker).ok()? != 1
        || std::fs::metadata(&marker).ok()?.len() > 64 * 1024 {
        return None;
    }
    let marker: serde_json::Value = serde_json::from_slice(&std::fs::read(marker).ok()?).ok()?;
    let identity = marker.get("identity")?.as_array()?;
    Some((identity.first()?.as_str()?.to_owned(), messages::normalize_id(identity.get(1)?.as_str()?)))
}

/// The Codex threads the app started, from `codex-threads.json` (project,
/// chat, thread id; the binding beside them is a digest that cannot be turned
/// back into a home): those of the given chats, and those of every other chat.
fn codex_threads(profile: &Path, named: &dyn Fn(&str, &str) -> bool) -> BTreeMap<String, serde_json::Value> {
    let (mut gone, mut kept) = (BTreeMap::new(), BTreeSet::new());
    let path = profile.join(CODEX_THREADS);
    if !crate::imports::sources::source_kind(&path, false)
        || codevalanche_contained_fs::hard_link::link_count(&path).ok() != Some(1)
        || !std::fs::metadata(&path).is_ok_and(|meta| meta.len() <= 64 * 1024 * 1024) {
        return gone;
    }
    let Some(doc) = std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok()) else {
        return gone;
    };
    if doc["format"] != "codevalanche.desktop.codex_threads.v2" {
        return gone;
    }
    for record in doc["records"].as_array().into_iter().flatten() {
        let (Some(project), Some(chat), Some(thread)) =
            (record["workspaceId"].as_str(), record["conversationId"].as_str(), record["threadId"].as_str())
        else {
            return Default::default();
        };
        if thread.len() < 16 || !thread.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Default::default();
        }
        if !named(project, &messages::normalize_id(chat)) || gone.insert(thread.to_owned(), record.clone()).is_some() {
            kept.insert(thread.to_owned());
        }
    }
    gone.retain(|thread, _| !kept.contains(thread));
    gone
}

/// A single matching name says nothing about another session in the same home.
/// Any unknown file, incomplete enumeration or redirect vetoes bulk removal.
fn owned_sessions(dir: &Path, depth: usize, gone: &BTreeSet<String>) -> Option<usize> {
    use crate::imports::sources;
    if !sources::source_kind(dir, true) {
        return None;
    }
    let mut count = 0;
    for entry in std::fs::read_dir(dir).ok()? {
        let path = entry.ok()?.path();
        if sources::source_kind(&path, true) {
            count += owned_sessions(&path, depth.checked_sub(1)?, gone)?;
        } else {
            let stem = path.file_name()?.to_str()?.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
            let (time, id) = stem.split_at_checked(stem.len().checked_sub(36)?)?;
            if !time.ends_with('-') || !gone.contains(id) || !sources::source_kind(&path, false)
                || !super::cli_copies::started_here(&path, id) {
                return None;
            }
            count += 1;
        }
    }
    Some(count)
}

fn codex_homes(profile: &Path, named: &dyn Fn(&str, &str) -> bool) -> Vec<PathBuf> {
    let records = codex_threads(profile, named);
    if records.is_empty() {
        return Vec::new();
    }
    real_homes(profile, CODEX_HOMES)
        .into_iter()
        .filter(|home| {
            let Some(name) = home.file_name() else { return false };
            let original = profile.join(CODEX_HOMES).join(name);
            let gone: BTreeSet<_> = records.iter()
                .filter(|(_, row)| super::cli_copies::matches_home(row, &original))
                .map(|(id, _)| id.clone()).collect();
            let mut count = 0;
            for tree in ["sessions", "archived_sessions"] {
                let dir = home.join(tree);
                if std::fs::symlink_metadata(&dir).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
                    continue;
                }
                let Some(files) = owned_sessions(&dir, 6, &gone) else { return false };
                count += files;
            }
            count > 0
        })
        .collect()
}

/// The homes of the given chats (by project). Claude: each names its chat in
/// its own marker; a home without a readable marker stays. Codex: see
/// [`codex_homes`].
pub(super) fn homes(profile: &Path, chats: &BTreeMap<String, BTreeSet<String>>) -> Vec<PathBuf> {
    let named = |project: &str, chat: &str| chats.get(project).is_some_and(|ids| ids.contains(chat));
    let mut found: Vec<PathBuf> = real_homes(profile, HOMES)
        .into_iter()
        .filter(|home| owner(home).is_some_and(|(project, chat)| named(&project, &chat)))
        .collect();
    found.extend(codex_homes(profile, &named));
    found
}

/// The homes of one chat.
pub(super) fn homes_of(ctx: &Context, wid: &str, cid: &str) -> Vec<PathBuf> {
    homes(&ctx.projects.profile_dir, &BTreeMap::from([(wid.to_owned(), BTreeSet::from([cid.to_owned()]))]))
}

/// The draft of one chat. Best effort, like the rest of the content erase:
/// the delete has already happened.
pub(super) fn draft(ctx: &Context, wid: &str, cid: &str) -> bool {
    let project = ctx
        .projects
        .manifest(wid)
        .and_then(|manifest| codevalanche_projects::studio::ui::forget(&ctx.projects, &manifest, &[cid]))
        .is_ok_and(|gone| gone > 0);
    // The session the app keeps to reopen where the person was holds the draft too.
    let session = codevalanche_projects::recovery::RecoveryStore::new(&ctx.projects).forget(&[(wid, cid)]) > 0;
    project || session
}

/// What [`sweep`] took.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Swept {
    /// Unsent drafts of deleted chats removed from their projects' files.
    pub drafts: usize,
    /// Claude Code and Codex homes of deleted chats removed from the profile.
    pub local_sessions: usize,
    /// Homes Windows kept locked: queued, erased by the next `retry_pending`.
    pub left_for_later: usize,
}

/// Once per start, by tombstone: also the chats deleted before a delete took
/// these with it lose them. Projects that cannot be read are skipped.
pub fn sweep(ctx: &Context) -> Swept {
    let mut swept = Swept::default();
    let deleted = deleted_by_project(ctx);
    for (project, chats) in &deleted {
        let Ok(manifest) = ctx.projects.manifest(project) else { continue };
        let ids: Vec<&str> = chats.iter().map(String::as_str).collect();
        swept.drafts += codevalanche_projects::studio::ui::forget(&ctx.projects, &manifest, &ids).unwrap_or(0);
    }
    let pairs: Vec<(&str, &str)> = deleted.iter().flat_map(|(p, chats)| chats.iter().map(move |c| (p.as_str(), c.as_str()))).collect();
    if !pairs.is_empty() {
        swept.drafts += codevalanche_projects::recovery::RecoveryStore::new(&ctx.projects).forget(&pairs);
    }
    let mut left = Vec::new();
    for home in homes(&ctx.projects.profile_dir, &deleted) {
        match super::erase::remove_path(&home) {
            Ok(()) => swept.local_sessions += 1,
            Err(_) => left.push(home),
        }
    }
    if !left.is_empty() {
        swept.left_for_later = left.len();
        let _ = super::erase::queue_pending(ctx, &left);
    }
    swept
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn save(ctx: &Context, wid: &str, cid: &str, body: &str, at: &str) -> serde_json::Value {
        let manifest = ctx.projects.manifest(wid).unwrap();
        codevalanche_projects::studio::ui::handle(
            &ctx.projects,
            &manifest,
            "PATCH",
            &json!({"conversationId": cid, "composerDraft": {"body": body, "updatedAt": at}}),
        )
        .unwrap()
    }

    fn chat(ctx: &Context, wid: &str, title: &str) -> String {
        let (status, created) = crate::conversations::test_http(ctx, wid, "POST", &format!(r#"{{"title":"{title}"}}"#));
        assert_eq!(status, 201, "{created}");
        created["conversation"]["id"].as_str().unwrap().to_owned()
    }

    fn state(ctx: &Context, wid: &str) -> String {
        let root = ctx.metadata_root(wid, "workspace.read").unwrap();
        std::fs::read_to_string(root.join(".creator/studio-ui-state.json")).unwrap()
    }

    // Maintainer, 24 Nov 2026 (drum-25): after Delete, the words typed in that chat
    // and never sent were still in the project's studio-ui-state.json.
    #[test]
    fn delete_takes_the_unsent_draft_of_that_chat_and_leaves_the_others() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let stays = chat(&ctx, &wid, "Stays");
        save(&ctx, &wid, &gone, "ZEBRADRAFTGONE never sent", "2026-11-06T10:00:00.000Z");
        save(&ctx, &wid, &stays, "ZEBRADRAFTSTAYS", "2026-11-06T10:00:00.000Z");
        assert!(state(&ctx, &wid).contains("ZEBRADRAFTGONE"), "the draft is on disk before");

        let erased = super::super::erase::erase(&ctx, &wid, &gone).unwrap();
        assert!(erased.draft, "{erased:?}");
        let after = state(&ctx, &wid);
        assert!(!after.contains("ZEBRADRAFTGONE"), "{after}");
        assert!(after.contains("ZEBRADRAFTSTAYS"), "another chat's draft stays");

        // The composer's last save, written before the delete and arriving after it, does not put the words back.
        let late = save(&ctx, &wid, &gone, "ZEBRADRAFTGONE never sent", "2026-11-06T10:00:01.000Z");
        assert!(late["composerDrafts"].get(&gone).is_none(), "{late}");
        assert!(!state(&ctx, &wid).contains("ZEBRADRAFTGONE"));
    }

    fn snapshot(wid: &str, cid: &str, body: &str, revision: u64) -> serde_json::Value {
        json!({"schemaVersion":1,"revision":revision,"savedAt":"2026-11-24T20:58:44.455Z","writerId":"window_test","project":{"workspaceId":wid,"workspaceRoot":"C:/x","label":"P"},"conversationId":cid,"draft":{"draftId":"ccd_x","body":body,"updatedAt":"2026-11-24T20:58:43.184Z","modelId":"","mode":"chat","attachmentIds":[],"references":[]},"run":null})
    }

    fn session(ctx: &Context) -> String {
        let dir = ctx.projects.profile_dir.join("session-recovery/session");
        ["current.json", "previous.json"].iter().filter_map(|f| std::fs::read_to_string(dir.join(f)).ok()).collect()
    }

    // Maintainer, 24 Nov 2026 (drum-25 on the rebuilt 1.1.75): after Delete, the
    // words typed in the chat and never sent were still in the session the
    // app keeps to reopen where the person was.
    #[test]
    fn delete_takes_the_unsent_draft_from_the_reopen_session_too() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let stays = chat(&ctx, &wid, "Stays");
        let store = codevalanche_projects::recovery::RecoveryStore::new(&ctx.projects);
        assert_eq!(store.save(&snapshot(&wid, &stays, "ZEBRASESSIONSTAYS", 1))["state"], "saved");
        assert_eq!(store.save(&snapshot(&wid, &gone, "ZEBRASESSIONGONE", 2))["state"], "saved");
        assert!(session(&ctx).contains("ZEBRASESSIONGONE"), "the draft is on disk before");

        let erased = super::super::erase::erase(&ctx, &wid, &gone).unwrap();
        assert!(erased.draft, "{erased:?}");
        let after = session(&ctx);
        assert!(!after.contains("ZEBRASESSIONGONE") && !after.contains(&gone), "{after}");
        assert!(after.contains("ZEBRASESSIONSTAYS"), "the previous chat's session stays");
        assert_eq!(store.load()["state"], "loaded", "the session still opens");

        // The window's last save, taken before the delete and arriving after it, does not put the words back.
        assert_eq!(store.save(&snapshot(&wid, &gone, "ZEBRASESSIONGONE", 3))["state"], "saved");
        assert!(!session(&ctx).contains("ZEBRASESSIONGONE"));
        // The same chat id in another project is another chat.
        assert_eq!(store.save(&snapshot("cws_other", &gone, "ZEBRAOTHERPROJECT", 4))["state"], "saved");
        assert!(session(&ctx).contains("ZEBRAOTHERPROJECT"));
    }

    #[test]
    fn the_start_sweep_takes_a_deleted_chats_draft_from_the_reopen_session() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let old = chat(&ctx, &wid, "Old");
        super::super::erase::erase(&ctx, &wid, &old).unwrap();
        // What an older version left: the session still holding the draft.
        let dir = ctx.projects.profile_dir.join("session-recovery/session");
        let _ = std::fs::remove_file(dir.join("forgotten-chats.json"));
        let store = codevalanche_projects::recovery::RecoveryStore::new(&ctx.projects);
        assert_eq!(store.save(&snapshot(&wid, &old, "ZEBRAOLDSESSION", 7))["state"], "saved");
        assert!(session(&ctx).contains("ZEBRAOLDSESSION"));
        assert_eq!(sweep(&ctx).drafts, 1);
        assert!(!session(&ctx).contains("ZEBRAOLDSESSION"));
        let written = std::fs::metadata(dir.join("current.json")).unwrap().modified().unwrap();
        assert_eq!(sweep(&ctx), Swept::default(), "nothing left for a second pass");
        assert_eq!(std::fs::metadata(dir.join("current.json")).unwrap().modified().unwrap(), written);
    }

    // A chat deleted before this existed is found by its tombstone at the next start.
    #[test]
    fn the_start_sweep_takes_the_drafts_of_chats_deleted_earlier() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let old = chat(&ctx, &wid, "Old");
        let live = chat(&ctx, &wid, "Live");
        super::super::erase::erase(&ctx, &wid, &old).unwrap();
        // What an older version left: the tombstone and, beside it, the draft.
        let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
        let file = root.join(".creator/studio-ui-state.json");
        let draft = |body: &str| json!({"body":body,"modelId":"","reasoningEffort":null,"mode":"chat","references":[],"workspaceRevision":"","updatedAt":"2026-10-10T00:00:00.000Z"});
        let mut drafts = serde_json::Map::new();
        drafts.insert(old.clone(), draft("ZEBRAOLDDRAFT"));
        drafts.insert(live.clone(), draft("ZEBRALIVEDRAFT"));
        std::fs::write(
            &file,
            json!({"schemaVersion":1,"workspaceId":wid,"composerDrafts":drafts,"composerDraftClearedAt":{},"updatedAt":"2026-10-10T00:00:00.000Z"}).to_string(),
        )
        .unwrap();

        assert_eq!(sweep(&ctx), Swept { drafts: 1, ..Default::default() });
        let after = std::fs::read_to_string(&file).unwrap();
        assert!(!after.contains("ZEBRAOLDDRAFT"), "{after}");
        assert!(after.contains("ZEBRALIVEDRAFT"), "a live chat keeps its draft");
        let written = std::fs::metadata(&file).unwrap().modified().unwrap();
        assert_eq!(sweep(&ctx), Swept::default(), "nothing left for a second pass");
        assert_eq!(std::fs::metadata(&file).unwrap().modified().unwrap(), written, "and no rewrite");
    }

    /// A home as `claude_home::create_home` leaves it after a run: the marker,
    /// Claude's config and Claude's own transcript of the chat.
    fn home(ctx: &Context, digit: char, wid: &str, cid: &str, word: &str) -> PathBuf {
        let home = ctx.projects.profile_dir.join(HOMES).join(digit.to_string().repeat(64));
        std::fs::create_dir_all(home.join("projects/C--repo")).unwrap();
        std::fs::write(home.join(MARKER), json!({"version":1,"identity":[wid, cid, "local-model", "http://127.0.0.1:8080"]}).to_string()).unwrap();
        std::fs::write(home.join(".claude.json"), "{}").unwrap();
        std::fs::write(home.join("projects/C--repo/session.jsonl"), word).unwrap();
        home
    }

    // Maintainer, 24 Nov 2026 (drum-25 sweep): a chat run on a local model or a
    // gateway has Claude's whole transcript in the app's own profile; three
    // deleted chats still had theirs on the reference system.
    #[test]
    fn delete_takes_the_claude_home_the_app_kept_for_that_chat_and_no_other() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let stays = chat(&ctx, &wid, "Stays");
        let doomed = home(&ctx, 'a', &wid, &gone, "ZEBRAHOMEGONE");
        let second = home(&ctx, 'b', &wid, &gone, "ZEBRAHOMEGONE through another endpoint");
        let kept = home(&ctx, 'c', &wid, &stays, "ZEBRAHOMESTAYS");
        // The same chat id in another project is another chat.
        let other_project = home(&ctx, 'd', "cws_other", &gone, "ZEBRAOTHERPROJECT");
        // Not a home of ours: no marker, or not named like one.
        let unmarked = ctx.projects.profile_dir.join(HOMES).join("e".repeat(64));
        std::fs::create_dir_all(&unmarked).unwrap();
        std::fs::write(unmarked.join("notes.txt"), &gone).unwrap();
        let odd = ctx.projects.profile_dir.join(HOMES).join("not-a-digest");
        std::fs::create_dir_all(&odd).unwrap();
        std::fs::write(odd.join(MARKER), json!({"version":1,"identity":[wid, gone]}).to_string()).unwrap();
        let cli = ctx.projects.home_dir.join(".claude/projects/C--repo/session.jsonl");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, "the CLI's own copy").unwrap();

        let erased = super::super::erase::erase(&ctx, &wid, &gone).unwrap();
        assert_eq!(erased.local_sessions, 2, "{erased:?}");
        assert_eq!(erased.left_for_later, 0, "{erased:?}");
        assert!(!doomed.exists() && !second.exists(), "both homes of the deleted chat are gone");
        assert!(kept.join("projects/C--repo/session.jsonl").exists(), "another chat's home stays whole");
        assert!(other_project.exists() && unmarked.exists() && odd.exists(), "nothing else under the folder is touched");
        assert!(cli.exists(), "the CLI's own folder is never touched");
    }

    fn locked(_: &Path) -> std::io::Result<()> {
        Err(std::io::Error::from_raw_os_error(32))
    }

    // A home still held (the CLI closing, an antivirus scan) does not fail the
    // delete: it is queued by path, so it goes even if its marker went first.
    #[test]
    fn a_locked_claude_home_is_queued_and_goes_on_the_next_beat() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let doomed = home(&ctx, 'a', &wid, &gone, "ZEBRAHOMEGONE");
        let erased = super::super::erase::erase_content_with(&ctx, &wid, &gone, &mut locked, &mut |_| {}).unwrap();
        assert_eq!((erased.local_sessions, erased.left_for_later), (0, 1), "{erased:?}");
        assert!(doomed.exists());
        std::fs::remove_file(doomed.join(MARKER)).unwrap();
        assert_eq!(super::super::erase::retry_pending(&ctx).unwrap(), 0);
        assert!(!doomed.exists(), "erased on the next sweep");
    }

    #[test]
    fn the_start_sweep_takes_the_claude_homes_of_chats_deleted_earlier() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let old = chat(&ctx, &wid, "Old");
        let live = chat(&ctx, &wid, "Live");
        super::super::erase::erase(&ctx, &wid, &old).unwrap();
        let left = home(&ctx, 'a', &wid, &old, "ZEBRAOLDHOME");
        let kept = home(&ctx, 'b', &wid, &live, "ZEBRALIVEHOME");
        assert_eq!(sweep(&ctx), Swept { local_sessions: 1, ..Default::default() });
        assert!(!left.exists(), "the deleted chat's home is gone");
        assert!(kept.join("projects/C--repo/session.jsonl").exists(), "a live chat keeps its home");
        assert_eq!(sweep(&ctx), Swept::default());
    }

    /// A Codex home as a local-model run leaves it: its config and Codex's
    /// session files, named after their threads.
    fn codex_home(ctx: &Context, digit: char, threads: &[&str]) -> PathBuf {
        let home = ctx.projects.profile_dir.join(CODEX_HOMES).join(digit.to_string().repeat(64));
        let day = home.join("sessions/2026/11/24");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(home.join("config.toml"), "model = \"local\"\n").unwrap();
        for thread in threads {
            let head = json!({"type":"session_meta","payload":{"id":thread,"originator":"codevalanche"}});
            std::fs::write(day.join(format!("rollout-2026-11-24T10-00-00-{thread}.jsonl")), format!("{head}\nZEBRACODEXWORDS")).unwrap();
        }
        home
    }

    fn codex_records(ctx: &Context, records: &[(&str, &str, &str)]) {
        let records: Vec<_> = records
            .iter()
            .map(|(wid, cid, thread)| json!({"workspaceId": wid, "conversationId": cid, "threadId": thread, "binding": null, "updatedAt": "2026-11-24T10:00:00.000Z"}))
            .collect();
        std::fs::create_dir_all(&ctx.projects.profile_dir).unwrap();
        std::fs::write(
            ctx.projects.profile_dir.join(CODEX_THREADS),
            json!({"format": "codevalanche.desktop.codex_threads.v2", "records": records}).to_string(),
        )
        .unwrap();
    }

    const T_GONE: &str = "019a0000-0000-7000-8000-00000000000a";
    const T_LIVE: &str = "019a0000-0000-7000-8000-00000000000b";
    const T_UNKNOWN: &str = "019a0000-0000-7000-8000-00000000000c";

    // The Codex home of a chat run on a local model (30 to 370 MB each on the
    // the reference system, 24 Nov 2026) holds Codex's whole session of that chat.
    #[test]
    fn delete_takes_the_codex_home_the_app_kept_for_that_chat_and_no_other() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let stays = chat(&ctx, &wid, "Stays");
        codex_records(&ctx, &[(&wid, &gone, T_GONE), (&wid, &stays, T_LIVE)]);
        let doomed = codex_home(&ctx, 'a', &[T_GONE]);
        let kept = codex_home(&ctx, 'b', &[T_LIVE]);
        // A home that also holds a live chat's session is never taken for the deleted one.
        let mixed = codex_home(&ctx, 'c', &[T_GONE, T_LIVE]);
        let unknown = codex_home(&ctx, 'd', &[T_UNKNOWN]);
        // The home every chat of one API key shares is not a chat's home.
        let shared = ctx.projects.profile_dir.join("codex-api-key-homes").join("e".repeat(64)).join("sessions/2026/11/24");
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(shared.join(format!("rollout-2026-11-24T10-00-00-{T_GONE}.jsonl")), "shared").unwrap();

        let erased = super::super::erase::erase(&ctx, &wid, &gone).unwrap();
        assert_eq!((erased.local_sessions, erased.left_for_later), (1, 0), "{erased:?}");
        assert!(!doomed.exists(), "the deleted chat's Codex home is gone");
        assert!(kept.join("config.toml").exists() && mixed.exists() && unknown.exists(), "every other home stays whole");
        assert!(shared.join(format!("rollout-2026-11-24T10-00-00-{T_GONE}.jsonl")).exists(), "the shared home is not touched");
    }

    #[test]
    fn a_codex_home_is_never_taken_without_a_thread_record_of_the_deleted_chat() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        // The same chat id in another project, a thread id that only ends alike, and no record file at all.
        codex_records(&ctx, &[("cws_other", &gone, T_GONE), (&wid, &gone, "0000000a-short-thread")]);
        let other = codex_home(&ctx, 'a', &[T_GONE]);
        let alike = codex_home(&ctx, 'b', &["x0000000a-short-thread"]);
        assert_eq!(super::super::erase::erase(&ctx, &wid, &gone).unwrap().local_sessions, 0);
        assert!(other.exists() && alike.exists());

        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let home = codex_home(&ctx, 'a', &[T_GONE]);
        assert_eq!(super::super::erase::erase(&ctx, &wid, &gone).unwrap().local_sessions, 0);
        assert!(home.exists(), "no record, no guess");
    }

    #[test]
    fn one_named_thread_does_not_authorize_removing_an_unknown_session() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        codex_records(&ctx, &[(&wid, &gone, T_GONE)]);
        let mixed = codex_home(&ctx, 'a', &[T_GONE, T_UNKNOWN]);
        let only_unknown = codex_home(&ctx, 'b', &[T_UNKNOWN]);
        super::super::erase::erase(&ctx, &wid, &gone).unwrap();
        sweep(&ctx);
        assert!(mixed.exists() && only_unknown.exists());
        let cleaned = super::super::cli_copies::sweep(&ctx);
        assert_eq!(cleaned.files, 1);
        for home in [mixed, only_unknown] {
            let path = home.join(format!("sessions/2026/11/24/rollout-2026-11-24T10-00-00-{T_UNKNOWN}.jsonl"));
            assert!(std::fs::read_to_string(path).unwrap().contains("ZEBRACODEXWORDS"));
        }
    }

    #[test]
    fn the_start_sweep_takes_the_codex_homes_of_chats_deleted_earlier() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let old = chat(&ctx, &wid, "Old");
        let live = chat(&ctx, &wid, "Live");
        super::super::erase::erase(&ctx, &wid, &old).unwrap();
        codex_records(&ctx, &[(&wid, &old, T_GONE), (&wid, &live, T_LIVE)]);
        let left = codex_home(&ctx, 'a', &[T_GONE]);
        let kept = codex_home(&ctx, 'b', &[T_LIVE]);
        assert_eq!(sweep(&ctx), Swept { local_sessions: 1, ..Default::default() });
        assert!(!left.exists() && kept.exists());
    }

    #[test]
    fn only_a_whole_home_is_ever_removed() {
        let codex = std::env::temp_dir().join("profile").join(CODEX_HOMES);
        assert!(is_home(&codex.join("a".repeat(64))));
        assert!(!is_home(&codex) && !is_home(&codex.join("a".repeat(64)).join("sessions")));
        assert!(!is_home(&std::env::temp_dir().join("profile/codex-api-key-homes").join("a".repeat(64))), "never the home an API key's chats share");
        let base = std::env::temp_dir().join("profile").join(HOMES);
        assert!(is_home(&base.join("a".repeat(64))));
        assert!(!is_home(&base), "never the folder of all homes");
        assert!(!is_home(&base.join("a".repeat(64)).join("projects")), "never a part of one");
        assert!(!is_home(&base.join("A".repeat(64))) && !is_home(&base.join("a".repeat(63))));
        assert!(!is_home(&std::env::temp_dir().join("elsewhere").join("a".repeat(64))));
    }
}
